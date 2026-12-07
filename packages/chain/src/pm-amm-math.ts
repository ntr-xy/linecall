// pm-AMM's maths, mirrored operation for operation from the program we run against (sparkfun-labs/pm-amm @ d5b407b:
// anchor/programs/pm_amm/src/{pm_math.rs, lut.rs, accrual.rs}, instructions/{swap.rs, withdraw_liquidity.rs,
// claim_lp_residuals.rs}), so a quote is what the program would do, to the base unit. test/pm-amm-vectors.json, written
// by executing the pinned pm_amm binary in LiteSVM (test/pm-amm-vectors.ts), pins every result here.
//
// Numbers are pm-AMM's I80F48 (the `fixed` crate) as their raw i128 bits (`value = bits / 2^48`), with the crate's
// semantics: a product is the full product shifted right (rounded toward -inf), a quotient is truncated toward zero
// (both wrap like the release build, whose debug_asserts are off), sums and differences are checked (the program builds
// with overflow-checks), `from_num(f64)` and `to_num::<f64>()` round to nearest (ties to even), `to_num::<u64>()`
// rounds toward -inf. The lookup tables are f64, interpolated in f64 exactly as Rust evaluates it.

import type { LpPosition, PmAmmMarket, SwapDirection } from "./pm-amm";
import lut from "./pm-amm-lut.json";

/** A pm-AMM error (its IDL name, camelCase), or `panic` where the program would abort (overflow, division by 0). */
export class PmAmmMathError extends Error {
  override name = "PmAmmMathError";
  constructor(readonly error: string) {
    super(`pm-AMM: ${error}`);
  }
}

const fail = (error: string): never => {
  throw new PmAmmMathError(error);
};

// ---------------------------------------------------------------------------------------------------------------------
// I80F48

const FRAC = 48n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;
const U64_MAX = (1n << 64n) - 1n;

/** Wraps to i128, as the release build's fixed-point mul/div do. */
const wrap = (v: bigint) => BigInt.asIntN(128, v);
const checked = (v: bigint) => (v < I128_MIN || v > I128_MAX ? fail("panic") : v);

const add = (a: bigint, b: bigint) => checked(a + b);
const sub = (a: bigint, b: bigint) => checked(a - b);
const mul = (a: bigint, b: bigint) => wrap((a * b) >> FRAC);
const div = (a: bigint, b: bigint) => (b === 0n ? fail("panic") : wrap((a << FRAC) / b));
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const fromInt = (n: bigint | number) => BigInt(n) << FRAC;

/** `to_num::<u64>()`: rounded toward -inf; the program aborts if it does not fit. */
const toU64 = (a: bigint) => {
  const v = a >> FRAC;
  return v < 0n || v > U64_MAX ? fail("panic") : v;
};

/** Round-half-even of the rational `num / den` (den > 0). */
function roundHalfEven(num: bigint, den: bigint): bigint {
  const q = num >= 0n ? num / den : -((-num + den - 1n) / den); // floor
  const r2 = 2n * (num - q * den);
  if (r2 > den || (r2 === den && (q & 1n) === 1n)) return q + 1n;
  return q;
}

/** `I80F48::lit(text)`: a decimal literal, rounded to nearest (ties to even). */
export function lit(text: string): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new Error(`not a decimal literal: ${text}`);
  const digits = m[3] ?? "";
  const num = BigInt(m[2]! + digits) * (m[1] === "-" ? -1n : 1n);
  return roundHalfEven(num << FRAC, 10n ** BigInt(digits.length));
}

const TWO_POW_48 = 2 ** 48;

/** `to_num::<f64>()`. */
const toF64 = (a: bigint) => Number(a) / TWO_POW_48;

/** `I80F48::from_num(f64)`: rounded to nearest (ties to even). */
function fromF64(d: number): bigint {
  const x = d * TWO_POW_48; // exact: a power-of-two scaling
  if (Number.isInteger(x)) return BigInt(x);
  const f = Math.floor(x);
  const r = x - f; // exact: |x| < 2^53 when it has a fraction
  if (r > 0.5 || (r === 0.5 && f % 2 !== 0)) return BigInt(f) + 1n;
  return BigInt(f);
}

