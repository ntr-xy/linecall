// The marquee: the lit strip across the top of the cabinet. Brand, the cab (feed) on screen with the floor's other cabs,
// the product's pages (Trade, Leaderboard, Proof, Portfolio), sound, and the player's balance.
import { BRAND } from "@/lib/brand";
import { lazy, Suspense } from "react";
import { Link } from "@tanstack/react-router";
import { ChartCandlestick, ShieldCheck, Trophy, Wallet } from "lucide-react";
import { DATA_SOURCE } from "@/lib/env";
import { CabChipFace, cabChipClass, cabChipName } from "./CabChip";
import { LedTicker } from "./LedTicker";
import { Volume2, VolumeX } from "lucide-react";
import { fmtUsdc } from "@/lib/game/money";
import { useIdentity, usePlayerName } from "@/lib/play/identity";
import { usePlayer } from "@/lib/play/session";
import { setMuted, useMuted } from "@/lib/sound";
import { cx } from "@/ui/cx";
import { Optional } from "@/ui/Optional";
import { Wordmark } from "@/ui/Wordmark";

const tab =
  "whitespace-nowrap rounded-[9px] px-3.5 py-2 text-[13px] font-extrabold uppercase tracking-[0.12em] text-ink";
const activeTab = { className: "bg-ink !text-marquee" };

/** The switcher's menu loads after the marquee paints; until then the chip shows the same face, inert. */
const CabSwitcher = lazy(() => import("./CabSwitcher").then((m) => ({ default: m.CabSwitcher })));

/** `feed`: the cab on screen (its name), switchable, or null off the play screen; `cab`: the title of a cab shown on a
 * page about one of its rounds (no switching there). */
export function TopBar({ feed, cab }: { feed: string | null; cab: string | null }) {
  const muted = useMuted();
  const player = usePlayer();
  const identity = useIdentity();
  const name = usePlayerName();
  /** The cab chip, inert: shown until the switcher's code has loaded, and for good if it cannot load. */
  const chip = feed && (
    <span role="img" aria-label={cabChipName(feed)} className={cabChipClass}>
      <CabChipFace feed={feed} />
    </span>
  );
  return (
    <>
      <header className="marquee-lit mx-3 mt-3 flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 rounded-[14px] border-4 border-ink px-4 py-2 shadow-[0_0_0_4px_oklch(0.25_0.02_50),0_0_40px_oklch(0.95_0.1_95/0.6)] sm:mx-6 lg:flex-nowrap lg:gap-x-6">
        <Link to="/" aria-label={`${BRAND.name} home`} className="text-[34px] sm:text-[40px]">
          <Wordmark />
        </Link>
        {/* On a phone the cab shares the ticker's row, under the brand and the balance. */}
        {feed ? (
          <div className="order-last lg:order-none">
            <Optional fallback={chip}>
              <Suspense fallback={chip}>
                <CabSwitcher feed={feed} />
              </Suspense>
            </Optional>
          </div>
        ) : cab ? (
          <span className="hidden items-center gap-2 whitespace-nowrap rounded-[10px] border-2 border-ink px-3 py-1.5 text-[13px] font-extrabold tracking-[0.08em] 2xl:flex">
            <span aria-hidden className="size-2.5 rounded-full bg-led-red shadow-[0_0_8px_var(--color-led-red)]" />
            {cab}
          </span>
        ) : null}
        <nav aria-label="Main" className="hidden gap-1 lg:flex">
          {feed ? (
            <Link to="/cab/$feed" params={{ feed }} className={tab} activeProps={activeTab}>
              Trade
            </Link>
          ) : (
            <Link to="/" className={tab}>
              Trade
            </Link>
          )}
          <Link to="/leaderboard" className={tab} activeProps={activeTab}>
            Leaderboard
          </Link>
          <Link to="/proof" className={tab} activeProps={activeTab}>
            Proof
          </Link>
        </nav>
        <div className="order-last min-w-[180px] flex-1 lg:order-none lg:min-w-[200px]">
          <LedTicker idle={DATA_SOURCE === "mock" ? "Simulation · demo rounds and players" : "Solana devnet"} />
        </div>
        {DATA_SOURCE === "mock" && (
          <span className="hidden whitespace-nowrap rounded-md border-2 border-ink px-2 py-1 text-[10px] font-extrabold tracking-[0.18em] sm:inline">
            SIMULATION
          </span>
        )}
        <div className="ml-auto flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setMuted(!muted)}
            aria-pressed={!muted}
            aria-label={muted ? "Sound off: turn on" : "Sound on: mute"}
            className="grid size-10 place-items-center rounded-[10px] border-2 border-ink"
          >
            {muted ? <VolumeX size={20} strokeWidth={2.5} /> : <Volume2 size={20} strokeWidth={2.5} />}
          </button>
          <Link
            to="/me"
            className="flex items-center gap-3 whitespace-nowrap rounded-[10px] bg-ink py-1.5 pl-3.5 pr-3.5 text-lit"
            aria-label="Portfolio: your tickets and balance"
          >
            {identity?.kind === "saved" && identity.avatar ? (
              <img src={identity.avatar} alt="" className="size-6 rounded-full border-2 border-amber" />
            ) : null}
            <span className="max-w-[12ch] truncate font-display text-lg font-black tracking-[0.06em] text-amber">
              {name}
            </span>
            <span className="text-sm font-extrabold">
              {player?.balances ? fmtUsdc(player.balances.usdc) : "–"}{" "}
              <span className="font-semibold text-dim">mUSDC</span>
            </span>
          </Link>
          {identity?.kind === "guest" && (
            <button
              type="button"
              onClick={identity.save}
              className="hidden rounded-[10px] border-2 border-ink px-3 py-2 text-xs font-extrabold tracking-[0.1em] text-ink transition-colors hover:bg-ink hover:text-marquee sm:block"
            >
              SAVE PROGRESS
            </button>
          )}
        </div>
      </header>
      <MobileTabs feed={feed} />
    </>
  );
}

/** Below the desktop layout, the product's pages live on a tab bar at the thumb. */
function MobileTabs({ feed }: { feed: string | null }) {
  const tab =
    "flex flex-col items-center gap-1 py-2.5 text-[11px] font-extrabold tracking-[0.06em] text-dim sm:tracking-[0.1em]";
  const on = { className: "!text-amber shadow-[inset_0_3px_0_var(--color-amber)]" };
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-4 border-t-4 border-ink bg-ink pb-[env(safe-area-inset-bottom)] lg:hidden"
    >
      {feed ? (
        <Link to="/cab/$feed" params={{ feed }} className={tab} activeProps={on}>
          <ChartCandlestick size={20} aria-hidden /> TRADE
        </Link>
      ) : (
        <Link to="/" className={tab}>
          <ChartCandlestick size={20} aria-hidden /> TRADE
        </Link>
      )}
      <Link to="/leaderboard" className={tab} activeProps={on}>
        <Trophy size={20} aria-hidden /> RANKS
      </Link>
      <Link to="/proof" className={tab} activeProps={on}>
        <ShieldCheck size={20} aria-hidden /> PROOF
      </Link>
      <Link to="/me" className={tab} activeProps={on}>
        <Wallet size={20} aria-hidden /> PORTFOLIO
      </Link>
    </nav>
  );
}
