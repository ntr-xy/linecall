// Collateral is mock USDC with 6 decimals; outcome tokens use the same base unit (one share pays one mUSDC).
export const DECIMALS = 6;
const UNIT = 10n ** BigInt(DECIMALS);

/** Base units (decimal string or bigint) to a fixed 2-decimal string, rounded toward zero. Signed values keep "-". */
export function fmtUsdc(base: string | bigint, opts: { sign?: boolean } = {}): string {
  const v = typeof base === "bigint" ? base : BigInt(base);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const cents = abs / (UNIT / 100n);
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, "0");
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : opts.sign && v > 0n ? "+" : ""}${grouped}.${frac}`;
}

/** A whole-mUSDC (or decimal) amount typed by a player to base units; null when it is not a valid amount. */
export function parseUsdc(text: string): bigint | null {
  const m = /^\s*(\d{1,12})(?:\.(\d{0,6}))?\s*$/.exec(text);
  if (!m) return null;
  return BigInt(m[1]!) * UNIT + BigInt((m[2] ?? "").padEnd(DECIMALS, "0"));
}

export const usdc = (whole: number): bigint => BigInt(Math.round(whole * 100)) * (UNIT / 100n);

/** A price in basis points as cents, the way a share is priced: 5800 → "58". */
export const cents = (bps: number): string => Math.round(bps / 100).toString();