// ---------------------------------------------------------------------------------------------------------------------
// pm_math.rs constants

const ZERO = 0n;
const ONE = fromInt(1);
const TWO = lit("2");
const HALF = lit("0.5");
const INV_SQRT_2PI = lit("0.398942280401432677");
const SQRT_2 = lit("1.414213562373095048");
const EXP_LOWER_BOUND = lit("-20");
const EXP_UPPER_BOUND = lit("20");
const MAX_RANGE_REDUCTIONS = 30;
const NEWTON_EPSILON = lit("0.0000000000001");
const TAIL_CUTOFF = lit("8");
const Z_SEARCH_MIN = lit("-6");
const Z_SEARCH_MAX = lit("6");
const Z_CLAMP_LO = lit("-5.9");
const Z_CLAMP_HI = lit("5.9");
const PRICE_LOWER_BOUND = lit("0.0001");
const PRICE_UPPER_BOUND = lit("0.9999");
const NEWTON_SAFE_BOUND = lit("3.0");
const LN2 = lit("0.693147180559945309");

// ---------------------------------------------------------------------------------------------------------------------
// Primitives

function expFixed(x: bigint): bigint {
  if (x < EXP_LOWER_BOUND) return ZERO;
  if (x > EXP_UPPER_BOUND) fail("mathOverflow");
  let k = 0;
  let r = x;
  while (r > ONE || r < sub(ZERO, ONE)) {
    r = div(r, TWO);
    k += 1;
    if (k > MAX_RANGE_REDUCTIONS) fail("mathOverflow");
  }
  let term = ONE;
  let sum = ONE;
  for (let n = 1; n <= 12; n++) {
    term = div(mul(term, r), fromInt(n));
    sum = add(sum, term);
    if (term > sub(ZERO, NEWTON_EPSILON) && term < NEWTON_EPSILON) break;
  }
  for (let i = 0; i < k; i++) sum = mul(sum, sum);
  return sum;
}

function sqrtFixed(x: bigint): bigint {
  if (x < ZERO) fail("mathOverflow");
  if (x === ZERO) return ZERO;
  let guess = (x >> 1n) + (1n << 47n);
  if (guess <= ZERO) guess = ONE;
  for (let i = 0; i < 20; i++) {
    const next = div(add(guess, div(x, guess)), TWO);
    const diff = next > guess ? sub(next, guess) : sub(guess, next);
    if (diff < NEWTON_EPSILON) return next;
    guess = next;
  }
  return guess;
}

function lnFixed(x: bigint): bigint {
  if (x <= ZERO) fail("mathOverflow");
  let val = x;
  let k = 0;
  for (let i = 0; i < 50; i++) {
    if (val <= TWO) break;
    val = div(val, TWO);
    k += 1;
  }
  for (let i = 0; i < 50; i++) {
    if (val >= HALF) break;
    val = mul(val, TWO);
    k -= 1;
  }
  const t = div(sub(val, ONE), add(val, ONE));
  const t2 = mul(t, t);
  let sum = t;
  let power = t;
  for (let n = 3; n <= 21; n += 2) {
    power = mul(power, t2);
    sum = add(sum, div(power, fromInt(n)));
  }
  sum = mul(sum, TWO);
  return add(sum, mul(LN2, fromInt(k)));
}

const ERF = ["0.3275911", "0.254829592", "-0.284496736", "1.421413741", "-1.453152027", "1.061405429"].map(lit) as [
  bigint,
  bigint,
  bigint,
  bigint,
  bigint,
  bigint,
];

