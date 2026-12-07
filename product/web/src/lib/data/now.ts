// One shared clock for the whole app: a single interval drives every countdown, so they tick together.
import { useSyncExternalStore } from "react";
import { nowSecs } from "../game/time";

const listeners = new Set<() => void>();
let current = nowSecs();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === null)
    timer = setInterval(() => {
      const t = nowSecs();
      if (t === current) return;
      current = t;
      for (const l of listeners) l();
    }, 250);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** Unix seconds, re-rendering once a second. */
export const useNow = (): number => useSyncExternalStore(subscribe, () => current);
