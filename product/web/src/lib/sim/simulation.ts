// An in-browser simulation of the live deployment, so every screen and every round stage can be built and seen
// before (and without) the API: the Tokyo feed with its live spec and schedule, rounds on the oracle's phase clock,
// three verifiers whose readings are really signed (they verify like a live verifier's), one market per round on
// pm-AMM's exact swap maths, a crowd of other players, and the player's own trades.
//
// It implements the same DataSource and PlayerAccount as the real API and wallets: screens cannot tell them apart.
// Loaded only when VITE_DATA=mock (a separate chunk), so it never ships in an API build.
//
// Provenance of the fixed inputs:
// - spec.json: specs/4937f0cc…d85.json, the live Tokyo spec (window 60 s, the counting line).
// - Schedule, quorum, tolerance: the live feed's manifest (hours 0x1fff00, 900 s, quorum 2, tolerance 2 / 300 bps).
// - Phase durations: the live oracle config (observe 90 s, commit 480 s, reveal 120 s).
// - Opening pool: packages/chain/test/pm-amm-vectors.json case "m1", a state the pinned pm-AMM binary produced
//   (≈100 mUSDC of liquidity at an even price), rebased in time onto each market.
// - max attempts: pm-AMM adapter `max_attempts(900)` = ceil(3 h / 900 s) = 12.
// - Programs: the real program ids and IDL accounts (@parallax/chain), one simulated upgrade key for both, the IDLs
//   matching (as on devnet).
import {
  BUY_DIRECTION,
  canonicalMetadataAddress,
  exits,
  OUR_PROGRAMS,
  planExit,
  marketPrice,
  openProfit,
  q48ToBps,
  quoteExitSale,
  quoteSwap,
  resolvedProfit,
  SELL_DIRECTION,
  type Exit,
  type ExitPlan,
  type Holding,
  type PmAmmMarket,
  type SwapQuote,
} from "@parallax/chain";
import {
  ascii,
  evidenceRoot,
  fromHex,
  initialsDenied,
  initialsSigned,
  initialsValid,
  sha256,
  signReading,
  toHex,
  type InitialsClaim,
  type Reading,
  type Spec,
} from "@parallax/core";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { PublicKey } from "@solana/web3.js";
import { ApiError, type DataSource } from "../api/source";
import type {
  Eligibility,
  Commit,
  Feed,
  Health,
  LeaderboardEntry,
  Market,
  Quote,
  RoundDetail,
  RoundSummary,
  Stats,
  StoredReading,
  SwapDirection,
  Trade as TradeView,
  Wallet,
} from "../api/types";
import { nextOperating, operates, type Schedule } from "../game/schedule";
import { TicketChanged, type Balances, type Held, type PlayerAccount, type Sent, type Side } from "../play/account";
import specJson from "./spec.json";

export const SIM_SPEC_HASH = "4937f0ccf0fb78d8cc43fe972d838558bf1e9d8fee9bb90e1d8e08f29c5ccd85";
const SPEC = specJson as unknown as Spec;
const WINDOW_SECS = 60;
const PHASES = { observe: 90, commit: 480, reveal: 120 } as const;
/** The settle transaction lands this long after the reveal phase ends (the keeper's crank). */
const SETTLE_SECS = 12;
/** A market resolves this long after its round settles. */
const RESOLVE_SECS = 10;
/** The keeper opens a round's market this long before its window (just after the previous window). */
const MARKET_LEAD = 780;
const MAX_ATTEMPTS = 12;
const QUORUM = 2;
const FEED_NAME = "tokyo-yasukuni";
const YOUTUBE_ID = "ErHJBXTmm2Q";
const U = 1_000_000n;

export type SimOptions = {
  /** Unix seconds now; default the wall clock. */
  now?: () => number;
  /** Operating hours as the oracle's UTC hour mask; default the live feed's 0x1fff00 (08:00–20:59 UTC). */
  hoursMask?: number;
};

// ---------------------------------------------------------------------------------------------------------------------
// Deterministic randomness: every simulated fact is a function of its window start, so reloads agree.

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const seedOf = (tag: string): number => {
  const h = sha256(ascii(tag));
  return (h[0]! | (h[1]! << 8) | (h[2]! << 16) | (h[3]! << 24)) >>> 0;
};
/** A valid-looking base58 public key, fixed per tag. */
const keyOf = (tag: string): string => base58.encode(sha256(ascii(`sim/key/${tag}`)));
const sigOf = (tag: string): string =>
  base58.encode(new Uint8Array([...sha256(ascii(`sim/sig/${tag}`)), ...sha256(ascii(tag))]));
const hex32 = (tag: string): string => toHex(sha256(ascii(`sim/hex/${tag}`)));

// ---------------------------------------------------------------------------------------------------------------------
// The verifiers: real ed25519 operator keys, so their readings carry valid signatures.

const VERIFIERS = [0, 1, 2].map((i) => {
  const secret = sha256(ascii(`sim/operator/${i}`));
  return { address: keyOf(`verifier/${i}`), operator: base58.encode(ed25519.getPublicKey(secret)), secret };
});

// ---------------------------------------------------------------------------------------------------------------------
// Rounds

