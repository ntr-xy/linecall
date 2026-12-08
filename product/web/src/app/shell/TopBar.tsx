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
import { usePlayerName } from "@/lib/play/identity";
import { useSeat } from "@/lib/play/seat";
import { usePlayer } from "@/lib/play/session";
import { canPlay } from "@/lib/play/account";
import { useNow } from "@/lib/data/now";
import { CoinSlot } from "../play/CoinSlot";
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
  const seat = useSeat();
  const player = usePlayer();
  const name = usePlayerName();
  const now = useNow();
  // Short of play money (a new wallet, or a stake lost): the free mUSDC is one press away on every page, not only on the
  // deck's START. A refusal is said under the marquee off the play screen; on it, the deck's own coin slot says it.
  const short = player?.balances !== undefined && !canPlay(player.balances);
  const claim = () => void player?.ensureFunded().catch(() => {}); // the refusal is in player.funding
  /** The cab chip, inert: shown until the switcher's code has loaded, and for good if it cannot load. */
  const chip = feed && (
    <span role="img" aria-label={cabChipName(feed)} className={cabChipClass}>
      <CabChipFace feed={feed} />
    </span>
  );
  return (
    <>
      {/* The same lit acrylic as the landing site's marquee (theme.css .marquee-glass), hung from the window's top edge
          the same way, so the sign never changes between the two sites and nothing shows above it. */}
      <header className="marquee-glass z-40 mx-3 flex min-h-16 flex-wrap items-center gap-x-4 gap-y-2 rounded-b-[14px] border-4 border-t-0 border-ink px-4 pb-2 pt-[calc(0.5rem+env(safe-area-inset-top))] sm:mx-6 lg:flex-nowrap lg:gap-x-5 xl:gap-x-6">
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
            <Link to="/cam/$feed" params={{ feed }} className={tab} activeProps={activeTab}>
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
        {/* The ticker gives way first: on a laptop it narrows so the balance and its buttons stay inside the sign. */}
        <div className="order-last min-w-[180px] flex-1 lg:order-none lg:min-w-0">
          <LedTicker idle={DATA_SOURCE === "mock" ? "Simulation · demo rounds and players" : "Solana devnet"} />
        </div>
        {DATA_SOURCE === "mock" && (
          <span className="hidden whitespace-nowrap rounded-md border-2 border-ink px-2 py-1 text-[10px] font-extrabold tracking-[0.18em] sm:inline lg:hidden 2xl:inline">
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
          {seat.kind === "signedOut" ? (
            // Signed out, the one thing to do is sign in: it brings the wallet and the play money with it.
            <button
              type="button"
              onClick={seat.signIn}
              className="group flex items-center gap-2.5 whitespace-nowrap rounded-[10px] bg-ink py-2 pl-3 pr-4 font-display text-lg font-black tracking-[0.06em] text-marquee shadow-[0_4px_0_oklch(0.12_0.01_50)] transition-[transform,box-shadow] hover:-translate-y-px active:translate-y-1 active:shadow-none"
            >
              <span
                aria-hidden
                className="h-5 w-2 rounded-full bg-ink shadow-[inset_0_0_0_2px_var(--color-led-red),0_0_10px_var(--color-led-red)] transition-shadow group-hover:shadow-[inset_0_0_0_2px_var(--color-amber),0_0_12px_var(--color-amber)]"
              />
              SIGN IN TO TRADE
            </button>
          ) : (
            <Link
              to="/me"
              className="flex items-center gap-3 whitespace-nowrap rounded-[10px] bg-ink py-1.5 pl-3.5 pr-3.5 text-lit"
              aria-label="Portfolio: your trades and balance"
              title="mUSDC is free devnet play money (mock USDC). It has no value."
            >
              <span
                className={cx(
                  // Room for the name only on a wide marquee; the portfolio says it in full.
                  "hidden max-w-[12ch] truncate text-amber xl:inline",
                  name.initials ? "font-seg14 text-lg" : "font-mono text-[13px] font-semibold",
                )}
              >
                {name.text}
              </span>
              <span className="text-sm font-extrabold">
                {player?.funding.state === "funding" ? (
                  <span className="text-amber">ADDING PLAY MONEY…</span>
                ) : (
                  <>
                    {player?.balances ? fmtUsdc(player.balances.usdc) : "–"}{" "}
                    <span className="font-semibold text-dim">mUSDC</span>
                  </>
                )}
              </span>
            </Link>
          )}
          {seat.kind === "ready" && short && player?.funding.state === "idle" && (
            <button
              type="button"
              onClick={claim}
              className="whitespace-nowrap rounded-[10px] border-[3px] border-ink bg-amber px-3 py-1.5 font-display text-lg font-black tracking-[0.06em] text-ink shadow-[0_4px_0_var(--color-ink)] transition-transform hover:-translate-y-px active:translate-y-1 active:shadow-none"
            >
              <span className="hidden 2xl:inline">GET </span>FREE mUSDC
            </button>
          )}
        </div>
      </header>
      {!feed && player?.funding.state === "failed" && (
        <div className="mx-3 mt-3 sm:mx-6">
          <CoinSlot funding={player.funding} now={now} onRetry={claim} />
        </div>
      )}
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
        <Link to="/cam/$feed" params={{ feed }} className={tab} activeProps={on}>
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
