// The feed's own player, embedded (never rehosted), with the spec's counting line drawn where the verifiers count.
import type { Spec } from "@parallax/core";

type Line = Extract<Spec["metric"], { kind: "line_crossing" }>["line"];

export function FeedVideo({ youtubeId, line, title }: { youtubeId: string; line: Line | null; title: string }) {
  const src = `https://www.youtube-nocookie.com/embed/${youtubeId}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0&modestbranding=1&disablekb=1`;
  return (
    <>
      <iframe
        src={src}
        title={title}
        allow="autoplay; encrypted-media; picture-in-picture"
        className="pointer-events-none absolute inset-0 h-full w-full border-0"
        // The player sits behind our HUD; it is the owner's stream, never captured or rehosted.
        referrerPolicy="strict-origin-when-cross-origin"
      />
      {line && <CountingLine line={line} />}
    </>
  );
}

/** The counting line in the spec's frame coordinates (ten-thousandths of width and height). */
export function CountingLine({ line }: { line: Line }) {
  const [x1, y1, x2, y2] = line;
  return (
    <svg
      aria-hidden
      viewBox="0 0 10000 10000"
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 z-[2] h-full w-full"
    >
      <line
        x1={x1}
        y1={y1}
        x2={x2}
        y2={y2}
        stroke="var(--color-amber)"
        strokeWidth={3}
        strokeDasharray="12 9"
        vectorEffect="non-scaling-stroke"
        style={{ filter: "drop-shadow(0 0 6px var(--color-amber))" }}
      />
    </svg>
  );
}
