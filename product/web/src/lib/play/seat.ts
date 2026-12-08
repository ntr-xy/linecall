// The player's seat at the cabinet: the wallet the app plays with, published by whatever provides it (the Privy world
// once its player has signed in and has a wallet, the simulation at once), or the way to sign in. The cabinet never waits for it: boards, the live picture and
// the round render from the data source; only what needs the wallet (its balance, tickets, START) waits for a ready
// seat. Publishing into a store, rather than wrapping the app, keeps the app's tree the same shape while the wallet
// arrives, so nothing remounts when it does.
import { useSyncExternalStore } from "react";
import type { PlayerAccount } from "./account";
import type { Identity } from "./identity";

export type Seat =
  | { kind: "starting" }
  | { kind: "failed"; error: Error }
  /** Watching without a wallet: `signIn` opens the sign-in that gives one (and its play money). */
  | { kind: "signedOut"; signIn(): void }
  | { kind: "ready"; account: PlayerAccount; identity: Identity };

const listeners = new Set<() => void>();
let current: Seat = { kind: "starting" };

export function takeSeat(seat: Seat): void {
  current = seat;
  for (const l of listeners) l();
}

export const useSeat = (): Seat =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => current,
  );
