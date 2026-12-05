// The indexer (DESIGN.md §1-§3). Two independent jobs, one poll:
//
//   reconcile  current state: every Feed, Round, Commit and adapter Market account, and our markets' pm-AMM accounts,
//              read at finalized and written wholesale (a closed account disappears), with the chain clock.
//   history    for the oracle, the adapter and each of our pm-AMM markets: the finalized signatures newer than the
//              address's cursor, oldest first; each transaction's rows (readTransaction) and the cursor move in one
//              SQLite transaction. Rows are insert-or-ignore and a pure function of the transaction and the set of our
//              markets, so order, overlap and restarts change nothing (backfill == live).
//
// A transaction that cannot be read (an event of ours that does not decode, a pm-AMM instruction on our market that
// cannot be attributed) halts its address there: nothing of it is written, the cursor stays, the halt is recorded and
// logged at ERROR, and the next poll retries it. Other addresses go on.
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
  ORACLE_PROGRAM_ID,
  PM_AMM_PROGRAM_ID,
  pmAmmPda,
  PMAMM_PROGRAM_ID,
  transactionEvents,
  type Chain,
  type ChainHistory,
  type ProgramEvent,
  type RecordedTransaction,
} from "@parallax/chain";
import { unpackAccount, unpackMint } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { AttributionError, pmAmmFlows, type PmFlow } from "./attribution";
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
 * The transaction's events and its pm-AMM flows on our markets (`ours`): none if it failed. Throws IngestHalt when it
 * cannot be read in full.
 */
export function readTransaction(tx: RecordedTransaction, ours: (pmAmmMarket: string) => boolean): ReadTransaction {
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
  /**
   * How often a resolved market's history and liquidity positions are read (default 600 s); a live market's, every
   * poll. History stays complete (a settled market is still read, less often).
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
  readonly #clock: () => number;
  #running: Promise<void> | null = null;
  #again = false;
  #timer: ReturnType<typeof setInterval> | null = null;
  /** The last reconcile and history pass (local clock), for health. */
  lastReconcile: PassState | null = null;
  lastHistory: PassState | null = null;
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

  /**
   * Whether a per-market read (`key`) is due: always for a live market (and a market not yet read), at most every
   * `settledPollSecs` for one that is settled (its state then changes only by claims and redemptions).
   */
  #due(key: string, live: boolean): boolean {
    const last = this.#polled.get(key);
    return live || last === undefined || this.#clock() - last >= this.#settledPollSecs;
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
            await this.reconcile().catch((e) => errors.push(`reconcile: ${message(e)}`));
            await this.ingestHistory().catch((e) => errors.push(`history: ${message(e)}`));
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
      const scan = (program: PublicKey, kind: "oracle" | "pmamm", name: string) =>
        this.#chain.programAccounts(program, accountFilter(kind, name));
      const [feeds, rounds, commits, verifiers, markets, chainNow] = await Promise.all([
        scan(ORACLE_PROGRAM_ID, "oracle", "feed"),
        scan(ORACLE_PROGRAM_ID, "oracle", "round"),
        scan(ORACLE_PROGRAM_ID, "oracle", "commit"),
        scan(ORACLE_PROGRAM_ID, "oracle", "verifier"),
        scan(PMAMM_PROGRAM_ID, "pmamm", "market"),
        this.#chain.now(),
      ]);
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
      const due = pmAmm.filter((m) => this.#due(`lp ${m.address.toBase58()}`, !m.resolved));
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
      for (const m of due) this.#polled.set(`lp ${m.address.toBase58()}`, this.#clock());
      this.lastReconcile = { at: this.#clock(), ok: true };
    } catch (e) {
      this.lastReconcile = { at: this.#clock(), ok: false, error: message(e) };
      throw e;
    }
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
   * New history of the oracle, the adapter and every market of ours (a market newly known is read from its first
   * transaction). Returns the halts left after the pass.
   */
  async ingestHistory(): Promise<Halt[]> {
    const { touched, done } = this.#touched();
    try {
      const done = new Set<string>();
      const settled = this.#settledMarkets();
      const pending = () =>
        [
          ORACLE_PROGRAM_ID.toBase58(),
          PMAMM_PROGRAM_ID.toBase58(),
          ...[...this.ourMarkets()].sort().filter((m) => this.#due(`history ${m}`, !settled.has(m))),
        ].filter((a) => !done.has(a));
      // Reading an address can make markets known (marketOpened), so go on until no address is left.
      for (let next = pending(); next.length > 0; next = pending())
        for (const address of next) {
          await this.#ingestAddress(new PublicKey(address), touched);
          done.add(address);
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

  async #ingestAddress(address: PublicKey, touched: Touched): Promise<void> {
    const key = address.toBase58();
    const db = this.#db;
    const cursor = (
      db.query("SELECT signature FROM cursors WHERE address = ?").get(key) as { signature: string } | null
    )?.signature;
    const newer: { signature: string; slot: number; failed: boolean }[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.#history.signaturesFor(address, {
        limit: this.#pageSize,
        ...(before === undefined ? {} : { before }),
        ...(cursor === undefined ? {} : { until: cursor }),
      });
      newer.push(...page);
      if (page.length < this.#pageSize) break;
      before = page.at(-1)!.signature;
    }
    for (const listed of newer.reverse()) {
      const tx = await this.#history.fetchTransaction(listed.signature);
      if (tx === null) throw new Error(`${listed.signature} is listed for ${key} but not served yet`);
      let read: ReadTransaction;
      try {
        const ours = this.ourMarkets();
        read = readTransaction(tx, (m) => ours.has(m));
      } catch (e) {
        if (!(e instanceof IngestHalt)) throw e;
        this.#log.error(`history of ${key} halted at ${listed.signature}: ${e.message}`);
        db.query(
          `INSERT INTO halts (address, signature, error) VALUES (?, ?, ?)
           ON CONFLICT (address) DO UPDATE SET signature = excluded.signature, error = excluded.error`,
        ).run(key, listed.signature, e.message);
        return;
      }
      db.transaction(() => {
        this.#write(read, touched);
        db.query(
          "INSERT INTO cursors (address, signature) VALUES (?, ?) ON CONFLICT (address) DO UPDATE SET signature = excluded.signature",
        ).run(key, listed.signature);
        db.query("DELETE FROM halts WHERE address = ?").run(key);
      })();
    }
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
