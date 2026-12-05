// Operating hours as an operator writes them. A feed's hours are a 24-bit mask of UTC hours on chain (bit h set when
// windows starting in hour h operate; @parallax/chain's `isOperating` reads it); here they are written either as that
// mask in hex (`0xc00003`) or as UTC hours and ranges of them: `all`, `12`, `9-17`, `22-1` (wrapping past midnight),
// `0-5,18-23`. A decimal number is always an hour, never a mask. Whether the hours suit the feed's cadence is the
// oracle's to decide (an hourly-or-faster cadence for anything but `all`).

import { ALL_HOURS } from "@parallax/chain";

const HOUR = /^(\d|1\d|2[0-3])$/;

/** The mask `text` describes. Throws on anything else, or on no hour at all. */
export function parseHours(text: string): number {
  const t = text.trim();
  let mask: number;
  if (t === "all") mask = ALL_HOURS;
  else if (/^0x[0-9a-f]+$/i.test(t)) mask = checkedMask(Number(t));
  else {
    mask = 0;
    for (const part of t.split(",")) {
      const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
      if (!m || !HOUR.test(m[1]!) || (m[2] !== undefined && !HOUR.test(m[2]))) {
        throw new Error(`hours: "${part.trim()}" is not a UTC hour (0-23) or a range of them (22-1)`);
      }
      const from = Number(m[1]);
      const to = m[2] === undefined ? from : Number(m[2]);
      for (let h = from; ; h = (h + 1) % 24) {
        mask |= 1 << h;
        if (h === to) break;
      }
    }
  }
  if (mask === 0) throw new Error("hours: no hour operates");
  return mask >>> 0;
}

/** `mask` if it is one: an integer with no bit above hour 23 (zero is refused by parseHours and the oracle). */
export function checkedMask(mask: number): number {
  if (!Number.isSafeInteger(mask) || mask < 0 || mask > ALL_HOURS)
    throw new Error(`hours mask ${mask} is not a 24-bit mask of UTC hours`);
  return mask;
}

/** `mask` as UTC hour ranges (`all`, `9-17`, `22-1`), for plans and logs. */
export function formatHours(mask: number): string {
  if (mask === ALL_HOURS) return "all";
  const on = (h: number) => ((mask >>> (h % 24)) & 1) === 1;
  // Start at an hour that does not operate, so a range wrapping past midnight is printed as one.
  const start = Array.from({ length: 24 }, (_, h) => h).find((h) => !on(h))!;
  const ranges: string[] = [];
  for (let i = 1; i <= 24; i++) {
    const h = (start + i) % 24;
    if (!on(h) || on(h - 1 + 24)) continue;
    let end = h;
    while (on(end + 1)) end = (end + 1) % 24;
    ranges.push(end === h ? `${h}` : `${h}-${end}`);
  }
  return ranges.join(",");
}
