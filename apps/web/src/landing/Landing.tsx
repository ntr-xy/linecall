// The landing page: the cabinet in attract mode. First viewport: lit marquee, the live camera on the CRT, the pitch
// on the bezel, the leaderboard, and the control deck whose YES and NO open the app with that side chosen and whose PRESS
// START opens it plain. Then how a round plays, the proof (a real round's receipt), tonight's numbers, the service
// panel for developers and judges, and the fine print.
import { useQuery } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { BRAND } from "@/lib/brand";
import { cabTitle } from "@/lib/cabs";
import { APP_URL, DATA_SOURCE } from "@/lib/env";
import { cents, fmtUsdc } from "@/lib/game/money";
import { clock, countdown } from "@/lib/game/time";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { useCab, type CabState } from "@/lib/data/useCab";
import type { BoardRow } from "@/lib/game/cab";
import type { Stage } from "@/lib/game/stage";
import { Crt, RailChip } from "@/ui/Crt";
import { FeedVideo } from "@/ui/FeedVideo";
import { Price } from "@/ui/Price";
import { Segment } from "@/ui/Segment";
import { Wordmark } from "@/ui/Wordmark";
import { cx } from "@/ui/cx";
import { Receipt } from "@/app/proof/Receipt";
import { boardName } from "@/lib/game/names";
import { ServiceMode } from "./ServiceMode";

type Side = "yes" | "no";

/** The app's cab for a feed, with the side chosen here when there is one (the cab route reads `side`: yes | no). */
const cabLink = (feed: string, side?: Side): string =>
  `${APP_URL}/cab/${encodeURIComponent(feed)}${side ? `?side=${side}` : ""}`;

/** A round the verifiers counted and the program settled. */
type Counted = BoardRow & { stage: Extract<Stage, { kind: "final" }> };
const lastCounted = (cab: CabState | null): Counted | null =>
  cab?.view.board.find((r): r is Counted => r.stage.kind === "final") ?? null;

export function Landing() {
  const source = useDataSource();
  const feeds = useQuery(q.feeds(source));
  const live = feeds.data?.find((f) => f.status === "active");
  const { cab } = useCab(live?.name);
  const play = live ? cabLink(live.name) : APP_URL;
  // With no live feed there is no cab to choose a side on: YES and NO open the app like PRESS START.
  const pick = (side: Side) => (live ? cabLink(live.name, side) : APP_URL);
  const last = lastCounted(cab);
  return (
    <div className="min-h-dvh">
      <Marquee play={play} cab={cab} />
      <Hero cab={cab} play={play} pick={pick} last={last} />
      <HowToPlay />
      <Proof cab={cab} last={last} />
      {/* One shell band: tonight's numbers, then the service panel. */}
      <div className="shell-bg px-5 py-16 sm:px-8">
        <Numbers />
        <ServiceMode feed={cab?.feed ?? null} round={last?.round ?? null} />
      </div>
      <FinePrint play={play} />
    </div>
  );
}

function Marquee({ play, cab }: { play: string; cab: CabState | null }) {
  return (
    <header className="marquee-lit mx-3 mt-3 flex flex-wrap items-center gap-x-8 gap-y-2 rounded-[14px] border-4 border-ink px-5 py-3 shadow-[0_0_0_6px_oklch(0.25_0.02_50),0_0_60px_oklch(0.95_0.1_95/0.8)] sm:mx-8 lg:mx-[120px] lg:px-7">
      <a href="#top" className="text-5xl sm:text-[64px]" aria-label={`${BRAND.name} home`}>
        <Wordmark />
      </a>
      <nav aria-label="Sections" className="hidden gap-6 text-sm font-extrabold uppercase tracking-[0.08em] md:flex">
        <a href="#how">How it plays</a>
        <a href="#proof">Rerun the count</a>
        <a href={`${APP_URL}/leaderboard`}>Leaderboard</a>
      </nav>
      <div className="ml-auto hidden text-right text-[11px] font-extrabold leading-relaxed tracking-[0.22em] sm:block">
        <span className="block">{cab ? cabTitle(cab.cab) : "CAB 01"}</span>
        <span className="block">VISION ORACLE ON SOLANA</span>
      </div>
      <span className="basis-full font-display text-lg font-black uppercase tracking-[0.04em] sm:hidden">
        {BRAND.tagline}
      </span>
      <a
        href={play}
        className="rounded-[10px] bg-ink px-4 py-2.5 font-display text-lg font-black tracking-[0.08em] text-marquee md:hidden"
      >
        PLAY
      </a>
    </header>
  );
}

