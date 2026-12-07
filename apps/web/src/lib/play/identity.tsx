// Who the player is, beyond their wallet: a guest (no login yet), a saved player (logged in, with a name), or the
// simulation's player. "Save progress" upgrades a guest by logging in; the wallet and its tickets stay the same.
import { createContext, useContext, type ReactNode } from "react";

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

/** What the cabinet calls the player: a saved player's name, else the arcade's "P1". */
export function usePlayerName(): string {
  const identity = useIdentity();
  return identity.kind === "saved" && identity.name ? identity.name : "P1";
}
