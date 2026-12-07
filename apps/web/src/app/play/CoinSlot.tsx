// The coin moment on the deck: a new wallet's first START drops a coin (the drip's play mUSDC and fee SOL) before the
// bet goes in. Shown across the deck while it drops, and, if it jams, what went wrong and when to try again. The
// player's side and stake stay chosen underneath.
import type { Funding } from "@/lib/play/session";
import { countdown } from "@/lib/game/time";
import { cx } from "@/ui/cx";

export function CoinSlot({ funding, now, onRetry }: { funding: Funding; now: number; onRetry(): void }) {
  if (funding.state === "idle") return null;
  const jammed = funding.state === "failed";
  const retry = jammed ? funding.error.retry : null;
  const wait = retry?.kind === "at" ? Math.max(0, retry.at - now) : 0;
  return (
    <div
      role={jammed ? "alert" : "status"}
      className={cx(
        "col-span-full flex flex-wrap items-center gap-x-5 gap-y-3 rounded-[14px] border-[3px] px-4 py-3",
        jammed ? "border-led-red bg-[oklch(0.22_0.05_25)]" : "border-amber bg-deck-2",
      )}
    >
      <Slot dropping={!jammed} jammed={jammed} />
      <div className="min-w-0 flex-1 basis-[14rem]">
        <p
          className={cx(
            "font-display text-2xl font-black leading-none tracking-[0.08em]",
            jammed ? "text-led-red" : "text-marquee",
          )}
        >
          {jammed ? "COIN JAMMED" : "INSERTING COIN"}
        </p>
        <p className="mt-1 text-[13px] font-semibold text-lit">
          {jammed
            ? funding.error.message
            : "Play mUSDC and a little fee SOL are on their way to your new wallet. Your bet goes in right after."}
        </p>
      </div>
      {retry && retry.kind !== "never" && (
        <button
          type="button"
          disabled={wait > 0}
          onClick={onRetry}
          className="rounded-[10px] border-[3px] border-ink bg-amber px-4 py-2 font-display text-lg font-black tracking-[0.06em] text-ink shadow-[0_4px_0_var(--color-ink)] active:translate-y-1 active:shadow-none disabled:bg-deck disabled:text-dim disabled:shadow-none"
        >
          {wait > 0 ? `RETRY IN ${countdown(wait)}` : "RETRY"}
        </button>
      )}
    </div>
  );
}

/** The play wallet couldn't start (Privy unreachable, say): said on the deck; a reload starts it again. */
export function WalletDown({ error }: { error: Error }) {
  return (
    <div
      role="alert"
      className="col-span-full flex flex-wrap items-center gap-x-5 gap-y-3 rounded-[14px] border-[3px] border-led-red bg-[oklch(0.22_0.05_25)] px-4 py-3"
    >
      <Slot dropping={false} jammed />
      <div className="min-w-0 flex-1 basis-[14rem]">
        <p className="font-display text-2xl font-black leading-none tracking-[0.08em] text-led-red">WALLET OFFLINE</p>
        <p className="mt-1 text-[13px] font-semibold text-lit">
          Your play wallet didn't start ({error.message}). You can still watch the round.
        </p>
      </div>
      <button
        type="button"
        onClick={() => location.reload()}
        className="rounded-[10px] border-[3px] border-ink bg-amber px-4 py-2 font-display text-lg font-black tracking-[0.06em] text-ink shadow-[0_4px_0_var(--color-ink)] active:translate-y-1 active:shadow-none"
      >
        TRY AGAIN
      </button>
    </div>
  );
}

/** A coin slot, drawn: a lit lip with a coin dropping through while funding; a red lamp when jammed. */
function Slot({ dropping, jammed }: { dropping: boolean; jammed: boolean }) {
  return (
    <span aria-hidden className="relative grid h-12 w-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-ink">
      {dropping && (
        <span className="absolute top-1 size-6 animate-[coin-drop_1.1s_var(--ease-out-quart)_infinite] rounded-full border-2 border-ink bg-[radial-gradient(circle_at_35%_30%,oklch(0.95_0.1_95),var(--color-amber)_65%)] motion-reduce:animate-none" />
      )}
      <span
        className={cx(
          "relative z-10 h-7 w-1.5 rounded-full",
          jammed
            ? "bg-led-red shadow-[0_0_10px_var(--color-led-red)]"
            : "bg-amber shadow-[0_0_10px_var(--color-amber)]",
        )}
      />
    </span>
  );
}
