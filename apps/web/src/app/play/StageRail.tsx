// The round's four stages as a lit rail, for the round that matters now: the minute in progress or awaiting its
// result, else the one taking trades.
import type { Stage } from "@/lib/game/stage";
import { clock } from "@/lib/game/time";
import { cx } from "@/ui/cx";
import type { Play } from "./usePlay";

const STEPS = ["OPEN", "LOCK", "COUNT", "SETTLE"] as const;

function stepOf(s: Stage): number {
  switch (s.kind) {
    case "trading":
    case "upcoming":
      return 0;
    case "live":
      return 1;
    case "reading":
    case "committing":
    case "revealing":
      return 2;
    case "settling":
    case "final":
    case "void":
      return 3;
  }
}

export function StageRail({ play }: { play: Play }) {
  const { view, focusStage, cab } = play;
  const inProgress = focusStage && ["live", "reading", "committing", "revealing", "settling"].includes(focusStage.kind);
  const row = inProgress ? view.focus : view.trade;
  const stage = inProgress ? focusStage : view.trade?.stage;
  if (!row || !stage) return null;
  const at = stepOf(stage);
  const notes = [
    `trade until ${clock(row.round.windowStart, cab.timeZone, true)}`,
    "the minute plays",
    "verifiers seal, then reveal",
    "median pays, collect",
  ];
  return (
    <ol
      className="grid grid-cols-4 overflow-hidden rounded-[14px] border-[3px] border-ink bg-deck"
      aria-label="Round stages"
    >
      {STEPS.map((s, i) => (
        <li
          key={s}
          aria-current={i === at ? "step" : undefined}
          className={cx(
            "border-l-[3px] border-ink px-3 py-2.5 first:border-l-0",
            i === at ? "bg-led-green text-ink" : i < at ? "text-lit" : "text-dim",
          )}
        >
          <b className="block font-display text-sm font-black tracking-[0.06em] sm:text-xl sm:tracking-[0.08em]">
            {i + 1} · {s}
          </b>
          <span className="hidden text-xs font-semibold sm:block">{notes[i]}</span>
        </li>
      ))}
    </ol>
  );
}
