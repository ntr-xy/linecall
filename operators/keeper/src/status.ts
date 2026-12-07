// The keeper's health and status file, rewritten atomically after every tick, for operators and the API.
//
// Everything in it is derived from the tick's chain snapshot except the activity counters, the recent transactions and
// the sources each served feed was seen with, which are the keeper's own record: they are read back from the previous
// file at start, so a restart keeps them. A previous file that cannot be read is moved aside (and alerted on) rather
// than stopping the keeper.
//
// Source changes are counted as the keeper sees them, tick to tick (chain time of the tick that first sees the new
// source): a change and its reversal both between two ticks, or while the keeper is down, are not seen.

import {
  feedTag,
  isSettled,
  operatingWindowAtOrAfter,
  outcome,
  roundAwaitsSync,
  roundStartedOutOfSync,
  type Feed,
} from "@parallax/chain";
import { formatSource } from "@parallax/core";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { PublicKey } from "@solana/web3.js";
import type { Action, Alert } from "./plan";
import { iso, sol, usdc } from "./plan";
import type { Snapshot } from "./snapshot";

const RECENT = 100;

type Counts = Record<string, number>;
type Recent = { at: string; action: string; target: string; signature?: string; error?: string };
/** A served feed's source as last seen, and the chain times its changes were seen (within the alert window). */
type SourceSeen = { source: string; changedAt: string[] };

export type Status = {
  version: 1;
  keeper: string;
  updatedAt: string;
  lastTick: { chainTime: string; durationMs: number; actions: number; failed: number };
  wallet: { sol: string; usdc: string | null };
  /** False when the round side could not be read this tick (see alerts). */
  roundsRead: boolean;
  /** False when the market side could not be read this tick (see alerts). */
  marketsRead: boolean;
  adapterDeployed: boolean | null;
  oracle: { maxOpenLeadSecs: number; roundRetentionSecs: number };
  feeds: {
    name: string;
    address: string;
    exists: boolean;
    status?: string;
    rewarded?: boolean;
    cadenceSecs?: number;
    /** The feed's operating-hours mask: bit h set when windows starting in UTC hour h get rounds. */
    hours?: number;
    /** The feed's stats epoch: a new one starts with each spec or hours change (its statistics start over). */
    statsEpoch?: number;
    /** The stream verifiers read (`youtube:<id>`), and the key that may change it. */
    source?: string;
    sourceOperator?: string;
    /** How many times the keeper has seen the source change within the alert window (`alerts.sourceChangesWindowSecs`). */
    recentSourceChanges?: number;
    /** Null only if the feed has no operating window ahead (never, for a registered feed). */
    nextWindowStart?: string | null;
    pausedForMarkets: boolean;
    /** Absent when the round side could not be read. */
    rounds?: {
      live: number;
      pending: number;
      settled: number;
      /** Windows of rounds still reading another source than the feed's, to be synced before they start. */
      awaitingSync: string[];
      /** Windows of pending rounds that started reading another source than the feed's (alerted). */
      startedOutOfSync: string[];
    };
    lastSettled?: { windowStart: string; outcome: string };
  }[];
  markets: {
    open: {
      address: string;
      pmAmmMarket: string;
      feed: string;
      threshold: string;
      windowStart: string;
      attempts: number;
      maxAttempts: number;
      endTs: string;
    }[];
    /** pm-AMM markets the keeper still has liquidity or outcome tokens in. */
    holdings: {
      pmAmmMarket: string;
      resolved: boolean;
      shares: string | null;
      yes: string | null;
      no: string | null;
    }[];
  };
  /** Per feed name (or address, for a feed not served) and action kind; markets under "markets". */
  counts: Record<string, Counts>;
  /** Per served feed name: its source as last seen and when it was seen to change (within the alert window). */
  sources: Record<string, SourceSeen>;
  alerts: Alert[];
  recent: Recent[];
};

export class StatusBook {
  readonly #path: string;
  readonly #keeper: PublicKey;
  #counts: Record<string, Counts> = {};
  #recent: Recent[] = [];
  #sources: Record<string, SourceSeen> = {};
  #pending: Alert[] = [];
  #last: Status | null = null;

