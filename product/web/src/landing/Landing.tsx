// The landing page: the cabinet in attract mode, trading first. First viewport: lit marquee, the live camera on the
// CRT, the leaderboard and the last round, and the control deck whose YES and NO open the app with that side chosen and
// whose START TRADING opens it plain. Then how a round trades, and the proof in short: the last round's counts and the
// median that settled it, with the full receipt one link away. Everything technical is on the docs page.
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { BRAND } from "@/lib/brand";
import { fmtUsdc } from "@/lib/game/money";
import { clock, countdown, firstRound } from "@/lib/game/time";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { useCab, type CabState } from "@/lib/data/useCab";
import { APP_URL } from "@/lib/env";
import { shortKey } from "@/lib/format";
import { Crt, RailChip } from "@/ui/Crt";
import { FeedVideo } from "@/ui/FeedVideo";
import { sceneOf } from "@/ui/scenes";
import { Price } from "@/ui/Price";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";
import { boardName } from "@/lib/game/names";
import {
  AppLink,
  cabLink,
  FreeMoney,
  lastSettled,
  useFreeStake,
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
  // With no live feed there is no cab to choose a side on: YES and NO open the app like START TRADING.
  const pick = (side: Side) => (live ? cabLink(live.name, side) : play);
  const last = lastSettled(cab);
  return (
    <div className="min-h-dvh">
      <SiteMarquee page="landing" play={play} cab={cab} />
      <Hero cab={cab} play={play} pick={pick} last={last} />
      <HowToPlay play={play} />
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
          <p className="mt-5 max-w-[36ch] text-base font-bold leading-relaxed">
            Watch a live street in Tokyo and trade on the next minute's traffic. Think more vehicles will cross the line
            than the market's number? Buy YES. Fewer? Buy NO. Winners get paid on Solana once the count is in.
          </p>
        </div>
        <div className="order-1 lg:order-none">{cab ? <HeroScreen cab={cab} /> : <Crt>{null}</Crt>}</div>
        <aside className="order-4 flex flex-col gap-4 pb-10 lg:order-none lg:px-9 lg:pb-0">
          <Leaderboard />
          {cab && last && <LastRound cab={cab} last={last} />}
        </aside>
        {/* On a phone the deck (and START TRADING) comes right after the screen; on a desktop it is the cabinet's foot,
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
          : "CAMERA CLOSED";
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
          {view.open ? <RailChip tone="live">LIVE</RailChip> : <RailChip>OFF HOURS</RailChip>}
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
              NOW IN {(cab.cab.city || cab.cab.place).toUpperCase()} · {cab.cab.zoneLabel}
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
  const result = last.stage.result;
  return (
    <a href="#proof" className="group block text-sm font-bold leading-snug">
      <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <b className="font-display text-[22px] font-black tracking-[0.04em]">LAST ROUND · {minute}</b>
        <SimTag />
      </span>
      {last.stage.value} vehicles crossed
      {result
        ? `: ${result.outcome === "yes" ? "YES" : "NO"} won (the line was ${result.threshold})`
        : " (no market on it)"}
      . <span className="underline decoration-2 underline-offset-4 group-hover:decoration-ink">How it was counted</span>
    </a>
  );
}

/** The control deck: today's prices on the two caps, each opening the app with its side chosen, and the coin slot. */
function Deck({ cab, play, pick }: { cab: CabState | null; play: string; pick: (side: Side) => string }) {
  const trade = cab?.view.trade ?? null;
  const yes = trade?.stage.priceBps ?? null;
  return (
    <section
      aria-label="Start trading"
      className="mx-3 grid items-center gap-6 rounded-[28px] border-4 border-ink lg:rounded-b-none lg:rounded-t-[40px] lg:border-b-0 bg-[linear-gradient(180deg,var(--color-deck-2),var(--color-deck)_30%)] grid-cols-2 px-5 py-6 text-lit sm:mx-8 sm:px-6 md:py-7 lg:grid-cols-[1fr_1fr_1.4fr] lg:mx-[60px] lg:px-12"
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
        className="group col-span-2 flex items-center gap-4 justify-self-stretch rounded-[14px] border-[3px] border-deck-line bg-[oklch(0.2_0.01_50)] px-5 py-4 transition-colors hover:border-amber active:border-amber lg:col-span-1 lg:justify-self-end"
      >
        <span
          aria-hidden
          className="h-16 w-3.5 rounded-full bg-ink shadow-[inset_0_0_0_3px_var(--color-led-red),0_0_18px_var(--color-led-red)] transition-shadow group-hover:shadow-[inset_0_0_0_3px_var(--color-amber),0_0_22px_var(--color-amber)]"
        />
        <span>
          <span className="block whitespace-nowrap font-display text-4xl font-black leading-none tracking-[0.04em] text-marquee lg:text-3xl xl:text-4xl">
            START TRADING
          </span>
          <FreeMoney className="mt-1.5 block text-[13px] font-bold text-lit/80" />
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
    body: "Every 15 minutes there's a new minute to trade, with a line number set from that hour's usual traffic. Buy YES if you think more vehicles will cross, NO if you think fewer.",
  },
  {
    title: "Trade the price",
    body: "A share pays 100¢ if you're right, so YES at 40¢ is about 2.5× if it hits. The price moves with every trade. Sell before the minute starts to take a profit or cut a loss.",
  },
  {
    title: "Watch it play",
    body: "Sixty seconds of the street, live. Count along if you like: the line runs across the road at the yellow X marks. Cars, buses and trucks count, either direction. Motorbikes and bicycles don't.",
  },
  {
    title: "Get paid",
    body: "Three verifiers count the minute on their own, and the Solana program settles on the middle count. Winners collect in the app. If the stream drops, your position rolls to the next round.",
  },
] as const;

function HowToPlay({ play }: { play: string }) {
  const free = useFreeStake();
  return (
    // From laptop width up the deck above ends flat under the sticky marquee: a #how link scrolls the section's own top
    // to the window's top (so none of the deck is left behind the glass) and its padding clears the marquee.
    <section
      id="how"
      className="shell-bg px-5 py-20 sm:px-8 lg:scroll-mt-[calc(-1*(var(--marquee-h,0px)+1.5rem))] lg:pt-[calc(var(--marquee-h,0px)+2.5rem)]"
    >
      <div className="mx-auto max-w-5xl rounded-[18px] border-4 border-ink bg-paper p-7 shadow-[0_10px_0_var(--color-shell-lo),0_24px_40px_-12px_oklch(0.3_0.12_40/0.5)] sm:p-12">
        <h2 className="font-display text-[clamp(2.75rem,6vw,3.5rem)] font-black uppercase leading-none tracking-[0.04em]">
          How it works
        </h2>
        <ol className="mt-8 grid gap-x-10 gap-y-8 md:grid-cols-2">
          {STEPS.map((s, i) => (
            <li key={s.title} className="grid grid-cols-[56px_minmax(0,1fr)] gap-4">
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
        <div className="mt-10 flex flex-col gap-4 border-t-2 border-dashed border-paper-line pt-8 sm:flex-row sm:items-center sm:justify-between">
          <p className="max-w-[52ch] text-[15px] font-semibold leading-relaxed text-ink/80">
            You don't need a deposit or a seed phrase. Sign in with email and the app makes you a wallet and sends you{" "}
            {free ? `${free} free` : "free"} test mUSDC to trade with.
          </p>
          <AppLink
            href={play}
            className="group inline-flex shrink-0 items-center justify-center gap-3 self-start rounded-[12px] bg-ink px-5 py-3.5 font-display text-2xl font-black tracking-[0.06em] text-marquee shadow-[0_5px_0_oklch(0.12_0.01_50)] transition-[transform,box-shadow] hover:-translate-y-px active:translate-y-1 active:shadow-none sm:self-auto"
          >
            <span
              aria-hidden
              className="h-7 w-2.5 rounded-full bg-ink shadow-[inset_0_0_0_3px_var(--color-led-red),0_0_12px_var(--color-led-red)] transition-shadow group-hover:shadow-[inset_0_0_0_3px_var(--color-amber),0_0_16px_var(--color-amber)]"
            />
            START TRADING
            <ArrowRight
              aria-hidden
              className="size-5 text-amber transition-transform group-hover:translate-x-0.5"
              strokeWidth={3}
            />
          </AppLink>
        </div>
      </div>
    </section>
  );
}

function Proof({ cab, last }: { cab: CabState | null; last: Counted | null }) {
  const docsLink =
    "group inline-flex items-center gap-2 font-display text-2xl font-black tracking-[0.06em] text-amber underline decoration-amber/45 decoration-[3px] underline-offset-[6px] hover:decoration-amber";
  return (
    <section id="proof" className="bg-ink px-5 py-20 text-lit sm:px-8">
      <div className="mx-auto grid max-w-6xl items-center gap-12 lg:grid-cols-[minmax(0,1fr)_420px] [&>*]:min-w-0">
        <div>
          <h2 className="font-display text-[clamp(3rem,6vw,5rem)] font-black uppercase leading-[0.9] text-marquee">
            Don't trust the count? Check it.
          </h2>
          <p className="mt-6 max-w-[50ch] text-lg font-semibold leading-relaxed">
            Most camera betting sites count the cars themselves and just tell you who won. Here three verifiers count
            the same minute separately, each locking in its number before it can see the others'. The Solana program
            pays out on the middle count.
          </p>
          <p className="mt-4 max-w-[50ch] text-lg font-semibold leading-relaxed text-dim">
            Every count is tied to the exact video it watched, so anyone can rerun the minute and get the same number.
          </p>
          <ul className="mt-8 grid gap-3">
            <li>
              <a href="/docs/#check" className={docsLink}>
                HOW TO CHECK A ROUND
              </a>
            </li>
            <li>
              <a href="/docs/#trust" className={docsLink}>
                WHAT STILL RUNS ON TRUST
              </a>
            </li>
          </ul>
        </div>
        {cab && last ? <Slip cab={cab} last={last} /> : null}
      </div>
    </section>
  );
}

/**
 * The last round in short, printed like the receipt it summarises: each verifier's count, the median the program
 * settled on, and how the market came out. The full receipt (seals, view checks, transactions, the rerun command) is
 * one link away, in the app.
 */
function Slip({ cab, last }: { cab: CabState; last: Counted }) {
  const source = useDataSource();
  const detail = useQuery(q.round(source, last.round.address));
  const commits = detail.data?.commits ?? [];
  const result = last.stage.result;
  const { timeZone, zoneLabel, place, city } = cab.cab;
  return (
    <div className="grid justify-items-start gap-3">
      <SimTag />
      <article className="w-full bg-paper px-7 pb-10 pt-7 text-ink shadow-[0_10px_0_var(--color-shell-lo),0_24px_40px_-10px_oklch(0.3_0.12_40/0.55)] [mask:conic-gradient(from_-45deg_at_bottom,#0000,#000_1deg_89deg,#0000_90deg)_bottom/16px_51%_repeat-x,linear-gradient(#000_0_0)_top/100%_calc(100%-8px)_no-repeat]">
        <h3 className="text-center font-display text-3xl font-black leading-none tracking-[0.06em]">LAST ROUND</h3>
        <p className="mt-1.5 text-center text-xs font-bold uppercase tracking-[0.14em]">
          {clock(last.round.windowStart, timeZone)} {zoneLabel} · {[place, city].filter(Boolean).join(", ")}
        </p>
        <hr className="my-4 border-0 border-t-2 border-dashed border-paper-line" />
        <p className="text-[11px] font-extrabold tracking-[0.14em] text-ink/70">EACH VERIFIER'S COUNT</p>
        <ol className="mt-2 grid gap-2">
          {detail.data === undefined ? (
            <li className="text-sm font-semibold text-ink/70">Reading the counts…</li>
          ) : (
            commits.map((c, i) => (
              <li key={c.verifier} className="flex items-center justify-between gap-3">
                <span className="flex items-baseline gap-2.5 text-sm font-bold">
                  Verifier {i + 1}
                  <span className="font-mono text-xs font-medium text-ink/60">{shortKey(c.verifier)}</span>
                </span>
                {/* Printed in ink like the receipt's counts: the lit segment style is for the dark glass. */}
                <span className="font-seg text-2xl">{c.reveal?.status === "ok" ? c.reveal.value : "--"}</span>
              </li>
            ))
          )}
        </ol>
        <div className="mt-4 flex items-center justify-between gap-3 rounded-md bg-ink px-3 py-2.5 text-marquee">
          <b className="font-display text-2xl font-black tracking-[0.06em]">MIDDLE COUNT</b>
          <Segment value={String(last.stage.value)} className="text-[28px]" />
        </div>
        <p className="mt-3 text-[15px] font-bold leading-snug">
          {result ? (
            <>
              The line was {result.threshold}, so{" "}
              <b className="font-extrabold">{result.outcome === "yes" ? "YES won" : "NO won"}</b>.
            </>
          ) : (
            "No market traded on this round, so nobody won or lost."
          )}
        </p>
        <p className="mt-1 text-[13px] font-semibold text-ink/70">
          The program took the middle count on-chain; no person signed off.
        </p>
        <hr className="my-4 border-0 border-t-2 border-dashed border-paper-line" />
        <AppLink
          href={`${APP_URL}/round/${last.round.address}`}
          className="inline-flex items-center gap-1 text-[15px] font-extrabold text-shell-lo underline decoration-shell-lo/40 decoration-2 underline-offset-4 hover:decoration-shell-lo"
        >
          The full receipt
          <ArrowUpRight aria-hidden className="size-4" strokeWidth={2.75} />
        </AppLink>
      </article>
    </div>
  );
}
