// The play screen's CRT, all about the one round on stage: the live feed alone on the glass, the round's state on
// the top rail, and the cabinet's segment display on the bottom rail: when bets close, the minute playing (seconds
// left, your own tap count), the verifiers sealing and opening their counts, and the payout moment.
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, type ReactNode } from "react";
import type { Market } from "@/lib/api/types";
import type { Position } from "@/lib/game/feature";
import { fmtUsdc } from "@/lib/game/money";
import { voidReason, type Stage } from "@/lib/game/stage";
import { clock, countdown, firstRound } from "@/lib/game/time";
import { calledIt, callRecord, type Call } from "@/lib/game/calls";
import { markSeen, tap, useMyRound, useMyRounds } from "@/lib/play/calls";
import { useCollect } from "@/lib/play/useCollect";
import { notify } from "@/lib/notice";
import { ticketOf, type Side } from "@/lib/game/ticket";
import { play as sound } from "@/lib/sound";
import { Crt, RailChip } from "@/ui/Crt";
import { HowTo, useHowToShown } from "./HowTo";
import { stageLine } from "./Question";
import { FeedVideo } from "@/ui/FeedVideo";
import { sceneOf } from "@/ui/scenes";
import { Countdown } from "@/ui/Countdown";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";
import type { Play } from "./usePlay";

