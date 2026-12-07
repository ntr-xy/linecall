// What a cabinet (one feed's play screen) shows at a moment: the round to trade, the round in focus on the screen,
// and the round board. Pure: derived from the feed, its rounds and markets, and the clock.
import type { Feed, Market, RoundSummary } from "../api/types";
import { inHours, nextOperating } from "./schedule";
import { marketOn, stageOf, type Stage } from "./stage";

export type BoardRow = { round: RoundSummary; market: Market | undefined; stage: Stage };

export type CabView = {
  /** The earliest upcoming window whose market takes trades. */
  trade: (BoardRow & { stage: Extract<Stage, { kind: "trading" }>; market: Market }) | null;
  /** The window that started most recently: the minute playing, or the one awaiting its result. */
  focus: BoardRow | null;
  /** Every known round, newest first. */
  board: BoardRow[];
  /** The next operating window that has not started; null when the feed has no operating hours. */
  nextWindow: number | null;
  open: boolean;
};

export function cabView(i: {
  feed: Feed;
  rounds: readonly RoundSummary[];
  markets: readonly Market[];
  windowSecs: number;
  now: number;
}): CabView {
  const board = [...i.rounds]
    .sort((a, b) => b.windowStart - a.windowStart)
    .map((round) => {
      const market = marketOn(i.markets, i.feed.address, round.windowStart);
      return {
        round,
        market,
        stage: stageOf({ round, market, windowSecs: i.windowSecs, quorum: i.feed.quorum, now: i.now }),
      };
    });
  const trading = board.filter(
    (r): r is NonNullable<CabView["trade"]> => r.stage.kind === "trading" && r.market !== undefined,
  );
  return {
    trade: trading.at(-1) ?? null,
    focus: board.find((r) => r.round.windowStart <= i.now) ?? null,
    board,
    nextWindow: nextOperating(i.feed, i.now + 1),
    open: inHours(i.feed, i.now),
  };
}
