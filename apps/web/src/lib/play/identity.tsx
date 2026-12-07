// Who the player is, beyond their wallet: a guest (no login yet), a saved player (logged in, with a name), or the
// simulation's player. "Save progress" upgrades a guest by logging in; the wallet and its tickets stay the same.
import { useQuery } from "@tanstack/react-query";
import { q } from "../data/queries";
import { useDataSource } from "../data/source";
import { useSeat } from "./seat";
import { usePlayer } from "./session";

export type Identity =
  | { kind: "simulated" }
  | { kind: "guest"; save(): void }
  | { kind: "saved"; name: string | null; avatar: string | null };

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

/** What the cabinet calls the player: their initials (what the boards show), a saved player's name, or "P1". */
export function usePlayerName(): string {
  const identity = useIdentity();
  const initials = useMyInitials();
  return initials ?? (identity?.kind === "saved" && identity.name ? identity.name : "P1");
}