  constructor(path: string, keeper: PublicKey) {
    this.#path = path;
    this.#keeper = keeper;
    if (!existsSync(path)) return;
    try {
      const previous = JSON.parse(readFileSync(path, "utf8")) as Partial<Status>;
      if (typeof previous.counts !== "object" || !Array.isArray(previous.recent))
        throw new Error("no counts or recent transactions");
      // Files written before source changes were recorded have none: the record starts empty.
      const sources = previous.sources ?? {};
      if (
        typeof sources !== "object" ||
        !Object.values(sources).every(
          (x) => typeof x?.source === "string" && Array.isArray(x.changedAt) && x.changedAt.every(isIso),
        )
      )
        throw new Error("malformed sources");
      this.#counts = previous.counts as Record<string, Counts>;
      this.#recent = previous.recent;
      this.#sources = sources;
    } catch (e) {
      const aside = `${path}.unreadable-${Date.now()}`;
      renameSync(path, aside);
      this.#pending.push({
        kind: "statusFile",
        message: `previous status file unreadable (${e instanceof Error ? e.message : String(e)}): moved to ${aside}, counters restart at zero`,
      });
    }
  }

  get last(): Status | null {
    return this.#last;
  }

  /** Alerts raised outside a tick (at start), handed to the next tick once. */
  takeAlerts(): Alert[] {
    const out = this.#pending;
    this.#pending = [];
    return out;
  }

  /**
   * Records each served feed's source as this tick sees it, and alerts on a feed whose source has been seen to change
   * more than `max` times within the last `windowSecs` of chain time.
   */
  observeSources(s: Snapshot, limits: { max: number; windowSecs: number }): Alert[] {
    const alerts: Alert[] = [];
    const since = (s.now - limits.windowSecs) * 1000;
    for (const { name, feed } of s.served) {
      if (!feed) continue;
      const source = formatSource(feed.source);
      const seen = this.#sources[name];
      const changedAt = (seen?.changedAt ?? []).filter((t) => Date.parse(t) > since);
      if (seen && seen.source !== source) changedAt.push(iso(s.now));
      this.#sources[name] = { source, changedAt };
      if (changedAt.length > limits.max)
        alerts.push({
          kind: "sourceChurn",
          message: `feed ${name}'s source changed ${changedAt.length} times within ${limits.windowSecs} s (now ${source}; more than ${limits.max}): check its source operator ${feed.sourceOperator.toBase58()}`,
        });
    }
    return alerts;
  }

  /** Records one action's transaction (or its failure). */
  record(action: Action, s: Snapshot, result: { signature: string } | { error: string }): void {
    const target = targetOf(action, s);
    this.#recent.unshift({ at: new Date().toISOString(), action: action.kind, target, ...result });
    this.#recent.length = Math.min(this.#recent.length, RECENT);
    if ("error" in result) return;
    const group = isMarketAction(action) ? "markets" : target;
    const counts = (this.#counts[group] ??= {});
    const name =
      action.kind === "openRound" && action.why !== "cadence"
        ? `openRound${action.why === "late" ? "Late" : "Followed"}`
        : action.kind;
    counts[name] = (counts[name] ?? 0) + 1;
  }

  /** Builds and writes the status after a tick. */
  tick(
    s: Snapshot,
    t: { alerts: Alert[]; actions: number; failed: number; durationMs: number; paused: ReadonlySet<string> },
  ): Status {
    const now = BigInt(s.now);
    const ms = s.markets.ok ? s.markets : null;
    const rs = s.rounds.ok ? s.rounds : null;
    const status: Status = {
      version: 1,
      keeper: this.#keeper.toBase58(),
      updatedAt: new Date().toISOString(),
      lastTick: { chainTime: iso(s.now), durationMs: t.durationMs, actions: t.actions, failed: t.failed },
      wallet: { sol: sol(s.wallet.lamports), usdc: s.wallet.usdc === null ? null : usdc(s.wallet.usdc) },
      roundsRead: rs !== null,
      marketsRead: ms !== null,
      adapterDeployed: ms ? ms.adapterDeployed : null,
      oracle: {
        maxOpenLeadSecs: s.config.params.maxOpenLeadSecs,
        roundRetentionSecs: s.config.params.roundRetentionSecs,
      },
      feeds: s.served.map(({ name, address, feed }) => {
        const base = { name, address: address.toBase58(), exists: feed !== null, pausedForMarkets: t.paused.has(name) };
        if (!feed) return base;
        const next = operatingWindowAtOrAfter(feed, now + 1n);
        const described = {
          ...base,
          status: feed.status,
          rewarded: feed.rewarded,
          cadenceSecs: feed.cadenceSecs,
          hours: feed.hours,
          statsEpoch: feed.statsEpoch,
          source: formatSource(feed.source),
          sourceOperator: feed.sourceOperator.toBase58(),
          recentSourceChanges: this.#sources[name]?.changedAt.length ?? 0,
          nextWindowStart: next === null ? null : iso(next),
        };
        if (!rs) return described;
        const rounds = rs.rounds
          .filter((r) => r.round.feed.equals(address))
          .sort((a, b) => Number(a.round.windowStart - b.round.windowStart));
        const settled = rounds.filter((r) => isSettled(r.round));
        const last = settled.at(-1);
        return {
          ...described,
          rounds: {
            live: rounds.length,
            pending: rounds.length - settled.length,
            settled: settled.length,
            awaitingSync: rounds
              .filter((r) => roundAwaitsSync(r.round, feed, now))
              .map((r) => iso(r.round.windowStart)),
            startedOutOfSync: rounds
              .filter((r) => roundStartedOutOfSync(r.round, feed, now))
              .map((r) => iso(r.round.windowStart)),
          },
          ...(last && {
            lastSettled: { windowStart: iso(last.round.windowStart), outcome: describeOutcome(last.round) },
          }),
        };
      }),
      markets: {
        open: (ms?.unresolved ?? []).map((m) => ({
          address: m.address.toBase58(),
          pmAmmMarket: m.market.pmAmmMarket.toBase58(),
          feed: nameOf(s, m.market.feed),
          threshold: m.market.threshold.toString(),
          windowStart: iso(m.market.windowStart),
          attempts: m.market.attempts,
          maxAttempts: m.market.maxAttempts,
          endTs: iso(m.pmAmmMarket.endTs),
        })),
        holdings: (ms?.holdings ?? []).map((h) => ({
          pmAmmMarket: h.pmAmmMarketAddress.toBase58(),
          resolved: h.pmAmmMarket.resolved,
          shares: h.position ? h.position.shares.toString() : null,
          yes: h.yes === null ? null : h.yes.toString(),
          no: h.no === null ? null : h.no.toString(),
        })),
      },
      counts: this.#counts,
      sources: this.#sources,
      alerts: t.alerts,
      recent: this.#recent,
    };
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, JSON.stringify(status, null, 2) + "\n");
    renameSync(tmp, this.#path);
    this.#last = status;
    return status;
  }
}