function Hero({
  cab,
  play,
  pick,
  last,
}: {
  cab: CabState | null;
  play: string;
  pick: (side: Side) => string;
  last: Counted | null;
}) {
  return (
    <main id="top" className="flex flex-col lg:min-h-[calc(100dvh-7.5rem)]">
      <section className="grid flex-1 items-center gap-8 px-5 pt-8 sm:px-8 lg:grid-cols-[1fr_minmax(0,760px)_1fr] lg:grid-rows-[1fr_auto] lg:gap-x-0 lg:gap-y-8 lg:px-0">
        <div className="order-3 lg:order-none lg:px-9">
          <h1 className="font-display text-[clamp(3.4rem,6.2vw,5.4rem)] font-black uppercase leading-[0.9]">
            Bet the street.
            <span className="block text-marquee [-webkit-text-stroke:3px_var(--color-ink)] [paint-order:stroke_fill] [text-shadow:5px_5px_0_var(--color-ink)]">
              Live.
            </span>
          </h1>
          <p className="mt-5 max-w-[34ch] text-base font-bold leading-relaxed">
            A real street camera in Tokyo. Over or under the line in the next minute? Staked verifiers count it, the
            median pays out on-chain, and anyone can rerun the count.
          </p>
        </div>
        <div className="order-1 lg:order-none">{cab ? <HeroScreen cab={cab} /> : <Crt>{null}</Crt>}</div>
        <aside className="order-4 flex flex-col gap-4 pb-10 lg:order-none lg:px-9 lg:pb-0">
          <Leaderboard />
          {cab && last && <LastRound cab={cab} last={last} />}
        </aside>
        {/* On a phone the deck (and PRESS START) comes right after the screen; on a desktop it is the cabinet's foot,
            flush with the bottom of the viewport. */}
        <div className="order-2 -mx-5 self-end sm:-mx-8 lg:order-none lg:col-span-3 lg:mx-0">
          <Deck cab={cab} play={play} pick={pick} />
        </div>
      </section>
    </main>
  );
}

/** The CRT in attract mode: the live feed, the counting line, and what the cab is doing right now. */
function HeroScreen({ cab }: { cab: CabState }) {
  const { view, now, focusStage } = cab;
  const youtube = cab.feed.source.platform === "youtube" ? cab.feed.source.id : null;
  const live = focusStage?.kind === "live" ? focusStage : null;
  const next = view.trade?.round.windowStart ?? view.nextWindow;
  const label = live
    ? "THE MINUTE IS PLAYING · SECONDS LEFT"
    : view.trade
      ? "TRADING CLOSES IN"
      : view.open
        ? "NEXT MINUTE IN"
        : next !== null
          ? `OPENS ${clock(next, cab.cab.timeZone)} ${cab.cab.zoneLabel}`
          : "CAB CLOSED";
  const value = live
    ? `:${String(Math.max(0, live.endsAt - now)).padStart(2, "0")}`
    : next !== null
      ? countdown(next - now)
      : "--:--";
  return (
    <Crt
      line={cab.line}
      top={
        <>
          {view.open ? <RailChip tone="live">LIVE</RailChip> : <RailChip>ASLEEP</RailChip>}
          {DATA_SOURCE === "mock" && (
            <span className="ml-auto rounded-md bg-amber px-2 py-1 text-[10px] font-extrabold tracking-[0.18em] text-ink">
              SIMULATION · DEMO DATA
            </span>
          )}
        </>
      }
      bottom={
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <div>
            <span className="block text-[10px] font-extrabold tracking-[0.16em] text-dim">{label}</span>
            <Segment value={value} className="text-5xl lg:text-6xl" />
          </div>
          <span className="animate-blink font-seg14 text-lg tracking-[0.24em] text-marquee [text-shadow:0_0_14px_oklch(0.95_0.1_95)] motion-reduce:animate-none sm:text-2xl">
            INSERT COIN
          </span>
        </div>
      }
    >
      {youtube && <FeedVideo youtubeId={youtube} title={`${cab.cab.place} live camera`} />}
    </Crt>
  );
}

