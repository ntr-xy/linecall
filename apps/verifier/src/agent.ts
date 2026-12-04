// One verifier key's agent. Each pass (`tick`):
//   1. discover: the rounds the keeper opened on the feeds this verifier serves (derived from each feed's cadence;
//      the agent never opens rounds);
//   2. reconcile: for every round with chain work left, read the Round and our Commit account and take the one step
//      the chain's state and the round's phase call for (commit, reveal, close our commit), recording the result;
//   3. read: if no read is running, start one for the oldest pending round whose window has ended, holding the
//      machine-wide engine lock for the engine run only;
//   4. clean up the archived segments of rounds whose account has been closed.
//
// Commitment policy (architecture §12): only footage-derived Readings (`isFootageDerived`: ok, view_mismatch) are
// committed. On a failure Reading (feed_down, missing_segments) or any engine exit without a Reading, the agent
// retries until `commitMarginSecs` before the commit deadline and then abstains: it never commits without a
// committable Reading in hand, since a commit that cannot be revealed is penalized. Failure Readings are signed and
// queued in the outbox as uncommitted observations. Consecutive abstentions per feed are logged at error level.
//
// Crash safety: the Reading, salt and commitment are stored in one write before the commit is built (store.ts), and
// every step re-reads the chain first, so a restart after a crash at any point resumes from the chain's state and
// the stored secrets, and a round's salt is generated exactly once.

import {
  fetchOracleAccount,
  isAligned,
  nextWindowAfter,
  oracleIx,
  oraclePda,
  outcome,
  phase,
  decodeOracle,
  fetchConfig,
  type Chain,
  type Commit,
  type Round,
} from "@parallax/chain";
import {
  checkReading,
  commitment,
  decodeSpec,
  fromHex,
  isFootageDerived,
  revealOf,
  signReading,
  toHex,
  type EncodedSpec,
  type Reading,
} from "@parallax/core";
import { PublicKey, type Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ReadingEngine } from "./engine";
import type { MachineLock } from "./lock";
import type { Logger } from "./log";
import { ACTIVE_STATES, type RoundRow, type Store } from "./store";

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
  /** Holds specs/<hash>.json. */
  specsDir: string;
  /** Per-round segment archives (`<archiveDir>/<round>`). */
  archiveDir: string;
  log: Logger;
  /** Stop reading (and abstain) this long before the commit deadline, leaving time to commit. Default 45 s. */
  commitMarginSecs?: number;
  /** Wait between engine attempts of one round. Default 15 s. */
  retryDelaySecs?: number;
  /** Look for new rounds this often. Default 30 s. */
  discoverEverySecs?: number;
  /** Look for closed rounds' archives this often. Default 300 s. */
  cleanupEverySecs?: number;
  /** After the reveal phase, look for the round's settlement this often (someone else finalizes). Default 60 s. */
  settleCheckSecs?: number;
  /** Random salts (tests inject a recording source). */
  randomSalt?: () => Uint8Array;
};

/** Seconds since the epoch, local clock. Only for pacing local work; phases always use the chain's clock. */
const localSecs = () => Date.now() / 1000;

export class Agent {
  readonly #o: Required<AgentOptions>;
  #reading: Promise<void> | null = null;
  #retryAt = new Map<string, number>();
  #lastDiscover = -Infinity;
  #lastCleanup = -Infinity;
  #specs = new Map<string, EncodedSpec>();
  #shutdown = new AbortController();
  #settleCheckedAt = new Map<string, number>();

