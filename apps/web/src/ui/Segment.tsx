// A segment LED readout: lit characters over their unlit "8"s, like a real display. The accessible name is the
// plain value (screen readers should not hear the segment font's glyphs).
import { cx } from "./cx";

type Props = {
  value: string;
  /** Pad on the left with unlit digits to this many characters. */
  width?: number;
  /** 7-segment for numbers and clocks, 14-segment for letters. */
  kind?: 7 | 14;
  /** Lit colour; "ink" for a readout printed on a lit (amber) surface. */
  tone?: "amber" | "red" | "green" | "ink";
  /** Spoken value when it differs from what is shown (e.g. "4 minutes 12 seconds"). */
  label?: string;
  className?: string;
};

const unlit = (c: string, kind: 7 | 14) => (/[0-9A-Za-z\- ]/.test(c) ? (kind === 7 ? "8" : "~") : c);

export function Segment({ value, width = 0, kind = 7, tone = "amber", label, className }: Props) {
  const shown = value.padStart(width, " ");
  const lit = shown.replace(/ /g, "!"); // "!" is a blank cell in DSEG fonts
  return (
    <span
      role="img"
      aria-label={label ?? value}
      className={cx(
        "relative inline-block whitespace-pre leading-none",
        kind === 7 ? "font-seg" : "font-seg14",
        className,
      )}
    >
      <span
        aria-hidden
        className={cx("absolute inset-0 [text-shadow:none]", tone === "ink" ? "text-ink/15" : "text-amber-off/45")}
      >
        {[...shown].map((c) => unlit(c, kind)).join("")}
      </span>
      <span
        aria-hidden
        className={cx(
          "relative",
          tone === "amber" && "led",
          tone === "red" && "led-red",
          tone === "green" && "text-led-green",
          tone === "ink" && "text-ink",
        )}
      >
        {lit}
      </span>
    </span>
  );
}
