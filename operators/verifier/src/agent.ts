// One verifier key's agent. Each pass (`tick`) only launches work; nothing it launches waits for anything else:
//   1. steps: every round with chain work due gets its own task, which reads the Round, our Commit account and the
//      Clock sysvar in one snapshot and takes the one step they call for. Reveals always launch; commits and closes
//      share `maxInFlight` slots (reveals first, then commits, then closes). A send never outlives the phase it
//      targets, so a slow send can never hold up another round's reveal;
//   2. read: if no read is running, one starts for the oldest pending round whose window has ended, holding the
//      machine-wide engine lock for the engine run only;
//   3. discovery (in the background): the rounds the keeper opened on the feeds this verifier serves (derived from
//      each feed's cadence; the agent never opens rounds), then a read for any new one;
//   4. cleanup (in the background): the archived segments of rounds whose account has been closed.
// A failure in one of these (or in one round, or one feed) is logged and retried later; it never stops the others.
//
// Commitment policy (architecture §12): only footage-derived Readings (`isFootageDerived`: ok, view_mismatch) are
// committed. On a failure Reading (feed_down, missing_segments) or any engine exit without a Reading, the agent
// retries until `commitMarginSecs` before the commit deadline and then abstains: it never commits without a
// committable Reading in hand, since a commit that cannot be revealed is penalized. Failure Readings are signed and
// queued in the outbox as uncommitted observations. Consecutive abstentions per feed are logged at error level.
// Before reading and before committing, the agent checks the Verifier account (approved, operated by this key, stake
// covering the commit floor) and abstains (or gives up the commit) with that reason instead of retrying a commit the
// program would refuse.
//
// Terminal decisions rest only on a positively read phase, taken from the chain's own clock in the same account
// snapshot as the round and commit (never from local time, which a lagging endpoint's state may trail). An account
// that reads as missing is retried (and alarmed) unless the round can no longer exist (past its retention horizon).
// A commit is given up only once the reveal phase is over (one that appears during the reveal phase is revealed),
// and a send that ended at its deadline is looked up by signature before the round is labelled. Only the oracle
// errors that can never succeed for the round end a step (COMMIT_REFUSED, REVEAL_REFUSED); anything else (other
// program or framework errors, RPC, expiry, deadline, runtime) is retried with backoff until the phase ends.
//
// Crash safety: the Reading, salt and commitment are stored in one write before the commit is built (store.ts), and
// every step re-reads the chain first, so a restart after a crash at any point resumes from the chain's state and
// the stored secrets, and a round's salt is generated exactly once.

import {
  ALL_HOURS,
  clockUnixTimestamp,
  DeadlineReached,
  decodeOracle,
  fetchConfig,
  fetchOracleAccount,
  MIN_ROUND_RETENTION_SECS,
  operatingWindowAtOrAfter,
  oracleIx,
  oraclePda,
  ORACLE_PROGRAM_ID,
  outcome,
  phase,
  ProgramError,
  type Chain,
  type Commit,
  type Round,
} from "@parallax/chain";
import {
  checkReading,
  commitment,
  decodeSpec,
  formatSource,
  fromHex,
  isFootageDerived,
  revealOf,
  signReading,
  toHex,
  type EncodedSpec,
  type Reading,
} from "@parallax/core";
import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ReadingEngine } from "./engine";
import type { MachineLock } from "./lock";
import type { Logger } from "./log";
import type { RoundRow, Store } from "./store";

export type AgentOptions = {
  chain: Chain;
  store: Store;
  engine: ReadingEngine;
  lock: MachineLock;
  /** Signs commits, reveals and closes; must be the Verifier account's operator. */
  operator: Keypair;
  /** The Verifier account address (the stake identity commitments bind). */
  verifier: PublicKey;
  /** Names of the feeds this verifier serves. */
  feeds: readonly string[];
  /** Holds the specs (`<hash>.json`) and their view blobs (`blobs/<sha256>.bin`). */
  specsDir: string;
  /** Per-round segment archives (`<archiveDir>/<round>`). */
  archiveDir: string;
  log: Logger;
  /** Stop reading (and abstain) this long before the commit deadline, leaving time to commit. Default 45 s. */
  commitMarginSecs?: number;
  /** The longest one engine run may take once it holds the lock, so one slow read cannot take the others' turn. Default 300 s. */
  readBudgetSecs?: number;
  /** Wait between engine attempts of one round. Default 15 s. */
  retryDelaySecs?: number;
  /** Look for new rounds this often. Default 30 s. */
  discoverEverySecs?: number;
  /** Look for closed rounds' archives this often. Default 300 s. */
  cleanupEverySecs?: number;
  /** After the reveal phase, look for the round's settlement this often (someone else finalizes). Default 60 s. */
  settleCheckSecs?: number;
  /** Most chain steps in flight at once. Default 4. */
  maxInFlight?: number;
  /** First backoff of a round's failed step; doubles up to 60 s. Default 2 s. */
  backoffSecs?: number;
  /** Log a summary of the rounds still waiting on something this often. Default 300 s. */
  summaryEverySecs?: number;
  /** Random salts (tests inject a recording source). */
  randomSalt?: () => Uint8Array;
};

