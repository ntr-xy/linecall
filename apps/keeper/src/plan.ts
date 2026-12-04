// The tick's decisions: a pure function from a chain snapshot (snapshot.ts) and the keeper's policy to the actions to
// take and the alerts to raise. Nothing here reads the chain or remembers anything between ticks, so the keeper does
// the same thing after a restart in any state as it would have done without one.
//
// Rounds (every served feed, every feed an unresolved market follows, and every round the keeper paid for):
//   - open each window on a served Active feed's cadence from now up to the round lead (at most the oracle's
//     max_open_lead_secs ahead), earliest window first across feeds;
//   - open late every window of a served Active feed that started without a round and is still creatable (6 h): it
//     settles at once as Failed { NotOpened }, so a window nobody opened always counts as a failure in the feed's
//     statistics (its rent comes back when it closes). At most `lateOpensPerTick` per tick, oldest first, and only
//     while the wallet keeps `reserveSol` after them, so coming back from a long outage cannot spend the wallet at once;
//   - open (late if need be) the window an unresolved market follows on any feed, first of all, so the market rolls on
//     instead of waiting for absence to become provable;
//   - every open of a window still in the future is sent with the window start as its deadline: landing later would
//     create it NotOpened;
//   - finalize a round once its reveal phase is over and every revealed commit is visible (alert if one stays
//     settling);
//   - close each commit of a settled round `commitCloseGraceSecs` after settlement (its verifier normally has by then);
//   - close a settled round with no open commits once its retention is over, unless an unresolved market follows it
//     (a market reads its round; a closed round can only be read as RoundExpired after 12 h). With the market side
//     unreadable no round is closed.
//
// Markets (only once the adapter is deployed and the market side was read):
//   - the keeper's liquidity comes out as soon as trading has ended (pm-AMM's end_ts) and before resolution, since
//     pm-AMM refuses withdrawals once a market is resolved; if someone else resolved first, claim residuals instead;
//   - equal YES and NO go back to collateral (redeem_pair, valid resolved or not) as soon as the keeper holds both, so
//     resolution only decides the directional remainder and a market that can never resolve (RoundExpired) strands
//     only that remainder;
//   - resolve when the followed round is settled, or provably never opened; a followed round that cannot be read any
//     more (RoundExpired) is terminal and alerted;
//   - redeem the keeper's outcome tokens once resolved, and close its empty outcome-token accounts once nothing more can
//     arrive in them (their rent comes back): resolved with no residuals pending (pm-AMM accrues nothing after
//     resolution), or unresolved with no liquidity left in it; sweep creator fees into the oracle's reward vault;
//   - open one market per period (`windowEverySecs`, UTC-aligned) on each rewarded, Active, unpaused served feed, before
//     the period starts (so every market of the period is still unresolved and visible): on the period's earliest
//     window within the lead whose round is pending, far enough ahead and not refused by the programs under the feed's
//     current state (a refused window passes the period on to its next window), at threshold
//     K = floor(mean of the window's hour), seeded with `seedUsdc` in the same transaction, while the wallet keeps
//     `reserveSol` after this tick's spending.

import {
  absenceMeansNeverOpened,
  hourMean,
  hourOfDay,
  isSettled,
  nextWindowAfter,
  OPEN_HORIZON_SECS,
  outcome,
  phase,
  retainedUntil,
  windowCreatable,
  type Feed,
} from "@parallax/chain";
import type { PublicKey } from "@solana/web3.js";
import type { KeeperConfig } from "./config";
import type { Holding, MarketEntry, RoundEntry, Snapshot } from "./snapshot";