type SimCommit = { verifier: number; committedAt: number; revealedAt: number; value: number };
type SimRound = {
  w: number;
  address: string;
  commitStart: number;
  commitEnd: number;
  revealEnd: number;
  settledAt: number;
  /** null: Final; otherwise the oracle's FailReason. */
  failure: string | null;
  value: number;
  /** Crossing times within the window (ms), one per counted vehicle of the median count. */
  crossings: number[];
  commits: SimCommit[];
};

function simRound(w: number): SimRound {
  const r = rng(seedOf(`round/${w}`));
  const hour = new Date(w * 1000).getUTCHours();
  // Evening rush in Tokyo (UTC 9-11) is busier than the small hours (UTC 17-20).
  const mean = 34 + 10 * Math.cos(((hour - 10) / 24) * 2 * Math.PI);
  const value = Math.max(8, Math.round(mean + (r() + r() + r() - 1.5) * 12));
  const failure = r() < 0.06 ? "majorityNotOk" : null;
  const commitStart = w + PHASES.observe;
  const commitEnd = commitStart + PHASES.commit;
  const revealEnd = commitEnd + PHASES.reveal;
  const crossings = Array.from({ length: value }, () => Math.floor(r() * WINDOW_SECS * 1000)).sort((a, b) => a - b);
  const commits = VERIFIERS.map((_, i) => ({
    verifier: i,
    committedAt: commitStart + 40 + i * 70 + Math.floor(r() * 50),
    revealedAt: commitEnd + 6 + i * 22 + Math.floor(r() * 12),
    // Two verifiers agree on the median; the third is off by one now and then (within tolerance).
    value: i === 2 && r() < 0.35 ? value + 1 : value,
  }));
  return {
    w,
    address: keyOf(`round/${w}`),
    commitStart,
    commitEnd,
    revealEnd,
    settledAt: revealEnd + SETTLE_SECS,
    failure,
    value,
    crossings,
    commits,
  };
}

function phaseOf(s: SimRound, now: number): RoundSummary["phase"] {
  if (now < s.w) return "open";
  if (now < s.commitStart) return "observing";
  if (now < s.commitEnd) return "commit";
  if (now < s.revealEnd) return "reveal";
  if (now < s.settledAt) return "settling";
  return s.failure ? "failed" : "final";
}

// ---------------------------------------------------------------------------------------------------------------------
// Markets: pm-AMM pools on its exact maths

const OPENING_POOL = {
  lZero: 1175921890192905447849n,
  reserveYes: 28147497582636517203623n,
  reserveNo: 28147497671065599999978n,
  totalLpShares: 28147497671065600000000n,
  vault: 100_000_000n,
} as const;

/** The swaps the simulation's players make: buying a side with collateral, and selling it back. */
type Direction = (typeof BUY_DIRECTION)[Side] | (typeof SELL_DIRECTION)[Side];
type Trade = { t: number; direction: Direction; amountIn: bigint; wallet: string };
/** A pair redemption (pm-AMM's redeem_pair, a cash-out's first step): `pairs` of each side burned for as much
 *  collateral, out of the vault; the reserves untouched. Not a trade: the API's trades and volume count swaps. */
type Redemption = { t: number; redeemPair: bigint; wallet: string };
type PoolState = { pool: PmAmmMarket; yesSupply: bigint; noSupply: bigint; vault: bigint };
const isTrade = (op: Trade | Redemption): op is Trade => "direction" in op;

/** A swap pm-AMM would refuse, as the API answers its quote: 422, naming pm-AMM's error. */
const swapRefused = (e: unknown): ApiError =>
  new ApiError(422, `pm-AMM would refuse this swap: ${(e as Error).message}`, (e as { error?: string }).error);

/** A redemption's change to its redeemer's collateral and tokens. */
const redeemed = (pairs: bigint): Holding => ({ collateral: pairs, yes: -pairs, no: -pairs });

/** A fill's change to its trader's collateral and tokens: `amountIn` paid in, `received` out (after the fee). */
function flows(direction: Direction, amountIn: bigint, received: bigint): Holding {
  switch (direction) {
    case "usdcToYes":
      return { collateral: -amountIn, yes: received, no: 0n };
    case "usdcToNo":
      return { collateral: -amountIn, yes: 0n, no: received };
    case "yesToUsdc":
      return { collateral: received, yes: -amountIn, no: 0n };
    case "noToUsdc":
      return { collateral: received, yes: 0n, no: -amountIn };
  }
}

function openingPool(w: number, openedAt: number): PoolState {
  const k = PublicKey.default;
  const pool: PmAmmMarket = {
    authority: k,
    marketId: BigInt(w),
    collateralMint: k,
    yesMint: k,
    noMint: k,
    vault: k,
    startTs: BigInt(openedAt),
    endTs: BigInt(w),
    lZero: OPENING_POOL.lZero,
    reserveYes: OPENING_POOL.reserveYes,
    reserveNo: OPENING_POOL.reserveNo,
    lastAccrualTs: BigInt(openedAt),
    cumYesPerShare: 0n,
    cumNoPerShare: 0n,
    totalYesDistributed: 0n,
    totalNoDistributed: 0n,
    totalLpShares: OPENING_POOL.totalLpShares,
    resolved: false,
    winningSide: 0,
    bump: 255,
    name: `${FEED_NAME} ${w}`,
    initialPriceBps: 5000,
    group: k,
    unclaimedExcessYes: 0n,
    unclaimedExcessNo: 0n,
  } as PmAmmMarket;
  return { pool, yesSupply: 0n, noSupply: 0n, vault: OPENING_POOL.vault };
}

