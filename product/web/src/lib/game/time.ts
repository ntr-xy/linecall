// Clock and time formatting. All protocol times are unix seconds (UTC); the feed's own city time is shown beside them.

export const nowSecs = (): number => Math.floor(Date.now() / 1000);

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(timeZone: string, seconds: boolean): Intl.DateTimeFormat {
  const key = `${timeZone}|${seconds}`;
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      ...(seconds && { second: "2-digit" }),
      hourCycle: "h23",
    });
    fmtCache.set(key, f);
  }
  return f;
}

/** "05:10" or "05:10:00" in the given IANA zone. */
export const clock = (unix: number, timeZone: string, seconds = false): string =>
  fmt(timeZone, seconds).format(new Date(unix * 1000));

/** A countdown: "4:12", "1:04:12"; never negative. */
export function countdown(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = (s % 60).toString().padStart(2, "0");
  return h > 0 ? `${h}:${m.toString().padStart(2, "0")}:${r}` : `${m}:${r}`;
}

/** A countdown as it is spoken: "4 minutes 12 seconds", "1 hour 4 minutes"; never negative. */
export function spokenCountdown(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const unit = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  if (h > 0) return [unit(h, "hour"), m > 0 && unit(m, "minute")].filter(Boolean).join(" ");
  if (m > 0) return [unit(m, "minute"), r > 0 && unit(r, "second")].filter(Boolean).join(" ");
  return unit(r, "second");
}

/** "12s", "3m", "2h" ago. */
export function ago(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
