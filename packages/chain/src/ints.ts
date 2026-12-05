// The Rust integer types at the client's edge: the one check that a value fits the type the programs take it as, and
// Rust's `rem_euclid`. Every reader (schedule.ts, accounts.ts, pda.ts) and every builder (instructions.ts, pm-amm.ts,
// through the IDL's argument types) goes through here, so a value that does not fit is refused, never wrapped,
// truncated or rounded on its way to or from the chain.

/** The integer types of the programs' IDLs, with their ranges. */
const RANGES = {
  u8: [0n, 0xffn],
  u16: [0n, 0xffffn],
  u32: [0n, 0xffff_ffffn],
  u64: [0n, (1n << 64n) - 1n],
  u128: [0n, (1n << 128n) - 1n],
  i8: [-(1n << 7n), (1n << 7n) - 1n],
  i16: [-(1n << 15n), (1n << 15n) - 1n],
  i32: [-(1n << 31n), (1n << 31n) - 1n],
  i64: [-(1n << 63n), (1n << 63n) - 1n],
  i128: [-(1n << 127n), (1n << 127n) - 1n],
} as const;

export type IntType = keyof typeof RANGES;

/** The types Anchor encodes from a JS number (the rest from a BN). */
const NUMBER_TYPES: ReadonlySet<IntType> = new Set(["u8", "u16", "u32", "i8", "i16", "i32"]);

export const isIntType = (t: unknown): t is IntType => typeof t === "string" && t in RANGES;

/** Whether Anchor takes `type` as a JS number (a BN otherwise). */
export const takesNumber = (type: IntType): boolean => NUMBER_TYPES.has(type);

/** Whether `n` is in `type`'s range. */
export function fits(type: IntType, n: bigint): boolean {
  const [min, max] = RANGES[type];
  return n >= min && n <= max;
}

/**
 * `v` as a bigint if it is an integer of `type`'s range; a RangeError (naming `what`) otherwise: a non-integer
 * number, NaN, an infinity, or a value out of range.
 */
export function int(type: IntType, v: bigint | number, what: string): bigint {
  if (typeof v === "number" && !Number.isSafeInteger(v)) throw new RangeError(`${what} is not a ${type}: ${v}`);
  if (typeof v !== "number" && typeof v !== "bigint") throw new RangeError(`${what} is not a ${type}: ${String(v)}`);
  const n = BigInt(v);
  if (!fits(type, n)) throw new RangeError(`${what} is not a ${type}: ${n}`);
  return n;
}

/** `v` if it is a u32 (a RangeError otherwise). */
export const u32 = (v: number, what: string): number => Number(int("u32", v, what));

/** `v` as a bigint if it is an i64 (a RangeError otherwise). */
export const i64 = (v: bigint | number, what: string): bigint => int("i64", v, what);

/** Rust's `rem_euclid`: the remainder of `a / m` in `0..m` (m > 0). */
export const remEuclid = (a: bigint, m: bigint): bigint => ((a % m) + m) % m;