function Leaderboard() {
  const source = useDataSource();
  const board = useQuery(q.leaderboard(source));
  const rows = board.data?.slice(0, 4) ?? [];
  return (
    <div className="rounded-2xl border-4 border-ink bg-glass px-5 py-4 shadow-[0_6px_0_var(--color-shell-lo),0_14px_28px_-8px_oklch(0.3_0.12_40/0.5)]">
      <h2 className="font-display text-[22px] font-black tracking-[0.14em] text-marquee">LEADERBOARD</h2>
      <ol className="mt-1 grid gap-1">
        {board.data === undefined ? (
          <li className="text-sm font-semibold text-dim">Loading the board…</li>
        ) : (
          rows.length === 0 && (
            <li className="text-sm font-semibold text-lit">
              Nobody on the board yet. Trade a minute and take the top spot.
            </li>
          )
        )}
        {rows.map((r) => (
          <li key={r.wallet} className="grid grid-cols-[24px_1fr_auto] items-center gap-2.5">
            <Segment value={String(r.rank)} kind={14} className="text-[15px]" />
            <Segment value={boardName(r).text} kind={14} className="text-[15px]" />
            <Segment
              value={fmtUsdc(r.profit, { sign: true }).replace(/\.\d+$/, "")}
              kind={14}
              className="text-[15px]"
            />
          </li>
        ))}
      </ol>
    </div>
  );
}

function LastRound({ cab, last }: { cab: CabState; last: Counted }) {
  return (
    <div className="text-sm font-extrabold leading-snug">
      <b className="block font-display text-[22px] font-black tracking-[0.03em]">NO BOOKIE. THE PROGRAM SETTLES.</b>
      The {clock(last.round.windowStart, cab.cab.timeZone)} minute: verifiers counted {last.stage.value}
      {last.stage.result ? `, ${last.stage.result.outcome === "yes" ? "over" : "under"} won` : ""}, settled by the
      program.
    </div>
  );
}

/** The control deck: today's prices on the two caps, each opening the app with its side chosen, and the coin slot. */
function Deck({ cab, play, pick }: { cab: CabState | null; play: string; pick: (side: Side) => string }) {
  const trade = cab?.view.trade ?? null;
  const yes = trade?.stage.priceBps ?? null;
  return (
    <section
      aria-label="Start playing"
      className="mx-3 grid items-center gap-6 rounded-[28px] border-4 border-ink lg:rounded-b-none lg:rounded-t-[40px] lg:border-b-0 bg-[linear-gradient(180deg,var(--color-deck-2),var(--color-deck)_30%)] grid-cols-2 px-5 py-6 text-lit sm:mx-8 sm:px-6 md:grid-cols-[1fr_1fr_1.4fr] md:py-7 lg:mx-[60px] lg:px-12"
    >
      <DeckButton
        tone="yes"
        cap="YES"
        href={pick("yes")}
        label={trade ? `Over ${trade.market.threshold}` : "Over the line"}
        price={yes}
      />
      <DeckButton
        tone="no"
        cap="NO"
        href={pick("no")}
        label={trade ? `${trade.market.threshold} or less` : "Under the line"}
        price={yes === null ? null : 10_000 - yes}
      />
      <a
        href={play}
        className="group col-span-2 flex items-center gap-4 justify-self-stretch rounded-[14px] md:col-span-1 border-[3px] border-deck-line bg-[oklch(0.2_0.01_50)] px-5 py-4 transition-colors hover:border-amber md:justify-self-end"
      >
        <span
          aria-hidden
          className="h-16 w-3.5 rounded-full bg-ink shadow-[inset_0_0_0_3px_var(--color-led-red),0_0_18px_var(--color-led-red)] transition-shadow group-hover:shadow-[inset_0_0_0_3px_var(--color-amber),0_0_22px_var(--color-amber)]"
        />
        <span>
          <span className="block font-display text-4xl font-black leading-none tracking-[0.04em] text-marquee">
            PRESS START
          </span>
          <span className="mt-1.5 block text-xs font-bold tracking-[0.12em] text-lit/75">
            SOLANA DEVNET · NO SIGNUP
          </span>
        </span>
      </a>
    </section>
  );
}