/** Seconds since the epoch, local clock. Only for pacing local work; phases always use the chain's clock. */
const localSecs = () => Date.now() / 1000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Oracle errors with which a commit can never succeed for this round, whatever is retried. */
const COMMIT_REFUSED = new Set(["notOperator", "verifierNotApproved", "roundFull"]);
/** Oracle errors with which a reveal can never succeed for this commit, whatever is retried. */
const REVEAL_REFUSED = new Set([
  "commitmentMismatch",
  "statusNotCommittable",
  "valueWithoutOk",
  "unknownStatus",
  "notOperator",
]);

/** Whether `e` is one of these oracle errors (attributed to the oracle by its logs). */
const refusedBy = (e: unknown, refused: ReadonlySet<string>): e is ProgramError =>
  e instanceof ProgramError && !!e.programId?.equals(ORACLE_PROGRAM_ID) && refused.has(e.errorName ?? "");

/** Step order when several are due: reveals (a missed reveal is penalized), then commits, then closes. */
const PRIORITY: Record<string, number> = { committed: 0, prepared: 1, revealed: 2, unrevealed: 2 };

export class Agent {
  readonly #o: Required<AgentOptions>;
  #reading: Promise<void> | null = null;
  #steps = new Map<string, Promise<void>>();
  #retryReadAt = new Map<string, number>();
  #backoff = new Map<string, { failures: number; atSecs: number }>();
  #settleCheckedAt = new Map<string, number>();
  /** The last condition logged for each waiting round: a condition is logged when it changes, then summarized. */
  #notices = new Map<string, string>();
  #lastSummary = localSecs();
  #background = new Map<"discovery" | "cleanup", Promise<void>>();
  #lastDiscover = -Infinity;
  #lastCleanup = -Infinity;
  #specs = new Map<string, EncodedSpec>();
  #shutdown = new AbortController();

