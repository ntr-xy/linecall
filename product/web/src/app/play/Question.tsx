// The question on stage, in full: which minute, which line, and what the hour usually does.
import { usualCount } from "@/lib/game/history";
import { clock } from "@/lib/game/time";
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
        {view.nextWindow !== null
          ? `The cab opens ${clock(view.nextWindow, cab.timeZone)} ${cab.zoneLabel}`
          : "Cab closed"}
      </h1>
    );
  const line = stageLine(play);
  const start = f.row.round.windowStart;
  const usual = usualCount(play.feed, start);
  const market = f.mode === "bet" ? f.row.market : f.mode === "journey" ? f.market : null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-1.5">
      <div className="min-w-0 basis-full sm:basis-auto sm:flex-1 lg:basis-0">
        <h1 className="font-display text-[clamp(1.5rem,2.1vw,1.9rem)] font-black uppercase leading-none">
          {line === null
            ? "No line yet: watch this minute"
            : f.mode === "call" || f.mode === "called"
              ? `Free call: more than ${line} cars?`
              : `More than ${line} cars across the line?`}
        </h1>
        <p className="mt-1 text-[13px] font-bold">
          {clock(start, cab.timeZone, true)}–{clock(start + windowSecs, cab.timeZone, true)} {cab.zoneLabel}
          {usual !== null ? ` · usual for this hour: ${usual}` : " · no count yet for this hour"}
          {market && ` · ${market.trades} plays`}
        </p>
      </div>
      <StageLamps play={play} />
    </div>
  );
}