function erfFixed(x: bigint): bigint {
  const neg = x < ZERO;
  const ax = neg ? sub(ZERO, x) : x;
  const [p, a1, a2, a3, a4, a5] = ERF;
  const t = div(ONE, add(ONE, mul(p, ax)));
  const t2 = mul(t, t);
  const t3 = mul(t2, t);
  const t4 = mul(t3, t);
  const t5 = mul(t4, t);
  const poly = add(add(add(add(mul(a1, t), mul(a2, t2)), mul(a3, t3)), mul(a4, t4)), mul(a5, t5));
  const expNeg = expFixed(sub(ZERO, mul(ax, ax)));
  const result = sub(ONE, mul(poly, expNeg));
  return neg ? sub(ZERO, result) : result;
}

function phiFixed(z: bigint): bigint {
  if (z > TAIL_CUTOFF || z < sub(ZERO, TAIL_CUTOFF)) return ZERO;
  const negHalfZ2 = sub(ZERO, div(mul(z, z), TWO));
  return mul(INV_SQRT_2PI, expFixed(negHalfZ2));
}

function capitalPhiFixed(z: bigint): bigint {
  if (z < sub(ZERO, TAIL_CUTOFF)) return ZERO;
  if (z > TAIL_CUTOFF) return ONE;
  return mul(HALF, add(ONE, erfFixed(div(z, SQRT_2))));
}

const ACKLAM_A = ["-39.69683028665376", "220.9460984245205", "-275.9285104469687", "138.357751867269"]
  .concat(["-30.66479806614716", "2.506628277459239"])
  .map(lit);
const ACKLAM_B = ["-54.47609879822406", "161.5858368580409", "-155.6989798598866", "66.80131188771972"]
  .concat(["-13.28068155288572"])
  .map(lit);
const ACKLAM_C = ["-0.007784894002430293", "-0.3223964580411365", "-2.400758277161838", "-2.549732539343734"]
  .concat(["4.374664141464968", "2.938163982698783"])
  .map(lit);
const ACKLAM_D = ["0.007784695709041462", "0.3224671290700398", "2.445134137142996", "3.754408661907416"].map(lit);

function acklamCentral(q: bigint, r: bigint): bigint {
  const [a1, a2, a3, a4, a5, a6] = ACKLAM_A as [bigint, bigint, bigint, bigint, bigint, bigint];
  const [b1, b2, b3, b4, b5] = ACKLAM_B as [bigint, bigint, bigint, bigint, bigint];
  const num = mul(add(mul(add(mul(add(mul(add(mul(add(mul(a1, r), a2), r), a3), r), a4), r), a5), r), a6), q);
  const den = add(mul(add(mul(add(mul(add(mul(add(mul(b1, r), b2), r), b3), r), b4), r), b5), r), ONE);
  return div(num, den);
}

function acklamTail(q: bigint): bigint {
  const [c1, c2, c3, c4, c5, c6] = ACKLAM_C as [bigint, bigint, bigint, bigint, bigint, bigint];
  const [d1, d2, d3, d4] = ACKLAM_D as [bigint, bigint, bigint, bigint];
  const num = add(mul(add(mul(add(mul(add(mul(add(mul(c1, q), c2), q), c3), q), c4), q), c5), q), c6);
  const den = add(mul(add(mul(add(mul(add(mul(d1, q), d2), q), d3), q), d4), q), ONE);
  return div(num, den);
}

const P_LOW = lit("0.02425");
const NEWTON_PHI_FLOOR = lit("0.000001");

