// What the read routes serve, from SQLite only (never the RPC): current state decoded from the stored account bytes by
// @parallax/chain, history from stored events and flows. Every rule mirrored from the programs (a round's phase and
// outcome, a feed's next operating window, an hour's mean) is @parallax/chain's.

import type { Database } from "bun:sqlite";
import type { z } from "@hono/zod-openapi";
import {
  decodeOracle,
  decodePmamm,
  decodePmAmmMarket,
  FeedPricing,
  feedTag,
  hourMean,
  operatingWindowAtOrAfter,
  ORACLE_PROGRAM_ID,
  outcome,
  phase,
  PM_AMM_PROGRAM_ID,
  PMAMM_PROGRAM_ID,
  marketPrice,
  PmAmmMathError,
  q48ToBps,
  quoteSwap,
  type PmAmmMarket,
  type Round,
  SWAP_DIRECTIONS,
  type SwapDirection,
} from "@parallax/chain";
import { ledgers, marketStates, positions, valueLedger } from "./ledger";
import { formatSource, statusFromCode, toHex, type SourceLocator } from "@parallax/core";
import type * as S from "./schemas";

type Feed = z.infer<typeof S.Feed>;
type RoundSummary = z.infer<typeof S.RoundSummary>;
type RoundDetail = z.infer<typeof S.RoundDetail>;
type Market = z.infer<typeof S.Market>;
type Tx = z.infer<typeof S.Tx>;
type CommitView = z.infer<typeof S.CommitView>;
type Quote = z.infer<typeof S.Quote>;
type Trade = z.infer<typeof S.Trade>;
type LeaderboardEntry = z.infer<typeof S.LeaderboardEntry>;
type Wallet = z.infer<typeof S.Wallet>;
type Eligibility = z.infer<typeof S.Eligibility>;
type Stats = z.infer<typeof S.Stats>;

/** A stored event: its transaction and its data in the API's JSON form. */
type EventRow = { signature: string; slot: number; block_time: number | null; data: string };
type EventData = Record<string, unknown>;

const oracleAccount = { owner: ORACLE_PROGRAM_ID };
const sourceView = (s: SourceLocator) => ({ platform: s.platform, id: s.id, locator: formatSource(s) });
const txOf = (e: EventRow): Tx => ({ signature: e.signature, slot: e.slot, at: e.block_time });
const num = (v: unknown) => Number(v as string);

/** The bits set in an hour mask, ascending. */
const hoursOf = (mask: number) => Array.from({ length: 24 }, (_, h) => h).filter((h) => ((mask >>> h) & 1) === 1);

/** A stored event JSON outcome (`roundFinalized.outcome`) in the API's form. */
function eventOutcome(o: unknown): RoundSummary["outcome"] {
  if (o === "pending") return { kind: "pending" };
  const x = o as { final?: { value: string; evidenceRoot: string }; failed?: { reason: string } };
  if (x.final) return { kind: "final", value: x.final.value, evidenceRoot: x.final.evidenceRoot };
  if (x.failed) return { kind: "failed", reason: x.failed.reason };
  throw new Error(`an outcome the API does not know: ${JSON.stringify(o)}`);
}

const statusName = (code: number) => {
  try {
    return statusFromCode(code);
  } catch {
    return `unknown(${code})`;
  }
};

export type ValuationOptions = {
  /** Wallets the leaderboard does not rank (the keeper's liquidity, say). */
  houseWallets?: readonly string[];
  /** How long a computed leaderboard is served before it is computed again (local seconds). Default 15. */
  leaderboardTtlSecs?: number;
  /** Local time, unix seconds (tests). */
  clock?: () => number;
};

export class Views {
  readonly #house: Set<string>;
  readonly #ttl: number;
  readonly #clock: () => number;
  #board: { at: number; entries: Omit<LeaderboardEntry, "initials">[] } | null = null;
  #stats: Stats | null = null;

