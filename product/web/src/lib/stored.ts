// A value kept in this browser (localStorage, as JSON) that components read and re-render on: the player's off-chain
// play, the mute switch, what they have already been shown. One implementation of load, save and subscribe for all.
import { useSyncExternalStore } from "react";

export type Stored<T> = {
  get(): T;
  set(next: T): void;
  update(patch: (current: T) => T): void;
  /** The value, or the part `select` picks (it must return the same reference while that part is unchanged). */
  use<S = T>(select?: (value: T) => S): S;
};

/**
 * `read` turns what was stored (parsed JSON) into a value, throwing on anything it doesn't recognise; an entry it
 * refuses, or one that isn't JSON (an old format, a manual edit), is dropped and `fallback` used, rather than crash
 * the game.
 */
export function stored<T>(key: string, fallback: T, read: (raw: unknown) => T): Stored<T> {
  const listeners = new Set<() => void>();
  const storage = typeof localStorage === "undefined" ? null : localStorage;
  let value = load();

  function load(): T {
    const raw = storage?.getItem(key) ?? null;
    if (raw === null) return fallback;
    try {
      return read(JSON.parse(raw));
    } catch {
      storage?.removeItem(key);
      return fallback;
    }
  }

  const set = (next: T) => {
    value = next;
    storage?.setItem(key, JSON.stringify(next));
    for (const l of listeners) l();
  };
  const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
  return {
    get: () => value,
    set,
    update: (patch) => set(patch(value)),
    use: <S = T>(select?: (v: T) => S): S =>
      useSyncExternalStore(subscribe, () => (select ? select(value) : (value as unknown as S))),
  };
}