function DeckButton({
  tone,
  cap,
  href,
  label,
  price,
}: {
  tone: Side;
  cap: string;
  href: string;
  label: string;
  price: number | null;
}) {
  return (
    <a href={href} className="group flex items-center gap-3 md:gap-4">
      <span
        className={cx(
          "grid size-16 shrink-0 place-items-center rounded-full border-4 border-ink font-display text-2xl font-black md:size-24 md:text-3xl shadow-[0_7px_0_oklch(0.12_0.01_50)] transition-transform group-active:translate-y-1.5",
          tone === "yes"
            ? "bg-[radial-gradient(circle_at_35%_30%,var(--color-yes-hi),var(--color-yes)_55%,oklch(0.38_0.17_262))] text-white"
            : "bg-[radial-gradient(circle_at_35%_30%,oklch(1_0_0),var(--color-no)_55%,oklch(0.78_0.03_80))] text-ink",
        )}
      >
        {cap}
      </span>
      <span className="text-sm font-bold">
        {label}
        {price !== null && <Price bps={price} className="text-3xl" />}
      </span>
    </a>
  );
}

const STEPS = [
  {
    title: "Pick a side",
    body: "Over or under the line for the next counted minute. A share pays 1 if you're right; trading closes as the minute starts.",
  },
  {
    title: "Watch the minute",
    body: "Sixty seconds of the street, live. Count along if you like; the amber marks on the screen's edge show the exact line the verifiers count.",
  },
  {
    title: "Verifiers count",
    body: "Staked verifiers each count the same video, seal their number, then reveal it. Nobody sees another's count first.",
  },
  {
    title: "Collect",
    body: "The median settles on-chain and winners collect. If the stream pauses, the round is void and your bet rolls to the next round, 15 minutes later.",
  },
] as const;

