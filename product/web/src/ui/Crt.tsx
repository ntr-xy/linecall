// The CRT. Its glass shows the camera's own embedded player and nothing else: YouTube's terms forbid any element in
// front of an embedded player, so every readout lives on the cabinet around it. The top rail carries status, the
// bottom rail is the cabinet's segment display, and the counting line is marked on the bezel: lit rails at its height
// running across the bezel into the glass's edge on both sides, so the eye joins them across the picture, and a bracket
// under the glass spanning its width, in the spec's frame coordinates. Vehicles count crossing it in either direction
// (the engine's line_crossing), which the bracket says. Where the camera's view has been traced (scenes/), a
// CAMERA / LINE switch on the top rail shows the line drawn on that view (LineView) in place of the picture: the
// embedded player leaves the page while it shows, and comes back with CAMERA.
import type { Spec } from "@parallax/core";
import { ArrowUpDown } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cx } from "./cx";
import { LineView } from "./LineView";
import type { Scene } from "./scenes";

export type Line = Extract<Spec["metric"], { kind: "line_crossing" }>["line"];

type Props = {
  /** The glass: the embedded player only. */
  children: ReactNode;
  top?: ReactNode;
  bottom?: ReactNode;
  /** The counting line, in ten-thousandths of the frame (the spec's coordinates). */
  line?: Line | null;
  /** Where the line lies, by a landmark in the picture ("across the road at the yellow X marks"). */
  lineAt?: string | null;
  /** The camera's view traced (scenes/), for the LINE switch; none: the glass only ever shows the picture. */
  scene?: Scene | null;
  /** The minute is being counted: the line's rails pulse. */
  counting?: boolean;
  /** The cab is asleep (outside its hours): attract mode, a light runs the line's bracket and the rails breathe. */
  asleep?: boolean;
  className?: string;
};

export function Crt({
  children,
  top,
  bottom,
  line,
  lineAt,
  scene,
  counting = false,
  asleep = false,
  className,
}: Props) {
  const [x1, y1, x2, y2] = line ?? [0, 0, 0, 0];
  const [shown, show] = useState<GlassView>("camera");
  const drawn = line && scene ? { line, scene } : null;
  const view = drawn ? shown : "camera";
  const pct = (v: number) => `${v / 100}%`;
  return (
    <div
      className={cx(
        "rounded-cab bg-ink px-2.5 pb-3 pt-2 text-lit shadow-[inset_0_0_0_3px_oklch(0.32_0.02_50),0_10px_0_var(--color-shell-lo),0_22px_40px_-12px_oklch(0.3_0.12_40/0.6)] sm:px-3.5 sm:pb-4 sm:pt-3",
        className,
      )}
    >
      {(top || drawn) && (
        <div className="flex min-h-9 items-center gap-3 px-2 pb-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">{top}</div>
          {drawn && <GlassSwitch view={view} show={show} />}
        </div>
      )}
      <div className="relative px-3.5 sm:px-4">
        {line && (
          <>
            <Rail side="left" top={pct(y1)} motion={counting ? "pulse" : asleep ? "breathe" : null} />
            <Rail side="right" top={pct(y2)} motion={counting ? "pulse" : asleep ? "breathe" : null} />
          </>
        )}
        <div data-glass className="relative aspect-video overflow-hidden rounded-lg bg-glass">
          {view === "line" && drawn ? (
            <LineView scene={drawn.scene} line={drawn.line} lineAt={lineAt ?? null} counting={counting} />
          ) : (
            children
          )}
        </div>
      </div>
      {line && (
        <div className="relative mx-3.5 mt-1.5 sm:mx-4">
          <div
            aria-hidden
            className="absolute top-0 h-2.5"
            style={{ left: pct(Math.min(x1, x2)), width: pct(Math.abs(x2 - x1)) }}
          >
            {/* The bracket is a drawn mark, its two ends dropping from the glass to a rule along the line's span. */}
            <svg
              viewBox="0 0 100 10"
              preserveAspectRatio="none"
              className="absolute inset-0 size-full overflow-visible text-amber [filter:drop-shadow(0_0_4px_oklch(0.83_0.17_75/0.6))]"
            >
              <path
                d="M0 0 V10 H100 V0"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {asleep && (
              <span className="absolute -bottom-[5px] size-2 -translate-x-1/2 animate-line-scan rounded-full bg-marquee shadow-[0_0_10px_3px_var(--color-amber)] motion-reduce:hidden" />
            )}
          </div>
          {/* Where the line is, then what counts across it: the one rule of the game, under the picture it applies to. */}
          <p className="px-2 pt-3.5 text-center text-[10px] font-extrabold uppercase leading-snug tracking-[0.16em] sm:text-[11px]">
            <span className="block text-amber">
              The line
              {lineAt ? ` · ${lineAt}` : ""}
            </span>
            <span className="mt-0.5 block text-lit/80">
              <ArrowUpDown aria-hidden className="mr-1.5 inline size-3 align-[-1px] text-amber" strokeWidth={3} />
              Any car, bus or truck crossing it, either way, counts
            </span>
          </p>
        </div>
      )}
      {bottom && <div className="mt-1 rounded-xl border-2 border-deck-line bg-glass px-3 py-2.5 sm:px-4">{bottom}</div>}
    </div>
  );
}

/** What the glass shows: the camera's own picture, or the line drawn on its view. */
type GlassView = "camera" | "line";

/** The CAMERA / LINE switch: two keys on the top rail, the lit one showing. */
function GlassSwitch({ view, show }: { view: GlassView; show(v: GlassView): void }) {
  const key = (v: GlassView, label: string) => (
    <button
      type="button"
      aria-pressed={view === v}
      onClick={() => show(v)}
      className={cx(
        "rounded-md px-2 py-0.5 text-[11px] font-extrabold tracking-[0.12em] transition-colors sm:px-2.5 sm:text-xs",
        view === v ? "bg-deck-2 text-amber shadow-[0_2px_0_oklch(0.12_0.01_50)]" : "text-dim hover:text-lit",
      )}
    >
      {label}
    </button>
  );
  return (
    <div
      role="group"
      aria-label="What the screen shows"
      className="flex shrink-0 rounded-lg border-2 border-deck-line p-0.5"
    >
      {key("camera", "CAMERA")}
      {key("line", "LINE")}
    </div>
  );
}

/**
 * The line's lit rail on one side of the bezel, at its height: a bar across the bezel from the cabinet's edge that
 * ends in an arrowhead at the glass, pointing the line into the picture. It pulses while the minute is counted and
 * breathes while the cab is asleep.
 */
function Rail({ side, top, motion }: { side: "left" | "right"; top: string; motion: "pulse" | "breathe" | null }) {
  return (
    <span
      aria-hidden
      className={cx(
        "absolute h-3.5 w-3.5 -translate-y-1/2 drop-shadow-[0_0_6px_var(--color-amber)] sm:w-4",
        side === "left" ? "left-0" : "right-0 -scale-x-100",
        motion === "pulse" && "animate-pulse",
        motion === "breathe" && "animate-breathe",
      )}
      style={{ top }}
    >
      <span className="block size-full bg-amber [clip-path:polygon(0_36%,52%_36%,52%_0,100%_50%,52%_100%,52%_64%,0_64%)]" />
    </span>
  );
}

/** A status chip on a rail. */
export function RailChip({
  children,
  tone = "plain",
  className,
}: {
  children: ReactNode;
  tone?: "live" | "open" | "busy" | "plain";
  className?: string;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-extrabold tracking-[0.12em] sm:text-xs",
        className,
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
