// The first-run tour: how a round works, told once per browser on the CRT's segment display (never on the picture),
// in the stage lamps' own four words so the lamps read afterwards. It steps on by itself, can be stepped or closed,
// and keeps the round's countdown in view; it yields to the countdown when the minute is close.
import { useEffect, useRef, useState } from "react";
import { countdown } from "@/lib/game/time";
import { stored } from "@/lib/stored";
import { Segment } from "@/ui/Segment";

const seen = stored<boolean>("parallax.howto.seen", false, (raw) => raw === true);
export const useHowToSeen = (): boolean => seen.use();

/** The tour runs only while the minute is further off than this, so it never hides a closing countdown. */
export const HOWTO_ROOM_SECS = 45;
const STEP_SECS = 6;

const stepsFor = (line: number | null) => [
  {
    lamp: "1 OPEN",
    title: "PICK A SIDE",
    body:
      line === null
        ? "Each round asks: will more cars than its line cross the amber line in the minute? YES or NO."
        : `YES if more than ${line} cars cross the amber line in the minute, NO if ${line} or fewer.`,
  },
  {
    lamp: "2 LOCK",
    title: "THE MINUTE PLAYS",
    body: "Bets close as the minute starts. Watch it live and tap each car yourself.",
  },
  {
    lamp: "3 COUNT",
    title: "VERIFIERS COUNT IT",
    body: "Three verifiers count the same video, seal their numbers, then open them.",
  },
  {
    lamp: "4 SETTLE",
    title: "THE MEDIAN PAYS",
    body: "The program takes the middle count. The right side pays out: collect it.",
  },
];

/** `line`: the round on stage's line (its market's, or the usual count a free call is made against). */
export function HowTo({ now, startsAt, line }: { now: number; startsAt: number; line: number | null }) {
  const steps = stepsFor(line);
  const shownAt = useRef(now);
  const [skipped, setSkipped] = useState(0);
  const at = Math.floor((now - shownAt.current) / STEP_SECS) + skipped;
  const done = at >= steps.length;
  useEffect(() => {
    if (done) seen.set(true);
  }, [done]);
  const step = steps[Math.min(at, steps.length - 1)]!;
  const last = at >= steps.length - 1;
  return (
    <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-center sm:gap-5" aria-live="polite">
      <div className="min-w-0">
        <span className="block text-[10px] font-extrabold tracking-[0.16em] text-dim">
          HOW A ROUND WORKS · <span className="text-amber">{step.lamp}</span>
        </span>
        <span className="mt-0.5 block font-display text-xl font-black tracking-[0.08em] text-marquee sm:text-2xl">
          {step.title}
        </span>
        <p className="mt-0.5 max-w-[52ch] text-xs font-semibold text-lit sm:text-[13px]">{step.body}</p>
      </div>
      <div className="flex items-center gap-3 sm:flex-col sm:items-end sm:gap-1.5">
        <span className="flex items-baseline gap-2 text-[10px] font-extrabold tracking-[0.16em] text-dim">
          BETS CLOSE IN <Segment value={countdown(startsAt - now)} className="text-xl" />
        </span>
        <span className="flex gap-2">
          {!last && (
            <button
              type="button"
              onClick={() => setSkipped((s) => s + 1)}
              className="rounded-lg border-2 border-deck-line px-3 py-1 text-xs font-extrabold tracking-[0.12em] text-lit hover:border-amber"
            >
              NEXT
            </button>
          )}
          <button
            type="button"
            onClick={() => seen.set(true)}
            className="rounded-lg border-2 border-ink bg-amber px-3 py-1 text-xs font-extrabold tracking-[0.12em] text-ink"
          >
            GOT IT
          </button>
        </span>
      </div>
    </div>
  );
}
