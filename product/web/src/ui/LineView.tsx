// Where the line is, drawn: the camera's view traced from minutes the verifiers counted (scenes/, scripts/scene.ts), and the
// counting line on it from the spec's own coordinates, so it sits exactly where the bezel's rails and bracket point. The
// CRT shows it in place of the live picture when a player asks (Crt's LINE switch): the embedded player is then not on
// the page at all, so nothing is ever drawn in front of it.
import { Suspense, use } from "react";
import type { Line } from "./Crt";
import type { Scene, SceneData } from "./scenes";
import { cx } from "./cx";

/** The frame the scenes are traced in: 16:9, the spec's ten-thousandths scaled. */
const W = 1600;
const H = 900;

/** Each scene's load, started once and shared by every CRT that shows it. */
const loads = new Map<Scene, Promise<SceneData>>();
const load = (scene: Scene) => {
  let p = loads.get(scene);
  if (!p) loads.set(scene, (p = scene()));
  return p;
};

type Props = {
  scene: Scene;
  line: Line;
  lineAt: string | null;
  /** The minute is being counted: the line pulses with the rails. */
  counting: boolean;
};

export function LineView(props: Props) {
  return (
    <div className="absolute inset-0 bg-glass">
      <Suspense
        fallback={
          <p className="grid size-full place-content-center text-[11px] font-extrabold tracking-[0.14em] text-dim">
            DRAWING THE VIEW…
          </p>
        }
      >
        <Drawing {...props} />
      </Suspense>
    </div>
  );
}

function Drawing({ scene, line, lineAt, counting }: Props) {
  const view = use(load(scene));
  const [x1, y1, x2, y2] = line;
  const a = { x: (x1 / 10_000) * W, y: (y1 / 10_000) * H };
  const b = { x: (x2 / 10_000) * W, y: (y2 / 10_000) * H };
  // Where the "either way" chevrons sit: a fifth of the way along, clear of the middle of the road, where a
  // landmark (the Kabukicho camera's X marks) may be.
  const arrows = { x: a.x + (b.x - a.x) * 0.2, y: a.y + (b.y - a.y) * 0.2 };
  return (
    <>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="size-full"
        role="img"
        aria-label={`The camera's view, traced, with the counting line${lineAt ? `, ${lineAt}` : ""}`}
      >
        <g transform={view.transform}>
          <path d={view.structure} className="fill-lit/30" />
          <path d={view.paint} className="fill-lit/85" />
          {/* The landmarks the line is named by, in their own paint's yellow (not a lamp: the Lamp Meaning Rule
              keeps amber for the line). */}
          <path
            d={view.landmarks}
            className="fill-[oklch(0.9_0.16_100)] stroke-[oklch(0.9_0.16_100)] [filter:drop-shadow(0_0_5px_oklch(0.9_0.16_100))]"
            strokeWidth={2.5}
            strokeLinejoin="round"
          />
        </g>
        <g
          className={cx(
            "text-amber [filter:drop-shadow(0_0_10px_var(--color-amber))]",
            counting && "animate-pulse motion-reduce:animate-none",
          )}
          stroke="currentColor"
          strokeLinecap="round"
        >
          <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeWidth={9} />
          {/* End stops, like the bracket's under the glass. */}
          <path d={`M${a.x} ${a.y - 22} V${a.y + 22} M${b.x} ${b.y - 22} V${b.y + 22}`} strokeWidth={7} />
          {/* Either way counts: a chevron each side of the line. */}
          <path
            d={`M${arrows.x - 24} ${arrows.y - 34} L${arrows.x} ${arrows.y - 58} L${arrows.x + 24} ${arrows.y - 34} M${arrows.x - 24} ${arrows.y + 34} L${arrows.x} ${arrows.y + 58} L${arrows.x + 24} ${arrows.y + 34}`}
            strokeWidth={7}
            strokeLinejoin="round"
            fill="none"
          />
        </g>
      </svg>
      <span
        className="absolute left-2.5 top-2 rounded-md bg-ink/85 px-2 py-1 text-[10px] font-extrabold tracking-[0.14em] text-dim sm:left-3 sm:top-2.5 sm:text-[11px]"
        title={
          `Each point is its median over one frame of each of ${view.rounds} minutes the verifiers counted ` +
          `(${view.from} to ${view.to}, spec ${view.spec.slice(0, 8)}), so people and traffic drop out`
        }
      >
        TRACED FROM {view.rounds} COUNTED MINUTES
      </span>
    </>
  );
}
