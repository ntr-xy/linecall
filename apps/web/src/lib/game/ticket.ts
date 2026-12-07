// A held position, as the player's ticket: which side it is on, how many shares it holds, and where it stands. The one
// place that reads a position's balances; every screen asks it rather than comparing YES and NO shares itself.
//
// The side cannot always be read from the shares: collecting burns both sides (pm-AMM's claim_winnings), and cashing out
// sells them back, so such a ticket holds none. What the wallet bought of each side (served with the position) says
// which side it played; its profit (also served) says what the sale or the payout made.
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
  /** Sold back before the market paid out (cashed out): no shares left, so on no side; `played` is the one it bought. */
  | { kind: "cashedOut"; played: Side };

/** `side`: the side the ticket is on, null once it is on none (cashed out). */
export type Ticket = { side: Side | null; shares: bigint; state: TicketState };

/** The side a position bought (the most of): still known once it holds nothing. */
const played = (p: Position): Side => (BigInt(p.bought.yes) >= BigInt(p.bought.no) ? "yes" : "no");

export function ticketOf(p: Position, m: Market): Ticket {
  const yes = BigInt(p.yes);
  const no = BigInt(p.no);
  const heldSide: Side | null = yes === 0n && no === 0n ? null : yes >= no ? "yes" : "no";
  const shares = heldSide === "yes" ? yes : heldSide === "no" ? no : 0n;
  if (m.status === "unresolved")
    return {
      side: heldSide,
      shares,
      state: heldSide === null ? { kind: "cashedOut", played: played(p) } : { kind: "waiting" },
    };
  const winning = m.status === "yes" ? yes : no;
  if (winning > 0n) return { side: m.status, shares: winning, state: { kind: "won", pays: winning } };
  if (heldSide !== null) return { side: heldSide, shares, state: { kind: "lost" } };
  // Nothing left on either side of a paid market. Sold back before the payout (every token it played went out in a
  // sale): cashed out. Otherwise collected, whether it won (paid out) or lost (cleared for its accounts' rent); the side
  // it bought says which.
  const side = played(p);
  if (BigInt(p.sold[side]) >= BigInt(p.bought[side]))
    return { side: null, shares: 0n, state: { kind: "cashedOut", played: side } };
  return { side, shares: 0n, state: side === m.status ? { kind: "collected" } : { kind: "lost" } };
}

/**
 * What cashing the ticket out sells: every share of the side it is on (`ticket.shares`, as the API last indexed them);
 * null when it is not waiting on its market. Whether the market still takes trades is the stage's to say: pm-AMM
 * refuses a sale from the window's start. Quote it with `SELL_DIRECTION[side]` (@parallax/chain/directions).
 */
export function cashOutOf(t: Ticket): { side: Side; amount: bigint } | null {
  return t.state.kind === "waiting" && t.side !== null ? { side: t.side, amount: t.shares } : null;
}

/** "OVER 44" / "44 OR LESS": a side of a market, as the cabinet prints it. */
export const sideLine = (side: Side, threshold: string | number): string =>
  side === "yes" ? `OVER ${threshold}` : `${threshold} OR LESS`;
