// The question on stage, in full: which minute, which line, and what the hour usually does.
import { usualCount } from "@/lib/game/history";
import { clock, firstRound } from "@/lib/game/time";
import { askHowTo, useHowToShown } from "./HowTo";
import { StageLamps } from "./StageRail";
import type { Play } from "./usePlay";

/** The line a call on the stage's round is measured against: its market's, or the hour's usual count. */
export function stageLine(play: Play): number | null {
  const f = play.stage.featured;
  if (f.mode === "bet") return Number(f.row.market.threshold);
  if (f.mode === "journey") return Number(f.market.threshold);
  if (f.mode === "call") return usualCount(play.feed, f.row.round.windowStart);
  if (f.mode === "called") return f.call.line;
  return null;
}

export function Question({ play }: { play: Play }) {
  const { cab, view, windowSecs } = play;
  const f = play.stage.featured;
  if (f.mode === "closed")
    return (
      <h1 className="px-1.5 font-display text-[clamp(1.5rem,2.1vw,1.9rem)] font-black uppercase leading-none">
        {view.nextWindow !== null ? firstRound(view.nextWindow, cab) : "Camera closed"}
      </h1>
    );
  const line = stageLine(play);
  const start = f.row.round.windowStart;
  const usual = usualCount(play.feed, start);
  const market = f.mode === "bet" ? f.row.market : f.mode === "journey" ? f.market : null;
  const tourShown = useHowToShown(start - play.now);
  return (
    // Three rows, each one line at any CRT width (34rem up): the question, the minute's facts, the step lamps. Its
    // height never changes with the CRT's width, so it never feeds back into the stage reserve that sizes the CRT.
    <div className="grid gap-1.5 px-1.5">
      <h1 className="font-display text-[clamp(1.5rem,2.1vw,1.9rem)] font-black uppercase leading-none">
        {line === null
          ? "No line yet: watch this minute"
          : f.mode === "call" || f.mode === "called"
            ? `Free call: more than ${line} vehicles?`
            : `More than ${line} vehicles across the line?`}
      </h1>
      <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-[13px] font-bold">
        <span>
          {clock(start, cab.timeZone)}–{clock(start + windowSecs, cab.timeZone)} {cab.zoneLabel}
          {usual !== null ? ` · usually ${usual} this hour` : " · no count yet this hour"}
          {market && ` · ${market.trades} trades`}
        </span>
        {/* The tour plays on the display before a round you can still trade or call, and only when it isn't already. */}
        {(f.mode === "bet" || f.mode === "call") && !tourShown && (
          <>
            <span aria-hidden>·</span>
            <button
              type="button"
              onClick={askHowTo}
              className="rounded underline decoration-2 underline-offset-4 hover:decoration-shell-lo"
            >
              How it works
            </button>
          </>
        )}
      </p>
      <StageLamps play={play} />
    </div>
  );
}