/** The crowd's trades on window w's market: deterministic, spread over its trading life, leaning one way. */
function crowdTrades(w: number): Trade[] {
  const r = rng(seedOf(`crowd/${w}`));
  const lean = r();
  const n = 14 + Math.floor(r() * 22);
  const openedAt = w - MARKET_LEAD;
  return Array.from({ length: n }, (_, i) => ({
    t: openedAt + 15 + Math.floor(((i + r()) / n) * (MARKET_LEAD - 30)),
    direction: BUY_DIRECTION[r() < lean ? "yes" : "no"],
    amountIn: BigInt(1 + Math.floor(r() ** 2 * 30)) * U,
    wallet: CROWD[Math.floor(r() * CROWD.length)]!,
  }));
}
const CROWD = Array.from({ length: 14 }, (_, i) => keyOf(`player/${i}`));

// ---------------------------------------------------------------------------------------------------------------------

export class Simulation implements DataSource {
  /** The simulation is read on demand; it has no change stream, so the app polls it. */
  readonly live = null;
  private readonly now: () => number;
  private readonly schedule: Schedule;
  private readonly roundCache = new Map<number, SimRound>();
  private readonly readingsCache = new Map<string, StoredReading[]>();
  /** The player's own trades (with what each received) and pair redemptions, in order, and collections, by market
   *  address. */
  readonly ledger = {
    ops: [] as ((Trade & { market: string; received: bigint; fee: bigint }) | (Redemption & { market: string }))[],
    collected: new Set<string>(),
  };

  constructor(opts: SimOptions = {}) {
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.schedule = { cadenceSecs: 900, offsetSecs: 0, hours: { mask: opts.hoursMask ?? 0x1fff00 } };
  }

  // -- the simulated world ---------------------------------------------------------------------------------------------

  private simAt(w: number): SimRound {
    let s = this.roundCache.get(w);
    if (!s) this.roundCache.set(w, (s = simRound(w)));
    return s;
  }

  /** Operating windows starting in [from, to], newest first. */
  private windows(from: number, to: number): number[] {
    const out: number[] = [];
    const first = Math.ceil(from / 900) * 900;
    for (let w = first; w <= to; w += 900) if (operates(this.schedule, w)) out.push(w);
    return out.reverse();
  }

  /** The window a market opened on w follows at `now`: it rolls past each failed window once that round settles. */
  private followed(w: number, now: number): { window: number; attempts: number; resolvedNoAfterMax: boolean } {
    let window = w;
    let attempts = 1;
    for (;;) {
      const s = this.simAt(window);
      if (!s.failure || now < s.settledAt + RESOLVE_SECS) return { window, attempts, resolvedNoAfterMax: false };
      if (attempts >= MAX_ATTEMPTS) return { window, attempts, resolvedNoAfterMax: true };
      const next = nextOperating(this.schedule, window + 1);
      if (next === null) return { window, attempts, resolvedNoAfterMax: false };
      window = next;
      attempts += 1;
    }
  }

  private marketAddress = (w: number) => keyOf(`market/${w}`);
  private windowOfMarket(address: string): number | null {
    // Markets exist for operating windows within a day either side of now.
    const now = this.now();
    for (const w of this.windows(now - 86_400, now + 900)) if (this.marketAddress(w) === address) return w;
    return null;
  }

  /** The market's trades and the player's redemptions up to `until`, in order (a cash-out's redemption before its sale:
   *  the sort is stable). Trades end at the window's start; pm-AMM redeems pairs at any time. */
  private opsOn(w: number, until: number): (Trade | Redemption)[] {
    const own = this.ledger.ops.filter((t) => t.market === this.marketAddress(w));
    return [...crowdTrades(w), ...own]
      .filter((t) => t.t <= until && (!isTrade(t) || t.t < w))
      .sort((a, b) => a.t - b.t);
  }

  /** Every trade and redemption up to `now`, each applied with pm-AMM's maths at its own time: the pool after them,
   *  and what each trade received. */
  private replay(w: number, now: number): { st: PoolState; fills: { trade: Trade; received: bigint }[] } {
    let st = openingPool(w, w - MARKET_LEAD);
    const fills: { trade: Trade; received: bigint }[] = [];
    for (const op of this.opsOn(w, now)) {
      if (!isTrade(op)) {
        const p = op.redeemPair;
        st = { ...st, yesSupply: st.yesSupply - p, noSupply: st.noSupply - p, vault: st.vault - p };
        continue;
      }
      const q = quoteSwap(st.pool, st, BigInt(op.t), op.direction, op.amountIn);
      st = { pool: q.market, ...q.supplies };
      fills.push({ trade: op, received: q.received });
    }
    return { st, fills };
  }

  private poolAt(w: number, now: number): PoolState {
    return this.replay(w, now).st;
  }

