// Who the player is, beyond their wallet: a signed-in player (their email login), or the simulation's player. A
// visitor who has not signed in has no identity: the seat is `signedOut` (seat.ts).
import { useQuery } from "@tanstack/react-query";
import { q } from "../data/queries";
import { useDataSource } from "../data/source";
import { shortKey } from "../format";
import { useSeat } from "./seat";
import { usePlayer } from "./session";

/**
 * The sign-in carries no display name on purpose: a player is shown by the initials their wallet signed, else by their
 * wallet, never by their email or a name taken from it. The email is kept only for the player's own account panel.
 */
export type Identity = { kind: "simulated" } | { kind: "player"; email: string | null; signOut(): void };

/** Who the player is, or null while the seat is starting. */
export function useIdentity(): Identity | null {
  const seat = useSeat();
  return seat.kind === "ready" ? seat.identity : null;
}

/** The initials the player's wallet signed (null until they enter some), as the API serves them. */
export function useMyInitials(): string | null {
  const source = useDataSource();
  const player = usePlayer();
  const address = player?.account.address ?? "";
  return useQuery({ ...q.wallet(source, address), enabled: player !== null }).data?.initials ?? null;
}

/**
 * What the app calls the player: their initials (what the boards show), else their wallet's short address. `initials`
 * says which, since an address keeps its letters' case and is set in mono, never in the marquee lettering.
 */
export function usePlayerName(): { text: string; initials: boolean } {
  const player = usePlayer();
  const initials = useMyInitials();
  if (initials !== null) return { text: initials, initials: true };
  return { text: player ? shortKey(player.account.address, 4) : "P1", initials: false };
}
