// The big amber START: the one action on the deck. Its second line says exactly what pressing it does.
import { cx } from "./cx";

type Props = { label: string; detail: string; disabled?: boolean; busy?: boolean; onPress(): void; className?: string };

export function StartButton({ label, detail, disabled, busy, onPress, className }: Props) {
  return (
    <button
      type="button"
      disabled={disabled || busy}
      aria-busy={busy}
      onClick={onPress}
      className={cx(
        "w-full rounded-2xl border-4 border-ink px-3 pb-3 pt-4 text-center text-ink transition-[transform,box-shadow,filter] duration-150 ease-out-quart",
        "bg-[radial-gradient(ellipse_at_50%_20%,oklch(0.92_0.12_95),var(--color-amber)_70%)] shadow-[0_7px_0_oklch(0.12_0.01_50),0_0_30px_oklch(0.83_0.17_75/0.55)]",
        "enabled:active:translate-y-[5px] enabled:active:shadow-[0_2px_0_oklch(0.12_0.01_50),0_0_30px_oklch(0.83_0.17_75/0.55)]",
        "disabled:cursor-not-allowed disabled:bg-none disabled:bg-deck-2 disabled:text-dim disabled:shadow-[0_7px_0_oklch(0.12_0.01_50)]",
        busy && "animate-pulse",
        className,
      )}
    >
      <span className="block font-display text-[30px] font-black leading-none tracking-[0.06em]">{label}</span>
      <span className="mt-1 block text-[11px] font-extrabold uppercase tracking-[0.14em]">{detail}</span>
    </button>
  );
}