  private marketView(w: number, now: number): Market | null {
    const openedAt = w - MARKET_LEAD;
    if (now < openedAt) return null;
    const f = this.followed(w, now);
    const followedRound = this.simAt(f.window);
    const resolvedAt = followedRound.settledAt + RESOLVE_SECS;
    const outcome: "yes" | "no" | null = f.resolvedNoAfterMax
      ? "no"
      : !followedRound.failure && now >= resolvedAt
        ? followedRound.value > this.threshold(w)
          ? "yes"
          : "no"
        : null;
    const st = this.poolAt(w, now);
    const trades = this.opsOn(w, now).filter(isTrade);
    const priceBps = outcome === null && now < w ? q48ToBps(marketPrice(st.pool, BigInt(now))) : null;
    const volume = trades.reduce((a, t) => a + t.amountIn, 0n);
    return {
      address: this.marketAddress(w),
      pmAmmMarket: keyOf(`pmamm/${w}`),
      feed: keyOf("feed"),
      feedName: FEED_NAME,
      specHash: SIM_SPEC_HASH,
      threshold: String(this.threshold(w)),
      windowStart: f.window,
      attempts: f.attempts,
      maxAttempts: MAX_ATTEMPTS,
      status: outcome ?? "unresolved",
      opened: {
        marketId: String(w),
        round: this.simAt(w).address,
        windowStart: w,
        initialPriceBps: 5000,
        tx: this.tx(`open/${w}`, openedAt),
      },
      resolved:
        outcome === null
          ? null
          : {
              outcome,
              value: f.resolvedNoAfterMax ? null : String(followedRound.value),
              attempts: f.attempts,
              tx: this.tx(`resolve/${w}`, resolvedAt),
            },
      pmAmm: {
        endTs: w,
        resolved: outcome !== null,
        winningSide: outcome === "yes" ? 1 : outcome === "no" ? 2 : 0,
        totalLpShares: String(OPENING_POOL.totalLpShares),
        priceBps,
      },
      trades: trades.length,
      volume: String(volume),
    };
  }

  /** The line a market asks about: the hour's typical count, as the keeper's opening rule would pick. */
  private threshold(w: number): number {
    const hour = new Date(w * 1000).getUTCHours();
    return Math.round(34 + 10 * Math.cos(((hour - 10) / 24) * 2 * Math.PI));
  }

  private tx(tag: string, at: number) {
    return { signature: sigOf(tag), slot: 400_000_000 + (at % 10_000_000), at };
  }

  private summary(s: SimRound, now: number): RoundSummary {
    const phase = phaseOf(s, now);
    return {
      address: s.address,
      feed: keyOf("feed"),
      feedName: FEED_NAME,
      windowStart: s.w,
      specHash: SIM_SPEC_HASH,
      source: { platform: "youtube", id: YOUTUBE_ID, locator: `youtube:${YOUTUBE_ID}` },
      commitStart: s.commitStart,
      commitEnd: s.commitEnd,
      revealEnd: s.revealEnd,
      phase,
      outcome:
        phase === "final"
          ? { kind: "final", value: String(s.value), evidenceRoot: hex32(`evidence/${s.w}`) }
          : phase === "failed"
            ? { kind: "failed", reason: s.failure! }
            : { kind: "pending" },
      closed: false,
    };
  }

  private roundByAddress(address: string): SimRound {
    const now = this.now();
    for (const w of this.windows(now - 86_400, now + 900)) if (this.simAt(w).address === address) return this.simAt(w);
    throw new ApiError(404, `no round ${address}`);
  }

  // -- DataSource --------------------------------------------------------------------------------------------------------

  async feeds(): Promise<Feed[]> {
    return [await this.feed(FEED_NAME)];
  }

  async feed(name: string): Promise<Feed> {
    if (name !== FEED_NAME) throw new ApiError(404, `no feed ${name}`);
    const now = this.now();
    const past = this.windows(now - 86_400, now).filter(
      (w) => phaseOf(this.simAt(w), now) === "final" || phaseOf(this.simAt(w), now) === "failed",
    );
    const failures = past.filter((w) => this.simAt(w).failure).length;
    const utc = Array.from({ length: 24 }, (_, h) => h).filter((h) => (this.schedule.hours.mask >>> h) & 1);
    return {
      name: FEED_NAME,
      address: keyOf("feed"),
      tag: "tokyo",
      status: "active",
      rewarded: true,
      creator: keyOf("creator"),
      registeredAt: now - 3 * 86_400,
      bond: "100000000",
      spec: { hash: SIM_SPEC_HASH, version: 1, uri: `/v1/specs/${SIM_SPEC_HASH}` },
      cadenceSecs: 900,
      offsetSecs: 0,
      hours: { mask: this.schedule.hours.mask, utc },
      statsEpoch: 1,
      source: { platform: "youtube", id: YOUTUBE_ID, locator: `youtube:${YOUTUBE_ID}` },
      sourceOperator: keyOf("source-operator"),
      sourceOperatorAppointer: keyOf("appointer"),
      quorum: QUORUM,
      tolerance: { abs: 2, bps: 300 },
      roundsOpened: String(past.length),
      cleanRounds: String(past.length - failures),
      failures: String(failures),
      histogram: utc.map((hour) => ({ hour, samples: 4, failures: 0, mean: String(this.threshold(hour * 3600)) })),
      nextWindowStart: nextOperating(this.schedule, now + 1),
    };
  }

  async spec(hash: string): Promise<Spec> {
    if (hash !== SIM_SPEC_HASH) throw new ApiError(404, `no spec ${hash}`);
    return SPEC;
  }