const isIso = (t: unknown) => typeof t === "string" && !Number.isNaN(Date.parse(t));

function describeOutcome(round: Parameters<typeof outcome>[0]): string {
  const o = outcome(round);
  return o.kind === "final" ? `final ${o.value}` : o.kind === "failed" ? `failed ${o.reason}` : o.kind;
}

function nameOf(s: Snapshot, feed: PublicKey): string {
  const f: Feed | undefined = s.feeds.get(feed.toBase58());
  return f ? `${f.name} (${feedTag(f)})` : feed.toBase58();
}

const isMarketAction = (a: Action) =>
  [
    "withdraw",
    "claimResiduals",
    "redeemPair",
    "redeem",
    "closeTokenAccounts",
    "resolve",
    "sweepFees",
    "openMarket",
  ].includes(a.kind);

function targetOf(a: Action, s: Snapshot): string {
  switch (a.kind) {
    case "syncRoundSource":
    case "openRound":
    case "finalize":
    case "closeCommit":
    case "closeRound":
    case "openMarket":
      return s.feeds.get(a.feed.toBase58())?.name ?? a.feed.toBase58();
    case "withdraw":
    case "claimResiduals":
    case "redeemPair":
    case "redeem":
    case "closeTokenAccounts":
      return a.holding.pmAmmMarketAddress.toBase58();
    case "resolve":
      return a.market.address.toBase58();
    case "sweepFees":
      return "reward vault";
  }
}
