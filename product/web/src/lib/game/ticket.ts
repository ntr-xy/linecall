// A held position, as the player's ticket: which side it is on, how many shares it holds, and where it stands. The one
// place that reads a position's balances; every screen asks it rather than comparing YES and NO shares itself.
//
// The side cannot always be read from the shares: collecting burns both sides (pm-AMM's claim_winnings), and cashing out
// exits both (pairs redeemed, the rest sold back), so such a ticket holds none. What the wallet bought of each side (served with the position) says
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

/**
 * `side`: the side the ticket is on (the one it holds the most of), null once it is on none (cashed out); `shares` it
 * holds of it, and `other` of the other side (a ticket that bought both: those pay if `side` loses). One ticket per
 * market, however many sides it bought.
 */
export type Ticket = { side: Side | null; shares: bigint; other: bigint; state: TicketState };

/** What a wallet holds of a market's two sides (base units). */
export type Held = { yes: bigint; no: bigint };

/** The side a position bought (the most of): still known once it holds nothing. */
const played = (p: Position): Side => (BigInt(p.bought.yes) >= BigInt(p.bought.no) ? "yes" : "no");

export function ticketOf(p: Position, m: Market): Ticket {
  const yes = BigInt(p.yes);
  const no = BigInt(p.no);
  const heldSide: Side | null = yes === 0n && no === 0n ? null : yes >= no ? "yes" : "no";
  const shares = heldSide === "yes" ? yes : heldSide === "no" ? no : 0n;
  const other = heldSide === "yes" ? no : heldSide === "no" ? yes : 0n;
  if (m.status === "unresolved")
    return {
      side: heldSide,
      shares,
      other,
      state: heldSide === null ? { kind: "cashedOut", played: played(p) } : { kind: "waiting" },
    };
  const [winning, losing] = m.status === "yes" ? [yes, no] : [no, yes];
  if (winning > 0n) return { side: m.status, shares: winning, other: losing, state: { kind: "won", pays: winning } };
  if (heldSide !== null) return { side: heldSide, shares, other, state: { kind: "lost" } };
  // Nothing left on either side of a paid market. Sold back before the payout (every token it played went out in a
  // sale): cashed out. Otherwise collected, whether it won (paid out) or lost (cleared for its accounts' rent); the side
  // it bought says which.
  const side = played(p);
  if (BigInt(p.sold[side]) >= BigInt(p.bought[side]))
    return { side: null, shares: 0n, other: 0n, state: { kind: "cashedOut", played: side } };
  return { side, shares: 0n, other: 0n, state: side === m.status ? { kind: "collected" } : { kind: "lost" } };
}

/**
 * What cashing the ticket out exits: everything it holds of both sides (as the API last indexed them), which the
 * transaction redeems as pairs, selling the rest or keeping it (`exitOf` and `planExit`, @parallax/chain/directions);
 * null when it is not waiting on its market. Whether the market still takes trades is the stage's to say: pm-AMM refuses a
 * sale from the window's start.
 */
export function cashOutOf(t: Ticket): Held | null {
  if (t.state.kind !== "waiting" || t.side === null) return null;
  return t.side === "yes" ? { yes: t.shares, no: t.other } : { yes: t.other, no: t.shares };
}

/** "OVER 44" / "44 OR LESS": a side of a market, as the cabinet prints it. */
export const sideLine = (side: Side, threshold: string | number): string =>
  side === "yes" ? `OVER ${threshold}` : `${threshold} OR LESS`;