  async rounds(feed: string, opts: { before?: number; limit?: number } = {}): Promise<RoundSummary[]> {
    if (feed !== FEED_NAME) throw new ApiError(404, `no feed ${feed}`);
    const now = this.now();
    // Rounds exist from the keeper opening them (a cadence ahead) back a day.
    const upTo = Math.min(opts.before ?? Infinity, now + 900);
    return this.windows(now - 86_400, upTo)
      .filter((w) => opts.before === undefined || w < opts.before)
      .slice(0, opts.limit ?? 50)
      .map((w) => this.summary(this.simAt(w), now));
  }

  async round(address: string): Promise<RoundDetail> {
    const now = this.now();
    const s = this.roundByAddress(address);
    const commits: Commit[] = s.commits
      .filter((c) => now >= c.committedAt && now >= s.commitStart)
      .map((c) => {
        const revealed = now >= c.revealedAt;
        const settled = now >= s.settledAt;
        return {
          verifier: VERIFIERS[c.verifier]!.address,
          commitment: hex32(`commitment/${s.w}/${c.verifier}`),
          reveal: revealed
            ? {
                value: String(s.failure ? 0 : c.value),
                evidenceRoot: hex32(`evidence/${s.w}`),
                status: s.failure ? "view_mismatch" : "ok",
              }
            : null,
          settlement:
            settled && revealed
              ? {
                  agreed: !s.failure && Math.abs(c.value - s.value) <= 2,
                  reward: "250000",
                  slashed: "0",
                  penalized: false,
                  tx: this.tx(`settle/${s.w}`, s.settledAt),
                }
              : null,
          closed: false,
        };
      });
    const phase = phaseOf(s, now);
    return {
      ...this.summary(s, now),
      account: {
        nextWindowStart: s.w + 900,
        specVersion: 1,
        statsEpoch: 1,
        quorum: QUORUM,
        tolerance: { abs: 2, bps: 300 },
        commitCount: commits.length,
        revealCount: commits.filter((c) => c.reveal).length,
        settledAt: phase === "final" || phase === "failed" ? s.settledAt : 0,
        rewardPerAgreeing: "250000",
      },
      commits,
      transactions: {
        opened: this.tx(`round-open/${s.w}`, s.w - 900),
        finalized: phase === "final" || phase === "failed" ? this.tx(`finalize/${s.w}`, s.settledAt) : null,
        closed: null,
      },
    };
  }

  async readings(round: string): Promise<StoredReading[]> {
    const s = this.roundByAddress(round);
    const now = this.now();
    if (s.failure) return [];
    const cached = this.readingsCache.get(round);
    const all = cached ?? s.commits.map((c) => this.signedReading(s, c.verifier, c.value, c.revealedAt));
    if (!cached) this.readingsCache.set(round, all);
    return all.filter((_, i) => now >= s.commits[i]!.revealedAt);
  }

  /** A verifier's reading of window w, signed with its operator key: it verifies like a live one. */
  private signedReading(s: SimRound, verifier: number, value: number, receivedAt: number): StoredReading {
    const startMs = s.w * 1000;
    const segments = Array.from({ length: 36 }, (_, i) => ({
      sq: 400_000 + Math.floor(s.w / 2) + i,
      pdtMs: startMs - 5000 + i * 2000,
      durMs: 2000,
      payloadHash: hex32(`segment/${s.w}/${i}`),
    }));
    // The evidence root is over each segment with its payload hash as bytes, as a verifier computes it.
    const root = toHex(evidenceRoot(segments.map((g) => ({ ...g, payloadHash: fromHex(g.payloadHash) }))));
    const crossings = s.crossings.slice(0, value);
    while (crossings.length < value) crossings.push(Math.min(59_999, (crossings.at(-1) ?? 0) + 700));
    const reading = {
      schema: 2,
      specHash: SIM_SPEC_HASH,
      source: { platform: "youtube", id: YOUTUBE_ID },
      window: { startMs, lengthMs: WINDOW_SECS * 1000 },
      segments,
      evidenceRoot: root,
      engine: { version: "0.4.1", ort: "1.31.1", ffmpeg: "7.1.0", modelSha256: hex32("model") },
      status: "ok",
      value,
      // The view check as a verifier reports it: the spec's own thresholds and tolerances, a camera that matches.
      view: {
        identity: { kind: "sobel_orientation_v1", score: 910, threshold: SPEC.view.identity.threshold },
        aim: {
          kind: "edge_alignment_v1",
          measured: true,
          tx: 0,
          ty: 1,
          scale: 2,
          roll: -1,
          maxShift: SPEC.view.aim.maxShift,
          maxScale: SPEC.view.aim.maxScale,
          maxRoll: SPEC.view.aim.maxRoll,
        },
      },
      metric: {
        kind: "line_crossing",
        events: crossings.sort((a, b) => a - b).map((tMs, track) => ({ tMs, track, dir: 1 as const, cls: 2 })),
      },
    } as unknown as Reading;
    const v = VERIFIERS[verifier]!;
    return {
      kind: "revealed",
      receivedAt,
      envelope: signReading(reading, v.address, v.secret) as StoredReading["envelope"],
    };
  }

