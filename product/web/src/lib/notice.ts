// Notices for the marquee's LED ticker: what just happened (a buy landed, a collect, a refusal). The latest stays lit
// for a few seconds; screen readers hear each one (the ticker is a polite live region).
import { useSyncExternalStore } from "react";

export type Notice = { id: number; tone: "ok" | "error" | "info"; title: string; detail?: string };

const SHOW_MS = 6_000;
const listeners = new Set<() => void>();
let current: Notice | null = null;
let seq = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

export function notify(tone: Notice["tone"], title: string, detail?: string): void {
  current = { id: ++seq, tone, title, ...(detail !== undefined && { detail }) };
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    current = null;
    for (const l of listeners) l();
  }, SHOW_MS);
  for (const l of listeners) l();
}

export const useNotice = (): Notice | null =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => current,
  );
