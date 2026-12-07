// The CRT. Its glass shows the camera's own embedded player and nothing else: YouTube's terms forbid any element in
// front of an embedded player, so every readout lives on the cabinet around it. The top rail carries status, the
// bottom rail is the cabinet's segment display, and the counting line is marked on the bezel: pointers at its height
// on both sides and a bracket under the glass spanning its width, in the spec's frame coordinates.
import type { Spec } from "@parallax/core";
import type { ReactNode } from "react";
import { cx } from "./cx";

export type Line = Extract<Spec["metric"], { kind: "line_crossing" }>["line"];

type Props = {
  /** The glass: the embedded player only. */
  children: ReactNode;
  top?: ReactNode;
  bottom?: ReactNode;
  /** The counting line, in ten-thousandths of the frame (the spec's coordinates). */
  line?: Line | null;
  className?: string;
};

export function Crt({ children, top, bottom, line, className }: Props) {
  const [x1, y1, x2, y2] = line ?? [0, 0, 0, 0];
  const pct = (v: number) => `${v / 100}%`;
  return (
    <div
      className={cx(
        "rounded-cab bg-ink px-2.5 pb-3 pt-2 text-lit shadow-[inset_0_0_0_3px_oklch(0.32_0.02_50),0_10px_0_var(--color-shell-lo),0_22px_40px_-12px_oklch(0.3_0.12_40/0.6)] sm:px-3.5 sm:pb-4 sm:pt-3",
        className,
      )}
    >
      {top && <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1.5 px-2 pb-2">{top}</div>}
      <div className="relative px-3.5 sm:px-4">
        {line && (
          <>
            <Pointer side="left" top={pct(y1)} />
            <Pointer side="right" top={pct(y2)} />
          </>
        )}
        <div data-glass className="relative aspect-video overflow-hidden rounded-lg bg-glass">
          {children}
        </div>
      </div>
      {line && (
        <div className="relative mx-3.5 mt-1.5 h-5 sm:mx-4" aria-hidden>
          <div
            className="absolute top-0 h-2.5 rounded-b-sm border-x-2 border-b-2 border-amber shadow-[0_0_8px_oklch(0.83_0.17_75/0.6)]"
            style={{ left: pct(Math.min(x1, x2)), width: pct(Math.abs(x2 - x1)) }}
          />
          <span
            className="absolute top-2.5 -translate-x-1/2 text-[10px] font-extrabold tracking-[0.18em] text-amber"
            style={{ left: pct((x1 + x2) / 2) }}
          >
            THE LINE
          </span>
        </div>
      )}
      {bottom && <div className="mt-1 rounded-xl border-2 border-deck-line bg-glass px-3 py-2.5 sm:px-4">{bottom}</div>}
    </div>
  );
}

/** An amber pointer on the bezel at the counting line's height. */
function Pointer({ side, top }: { side: "left" | "right"; top: string }) {
  return (
    <span
      aria-hidden
      className={cx(
        "absolute size-0 -translate-y-1/2 border-y-[7px] border-y-transparent drop-shadow-[0_0_6px_var(--color-amber)]",
        side === "left" ? "left-0.5 border-l-[11px] border-l-amber" : "right-0.5 border-r-[11px] border-r-amber",
      )}
      style={{ top }}
    />
  );
}

/** A status chip on a rail. */
export function RailChip({
  children,
  tone = "plain",
}: {
  children: ReactNode;
  tone?: "live" | "open" | "busy" | "plain";
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-extrabold tracking-[0.12em] sm:text-xs",
        tone === "live" && "bg-ink text-led-red",
        tone === "open" && "bg-led-green text-ink",
        tone === "busy" && "bg-amber text-ink",
        tone === "plain" && "bg-deck-2 text-lit",
      )}
    >
      {/* The live lamp is drawn, like the marquee's, not a text glyph. */}
      {tone === "live" && (
        <span aria-hidden className="size-2 rounded-full bg-led-red shadow-[0_0_8px_var(--color-led-red)]" />
      )}
      {children}
    </span>
  );
}
