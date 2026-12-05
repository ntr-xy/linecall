// What the read routes serve, from SQLite only (never the RPC): current state decoded from the stored account bytes by
// @parallax/chain, history from stored events and flows. Every rule mirrored from the programs (a round's phase and
// outcome, a feed's next operating window, an hour's mean) is @parallax/chain's.

import type { Database } from "bun:sqlite";
import type { z } from "@hono/zod-openapi";
import {
  decodeOracle,
  decodePmamm,
  decodePmAmmMarket,
  feedTag,
  hourMean,
  operatingWindowAtOrAfter,
  ORACLE_PROGRAM_ID,
  outcome,
  phase,
  PM_AMM_PROGRAM_ID,
  PMAMM_PROGRAM_ID,
  type Round,
} from "@parallax/chain";
import { formatSource, statusFromCode, toHex, type SourceLocator } from "@parallax/core";
import type * as S from "./schemas";

type Feed = z.infer<typeof S.Feed>;
type RoundSummary = z.infer<typeof S.RoundSummary>;
type RoundDetail = z.infer<typeof S.RoundDetail>;
type Market = z.infer<typeof S.Market>;
type Tx = z.infer<typeof S.Tx>;
type CommitView = z.infer<typeof S.CommitView>;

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

export class Views {
  constructor(
    readonly db: Database,
    /** Chain time now (null before the first reconcile). */
    readonly now: () => number | null,
  ) {}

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
      c.reveal = commit.reveal
        ? {
            value: commit.reveal.value.toString(),
            evidenceRoot: toHex(commit.reveal.evidenceRoot),
            status: statusName(commit.reveal.status),
          }
        : null;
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
          }
        : null,
      trades: swaps.length,
      volume: volume.toString(),
    };
  }
}