  constructor(
    readonly db: Database,
    /** Chain time now (null before the first reconcile). */
    readonly now: () => number | null,
    o: ValuationOptions = {},
  ) {
    this.#house = new Set(o.houseWallets ?? []);
    this.#ttl = o.leaderboardTtlSecs ?? 15;
    this.#clock = o.clock ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Whether a market "value > threshold" may open on the feed's window (default: its next operating window), and at
   * what price: the oracle's own rule (`oracle::odds::FeedPricing`, mirrored). Null for no such feed or before the
   * first reconcile.
   */
  eligibility(name: string, threshold: bigint, windowStart: number | null): Eligibility | null {
    const row = this.db.query("SELECT data FROM feed_accounts WHERE name = ?").get(name) as { data: Uint8Array } | null;
    const now = this.now();
    if (!row || now === null) return null;
    const feed = decodeOracle("feed", { ...oracleAccount, data: row.data });
    const window = windowStart ?? Number(operatingWindowAtOrAfter(feed, now + 1) ?? now);
    const pricing = new FeedPricing(feed);
    const refusal = pricing.refusal(window, threshold);
    return {
      feed: name,
      windowStart: window,
      threshold: threshold.toString(),
      eligible: refusal === null,
      refusal,
      probabilityBps: pricing.historyProbabilityBps(window, threshold),
      openingPriceBps: pricing.openingPriceBps(window, threshold),
    };
  }

  /** The chain time the last reconcile read the accounts at (null before the first). */
  reconciledAt(): number | null {
    const row = this.db.query("SELECT chain_now FROM reconciled WHERE id = 1").get() as { chain_now: number } | null;
    return row?.chain_now ?? null;
  }

  /**
   * The block time of the last transaction ingested from `address`'s history (its cursor): every transaction listed
   * for it in an earlier slot is indexed. Null when unknown, or when that history is halted.
   */
  historyReadTo(address: string): number | null {
    if (this.db.query("SELECT 1 FROM halts WHERE address = ?").get(address)) return null;
    const row = this.db
      .query("SELECT t.block_time FROM cursors c JOIN transactions t ON t.signature = c.signature WHERE c.address = ?")
      .get(address) as { block_time: number | null } | null;
    return row?.block_time ?? null;
  }

  /**
   * What the reconciles saw of `verifier`'s commit in `round`, kept after its account closes: its reveal (once any
   * reconcile saw one) and the latest chain time a reconcile read the account at. Null if no reconcile saw it.
   */
  seenCommit(round: string, verifier: string): { reveal: CommitView["reveal"]; lastSeen: number } | null {
    const row = this.db
      .query(
        `SELECT reveal_value, reveal_evidence_root, reveal_status, last_seen FROM commits_seen
         WHERE round = ? AND verifier = ?`,
      )
      .get(round, verifier) as {
      reveal_value: string | null;
      reveal_evidence_root: string | null;
      reveal_status: number | null;
      last_seen: number;
    } | null;
    if (!row) return null;
    const reveal =
      row.reveal_status === null
        ? null
        : { value: row.reveal_value!, evidenceRoot: row.reveal_evidence_root!, status: statusName(row.reveal_status) };
    return { reveal, lastSeen: row.last_seen };
  }

  /** Whether the reconciles saw every commit of `round` (a reconcile past its commit end read them all). */
  commitsSealed(round: string): boolean {
    return this.db.query("SELECT 1 FROM commit_sets WHERE round = ?").get(round) !== null;
  }

  /** The YES price now in basis points, as a swap would see it; null once it cannot trade (resolved, ended). */
  #priceBps(pm: PmAmmMarket): number | null {
    const now = this.now();
    if (now === null || pm.resolved || BigInt(now) >= pm.endTs || pm.lZero === 0n) return null;
    try {
      return q48ToBps(marketPrice(pm, BigInt(now)));
    } catch (e) {
      if (e instanceof PmAmmMathError) return null;
      throw e;
    }
  }

  /**
   * What swapping `amountIn` the given way on the market would do now, by pm-AMM's own maths on its stored state
   * (accrued to now). Null for no such market; throws PmAmmMathError with the program's refusal.
   */
  quote(address: string, direction: SwapDirection, amountIn: bigint, minOutput: bigint): Quote | null {
    const row = this.db
      .query(
        `SELECT p.data, p.yes_supply, p.no_supply, p.vault FROM market_accounts m
         JOIN pm_amm_market_accounts p ON p.address = m.pm_amm_market WHERE m.address = ?`,
      )
      .get(address) as { data: Uint8Array; yes_supply: string; no_supply: string; vault: string } | null;
    const now = this.now();
    if (!row || now === null) return null;
    const market = decodePmAmmMarket({ owner: PM_AMM_PROGRAM_ID, data: row.data });
    const supplies = { yesSupply: BigInt(row.yes_supply), noSupply: BigInt(row.no_supply), vault: BigInt(row.vault) };
    const q = quoteSwap(market, supplies, BigInt(now), direction, amountIn, minOutput);
    const before = q48ToBps(q.priceBefore);
    const after = q48ToBps(q.priceAfter);
    return {
      market: address,
      direction,
      amountIn: amountIn.toString(),
      minOutput: minOutput.toString(),
      output: q.output.toString(),
      fee: q.fee.toString(),
      received: q.received.toString(),
      priceBeforeBps: before,
      priceAfterBps: after,
      priceImpactBps: Math.abs(after - before),
      chainTime: now,
    };
  }