export type Action =
  | {
      kind: "openRound";
      feed: PublicKey;
      windowStart: bigint;
      why: "cadence" | "late" | "followed";
      /** Chain time the send must land by: the window start for a window still in the future, else none. */
      deadline: bigint | null;
    }
  | { kind: "finalize"; feed: PublicKey; round: PublicKey; windowStart: bigint; revealedCommits: PublicKey[] }
  | { kind: "closeCommit"; feed: PublicKey; round: PublicKey; verifier: PublicKey; payer: PublicKey }
  | { kind: "closeRound"; round: PublicKey; feed: PublicKey; windowStart: bigint; payer: PublicKey }
  | { kind: "withdraw"; holding: Holding; shares: bigint }
  | { kind: "claimResiduals"; holding: Holding }
  | { kind: "redeemPair"; holding: Holding; amount: bigint }
  | { kind: "redeem"; holding: Holding }
  | { kind: "closeTokenAccounts"; holding: Holding; accounts: ("yes" | "no")[] }
  | { kind: "resolve"; market: MarketEntry }
  | { kind: "sweepFees"; amount: bigint }
  | { kind: "openMarket"; feed: PublicKey; round: PublicKey; windowStart: bigint; threshold: bigint };

export type Alert = {
  kind:
    | "lowSol"
    | "lowUsdc"
    | "unresolvedMarket"
    | "expiredMarket"
    | "missingFeed"
    | "pauseList"
    | "marketRead"
    | "stuckRound"
    | "statusFile"
    | "marketId"
    | "lateOpensDeferred";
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

/** Fee of a one-signature transaction (lamports), for this tick's spending estimate. */
const TX_FEE = 5_000n;

const key = (p: PublicKey) => p.toBase58();
const roundKey = (feed: PublicKey | string, windowStart: bigint) => `${feed.toString()}:${windowStart}`;
const floorDiv = (a: bigint, d: bigint) => (a >= 0n ? a / d : -((-a + d - 1n) / d));

/** A send deadline for a window still in the future (its start); none for one that has started. */
const futureOnly = (w: bigint, now: bigint): bigint | null => (w > now ? w : null);

/** The UTC-aligned period of `period` seconds that `w` falls in. */
export const periodOf = (w: bigint, period: bigint) => floorDiv(w, period);

export function plan(s: Snapshot, p: Policy): Plan {
  const { config: cfg, keeper } = p;
  const now = BigInt(s.now);
  const actions: Action[] = [];
  const alerts: Alert[] = [];
  const maxLead = BigInt(s.config.params.maxOpenLeadSecs);
  const lead = cfg.roundLeadSecs === undefined ? maxLead : BigInt(Math.min(cfg.roundLeadSecs, Number(maxLead)));
  const ms = s.markets.ok ? s.markets : null;
  if (!s.markets.ok) alerts.push({ kind: "marketRead", message: `market side unreadable: ${s.markets.error}` });

  const rounds = new Map<string, RoundEntry>();
  for (const r of s.rounds) rounds.set(roundKey(r.round.feed, r.round.windowStart), r);
  const unresolved = ms?.unresolved ?? [];
  const followed = new Set(unresolved.map((m) => roundKey(m.market.feed, m.market.windowStart)));
  const toOpen = new Map<string, Action & { kind: "openRound" }>();

  // ---------------------------------------------------------------------------------------------------------------
  // Rounds on the cadence, and windows that started without one

  for (const { name, address, feed } of s.served) {
    if (!feed) {
      alerts.push({ kind: "missingFeed", message: `feed ${name} (${key(address)}) does not exist` });
      continue;
    }
    if (feed.status !== "active") continue;
    const cadence = BigInt(feed.cadenceSecs);
    for (let w = nextWindowAfter(feed, now - BigInt(OPEN_HORIZON_SECS)); w - now <= lead; w += cadence) {
      if (w < feed.registeredAt || rounds.has(roundKey(address, w))) continue;
      const why = w <= now ? "late" : "cadence";
      toOpen.set(roundKey(address, w), {
        kind: "openRound",
        feed: address,
        windowStart: w,
        why,
        deadline: futureOnly(w, now),
      });
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Markets: the keeper's stakes, resolution, and the windows markets follow

  if (ms?.adapterDeployed) {
    for (const h of ms.holdings) {
      const { pmAmmMarket: pm, position } = h;
      const liquidity = position !== null && position.shares > 0n;
      const residualsPending =
        liquidity &&
        (position.yesPerShareCheckpoint !== pm.cumYesPerShare ||
          position.noPerShareCheckpoint !== pm.cumNoPerShare ||
          position.excessYes > 0n ||
          position.excessNo > 0n);
      if (liquidity) {
        if (!pm.resolved && now >= pm.endTs) actions.push({ kind: "withdraw", holding: h, shares: position.shares });
        else if (pm.resolved && residualsPending) actions.push({ kind: "claimResiduals", holding: h });
      }
      const [yes, no] = [h.yes ?? 0n, h.no ?? 0n];
      if (pm.resolved && (yes > 0n || no > 0n)) actions.push({ kind: "redeem", holding: h });
      else if (!pm.resolved && yes > 0n && no > 0n)
        actions.push({ kind: "redeemPair", holding: h, amount: yes < no ? yes : no });
      else if (pm.resolved ? !residualsPending : !liquidity && yes === 0n && no === 0n) {
        // Nothing more can arrive in them: close the empty token accounts for their rent.
        const empty = (["yes", "no"] as const).filter((side) => h[side] === 0n);
        if (empty.length > 0) actions.push({ kind: "closeTokenAccounts", holding: h, accounts: [...empty] });
      }
    }

    for (const m of unresolved) {
      const { market } = m;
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
            deadline: futureOnly(w, now),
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
    if (ms.feesToSweep !== null && ms.feesToSweep > 0n) actions.push({ kind: "sweepFees", amount: ms.feesToSweep });
  }

  // Followed windows first (unresolved markets wait on them), then upcoming windows earliest first across feeds (the
  // nearest deadline). Windows that started without a round come after everything else, oldest first (nearest the open
  // horizon), within the late-open budget below.
  const byWindow = (a: { windowStart: bigint }, b: { windowStart: bigint }) =>
    a.windowStart < b.windowStart ? -1 : a.windowStart > b.windowStart ? 1 : 0;
  const pendingOpens = [...toOpen.values()];
  const followedOpens = pendingOpens.filter((o) => o.why === "followed").sort(byWindow);
  const cadenceOpens = pendingOpens.filter((o) => o.why === "cadence").sort(byWindow);
  const urgent = [...followedOpens, ...cadenceOpens];
  const late = pendingOpens.filter((o) => o.why === "late").sort(byWindow);

  // ---------------------------------------------------------------------------------------------------------------
  // Settling and closing rounds

  const cranked = new Set([...s.served.map((f) => key(f.address)), ...unresolved.map((m) => key(m.market.feed))]);
  for (const { address, round } of s.rounds) {
    if (!cranked.has(key(round.feed)) && !round.payer.equals(keeper)) continue;
    const commits = s.commits.get(key(address)) ?? [];
    const ph = phase(round, now);
    if (ph === "settling") {
      const revealed = commits.filter((c) => c.commit.reveal !== null).map((c) => c.address);
      // A snapshot that does not yet show every reveal would fail finalize (RevealCountMismatch): wait for it, and alert
      // if it keeps not showing them. (A finalize that is sent and fails is reported as a failed action.)
      if (revealed.length === round.revealCount)
        actions.push({
          kind: "finalize",
          feed: round.feed,
          round: address,
          windowStart: round.windowStart,
          revealedCommits: revealed,
        });
      else if (now - round.revealEnd > BigInt(cfg.alerts.stuckSettlingSecs))
        alerts.push({
          kind: "stuckRound",
          message: `round ${key(address)} (window ${iso(round.windowStart)}) is still settling ${now - round.revealEnd} s after its reveal phase (${revealed.length}/${round.revealCount} reveals visible)`,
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
      ms !== null &&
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
  // Late opens, bounded by count and by the reserve after everything else this tick sends. Their rent is a Round's,
  // read from the snapshot: with no round to read it from, none is opened late this tick (the cadence's rounds give
  // one next tick).

  const roundRent = s.rounds.length > 0 ? BigInt(Math.max(...s.rounds.map((r) => r.lamports))) : null;
  let spent = BigInt(urgent.length) * ((roundRent ?? 0n) + TX_FEE) + BigInt(actions.length) * TX_FEE;
  const lateTaken: typeof late = [];
  for (const o of late) {
    if (roundRent === null || lateTaken.length >= cfg.lateOpensPerTick) break;
    if (s.wallet.lamports - spent - roundRent - TX_FEE < cfg.reserveSol) break;
    spent += roundRent + TX_FEE;
    lateTaken.push(o);
  }
  if (lateTaken.length < late.length)
    alerts.push({
      kind: "lateOpensDeferred",
      message: `${late.length - lateTaken.length} window(s) that started without a round wait for a later tick (at most ${cfg.lateOpensPerTick} per tick, ${roundRent === null ? "no round rent known yet" : `reserve ${sol(cfg.reserveSol)} SOL`})`,
    });
  actions.unshift(...urgent, ...lateTaken);

  // ---------------------------------------------------------------------------------------------------------------
  // New markets, while the wallet keeps its reserve after this tick's spending

  if (ms?.adapterDeployed) {
    // Every round open and every other action of this tick is already in `spent`; markets need rounds in the snapshot,
    // so the round rent in it is known here.
    let solLeft = s.wallet.lamports - spent;
    let usdcLeft = s.wallet.usdc ?? 0n;
    const period = BigInt(cfg.markets.windowEverySecs);
    for (const { name, address, feed } of s.served) {
      if (!feed || !feed.rewarded || feed.status !== "active" || p.paused.has(name)) continue;
      // Only periods that have not started: none of their windows has, so every market on one is still unresolved and
      // in the snapshot. Periods that already have a market on this feed (it opened on its pm-AMM end_ts):
      const taken = new Set(
        unresolved.filter((m) => m.market.feed.equals(address)).map((m) => periodOf(m.pmAmmMarket.endTs, period)),
      );
      const cadence = BigInt(feed.cadenceSecs);
      for (let w = nextWindowAfter(feed, now); w - now <= lead; w += cadence) {
        if (periodOf(w, period) * period <= now || taken.has(periodOf(w, period))) continue;
        if (w - now < BigInt(cfg.markets.minLeadSecs)) continue;
        const r = rounds.get(roundKey(address, w));
        if (!r || outcome(r.round).kind !== "pending") continue;
        if (p.refused(r.address, feed)) continue;
        const threshold = hourMean(feed.histogram[hourOfDay(w)]!);
        if (threshold === null) continue; // no history in this hour: nothing to set K from
        if (solLeft - cfg.markets.costSol - TX_FEE < cfg.reserveSol || usdcLeft < cfg.markets.seedUsdc) break;
        solLeft -= cfg.markets.costSol + TX_FEE;
        usdcLeft -= cfg.markets.seedUsdc;
        taken.add(periodOf(w, period));
        actions.push({ kind: "openMarket", feed: address, round: r.address, windowStart: w, threshold });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Wallet

  if (s.wallet.lamports < cfg.alerts.lowSol)
    alerts.push({ kind: "lowSol", message: `keeper wallet holds ${sol(s.wallet.lamports)} SOL` });
  if (ms?.adapterDeployed && (s.wallet.usdc ?? 0n) < cfg.alerts.lowUsdc)
    alerts.push({ kind: "lowUsdc", message: `keeper wallet holds ${usdc(s.wallet.usdc ?? 0n)} mUSDC` });

  return { actions, alerts };
}

export const iso = (unixSecs: bigint | number) => new Date(Number(unixSecs) * 1000).toISOString();
export const sol = (lamports: bigint) => (Number(lamports) / 1e9).toFixed(4);
export const usdc = (base: bigint) => (Number(base) / 1e6).toFixed(2);
