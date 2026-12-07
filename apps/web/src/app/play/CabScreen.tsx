// The CRT: the live feed with the verifiers' counting line, and a heads-up display that follows the round in focus.
// The centre of the glass stays clear for the video except at the two moments that own it: the counted minute and
// the result.
import { useEffect, useRef } from "react";
import { tap, useMyRound } from "@/lib/play/calls";
import { clock, countdown } from "@/lib/game/time";
import { play as sound } from "@/lib/sound";
import { Crt, CrtLayer } from "@/ui/Crt";
import { FeedVideo } from "@/ui/FeedVideo";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";
import type { Play } from "./usePlay";

const PILL: Record<"live" | "open" | "busy" | "plain", string> = {
  live: "bg-ink/85 text-led-red",
  open: "bg-led-green text-ink",
  busy: "bg-amber text-ink",
  plain: "bg-ink/85 text-lit",
};
const Pill = ({ children, tone = "plain" }: { children: React.ReactNode; tone?: keyof typeof PILL }) => (
  <span className={cx("rounded-lg px-2.5 py-1.5 text-[11px] font-extrabold tracking-[0.12em] sm:text-xs", PILL[tone])}>
    {children}
  </span>
);

export function CabScreen({ play }: { play: Play }) {
  const { view, now, cab, focusStage, feed } = play;
  const youtube = feed.source.platform === "youtube" ? feed.source.id : null;
  const asleep = !view.open && focusStage?.kind !== "live";
  return (
    <Crt dim={asleep}>
      {youtube && <FeedVideo youtubeId={youtube} line={play.line} title={`${cab.place} live camera`} />}
      <CrtLayer>
        <div className="absolute left-3 top-3 flex flex-wrap gap-2 sm:left-5 sm:top-4">
          {view.open ? <Pill tone="live">● LIVE</Pill> : <Pill>ASLEEP</Pill>}
          {focusStage?.kind === "live" ? (
            <Pill tone="busy">THE MINUTE IS PLAYING</Pill>
          ) : view.trade ? (
            <Pill tone="open">MARKET OPEN</Pill>
          ) : null}
        </div>
        {view.trade && focusStage?.kind !== "live" && (
          <div className="absolute right-5 top-4 hidden rounded-[10px] bg-ink/85 px-3 py-2 text-right sm:block">
            <Segment value={clock(view.trade.stage.startsAt, cab.timeZone, true)} className="text-xl sm:text-[28px]" />
            <span className="mt-1 block text-[10px] font-extrabold tracking-[0.16em] text-lit">
              WINDOW STARTS · {cab.zoneLabel}
            </span>
          </div>
        )}
        {asleep ? (
          <Asleep play={play} />
        ) : focusStage?.kind === "live" ? (
          <Minute play={play} />
        ) : (
          <Verdict play={play} />
        )}
      </CrtLayer>
    </Crt>
  );
}

/** Off hours: the cabinet sleeps until its next operating window. */
function Asleep({ play }: { play: Play }) {
  const { view, now, cab } = play;
  if (view.nextWindow === null) return null;
  return (
    <div className="absolute inset-0 grid place-content-center gap-2 bg-ink/70 text-center">
      <Segment value={`OPENS ${clock(view.nextWindow, cab.timeZone)}`} kind={14} className="text-lg sm:text-2xl" />
      <Segment value={countdown(view.nextWindow - now)} className="text-5xl sm:text-7xl" />
      <p className="mx-auto max-w-[36ch] text-xs font-bold text-lit sm:text-sm">
        This camera plays during {cab.city || "its"} evening hours. Your tickets and the high scores are open meanwhile.
      </p>
    </div>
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
    <div className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-4 bg-gradient-to-t from-ink/80 to-transparent px-4 pb-4 pt-16 sm:px-6">
      <div>
        <span className="block text-[10px] font-extrabold tracking-[0.16em] text-lit">SECONDS LEFT</span>
        <Segment value={`:${String(Math.max(0, left)).padStart(2, "0")}`} className="text-5xl sm:text-7xl" />
      </div>
      <button
        type="button"
        onClick={() => {
          tap(round);
          sound("press");
        }}
        className="rounded-2xl border-4 border-ink bg-marquee px-4 py-2 text-center text-ink shadow-[0_6px_0_var(--color-ink)] active:translate-y-1 active:shadow-[0_2px_0_var(--color-ink)]"
      >
        <span className="block text-[10px] font-extrabold tracking-[0.16em]">YOUR COUNT · TAP EACH CAR</span>
        <Segment value={String(mine.taps ?? 0)} width={3} tone="ink" className="text-4xl" />
      </button>
    </div>
  );
}