function capitalPhiInvFixed(p: bigint): bigint {
  if (p < PRICE_LOWER_BOUND || p > PRICE_UPPER_BOUND) fail("invalidPrice");
  const pHigh = sub(ONE, P_LOW);
  let result: bigint;
  if (p < P_LOW) result = acklamTail(sqrtFixed(sub(ZERO, mul(TWO, lnFixed(p)))));
  else if (p > pHigh) result = sub(ZERO, acklamTail(sqrtFixed(sub(ZERO, mul(TWO, lnFixed(sub(ONE, p)))))));
  else {
    const q = sub(p, HALF);
    result = acklamCentral(q, mul(q, q));
  }
  for (let i = 0; i < 2; i++) {
    const phiR = phiFixed(result);
    if (phiR < NEWTON_PHI_FLOOR) break;
    result = sub(result, div(sub(capitalPhiFixed(result), p), phiR));
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// lut.rs: cubic Hermite interpolation in f64

const LUT_N = lut.n;
const LUT_Z_MIN = lut.zMin;
const LUT_STEP = lut.step;
const LUT_INV_STEP = lut.invStep;
const PHI_LUT: readonly number[] = lut.phi;
const CDF_LUT: readonly number[] = lut.cdf;

function hermite(f0: number, f1: number, d0: number, d1: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (2.0 * t3 - 3.0 * t2 + 1.0) * f0 + (t3 - 2.0 * t2 + t) * d0 + (-2.0 * t3 + 3.0 * t2) * f1 + (t3 - t2) * d1;
}

/** `idx as usize` (saturating truncation), then `.min(LUT_N - 1)`. */
const lutIndex = (idx: number) => Math.min(Math.max(Math.trunc(idx), 0), LUT_N - 1);

function phiLut(z: bigint): bigint {
  const zf = toF64(z);
  const zc = Math.min(Math.max(zf, LUT_Z_MIN), -LUT_Z_MIN);
  const idxF = (zc - LUT_Z_MIN) * LUT_INV_STEP;
  const i = lutIndex(idxF);
  const t = idxF - i;
  const z0 = LUT_Z_MIN + i * LUT_STEP;
  const z1 = z0 + LUT_STEP;
  const f0 = PHI_LUT[i]!;
  const f1 = PHI_LUT[i + 1]!;
  const d0 = -z0 * f0 * LUT_STEP;
  const d1 = -z1 * f1 * LUT_STEP;
  return fromF64(Math.max(hermite(f0, f1, d0, d1, t), 0.0));
}

function cdfLut(z: bigint): bigint {
  const zf = toF64(z);
  if (zf <= LUT_Z_MIN) return ZERO;
  if (zf >= -LUT_Z_MIN) return ONE;
  const idxF = (zf - LUT_Z_MIN) * LUT_INV_STEP;
  const i = lutIndex(idxF);
  const t = idxF - i;
  const f0 = CDF_LUT[i]!;
  const f1 = CDF_LUT[i + 1]!;
  const d0 = PHI_LUT[i]! * LUT_STEP;
  const d1 = PHI_LUT[i + 1]! * LUT_STEP;
  return fromF64(hermite(f0, f1, d0, d1, t));
}

// ---------------------------------------------------------------------------------------------------------------------
// Pool functions

function lEffective(lZero: bigint, timeRemainingSecs: bigint): bigint {
  if (timeRemainingSecs <= 0n) fail("invalidDuration");
  return mul(lZero, sqrtFixed(fromInt(timeRemainingSecs)));
}

function reservesFromPrice(price: bigint, lEff: bigint): [bigint, bigint] {
  const u = capitalPhiInvFixed(price);
  const phiU = phiFixed(u);
  const base = add(mul(u, price), phiU);
  return [mul(lEff, sub(base, u)), mul(lEff, base)];
}

const priceFromReserves = (x: bigint, y: bigint, lEff: bigint) => capitalPhiFixed(div(sub(y, x), lEff));

/** x and y at u (the program's `mul_q48` is the same floor product as `mul`). */
function xyFromU(u: bigint, lEff: bigint): [bigint, bigint] {
  const base = add(mul(u, cdfLut(u)), phiLut(u));
  return [mul(lEff, sub(base, u)), mul(lEff, base)];
}

function findU(target: bigint, lEff: bigint, side: "x" | "y"): bigint {
  // Binary search on y increasing in u (find x from y) or x decreasing in u (find y from x).
  const below = (u: bigint) => {
    const [x, y] = xyFromU(u, lEff);
    return side === "y" ? y < target : x > target;
  };
  let lo = Z_SEARCH_MIN;
  let hi = Z_SEARCH_MAX;
  for (let i = 0; i < 6; i++) {
    const mid = div(add(lo, hi), TWO);
    if (below(mid)) lo = mid;
    else hi = mid;
  }
  let u = div(add(lo, hi), TWO);
  if (u > sub(ZERO, NEWTON_SAFE_BOUND) && u < NEWTON_SAFE_BOUND) {
    for (let i = 0; i < 3; i++) {
      const [x, y] = xyFromU(u, lEff);
      const fPrime = side === "y" ? mul(lEff, cdfLut(u)) : mul(lEff, sub(cdfLut(u), ONE));
      u = sub(u, div(sub(side === "y" ? y : x, target), fPrime));
      u = min(max(u, Z_SEARCH_MIN), Z_SEARCH_MAX);
    }
  } else {
    for (let i = 0; i < 14; i++) {
      const mid = div(add(lo, hi), TWO);
      if (below(mid)) lo = mid;
      else hi = mid;
    }
    u = div(add(lo, hi), TWO);
  }
  return u;
}

const findXFromY = (yTarget: bigint, lEff: bigint) => xyFromU(findU(yTarget, lEff, "y"), lEff)[0];
const findYFromX = (xTarget: bigint, lEff: bigint) => xyFromU(findU(xTarget, lEff, "x"), lEff)[1];

type Side = "usdc" | "yes" | "no";
const SIDES: Record<SwapDirection, [Side, Side]> = {
  usdcToYes: ["usdc", "yes"],
  usdcToNo: ["usdc", "no"],
  yesToUsdc: ["yes", "usdc"],
  noToUsdc: ["no", "usdc"],
  yesToNo: ["yes", "no"],
  noToYes: ["no", "yes"],
};

/** `compute_swap_output`: (output, x', y'), in Q80.48 bits. */
function computeSwapOutput(
  x: bigint,
  y: bigint,
  lEff: bigint,
  deltaIn: bigint,
  dir: SwapDirection,
): [bigint, bigint, bigint] {
  switch (dir) {
    case "usdcToYes": {
      const yn = add(y, deltaIn);
      const xn = findXFromY(yn, lEff);
      return [add(deltaIn, sub(x, xn)), xn, yn];
    }
    case "usdcToNo": {
      const xn = add(x, deltaIn);
      const yn = findYFromX(xn, lEff);
      return [add(deltaIn, sub(y, yn)), xn, yn];
    }
    case "yesToUsdc": {
      const z = min(max(div(sub(sub(y, x), deltaIn), lEff), Z_CLAMP_LO), Z_CLAMP_HI);
      const [xn, yn] = xyFromU(z, lEff);
      return [sub(y, yn), xn, yn];
    }
    case "noToUsdc": {
      const z = min(max(div(add(sub(y, x), deltaIn), lEff), Z_CLAMP_LO), Z_CLAMP_HI);
      const [xn, yn] = xyFromU(z, lEff);
      return [sub(x, xn), xn, yn];
    }
    case "yesToNo": {
      const xn = add(x, deltaIn);
      const yn = findYFromX(xn, lEff);
      return [sub(y, yn), xn, yn];
    }
    case "noToYes": {
      const yn = add(y, deltaIn);
      const xn = findXFromY(yn, lEff);
      return [sub(x, xn), xn, yn];
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// accrual.rs

/** The market's pool after `accrue_first` at `now` (unix seconds): LP residuals released as L_eff decays. */
export function accrue(market: PmAmmMarket, now: bigint): PmAmmMarket {
  const bits = (u: bigint) => BigInt.asIntN(128, u); // `I80F48::from_bits(stored as i128)`
  const shares = bits(market.totalLpShares);
  const lZero = bits(market.lZero);
  if (market.resolved || shares === 0n || lZero === 0n) return market;
  const clamped = now < market.endTs ? now : market.endTs;
  if (clamped - market.lastAccrualTs <= 0n) return market;
  const x = bits(market.reserveYes);
  const y = bits(market.reserveNo);
  const tRemNew = market.endTs - clamped;
  let xNew: bigint;
  let yNew: bigint;
  let yesReleased: bigint;
  let noReleased: bigint;
  if (tRemNew <= 0n) {
    [xNew, yNew, yesReleased, noReleased] = [ZERO, ZERO, x, y];
  } else {
    const lOld = lEffective(lZero, market.endTs - market.lastAccrualTs);
    const lNew = lEffective(lZero, tRemNew);
    const price = min(max(priceFromReserves(x, y, lOld), PRICE_LOWER_BOUND), PRICE_UPPER_BOUND);
    [xNew, yNew] = reservesFromPrice(price, lNew);
    yesReleased = max(sub(x, xNew), ZERO);
    noReleased = max(sub(y, yNew), ZERO);
  }
  const sat = (a: bigint, b: bigint) => (a + b > U64_MAX ? U64_MAX : a + b);
  return {
    ...market,
    reserveYes: BigInt.asUintN(128, xNew),
    reserveNo: BigInt.asUintN(128, yNew),
    cumYesPerShare: BigInt.asUintN(128, add(bits(market.cumYesPerShare), div(yesReleased, shares))),
    cumNoPerShare: BigInt.asUintN(128, add(bits(market.cumNoPerShare), div(noReleased, shares))),
    lastAccrualTs: clamped,
    totalYesDistributed: sat(market.totalYesDistributed, toU64(max(yesReleased, ZERO))),
    totalNoDistributed: sat(market.totalNoDistributed, toU64(max(noReleased, ZERO))),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// swap.rs

/** `swap::SWAP_FEE_BPS`. */
export const SWAP_FEE_BPS = 200n;
const feeOf = (amount: bigint) => (amount * SWAP_FEE_BPS) / 10_000n;

/** What the market's mints and vault hold, which the swap's solvency guard reads. */
export type PmAmmSupplies = { yesSupply: bigint; noSupply: bigint; vault: bigint };

export type SwapQuote = {
  /** What the curve pays out (base units of the output side), before the fee on a collateral output. */
  output: bigint;
  /** The fee (collateral base units): on the input when paying with collateral, on the output when selling for it. */
  fee: bigint;
  /** What the trader pays (amountIn) and receives (output less an output fee). */
  amountIn: bigint;
  received: bigint;
  /** The YES price (Q80.48 bits, the program's LUT CDF at the pool's z) before (after accrual) and after. */
  priceBefore: bigint;
  priceAfter: bigint;
  /** The market as the swap leaves it (accrued, then the new reserves). */
  market: PmAmmMarket;
  /** The mints' supplies and the vault as the swap leaves them (what its solvency guard checked). */
  supplies: PmAmmSupplies;
};

/**
 * The swap's result at chain time `now`, exactly as pm-AMM's `swap` computes it, its checks in its order (throws
 * PmAmmMathError with the program's error). The trader is not the market's authority (true of our markets, whose
 * authority is the adapter PDA). Token balances are not checked (the trader's own).
 */
export function quoteSwap(
  market: PmAmmMarket,
  supplies: PmAmmSupplies,
  now: bigint,
  direction: SwapDirection,
  amountIn: bigint,
  minOutput = 0n,
): SwapQuote {
  if (amountIn <= 0n) fail("invalidBudget");
  const usdcIn = direction === "usdcToYes" || direction === "usdcToNo";
  const usdcOut = direction === "yesToUsdc" || direction === "noToUsdc";
  const feeIn = usdcIn ? feeOf(amountIn) : 0n;
  const swapIn = amountIn > feeIn ? amountIn - feeIn : 0n;
  if (swapIn <= 0n) fail("invalidBudget");
  if (market.resolved) fail("marketAlreadyResolved");
  if (market.lZero <= 0n) fail("insufficientLiquidity");
  const accrued = accrue(market, now);
  if (accrued.endTs - now <= 0n) fail("marketExpired");
  const lEff = lEffective(BigInt.asIntN(128, accrued.lZero), accrued.endTs - now);
  const x = BigInt.asIntN(128, accrued.reserveYes);
  const y = BigInt.asIntN(128, accrued.reserveNo);
  const priceBefore = cdfLut(div(sub(y, x), lEff));
  const [out, xn, yn] = computeSwapOutput(x, y, lEff, fromInt(swapIn), direction);
  const output = toU64(max(out, ZERO));
  if (output <= 0n) fail("insufficientOutput");
  const feeOut = usdcOut ? feeOf(output) : 0n;
  const received = output - feeOut;
  if (received < minOutput) fail("slippageExceeded");
  if (usdcOut && supplies.vault < output) fail("insufficientVault");
  const satAdd = (a: bigint, b: bigint) => (a + b > U64_MAX ? U64_MAX : a + b);
  const satSub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  const { yesSupply: ys, noSupply: ns, vault: v } = supplies;
  const rx = toU64(max(xn, ZERO));
  const ry = toU64(max(yn, ZERO));
  const post: Record<SwapDirection, [bigint, bigint, bigint]> = {
    usdcToYes: [satAdd(ys, output), ns, satAdd(v, swapIn)],
    usdcToNo: [ys, satAdd(ns, output), satAdd(v, swapIn)],
    yesToUsdc: [satSub(ys, amountIn), ns, satSub(v, output)],
    noToUsdc: [ys, satSub(ns, amountIn), satSub(v, output)],
    yesToNo: [satSub(ys, amountIn), satAdd(ns, output), v],
    noToYes: [satAdd(ys, output), satSub(ns, amountIn), v],
  };
  const [postYs, postNs, postVault] = post[direction];
  const owedY = satAdd(satAdd(postYs, rx), accrued.unclaimedExcessYes);
  const owedN = satAdd(satAdd(postNs, ry), accrued.unclaimedExcessNo);
  if (postVault < (owedY > owedN ? owedY : owedN)) fail("insufficientVault");
  return {
    output,
    fee: feeIn + feeOut,
    amountIn,
    received,
    priceBefore,
    priceAfter: cdfLut(div(sub(yn, xn), lEff)),
    market: { ...accrued, reserveYes: BigInt.asUintN(128, xn), reserveNo: BigInt.asUintN(128, yn) },
    supplies: { yesSupply: postYs, noSupply: postNs, vault: postVault },
  };
}

/** The YES price (Q80.48 bits) at `now`, as a swap would see it before trading: accrued, then the LUT CDF at z. */
export function marketPrice(market: PmAmmMarket, now: bigint): bigint {
  const accrued = accrue(market, now);
  const lEff = lEffective(BigInt.asIntN(128, accrued.lZero), accrued.endTs - now);
  return cdfLut(div(sub(BigInt.asIntN(128, accrued.reserveNo), BigInt.asIntN(128, accrued.reserveYes)), lEff));
}

// ---------------------------------------------------------------------------------------------------------------------
// withdraw_liquidity.rs, claim_lp_residuals.rs

/** `compute_lp_pending`: residuals released to the position since its checkpoints. */
function lpPending(position: LpPosition, market: PmAmmMarket): [bigint, bigint] {
  const shares = BigInt.asIntN(128, position.shares);
  if (shares === 0n) return [ZERO, ZERO];
  const dYes = sub(BigInt.asIntN(128, market.cumYesPerShare), BigInt.asIntN(128, position.yesPerShareCheckpoint));
  const dNo = sub(BigInt.asIntN(128, market.cumNoPerShare), BigInt.asIntN(128, position.noPerShareCheckpoint));
  return [max(mul(dYes, shares), ZERO), max(mul(dNo, shares), ZERO)];
}

const satAddU64 = (a: bigint, b: bigint) => (a + b > U64_MAX ? U64_MAX : a + b);

/** What a liquidity instruction mints to the position's owner, and the market and position it leaves. */
export type LpRelease = { yes: bigint; no: bigint; market: PmAmmMarket; position: LpPosition };

/** `LpPosition::take_excess`: the position's surplus, released from the market's unclaimed counters. */
function takeExcess(market: PmAmmMarket, position: LpPosition) {
  const satSub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  return {
    market: {
      ...market,
      unclaimedExcessYes: satSub(market.unclaimedExcessYes, position.excessYes),
      unclaimedExcessNo: satSub(market.unclaimedExcessNo, position.excessNo),
    },
    position: { ...position, excessYes: 0n, excessNo: 0n },
  };
}

/**
 * `withdraw_liquidity(shares)` at `now`: the YES and NO tokens it mints (the shares' slice of the pool, the position's
 * pending residuals and its surplus) and the market and position it leaves. The program refuses it once the market is
 * resolved.
 */
export function lpWithdrawal(market: PmAmmMarket, position: LpPosition, shares: bigint, now: bigint): LpRelease {
  if (market.resolved) fail("marketAlreadyResolved");
  const accrued = accrue(market, now);
  const own = BigInt.asIntN(128, position.shares);
  const burn = BigInt.asIntN(128, shares);
  if (burn <= ZERO) fail("invalidBudget");
  if (burn > own) fail("insufficientLiquidity");
  const total = BigInt.asIntN(128, accrued.totalLpShares);
  if (total <= ZERO) fail("insufficientLiquidity");
  const [pendingYes, pendingNo] = lpPending(position, accrued);
  const fraction = div(burn, total);
  const x = BigInt.asIntN(128, accrued.reserveYes);
  const y = BigInt.asIntN(128, accrued.reserveNo);
  const fromPoolYes = mul(x, fraction);
  const fromPoolNo = mul(y, fraction);
  const taken = takeExcess(accrued, position);
  const yes = satAddU64(toU64(max(add(pendingYes, fromPoolYes), ZERO)), position.excessYes);
  const no = satAddU64(toU64(max(add(pendingNo, fromPoolNo), ZERO)), position.excessNo);
  const remaining = sub(total, burn);
  const u128 = (v: bigint) => BigInt.asUintN(128, v);
  return {
    yes,
    no,
    market: {
      ...taken.market,
      reserveYes: u128(sub(x, fromPoolYes)),
      reserveNo: u128(sub(y, fromPoolNo)),
      totalLpShares: u128(remaining),
      lZero: u128(mul(BigInt.asIntN(128, accrued.lZero), div(remaining, total))),
    },
    position: {
      ...taken.position,
      shares: u128(sub(own, burn)),
      yesPerShareCheckpoint: accrued.cumYesPerShare,
      noPerShareCheckpoint: accrued.cumNoPerShare,
    },
  };
}

/**
 * `claim_lp_residuals` at `now`: the YES and NO tokens it mints (pending residuals and surplus) and the market and
 * position it leaves. The program refuses a claim of nothing (`noResidualsToClaim`).
 */
export function lpResiduals(market: PmAmmMarket, position: LpPosition, now: bigint): LpRelease {
  const accrued = accrue(market, now);
  const [pendingYes, pendingNo] = lpPending(position, accrued);
  const taken = takeExcess(accrued, position);
  const yes = satAddU64(toU64(max(pendingYes, ZERO)), position.excessYes);
  const no = satAddU64(toU64(max(pendingNo, ZERO)), position.excessNo);
  if (yes === 0n && no === 0n) fail("noResidualsToClaim");
  return {
    yes,
    no,
    market: taken.market,
    position: {
      ...taken.position,
      yesPerShareCheckpoint: accrued.cumYesPerShare,
      noPerShareCheckpoint: accrued.cumNoPerShare,
    },
  };
}

/** A Q80.48 value in basis points, rounded down (prices for display). */
export const q48ToBps = (bits: bigint): number => Number((bits * 10_000n) >> FRAC);
