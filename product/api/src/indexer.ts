// The indexer (DESIGN.md §1-§3). Two independent jobs, one poll:
//
//   reconcile  current state: every Feed, Round, Commit, Verifier and adapter Market account, and our markets' pm-AMM
//              accounts, read at finalized and written wholesale (a closed account disappears), with the chain clock;
//              at most every `reconcileSecs`, liquidity positions per market when due.
//   history    for the oracle, the adapter and each of our pm-AMM markets in turn (round-robin, a pass cut short
//              resuming after the address it was cut in): the finalized signatures newer than the address's cursor,
//              oldest first, at most `perAddressPerPass` per pass; each transaction's rows (readTransaction) and the
//              cursor move in one SQLite transaction. Rows are insert-or-ignore and a pure function of the transaction
//              and the set of our markets, so order, overlap and restarts change nothing (backfill == live).
//   programs   our programs' deployments (@parallax/chain readDeployments), at most every `programsSecs`: a job of its
//              own, so a failure there never holds up the index; a failed read keeps the last one and records why.
//
// Each signature is fetched at most once whichever addresses list it: a transaction already read is not fetched again
// (its row is the marker), and a successful one that executed pm-AMM keeps its recorded form, from which it is
// re-attributed when another address lists it (the set of our markets may have grown). A failed transaction is
// recorded from its listing, without a fetch. Every RPC call is paid from the RPC budget (budget.ts).
//
// A transaction that cannot be read (an event of ours that does not decode, a pm-AMM instruction that cannot be
// attributed) halts its address there: nothing of it is written, the cursor stays, the halt is recorded and logged at
// ERROR, and the next poll retries it from the bytes held (a restart fetches it again). Other addresses go on.
//
// What a sync pass changed (accounts whose bytes changed, appeared or disappeared; events and flows newly written)
// goes to the change listeners as topics (changes.ts), once, at the end of the pass.

import type { Database } from "bun:sqlite";
import {
  accountFilter,
  decodeLpPosition,
  decodeOracle,
  decodePmamm,
  decodePmAmmMarket,
  EventDecodeError,
  oracleDiscriminator,
  ORACLE_PROGRAM_ID,
  PM_AMM_PROGRAM_ID,
  pmAmmPda,
  PMAMM_PROGRAM_ID,
  readDeployments,
  recordedTransactionFromJson,
  recordedTransactionToJson,
  transactionAccountKeys,
  transactionEvents,
  type Chain,
  type ChainHistory,
  type Commit,
  type OracleAccountName,
  type ProgramDeployment,
  type ProgramEvent,
  type RecordedTransaction,
  type Round,
  type SignatureInfo,
} from "@parallax/chain";
import { toHex } from "@parallax/core";
import { unpackAccount, unpackMint } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { AttributionError, ourMarketsOf, pmAmmFlows, type OurMarkets, type PmFlow } from "./attribution";
import { Touched, type Change } from "./changes";
import { toJson, type Json } from "./json";
import type { Logger } from "./log";

/** What a transaction yields for the index. */
export type ReadTransaction = {
  signature: string;
  slot: number;
  blockTime: number | null;
  failed: boolean;
  events: ProgramEvent[];
  flows: PmFlow[];
};

/** Why ingestion stopped at a transaction. */
export class IngestHalt extends Error {
  override name = "IngestHalt";
}

/**
 * A transaction the RPC served without what reading it needs: refused, not read. The pass fails (health reports it)
 * and the next poll fetches it again; nothing of it is kept.
 */
export class IncompleteTransaction extends Error {
  override name = "IncompleteTransaction";
}

/**
 * Refuses a fetched transaction any of whose inner instructions lacks its stack height: without them an instruction
 * invoked by CPI has no exact subtree (DESIGN.md §3), and every transaction of our (recent) programs has them.
 */
function requireStackHeights(tx: RecordedTransaction): void {
  for (const inner of tx.meta?.innerInstructions ?? [])
    if (inner.instructions.some((ix) => ix.stackHeight === null))
      throw new IncompleteTransaction(
        `${tx.signature} was served without its inner instructions' stack heights: refused, fetched again next poll`,
      );
}

/**
 * The transaction's events and its pm-AMM flows on our markets (`ours`): none if it failed. Throws IngestHalt when it
 * cannot be read in full.
 */
export function readTransaction(tx: RecordedTransaction, ours: OurMarkets): ReadTransaction {
  const base = { signature: tx.signature, slot: tx.slot, blockTime: tx.blockTime };
  try {
    const got = transactionEvents(tx);
    if (got.status === "failed") return { ...base, failed: true, events: [], flows: [] };
    return { ...base, failed: false, events: got.events, flows: pmAmmFlows(tx, ours) };
  } catch (e) {
    if (e instanceof EventDecodeError || e instanceof AttributionError)
      throw new IngestHalt(`${e.name}: ${e.message}`, { cause: e });
    throw e;
  }
}

