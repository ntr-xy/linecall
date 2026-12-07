import { BRAND } from "@/lib/brand";
import type { MarkTone } from "@/lib/brand-mark";
import { cx } from "./cx";
import { Mark } from "./Mark";

/**
 * The lockup: the mark, then the name in marquee lettering, LINE in the ground's ink and CALL in the shell's deep orange
 * (lit and shell on a dark ground), slanted 12° (the face has no italic) exactly as scripts/brand.ts draws the
 * lockup files. Sized by the font size it is given.
 */
export function Wordmark({ tone = "ink", className }: { tone?: MarkTone; className?: string }) {
  const [a, b] = BRAND.wordmark;
  return (
    <span className={cx("inline-flex items-center gap-[0.18em] leading-none", className)}>
      <Mark tone={tone} className="h-[0.8em]" />
      <span className="-skew-x-12 font-display font-black tracking-tight">
        <span className={tone === "ink" ? "text-ink" : "text-lit"}>{a}</span>
        <span className={tone === "ink" ? "text-shell-lo" : "text-shell"}>{b}</span>
      </span>
    </span>
  );
}
