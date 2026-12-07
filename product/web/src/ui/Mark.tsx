import { MARK, MARK_VIEWBOX, WEIGHTS, markColors, type MarkTone, type MarkWeight } from "@/lib/brand-mark";
import { cx } from "./cx";

/** The Linecall mark (lib/brand-mark.ts), 1em tall by default (its visible box), so it sizes with the text beside it. */
export function Mark({
  tone = "ink",
  weight = "bold",
  label,
  className,
}: {
  tone?: MarkTone;
  weight?: MarkWeight;
  /** Set when the mark stands alone and means something; beside the name it is decoration. */
  label?: string;
  className?: string;
}) {
  const w = WEIGHTS[weight];
  const c = markColors(tone);
  const v = (token: string) => `var(--color-${token})`;
  return (
    <svg
      viewBox={MARK_VIEWBOX}
      className={cx("inline-block h-[1em] w-auto shrink-0", className)}
      style={{ aspectRatio: `${MARK.view.w} / ${MARK.view.h}` }}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      <path d={MARK.lens} fill={v(c.lens)} />
      {MARK.rings.map((x) => (
        <circle key={x} cx={x} cy={MARK.cy} r={MARK.r} fill="none" stroke={v(c.ring)} strokeWidth={w.stroke} />
      ))}
      {w.dot && <circle cx={50} cy={MARK.cy} r={MARK.dot} fill={v(c.dot)} />}
    </svg>
  );
}