function HowToPlay() {
  return (
    <section id="how" className="shell-bg px-5 py-20 sm:px-8">
      <div className="mx-auto max-w-5xl rounded-[18px] border-4 border-ink bg-paper p-8 shadow-[0_10px_0_var(--color-shell-lo),0_24px_40px_-12px_oklch(0.3_0.12_40/0.5)] sm:p-12">
        <h2 className="font-display text-5xl font-black uppercase tracking-[0.06em]">How to play</h2>
        <ol className="mt-8 grid gap-x-10 gap-y-8 md:grid-cols-2">
          {STEPS.map((s, i) => (
            <li key={s.title} className="grid grid-cols-[56px_1fr] gap-4">
              <span className="grid size-14 place-items-center rounded-full border-4 border-ink bg-amber font-display text-3xl font-black">
                {i + 1}
              </span>
              <div>
                <h3 className="font-display text-2xl font-black uppercase tracking-[0.04em]">{s.title}</h3>
                <p className="mt-1 max-w-[46ch] text-[15px] font-semibold leading-relaxed text-ink/80">{s.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function Proof({ cab, last }: { cab: CabState | null; last: Counted | null }) {
  const source = useDataSource();
  const detail = useQuery({ ...q.round(source, last?.round.address ?? ""), enabled: last !== null });
  return (
    <section id="proof" className="bg-ink px-5 py-20 text-lit sm:px-8">
      <div className="mx-auto grid max-w-6xl items-start gap-12 lg:grid-cols-[minmax(0,1fr)_480px] [&>*]:min-w-0">
        <div>
          <h2 className="font-display text-[clamp(3rem,6vw,5rem)] font-black uppercase leading-[0.9] text-marquee">
            No bookie. The program settles.
          </h2>
          <p className="mt-6 max-w-[52ch] text-lg font-semibold leading-relaxed">
            Camera betting sites pick the camera, run their own counter and declare the result. Here the recipe is
            public: which stream, which minute, which model, which line. Every count is signed, the median is taken by a
            program, and the market pays without anyone signing off.
          </p>
          <p className="mt-4 max-w-[52ch] text-lg font-semibold leading-relaxed">
            Don't believe the receipt? Run the same command on your own machine and get the same number.
          </p>
          <p className="mt-4 max-w-[52ch] text-[15px] font-semibold leading-relaxed text-dim">
            Some of it still rests on us: one devnet key can upgrade the programs, our keeper seeds every market, and
            one machine runs all three verifiers.{" "}
            <a href={`${APP_URL}/proof#trust`} className="font-bold text-amber underline underline-offset-4">
              What you trust
            </a>
          </p>
          <a
            href={`#top`}
            className="mt-8 inline-block rounded-xl border-4 border-amber px-5 py-3 font-display text-2xl font-black tracking-[0.06em] text-amber"
          >
            BACK TO THE CAB
          </a>
          <p className="mt-6 max-w-[52ch] text-[15px] font-semibold leading-relaxed text-dim">
            Building on it, or judging it?{" "}
            <a href="#service" className="font-bold text-amber underline underline-offset-4">
              Service mode
            </a>{" "}
            has the API, the pinned spec and how to run a verifier.
          </p>
        </div>
        {cab && detail.data ? <Receipt round={detail.data} feed={cab.feed} markets={cab.markets} /> : null}
      </div>
    </section>
  );
}

function Numbers() {
  const source = useDataSource();
  const stats = useQuery(q.stats(source));
  if (!stats.data) return null;
  const s = stats.data;
  const rounds = s.feeds.reduce((a, f) => a + f.rounds.opened, 0);
  const cells: [string, string][] = [
    ["ROUNDS PLAYED", String(rounds)],
    ["MARKETS", String(s.markets.opened)],
    ["PLAYS", String(s.markets.trades)],
    ["PLAYERS", String(s.markets.traders)],
    ["mUSDC TRADED", fmtUsdc(s.markets.volume).replace(/\.\d+$/, "")],
  ];
  return (
    <section aria-label="Numbers">
      <dl className="mx-auto grid max-w-6xl grid-cols-2 gap-px overflow-hidden rounded-[18px] border-4 border-ink bg-ink sm:grid-cols-3 lg:grid-cols-5">
        {cells.map(([k, v]) => (
          <div key={k} className="bg-glass px-5 py-6">
            <dt className="text-[11px] font-extrabold tracking-[0.2em] text-lit">{k}</dt>
            <dd className="mt-2">
              <Segment value={v} className="text-4xl" />
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function FinePrint({ play }: { play: string }) {
  return (
    <footer className="bg-deck px-5 py-14 text-dim sm:px-8">
      <div className="mx-auto grid max-w-6xl gap-10 md:grid-cols-[1fr_auto]">
        <div className="max-w-[70ch] space-y-3 text-sm leading-relaxed">
          <p>
            <b className="text-lit">Devnet only.</b> {BRAND.name} runs on Solana devnet with mock USDC. It has no value
            and can't be cashed out.
          </p>
          <p>
            <b className="text-lit">Feeds pause.</b> A stream glitch or a blocked lens voids a round; its market rolls
            to the next round, 15 minutes later, and resolves NO only if the feed stays down for hours.
          </p>
          <p>
            <b className="text-lit">What's proven.</b> The view check proves which camera was read, not when. No
            accuracy figure is published yet; it will come only from the held-out score. The video is the owner's
            embedded player, never rehosted.
          </p>
        </div>
        <div className="flex flex-col items-start gap-3 md:items-end">
          <Wordmark className="text-4xl" />
          <a href={play} className="font-display text-xl font-black tracking-[0.08em] text-amber">
            PRESS START <ArrowRight aria-hidden className="inline size-5 align-[-3px]" strokeWidth={3} />
          </a>
        </div>
      </div>
    </footer>
  );
}
