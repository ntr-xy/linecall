// ENTER YOUR INITIALS: three 14-segment cells, the way an arcade's high-score table asks. A real text field under
// the lettering, so a phone's keyboard, paste and screen readers all work; the unlit cells sit behind it.
import { useId, useState } from "react";
import { useClaimInitials } from "@/lib/play/useClaimInitials";
import { cx } from "@/ui/cx";

export function InitialsEntry({ current, className }: { current: string | null; className?: string }) {
  const id = useId();
  const [text, setText] = useState(current ?? "");
  const { claim, busy, error } = useClaimInitials();
  const unchanged = text === current;
  return (
    <form
      className={cx("grid gap-1.5", className)}
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && !unchanged) void claim(text);
      }}
    >
      <label htmlFor={id} className="text-[11px] font-extrabold uppercase tracking-[0.18em] text-dim">
        {current ? "Your initials" : "Enter your initials"}
      </label>
      <div className="flex items-center gap-3">
        <span className="relative inline-block font-seg14 text-[34px] leading-none">
          <span aria-hidden className="pointer-events-none absolute inset-y-0 left-1.5 text-amber-off/45">
            ~~~
          </span>
          <input
            id={id}
            value={text}
            onChange={(e) =>
              setText(
                e.target.value
                  .toUpperCase()
                  .replace(/[^A-Z0-9]/g, "")
                  .slice(0, 3),
              )
            }
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={3}
            aria-describedby={error ? `${id}-error` : undefined}
            className="led relative w-[3.4ch] rounded-md bg-transparent px-1.5 py-1 caret-amber outline-none focus-visible:outline-3 focus-visible:outline-amber"
          />
        </span>
        <button
          type="submit"
          disabled={busy || unchanged || text.length !== 3}
          className="rounded-[10px] border-[3px] border-ink bg-amber px-3.5 py-1.5 font-display text-lg font-black tracking-[0.06em] text-ink shadow-[0_4px_0_var(--color-ink)] active:translate-y-1 active:shadow-none disabled:bg-deck-2 disabled:text-dim disabled:shadow-none"
        >
          {busy ? "SIGNING…" : "ENTER"}
        </button>
      </div>
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs font-semibold text-led-red">
          {error}
        </p>
      )}
    </form>
  );
}
