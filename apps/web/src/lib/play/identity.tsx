// Who the player is, beyond their wallet: a guest (no login yet), a saved player (logged in, with a name), or the
// simulation's player. "Save progress" upgrades a guest by logging in; the wallet and its tickets stay the same.
import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, type ReactNode } from "react";
import { q } from "../data/queries";
import { useDataSource } from "../data/source";
import { usePlayer } from "./session";

export type Identity =
  | { kind: "simulated" }
  | { kind: "guest"; save(): void }
  | { kind: "saved"; name: string | null; avatar: string | null };

const Ctx = createContext<Identity | null>(null);

export function IdentityProvider({ identity, children }: { identity: Identity; children: ReactNode }) {
  return <Ctx.Provider value={identity}>{children}</Ctx.Provider>;
}

export function useIdentity(): Identity {
  const i = useContext(Ctx);
  if (!i) throw new Error("useIdentity outside IdentityProvider");
  return i;
}

/** The initials the player's wallet signed (null until they enter some), as the API serves them. */
export function useMyInitials(): string | null {
  const source = useDataSource();
  const player = usePlayer();
  return useQuery(q.wallet(source, player.account.address)).data?.initials ?? null;
}

/** What the cabinet calls the player: their initials (what the boards show), a saved player's name, or "P1". */
export function usePlayerName(): string {
  const identity = useIdentity();
  const initials = useMyInitials();
  return initials ?? (identity.kind === "saved" && identity.name ? identity.name : "P1");
}