  constructor(options: AgentOptions) {
    this.#o = {
      commitMarginSecs: 45,
      retryDelaySecs: 15,
      discoverEverySecs: 30,
      cleanupEverySecs: 300,
      settleCheckSecs: 60,
      randomSalt: () => crypto.getRandomValues(new Uint8Array(32)),
      ...options,
    };
  }

  get store(): Store {
    return this.#o.store;
  }

  /** One pass. Errors of one round are logged and noted, never stop the others. */
  async tick(): Promise<void> {
    const now = await this.#o.chain.now();
    if (localSecs() - this.#lastDiscover >= this.#o.discoverEverySecs) {
      await this.discover(now);
      this.#lastDiscover = localSecs();
    }
    await this.reconcile(now);
    if (!this.#reading) {
      const next = this.#nextToRead(now);
      if (next)
        this.#reading = this.#read(next).finally(() => {
          this.#reading = null;
        });
    }
    if (localSecs() - this.#lastCleanup >= this.#o.cleanupEverySecs) {
      await this.cleanup();
      this.#lastCleanup = localSecs();
    }
  }

  /** Waits for a running read to finish (tests, shutdown). */
  async idle(): Promise<void> {
    await this.#reading;
  }

  /** Kills a running engine (its round is retried by the next process, deadline permitting) and waits for it. */
  async stop(): Promise<void> {
    this.#shutdown.abort();
    await this.idle();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Discovery

  /** Records rounds opened on our feeds whose commit phase is still ahead (minus the margin). */
  async discover(now: number): Promise<void> {
    const { chain, store, feeds, log, commitMarginSecs } = this.#o;
    const config = await fetchConfig(chain);
    const { observeSecs, commitSecs } = config.params.phases;
    for (const name of feeds) {
      const feedAddress = oraclePda.feed(name);
      const feed = await fetchOracleAccount(chain, "feed", feedAddress);
      if (!feed) {
        log.error(`feed ${name} (${feedAddress.toBase58()}) does not exist`);
        continue;
      }
      // Every window whose commit phase may still be open, plus the next one.
      const windows: bigint[] = [];
      for (
        let w = nextWindowAfter(feed, BigInt(now - observeSecs - commitSecs) - 1n);
        w <= BigInt(now) + BigInt(feed.cadenceSecs);
        w += BigInt(feed.cadenceSecs)
      )
        if (isAligned(feed, w)) windows.push(w);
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
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Chain steps

  async reconcile(now: number): Promise<void> {
    const { chain, store, verifier, log } = this.#o;
    const rows = store.active().filter((r) => this.#due(r, now));
    if (rows.length === 0) return;
    const rounds = rows.map((r) => new PublicKey(r.round));
    const infos = await chain.accounts(rounds.flatMap((round) => [round, oraclePda.commit(round, verifier)]));
    for (const [i, row] of rows.entries()) {
      const roundInfo = infos[2 * i];
      const commitInfo = infos[2 * i + 1];
      try {
        await this.#step(
          row,
          now,
          roundInfo ? decodeOracle("round", roundInfo) : null,
          commitInfo ? decodeOracle("commit", commitInfo) : null,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.warn(`round ${row.round} (${row.state}): ${msg}`);
        store.note(row.round, msg);
      }
    }
  }

  /**
   * Whether a round's next step can be due at chain time `now`, so the chain is read only then (public RPC endpoints
   * rate-limit per IP, and every verifier on a machine shares it): a prepared round from its commit phase on, a
   * committed one from its reveal phase on, a revealed one after its reveal phase every `settleCheckSecs`.
   */
  #due(row: RoundRow, now: number): boolean {
    switch (row.state) {
      case "prepared":
        return now >= row.commitStart;
      case "committed":
        return now >= row.commitEnd;
      case "revealed": {
        if (now < row.revealEnd) return false;
        const last = this.#settleCheckedAt.get(row.round) ?? -Infinity;
        if (localSecs() - last < this.#o.settleCheckSecs) return false;
        this.#settleCheckedAt.set(row.round, localSecs());
        return true;
      }
      default:
        return false;
    }
  }

  async #step(row: RoundRow, now: number, round: Round | null, commit: Commit | null): Promise<void> {
    const { chain, store, operator, verifier, log } = this.#o;
    const roundKey = new PublicKey(row.round);
    const ph = round ? phase(round, now) : null;
    switch (row.state) {
      case "prepared": {
        if (commit) {
          if (toHex(commit.commitment) === row.commitment) {
            store.committed(row.round, null);
            log.info(`round ${row.round}: our commitment is on chain`);
          } else {
            store.conflict(row.round, `on-chain commitment ${toHex(commit.commitment)} is not ours`);
            log.error(`round ${row.round}: a commit by this verifier that this store did not make; not revealing`);
          }
          return;
        }
        if (ph === "open" || ph === "observing") return;
        if (ph !== "commit") {
          store.missed(row.round, `commit phase over (${ph ?? "round closed"}) before our commit landed`);
          log.error(`round ${row.round}: missed the commit phase`);
          return;
        }
        const ix = await oracleIx.commit({
          operator: operator.publicKey,
          verifier,
          round: roundKey,
          commitment: fromHex(row.commitment!),
        });
        const sig = await chain.send([ix], [operator]);
        store.committed(row.round, sig);
        log.info(`round ${row.round}: committed ${describe(row.reading!)} (${sig})`);
        return;
      }
      case "committed": {
        if (commit?.reveal) {
          await this.#revealed(row, null);
          return;
        }
        if (ph === "commit") return;
        if (ph !== "reveal" || !commit) {
          store.unrevealed(row.round, `reveal phase over (${ph ?? "round closed"}) before our reveal landed`);
          log.error(`round ${row.round}: committed but not revealed; the commit will be penalized`);
          return;
        }
        const ix = await oracleIx.reveal({
          operator: operator.publicKey,
          verifier,
          round: roundKey,
          reveal: revealOf(row.reading!),
          salt: fromHex(row.salt!),
        });
        await this.#revealed(row, await chain.send([ix], [operator]));
        return;
      }
      case "revealed": {
        if (round && outcome(round).kind === "pending") return;
        if (!round || !commit) {
          store.settled(row.round, null);
          return;
        }
        const { mint } = await fetchConfig(chain);
        const ix = await oracleIx.closeCommit({ mint, round: roundKey, verifier, payer: commit.payer });
        const sig = await chain.send([ix], [operator]);
        store.settled(row.round, sig);
        const o = outcome(round);
        log.info(
          `round ${row.round}: settled ${o.kind === "final" ? `final ${o.value}` : `failed (${o.kind === "failed" ? o.reason : ""})`}; commit closed (${sig})`,
        );
        return;
      }
    }
  }

  /** Our reveal is on chain: publish the signed Reading (outbox) and record it. */
  async #revealed(row: RoundRow, sig: string | null) {
    const { store, log } = this.#o;
    store.enqueue(row.round, "revealed", this.#sign(row.reading!));
    store.revealed(row.round, sig);
    log.info(`round ${row.round}: revealed ${describe(row.reading!)}${sig ? ` (${sig})` : ""}`);
  }

  #sign(reading: Reading) {
    return signReading(reading, this.#o.verifier.toBase58(), this.#o.operator.secretKey.slice(0, 32));
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Reading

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
      if ((this.#retryAt.get(row.round) ?? 0) > Date.now()) continue;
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
      this.#abstain(row, `refusing the spec ${path}: ${(e as Error).message}`);
      return null;
    }
  }

  #abstain(row: RoundRow, reason: string) {
    const { store, log } = this.#o;
    store.abstained(row.round, reason);
    this.#retryAt.delete(row.round);
    const streak = store.consecutiveAbstentions().get(row.feedName) ?? 1;
    log.error(
      `round ${row.round}: abstained on ${row.feedName} window ${iso(row.windowStart)}: ${reason} ` +
        `(${streak} consecutive abstention${streak === 1 ? "" : "s"} on ${row.feedName})`,
    );
  }

  async #read(row: RoundRow): Promise<void> {
    const { chain, store, engine, lock, verifier, log, commitMarginSecs, retryDelaySecs, archiveDir } = this.#o;
    const spec = this.#spec(row);
    if (!spec) return;
    const now = await chain.now();
    // Chain deadline → local epoch ms (the engine is killed then; the lock wait ends then).
    const deadlineMs = Date.now() + (row.commitEnd - commitMarginSecs - now) * 1000;
    const startedAt = Date.now();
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
        startMs: row.windowStart * 1000,
        saveDir: join(archiveDir, row.round),
        deadlineMs,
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
        checkReading(result.reading, spec);
        reading = result.reading;
      } catch (e) {
        detail = `engine printed a Reading that does not check: ${(e as Error).message}`;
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
    });

    if (reading && isFootageDerived(reading.status)) {
      const salt = this.#o.randomSalt();
      const c = commitment({
        round: new PublicKey(row.round).toBytes(),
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
    this.#retryAt.set(row.round, Date.now() + retryDelaySecs * 1000);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Archive

  /** Deletes the segment archive of every round that no longer needs it: its account has been closed. */
  async cleanup(): Promise<void> {
    const { chain, store, archiveDir, log } = this.#o;
    const rows = store.archivedRounds().filter((r) => !(ACTIVE_STATES as readonly string[]).includes(r.state));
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
