// Reading status: JSON names and the u8 codes carried by commitments and the oracle's Commit account.
// Mirror of crates/parallax-core/src/status.rs; table locked by vectors/status.json.

export const READING_STATUS = {
  ok: 0,
  view_mismatch: 1,
  missing_segments: 2,
  feed_down: 3,
} as const;

export type ReadingStatus = keyof typeof READING_STATUS;
export const READING_STATUSES = Object.keys(READING_STATUS) as [ReadingStatus, ...ReadingStatus[]];
export const FAILED_STATUSES = READING_STATUSES.filter((s) => s !== "ok") as Exclude<ReadingStatus, "ok">[];

export function statusFromCode(code: number): ReadingStatus {
  const found = READING_STATUSES.find((s) => READING_STATUS[s] === code);
  if (found === undefined) throw new Error(`unknown reading status code ${code}`);
  return found;
}
