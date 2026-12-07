// The Linecall mark: two lenses watching the same street, and the lens they share lit amber, the one count they agree
// on. One geometry, drawn by <Mark> on the pages, by the win card on its canvas, and by scripts/brand.ts into public/
// (favicon, app icons, lockups, the social card), so the mark is never redrawn by hand.

/** In a 100 × 100 box: two rings of radius 26 centred 24 apart, and the lens where they overlap. */
export const MARK = {
  box: 100,
  cy: 50,
  r: 26,
  rings: [38, 62] as const,
  /** The shared lens: the right arc of the left ring, then the left arc of the right ring (chord at x = 50). */
  lens: "M50 26.93A26 26 0 0 1 50 73.07A26 26 0 0 1 50 26.93Z",
  dot: 5.5,
  /**
   * The box the mark actually fills at its heaviest weight (rings plus half the thickest stroke), so it can be placed
   * by its visible size: two rings side by side are wider than tall, and a square box would leave it looking small.
   */
  view: { x: 4, y: 16, w: 92, h: 68 },
} as const;

export const MARK_VIEWBOX = `${MARK.view.x} ${MARK.view.y} ${MARK.view.w} ${MARK.view.h}`;

/** The mark's elements placed with the top-left of its visible box at (x, y), `height` tall. */
export const placeMark = (x: number, y: number, height: number, elements: string): string => {
  const s = height / MARK.view.h;
  return `<g transform="translate(${x - MARK.view.x * s} ${y - MARK.view.y * s}) scale(${s})">${elements}</g>`;
};

/**
 * Line weight for the size it is drawn at: a thin ring vanishes when the mark is small, so the ring thickens and the
 * centre dot goes. `full` from 64 px up, `bold` for marquee and UI sizes (32–64 px), `heavy` for favicons (≤ 32 px).
 */
export const WEIGHTS = {
  full: { stroke: 7, dot: true },
  bold: { stroke: 9, dot: false },
  heavy: { stroke: 12, dot: false },
} as const;
export type MarkWeight = keyof typeof WEIGHTS;

/** `ink`: ink rings, for the shell, the marquee and paper. `lit`: lit rings, for the deck, glass and ink. */
export type MarkTone = "ink" | "lit";

/** The mark's three colours, by theme token name. The lens is always amber and the dot always ink. */
export const markColors = (tone: MarkTone) => ({ ring: tone === "ink" ? "ink" : "lit", lens: "amber", dot: "ink" });

/** The mark as SVG elements (no <svg> wrapper), colours given as any CSS colour. */
export function markElements(weight: MarkWeight, color: { ring: string; lens: string; dot: string }): string {
  const w = WEIGHTS[weight];
  const rings = MARK.rings
    .map(
      (cx) =>
        `<circle cx="${cx}" cy="${MARK.cy}" r="${MARK.r}" fill="none" stroke="${color.ring}" stroke-width="${w.stroke}"/>`,
    )
    .join("");
  const dot = w.dot ? `<circle cx="50" cy="${MARK.cy}" r="${MARK.dot}" fill="${color.dot}"/>` : "";
  return `<path d="${MARK.lens}" fill="${color.lens}"/>${rings}${dot}`;
}
