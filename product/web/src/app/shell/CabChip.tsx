// The cab chip's face: which cab is on screen, known from the route alone (no query), so it paints with the marquee.
// The switcher (CabSwitcher, loaded on demand) wears the same face as its trigger.
import { ChevronDown } from "lucide-react";
import { cabOf } from "@/lib/cabs";

export const cabChipClass =
  "flex items-center gap-2 whitespace-nowrap rounded-[10px] border-2 border-ink px-3 py-1.5 text-[13px] font-extrabold uppercase tracking-[0.08em] text-ink";

export const cabPlace = (c: { place: string; city: string }) => `${c.place}${c.city ? `, ${c.city}` : ""}`;

/** The camera's spoken name: "Camera 01, Kabukicho, Tokyo". */
export function cabChipName(feed: string): string {
  const cab = cabOf({ name: feed });
  return `Camera ${cab.number}, ${cabPlace(cab)}`;
}

export function CabChipFace({ feed }: { feed: string }) {
  const cab = cabOf({ name: feed });
  return (
    <>
      <span aria-hidden className="size-2.5 rounded-full bg-led-red shadow-[0_0_8px_var(--color-led-red)]" />
      <span>CAM {cab.number}</span>
      <span className="hidden 2xl:inline">· {cabPlace(cab)}</span>
      <ChevronDown size={16} strokeWidth={3} aria-hidden />
    </>
  );
}
