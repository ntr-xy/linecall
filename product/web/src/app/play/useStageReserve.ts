// How much of the viewport's height the play screen's stage needs besides the CRT's glass on a desktop: what sits above
// the CRT, its rails, the question under it, and the deck across the foot. The glass is sized to the rest, so the
// question and its lamps always stay above the deck, whatever the window's size and however the question wraps.
import { useLayoutEffect, useState, type RefObject } from "react";

export function useStageReserve(parts: {
  crt: RefObject<HTMLElement | null>;
  glass: () => HTMLElement | null;
  question: RefObject<HTMLElement | null>;
  deck: RefObject<HTMLElement | null>;
}): number | null {
  const [reserve, setReserve] = useState<number | null>(null);
  useLayoutEffect(() => {
    const crt = parts.crt.current;
    const question = parts.question.current;
    const deck = parts.deck.current;
    if (!crt || !question || !deck) return;
    const measure = () => {
      const glass = parts.glass();
      if (!glass) return;
      const above = crt.getBoundingClientRect().top + window.scrollY;
      const rails = crt.offsetHeight - glass.offsetHeight;
      // The gap between the CRT and the question, and a little air above the deck.
      const gaps = 12 + 12;
      // The deck takes room only while it is pinned to the foot (a short window keeps it in the page's flow).
      const pinned = getComputedStyle(deck).position === "sticky";
      setReserve(Math.ceil(above + rails + question.offsetHeight + (pinned ? deck.offsetHeight : 0) + gaps));
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (const el of [crt, question, deck]) ro.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [parts]);
  return reserve;
}
