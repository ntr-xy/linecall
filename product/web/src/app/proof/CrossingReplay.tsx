// The verified minute, replayed: one mark per counted vehicle at the moment it crossed, a playhead sweeping the window
// (sixty seconds in eight), each mark filling in as it passes, and the count climbing to the verified number. Plays
// once when it scrolls into view; REPLAY runs it again. With reduced motion it shows the finished minute.
import { RotateCcw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { play as sound } from "@/lib/sound";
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

  // Play once when the receipt's strip first comes into view. Keyed on `run`, so on `tMs`: the caller passes the same
  // array until the crossings change (Receipt memoizes it), or every render would restart the replay.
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
  const quarters = [0, 0.25, 0.5, 0.75, 1].map((f) => f * windowMs);
  return (
    <div ref={box}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-bold tracking-[0.04em]">EVERY VEHICLE COUNTED</p>
          <p className="mt-0.5 text-[11px] leading-snug text-ink/70">
            One mark per vehicle across the line, at the moment it crossed.
          </p>
        </div>
        <span className="flex shrink-0 items-center gap-3">
          <span className="text-right leading-none">
            <span className="font-seg text-2xl">{counted}</span>
            <span className="block text-[10px] font-bold tracking-[0.12em] text-ink/60">OF {tMs.length}</span>
          </span>
          <button
            type="button"
            onClick={run}
            className="inline-flex items-center gap-1 rounded-md border-2 border-ink px-2 py-1 text-[11px] font-extrabold tracking-[0.12em] hover:bg-ink hover:text-paper"
          >
            <RotateCcw size={12} strokeWidth={3} aria-hidden /> REPLAY
          </button>
        </span>
      </div>
      <div
        className="relative mt-3 h-9 border-b-2 border-ink"
        role="img"
        aria-label={`${tMs.length} vehicles counted across the minute`}
      >
        {quarters.map((t) => (
          <span
            key={t}
            aria-hidden
            className="absolute bottom-0 h-1.5 w-px -translate-x-1/2 bg-ink/50"
            style={{ left: `${(t / windowMs) * 100}%` }}
          />
        ))}
        {tMs.map((t, i) => (
          <i
            key={i}
            className={cx(
              "absolute bottom-0 h-7 w-[3px] -translate-x-1/2 rounded-t-sm transition-colors duration-150",
              t <= at ? "bg-ink" : "border border-ink/30 bg-transparent",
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
        {quarters.map((t) => (
          <span key={t}>{Math.round(t / 1000)}s</span>
        ))}
      </div>
      <p className="mt-1.5 text-[11px] text-ink/60">REPLAY plays the minute in {REPLAY_MS / 1000} seconds.</p>
    </div>
  );
}
