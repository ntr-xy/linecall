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

export function isReadingStatus(name: unknown): name is ReadingStatus {
  return typeof name === "string" && Object.hasOwn(READING_STATUS, name);
}

/** The u8 code of a status name. Throws on anything that is not exactly a known name. */
export function statusCode(name: string): number {
  if (!isReadingStatus(name)) throw new Error(`unknown reading status ${JSON.stringify(name)}`);
  return READING_STATUS[name];
}

/**
 * Statuses computed from the window's own footage, the only ones a verifier commits (re-runnable by anyone over the
 * committed evidence). Failures of fetching (feed_down, missing_segments) are published as signed observations but
 * never committed: the oracle refuses to reveal them. Mirror of ReadingStatus::is_footage_derived.
 */
export const FOOTAGE_STATUSES = ["ok", "view_mismatch"] as const satisfies readonly ReadingStatus[];
export const isFootageDerived = (s: ReadingStatus): boolean => (FOOTAGE_STATUSES as readonly string[]).includes(s);

export function statusFromCode(code: number): ReadingStatus {
  const found = READING_STATUSES.find((s) => READING_STATUS[s] === code);
  if (found === undefined) throw new Error(`unknown reading status code ${code}`);
  return found;
}