  async markets(opts: { feed?: string; status?: Market["status"] } = {}): Promise<Market[]> {
    if (opts.feed !== undefined && opts.feed !== FEED_NAME) return [];
    const now = this.now();
    return this.windows(now - 86_400, now + 900)
      .map((w) => this.marketView(w, now))
      .filter((m): m is Market => m !== null && (opts.status === undefined || m.status === opts.status));
  }

  async market(address: string): Promise<Market> {
    const w = this.windowOfMarket(address);
    const m = w === null ? null : this.marketView(w, this.now());
    if (!m) throw new ApiError(404, `no market ${address}`);
    return m;
  }

  async quote(market: string, direction: SwapDirection, amount: bigint): Promise<Quote> {
    return this.quoteAt(market, direction, amount, this.now());
  }

  /** A quote at chain time `now` (the player's trades are quoted and recorded at one instant, so they fill as quoted). */
  private quoteAt(market: string, direction: SwapDirection, amount: bigint, now: number): Quote {
    const w = this.windowOfMarket(market);
    if (w === null) throw new ApiError(404, `no market ${market}`);
    const st = this.poolAt(w, now);
    try {
      const q = quoteSwap(st.pool, st, BigInt(now), direction, amount);
      const before = q48ToBps(q.priceBefore);
      const after = q48ToBps(q.priceAfter);
      return {
        market,
        direction,
        amountIn: String(amount),
        minOutput: "0",
        output: String(q.output),
        fee: String(q.fee),
        received: String(q.received),
        priceBeforeBps: before,
        priceAfterBps: after,
        priceImpactBps: Math.abs(after - before),
        chainTime: now,
      };
    } catch (e) {
      throw swapRefused(e);
    }
  }

  /** pm-AMM's quote of a cash-out's sale on the market as it stands at chain time `now`, after the exit's pair
   *  redemption (valuation.ts `quoteExitSale`). */
  private exitSale(market: string, exit: Exit, now: number): SwapQuote {
    const w = this.windowOfMarket(market);
    if (w === null) throw new ApiError(404, `no market ${market}`);
    const st = this.poolAt(w, now);
    try {
      return quoteExitSale(st.pool, st, BigInt(now), exit);
    } catch (e) {
      throw swapRefused(e);
    }
  }

  /** The simulated feed has a day of history in every hour: the oracle takes a market on any operating window. */
  async eligibility(feed: string, windowStart: number, threshold: number): Promise<Eligibility> {
    if (feed !== FEED_NAME) throw new ApiError(404, `no feed ${feed}`);
    const eligible = operates(this.schedule, windowStart);
    return {
      feed,
      windowStart,
      threshold: String(threshold),
      eligible,
      refusal: eligible ? null : "windowNotOperating",
      probabilityBps: eligible ? 5000 : null,
      openingPriceBps: 5000,
    };
  }

  async trades(market: string, limit = 20): Promise<TradeView[]> {
    const w = this.windowOfMarket(market);
    if (w === null) throw new ApiError(404, `no market ${market}`);
    return this.replay(w, this.now())
      .fills.map(({ trade, received }, i) => {
        const f = flows(trade.direction, trade.amountIn, received);
        return {
          tx: { signature: sigOf(`trade/${w}/${i}`), slot: trade.t, at: trade.t },
          trader: trade.wallet,
          initials: this.initialsOf(trade.wallet),
          house: false,
          direction: trade.direction,
          collateral: String(f.collateral),
          yes: String(f.yes),
          no: String(f.no),
        };
      })
      .reverse()
      .slice(0, limit);
  }

  async leaderboard(limit = 100): Promise<LeaderboardEntry[]> {
    const players = [...CROWD, ...(this.ledger.ops.length ? [SIM_PLAYER] : [])];
    const rows = players.map((wallet) => {
      const own = wallet === SIM_PLAYER ? this.walletProfit() : null;
      const r = rng(seedOf(`profit/${wallet}`));
      const profit = own ?? BigInt(Math.round((r() * 2 - 0.6) * 400)) * U;
      return { wallet, profit, markets: 3 + Math.floor(r() * 30) };
    });
    rows.sort((a, b) => (b.profit > a.profit ? 1 : b.profit < a.profit ? -1 : 0));
    return rows.slice(0, limit).map((r, i) => ({
      rank: i + 1,
      wallet: r.wallet,
      initials: this.initialsOf(r.wallet),
      profit: String(r.profit),
      realized: String(r.profit),
      unrealized: "0",
      markets: r.markets,
    }));
  }

  /** Claimed initials, checked as the API checks them (signature, characters, denylist, newer than the last). */
  private readonly names = new Map<string, InitialsClaim>();

  async claimInitials(claim: InitialsClaim): Promise<void> {
    if (!initialsValid(claim.initials)) throw new ApiError(400, "initials are three of A-Z and 0-9", "invalidInitials");
    if (initialsDenied(claim.initials)) throw new ApiError(422, "those initials aren't allowed", "deniedInitials");
    if (!initialsSigned(claim)) throw new ApiError(401, "the signature is not the wallet's", "badSignature");
    const held = this.names.get(claim.wallet);
    if (held && claim.at <= held.at) throw new ApiError(409, "a newer claim is already stored", "replayed");
    this.names.set(claim.wallet, claim);
  }

