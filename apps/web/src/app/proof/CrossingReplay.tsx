// The verified minute, replayed: a playhead sweeps the window (sixty seconds in eight), each counted crossing lights
// as it passes, and the count climbs to the verified number. Plays once when it scrolls into view; REPLAY runs it
// again. With reduced motion it shows the finished minute.
import { RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { play as sound } from "@/lib/sound";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";

const REPLAY_MS = 8_000;

export function CrossingReplay({ tMs, windowMs }: { tMs: readonly number[]; windowMs: number }) {
  const reduced = useRef(typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [at, setAt] = useState(reduced.current ? windowMs : 0); // replay position within the window, ms
  const frame = useRef<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const counted = tMs.filter((t) => t <= at).length;

  const run = useCallback(() => {
    if (reduced.current) return setAt(windowMs);
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    const t0 = performance.now();
    let lastCount = 0;
    const step = (now: number) => {
      const pos = Math.min(windowMs, ((now - t0) / REPLAY_MS) * windowMs);
      const c = tMs.filter((t) => t <= pos).length;
      if (c > lastCount) sound("tick");
      lastCount = c;
      setAt(pos);
      frame.current = pos < windowMs ? requestAnimationFrame(step) : null;
    };
    frame.current = requestAnimationFrame(step);
  }, [tMs, windowMs]);

  // Play once when the receipt's strip first comes into view.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => {
      if (e?.isIntersecting) {
        run();
        io.disconnect();
      }
    });
    io.observe(el);
    return () => {
      io.disconnect();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [run]);

  const done = at >= windowMs;
  return (
    <div ref={box}>
      <div className="flex items-center justify-between gap-3">
        <span className="font-bold tracking-[0.04em]">THE MINUTE, SECOND BY SECOND</span>
        <span className="flex items-center gap-3">
          <Segment value={String(counted)} width={2} tone="ink" className="text-2xl" label={`${counted} counted`} />
          <button
            type="button"
            onClick={run}
            className="inline-flex items-center gap-1 rounded-md border-2 border-ink px-2 py-1 text-[11px] font-extrabold tracking-[0.12em]"
          >
            <RotateCcw size={12} strokeWidth={3} aria-hidden /> REPLAY
          </button>
        </span>
      </div>
      <div
        className="relative mt-2 h-10 bg-[repeating-linear-gradient(90deg,oklch(0.75_0.02_70)_0_1px,transparent_1px_calc(100%/60))]"
        role="img"
        aria-label={`${tMs.length} crossings across the minute`}
      >
        {tMs.map((t, i) => (
          <i
            key={i}
            className={cx(
              "absolute bottom-1 h-[24px] w-1 rounded-sm transition-colors duration-150",
              t <= at ? "bg-ink" : "bg-ink/15",
            )}
            style={{ left: `${(t / windowMs) * 100}%` }}
          />
        ))}
        {!done && (
          <span
            aria-hidden
            className="absolute -top-1 bottom-0 w-0.5 bg-led-red shadow-[0_0_6px_var(--color-led-red)]"
            style={{ left: `${(at / windowMs) * 100}%` }}
          />
        )}
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10px] text-ink/60">
        <span>0s</span>
        <span>30s</span>
        <span>60s</span>
      </div>
    </div>
  );
}
