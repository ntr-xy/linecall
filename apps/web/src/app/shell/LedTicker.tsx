// The marquee's LED ticker: the latest notice in segment lettering, scrolling when it is longer than the strip.
// Empty, it shows the cabinet's idle line. It never covers the picture or the deck.
import { useNotice } from "@/lib/notice";
import { cx } from "@/ui/cx";

export function LedTicker({ idle }: { idle: string }) {
  const n = useNotice();
  const text = n ? `${n.title}${n.detail ? ` · ${n.detail}` : ""}` : idle;
  return (
    <div
      role="status"
      aria-live="polite"
      className="relative min-w-0 flex-1 overflow-hidden rounded-lg border-2 border-ink bg-glass px-3 py-2"
    >
      <span
        key={n?.id ?? "idle"}
        className={cx(
          "block whitespace-nowrap font-seg14 text-[13px] tracking-[0.08em]",
          n?.tone === "error" ? "led-red" : n?.tone === "ok" ? "text-led-green" : "led",
          text.length > 34 && "animate-[ticker_9s_linear_infinite] motion-reduce:animate-none",
        )}
      >
        {text.toUpperCase()}
      </span>
    </div>
  );
}