  /** A wallet's initials: claimed here, or the simulated crowd's own (some never claim any). */
  private initialsOf(wallet: string): string | null {
    const claimed = this.names.get(wallet);
    if (claimed) return claimed.initials;
    if (!CROWD.includes(wallet)) return null;
    const r = rng(seedOf(`initials/${wallet}`));
    if (r() < 0.25) return null;
    const letter = () => String.fromCharCode(65 + Math.floor(r() * 26));
    return letter() + letter() + letter();
  }

  private walletProfit(): bigint {
    return this.positions().reduce((a, p) => a + BigInt(p.profit), 0n);
  }

  /** The player's trades and redemptions on each market it traded, before collecting: net flows, and what it bought
   *  and sold of each side (as the API's ledger keeps them: a redemption sells both). */
  private trading(): Map<string, Holding & { bought: { yes: bigint; no: bigint }; sold: { yes: bigint; no: bigint } }> {
    const byMarket = new Map<
      string,
      Holding & { bought: { yes: bigint; no: bigint }; sold: { yes: bigint; no: bigint } }
    >();
    for (const t of this.ledger.ops) {
      const p = byMarket.get(t.market) ?? {
        collateral: 0n,
        yes: 0n,
        no: 0n,
        bought: { yes: 0n, no: 0n },
        sold: { yes: 0n, no: 0n },
      };
      const f = isTrade(t) ? flows(t.direction, t.amountIn, t.received) : redeemed(t.redeemPair);
      p.collateral += f.collateral;
      p.yes += f.yes;
      p.no += f.no;
      if (f.yes > 0n) p.bought.yes += f.yes;
      if (f.no > 0n) p.bought.no += f.no;
      if (f.yes < 0n) p.sold.yes -= f.yes;
      if (f.no < 0n) p.sold.no -= f.no;
      byMarket.set(t.market, p);
    }
    return byMarket;
  }

  /** An unresolved market's holding at `now`, on the simulated pool as it stands then. */
  private openValue(h: Holding, w: number, now: number): bigint {
    const st = this.poolAt(w, now);
    return openProfit(h, st.pool, st, BigInt(now));
  }

  private positions(): Wallet["markets"] {
    const now = this.now();
    return [...this.trading()].map(([market, p]) => {
      const w = this.windowOfMarket(market)!;
      const m = this.marketView(w, now)!;
      const resolved = m.status !== "unresolved";
      const won = m.status === "yes" ? p.yes : m.status === "no" ? p.no : 0n;
      // Collecting pays the winning side one mUSDC a share and burns both sides.
      const collected = this.ledger.collected.has(market);
      return {
        market,
        pmAmmMarket: m.pmAmmMarket,
        collateral: String(p.collateral + (collected ? won : 0n)),
        yes: String(collected ? 0n : p.yes),
        no: String(collected ? 0n : p.no),
        bought: { yes: String(p.bought.yes), no: String(p.bought.no) },
        sold: { yes: String(p.sold.yes), no: String(p.sold.no) },
        lp: null,
        resolved,
        // Valued as the API values it: @parallax/chain's valuation (resolved, or exit-now while trading).
        profit: String(m.status !== "unresolved" ? resolvedProfit(p, m.status) : this.openValue(p, w, now)),
      };
    });
  }

  async wallet(address: string): Promise<Wallet> {
    const mine = address === SIM_PLAYER;
    const markets = mine ? this.positions() : [];
    const profit = markets.reduce((a, m) => a + BigInt(m.profit), 0n);
    return {
      wallet: address,
      initials: this.initialsOf(address),
      house: false,
      profit: String(profit),
      realized: String(profit),
      unrealized: "0",
      markets,
    };
  }

  async stats(): Promise<Stats> {
    const now = this.now();
    const markets = await this.markets();
    // The same span as the markets: rounds exist from a cadence ahead (the keeper opens them early) back a day.
    const windows = this.windows(now - 86_400, now + 900);
    const settled = windows.filter((w) => now >= this.simAt(w).settledAt);
    const failed = settled.filter((w) => this.simAt(w).failure).length;
    const trades = markets.reduce((a, m) => a + m.trades, 0);
    const volume = markets.reduce((a, m) => a + BigInt(m.volume), 0n);
    return {
      computedAt: now,
      markets: {
        opened: markets.length,
        resolvedYes: markets.filter((m) => m.status === "yes").length,
        resolvedNo: markets.filter((m) => m.status === "no").length,
        trades,
        traders: CROWD.length + (this.ledger.ops.length ? 1 : 0),
        volume: String(volume),
      },
      feeds: [
        {
          address: keyOf("feed"),
          name: FEED_NAME,
          rounds: {
            opened: windows.length,
            finalized: settled.length - failed,
            failed,
            failedBy: failed ? { majorityNotOk: failed } : {},
          },
          markets: { opened: markets.length, trades, volume: String(volume) },
        },
      ],
      verifiers: VERIFIERS.map((v, i) => ({
        address: v.address,
        operator: v.operator,
        // The program's statuses are pending, approved and revoked: the simulated verifiers are approved.
        status: "approved",
        stake: "200000000",
        commits: settled.length,
        reveals: settled.length,
        roundsServed: String(settled.length),
        agreements: String(settled.length - failed - (i === 2 ? Math.floor(settled.length / 9) : 0)),
        slashes: "0",
        slashed: "0",
      })),
      programs: {
        readAt: now - 120,
        ok: true,
        error: null,
        programs: OUR_PROGRAMS.map((p) => ({
          name: p.name,
          id: p.id.toBase58(),
          loader: "upgradeable",
          upgradeAuthority: keyOf("upgrade-authority"),
          deploySlot: 530_273_832,
          idl: { status: "matches", metadataAddress: canonicalMetadataAddress(p.id).toBase58(), reason: null },
        })),
      },
    };
  }

