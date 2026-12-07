// The play screen's CRT: the live feed alone on the glass, the round's status on the top rail, and the cabinet's
// segment display on the bottom rail following the round in focus: the minute playing (seconds left, your own tap
// count), the verifiers sealing and opening their counts, the verified result, or the hours until the cab wakes.
import { useEffect, useRef, type ReactNode } from "react";
import { tap, useMyRound } from "@/lib/play/calls";
import { clock, countdown } from "@/lib/game/time";
import { play as sound } from "@/lib/sound";
import { Crt, RailChip } from "@/ui/Crt";
import { FeedVideo } from "@/ui/FeedVideo";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";
import type { Play } from "./usePlay";

export function CabScreen({ play }: { play: Play }) {
  const { view, cab, focusStage, feed } = play;
  const youtube = feed.source.platform === "youtube" ? feed.source.id : null;
  const live = focusStage?.kind === "live";
  const asleep = !view.open && !live;
  return (
    <Crt
      line={play.line}
      top={
        <>
          {view.open ? <RailChip tone="live">● LIVE</RailChip> : <RailChip>ASLEEP</RailChip>}
          {live ? (
            <RailChip tone="busy">THE MINUTE IS PLAYING</RailChip>
          ) : view.trade ? (
            <RailChip tone="open">MARKET OPEN</RailChip>
          ) : null}
          {view.trade && !live && (
            <span className="ml-auto flex items-baseline gap-2">
              <span className="hidden text-[10px] font-extrabold tracking-[0.16em] text-dim sm:inline">
                WINDOW · {cab.zoneLabel}
              </span>
              <Segment value={clock(view.trade.stage.startsAt, cab.timeZone, true)} className="text-lg sm:text-xl" />
            </span>
          )}
        </>
      }
      bottom={asleep ? <Asleep play={play} /> : live ? <Minute play={play} /> : <Verdict play={play} />}
    >
      {youtube && <FeedVideo youtubeId={youtube} title={`${cab.place} live camera`} />}
    </Crt>
  );
}

/** One row of the segment display: a label, the readout, and what comes next. */
function Readout({ label, value, side, tone }: { label: string; value: ReactNode; side?: ReactNode; tone?: "red" }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
      <div className="min-w-0">
        <span
          className={cx(
            "block text-[10px] font-extrabold tracking-[0.16em]",
            tone === "red" ? "text-led-red" : "text-dim",
          )}
        >
          {label}
        </span>
        <div className="mt-0.5">{value}</div>
      </div>
      {side && (
        <div className="text-right text-[11px] font-extrabold tracking-[0.12em] text-lit sm:text-xs">{side}</div>
      )}
    </div>
  );
}

/** Off hours: the cabinet sleeps until its next operating window. */
function Asleep({ play }: { play: Play }) {
  const { view, now, cab } = play;
  if (view.nextWindow === null) return <Readout label="CAB CLOSED" value={<Status>NO HOURS SCHEDULED</Status>} />;
  return (
    <Readout
      label={`OPENS ${clock(view.nextWindow, cab.timeZone)} ${cab.zoneLabel}`}
      value={<Segment value={countdown(view.nextWindow - now)} className="text-3xl sm:text-4xl" />}
      side={<span className="block max-w-[30ch]">This camera plays during {cab.city || "its"} evening hours.</span>}
    />
  );
}

