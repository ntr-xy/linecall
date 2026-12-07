// Which round the play screen puts on stage for this player: one round at a time, so the question, the CRT's
// display and the steps always describe the same round.
//
// - journey: a round the player holds a ticket on that has started, or that paid out moments ago: their bet's path
//   from the minute, through the verifiers, to the payout (or the miss).
// - called: a round without a market the player made a free call on, once it has started, until moments after it
//   settles: the same path from the minute through the verifiers, ending in the call's result.
// - bet: the next round whose market takes trades.
// - call: no market takes trades; the next counted round, for a free over/under call.
// - closed: nothing scheduled (off hours, the cab asleep).
//
// The player can always step from a journey or a called round to the next bet (`preferBet`), and back.
import type { Market, Wallet } from "../api/types";
import type { BoardRow, CabView } from "./cab";
import type { Call } from "./calls";

export type Position = Wallet["markets"][number];

/** A resolved journey stays on stage this long after its market pays out (a called round after its reveals), so the
 *  win or the miss is seen. */
export const LINGER_SECS = 180;

export type Featured =
  | { mode: "journey"; row: BoardRow; market: Market; position: Position }
  | { mode: "called"; row: BoardRow; call: Call }
  | { mode: "bet"; row: NonNullable<CabView["trade"]>; position: Position | null }
  | { mode: "call"; row: BoardRow }
  | { mode: "closed" };

export function featured(i: {
  view: CabView;
  positions: readonly Position[];
  /** The player's free calls, by round address. */
  calls: Readonly<Record<string, { call?: Call }>>;
  now: number;
  /** The player asked to see the next bet while a journey is running. */
  preferBet: boolean;
}): Featured {
  const held = (m: Market | undefined) => (m ? i.positions.find((p) => p.market === m.address) : undefined);
  const bet = (): Featured | null => {
    const t = i.view.trade;
    return t ? { mode: "bet", row: t, position: held(t.market) ?? null } : null;
  };

  const journey = i.view.board
    .filter((r) => r.round.windowStart <= i.now && r.market !== undefined)
    // A rolled market is followed on the window it follows now, not the ones it rolled past.
    .filter((r) => r.market!.windowStart === r.round.windowStart)
    .map((r) => ({ row: r, market: r.market!, position: held(r.market) }))
    .find((j) => j.position !== undefined && onStage(j.market, j.position, i.now));

  const stepAside = i.preferBet && i.view.trade !== null;
  if (journey && !stepAside) {
    return { mode: "journey", row: journey.row, market: journey.market, position: journey.position! };
  }
  const called = i.view.board
    .filter((r) => r.round.windowStart <= i.now && i.calls[r.round.address]?.call !== undefined)
    .find((r) => r.round.outcome.kind === "pending" || i.now - r.round.revealEnd < LINGER_SECS);
  if (called && !stepAside) return { mode: "called", row: called, call: i.calls[called.round.address]!.call! };
  const b = bet();
  if (b) return b;
  const next = i.view.board.filter((r) => r.round.windowStart > i.now).at(-1);
  return next ? { mode: "call", row: next } : { mode: "closed" };
}

/** Whether a held position still belongs on stage: unpaid, unclaimed winnings, or paid out moments ago. */
function onStage(m: Market, p: Position, now: number): boolean {
  const shares = BigInt(p.yes) + BigInt(p.no);
  if (m.status === "unresolved") return shares > 0n;
  const winning = m.status === "yes" ? BigInt(p.yes) : BigInt(p.no);
  if (winning > 0n) return true; // winnings to collect
  const paidAt = m.resolved?.tx.at ?? null;
  return paidAt !== null && now - paidAt < LINGER_SECS;
}
