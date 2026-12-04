// The keeper's health and status file, rewritten atomically after every tick, for operators and the API.
//
// Everything in it is derived from the tick's chain snapshot except the activity counters and the recent transactions,
// which are the keeper's own record: they are read back from the previous file at start, so a restart keeps them. A
// previous file that cannot be read is moved aside (and alerted on) rather than stopping the keeper.

import { feedTag, isSettled, nextWindowAfter, outcome, type Feed } from "@parallax/chain";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { PublicKey } from "@solana/web3.js";
import type { Action, Alert } from "./plan";
import { iso, sol, usdc } from "./plan";
import type { Snapshot } from "./snapshot";

const RECENT = 100;

type Counts = Record<string, number>;
type Recent = { at: string; action: string; target: string; signature?: string; error?: string };

export type Status = {
  version: 1;
  keeper: string;
  updatedAt: string;
  lastTick: { chainTime: string; durationMs: number; actions: number; failed: number };
  wallet: { sol: string; usdc: string | null };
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
    pausedForMarkets: boolean;
    rounds?: { live: number; pending: number; settled: number; nextWindowStart: string };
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
  alerts: Alert[];
  recent: Recent[];
};

export class StatusBook {
  readonly #path: string;
  readonly #keeper: PublicKey;
  #counts: Record<string, Counts> = {};
  #recent: Recent[] = [];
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
      this.#counts = previous.counts as Record<string, Counts>;
      this.#recent = previous.recent;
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
    const status: Status = {
      version: 1,
      keeper: this.#keeper.toBase58(),
      updatedAt: new Date().toISOString(),
      lastTick: { chainTime: iso(s.now), durationMs: t.durationMs, actions: t.actions, failed: t.failed },
      wallet: { sol: sol(s.wallet.lamports), usdc: s.wallet.usdc === null ? null : usdc(s.wallet.usdc) },
      marketsRead: ms !== null,
      adapterDeployed: ms ? ms.adapterDeployed : null,
      oracle: {
        maxOpenLeadSecs: s.config.params.maxOpenLeadSecs,
        roundRetentionSecs: s.config.params.roundRetentionSecs,
      },
      feeds: s.served.map(({ name, address, feed }) => {
        const base = { name, address: address.toBase58(), exists: feed !== null, pausedForMarkets: t.paused.has(name) };
        if (!feed) return base;
        const rounds = s.rounds.filter((r) => r.round.feed.equals(address));
        const settled = rounds
          .filter((r) => isSettled(r.round))
          .sort((a, b) => Number(b.round.windowStart - a.round.windowStart));
        const last = settled[0];
        return {
          ...base,
          status: feed.status,
          rewarded: feed.rewarded,
          cadenceSecs: feed.cadenceSecs,
          rounds: {
            live: rounds.length,
            pending: rounds.length - settled.length,
            settled: settled.length,
            nextWindowStart: iso(nextWindowAfter(feed, now)),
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
