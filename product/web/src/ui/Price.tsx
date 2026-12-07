// A share price on a segment display, with its unit, so it never reads as a car count beside the line.
import { cents } from "@/lib/game/money";
import { Segment } from "./Segment";
import { cx } from "./cx";

export function Price({ bps, className }: { bps: number; className?: string }) {
  const c = cents(bps);
  return (
    <span className={cx("mt-1 flex items-baseline gap-0.5", className)}>
      <Segment value={c} label={`${c} cents a share`} />
      <span aria-hidden className="font-sans text-[0.55em] font-extrabold text-amber">
        ¢
      </span>
    </span>
  );
}
