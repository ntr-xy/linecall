// The marquee's LED ticker: the latest notice in segment lettering, scrolling when it is longer than the strip.
// Between notices it shows the standing line: the API's health when it is behind or unreachable, else the cabinet's
// idle line. It never covers the picture or the deck.
import { useHealthLine } from "@/lib/data/health";
import { useNotice } from "@/lib/notice";
import { cx } from "@/ui/cx";

export function LedTicker({ idle }: { idle: string }) {
  const n = useNotice();
  const health = useHealthLine();
  const standing = health ?? { tone: "idle" as const, text: idle };
  const text = n ? `${n.title}${n.detail ? ` · ${n.detail}` : ""}` : standing.text;
  const tone = n ? n.tone : standing.tone;
  return (
    <div
      role="status"
      aria-live="polite"
      className="relative min-w-0 flex-1 overflow-hidden rounded-lg border-2 border-ink bg-glass px-3 py-2"
    >
      <span
        key={n?.id ?? standing.text}
        className={cx(
          "block whitespace-nowrap font-seg14 text-[13px] tracking-[0.08em]",
          tone === "error" ? "led-red" : tone === "ok" ? "text-led-green" : "led",
          text.length > 34 && "animate-[ticker_9s_linear_infinite] motion-reduce:animate-none",
        )}
      >
        {text.toUpperCase()}
      </span>
    </div>
  );
}
