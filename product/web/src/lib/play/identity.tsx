// Who the player is, beyond their wallet: a signed-in player (their email login, and the name it gives), or the
// simulation's player. A visitor who has not signed in has no identity: the seat is `signedOut` (seat.ts).
import { useQuery } from "@tanstack/react-query";
import { q } from "../data/queries";
import { useDataSource } from "../data/source";
import { useSeat } from "./seat";
import { usePlayer } from "./session";

export type Identity =
  | { kind: "simulated" }
  | { kind: "player"; name: string | null; avatar: string | null; email: string | null; signOut(): void };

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

/** What the cabinet calls the player: their initials (what the boards show), their sign-in name, or "P1". */
export function usePlayerName(): string {
  const identity = useIdentity();
  const initials = useMyInitials();
  return initials ?? (identity?.kind === "player" && identity.name ? identity.name : "P1");
}