export type Halt = { address: string; signature: string; error: string };

/** Whether the transaction executed a pm-AMM instruction (top-level or inner): only those can carry flows. */
function executesPmAmm(tx: RecordedTransaction): boolean {
  const keys = transactionAccountKeys(tx);
  const isPmAmm = (i: number) => keys[i]?.equals(PM_AMM_PROGRAM_ID) ?? false;
  return (
    tx.transaction.message.instructions.some((ix) => isPmAmm(ix.programIdIndex)) ||
    (tx.meta?.innerInstructions ?? []).some((inner) => inner.instructions.some((ix) => isPmAmm(ix.programIdIndex)))
  );
}

/**
 * An address's listed signatures not yet ingested, oldest first (in memory: a restart lists again from the cursor).
 * `listedTo`: the newest signature listed when everything newer than the cursor up to it is in `queue`; undefined when
 * `queue` holds only the oldest part (a backlog over `maxQueued`), so the next listing starts from the cursor again.
 */
type Listing = { queue: SignatureInfo[]; listedTo: string | undefined };

/** Accounts by address: the key they touch (themselves, or a commit's round) and their served value. */
type SnapshotRows = Map<string, { key: string; value: string }>;
type Snapshot = Record<"feeds" | "rounds" | "commits" | "markets" | "pmAmmMarkets", SnapshotRows>;
export type PassState = { at: number; ok: true } | { at: number; ok: false; error: string };

