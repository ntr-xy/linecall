// The keeper's health and status file, rewritten atomically after every tick, for operators and the API.
//
// Everything in it is derived from the tick's chain snapshot except the activity counters and the recent transactions,
// which are the keeper's own record: they are read back from the previous file at start, so a restart keeps them.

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
  adapterDeployed: boolean;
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
      keeperShares: string | null;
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
  #last: Status | null = null;

  constructor(path: string, keeper: PublicKey) {
    this.#path = path;
    this.#keeper = keeper;
    if (existsSync(path)) {
      // Written atomically, so a file that does not parse is corruption: refuse rather than reset the record.
      const previous = JSON.parse(readFileSync(path, "utf8")) as Status;
      this.#counts = previous.counts;
      this.#recent = previous.recent;
    }
  }

  get last(): Status | null {
    return this.#last;
  }

  /** Records one action's transaction (or its failure). */
  record(action: Action, s: Snapshot, result: { signature: string } | { error: string }): void {
    const target = targetOf(action, s);
    this.#recent.unshift({ at: new Date().toISOString(), action: action.kind, target, ...result });
    this.#recent.length = Math.min(this.#recent.length, RECENT);
    if ("error" in result) return;
    const group = isMarketAction(action) ? "markets" : target;
    const counts = (this.#counts[group] ??= {});
    const name = action.kind === "openRound" && action.why === "followed" ? "openRoundLate" : action.kind;
    counts[name] = (counts[name] ?? 0) + 1;
  }

  /** Builds and writes the status after a tick. */
  tick(
    s: Snapshot,
    t: { alerts: Alert[]; actions: number; failed: number; durationMs: number; paused: ReadonlySet<string> },
  ): Status {
    const now = BigInt(s.now);
    const status: Status = {
      version: 1,
      keeper: this.#keeper.toBase58(),
      updatedAt: new Date().toISOString(),
      lastTick: { chainTime: iso(s.now), durationMs: t.durationMs, actions: t.actions, failed: t.failed },
      wallet: { sol: sol(s.wallet.lamports), usdc: s.wallet.usdc === null ? null : usdc(s.wallet.usdc) },
      adapterDeployed: s.adapterDeployed,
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
        open: s.markets
          .filter((m) => m.market.status === "unresolved")
          .map((m) => ({
            address: m.address.toBase58(),
            pmAmmMarket: m.market.pmAmmMarket.toBase58(),
            feed: nameOf(s, m.market.feed),
            threshold: m.market.threshold.toString(),
            windowStart: iso(m.market.windowStart),
            attempts: m.market.attempts,
            maxAttempts: m.market.maxAttempts,
            endTs: iso(m.pmAmmMarket.endTs),
            keeperShares: m.position ? m.position.shares.toString() : null,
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
  ["withdraw", "claimResiduals", "resolve", "redeem", "sweepFees", "openMarket"].includes(a.kind);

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
    case "resolve":
    case "redeem":
      return a.market.address.toBase58();
    case "sweepFees":
      return "reward vault";
  }
}
