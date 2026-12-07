import { BRAND } from "@/lib/brand";
import { cx } from "./cx";

export function Wordmark({ className }: { className?: string }) {
  const [a, b] = BRAND.wordmark;
  return (
    <span
      className={cx("inline-block -skew-x-6 font-display font-black italic leading-none tracking-tight", className)}
    >
      {a}
      <span className="not-italic text-shell-lo">{b}</span>
    </span>
  );
}
