// The tick's decisions: a pure function from a chain snapshot (snapshot.ts) and the keeper's policy to the actions to
// take and the alerts to raise. Nothing here reads the chain or remembers anything between ticks, so the keeper does
// the same thing after a restart in any state as it would have done without one.
//
// Rounds (every served feed, every feed a market follows, and every round the keeper paid for):
//   - open each window on a served Active feed's cadence from now up to the round lead (at most the oracle's
//     max_open_lead_secs ahead). A window that has started is never opened just because the keeper was away: a
//     late round is Failed { NotOpened } and counts against the feed's failure rate;
//   - the exception is a window an unresolved market follows: it is opened, late if need be (→ NotOpened), while the
//     oracle still allows (6 h), so the market can roll on instead of waiting for absence to become provable;
//   - finalize a round once its reveal phase is over and every revealed commit is visible;
//   - close each commit of a settled round `commitCloseGraceSecs` after settlement (its verifier normally has by then);
//   - close a settled round with no open commits once its retention is over, unless an unresolved market follows it
//     (a market reads its round; a closed round can only be read as RoundExpired after 12 h).
//
// Markets (only once the adapter is deployed):
//   - the keeper's own liquidity comes out as soon as trading has ended (pm-AMM's end_ts, the market's first window
//     start) and before resolution, since pm-AMM refuses withdrawals once a market is resolved; if someone else
//     resolved first, the residual path (claim residuals) recovers the same tokens;
//   - resolve when the followed round is settled, or provably never opened; a followed round that cannot be read
//     any more (RoundExpired) is terminal and alerted;
//   - redeem the keeper's outcome tokens once resolved; sweep creator fees into the oracle's reward vault;
//   - open one market per period (`windowEverySecs`) on each rewarded, unpaused served feed, on the period's first
//     window whose round is pending and far enough ahead, at threshold K = floor(mean of the window's hour), seeded
//     with `seedUsdc` in the same transaction.

import {
  absenceMeansNeverOpened,
  hourMean,
  hourOfDay,
  isSettled,
  nextWindowAfter,
  oraclePda,
  outcome,
  phase,
  retainedUntil,
  windowCreatable,
  type Feed,
} from "@parallax/chain";
import type { PublicKey } from "@solana/web3.js";
import type { KeeperConfig } from "./config";
import type { MarketEntry, RoundEntry, Snapshot } from "./snapshot";

export type Action =
  | { kind: "openRound"; feed: PublicKey; windowStart: bigint; why: "cadence" | "followed" }
  | { kind: "finalize"; feed: PublicKey; round: PublicKey; windowStart: bigint; revealedCommits: PublicKey[] }
  | { kind: "closeCommit"; feed: PublicKey; round: PublicKey; verifier: PublicKey; payer: PublicKey }
  | { kind: "closeRound"; round: PublicKey; feed: PublicKey; windowStart: bigint; payer: PublicKey }
  | { kind: "withdraw"; market: MarketEntry; shares: bigint }
  | { kind: "claimResiduals"; market: MarketEntry }
  | { kind: "resolve"; market: MarketEntry }
  | { kind: "redeem"; market: MarketEntry }
  | { kind: "sweepFees"; amount: bigint }
  | { kind: "openMarket"; feed: PublicKey; round: PublicKey; windowStart: bigint; threshold: bigint };

export type Alert = {
  kind: "lowSol" | "lowUsdc" | "unresolvedMarket" | "expiredMarket" | "missingFeed" | "pauseList";
  message: string;
};

export type Policy = {
  config: KeeperConfig;
  keeper: PublicKey;
  /** Feed names paused for new markets. */
  paused: ReadonlySet<string>;
  /** Whether a market open on this round was refused by the programs under the feed's current state. */
  refused: (round: PublicKey, feed: Feed) => boolean;
};

export type Plan = { actions: Action[]; alerts: Alert[] };

const key = (p: PublicKey) => p.toBase58();
const roundKey = (feed: PublicKey | string, windowStart: bigint) => `${feed.toString()}:${windowStart}`;