  async health(): Promise<Health> {
    const now = this.now();
    return {
      ok: true,
      now,
      reconcile: { at: now - 4, ok: true, error: null },
      history: { at: now - 4, ok: true, error: null },
      programs: { at: now - 120, ok: true, error: null },
      halts: [],
    };
  }

  // -- the player --------------------------------------------------------------------------------------------------------

  /** The simulated player's account: starts unfunded, funds instantly, trades on the simulated pools. */
  account(): PlayerAccount {
    const sim = this;
    const balances: Balances = { usdc: 0n, sol: 0n };
    const sent = (tag: string): Sent => ({ signature: sigOf(`${tag}/${sim.now()}/${sim.ledger.ops.length}`) });
    return {
      kind: "simulated",
      address: SIM_PLAYER,
      balances: async () => ({ ...balances }),
      fund: async () => {
        await delay(900);
        if (balances.usdc < 1_000_000n) balances.usdc += 250n * U;
        if (balances.sol < 5_000_000n) balances.sol += 10_000_000n;
        return { ...balances };
      },
      buy: async (market: Market, side: Side, amount: bigint, minOutput: bigint) => {
        if (amount > balances.usdc) throw new ApiError(400, "not enough mUSDC for that stake");
        const direction = BUY_DIRECTION[side];
        // Quoted and recorded at one instant: the fill is the quote's.
        const t = sim.now();
        const q = sim.quoteAt(market.address, direction, amount, t);
        if (BigInt(q.received) < minOutput)
          throw new ApiError(422, "the price moved past your limit", "slippageExceeded");
        await delay(700);
        sim.ledger.ops.push({
          t,
          direction,
          amountIn: amount,
          wallet: SIM_PLAYER,
          market: market.address,
          received: BigInt(q.received),
          fee: BigInt(q.fee),
        });
        balances.usdc -= amount;
        balances.sol -= 5_000n;
        return sent("buy");
      },
      // As trade.ts's cashOutTransaction does what `plan` says (valuation.ts's rule): the pairs redeemed, the rest sold
      // at what it fills for now (pm-AMM's maths refuses it once trading has closed: marketExpired), or kept.
      cashOut: async (market: Market, plan: ExitPlan, minOutput: bigint) => {
        const h = sim.trading().get(market.address);
        // Never traded: holds none of either side.
        const holds: Held = { yes: h?.yes ?? 0n, no: h?.no ?? 0n };
        if (holds.yes !== plan.yes || holds.no !== plan.no) throw new TicketChanged(holds);
        if (!exits(plan)) throw new ApiError(400, "nothing to cash out");
        // Filled and recorded at one instant: the credit is the fill's.
        const t = sim.now();
        const sale = plan.sold && sim.exitSale(market.address, plan, t);
        if (sale && sale.received < minOutput)
          throw new ApiError(422, "the price moved past your limit", "slippageExceeded");
        await delay(700);
        const own = { t, wallet: SIM_PLAYER, market: market.address };
        if (plan.pairs > 0n) sim.ledger.ops.push({ ...own, redeemPair: plan.pairs });
        if (plan.sold && sale)
          sim.ledger.ops.push({
            ...own,
            direction: plan.sold.direction,
            amountIn: plan.sold.amount,
            received: sale.received,
            fee: sale.fee,
          });
        // What the transaction pays: the plan, its sale filled at what it receives now.
        balances.usdc += (sale ? planExit(plan, { received: sale.received }) : plan).returns;
        balances.sol -= 5_000n;
        return sent("cashOut");
      },
      signMessage: async (message: Uint8Array) => ed25519.sign(message, PLAYER_SECRET),
      // The simulation's wallet view never trails it: its positions are the holding.
      holdings: async (pmAmmMarkets: readonly string[]) => {
        const positions = sim.positions();
        return new Map(
          pmAmmMarkets.map((m) => {
            const p = positions.find((x) => x.pmAmmMarket === m);
            return [m, { yes: BigInt(p?.yes ?? 0), no: BigInt(p?.no ?? 0) }];
          }),
        );
      },
      collect: async (market: Market) => {
        const m = await sim.market(market.address);
        if (m.status === "unresolved") throw new ApiError(400, "this market has not resolved yet");
        if (sim.ledger.collected.has(m.address)) return null;
        // No outcome accounts: never traded, or sold out (the sale closed them).
        const held = sim.trading().get(m.address);
        if (!held || (held.yes === 0n && held.no === 0n)) return null;
        const won = m.status === "yes" ? held.yes : held.no;
        await delay(600);
        sim.ledger.collected.add(m.address);
        balances.usdc += won;
        return sent("collect");
      },
    };
  }
}

/** The simulated player: a real ed25519 key, so its signed initials verify like a real wallet's. */
const PLAYER_SECRET = sha256(ascii("sim/player/you"));
export const SIM_PLAYER = base58.encode(ed25519.getPublicKey(PLAYER_SECRET));
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