/** After the minute: the verifiers' progress, then the result, along the bottom of the glass. */
function Verdict({ play }: { play: Play }) {
  const { focusStage, now, view, cab, focusDetail } = play;
  const focus = view.focus;
  const mine = useMyRound(focus?.round.address);
  if (!focus || !focusStage) return null;
  const minute = `${clock(focus.round.windowStart, cab.timeZone)} MINUTE`;
  const finalizedAt = focusDetail?.address === focus.round.address ? focusDetail.transactions.finalized?.at : undefined;
  const fresh = finalizedAt !== undefined && finalizedAt !== null && now - finalizedAt < 180;

  let body: React.ReactNode = null;
  switch (focusStage.kind) {
    case "reading":
      body = (
        <Line
          left={minute}
          mid="VERIFIERS READING THE VIDEO"
          right={`seal in ${countdown(focusStage.commitsFrom - now)}`}
        />
      );
      break;
    case "committing":
      body = (
        <Line
          left={minute}
          mid={<Seals n={focusStage.commits} of={3} what="SEALED" />}
          right={`reveal in ${countdown(focusStage.revealsFrom - now)}`}
        />
      );
      break;
    case "revealing":
      body = (
        <Line
          left={minute}
          mid={<Seals n={focusStage.reveals} of={focusStage.commits} what="OPENED" />}
          right={`result by ${clock(focusStage.until, cab.timeZone)}`}
        />
      );
      break;
    case "settling":
      body = <Line left={minute} mid="SETTLING ON CHAIN" right="any second" />;
      break;
    case "final":
      if (fresh)
        return (
          <div className="absolute inset-0 grid place-content-center gap-1 bg-[radial-gradient(circle,oklch(0.83_0.17_75/0.25),oklch(0.1_0.01_50/0.7)_70%)] text-center">
            <span className="text-xs font-extrabold tracking-[0.2em] text-lit">{minute} · VERIFIED COUNT</span>
            <Segment value={String(focusStage.value)} className="text-7xl sm:text-8xl" />
            {focusStage.result && (
              <span className="font-display text-3xl font-black tracking-[0.06em] text-marquee">
                {focusStage.result.outcome === "yes" ? "OVER" : "UNDER"} {focusStage.result.threshold}
              </span>
            )}
            {mine.taps !== undefined && <span className="text-sm font-bold text-lit">You counted {mine.taps}.</span>}
          </div>
        );
      body = (
        <Line
          left={minute}
          mid={`${focusStage.value} CARS${focusStage.result ? ` · ${focusStage.result.outcome === "yes" ? "OVER" : "UNDER"}` : ""}`}
          right="verified"
        />
      );
      break;
    case "void":
      body = (
        <Line
          left={minute}
          mid="ROUND VOID"
          right={
            focusStage.roll && "to" in focusStage.roll
              ? `market rolls to ${clock(focusStage.roll.to, cab.timeZone)}`
              : "no count"
          }
        />
      );
      break;
    default:
      return null;
  }
  return (
    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-ink/85 to-transparent px-4 pb-3 pt-10 sm:px-6">
      {body}
    </div>
  );
}

function Line({ left, mid, right }: { left: string; mid: React.ReactNode; right: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[11px] font-extrabold tracking-[0.14em] text-lit sm:text-xs">
      <span className="text-amber">{left}</span>
      <span className="text-marquee">{mid}</span>
      <span className="text-dim">{right}</span>
    </div>
  );
}

/** Sealed (or opened) counts as lamps: lit for each verifier that has acted. */
function Seals({ n, of, what }: { n: number; of: number; what: string }) {
  return (
    <span className="inline-flex items-center gap-2">
      {Array.from({ length: of }, (_, i) => (
        <span
          key={i}
          aria-hidden
          className={cx(
            "size-3 rounded-full border-2 border-amber",
            i < n && "bg-amber shadow-[0_0_8px_var(--color-amber)]",
          )}
        />
      ))}
      <span>
        {n}/{of} {what}
      </span>
    </span>
  );
}
