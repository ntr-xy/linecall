// The landing page: the cabinet in attract mode, play first. First viewport: lit marquee, the live camera on the CRT,
// the call to play on the bezel, the leaderboard and the last round, and the control deck whose YES and NO open the app
// with that side chosen and whose PRESS START opens it plain. Then how a round plays, and the proof: a real round's
// receipt. Everything technical (the API, the pinned spec, verifiers, what you trust) is on the docs page.
import { useQuery } from "@tanstack/react-query";
import { BRAND } from "@/lib/brand";
import { cents, fmtUsdc } from "@/lib/game/money";
import { clock, countdown, firstRound } from "@/lib/game/time";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { useCab, type CabState } from "@/lib/data/useCab";
import { Crt, RailChip } from "@/ui/Crt";
import { FeedVideo } from "@/ui/FeedVideo";
import { sceneOf } from "@/ui/scenes";
import { Price } from "@/ui/Price";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";
import { Receipt } from "@/app/proof/Receipt";
import { boardName } from "@/lib/game/names";
import {
  AppLink,
  cabLink,
  lastCounted,
  SimTag,
  SiteFooter,
  SiteMarquee,
  useLiveFeed,
  type Counted,
  type Side,
} from "./Site";

export function Landing() {
  const { live, play } = useLiveFeed();
  const { cab } = useCab(live?.name);
  // With no live feed there is no cab to choose a side on: YES and NO open the app like PRESS START.
  const pick = (side: Side) => (live ? cabLink(live.name, side) : play);
  const last = lastCounted(cab);
  return (
    <div className="min-h-dvh">
      <SiteMarquee page="landing" play={play} cab={cab} />
      <Hero cab={cab} play={play} pick={pick} last={last} />
      <HowToPlay />
      <Proof cab={cab} last={last} />
      <SiteFooter page="landing" play={play} />
    </div>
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
      <section className="grid flex-1 items-center gap-8 px-5 pt-8 sm:px-8 lg:grid-cols-[1fr_minmax(0,min(720px,48vw))_1fr] lg:grid-rows-[1fr_auto] lg:gap-x-0 lg:gap-y-8 lg:px-0">
        <div className="@container order-3 lg:order-none lg:px-8">
          {/* Sized to its column (container units) so the call always sets as three lines: the widest,
              "MAKE THE CALL.", fills the column. */}
          <h1 className="font-display text-[min(16.5cqi,5.4rem)] font-black uppercase leading-[0.9]">
            {BRAND.tagline[0]}
            <span className="mt-1 block whitespace-nowrap text-marquee [-webkit-text-stroke:3px_var(--color-ink)] [paint-order:stroke_fill] [text-shadow:5px_5px_0_var(--color-ink)]">
              {BRAND.tagline[1]}
            </span>
          </h1>
          <p className="mt-5 max-w-[34ch] text-base font-bold leading-relaxed">
            A real street camera in Tokyo and a number for the next minute. Pick over or under; staked verifiers count
            the vehicles and the program pays out on-chain.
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
          ? firstRound(next, cab.cab)
          : "CAB CLOSED";
  const value = live
    ? `:${String(Math.max(0, live.endsAt - now)).padStart(2, "0")}`
    : next !== null
      ? countdown(next - now)
      : "--:--";
  return (
    <Crt
      line={cab.line}
      lineAt={cab.cab.lineAt}
      scene={sceneOf(cab.feed.name)}
      counting={live !== null}
      asleep={!view.open}
      top={
        <>
          {view.open ? <RailChip tone="live">LIVE</RailChip> : <RailChip>ASLEEP</RailChip>}
          <SimTag className="ml-auto" />
        </>
      }
      bottom={
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <div>
            <span className="block text-[10px] font-extrabold tracking-[0.16em] text-dim">{label}</span>
            <Segment value={value} className="text-5xl lg:text-6xl" />
          </div>
          <div className="sm:text-right">
            <span className="block text-[10px] font-extrabold tracking-[0.16em] text-dim">
              NOW IN {cab.cab.city.toUpperCase() || "THE CAB"} · {cab.cab.zoneLabel}
            </span>
            <Segment
              value={clock(now, cab.cab.timeZone, true)}
              label={`${clock(now, cab.cab.timeZone)} ${cab.cab.zoneLabel}`}
              className="text-3xl lg:text-4xl"
            />
          </div>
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
  const minute = clock(last.round.windowStart, cab.cab.timeZone);
  return (
    <a href="#proof" className="group block text-sm font-bold leading-snug">
      <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <b className="font-display text-[22px] font-black tracking-[0.04em]">LAST ROUND · {minute}</b>
        <SimTag />
      </span>
      Verifiers counted {last.stage.value}
      {last.stage.result ? `: ${last.stage.result.outcome === "yes" ? "over" : "under"} won` : ""}.{" "}
      <span className="underline decoration-2 underline-offset-4 group-hover:decoration-ink">See its receipt</span>
    </a>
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
      <AppLink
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
            SOLANA DEVNET · EMAIL SIGN-IN
          </span>
        </span>
      </AppLink>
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
    <AppLink href={href} className="group flex items-center gap-3 md:gap-4">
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
    </AppLink>
  );
}

const STEPS = [
  {
    title: "Pick a side",
    body: "Over or under the line for the next counted minute. A share pays 1 if you're right; trading closes as the minute starts.",
  },
  {
    title: "Watch the minute",
    body: "Sixty seconds of the street, live. Count along if you like: the line runs across the road at the yellow X marks, where the amber arrows on the screen's edges point. Every car, bus or truck crossing it, either way, counts; motorbikes and bicycles don't.",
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
  const docsLink =
    "font-display text-2xl font-black tracking-[0.06em] text-amber underline decoration-amber/45 decoration-[3px] underline-offset-[6px] hover:decoration-amber";
  return (
    <section id="proof" className="bg-ink px-5 py-20 text-lit sm:px-8">
      <div className="mx-auto grid max-w-6xl items-start gap-12 lg:grid-cols-[minmax(0,1fr)_480px] [&>*]:min-w-0">
        {/* The receipt runs long: the case for it stays beside it as it scrolls. */}
        <div className="lg:sticky lg:top-8">
          <h2 className="font-display text-[clamp(3rem,6vw,5rem)] font-black uppercase leading-[0.9] text-marquee">
            No bookie. The program settles.
          </h2>
          <p className="mt-6 max-w-[48ch] text-lg font-semibold leading-relaxed">
            Camera betting sites run their own counter and declare the result. Here staked verifiers each count the same
            minute, the program takes the median, and anyone can rerun the count and get the same number.
          </p>
          <ul className="mt-8 grid gap-3">
            <li>
              <a href="/docs/#check" className={docsLink}>
                CHECK A ROUND YOURSELF
              </a>
            </li>
            <li>
              <a href="/docs/#trust" className={docsLink}>
                WHAT YOU STILL TRUST US FOR
              </a>
            </li>
          </ul>
        </div>
        {cab && detail.data ? (
          <div className="grid justify-items-start gap-3">
            <SimTag />
            <Receipt round={detail.data} feed={cab.feed} markets={cab.markets} />
          </div>
        ) : null}
      </div>
    </section>
  );
}
