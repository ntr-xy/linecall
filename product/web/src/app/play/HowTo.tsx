// The first-run tour: how a round works, told once per browser on the CRT's segment display (never on the picture),
// in the stage lamps' own four words so the lamps read afterwards. It steps on NEXT and closes on GOT IT, and keeps
// the round's countdown in view; it yields to the countdown when the minute is close.
import { useState } from "react";
import { stored } from "@/lib/stored";
import { Countdown } from "@/ui/Countdown";
import { Segment } from "@/ui/Segment";

const seen = stored<boolean>("parallax.howto.seen", false, (raw) => raw === true);
/** Asked for again (the question line's "How it works"): shown whatever the countdown, until GOT IT. */
const asked = stored<boolean>("parallax.howto.asked", false, (raw) => raw === true);

/** Whether the tour belongs on the display now: unseen with room before the minute, or asked for. */
export function useHowToShown(secsToMinute: number): boolean {
  const s = seen.use();
  const a = asked.use();
  return a || (!s && secsToMinute > HOWTO_ROOM_SECS);
}

export const askHowTo = (): void => asked.set(true);
const done = (): void => {
  seen.set(true);
  asked.set(false);
};

/** The tour runs only while the minute is further off than this, so it never hides a closing countdown. */
export const HOWTO_ROOM_SECS = 45;

const stepsFor = (line: number | null, free: boolean) => [
  {
    lamp: "1 OPEN",
    title: "PICK A SIDE",
    body:
      line === null
        ? "Each round asks: will more vehicles than its number cross the line in the minute? YES or NO. Cars, buses and trucks count; motorbikes and bicycles don't."
        : `YES if more than ${line} vehicles (cars, buses, trucks) cross the line in the minute, NO if ${line} or fewer.`,
  },
  {
    lamp: "2 LOCK",
    title: "THE MINUTE PLAYS",
    body: free
      ? "Calls lock as the minute starts. Watch it live and tap each vehicle yourself."
      : "Trading closes as the minute starts. Watch it live and tap each vehicle yourself.",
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
export function HowTo({
  now,
  startsAt,
  line,
  free = false,
}: {
  now: number;
  startsAt: number;
  line: number | null;
  /** The round on stage has no market: a free call, so nothing closes, the minute just starts. */
  free?: boolean;
}) {
  const steps = stepsFor(line, free);
  // It steps only when asked (NEXT): a step that moved on by itself could leave before it was read (WCAG 2.2.2).
  const [at, setAt] = useState(0);
  const step = steps[Math.min(at, steps.length - 1)]!;
  const last = at >= steps.length - 1;
  return (
    <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-center sm:gap-5" aria-live="polite">
      <div className="min-w-0">
        <span className="flex flex-wrap items-baseline gap-x-3 font-display text-xl font-black tracking-[0.08em] text-marquee sm:text-2xl">
          {step.title}
          <span className="font-sans text-[11px] font-extrabold tracking-[0.16em] text-amber">{step.lamp}</span>
        </span>
        <p className="mt-0.5 max-w-[52ch] text-xs font-semibold text-lit sm:text-[13px]">{step.body}</p>
      </div>
      <div className="flex items-center gap-3 sm:flex-col sm:items-end sm:gap-1.5">
        <span className="flex items-baseline gap-2 text-[10px] font-extrabold tracking-[0.16em] text-dim">
          {free ? "NEXT MINUTE IN" : "TRADING CLOSES IN"} <Countdown secs={startsAt - now} className="text-xl" />
        </span>
        <span className="flex gap-2">
          {!last && (
            <button
              type="button"
              onClick={() => setAt((a) => a + 1)}
              className="rounded-lg border-2 border-deck-line px-3 py-1 text-xs font-extrabold tracking-[0.12em] text-lit hover:border-amber"
            >
              NEXT
            </button>
          )}
          <button
            type="button"
            onClick={done}
            className="rounded-lg border-2 border-ink bg-amber px-3 py-1 text-xs font-extrabold tracking-[0.12em] text-ink"
          >
            GOT IT
          </button>
        </span>
      </div>
    </div>
  );
}