export function CabScreen({ play }: { play: Play }) {
  const { view, cab, feed } = play;
  const { featured: f, stage } = play.stage;
  const youtube = feed.source.platform === "youtube" ? feed.source.id : null;
  return (
    <Crt
      line={play.line}
      lineAt={cab.lineAt}
      scene={sceneOf(feed.name)}
      counting={stage?.kind === "live"}
      asleep={!view.open}
      // The rail says two things: whether rounds are running now, and what the round on stage is for you. The minute's
      // time is the question's (under the CRT), and the countdown is the display's (below the picture): once each.
      top={
        <>
          {/* On a phone the rail holds one chip beside the switch: what the round is for you, when there is one. */}
          {view.open ? (
            <RailChip tone="live" className={f.mode === "closed" ? "" : "max-sm:hidden"}>
              LIVE
            </RailChip>
          ) : (
            <RailChip className={f.mode === "closed" ? "" : "max-sm:hidden"}>OFF HOURS</RailChip>
          )}
          {f.mode === "bet" &&
            (f.position ? <RailChip tone="busy">YOU'RE IN</RailChip> : <RailChip tone="open">TRADING OPEN</RailChip>)}
          {f.mode === "journey" && <RailChip tone="busy">YOUR ROUND</RailChip>}
          {f.mode === "called" && <RailChip tone="busy">YOUR CALL</RailChip>}
          {f.mode === "call" && <RailChip>FREE CALL</RailChip>}
        </>
      }
      bottom={<Display play={play} stage={stage} />}
    >
      {youtube && <FeedVideo youtubeId={youtube} title={`${cab.place} live camera`} />}
    </Crt>
  );
}

function Display({ play, stage }: { play: Play; stage: Stage | null }) {
  const { now, view, cab, windowSecs } = play;
  const f = play.stage.featured;
  const row = f.mode === "closed" ? null : f.row;
  const howTo = useHowToShown(row ? row.round.windowStart - now : 0);
  if (f.mode === "closed" || !stage) {
    if (view.nextWindow === null) return <Readout label="CAMERA CLOSED" value={<Status>NO HOURS SCHEDULED</Status>} />;
    return (
      <Readout
        label={firstRound(view.nextWindow, cab, { yours: false })}
        value={<Countdown secs={view.nextWindow - now} className="text-3xl sm:text-4xl" />}
        side={<span className="block max-w-[30ch]">Rounds run in {cab.city || "the camera's"} evening hours.</span>}
      />
    );
  }
  const start = f.row.round.windowStart;
  // Rounds still to start before the one on stage, none with a market (else that one would be on stage).
  const freeFirst = view.board.filter((r) => r.round.windowStart > now && r.round.windowStart < start).length;
  if ((f.mode === "bet" || f.mode === "call") && howTo)
    return <HowTo now={now} startsAt={start} line={stageLine(play)} free={f.mode === "call"} />;
  if (f.mode === "bet" || f.mode === "call")
    return (
      <Readout
        label={f.mode === "bet" ? "TRADING CLOSES IN" : "NEXT ROUND IN"}
        value={<Countdown secs={start - now} className="text-4xl sm:text-5xl" />}
        side={
          f.mode === "bet" && f.position ? (
            <span>
              you're in · <b className="text-amber">{sideName(ticketOf(f.position, f.row.market).side)}</b>
            </span>
          ) : f.mode === "bet" && freeFirst > 0 ? (
            // The next market is not the next round: the rounds before it are free calls (their hour has no market).
            <span className="block max-w-[30ch]">
              the next market · {freeFirst === 1 ? "1 free call" : `${freeFirst} free calls`} before it
            </span>
          ) : f.mode === "bet" ? (
            <span>pick YES or NO on the deck</span>
          ) : (
            // Not a market opening: this round has none, and the countdown is only to its minute.
            <span>free call · no market on this round</span>
          )
        }
      />
    );
  // The player's own round.
  switch (stage.kind) {
    case "live":
      return <Minute round={f.row.round.address} left={stage.endsAt - now} />;
    case "trading":
    case "upcoming":
      return <Readout label="YOUR MINUTE STARTS IN" value={<Countdown secs={start - now} className="text-4xl" />} />;
    case "reading":
      return (
        <Readout
          label="VERIFYING YOUR MINUTE"
          value={<Status>VERIFIERS READING THE VIDEO</Status>}
          side={`seal in ${countdown(stage.commitsFrom - now)}`}
        />
      );
    case "committing":
      return (
        <Readout
          label="VERIFYING YOUR MINUTE"
          value={
            <Seals
              n={stage.commits}
              of={Math.max(stage.quorum, stage.commits)}
              text={`${stage.commits} SEALED · ${stage.quorum} NEEDED`}
            />
          }
          side={`counts open in ${countdown(stage.revealsFrom - now)}`}
        />
      );
    case "revealing":
      return (
        <Readout
          label="VERIFYING YOUR MINUTE"
          value={<Seals n={stage.reveals} of={stage.commits} text={`${stage.reveals} OF ${stage.commits} OPENED`} />}
          side={`result by ${clock(stage.until, cab.timeZone)}`}
        />
      );
    case "settling":
      return <Readout label="VERIFYING YOUR MINUTE" value={<Status>PAYING OUT ON CHAIN</Status>} side="any second" />;
    case "final":
      return f.mode === "journey" ? (
        <Payout round={f.row.round.address} stage={stage} market={f.market} position={f.position} />
      ) : (
        <CallResult round={f.row.round.address} call={f.call} value={stage.value} />
      );
    case "void":
      if (f.mode === "called")
        return (
          <Readout
            tone="red"
            label="YOUR CALL · ROUND VOID"
            value={<Status>{voidReason(stage.reason).headline}</Status>}
            side="a void round doesn't count for or against your streak"
          />
        );
      return (
        <Readout
          tone="red"
          label="YOUR MINUTE · ROUND VOID"
          value={<Status>{voidReason(stage.reason).headline}</Status>}
          side={
            stage.roll && "to" in stage.roll
              ? `your position rolls to ${clock(stage.roll.to, cab.timeZone)}`
              : "the market paid NO"
          }
        />
      );
  }
}

const sideName = (side: Side | null) => (side === null ? "SOLD" : side.toUpperCase());

/** The payout moment: a jackpot for a win (with COLLECT right there), a quiet miss otherwise. Its sound plays once. */
function Payout({
  round,
  stage,
  market,
  position,
}: {
  round: string;
  stage: Extract<Stage, { kind: "final" }>;
  market: Market;
  position: Position;
}) {
  const mine = useMyRound(round);
  const { collect, busy } = useCollect();
  const ticket = ticketOf(position, market);
  const winning = ticket.state.kind === "won" ? ticket.state.pays : 0n;
  const profit = BigInt(position.profit);
  const won = ticket.state.kind === "won" || ticket.state.kind === "collected";
  useEffect(() => {
    const moment = won ? "win" : "miss";
    if (mine.seen === moment) return;
    sound(won ? "win" : "lose");
    // Said on the ticker too (a polite live region): the result reaches a player who doesn't hear or see the CRT.
    notify(
      won ? "ok" : "info",
      won ? "You win" : "Not this time",
      `verified count ${stage.value} · ${fmtUsdc(profit, { sign: true })} mUSDC`,
    );
    markSeen(round, moment);
  }, [won, mine.seen, round, stage.value, profit]);
  const result = stage.result
    ? `${stage.value} · ${stage.result.outcome === "yes" ? "OVER" : "UNDER"} ${stage.result.threshold}`
    : String(stage.value);
  if (!won)
    return (
      <Readout
        label={`VERIFIED COUNT ${result}`}
        value={<Status>NOT THIS TIME</Status>}
        side={
          <span className="flex flex-wrap items-center justify-end gap-3">
            <span>
              you held {sideName(ticket.side)} · {fmtUsdc(profit, { sign: true })}
            </span>
            <ProofKey round={round} />
          </span>
        }
      />
    );
  return (
    <div className="-m-1 animate-[jackpot_1.2s_var(--ease-out-quart)_3] rounded-lg p-1 motion-reduce:animate-none">
      <Readout
        label={`YOU WIN · VERIFIED COUNT ${result}`}
        value={<Segment value={fmtUsdc(profit, { sign: true })} tone="green" className="text-5xl" />}
        side={
          <span className="flex flex-wrap items-center justify-end gap-3">
            {winning > 0n ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void collect([{ market, pays: winning }])}
                className="rounded-xl border-[3px] border-ink bg-amber px-4 py-2 font-display text-xl font-black tracking-[0.06em] text-ink shadow-[0_5px_0_var(--color-deck-2)] active:translate-y-1 active:shadow-none disabled:opacity-60"
              >
                {busy ? "COLLECTING…" : `COLLECT ${fmtUsdc(winning)}`}
              </button>
            ) : (
              <span>collected</span>
            )}
            <Link
              to="/win/$market"
              params={{ market: market.address }}
              className="rounded-xl border-[3px] border-deck-line px-3 py-2 font-display text-lg font-black tracking-[0.06em] text-lit hover:border-amber"
            >
              SHARE WIN
            </Link>
            <ProofKey round={round} />
          </span>
        }
      />
    </div>
  );
}

