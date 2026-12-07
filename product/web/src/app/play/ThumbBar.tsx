// On a phone the deck sits below the CRT and the question, a screen or more down. While it is out of view, its
// choice and its action ride in a bar at the thumb, above the tab bar: the deck's own handlers and state, presented
// small. When the deck itself scrolls into view the bar steps aside, so no control is ever shown twice.
import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { cx } from "@/ui/cx";

/** Whether `el` is on screen (any part of it). */
export function useOnScreen(el: RefObject<HTMLElement | null>): boolean {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const node = el.current;
    if (!node) return;
    const io = new IntersectionObserver(([entry]) => setOn(entry?.isIntersecting ?? true), { threshold: 0.35 });
    io.observe(node);
    return () => io.disconnect();
  }, [el]);
  return on;
}

export type ThumbSide = {
  tone: "yes" | "no";
  cap: string;
  /** "1.83×", "over 44": what this side means in a few characters. */
  detail: string;
  chosen: boolean | null;
  onPress(): void;
};

export function ThumbBar({
  hidden,
  sides,
  action,
}: {
  /** The deck itself is in view. */
  hidden: boolean;
  sides: [ThumbSide, ThumbSide];
  /** The deck's main action (START), when it has one. */
  action?: { label: string; disabled: boolean; onPress(): void };
}) {
  if (hidden) return null;
  return (
    <div
      role="group"
      aria-label="Deck"
      className="fixed inset-x-0 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-20 flex items-center gap-2 border-t-4 border-ink bg-deck px-3 py-2.5 lg:hidden"
    >
      {sides.map((s) => (
        <button
          key={s.tone}
          type="button"
          aria-pressed={s.chosen === true}
          onClick={s.onPress}
          className={cx(
            "flex min-h-12 flex-1 items-center justify-center gap-2 rounded-full border-[3px] px-3 font-display font-black",
            s.chosen === false
              ? "border-dashed border-lit/70 text-lit/80"
              : s.tone === "yes"
                ? // The cap's own deep cobalt: white small type on the YES token itself falls just under AA.
                  "border-ink bg-[oklch(0.5_0.19_262)] text-white"
                : "border-ink bg-no text-ink",
            s.chosen === true && "outline-3 outline-offset-2 outline-amber",
          )}
        >
          <span className="text-lg tracking-[0.04em]">{s.cap}</span>
          <span className="text-xs font-extrabold tracking-[0.04em] opacity-90">{s.detail}</span>
        </button>
      ))}
      {action && (
        <button
          type="button"
          disabled={action.disabled}
          onClick={action.onPress}
          className="min-h-12 rounded-2xl border-[3px] border-ink bg-amber px-4 font-display text-lg font-black tracking-[0.06em] text-ink shadow-[0_4px_0_oklch(0.12_0.01_50)] enabled:active:translate-y-1 enabled:active:shadow-none disabled:bg-deck-2 disabled:text-dim disabled:shadow-none"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}