  constructor(options: AgentOptions) {
    this.#o = {
      commitMarginSecs: 45,
      readBudgetSecs: 300,
      retryDelaySecs: 15,
      discoverEverySecs: 30,
      cleanupEverySecs: 300,
      settleCheckSecs: 60,
      maxInFlight: 4,
      backoffSecs: 2,
      summaryEverySecs: 300,
      randomSalt: () => crypto.getRandomValues(new Uint8Array(32)),
      ...options,
    };
  }

  get store(): Store {
    return this.#o.store;
  }

  /** One pass: launches due steps, a read, and (when due) discovery and cleanup in the background; waits for none. */
  async tick(): Promise<void> {
    const now = await this.#o.chain.now();
    this.#launchSteps(now);
    this.#launchRead(now);
    if (localSecs() - this.#lastDiscover >= this.#o.discoverEverySecs)
      this.#launchBackground("discovery", async () => {
        await this.discover(now);
        this.#launchRead(await this.#o.chain.now());
      });
    if (localSecs() - this.#lastCleanup >= this.#o.cleanupEverySecs)
      this.#launchBackground("cleanup", () => this.cleanup(now));
    if (localSecs() - this.#lastSummary >= this.#o.summaryEverySecs) this.#summarize();
  }

  /**
   * Logs a round's waiting condition once, when it first holds or changes (a round re-read every pass would otherwise
   * repeat it every pass); `#summarize` repeats the ones still holding.
   */
  #notice(row: RoundRow, level: "warn" | "error", text: string): void {
    const line = `round ${row.round} (${row.state}): ${text}`;
    if (this.#notices.get(row.round) === line) return;
    this.#notices.set(row.round, line);
    this.#o.log[level](line);
  }

  /** One line for every round still waiting on a condition logged earlier. */
  #summarize(): void {
    this.#lastSummary = localSecs();
    const active = new Set(this.#o.store.active().map((r) => r.round));
    for (const round of this.#notices.keys()) if (!active.has(round)) this.#notices.delete(round);
    if (this.#notices.size > 0)
      this.#o.log.warn(`still waiting (${this.#notices.size}): ${[...this.#notices.values()].join("; ")}`);
  }

  /** Runs `fn` unless the same job is still running; failures are logged. */
  #launchBackground(what: "discovery" | "cleanup", fn: () => Promise<void>): void {
    if (this.#background.has(what)) return;
    if (what === "discovery") this.#lastDiscover = localSecs();
    else this.#lastCleanup = localSecs();
    const task = this.#guard(what, fn).finally(() => this.#background.delete(what));
    this.#background.set(what, task);
  }

  /** Waits until no read, step, discovery or cleanup is in flight (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.#reading || this.#steps.size > 0 || this.#background.size > 0)
      await Promise.all([this.#reading, ...this.#steps.values(), ...this.#background.values()]);
  }

  /** Kills a running engine (its round is retried by the next process, deadline permitting) and waits for the rest. */
  async stop(): Promise<void> {
    this.#shutdown.abort();
    await this.idle();
  }

  async #guard(what: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.#o.log.warn(`${what} failed: ${message(e)}`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Discovery

  /** Records rounds opened on our feeds whose commit phase is still ahead (minus the margin). */
  async discover(now: number): Promise<void> {
    const { chain, feeds } = this.#o;
    const { phases } = (await fetchConfig(chain)).params;
    for (const name of feeds)
      await this.#guard(`discovery on ${name}`, () =>
        this.#discoverFeed(name, now, phases.observeSecs + phases.commitSecs),
      );
  }

  async #discoverFeed(name: string, now: number, horizonSecs: number): Promise<void> {
    const { chain, store, log, commitMarginSecs } = this.#o;
    const feedAddress = oraclePda.feed(name);
    const feed = await fetchOracleAccount(chain, "feed", feedAddress);
    if (!feed) {
      log.error(`feed ${name} (${feedAddress.toBase58()}) does not exist`);
      return;
    }
    // Every window of the feed's cadence whose commit phase may still be open, and any up to one cadence ahead. The
    // round account's existence is the truth, not the feed's current hours: those gate only opening, and a round opened
    // before an hour was dropped still runs and settles (set_feed_hours), so it is read like any other. The windows
    // are the schedule's own (operatingWindowAtOrAfter with every hour operating), all in one batched read.
    const everyWindow = { ...feed, hours: ALL_HOURS };
    const windows: bigint[] = [];
    for (
      let w = operatingWindowAtOrAfter(everyWindow, BigInt(now - horizonSecs));
      w !== null && w <= BigInt(now) + BigInt(feed.cadenceSecs);
      w = operatingWindowAtOrAfter(everyWindow, w + 1n)
    )
      windows.push(w);
    const addresses = windows.map((w) => oraclePda.round(feedAddress, w));
    const infos = await chain.accounts(addresses);
    for (const [i, info] of infos.entries()) {
      if (!info) continue;
      const round = decodeOracle("round", info);
      if (outcome(round).kind !== "pending") continue;
      if (BigInt(now) >= round.commitEnd - BigInt(commitMarginSecs)) continue;
      const added = store.discover({
        round: addresses[i]!.toBase58(),
        feed: feedAddress.toBase58(),
        feedName: name,
        windowStart: Number(round.windowStart),
        specHash: toHex(round.specHash),
        commitStart: Number(round.commitStart),
        commitEnd: Number(round.commitEnd),
        revealEnd: Number(round.revealEnd),
      });
      if (added) log.info(`round ${addresses[i]!.toBase58()}: ${name} window ${iso(round.windowStart)} discovered`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Chain steps

  #launchSteps(now: number): void {
    const due = this.#o.store
      .active()
      .filter((r) => !this.#steps.has(r.round) && this.#due(r, now))
      .sort((a, b) => PRIORITY[a.state]! - PRIORITY[b.state]! || a.commitEnd - b.commitEnd);
    for (const row of due) {
      // Reveals always launch (a missed reveal is penalized); commits and closes share the slots.
      const capped = [...this.#steps.keys()].filter((r) => this.#o.store.get(r)?.state !== "committed").length;
      if (row.state !== "committed" && capped >= this.#o.maxInFlight) continue;
      if (row.state === "revealed" || row.state === "unrevealed") this.#settleCheckedAt.set(row.round, localSecs());
      const task = this.#runStep(row).finally(() => this.#steps.delete(row.round));
      this.#steps.set(row.round, task);
    }
  }

  /**
   * Whether a round's next step can be due at chain time `now`, so the chain is read only then (public RPC endpoints
   * rate-limit per IP, and every verifier on a machine shares it): a prepared round from its commit phase on, a
   * committed one from its reveal phase on, a revealed or unrevealed one after its reveal phase every
   * `settleCheckSecs`; never while the round is backing off.
   */
  #due(row: RoundRow, now: number): boolean {
    if ((this.#backoff.get(row.round)?.atSecs ?? 0) > localSecs()) return false;
    switch (row.state) {
      case "prepared":
        return now >= row.commitStart;
      case "committed":
        return now >= row.commitEnd;
      case "revealed":
      case "unrevealed":
        return (
          now >= row.revealEnd &&
          localSecs() - (this.#settleCheckedAt.get(row.round) ?? -Infinity) >= this.#o.settleCheckSecs
        );
      default:
        return false;
    }
  }

  async #runStep(row: RoundRow): Promise<void> {
    const { chain, verifier, store, log } = this.#o;
    try {
      const roundKey = new PublicKey(row.round);
      // One snapshot: the round, our commit, and the chain's clock at that same slot, from which the phase is read.
      const [roundInfo, commitInfo, clockInfo] = await chain.accounts([
        roundKey,
        oraclePda.commit(roundKey, verifier),
        SYSVAR_CLOCK_PUBKEY,
      ]);
      if (!clockInfo) throw new Error("the Clock sysvar reads as missing");
      const now = clockUnixTimestamp(clockInfo);
      await this.#step(
        row,
        now,
        roundInfo ? decodeOracle("round", roundInfo) : null,
        commitInfo ? decodeOracle("commit", commitInfo) : null,
      );
      this.#backoff.delete(row.round);
    } catch (e) {
      const failures = (this.#backoff.get(row.round)?.failures ?? 0) + 1;
      const wait = Math.min(this.#o.backoffSecs * 2 ** (failures - 1), 60);
      this.#backoff.set(row.round, { failures, atSecs: localSecs() + wait });
      log.warn(`round ${row.round} (${row.state}): ${message(e)}; retrying in ${wait} s`);
      store.note(row.round, message(e));
    }
  }

  /** Whether the round's account can have been closed by `now` (no round is closed before this after its window). */
  #maybeClosed(row: RoundRow, now: number): boolean {
    return now >= row.windowStart + MIN_ROUND_RETENTION_SECS;
  }

  /** A missing account where one must exist: alarm, and retry (a lagging or wrong endpoint is not a decision). */
  #missing(row: RoundRow, what: string): never {
    this.#notice(row, "error", `${what} reads as missing; retrying`);
    throw new Error(`${what} reads as missing`);
  }

  async #step(row: RoundRow, now: number, round: Round | null, commit: Commit | null): Promise<void> {
    const { chain, store, operator, verifier, log } = this.#o;
    const roundKey = new PublicKey(row.round);
    switch (row.state) {
      case "prepared": {
        if (!round) {
          if (!this.#maybeClosed(row, now)) this.#missing(row, "the round");
          store.missed(row.round, "the round was closed before our commit was seen");
          return;
        }
        if (commit) {
          if (toHex(commit.commitment) === row.commitment) {
            store.committed(row.round, row.commitSig);
            log.info(`round ${row.round}: our commitment is on chain`);
          } else {
            store.conflict(row.round, `on-chain commitment ${toHex(commit.commitment)} is not ours`);
            log.error(`round ${row.round}: a commit by this verifier that this store did not make; not revealing`);
          }
          return;
        }
        const ph = phase(round, now);
        if (ph === "open" || ph === "observing") return;
        if (ph === "reveal") {
          // The commit phase is over, but a commit sent near its end may still show up on this endpoint: wait for
          // the reveal phase to end before giving it up.
          if (row.commitSig) this.#notice(row, "warn", `our commit ${row.commitSig} is not seen yet`);
          return;
        }
        if (ph !== "commit") {
          // Past the reveal phase with no commit account: it never landed, or it landed and was closed since.
          if (row.commitSig && (await chain.signatureLanded(row.commitSig))) {
            store.committed(row.round, row.commitSig);
            log.error(
              `round ${row.round}: our commit ${row.commitSig} landed but was never seen before the round ended`,
            );
            return;
          }
          store.missed(row.round, `the round ended (${ph}) without our commit`);
          log.error(`round ${row.round}: missed the commit phase`);
          return;
        }
        const ineligible = await this.#ineligible(round);
        if (ineligible) {
          store.missed(row.round, ineligible);
          log.error(`round ${row.round}: not committing: ${ineligible}`);
          return;
        }
        const ix = await oracleIx.commit({
          operator: operator.publicKey,
          verifier,
          round: roundKey,
          commitment: fromHex(row.commitment!),
        });
        let sig: string;
        try {
          sig = await chain.send([ix], [operator], { deadline: Number(round.commitEnd) });
        } catch (e) {
          if (e instanceof DeadlineReached && e.signature) store.sent(row.round, "commit", e.signature);
          if (!refusedBy(e, COMMIT_REFUSED)) throw e;
          store.missed(row.round, `the oracle refuses our commit: ${e.errorName}`);
          log.error(`round ${row.round}: the oracle refuses our commit (${e.errorName}); giving up`);
          return;
        }
        store.committed(row.round, sig);
        log.info(`round ${row.round}: committed ${describe(row.reading!)} (${sig})`);
        return;
      }
      case "committed": {
        if (!round) {
          if (!this.#maybeClosed(row, now)) this.#missing(row, "the round");
          store.unrevealed(row.round, "the round was closed before our reveal was seen");
          return;
        }
        if (commit?.reveal) return this.#revealed(row, row.revealSig);
        const ph = phase(round, now);
        if (ph === "open" || ph === "observing" || ph === "commit") {
          if (!commit) this.#missing(row, "our recorded commit");
          return;
        }
        if (ph !== "reveal") {
          // Past the reveal phase without a reveal on our commit. If the commit is gone (closed after settlement), a
          // reveal sent at the end of the phase may still have landed: look it up by signature.
          if (!commit && row.revealSig && (await chain.signatureLanded(row.revealSig)))
            return this.#revealed(row, row.revealSig);
          store.unrevealed(row.round, `the reveal phase ended (${ph}) before our reveal landed`);
          log.error(`round ${row.round}: committed but not revealed; the commit will be penalized`);
          return;
        }
        if (!commit) this.#missing(row, "our recorded commit");
        const ix = await oracleIx.reveal({
          operator: operator.publicKey,
          verifier,
          round: roundKey,
          reveal: revealOf(row.reading!),
          salt: fromHex(row.salt!),
        });
        let sig: string;
        try {
          sig = await chain.send([ix], [operator], { deadline: Number(round.revealEnd) });
        } catch (e) {
          if (e instanceof DeadlineReached && e.signature) store.sent(row.round, "reveal", e.signature);
          if (!refusedBy(e, REVEAL_REFUSED)) throw e;
          store.unrevealed(row.round, `the oracle refuses our reveal: ${e.errorName}`);
          log.error(`round ${row.round}: the oracle refuses our reveal (${e.errorName}); it will be penalized`);
          return;
        }
        return this.#revealed(row, sig);
      }
      case "revealed":
      case "unrevealed": {
        const done = (sig: string | null) =>
          row.state === "revealed" ? store.settled(row.round, sig) : store.forfeited(row.round, sig);
        if (!round) {
          if (!this.#maybeClosed(row, now)) this.#missing(row, "the round");
          return done(null);
        }
        const o = outcome(round);
        if (o.kind === "pending") return;
        if (!commit) return done(null);
        const { mint } = await fetchConfig(chain);
        const ix = await oracleIx.closeCommit({ mint, round: roundKey, verifier, payer: commit.payer });
        const sig = await chain.send([ix], [operator]);
        done(sig);
        log.info(
          `round ${row.round}: ${o.kind === "final" ? `final ${o.value}` : `failed (${o.reason})`}; ` +
            `our ${row.state === "revealed" ? "commit" : "unrevealed commit"} closed (${sig})`,
        );
        return;
      }
    }
  }

  /** Our reveal is on chain: publish the signed Reading (outbox) and record it. */
  #revealed(row: RoundRow, sig: string | null): void {
    const { store, log } = this.#o;
    store.enqueue(row.round, "revealed", this.#sign(row.reading!));
    store.revealed(row.round, sig);
    log.info(`round ${row.round}: revealed ${describe(row.reading!)}${sig ? ` (${sig})` : ""}`);
  }

  #sign(reading: Reading) {
    return signReading(reading, this.#o.verifier.toBase58(), this.#o.operator.secretKey.slice(0, 32));
  }

  /**
   * Why the oracle would refuse a commit by this verifier in `round`, from the Verifier and Config accounts (approved,
   * operated by this key, stake covering min_stake + exposure + this round's penalty); null if it would accept one.
   * A missing account is a read fault (startup checked the Verifier exists), so it throws and the caller retries.
   */
  async #ineligible(round: Round): Promise<string | null> {
    const { chain, verifier, operator } = this.#o;
    const [verifierInfo, configInfo] = await chain.accounts([verifier, oraclePda.config()]);
    if (!configInfo) throw new Error("the oracle config reads as missing");
    if (!verifierInfo) throw new Error(`the Verifier account ${verifier.toBase58()} reads as missing`);
    const v = decodeOracle("verifier", verifierInfo);
    const { params } = decodeOracle("config", configInfo);
    if (v.status !== "approved") return `the verifier is ${v.status}, not approved`;
    if (!v.operator.equals(operator.publicKey))
      return `the verifier's operator is ${v.operator.toBase58()}, not this key ${operator.publicKey.toBase58()}`;
    const floor = params.minStake + v.exposure + round.slashAmount;
    if (v.stake < floor)
      return `stake ${v.stake} is below the commit floor ${floor} (min stake + exposure + this round's penalty)`;
    return null;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Reading

  #launchRead(now: number): void {
    if (this.#reading) return;
    const next = this.#nextToRead(now);
    if (!next) return;
    this.#reading = this.#read(next).finally(() => {
      this.#reading = null;
    });
  }

  #nextToRead(now: number): RoundRow | null {
    for (const row of this.#o.store.active()) {
      if (row.state !== "pending") continue;
      if (now >= row.commitEnd - this.#o.commitMarginSecs) {
        this.#abstain(row, "no committable Reading before the commit deadline");
        continue;
      }
      const spec = this.#spec(row);
      if (!spec) continue;
      if (now < row.windowStart + spec.spec.window.lengthS + spec.spec.window.postrollS) continue;
      if ((this.#retryReadAt.get(row.round) ?? 0) > Date.now()) continue;
      return row;
    }
    return null;
  }

  /** The round's spec from specs/<hash>.json, verified against the hash; abstains if it is missing or differs. */
  #spec(row: RoundRow): EncodedSpec | null {
    const cached = this.#specs.get(row.specHash);
    if (cached) return cached;
    const path = join(this.#o.specsDir, `${row.specHash}.json`);
    try {
      const spec = decodeSpec(readFileSync(path));
      if (spec.hash !== row.specHash) throw new Error(`hashes to ${spec.hash}`);
      this.#specs.set(row.specHash, spec);
      return spec;
    } catch (e) {
      this.#abstain(row, `refusing the spec ${path}: ${message(e)}`);
      return null;
    }
  }

  #abstain(row: RoundRow, reason: string) {
    const { store, log } = this.#o;
    store.abstained(row.round, reason);
    this.#retryReadAt.delete(row.round);
    const streak = store.consecutiveAbstentions().get(row.feedName) ?? 1;
    log.error(
      `round ${row.round}: abstained on ${row.feedName} window ${iso(row.windowStart)}: ${reason} ` +
        `(${streak} consecutive abstention${streak === 1 ? "" : "s"} on ${row.feedName})`,
    );
  }

  /** One read attempt; whatever goes wrong is recorded and retried (deadline permitting), never left unhandled. */
  async #read(row: RoundRow): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.#readOnce(row, startedAt);
    } catch (e) {
      this.#o.store.recordRead({
        round: row.round,
        startedAt,
        lockWaitMs: 0,
        engineMs: 0,
        exitCode: null,
        status: null,
        detail: `read failed: ${message(e)}`,
        source: null,
      });
      this.#o.log.warn(`round ${row.round}: read failed: ${message(e)}; retrying`);
      this.#retryReadAt.set(row.round, Date.now() + this.#o.retryDelaySecs * 1000);
    }
  }

  async #readOnce(row: RoundRow, startedAt: number): Promise<void> {
    const { chain, store, engine, lock, verifier, log, commitMarginSecs, retryDelaySecs, archiveDir } = this.#o;
    const spec = this.#spec(row);
    if (!spec) return;
    const roundKey = new PublicKey(row.round);
    const round = await fetchOracleAccount(chain, "round", roundKey);
    if (!round) this.#missing(row, "the round");
    const ineligible = await this.#ineligible(round);
    if (ineligible) return this.#abstain(row, ineligible);

    const now = await chain.now();
    // Chain deadline → local epoch ms: the lock wait ends then, and no engine runs past it.
    const deadlineMs = Date.now() + (row.commitEnd - commitMarginSecs - now) * 1000;
    const held = await lock.acquire(deadlineMs);
    const lockWaitMs = Date.now() - startedAt;
    if (!held) {
      store.recordRead({
        round: row.round,
        startedAt,
        lockWaitMs,
        engineMs: 0,
        exitCode: null,
        status: null,
        detail: "engine lock held until the deadline",
        source: formatSource(round.source),
      });
      return; // the next pass abstains: the deadline has passed
    }
    let result;
    const engineStart = Date.now();
    try {
      log.info(
        `round ${row.round}: reading ${row.feedName} window ${iso(row.windowStart)} (lock wait ${lockWaitMs} ms)`,
      );
      result = await engine.read({
        specPath: join(this.#o.specsDir, `${row.specHash}.json`),
        blobsDir: join(this.#o.specsDir, "blobs"),
        startMs: row.windowStart * 1000,
        source: round.source,
        saveDir: join(archiveDir, row.round),
        // This holder's own budget, within the round's deadline.
        deadlineMs: Math.min(deadlineMs, engineStart + this.#o.readBudgetSecs * 1000),
        signal: this.#shutdown.signal,
      });
    } finally {
      held.release();
    }
    const engineMs = Date.now() - engineStart;

    let reading: Reading | null = null;
    let detail: string | null = null;
    if (result.kind === "reading") {
      try {
        if (result.reading.window.startMs !== row.windowStart * 1000)
          throw new Error(`reading is for ${result.reading.window.startMs}, not ${row.windowStart * 1000}`);
        checkReading(result.reading, spec, round.source);
        reading = result.reading;
      } catch (e) {
        detail = `engine printed a Reading that does not check: ${message(e)}`;
      }
    } else detail = `exit ${result.exitCode ?? "killed"}: ${result.detail}`;
    store.recordRead({
      round: row.round,
      startedAt,
      lockWaitMs,
      engineMs,
      exitCode: result.kind === "reading" ? 0 : result.exitCode,
      status: reading?.status ?? null,
      detail,
      source: formatSource(round.source),
    });

    if (reading && isFootageDerived(reading.status)) {
      const salt = this.#o.randomSalt();
      const c = commitment({
        round: roundKey.toBytes(),
        verifier: verifier.toBytes(),
        reveal: revealOf(reading),
        salt,
      });
      store.prepare(row.round, reading, toHex(salt), toHex(c));
      log.info(`round ${row.round}: read ${describe(reading)} in ${(engineMs / 1000).toFixed(1)} s; ready to commit`);
      return;
    }
    if (reading) {
      store.enqueue(row.round, "observation", this.#sign(reading));
      log.warn(`round ${row.round}: ${reading.status} (not committable); retrying until the deadline`);
    } else log.warn(`round ${row.round}: no Reading (${detail}); retrying until the deadline`);
    this.#retryReadAt.set(row.round, Date.now() + retryDelaySecs * 1000);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Archive

  /**
   * Deletes the segment archive of finished rounds whose account has been closed (a bounded batch per pass: only
   * rounds past their retention horizon can have been closed).
   */
  async cleanup(now: number): Promise<void> {
    const { chain, store, archiveDir, log } = this.#o;
    const rows = store.archivedRounds(now - MIN_ROUND_RETENTION_SECS + 1, 100);
    if (rows.length === 0) return;
    const infos = await chain.accounts(rows.map((r) => new PublicKey(r.round)));
    for (const [i, row] of rows.entries()) {
      if (infos[i]) continue;
      await rm(join(archiveDir, row.round), { recursive: true, force: true });
      store.archiveDeleted(row.round);
      log.info(`round ${row.round}: closed on chain; archive deleted`);
    }
  }
}

const iso = (unixSecs: bigint | number) => new Date(Number(unixSecs) * 1000).toISOString();

function describe(r: Reading): string {
  return r.status === "ok" ? `ok ${r.value}` : r.status;
}
