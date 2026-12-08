// The round board, in two lists that each read one way: what's next, in time order from the round on stage, and what
// has played, newest first, each opening its receipt. Where the camera's hours broke the 15-minute rhythm (overnight)
// the counted list says so, so a jump from 17:00 back to 05:45 is never a puzzle.
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import type { BoardRow } from "@/lib/game/cab";
import { clock } from "@/lib/game/time";
import type { Play } from "./usePlay";
import { boardLabel, type Tone } from "./labels";
import { Cap, Panel } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";

const toneClass: Record<Tone, string> = {
  open: "text-led-green",
  live: "text-led-red animate-blink motion-reduce:animate-none",
  busy: "text-amber",
  over: "text-yes-hi",
  under: "text-no",
  void: "text-led-red",
  idle: "text-dim",
};

const NEXT = 4;
const COUNTED = 5;

export function RoundBoard({ play }: { play: Play }) {
  const { view, now, cab } = play;
  const f = play.stage.featured;
  const onStage = f.mode === "closed" ? null : f.row.round.address;
  const cadence = play.feed.cadenceSecs;
  // The board is newest first; the rounds still to start read soonest first. The round on stage is always listed: past
  // the first few (free calls before the next market), it takes the last place, after a marker of how many it skips.
  const upcoming = view.board.filter((r) => r.round.windowStart > now).reverse();
  const at = upcoming.findIndex((r) => r.round.address === onStage);
  const skipped = at >= NEXT ? at - (NEXT - 1) : 0;
  const next = skipped > 0 ? [...upcoming.slice(0, NEXT - 1), upcoming[at]!] : upcoming.slice(0, NEXT);
  const counted = view.board.filter((r) => r.round.windowStart <= now).slice(0, COUNTED);
  return (
    <Panel title="Round board">
      <section aria-labelledby="board-next" className="grid gap-1">
        <Cap className="px-2">
          <span id="board-next">Next up</span>
        </Cap>
        {next.length === 0 ? (
          <p className="px-2 py-1 text-[13px] font-semibold text-dim">No rounds scheduled.</p>
        ) : (
          <ol className="grid gap-0.5 text-[13px]">
            {next.map((r, i) => (
              <li key={r.round.address} className="grid gap-0.5">
                {skipped > 0 && i === next.length - 1 && (
                  <span className="flex items-center gap-2 px-2 py-1 text-[10px] font-extrabold uppercase tracking-[0.16em] text-dim before:h-px before:flex-1 before:bg-deck-line after:h-px after:flex-1 after:bg-deck-line">
                    {skipped} more
                  </span>
                )}
                <Row row={r} play={play} current={r.round.address === onStage} />
              </li>
            ))}
          </ol>
        )}
      </section>
      <section aria-labelledby="board-counted" className="grid gap-1 border-t-2 border-dashed border-deck-line pt-3">
        <Cap className="flex items-center justify-between gap-2 px-2">
          <span id="board-counted">Played</span>
          <span className="normal-case tracking-normal">tap for the receipt</span>
        </Cap>
        {counted.length === 0 ? (
          <p className="px-2 py-1 text-[13px] font-semibold text-dim">Nothing counted yet.</p>
        ) : (
          <ol className="grid gap-0.5 text-[13px]">
            {counted.map((r, i) => {
              const before = counted[i - 1];
              // A gap wider than the rhythm (with room for one missed slot) is the camera's off hours.
              const gap = before !== undefined && before.round.windowStart - r.round.windowStart > cadence * 2;
              return (
                <li key={r.round.address} className="grid gap-0.5">
                  {gap && (
                    <span
                      aria-hidden
                      className="flex items-center gap-2 px-2 py-1 text-[10px] font-extrabold uppercase tracking-[0.16em] text-dim before:h-px before:flex-1 before:bg-deck-line after:h-px after:flex-1 after:bg-deck-line"
                    >
                      off hours
                    </span>
                  )}
                  <Row row={r} play={play} current={r.round.address === onStage} receipt />
                </li>
              );
            })}
          </ol>
        )}
      </section>
      <p className="mt-auto text-[11px] leading-relaxed text-dim">
        Times in {cab.zoneLabel}. A round every {cadence / 60} minutes in the camera's hours. A round gets a market once
        the camera has a day of counts for that hour and few rounds void; until then it's a free call.
      </p>
    </Panel>
  );
}

/** One round: its minute on the segment display, what it is, and its state; a counted one opens its receipt. */
function Row({ row, play, current, receipt }: { row: BoardRow; play: Play; current: boolean; receipt?: boolean }) {
  const { round, market, stage } = row;
  const l = boardLabel(stage, market);
  const body = (
    <>
      <Segment
        value={clock(round.windowStart, play.cab.timeZone)}
        kind={7}
        className="text-[12px]"
        tone={current ? "ink" : "amber"}
      />
      <span className="font-bold">{l.what}</span>
      <span
        className={cx(
          "flex items-center gap-1 text-right text-[12px] font-extrabold tracking-[0.06em]",
          current ? "text-ink" : toneClass[l.tone],
        )}
      >
        {l.status}
        {receipt && (
          <ArrowRight
            aria-hidden
            className="size-3 opacity-0 transition-opacity group-hover:opacity-100"
            strokeWidth={3}
          />
        )}
      </span>
    </>
  );
  const cls = cx(
    "group grid grid-cols-[58px_1fr_auto] items-center gap-2 rounded-lg px-2 py-[7px]",
    current && "bg-amber text-ink",
  );
  if (!receipt) return <div className={cls}>{body}</div>;
  return (
    <Link
      to="/round/$address"
      params={{ address: round.address }}
      aria-label={`Receipt for the ${clock(round.windowStart, play.cab.timeZone)} round: ${l.what}${l.status ? `, ${l.status.toLowerCase()}` : ""}`}
      className={cx(cls, !current && "hover:bg-deck-2")}
    >
      {body}
    </Link>
  );
}
