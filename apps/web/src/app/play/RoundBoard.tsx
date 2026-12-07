// The round board: every 15-minute round, upcoming at the top, with what it is doing now.
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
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

export function RoundBoard({ play }: { play: Play }) {
  const { view, now, cab } = play;
  const rows = view.board.slice(0, 9);
  const f = play.stage.featured;
  const onStage = f.mode === "closed" ? null : f.row.round.address;
  // The round that ran last, other than the one on stage: what the verifiers are doing with it, and its receipt.
  const last = view.board.find((r) => r.round.windowStart <= now && r.round.address !== onStage);
  const lastLabel = last ? boardLabel(last.stage, last.market) : null;
  return (
    <Panel title="Round board">
      {last && lastLabel && (
        <Link
          to="/round/$address"
          params={{ address: last.round.address }}
          className="block rounded-xl border-2 border-deck-line bg-glass px-3.5 py-3 hover:border-amber"
        >
          <Cap className="block">Last round · {clock(last.round.windowStart, cab.timeZone)}</Cap>
          <span className="mt-1 flex items-baseline justify-between gap-2">
            <span className="font-display text-xl font-black tracking-[0.04em] text-marquee">{lastLabel.what}</span>
            <span className={cx("text-xs font-extrabold tracking-[0.08em]", toneClass[lastLabel.tone])}>
              {lastLabel.status}
            </span>
          </span>
          <span className="mt-1 inline-flex items-center gap-1 text-[11px] font-extrabold tracking-[0.12em] text-amber">
            RECEIPT <ArrowRight size={12} strokeWidth={3} aria-hidden />
          </span>
        </Link>
      )}
      <ol className="grid gap-0.5 text-[13px]">
        {rows.map(({ round, market, stage }) => {
          const l = boardLabel(stage, market);
          const current = onStage === round.address;
          const started = round.windowStart <= now;
          const body = (
            <>
              <Segment
                value={clock(round.windowStart, cab.timeZone)}
                kind={7}
                className="text-[12px]"
                tone={current ? "ink" : "amber"}
              />
              <span className="font-bold">{l.what}</span>
              <span
                className={cx(
                  "text-right text-[12px] font-extrabold tracking-[0.06em]",
                  current ? "text-ink" : toneClass[l.tone],
                )}
              >
                {l.status}
              </span>
            </>
          );
          const row = cx(
            "grid grid-cols-[58px_1fr_auto] items-center gap-2 rounded-lg px-2 py-[7px]",
            current && "bg-amber text-ink",
            !current && round.windowStart < now - 60 && "text-dim",
          );
          return (
            <li key={round.address}>
              {started ? (
                <Link to="/round/$address" params={{ address: round.address }} className={cx(row, "hover:bg-deck-2")}>
                  {body}
                </Link>
              ) : (
                <div className={row}>{body}</div>
              )}
            </li>
          );
        })}
      </ol>
      <p className="mt-auto text-[11px] leading-relaxed text-dim">
        Times in {cab.zoneLabel}. A round counts every {play.feed.cadenceSecs / 60} minutes, and each gets a market once
        the camera has a day of counts for that hour; until then, rounds are free calls.
      </p>
    </Panel>
  );
}
