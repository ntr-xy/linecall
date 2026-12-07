// The round's four steps as lamps beside the question, for the round that matters now: the minute in progress or
// awaiting its result, else the one taking trades. Compact, because the CRT's rail already says the detail.
import type { Stage } from "@/lib/game/stage";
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

export function StageLamps({ play }: { play: Play }) {
  const { view, focusStage } = play;
  const inProgress = focusStage && ["live", "reading", "committing", "revealing", "settling"].includes(focusStage.kind);
  const stage = inProgress ? focusStage : view.trade?.stage;
  if (!stage) return null;
  const at = stepOf(stage);
  return (
    <ol className="flex overflow-hidden rounded-[10px] border-[3px] border-ink bg-deck" aria-label="Round steps">
      {STEPS.map((s, i) => (
        <li
          key={s}
          aria-current={i === at ? "step" : undefined}
          className={cx(
            "whitespace-nowrap border-l-[3px] border-ink px-2 py-1 font-display text-sm font-black tracking-[0.06em] first:border-l-0",
            i === at ? "bg-led-green text-ink" : i < at ? "text-lit" : "text-dim",
          )}
        >
          {i + 1} {s}
        </li>
      ))}
    </ol>
  );
}