export type IndexerOptions = {
  db: Database;
  chain: Chain;
  history: ChainHistory;
  log: Logger;
  /** Signatures per page (getSignaturesForAddress allows up to 1000). */
  pageSize?: number;
  /** Transactions ingested per address per pass, at most (default 100); the rest wait for the next pass. */
  perAddressPerPass?: number;
  /** Listed signatures held per address, at most (default 5000); beyond, the oldest are kept and listed again later. */
  maxQueued?: number;
  /** The reconcile runs at most this often (default 0: every sync). */
  reconcileSecs?: number;
  /** Our programs' deployments are read at most this often (default 0: every sync). */
  programsSecs?: number;
  /** A live market's liquidity positions are read at most this often (default 0: every reconcile). */
  lpPollSecs?: number;
  /**
   * How often a resolved market's history and liquidity positions are read (default 600 s); a live market's history,
   * every poll. History stays complete (a settled market is still read, less often).
   */
  settledPollSecs?: number;
  /** Local time, unix seconds (tests). */
  clock?: () => number;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The adapter market, round and feed an event names, when it names one. */
function eventKeys(e: ProgramEvent): { round: string | null; feed: string | null; market: string | null } {
  const data = e.data as Record<string, unknown>;
  const key = (field: string) => (data[field] instanceof PublicKey ? (data[field] as PublicKey).toBase58() : null);
  return { round: key("round"), feed: key("feed"), market: e.program === "pmamm" ? key("market") : null };
}

export class Indexer {
  readonly #db: Database;
  readonly #chain: Chain;
  readonly #history: ChainHistory;
  readonly #log: Logger;
  readonly #pageSize: number;
  readonly #perAddress: number;
  readonly #maxQueued: number;
  readonly #reconcileSecs: number;
  readonly #programsSecs: number;
  readonly #lpPollSecs: number;
  readonly #clock: () => number;
  readonly #listings = new Map<string, Listing>();
  /** Fetched transactions an address halted at, by signature: retried from these bytes, not fetched again. */
  readonly #held = new Map<string, RecordedTransaction>();
  /**
   * The followed address whose history turn began last: the next pass starts after it (round-robin). A turn counts as
   * taken when it begins, so a pass cut short inside one (the RPC budget spent, an error) resumes after that address.
   */
  #lastTurn: string | null = null;
  /** Transactions fetched since start (tests, logs). */
  fetched = 0;
  #running: Promise<void> | null = null;
  #again = false;
  #timer: ReturnType<typeof setInterval> | null = null;
  /** The last reconcile and history pass (local clock), for health. */
  lastReconcile: PassState | null = null;
  lastHistory: PassState | null = null;
  /** The last read of our programs' deployments (local clock), for health. */
  lastPrograms: PassState | null = null;
  /** When each per-market read last ran (local clock): `history <market>`, `lp <market>`. */
  readonly #polled = new Map<string, number>();
  readonly #settledPollSecs: number;
  /** The chain clock at the last reconcile, and the local time then. */
  #chainClock: { chainNow: number; localAt: number } | null = null;
  readonly #listeners = new Set<(changes: Change[]) => void>();
  /** What the running sync pass has changed so far (emitted once, at its end); null outside a sync. */
  #passTouched: Touched | null = null;

  constructor(o: IndexerOptions) {
    this.#db = o.db;
    this.#chain = o.chain;
    this.#history = o.history;
    this.#log = o.log;
    this.#pageSize = o.pageSize ?? 1000;
    this.#perAddress = o.perAddressPerPass ?? 100;
    this.#maxQueued = o.maxQueued ?? 5000;
    this.#reconcileSecs = o.reconcileSecs ?? 0;
    this.#programsSecs = o.programsSecs ?? 0;
    this.#lpPollSecs = o.lpPollSecs ?? 0;
    this.#settledPollSecs = o.settledPollSecs ?? 600;
    this.#clock = o.clock ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Chain time now, estimated from the last reconcile's clock reading (null before the first). */
  chainNow(): number | null {
    const c = this.#chainClock;
    if (c) return c.chainNow + (this.#clock() - c.localAt);
    const row = this.#db.query("SELECT chain_now FROM reconciled WHERE id = 1").get() as { chain_now: number } | null;
    return row?.chain_now ?? null;
  }

  /** Calls `listener` with what each reconcile and history pass changed; returns its removal. */
  onChange(listener: (changes: Change[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** A job's record of what it changes: the sync pass's, or its own when run alone (`done` emits it then). */
  #touched(): { touched: Touched; done: () => void } {
    const pass = this.#passTouched;
    if (pass) return { touched: pass, done: () => {} };
    const own = new Touched();
    return { touched: own, done: () => this.#emit(own) };
  }

  #emit(touched: Touched): void {
    if (touched.empty || this.#listeners.size === 0) return;
    const changes = touched.changes(this.#db, (what) => this.#log.error(`change stream: cannot place ${what}`));
    if (changes.length === 0) return;
    for (const listener of this.#listeners)
      try {
        listener(changes);
      } catch (e) {
        this.#log.error(`change listener failed: ${message(e)}`);
      }
  }

  /** The recorded halts, one per halted address. */
  halts(): Halt[] {
    return this.#db.query("SELECT address, signature, error FROM halts ORDER BY address").all() as Halt[];
  }

  /** Whether a periodic read (`key`) is due: never run yet, or last run at least `everySecs` ago. */
  #due(key: string, everySecs: number): boolean {
    const last = this.#polled.get(key);
    return last === undefined || this.#clock() - last >= everySecs;
  }

  /** Our pm-AMM markets that are resolved, by their pm-AMM account (as of the last reconcile). */
  #settledMarkets(): Set<string> {
    const rows = this.#db.query("SELECT address, data FROM pm_amm_market_accounts").all() as {
      address: string;
      data: Uint8Array;
    }[];
    return new Set(
      rows.filter((r) => decodePmAmmMarket({ owner: PM_AMM_PROGRAM_ID, data: r.data }).resolved).map((r) => r.address),
    );
  }

  /** Our pm-AMM markets: named by an adapter Market account or a marketOpened event. */
  ourMarkets(): Set<string> {
    const rows = this.#db
      .query(
        `SELECT pm_amm_market AS m FROM market_accounts
         UNION SELECT json_extract(data, '$.pmAmmMarket') AS m FROM events WHERE name = 'marketOpened'`,
      )
      .all() as { m: string }[];
    return new Set(rows.map((r) => r.m));
  }

  /** Reconciles and reads history now and every `pollSecs`. */
  start(pollSecs: number): void {
    this.#timer = setInterval(() => void this.#background(), pollSecs * 1000);
    void this.#background();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  async #background(): Promise<void> {
    try {
      await this.sync();
    } catch (e) {
      this.#log.error(`sync failed (retried on the next poll): ${message(e)}`);
    }
  }

  /**
   * Reconciles the accounts, then reads every followed address's new history. Concurrent calls share one run, which
   * makes another pass if a call arrived during it. Rejects if either job failed (halts are not failures of the pass:
   * they are recorded, see `halts`).
   */
  sync(): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = (async () => {
      try {
        do {
          this.#again = false;
          const errors: string[] = [];
          this.#passTouched = new Touched();
          try {
            if (this.#due("reconcile", this.#reconcileSecs))
              await this.reconcile().catch((e) => errors.push(`reconcile: ${message(e)}`));
            await this.ingestHistory().catch((e) => errors.push(`history: ${message(e)}`));
            // Paced by attempts, not successes: a read that keeps failing (a provider refusing dataSlice, say) is retried
            // on the same cadence, its error served meanwhile, rather than on every poll at the credit budget's cost.
            if (this.#due("programs", this.#programsSecs)) {
              this.#polled.set("programs", this.#clock());
              await this.readPrograms().catch((e) => errors.push(`programs: ${message(e)}`));
            }
          } finally {
            const touched = this.#passTouched;
            this.#passTouched = null;
            this.#emit(touched);
          }
          if (errors.length > 0) throw new Error(errors.join("; "));
        } while (this.#again);
      } finally {
        this.#running = null;
      }
    })();
    return this.#running;
  }

  /** Current state from the accounts, replacing the previous snapshot in one SQLite transaction. */
  async reconcile(): Promise<void> {
    try {
      // One scan of every oracle account (getProgramAccounts costs the same filtered or not), split by discriminator;
      // the oracle's other accounts (config, reward pool) are not served.
      const [oracle, markets, chainNow] = await Promise.all([
        this.#chain.programAccounts(ORACLE_PROGRAM_ID, []),
        this.#chain.programAccounts(PMAMM_PROGRAM_ID, accountFilter("pmamm", "market")),
        this.#chain.now(),
      ]);
      const of = (name: OracleAccountName) => {
        const d = oracleDiscriminator(name);
        return oracle.filter(({ account }) => d.every((b, i) => account.data[i] === b));
      };
      const [feeds, rounds, commits, verifiers] = [of("feed"), of("round"), of("commit"), of("verifier")];
      // Every account must decode: an oracle- or adapter-owned account that does not is a client out of step with
      // the programs, and a partial view would be served as if it were whole.
      const feedRows = feeds.map(({ address, account }) => ({
        address,
        account,
        feed: decodeOracle("feed", account),
      }));
      const roundRows = rounds.map(({ address, account }) => ({
        address,
        account,
        round: decodeOracle("round", account),
      }));
      const commitRows = commits.map(({ address, account }) => ({
        address,
        account,
        commit: decodeOracle("commit", account),
      }));
      for (const v of verifiers) decodeOracle("verifier", v.account);
      const marketRows = markets.map(({ address, account }) => ({
        address,
        account,
        market: decodePmamm("market", account),
      }));
      // Each pm-AMM market of ours with its mints and vault (what a quote's solvency check reads).
      const pmAmmAddresses = marketRows.map((m) => m.market.pmAmmMarket);
      const related = pmAmmAddresses.flatMap((m) => {
        return [m, pmAmmPda.yesMint(m), pmAmmPda.noMint(m), pmAmmPda.vault(m)];
      });
      const fetched = await this.#chain.accounts(related);
      const pmAmm = pmAmmAddresses.map((address, i) => {
        const [m, yes, no, vault] = fetched.slice(4 * i, 4 * i + 4);
        if (!m || !yes || !no || !vault) throw new Error(`our pm-AMM market ${address.toBase58()} is missing accounts`);
        const market = decodePmAmmMarket(m);
        const supply = (a: typeof yes, at: PublicKey) => unpackMint(at, { ...a, data: Buffer.from(a.data) }).supply;
        return {
          address,
          account: m,
          resolved: market.resolved,
          yesSupply: supply(yes, related[4 * i + 1]!),
          noSupply: supply(no, related[4 * i + 2]!),
          vault: unpackAccount(related[4 * i + 3]!, { ...vault, data: Buffer.from(vault.data) }).amount,
        };
      });
      // Liquidity positions, per market when it is due (resolved markets change rarely: claims only).
      const due = pmAmm.filter((m) =>
        this.#due(`lp ${m.address.toBase58()}`, m.resolved ? this.#settledPollSecs : this.#lpPollSecs),
      );
      const positions = await Promise.all(
        due.map(async (m) => ({
          market: m.address,
          found: (
            await this.#chain.programAccounts(
              PM_AMM_PROGRAM_ID,
              accountFilter("pmAmm", "lpPosition", { market: m.address }),
            )
          ).map((p) => ({ ...p, position: decodeLpPosition(p.account) })),
        })),
      );
      const db = this.#db;
      const { touched, done } = this.#touched();
      db.transaction(() => {
        const before = this.#snapshot();
        for (const table of [
          "feed_accounts",
          "round_accounts",
          "commit_accounts",
          "market_accounts",
          "pm_amm_market_accounts",
          "verifier_accounts",
        ])
          db.exec(`DELETE FROM ${table}`);
        const bytes = (a: { data: Uint8Array }) => Uint8Array.from(a.data);
        const feed = db.query("INSERT INTO feed_accounts (address, name, data) VALUES (?, ?, ?)");
        for (const r of feedRows) feed.run(r.address.toBase58(), r.feed.name, bytes(r.account));
        const round = db.query("INSERT INTO round_accounts (address, feed, window_start, data) VALUES (?, ?, ?, ?)");
        for (const r of roundRows)
          round.run(r.address.toBase58(), r.round.feed.toBase58(), Number(r.round.windowStart), bytes(r.account));
        const commit = db.query("INSERT INTO commit_accounts (address, round, verifier, data) VALUES (?, ?, ?, ?)");
        for (const r of commitRows)
          commit.run(r.address.toBase58(), r.commit.round.toBase58(), r.commit.verifier.toBase58(), bytes(r.account));
        this.#recordCommits(commitRows, roundRows, chainNow);
        const market = db.query("INSERT INTO market_accounts (address, pm_amm_market, feed, data) VALUES (?, ?, ?, ?)");
        for (const r of marketRows)
          market.run(r.address.toBase58(), r.market.pmAmmMarket.toBase58(), r.market.feed.toBase58(), bytes(r.account));
        const pm = db.query(
          "INSERT INTO pm_amm_market_accounts (address, data, yes_supply, no_supply, vault) VALUES (?, ?, ?, ?, ?)",
        );
        for (const r of pmAmm)
          pm.run(r.address.toBase58(), bytes(r.account), `${r.yesSupply}`, `${r.noSupply}`, `${r.vault}`);
        const verifier = db.query("INSERT INTO verifier_accounts (address, data) VALUES (?, ?)");
        for (const v of verifiers) verifier.run(v.address.toBase58(), bytes(v.account));
        const lp = db.query(
          "INSERT INTO lp_position_accounts (address, pm_amm_market, owner, data) VALUES (?, ?, ?, ?)",
        );
        for (const { market, found } of positions) {
          db.query("DELETE FROM lp_position_accounts WHERE pm_amm_market = ?").run(market.toBase58());
          for (const p of found)
            lp.run(p.address.toBase58(), market.toBase58(), p.position.owner.toBase58(), bytes(p.account));
        }
        db.query(
          "INSERT INTO reconciled (id, chain_now) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET chain_now = excluded.chain_now",
        ).run(chainNow);
        this.#diff(before, this.#snapshot(), touched);
      })();
      done();
      this.#chainClock = { chainNow, localAt: this.#clock() };
      this.#polled.set("reconcile", this.#clock());
      for (const m of due) this.#polled.set(`lp ${m.address.toBase58()}`, this.#clock());
      this.lastReconcile = { at: this.#clock(), ok: true };
    } catch (e) {
      this.lastReconcile = { at: this.#clock(), ok: false, error: message(e) };
      throw e;
    }
  }

  /**
   * Reads our programs' deployments and replaces the last read with it; a failed read keeps the last one, records why
   * (`program_reads`, served with it) and rejects. Logs each program as first read, then what changed (its loader or
   * upgrade authority, its IDL's status), once.
   */
  async readPrograms(): Promise<void> {
    const db = this.#db;
    const at = this.#clock();
    let deployments: ProgramDeployment[];
    try {
      deployments = await readDeployments(this.#chain);
    } catch (e) {
      this.lastPrograms = { at, ok: false, error: message(e) };
      db.query(
        `INSERT INTO program_reads (id, attempted_at, ok, error) VALUES (1, ?, 0, ?)
         ON CONFLICT (id) DO UPDATE SET attempted_at = excluded.attempted_at, ok = 0, error = excluded.error`,
      ).run(at, message(e));
      throw e;
    }
    const rows = deployments.map((d) => {
      const s = d.state;
      return {
        name: d.name,
        id: d.id.toBase58(),
        loader: s.loader,
        programData: "programData" in s ? s.programData.toBase58() : null,
        upgradeAuthority: s.loader === "upgradeable" ? (s.upgradeAuthority?.toBase58() ?? null) : null,
        deploySlot: s.loader === "upgradeable" ? s.deploySlot : null,
        idlStatus: d.idl.status,
        idlMetadata: d.idl.metadataAddress.toBase58(),
        idlReason: d.idl.status === "unreadable" ? d.idl.reason : null,
      };
    });
    const before = new Map(
      (
        db.query("SELECT name, loader, upgrade_authority, idl_status FROM program_deployments").all() as {
          name: string;
          loader: string;
          upgrade_authority: string | null;
          idl_status: string;
        }[]
      ).map((r) => [r.name, r]),
    );
    db.transaction(() => {
      db.exec("DELETE FROM program_deployments");
      const insert = db.query(
        `INSERT INTO program_deployments
           (name, id, loader, program_data, upgrade_authority, deploy_slot, idl_status, idl_metadata, idl_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows)
        insert.run(
          r.name,
          r.id,
          r.loader,
          r.programData,
          r.upgradeAuthority,
          r.deploySlot,
          r.idlStatus,
          r.idlMetadata,
          r.idlReason,
        );
      db.query(
        `INSERT INTO program_reads (id, attempted_at, ok, error, read_at) VALUES (1, ?1, 1, NULL, ?1)
         ON CONFLICT (id) DO UPDATE SET attempted_at = ?1, ok = 1, error = NULL, read_at = ?1`,
      ).run(at);
    })();
    this.lastPrograms = { at, ok: true };
    for (const r of rows) {
      const deployed =
        r.loader === "upgradeable"
          ? `upgrade authority ${r.upgradeAuthority ?? "none (immutable)"}`
          : `loader ${r.loader}`;
      const idl = `IDL at ${r.idlMetadata} ${r.idlStatus}` + (r.idlReason === null ? "" : ` (${r.idlReason})`);
      const was = before.get(r.name);
      if (!was) this.#log.info(`program ${r.name}: ${deployed}, ${idl}`);
      else {
        if (was.loader !== r.loader || was.upgrade_authority !== r.upgradeAuthority)
          this.#log.warn(
            `program ${r.name}: ${deployed} (was loader ${was.loader}, upgrade authority ${was.upgrade_authority ?? "none"})`,
          );
        if (was.idl_status !== r.idlStatus)
          this.#log[r.idlStatus === "matches" ? "info" : "warn"](`program ${r.name}: ${idl}`);
      }
    }
  }

  /**
   * Records every commit this reconcile read into `commits_seen` (kept after its account closes: readings are decided
   * from it, not from history), and seals each round past its commit end whose commits are all recorded: as many as
   * the Round says were made. Both rounds and commits come from one getProgramAccounts scan, one snapshot.
   */
  #recordCommits(
    commits: readonly { commit: Commit }[],
    rounds: readonly { address: PublicKey; round: Round }[],
    chainNow: number,
  ): void {
    const db = this.#db;
    // A reveal is never undone on chain: once recorded it stays, whatever a later read says.
    const seen = db.query(
      `INSERT INTO commits_seen (round, verifier, commitment, reveal_value, reveal_evidence_root, reveal_status, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (round, verifier) DO UPDATE SET
         reveal_value = COALESCE(reveal_value, excluded.reveal_value),
         reveal_evidence_root = COALESCE(reveal_evidence_root, excluded.reveal_evidence_root),
         reveal_status = COALESCE(reveal_status, excluded.reveal_status),
         last_seen = MAX(last_seen, excluded.last_seen)`,
    );
    for (const { commit: c } of commits)
      seen.run(
        c.round.toBase58(),
        c.verifier.toBase58(),
        toHex(c.commitment),
        c.reveal ? c.reveal.value.toString() : null,
        c.reveal ? toHex(c.reveal.evidenceRoot) : null,
        c.reveal ? c.reveal.status : null,
        chainNow,
      );
    const seal = db.query(
      `INSERT OR IGNORE INTO commit_sets (round, commits, sealed_at)
       SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM commits_seen WHERE round = ?1) = ?2`,
    );
    for (const { address, round } of rounds)
      if (chainNow >= Number(round.commitEnd)) seal.run(address.toBase58(), round.commitCount, chainNow);
  }

  /** The reconciled accounts that have topics, by address: each row's bytes (and what else it is served with). */
  #snapshot(): Snapshot {
    const rows = (sql: string) =>
      new Map(
        (this.#db.query(sql).all() as { address: string; key: string; v: Uint8Array; extra: string | null }[]).map(
          (r) => [r.address, { key: r.key, value: `${Buffer.from(r.v).toString("hex")} ${r.extra ?? ""}` }],
        ),
      );
    return {
      feeds: rows("SELECT address, address AS key, data AS v, NULL AS extra FROM feed_accounts"),
      rounds: rows("SELECT address, address AS key, data AS v, NULL AS extra FROM round_accounts"),
      commits: rows("SELECT address, round AS key, data AS v, NULL AS extra FROM commit_accounts"),
      markets: rows("SELECT address, address AS key, data AS v, NULL AS extra FROM market_accounts"),
      pmAmmMarkets: rows(
        `SELECT address, address AS key, data AS v, yes_supply || ' ' || no_supply || ' ' || vault AS extra
         FROM pm_amm_market_accounts`,
      ),
    };
  }

  /** Every account that appeared, disappeared or changed between two snapshots, as what it touches. */
  #diff(a: Snapshot, b: Snapshot, touched: Touched): void {
    const changed = (x: SnapshotRows, y: SnapshotRows) =>
      [...new Set([...x.keys(), ...y.keys()])]
        .filter((k) => x.get(k)?.value !== y.get(k)?.value)
        .map((k) => (y.get(k) ?? x.get(k))!.key);
    for (const f of changed(a.feeds, b.feeds)) touched.feeds.add(f);
    for (const r of changed(a.rounds, b.rounds)) touched.rounds.add(r);
    for (const r of changed(a.commits, b.commits)) touched.rounds.add(r);
    for (const m of changed(a.markets, b.markets)) touched.markets.add(m);
    for (const m of changed(a.pmAmmMarkets, b.pmAmmMarkets)) touched.pmAmmMarkets.add(m);
  }

  /**
   * New history of every followed address that is due, in one cycle (the oracle, the adapter, then our markets),
   * round-robin from the one after the address whose turn began last (a market newly known is read from its first
   * transaction), each at most `perAddressPerPass` transactions. A pass cut short in an address's turn resumes after
   * it, so one address's backlog cannot take every pass's credits (DESIGN.md §2a). Returns the halts left after the
   * pass.
   */
  async ingestHistory(): Promise<Halt[]> {
    const { touched, done } = this.#touched();
    try {
      const served = new Set<string>();
      const settled = this.#settledMarkets();
      const programs = [ORACLE_PROGRAM_ID.toBase58(), PMAMM_PROGRAM_ID.toBase58()];
      // An address's place in the cycle, comparable whether or not it is still followed or due.
      const place = (a: string) => (programs.includes(a) ? `0 ${programs.indexOf(a)}` : `1 ${a}`);
      const pending = () => {
        const markets = [...this.ourMarkets()]
          .sort()
          .filter((m) => this.#due(`history ${m}`, settled.has(m) ? this.#settledPollSecs : 0));
        const cycle = [...programs, ...markets].filter((a) => !served.has(a));
        const last = this.#lastTurn;
        const from = last === null ? 0 : cycle.findIndex((a) => place(a) > place(last));
        return from <= 0 ? cycle : [...cycle.slice(from), ...cycle.slice(0, from)];
      };
      // Reading an address can make markets known (marketOpened), so go on until no address is left.
      for (let next = pending(); next.length > 0; next = pending())
        for (const address of next) {
          this.#lastTurn = address;
          await this.#ingestAddress(new PublicKey(address), touched);
          served.add(address);
          this.#polled.set(`history ${address}`, this.#clock());
        }
      this.lastHistory = { at: this.#clock(), ok: true };
      return this.halts();
    } catch (e) {
      this.lastHistory = { at: this.#clock(), ok: false, error: message(e) };
      throw e;
    } finally {
      // What was written stays written, whether or not the pass finished.
      done();
    }
  }

  /**
   * The finalized signatures mentioning `address` newer than `until` (the cursor, or the newest already listed),
   * oldest first, keeping at most `room` (the oldest: the rest is listed again once these are ingested).
   */
  async #list(
    address: PublicKey,
    until: string | undefined,
    room: number,
  ): Promise<{ found: SignatureInfo[]; newest: string | undefined; truncated: boolean }> {
    let newestFirst: SignatureInfo[] = [];
    let newest: string | undefined;
    let truncated = false;
    let before: string | undefined;
    for (;;) {
      const page = await this.#history.signaturesFor(address, {
        limit: this.#pageSize,
        ...(before === undefined ? {} : { before }),
        ...(until === undefined ? {} : { until }),
      });
      newest ??= page[0]?.signature;
      newestFirst.push(...page);
      if (newestFirst.length > room) {
        newestFirst = newestFirst.slice(newestFirst.length - room);
        truncated = true;
      }
      if (page.length < this.#pageSize) break;
      before = page.at(-1)!.signature;
    }
    return { found: newestFirst.reverse(), newest, truncated };
  }

  async #ingestAddress(address: PublicKey, touched: Touched): Promise<void> {
    const key = address.toBase58();
    const db = this.#db;
    const cursor = (
      db.query("SELECT signature FROM cursors WHERE address = ?").get(key) as { signature: string } | null
    )?.signature;
    const listing = this.#listings.get(key) ?? { queue: [], listedTo: undefined };
    this.#listings.set(key, listing);
    // List what is new, unless the queue holds only the oldest part of a backlog (then it is listed again once that
    // part is ingested) or is full.
    if (listing.queue.length < this.#maxQueued && (listing.listedTo !== undefined || listing.queue.length === 0)) {
      const { found, newest, truncated } = await this.#list(
        address,
        listing.listedTo ?? cursor,
        this.#maxQueued - listing.queue.length,
      );
      listing.queue.push(...found);
      listing.listedTo = truncated ? undefined : (newest ?? listing.listedTo ?? cursor);
    }
    for (let n = 0; n < this.#perAddress && listing.queue.length > 0; n++) {
      const listed = listing.queue[0]!;
      if (!(await this.#ingestOne(key, listed, touched))) return;
      listing.queue.shift();
    }
  }

  /**
   * Ingests one listed transaction for `address` and moves its cursor; false if it halted there. A transaction
   * already read is not fetched again: its recorded form (if it executed pm-AMM) is re-attributed against our markets
   * now. A failed one is recorded from its listing.
   */
  async #ingestOne(address: string, listed: SignatureInfo, touched: Touched): Promise<boolean> {
    const db = this.#db;
    const signature = listed.signature;
    let read: ReadTransaction | null = null;
    let recorded: string | null = null;
    try {
      if (db.query("SELECT 1 FROM transactions WHERE signature = ?").get(signature)) {
        const stored = db.query("SELECT recorded FROM pm_amm_transactions WHERE signature = ?").get(signature) as {
          recorded: string;
        } | null;
        if (stored)
          read = readTransaction(
            recordedTransactionFromJson(JSON.parse(stored.recorded)),
            ourMarketsOf(this.ourMarkets()),
          );
      } else if (listed.failed) {
        read = { signature, slot: listed.slot, blockTime: listed.blockTime, failed: true, events: [], flows: [] };
      } else {
        let tx = this.#held.get(signature);
        if (!tx) {
          const got = await this.#history.fetchTransaction(signature);
          this.fetched++;
          if (got === null) throw new Error(`${signature} is listed for ${address} but not served yet`);
          requireStackHeights(got);
          tx = got;
        }
        this.#held.set(signature, tx);
        read = readTransaction(tx, ourMarketsOf(this.ourMarkets()));
        if (!read.failed && executesPmAmm(tx)) recorded = JSON.stringify(recordedTransactionToJson(tx));
      }
    } catch (e) {
      if (!(e instanceof IngestHalt)) throw e;
      this.#log.error(`history of ${address} halted at ${signature}: ${e.message}`);
      db.query(
        `INSERT INTO halts (address, signature, error) VALUES (?, ?, ?)
         ON CONFLICT (address) DO UPDATE SET signature = excluded.signature, error = excluded.error`,
      ).run(address, signature, e.message);
      return false;
    }
    db.transaction(() => {
      if (read) this.#write(read, touched);
      if (recorded !== null)
        db.query("INSERT OR IGNORE INTO pm_amm_transactions (signature, recorded) VALUES (?, ?)").run(
          signature,
          recorded,
        );
      db.query(
        "INSERT INTO cursors (address, signature) VALUES (?, ?) ON CONFLICT (address) DO UPDATE SET signature = excluded.signature",
      ).run(address, signature);
      db.query("DELETE FROM halts WHERE address = ?").run(address);
    })();
    this.#held.delete(signature);
    return true;
  }

  /** A transaction's rows, insert-or-ignore (a pure function of the transaction and our markets); new rows touch. */
  #write(t: ReadTransaction, touched: Touched): void {
    const db = this.#db;
    db.query("INSERT OR IGNORE INTO transactions (signature, slot, block_time, failed) VALUES (?, ?, ?, ?)").run(
      t.signature,
      t.slot,
      t.blockTime,
      t.failed ? 1 : 0,
    );
    const event = db.query(
      `INSERT OR IGNORE INTO events (signature, position, instruction, slot, block_time, program, name, data, round,
         feed, market) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of t.events) {
      const k = eventKeys(e);
      const { changes } = event.run(
        t.signature,
        e.position,
        e.instruction,
        t.slot,
        t.blockTime,
        e.program,
        e.name,
        JSON.stringify(toJson(e.data) as Json),
        k.round,
        k.feed,
        k.market,
      );
      if (changes === 0) continue;
      if (k.round) touched.rounds.add(k.round);
      else if (k.feed) touched.feeds.add(k.feed);
      if (k.market) touched.markets.add(k.market);
    }
    const flow = db.query(
      `INSERT OR IGNORE INTO pm_flows (signature, instruction, inner, slot, block_time, pm_amm_market, kind, trader,
         args, collateral, yes, no) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const f of t.flows) {
      const { changes } = flow.run(
        t.signature,
        f.instruction,
        f.inner,
        t.slot,
        t.blockTime,
        f.pmAmmMarket.toBase58(),
        f.kind,
        f.trader.toBase58(),
        JSON.stringify(f.args),
        f.collateral.toString(),
        f.yes.toString(),
        f.no.toString(),
      );
      if (changes > 0) touched.pmAmmMarkets.add(f.pmAmmMarket.toBase58());
    }
  }
}
