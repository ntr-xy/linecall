// A held position, as the player's ticket: which side it is on, how many shares it holds, and where it stands. The one
// place that reads a position's balances; every screen asks it rather than comparing YES and NO shares itself.
//
// The side cannot always be read from the shares: collecting burns both sides (pm-AMM's claim_winnings), so a collected
// ticket holds none. What the wallet bought of each side (served with the position) says which side it played.
import type { Market } from "../api/types";
import type { Position } from "./feature";

export type Side = "yes" | "no";

export type TicketState =
  /** The market has not paid out. */
  | { kind: "waiting" }
  /** Paid out, with winning shares still to collect. */
  | { kind: "won"; pays: bigint }
  /** Paid out and collected. */
  | { kind: "collected" }
  /** Paid out on the other side. */
  | { kind: "lost" }
  /** No shares left before the market paid out (sold outside this app). */
  | { kind: "closed" };

export type Ticket = { side: Side | null; shares: bigint; state: TicketState };

export function ticketOf(p: Position, m: Market): Ticket {
  const yes = BigInt(p.yes);
  const no = BigInt(p.no);
  const heldSide: Side | null = yes === 0n && no === 0n ? null : yes >= no ? "yes" : "no";
  const shares = heldSide === "yes" ? yes : heldSide === "no" ? no : 0n;
  if (m.status === "unresolved")
    return { side: heldSide, shares, state: heldSide === null ? { kind: "closed" } : { kind: "waiting" } };
  const winning = m.status === "yes" ? yes : no;
  if (winning > 0n) return { side: m.status, shares: winning, state: { kind: "won", pays: winning } };
  if (heldSide !== null) return { side: heldSide, shares, state: { kind: "lost" } };
  // Nothing left on either side of a paid market: collected, whether it won (paid out) or lost (cleared for its
  // accounts' rent). The side it bought says which.
  const played: Side = BigInt(p.bought.yes) >= BigInt(p.bought.no) ? "yes" : "no";
  return { side: played, shares: 0n, state: played === m.status ? { kind: "collected" } : { kind: "lost" } };
}

/** "OVER 44" / "44 OR LESS": a side of a market, as the cabinet prints it. */
export const sideLine = (side: Side, threshold: string | number): string =>
  side === "yes" ? `OVER ${threshold}` : `${threshold} OR LESS`;
