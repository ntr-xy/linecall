// The marquee: the lit strip across the top of the cabinet. Brand, the cab (feed) on screen, the game's pages,
// sound, and the player's credit.
import { Link } from "@tanstack/react-router";
import { BarChart3, Gamepad2, Ticket, Trophy } from "lucide-react";
import { DATA_SOURCE } from "@/lib/env";
import { LedTicker } from "./LedTicker";
import { Volume2, VolumeX } from "lucide-react";
import { fmtUsdc } from "@/lib/game/money";
import { useIdentity } from "@/lib/play/identity";
import { usePlayer } from "@/lib/play/session";
import { setMuted, useMuted } from "@/lib/sound";
import { cx } from "@/ui/cx";
import { Wordmark } from "@/ui/Wordmark";

const tab =
  "whitespace-nowrap rounded-[9px] px-3.5 py-2 text-[13px] font-extrabold uppercase tracking-[0.12em] text-ink";
const activeTab = { className: "bg-ink !text-marquee" };

/** `feed`: the cab on screen (its name), or null off the play screen. */
export function TopBar({ feed, cab }: { feed: string | null; cab: string | null }) {
  const muted = useMuted();
  const player = usePlayer();
  const identity = useIdentity();
  return (
    <>
      <header className="marquee-lit mx-3 mt-3 flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 rounded-[14px] border-4 border-ink px-4 py-2 shadow-[0_0_0_4px_oklch(0.25_0.02_50),0_0_40px_oklch(0.95_0.1_95/0.6)] sm:mx-6 lg:flex-nowrap lg:gap-x-6">
        <Link to="/" aria-label="Parallax home" className="text-[34px] sm:text-[40px]">
          <Wordmark />
        </Link>
        {cab && (
          <span className="hidden items-center gap-2 whitespace-nowrap rounded-[10px] border-2 border-ink px-3 py-1.5 text-[13px] font-extrabold tracking-[0.08em] 2xl:flex">
            <span aria-hidden className="size-2.5 rounded-full bg-led-red shadow-[0_0_8px_var(--color-led-red)]" />
            {cab}
          </span>
        )}
        <nav aria-label="Game" className="hidden gap-1 lg:flex">
          {feed ? (
            <Link to="/cab/$feed" params={{ feed }} className={tab} activeProps={activeTab}>
              Play
            </Link>
          ) : (
            <Link to="/" className={tab}>
              Play
            </Link>
          )}
          <Link to="/scores" className={tab} activeProps={activeTab}>
            High scores
          </Link>
          <Link to="/stats" className={tab} activeProps={activeTab}>
            Stats
          </Link>
        </nav>
        <div className="order-last w-full min-w-0 basis-full lg:order-none lg:w-auto lg:min-w-[200px] lg:basis-auto lg:flex-1">
          <LedTicker
            idle={DATA_SOURCE === "mock" ? "Simulation · demo rounds and players" : "Free play on Solana devnet"}
          />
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
            aria-label="Your tickets and balance"
          >
            {identity.kind === "saved" && identity.avatar ? (
              <img src={identity.avatar} alt="" className="size-6 rounded-full border-2 border-amber" />
            ) : null}
            <span className="max-w-[12ch] truncate font-display text-lg font-black tracking-[0.06em] text-amber">
              {identity.kind === "saved" && identity.name ? identity.name : "P1"}
            </span>
            <span className="text-sm font-extrabold">
              {player.balances ? fmtUsdc(player.balances.usdc) : "0.00"}{" "}
              <span className="font-semibold text-dim">mUSDC</span>
            </span>
          </Link>
          {identity.kind === "guest" && (
            <button
              type="button"
              onClick={identity.save}
              className="hidden rounded-[10px] border-2 border-ink bg-yes px-3 py-2 text-xs font-extrabold tracking-[0.1em] text-white sm:block"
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

/** Below the desktop layout, the game's pages live on a tab bar at the thumb. */
function MobileTabs({ feed }: { feed: string | null }) {
  const tab = "flex flex-col items-center gap-1 py-2.5 text-[10px] font-extrabold tracking-[0.14em] text-dim";
  const on = { className: "!text-amber shadow-[inset_0_3px_0_var(--color-amber)]" };
  return (
    <nav
      aria-label="Game"
      className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-4 border-t-4 border-ink bg-ink pb-[env(safe-area-inset-bottom)] lg:hidden"
    >
      {feed ? (
        <Link to="/cab/$feed" params={{ feed }} className={tab} activeProps={on}>
          <Gamepad2 size={20} aria-hidden /> PLAY
        </Link>
      ) : (
        <Link to="/" className={tab}>
          <Gamepad2 size={20} aria-hidden /> PLAY
        </Link>
      )}
      <Link to="/scores" className={tab} activeProps={on}>
        <Trophy size={20} aria-hidden /> SCORES
      </Link>
      <Link to="/stats" className={tab} activeProps={on}>
        <BarChart3 size={20} aria-hidden /> STATS
      </Link>
      <Link to="/me" className={tab} activeProps={on}>
        <Ticket size={20} aria-hidden /> TICKETS
      </Link>
    </nav>
  );
}