  /**
   * Every ranked wallet's profit, best first (computed at most every leaderboardTtlSecs), with its initials as stored
   * now.
   */
  leaderboard(limit: number): LeaderboardEntry[] {
    if (!this.#board || this.#clock() - this.#board.at >= this.#ttl) {
      const byWallet = new Map<string, Omit<LeaderboardEntry, "initials">>();
      for (const row of this.#valued())
        if (!this.#house.has(row.wallet)) {
          const e = byWallet.get(row.wallet) ?? {
            rank: 0,
            wallet: row.wallet,
            profit: "0",
            realized: "0",
            unrealized: "0",
            markets: 0,
          };
          const add = (a: string) => (BigInt(a) + row.profit).toString();
          if (row.resolved) e.realized = add(e.realized);
          else e.unrealized = add(e.unrealized);
          e.profit = add(e.profit);
          e.markets += 1;
          byWallet.set(row.wallet, e);
        }
      const entries = [...byWallet.values()].sort((a, b) => {
        const d = BigInt(b.profit) - BigInt(a.profit);
        return d !== 0n ? (d > 0n ? 1 : -1) : a.wallet.localeCompare(b.wallet);
      });
      entries.forEach((e, i) => (e.rank = i + 1));
      this.#board = { at: this.#clock(), entries };
    }
    const entries = this.#board.entries.slice(0, limit);
    const initials = this.#initials(entries.map((e) => e.wallet));
    return entries.map((e) => ({ ...e, initials: initials.get(e.wallet) ?? null }));
  }

  /** The stored initials of each of `wallets` that has any. */
  #initials(wallets: readonly string[]): Map<string, string> {
    const rows = this.db
      .query("SELECT wallet, initials FROM initials WHERE wallet IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(wallets)) as { wallet: string; initials: string }[];
    return new Map(rows.map((r) => [r.wallet, r.initials]));
  }

  /**
   * Activity figures (GET /v1/stats): markets and trading from events and flows (complete history), rounds per feed
   * from `roundOpened`/`roundFinalized` events, verifiers from their accounts (current) and commit events, our programs'
   * deployments as their last successful read found them, with how the last read went. Computed at most every
   * leaderboardTtlSecs.
   */
  stats(): Stats {
    const at = this.#clock();
    if (this.#stats && at - this.#stats.computedAt < this.#ttl) return this.#stats;
    const db = this.db;
    const abs = (v: bigint) => (v < 0n ? -v : v);
    // Our markets' feeds, by pm-AMM market (from marketOpened: complete, even for closed markets).
    const opened = db
      .query(
        `SELECT json_extract(data, '$.pmAmmMarket') AS pm, json_extract(data, '$.feed') AS feed FROM events
         WHERE name = 'marketOpened'`,
      )
      .all() as { pm: string; feed: string }[];
    const feedOfMarket = new Map(opened.map((o) => [o.pm, o.feed]));
    const swaps = db.query("SELECT pm_amm_market, trader, collateral FROM pm_flows WHERE kind = 'swap'").all() as {
      pm_amm_market: string;
      trader: string;
      collateral: string;
    }[];
    const resolved = db
      .query(
        `SELECT json_extract(data, '$.outcome') AS outcome, COUNT(*) AS n FROM events WHERE name = 'marketResolved'
         GROUP BY outcome`,
      )
      .all() as { outcome: string; n: number }[];
    const resolvedAs = (o: string) => resolved.find((r) => r.outcome === o)?.n ?? 0;

    type FeedStats = Stats["feeds"][number];
    const feeds = new Map<string, FeedStats>();
    const names = this.#feedNames();
    const registered = db
      .query(`SELECT feed, json_extract(data, '$.name') AS name FROM events WHERE name = 'feedRegistered'`)
      .all() as { feed: string; name: string }[];
    for (const r of registered) if (!names.has(r.feed)) names.set(r.feed, r.name);
    const feed = (address: string) => {
      let f = feeds.get(address);
      if (!f) {
        f = {
          address,
          name: names.get(address) ?? null,
          rounds: { opened: 0, finalized: 0, failed: 0, failedBy: {} },
          markets: { opened: 0, trades: 0, volume: "0" },
        };
        feeds.set(address, f);
      }
      return f;
    };
    for (const address of names.keys()) feed(address);
    const roundsOpened = db
      .query("SELECT feed, COUNT(*) AS n FROM events WHERE name = 'roundOpened' GROUP BY feed")
      .all() as { feed: string; n: number }[];
    for (const r of roundsOpened) feed(r.feed).rounds.opened = r.n;
    const settled = db
      .query(
        `SELECT feed, json_extract(data, '$.outcome.final') IS NOT NULL AS final,
           json_extract(data, '$.outcome.failed.reason') AS reason, COUNT(*) AS n
         FROM events WHERE name = 'roundFinalized' GROUP BY feed, final, reason`,
      )
      .all() as { feed: string; final: number; reason: string | null; n: number }[];
    for (const r of settled) {
      const f = feed(r.feed);
      if (r.final) f.rounds.finalized += r.n;
      else if (r.reason !== null) {
        f.rounds.failed += r.n;
        f.rounds.failedBy[r.reason] = (f.rounds.failedBy[r.reason] ?? 0) + r.n;
      }
    }
    for (const o of opened) feed(o.feed).markets.opened += 1;
    let volume = 0n;
    for (const sw of swaps) {
      const v = abs(BigInt(sw.collateral));
      volume += v;
      const f = feedOfMarket.get(sw.pm_amm_market);
      if (f === undefined) continue;
      const m = feed(f).markets;
      m.trades += 1;
      m.volume = (BigInt(m.volume) + v).toString();
    }

    const commits = (name: string) =>
      new Map(
        (
          db
            .query(
              `SELECT json_extract(data, '$.verifier') AS verifier, COUNT(*) AS n FROM events WHERE name = ?
               GROUP BY verifier`,
            )
            .all(name) as { verifier: string; n: number }[]
        ).map((r) => [r.verifier, r.n]),
      );
    const committed = commits("committed");
    const revealed = commits("commitRevealed");
    const verifiers = (
      db.query("SELECT address, data FROM verifier_accounts ORDER BY address").all() as {
        address: string;
        data: Uint8Array;
      }[]
    ).map((r) => {
      const v = decodeOracle("verifier", { ...oracleAccount, data: r.data });
      return {
        address: r.address,
        operator: v.operator.toBase58(),
        status: v.status,
        stake: v.stake.toString(),
        commits: committed.get(r.address) ?? 0,
        reveals: revealed.get(r.address) ?? 0,
        roundsServed: v.roundsServed.toString(),
        agreements: v.agreements.toString(),
        slashes: v.slashes.toString(),
        slashed: v.slashed.toString(),
      };
    });

    type Program = Stats["programs"]["programs"][number];
    const read = db.query("SELECT attempted_at, ok, error, read_at FROM program_reads WHERE id = 1").get() as {
      attempted_at: number;
      ok: number;
      error: string | null;
      read_at: number | null;
    } | null;
    const programs = {
      readAt: read?.read_at ?? null,
      ok: read?.ok === 1,
      error: read?.error ?? null,
      programs: (
        db
          .query(
            `SELECT name, id, loader, upgrade_authority, deploy_slot, idl_status, idl_metadata, idl_reason
             FROM program_deployments ORDER BY name`,
          )
          .all() as {
          name: string;
          id: string;
          loader: Program["loader"];
          upgrade_authority: string | null;
          deploy_slot: number | null;
          idl_status: Program["idl"]["status"];
          idl_metadata: string;
          idl_reason: string | null;
        }[]
      ).map((r) => ({
        name: r.name,
        id: r.id,
        loader: r.loader,
        upgradeAuthority: r.upgrade_authority,
        deploySlot: r.deploy_slot,
        idl: { status: r.idl_status, metadataAddress: r.idl_metadata, reason: r.idl_reason },
      })),
    };

    this.#stats = {
      computedAt: at,
      markets: {
        opened: opened.length,
        resolvedYes: resolvedAs("yes"),
        resolvedNo: resolvedAs("no"),
        trades: swaps.length,
        traders: new Set(swaps.map((s) => s.trader)).size,
        volume: volume.toString(),
      },
      feeds: [...feeds.values()].sort((a, b) => (a.name ?? a.address).localeCompare(b.name ?? b.address)),
      verifiers,
      programs,
    };
    return this.#stats;
  }

  /** One wallet's ledgers and their valuation; null if it has none. */
  /**
   * A wallet's ledgers on our markets, valued now; a wallet that never traded has none (it is still a wallet: a new
   * player). Null only until the index has read the chain (nothing can be valued yet).
   */
  wallet(address: string): Wallet | null {
    if (this.now() === null) return null;
    const rows = this.#valued(address);
    const sum = (f: (r: (typeof rows)[number]) => boolean) =>
      rows
        .filter(f)
        .reduce((n, r) => n + r.profit, 0n)
        .toString();
    const adapter = new Map(
      (
        this.db.query("SELECT address, pm_amm_market FROM market_accounts").all() as {
          address: string;
          pm_amm_market: string;
        }[]
      ).map((r) => [r.pm_amm_market, r.address]),
    );
    return {
      wallet: address,
      initials: this.#initials([address]).get(address) ?? null,
      house: this.#house.has(address),
      profit: sum(() => true),
      realized: sum((r) => r.resolved),
      unrealized: sum((r) => !r.resolved),
      markets: rows.map((r) => ({
        market: adapter.get(r.pmAmmMarket) ?? null,
        pmAmmMarket: r.pmAmmMarket,
        collateral: r.collateral.toString(),
        yes: r.yes.toString(),
        no: r.no.toString(),
        bought: { yes: r.bought.yes.toString(), no: r.bought.no.toString() },
        sold: { yes: r.sold.yes.toString(), no: r.sold.no.toString() },
        lp: r.lp && { yes: r.lp.yes.toString(), no: r.lp.no.toString() },
        resolved: r.resolved,
        profit: r.profit.toString(),
      })),
    };
  }

  /** Every ledger (of one wallet, or all) with its valuation now. */
  #valued(wallet?: string) {
    const now = this.now();
    if (now === null) return [];
    const states = marketStates(this.db);
    const lps = positions(this.db);
    return ledgers(this.db, wallet).flatMap((l) => {
      const state = states.get(l.pmAmmMarket);
      if (!state) return [];
      return [{ ...l, ...valueLedger(l, state, lps.get(`${l.wallet} ${l.pmAmmMarket}`) ?? null, BigInt(now)) }];
    });
  }

