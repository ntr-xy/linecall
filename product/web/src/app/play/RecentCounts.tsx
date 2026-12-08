// The last rounds' verified counts as bars against the line on stage: how often the street went over.
import { Link } from "@tanstack/react-router";
import type { Past } from "@/lib/game/history";
import { clock } from "@/lib/game/time";
import { cx } from "@/ui/cx";

export function RecentCounts({ past, line, timeZone }: { past: Past[]; line: number; timeZone: string }) {
  const counted = past.filter((p): p is Past & { value: number } => "value" in p);
  if (counted.length === 0) return null;
  const over = counted.filter((p) => p.value > line).length;
  const top = Math.max(line, ...counted.map((p) => p.value)) * 1.15;
  const pct = (v: number) => `${(v / top) * 100}%`;
  const summary = `${over} of the last ${counted.length} counted minutes went over ${line}`;
  return (
    <figure className="rounded-[14px] border-[3px] border-ink bg-deck px-3 pb-2 pt-2.5 text-lit">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-3 text-[11px] font-extrabold tracking-[0.12em]">
        <span className="text-dim">RECENT COUNTS VS THE LINE</span>
        <span>
          <b className="text-yes-hi">{over} OVER</b> · <b className="text-no">{counted.length - over} UNDER</b>
        </span>
      </figcaption>
      {/* A labelled group, not an image: its bars are links to each round's receipt. */}
      <div className="relative mt-2 h-20" role="group" aria-label={summary}>
        <div
          aria-hidden
          className="absolute inset-x-0 z-10 border-t-2 border-dashed border-amber"
          style={{ bottom: pct(line) }}
        >
          <span className="absolute -top-4 right-0 text-[10px] font-extrabold tracking-[0.14em] text-amber">
            LINE {line}
          </span>
        </div>
        <ol className="absolute inset-0 flex items-end gap-1">
          {past.map((p) => (
            <li key={p.address} className="flex h-full flex-1 items-end">
              <Link
                to="/round/$address"
                params={{ address: p.address }}
                title={`${clock(p.windowStart, timeZone)} · ${"value" in p ? `${p.value} vehicles` : "void"}`}
                className={cx(
                  "block w-full rounded-t-sm transition-opacity hover:opacity-80",
                  "value" in p ? (p.value > line ? "bg-yes-hi" : "bg-no") : "h-1.5 bg-led-red",
                )}
                style={"value" in p ? { height: pct(p.value) } : undefined}
              />
            </li>
          ))}
        </ol>
      </div>
    </figure>
  );
}