/** A free call's moment: called it or not, against the verified count. Its sound plays once. */
function CallResult({ round, call, value }: { round: string; call: Call; value: number }) {
  const mine = useMyRound(round);
  const record = callRecord(useMyRounds());
  const won = calledIt(call, value);
  useEffect(() => {
    const moment = won ? "win" : "miss";
    if (mine.seen === moment) return;
    sound(won ? "win" : "lose");
    notify(won ? "ok" : "info", won ? "You called it" : "Not this time", `verified count ${value}`);
    markSeen(round, moment);
  }, [won, mine.seen, round, value]);
  const called = call.side === "over" ? `OVER ${call.line}` : `${call.line} OR FEWER`;
  return won ? (
    <div className="-m-1 animate-[jackpot_1.2s_var(--ease-out-quart)_3] rounded-lg p-1 motion-reduce:animate-none">
      <Readout
        label={`YOU CALLED IT · VERIFIED COUNT ${value} · ${called}`}
        value={<Segment value={String(record.streak)} width={2} tone="green" className="text-5xl" />}
        side={
          <span className="flex flex-wrap items-center justify-end gap-3">
            <span>
              streak {record.streak} · best {record.best}
            </span>
            <ProofKey round={round} />
          </span>
        }
      />
    </div>
  ) : (
    <Readout
      label={`VERIFIED COUNT ${value}`}
      value={<Status>NOT THIS TIME</Status>}
      side={
        <span className="flex flex-wrap items-center justify-end gap-3">
          <span>
            you called {called} · best streak {record.best}
          </span>
          <ProofKey round={round} />
        </span>
      }
    />
  );
}

/** The round's receipt, one press from its result: who counted, what each sealed and opened, the median. */
function ProofKey({ round }: { round: string }) {
  return (
    <Link
      to="/round/$address"
      params={{ address: round }}
      className="rounded-xl border-[3px] border-deck-line px-3 py-2 font-display text-lg font-black tracking-[0.06em] text-lit hover:border-amber"
    >
      RECEIPT
    </Link>
  );
}

/** The counted minute: seconds left, and a tap counter for the player's own count. */
function Minute({ round, left }: { round: string; left: number }) {
  const mine = useMyRound(round);
  const last = useRef(left);
  useEffect(() => {
    if (left !== last.current && left <= 10 && left > 0) sound("tick");
    last.current = left;
  }, [left]);
  return (
    <Readout
      label="YOUR MINUTE IS PLAYING · SECONDS LEFT"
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
          <span className="block text-[10px] font-extrabold tracking-[0.16em]">YOUR COUNT · TAP EACH VEHICLE</span>
          <Segment value={String(mine.taps ?? 0)} width={3} tone="ink" className="text-3xl" />
        </button>
      }
    />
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

const Status = ({ children }: { children: ReactNode }) => (
  <span className="font-display text-xl font-black tracking-[0.08em] text-marquee sm:text-2xl">{children}</span>
);

/**
 * Sealed (or opened) counts as lamps, lit for each verifier that has acted, and said in words: sealing counts toward
 * the quorum the round needs; opening counts toward the seals made.
 */
function Seals({ n, of, text }: { n: number; of: number; text: string }) {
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
      <Status>{text}</Status>
    </span>
  );
}