  #event(name: string, column: "round" | "market" | "feed", key: string): EventRow | null {
    return this.db
      .query(
        `SELECT signature, slot, block_time, data FROM events WHERE ${column} = ? AND name = ?
         ORDER BY slot DESC, signature DESC, position DESC LIMIT 1`,
      )
      .get(key, name) as EventRow | null;
  }

  #feedNames(): Map<string, string> {
    const rows = this.db.query("SELECT address, name FROM feed_accounts").all() as { address: string; name: string }[];
    return new Map(rows.map((r) => [r.address, r.name]));
  }

  feeds(): Feed[] {
    const rows = this.db.query("SELECT address, data FROM feed_accounts ORDER BY name").all() as {
      address: string;
      data: Uint8Array;
    }[];
    return rows.map((r) => this.#feed(r));
  }

  feedByName(name: string): Feed | null {
    const row = this.db.query("SELECT address, data FROM feed_accounts WHERE name = ?").get(name) as {
      address: string;
      data: Uint8Array;
    } | null;
    return row && this.#feed(row);
  }

  #feed(r: { address: string; data: Uint8Array }): Feed {
    const f = decodeOracle("feed", { ...oracleAccount, data: r.data });
    const now = this.now();
    const next = now === null ? null : operatingWindowAtOrAfter(f, now + 1);
    return {
      name: f.name,
      address: r.address,
      tag: feedTag(f),
      status: f.status,
      rewarded: f.rewarded,
      creator: f.creator.toBase58(),
      registeredAt: Number(f.registeredAt),
      bond: f.bond.toString(),
      spec: { hash: toHex(f.specHash), version: f.specVersion, uri: f.specUri },
      cadenceSecs: f.cadenceSecs,
      offsetSecs: f.offsetSecs,
      hours: { mask: f.hours, utc: hoursOf(f.hours) },
      statsEpoch: f.statsEpoch,
      source: sourceView(f.source),
      sourceOperator: f.sourceOperator.toBase58(),
      sourceOperatorAppointer: f.sourceOperatorAppointer.toBase58(),
      quorum: f.quorum,
      tolerance: { abs: f.tolerance.abs, bps: f.tolerance.bps },
      roundsOpened: f.roundsOpened.toString(),
      cleanRounds: f.cleanRounds.toString(),
      failures: f.failures.toString(),
      histogram: f.histogram.map((h, hour) => ({
        hour,
        samples: h.samples,
        failures: h.failures,
        mean: hourMean(h)?.toString() ?? null,
      })),
      nextWindowStart: next === null ? null : Number(next),
    };
  }

  #roundFromAccount(address: string, data: Uint8Array, names: Map<string, string>): RoundSummary & { round: Round } {
    const round = decodeOracle("round", { ...oracleAccount, data });
    const o = outcome(round);
    return {
      round,
      address,
      feed: round.feed.toBase58(),
      feedName: names.get(round.feed.toBase58()) ?? null,
      windowStart: Number(round.windowStart),
      specHash: toHex(round.specHash),
      source: sourceView(round.source),
      commitStart: Number(round.commitStart),
      commitEnd: Number(round.commitEnd),
      revealEnd: Number(round.revealEnd),
      phase: phase(round, this.now() ?? 0),
      outcome:
        o.kind === "final"
          ? { kind: "final", value: o.value.toString(), evidenceRoot: toHex(o.evidenceRoot) }
          : o.kind === "failed"
            ? { kind: "failed", reason: o.reason }
            : { kind: "pending" },
      closed: false,
    };
  }

  /** A round closed after retention, from its events (opened, source syncs, finalized). */
  #roundFromEvents(opened: EventRow, names: Map<string, string>): RoundSummary {
    const d = JSON.parse(opened.data) as EventData;
    const round = d.round as string;
    const finalized = this.#event("roundFinalized", "round", round);
    const synced = this.#event("roundSourceSynced", "round", round);
    const source = (synced ? (JSON.parse(synced.data) as EventData).source : d.source) as SourceLocator;
    const o = finalized
      ? eventOutcome((JSON.parse(finalized.data) as EventData).outcome)
      : { kind: "pending" as const };
    return {
      address: round,
      feed: d.feed as string,
      feedName: names.get(d.feed as string) ?? null,
      windowStart: num(d.windowStart),
      specHash: d.specHash as string,
      source: sourceView(source),
      commitStart: num(d.commitStart),
      commitEnd: num(d.commitEnd),
      revealEnd: num(d.revealEnd),
      // A closed round was settled (close_round requires it).
      phase: o.kind === "final" ? "final" : o.kind === "failed" ? "failed" : "settling",
      outcome: o,
      closed: true,
    };
  }

  /** The feed's rounds, newest window first: live accounts and, once closed, from their events. */
  feedRounds(feed: string, before: number | null, limit: number): RoundSummary[] {
    const until = before ?? Number.MAX_SAFE_INTEGER;
    const names = this.#feedNames();
    const live = (
      this.db
        .query(
          `SELECT address, data FROM round_accounts WHERE feed = ? AND window_start < ?
           ORDER BY window_start DESC LIMIT ?`,
        )
        .all(feed, until, limit) as { address: string; data: Uint8Array }[]
    ).map((r) => {
      const { round: _, ...summary } = this.#roundFromAccount(r.address, r.data, names);
      return summary;
    });
    const closed = (
      this.db
        .query(
          `SELECT signature, slot, block_time, data FROM events
           WHERE name = 'roundOpened' AND feed = ? AND round NOT IN (SELECT address FROM round_accounts)
             AND CAST(json_extract(data, '$.windowStart') AS INTEGER) < ?
           ORDER BY CAST(json_extract(data, '$.windowStart') AS INTEGER) DESC LIMIT ?`,
        )
        .all(feed, until, limit) as EventRow[]
    ).map((e) => this.#roundFromEvents(e, names));
    return [...live, ...closed].sort((a, b) => b.windowStart - a.windowStart).slice(0, limit);
  }

  round(address: string): RoundDetail | null {
    const names = this.#feedNames();
    const row = this.db.query("SELECT data FROM round_accounts WHERE address = ?").get(address) as {
      data: Uint8Array;
    } | null;
    let summary: RoundSummary;
    let account: RoundDetail["account"] = null;
    if (row) {
      const { round: r, ...s } = this.#roundFromAccount(address, row.data, names);
      summary = s;
      account = {
        nextWindowStart: Number(r.nextWindowStart),
        specVersion: r.specVersion,
        statsEpoch: r.statsEpoch,
        quorum: r.quorum,
        tolerance: { abs: r.tolerance.abs, bps: r.tolerance.bps },
        commitCount: r.commitCount,
        revealCount: r.revealCount,
        settledAt: Number(r.settledAt),
        rewardPerAgreeing: r.rewardPerAgreeing.toString(),
      };
    } else {
      const opened = this.#event("roundOpened", "round", address);
      if (!opened) return null;
      summary = this.#roundFromEvents(opened, names);
    }
    const tx = (name: string) => {
      const e = this.#event(name, "round", address);
      return e && txOf(e);
    };
    return {
      ...summary,
      account,
      commits: this.#commits(address),
      transactions: { opened: tx("roundOpened"), finalized: tx("roundFinalized"), closed: tx("roundClosed") },
    };
  }

  /** The round's commits: their accounts while open, else their events; settlements from events. */
  #commits(round: string): CommitView[] {
    const byVerifier = new Map<string, CommitView>();
    const events = this.db
      .query(
        `SELECT signature, slot, block_time, data, name FROM events
         WHERE round = ? AND name IN ('committed', 'commitRevealed', 'commitSettled') ORDER BY slot, signature, position`,
      )
      .all(round) as (EventRow & { name: string })[];
    const entry = (verifier: string) => {
      let c = byVerifier.get(verifier);
      if (!c) {
        c = { verifier, commitment: "", reveal: null, settlement: null, closed: true };
        byVerifier.set(verifier, c);
      }
      return c;
    };
    for (const e of events) {
      const d = JSON.parse(e.data) as EventData;
      const c = entry(d.verifier as string);
      if (e.name === "committed") c.commitment = d.commitment as string;
      else if (e.name === "commitRevealed")
        c.reveal = {
          value: d.value as string,
          evidenceRoot: d.evidenceRoot as string,
          status: statusName(num(d.status)),
        };
      else
        c.settlement = {
          agreed: d.agreed as boolean,
          reward: d.reward as string,
          slashed: d.slashed as string,
          penalized: d.penalized as boolean,
          tx: txOf(e),
        };
    }
    const accounts = this.db.query("SELECT verifier, data FROM commit_accounts WHERE round = ?").all(round) as {
      verifier: string;
      data: Uint8Array;
    }[];
    for (const a of accounts) {
      const commit = decodeOracle("commit", { ...oracleAccount, data: a.data });
      const c = entry(a.verifier);
      c.commitment = toHex(commit.commitment);
      // A reveal is never undone: an account read before it (the reconcile is less frequent than history) does not
      // hide the reveal's event.
      if (commit.reveal)
        c.reveal = {
          value: commit.reveal.value.toString(),
          evidenceRoot: toHex(commit.reveal.evidenceRoot),
          status: statusName(commit.reveal.status),
        };
      c.closed = false;
    }
    return [...byVerifier.values()].sort((a, b) => a.verifier.localeCompare(b.verifier));
  }

  markets(filter: { feed?: string; status?: Market["status"] }): Market[] {
    const rows = (
      filter.feed === undefined
        ? this.db.query("SELECT address, data FROM market_accounts").all()
        : this.db.query("SELECT address, data FROM market_accounts WHERE feed = ?").all(filter.feed)
    ) as { address: string; data: Uint8Array }[];
    const names = this.#feedNames();
    return rows
      .map((r) => this.#market(r.address, r.data, names))
      .filter((m) => filter.status === undefined || m.status === filter.status)
      .sort((a, b) => b.windowStart - a.windowStart || a.address.localeCompare(b.address));
  }

  market(address: string): Market | null {
    const row = this.db.query("SELECT data FROM market_accounts WHERE address = ?").get(address) as {
      data: Uint8Array;
    } | null;
    return row && this.#market(address, row.data, this.#feedNames());
  }

  /** The market's pm-AMM swaps, newest first, at most `limit`; null if there is no such market. */
  trades(address: string, limit: number): Trade[] | null {
    const row = this.db.query("SELECT data FROM market_accounts WHERE address = ?").get(address) as {
      data: Uint8Array;
    } | null;
    if (!row) return null;
    const { pmAmmMarket } = decodePmamm("market", { owner: PMAMM_PROGRAM_ID, data: row.data });
    const rows = this.db
      .query(
        `SELECT f.signature, f.slot, f.block_time, f.trader, i.initials, f.args, f.collateral, f.yes, f.no
         FROM pm_flows f LEFT JOIN initials i ON i.wallet = f.trader
         WHERE f.pm_amm_market = ? AND f.kind = 'swap' ORDER BY f.slot DESC, f.instruction DESC, f.inner DESC LIMIT ?`,
      )
      .all(pmAmmMarket.toBase58(), limit) as {
      signature: string;
      slot: number;
      block_time: number | null;
      trader: string;
      initials: string | null;
      args: string;
      collateral: string;
      yes: string;
      no: string;
    }[];
    return rows.map((r) => {
      const { direction } = JSON.parse(r.args) as { direction: unknown };
      if (!SWAP_DIRECTIONS.includes(direction as SwapDirection))
        throw new Error(`swap ${r.signature}: stored direction ${JSON.stringify(direction)} is not pm-AMM's`);
      return {
        tx: { signature: r.signature, slot: r.slot, at: r.block_time },
        trader: r.trader,
        initials: r.initials,
        house: this.#house.has(r.trader),
        direction: direction as SwapDirection,
        collateral: r.collateral,
        yes: r.yes,
        no: r.no,
      };
    });
  }

  #market(address: string, data: Uint8Array, names: Map<string, string>): Market {
    const m = decodePmamm("market", { owner: PMAMM_PROGRAM_ID, data });
    const pmAmmMarket = m.pmAmmMarket.toBase58();
    const opened = this.#event("marketOpened", "market", address);
    const resolved = this.#event("marketResolved", "market", address);
    const pmRow = this.db.query("SELECT data FROM pm_amm_market_accounts WHERE address = ?").get(pmAmmMarket) as {
      data: Uint8Array;
    } | null;
    const pm = pmRow && decodePmAmmMarket({ owner: PM_AMM_PROGRAM_ID, data: pmRow.data });
    const swaps = this.db
      .query("SELECT collateral FROM pm_flows WHERE pm_amm_market = ? AND kind = 'swap'")
      .all(pmAmmMarket) as { collateral: string }[];
    const volume = swaps.reduce((sum, s) => {
      const c = BigInt(s.collateral);
      return sum + (c < 0n ? -c : c);
    }, 0n);
    const od = opened && (JSON.parse(opened.data) as EventData);
    const rd = resolved && (JSON.parse(resolved.data) as EventData);
    return {
      address,
      pmAmmMarket,
      feed: m.feed.toBase58(),
      feedName: names.get(m.feed.toBase58()) ?? null,
      specHash: toHex(m.specHash),
      threshold: m.threshold.toString(),
      windowStart: Number(m.windowStart),
      attempts: m.attempts,
      maxAttempts: m.maxAttempts,
      status: m.status,
      opened: od
        ? {
            marketId: od.marketId as string,
            round: od.round as string,
            windowStart: num(od.windowStart),
            initialPriceBps: od.initialPriceBps as number,
            tx: txOf(opened!),
          }
        : null,
      resolved: rd
        ? {
            outcome: rd.outcome as "yes" | "no",
            value: (rd.value as string | null) ?? null,
            attempts: rd.attempts as number,
            tx: txOf(resolved!),
          }
        : null,
      pmAmm: pm
        ? {
            endTs: Number(pm.endTs),
            resolved: pm.resolved,
            winningSide: pm.winningSide,
            totalLpShares: pm.totalLpShares.toString(),
            priceBps: this.#priceBps(pm),
          }
        : null,
      trades: swaps.length,
      volume: volume.toString(),
    };
  }
}
