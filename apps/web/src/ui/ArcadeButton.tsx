// A Sanwa-style arcade button. Before a choice both caps sit solid; once a side is chosen it lights and the other
// side drops to a dashed outline (the side you did not take). The label always names the side in words.
import type { ReactNode } from "react";
import { cx } from "./cx";

type Props = {
  tone: "yes" | "no";
  /** true: chosen; false: the other side was chosen; null: no choice yet. */
  chosen: boolean | null;
  disabled?: boolean;
  onPress(): void;
  cap: string;
  children: ReactNode;
  size?: "md" | "lg";
  keyHint?: string;
};

export function ArcadeButton({ tone, chosen, disabled, onPress, cap, children, size = "lg", keyHint }: Props) {
  const lit = chosen === true;
  const other = chosen === false;
  return (
    <button
      type="button"
      aria-pressed={lit}
      disabled={disabled}
      onClick={onPress}
      className="group flex items-center gap-3.5 text-left disabled:cursor-not-allowed"
    >
      <span
        className={cx(
          "grid shrink-0 place-items-center rounded-full border-4 font-display font-black transition-[transform,box-shadow,background-color,opacity] duration-150 ease-out-quart",
          size === "lg" ? "size-[92px] text-[28px]" : "size-16 text-xl",
          "group-active:translate-y-[5px] group-disabled:opacity-40 group-disabled:group-active:translate-y-0",
          other
            ? "border-dashed border-lit/70 bg-transparent text-lit/80 shadow-[0_7px_0_oklch(0.12_0.01_50)]"
            : tone === "yes"
              ? "border-ink bg-[radial-gradient(circle_at_35%_30%,var(--color-yes-hi),var(--color-yes)_55%,oklch(0.38_0.17_262))] text-white shadow-[0_7px_0_oklch(0.12_0.01_50)]"
              : "border-ink bg-[radial-gradient(circle_at_35%_30%,oklch(1_0_0),var(--color-no)_55%,oklch(0.78_0.03_80))] text-ink shadow-[0_7px_0_oklch(0.12_0.01_50)]",
          lit &&
            (tone === "yes"
              ? "shadow-[0_0_0_7px_oklch(0.55_0.2_262/0.35),0_0_36px_oklch(0.6_0.2_262/0.9),0_7px_0_oklch(0.12_0.01_50)]"
              : "shadow-[0_0_0_7px_oklch(0.95_0.02_90/0.35),0_0_36px_oklch(0.95_0.05_90/0.8),0_7px_0_oklch(0.12_0.01_50)]"),
        )}
      >
        {cap}
      </span>
      <span className="text-[13px] font-bold leading-snug text-lit group-disabled:text-dim">
        {children}
        {keyHint && (
          <kbd className="mt-1 block font-sans text-[10px] font-extrabold tracking-[0.16em] text-dim">
            KEY {keyHint}
          </kbd>
        )}
      </span>
    </button>
  );
}