/** Whether `w` is the first window of its `period` (UTC-aligned) on a feed with this cadence. */
export function firstOfPeriod(w: bigint, cadence: bigint, period: bigint): boolean {
  const floorDiv = (a: bigint) => (a >= 0n ? a / period : -((-a + period - 1n) / period));
  return floorDiv(w) !== floorDiv(w - cadence);
}

export function plan(s: Snapshot, p: Policy): Plan {
  const { config: cfg, keeper } = p;
  const now = BigInt(s.now);
  const actions: Action[] = [];
  const alerts: Alert[] = [];
  const maxLead = BigInt(s.config.params.maxOpenLeadSecs);
  const lead = cfg.roundLeadSecs === undefined ? maxLead : BigInt(Math.min(cfg.roundLeadSecs, Number(maxLead)));

  const rounds = new Map<string, RoundEntry>();
  for (const r of s.rounds) rounds.set(roundKey(r.round.feed, r.round.windowStart), r);
  const unresolved = s.markets.filter((m) => m.market.status === "unresolved");
  const followed = new Set(unresolved.map((m) => roundKey(m.market.feed, m.market.windowStart)));
  const toOpen = new Map<string, Action & { kind: "openRound" }>();

  // ---------------------------------------------------------------------------------------------------------------
  // Rounds on the cadence

  for (const { name, address, feed } of s.served) {
    if (!feed) {
      alerts.push({ kind: "missingFeed", message: `feed ${name} (${key(address)}) does not exist` });
      continue;
    }
    if (feed.status !== "active") continue;
    const cadence = BigInt(feed.cadenceSecs);
    for (let w = nextWindowAfter(feed, now); w - now <= lead; w += cadence) {
      if (w < feed.registeredAt || rounds.has(roundKey(address, w))) continue;
      toOpen.set(roundKey(address, w), { kind: "openRound", feed: address, windowStart: w, why: "cadence" });
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Markets: liquidity out, resolution, redemption, and the windows they follow

  if (s.adapterDeployed) {
    for (const m of s.markets) {
      const { market, pmAmmMarket, position } = m;
      if (position && position.shares > 0n) {
        if (!pmAmmMarket.resolved && now >= pmAmmMarket.endTs)
          actions.push({ kind: "withdraw", market: m, shares: position.shares });
        else if (
          pmAmmMarket.resolved &&
          (position.yesPerShareCheckpoint !== pmAmmMarket.cumYesPerShare ||
            position.noPerShareCheckpoint !== pmAmmMarket.cumNoPerShare ||
            position.excessYes > 0n ||
            position.excessNo > 0n)
        )
          actions.push({ kind: "claimResiduals", market: m });
      }
      if (pmAmmMarket.resolved && ((m.yes ?? 0n) > 0n || (m.no ?? 0n) > 0n))
        actions.push({ kind: "redeem", market: m });
      if (market.status !== "unresolved") continue;

      const w = market.windowStart;
      const r = rounds.get(roundKey(market.feed, w));
      if (r) {
        if (isSettled(r.round)) actions.push({ kind: "resolve", market: m });
      } else if (absenceMeansNeverOpened(w, now)) {
        actions.push({ kind: "resolve", market: m });
      } else if (windowCreatable(w, now)) {
        const feed = s.feeds.get(key(market.feed));
        if (feed && w - now <= maxLead && w >= feed.registeredAt)
          toOpen.set(roundKey(market.feed, w), {
            kind: "openRound",
            feed: market.feed,
            windowStart: w,
            why: "followed",
          });
      } else {
        alerts.push({
          kind: "expiredMarket",
          message: `market ${key(m.address)} follows window ${iso(w)}, whose round is gone (RoundExpired): it cannot resolve`,
        });
        continue;
      }
      if (now - w > BigInt(cfg.alerts.unresolvedSecs))
        alerts.push({
          kind: "unresolvedMarket",
          message: `market ${key(m.address)} is unresolved ${(Number(now - w) / 3600) | 0 || "<1"} h after its window ${iso(w)}`,
        });
    }
    if (s.feesToSweep !== null && s.feesToSweep > 0n) actions.push({ kind: "sweepFees", amount: s.feesToSweep });
  }

  // Followed windows first: they are what unresolved markets wait on.
  const opens = [...toOpen.values()].sort((a, b) => (a.why === b.why ? 0 : a.why === "followed" ? -1 : 1));
  actions.unshift(...opens);

  // ---------------------------------------------------------------------------------------------------------------
  // Settling and closing rounds

  const commitsByRound = new Map<string, Snapshot["commits"]>();
  for (const c of s.commits) {
    const list = commitsByRound.get(key(c.commit.round)) ?? [];
    list.push(c);
    commitsByRound.set(key(c.commit.round), list);
  }
  const cranked = new Set([...s.served.map((f) => key(f.address)), ...s.markets.map((m) => key(m.market.feed))]);
  for (const { address, round } of s.rounds) {
    if (!cranked.has(key(round.feed)) && !round.payer.equals(keeper)) continue;
    const commits = commitsByRound.get(key(address)) ?? [];
    const ph = phase(round, now);
    if (ph === "settling") {
      const revealed = commits.filter((c) => c.commit.reveal !== null).map((c) => c.address);
      // A snapshot that does not yet show every reveal would fail finalize (RevealCountMismatch): wait for it.
      if (revealed.length === round.revealCount)
        actions.push({
          kind: "finalize",
          feed: round.feed,
          round: address,
          windowStart: round.windowStart,
          revealedCommits: revealed,
        });
      continue;
    }
    if (!isSettled(round)) continue;
    if (now >= round.settledAt + BigInt(cfg.commitCloseGraceSecs))
      for (const c of commits)
        actions.push({
          kind: "closeCommit",
          feed: round.feed,
          round: address,
          verifier: c.commit.verifier,
          payer: c.commit.payer,
        });
    if (
      commits.length === 0 &&
      round.settledCount === round.commitCount &&
      now >= retainedUntil(round) &&
      !followed.has(roundKey(round.feed, round.windowStart))
    )
      actions.push({
        kind: "closeRound",
        round: address,
        feed: round.feed,
        windowStart: round.windowStart,
        payer: round.payer,
      });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // New markets

  if (s.adapterDeployed) {
    const opened = new Set(s.markets.map((m) => roundKey(m.market.feed, m.market.windowStart)));
    const canAfford = s.wallet.lamports >= cfg.markets.reserveSol && (s.wallet.usdc ?? 0n) >= cfg.markets.seedUsdc;
    for (const { name, address, feed } of s.served) {
      if (!feed || !feed.rewarded || feed.status !== "active" || p.paused.has(name) || !canAfford) continue;
      const cadence = BigInt(feed.cadenceSecs);
      for (let w = nextWindowAfter(feed, now); w - now <= lead; w += cadence) {
        if (w - now < BigInt(cfg.markets.minLeadSecs)) continue;
        if (!firstOfPeriod(w, cadence, BigInt(cfg.markets.windowEverySecs))) continue;
        const r = rounds.get(roundKey(address, w));
        if (!r || outcome(r.round).kind !== "pending" || opened.has(roundKey(address, w))) continue;
        if (p.refused(r.address, feed)) continue;
        const threshold = hourMean(feed.histogram[hourOfDay(w)]!);
        if (threshold === null) continue; // no history in this hour: nothing to set K from
        actions.push({ kind: "openMarket", feed: address, round: r.address, windowStart: w, threshold });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Wallet

  if (s.wallet.lamports < cfg.alerts.lowSol)
    alerts.push({ kind: "lowSol", message: `keeper wallet holds ${sol(s.wallet.lamports)} SOL` });
  if (s.adapterDeployed && (s.wallet.usdc ?? 0n) < cfg.alerts.lowUsdc)
    alerts.push({ kind: "lowUsdc", message: `keeper wallet holds ${usdc(s.wallet.usdc ?? 0n)} mUSDC` });

  return { actions, alerts };
}

export const iso = (unixSecs: bigint | number) => new Date(Number(unixSecs) * 1000).toISOString();
export const sol = (lamports: bigint) => (Number(lamports) / 1e9).toFixed(4);
export const usdc = (base: bigint) => (Number(base) / 1e6).toFixed(2);
/** The round address of a window (for logs and status). */
export const roundAddress = (feed: PublicKey, windowStart: bigint) => oraclePda.round(feed, windowStart);