/** The counted minute: seconds left, and a tap counter for the player's own count. */
function Minute({ play }: { play: Play }) {
  const { focusStage, now, view } = play;
  const round = view.focus!.round.address;
  const mine = useMyRound(round);
  const left = focusStage?.kind === "live" ? focusStage.endsAt - now : 0;
  const last = useRef(left);
  useEffect(() => {
    if (left !== last.current && left <= 10 && left > 0) sound("tick");
    last.current = left;
  }, [left]);
  return (
    <Readout
      label="SECONDS LEFT"
      value={<Segment value={`:${String(Math.max(0, left)).padStart(2, "0")}`} className="text-4xl sm:text-5xl" />}
      side={
        <button
          type="button"
          onClick={() => {
            tap(round);
            sound("press");
          }}
          className="rounded-xl border-[3px] border-ink bg-marquee px-4 py-1.5 text-center text-ink shadow-[0_5px_0_var(--color-deck-2)] active:translate-y-1 active:shadow-none"
        >
          <span className="block text-[10px] font-extrabold tracking-[0.16em]">YOUR COUNT · TAP EACH CAR</span>
          <Segment value={String(mine.taps ?? 0)} width={3} tone="ink" className="text-3xl" />
        </button>
      }
    />
  );
}

/** After the minute: the verifiers' progress, then the verified count. */
function Verdict({ play }: { play: Play }) {
  const { focusStage, now, view, cab, focusDetail } = play;
  const focus = view.focus;
  const mine = useMyRound(focus?.round.address);
  if (!focus || !focusStage) return null;
  const minute = `${clock(focus.round.windowStart, cab.timeZone)} MINUTE`;
  const finalizedAt = focusDetail?.address === focus.round.address ? focusDetail.transactions.finalized?.at : undefined;
  const fresh = finalizedAt !== undefined && finalizedAt !== null && now - finalizedAt < 180;
  switch (focusStage.kind) {
    case "reading":
      return (
        <Readout
          label={minute}
          value={<Status>VERIFIERS READING THE VIDEO</Status>}
          side={`seal in ${countdown(focusStage.commitsFrom - now)}`}
        />
      );
    case "committing":
      return (
        <Readout
          label={minute}
          value={<Seals n={focusStage.commits} of={Math.max(focusStage.quorum, focusStage.commits)} what="SEALED" />}
          side={`reveal in ${countdown(focusStage.revealsFrom - now)}`}
        />
      );
    case "revealing":
      return (
        <Readout
          label={minute}
          value={<Seals n={focusStage.reveals} of={focusStage.commits} what="OPENED" />}
          side={`result by ${clock(focusStage.until, cab.timeZone)}`}
        />
      );
    case "settling":
      return <Readout label={minute} value={<Status>SETTLING ON CHAIN</Status>} side="any second" />;
    case "final":
      return (
        <Readout
          label={`${minute} · VERIFIED COUNT`}
          value={
            <span className="flex items-baseline gap-3">
              <Segment value={String(focusStage.value)} className={fresh ? "text-5xl" : "text-3xl"} />
              {focusStage.result && (
                <span className="font-display text-2xl font-black tracking-[0.06em] text-marquee">
                  {focusStage.result.outcome === "yes" ? "OVER" : "UNDER"} {focusStage.result.threshold}
                </span>
              )}
            </span>
          }
          side={mine.taps !== undefined ? `you counted ${mine.taps}` : "verified on chain"}
        />
      );
    case "void":
      return (
        <Readout
          tone="red"
          label={`${minute} · ROUND VOID`}
          value={<Status>NO COUNT</Status>}
          side={
            focusStage.roll && "to" in focusStage.roll
              ? `market rolls to ${clock(focusStage.roll.to, cab.timeZone)}`
              : "no market on it"
          }
        />
      );
    default:
      return null;
  }
}

const Status = ({ children }: { children: ReactNode }) => (
  <span className="font-display text-xl font-black tracking-[0.08em] text-marquee sm:text-2xl">{children}</span>
);

/** Sealed (or opened) counts as lamps: lit for each verifier that has acted. */
function Seals({ n, of, what }: { n: number; of: number; what: string }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      {Array.from({ length: of }, (_, i) => (
        <span
          key={i}
          aria-hidden
          className={cx(
            "size-3.5 rounded-full border-2 border-amber",
            i < n && "bg-amber shadow-[0_0_8px_var(--color-amber)]",
          )}
        />
      ))}
      <Status>
        {n}/{of} {what}
      </Status>
    </span>
  );
}
