// RFC 3339 timestamps to epoch milliseconds, in integer arithmetic.
//
// Segment times are evidence (they are bound into the evidence root), so every engine must turn the same
// #EXT-X-PROGRAM-DATE-TIME text into the same integer. Date.parse accepts many formats and reads an offset-less time
// in the local zone, so it is not used: the offset is required, and a fraction finer than 1 ms must be zeros.

export class TimeError extends Error {
  override name = "TimeError";
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

export function parseRfc3339Ms(s: string): number {
  const m = s.match(RFC3339);
  if (!m) throw new TimeError(`not an RFC 3339 date-time with an offset: ${s}`);
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const frac = m[7] ?? "";
  if (/[1-9]/.test(frac.slice(3))) throw new TimeError(`${s} is finer than 1 ms`);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) throw new TimeError(`${s}: no such date`);
  if (hour > 23 || minute > 59 || second > 59) throw new TimeError(`${s}: no such time`);
  let offsetMin = 0;
  if (!m[8]) {
    const [oh, om] = [Number(m[10]), Number(m[11])];
    if (oh > 23 || om > 59) throw new TimeError(`${s}: no such offset`);
    offsetMin = (m[9] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  const ms =
    ((daysFromCivil(year, month, day) * 24 + hour) * 60 + minute - offsetMin) * 60_000 +
    second * 1000 +
    Number(frac.slice(0, 3).padEnd(3, "0"));
  if (!Number.isSafeInteger(ms)) throw new TimeError(`${s} is out of range`);
  return ms;
}

const leap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysInMonth = (y: number, m: number) => [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;

/** Days since 1970-01-01 of a proleptic Gregorian date (H. Hinnant's days_from_civil). */
function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}
