// The control deck, for the round on stage. Betting: choose a side, set the stake, read exactly what it pays, press
// START. On your own round: your ticket (or your free call and streak), and the step to the next bet. With no market
// taking trades: a free call on the next counted round (kept in this browser, scored when its round settles).
import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Market, Quote } from "@/lib/api/types";
import type { Featured, Position } from "@/lib/game/feature";
import { usualCount } from "@/lib/game/history";
import { cents, fmtUsdc, parseUsdc, usdc } from "@/lib/game/money";
import { clock } from "@/lib/game/time";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { notify } from "@/lib/notice";
import { TicketChanged, type Side } from "@/lib/play/account";
import { callRecord, type Call } from "@/lib/game/calls";
import { call, useMyRound, useMyRounds } from "@/lib/play/calls";
import { usePlayer } from "@/lib/play/session";
import { cashOutOf, sideLine, ticketOf } from "@/lib/game/ticket";
import { exitOf, exits, type KeptWhy } from "@parallax/chain/directions";
import { currentQuote, planFromQuote, quoteState } from "@/lib/play/exit";
import { outlookOf } from "@/lib/game/outlook";
import { play as sound } from "@/lib/sound";
import { ArcadeButton } from "@/ui/ArcadeButton";
import { Cap } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { StartButton } from "@/ui/StartButton";
import { cx } from "@/ui/cx";
import { FundingError } from "@/lib/play/funding";
import { useSeat } from "@/lib/play/seat";
import { CoinSlot, WalletDown } from "./CoinSlot";
import { ThumbBar, useOnScreen } from "./ThumbBar";
import { InitialsEntry } from "./InitialsEntry";
import type { Play } from "./usePlay";

/** A swap (a buy, a cash-out's sale) fails rather than fill more than 1% worse than the quote it was sent on. */
const SLIPPAGE_BPS = 100n;
/** The least a swap quoted to receive `received` may (its minOutput). */
const leastOf = (received: bigint): bigint => (received * (10_000n - SLIPPAGE_BPS)) / 10_000n;
const CHIPS = [1, 5, 10, 25] as const;

export function Deck({ play }: { play: Play }) {
  const f = play.stage.featured;
  return (
    <section
      aria-label="Control deck"
      className="relative mx-3 rounded-[28px] border-4 border-ink bg-[linear-gradient(180deg,var(--color-deck-2),var(--color-deck)_30%)] px-5 py-5 text-lit sm:mx-6 sm:px-10 lg:rounded-b-none lg:rounded-t-[34px] lg:border-b-0"
    >
      {f.mode === "bet" ? (
        <BetDeck play={play} f={f} />
      ) : f.mode === "journey" ? (
        <JourneyDeck play={play} position={f.position} market={f.market} />
      ) : f.mode === "called" ? (
        <CalledDeck play={play} call={f.call} />
      ) : f.mode === "call" ? (
        <CallDeck play={play} round={f.row.round} />
      ) : (
        <p className="py-6 text-center font-display text-2xl font-black tracking-[0.08em] text-marquee">
          {play.view.nextWindow !== null ? "OFF HOURS" : "CAMERA CLOSED"}
        </p>
      )}
    </section>
  );
}

function useKeys(handlers: Record<string, () => void>) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, [contenteditable]") || e.metaKey || e.ctrlKey || e.altKey) return;
      // Enter on a focused control activates that control, never the deck's shortcut.
      if (e.key === "Enter" && t.closest("button, a, [role=button], select")) return;
      const h = handlers[e.key.toLowerCase()];
      if (h) {
        e.preventDefault();
        h();
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * What a stake returns on each side, quoted exactly (pm-AMM's fee and price impact included): each side's query, and
 * its quote while current (exit.ts currentQuote: none once its latest answer is too old, so a stalled tab says
 * "quoting" instead of showing, or trading on, a price from before other trades moved it). Read at each render; the
 * deck re-renders every second with the play clock.
 */
function useQuotes(market: Market, stake: bigint | null) {
  const source = useDataSource();
  const amount = useDebounced(stake, 250);
  const on = amount !== null && amount > 0n;
  const yes = useQuery({ ...q.quote(source, market, "usdcToYes", amount ?? 0n), enabled: on });
  const no = useQuery({ ...q.quote(source, market, "usdcToNo", amount ?? 0n), enabled: on });
  const now = Date.now();
  return {
    yes: { query: yes, current: on ? currentQuote(quoteState(yes), now) : undefined },
    no: { query: no, current: on ? currentQuote(quoteState(no), now) : undefined },
    amount,
  };
}

/** "1.87": what a stake multiplies into if its side wins. */
const multiple = (q: Quote | undefined): string | null =>
  q && BigInt(q.amountIn) > 0n ? (Number((BigInt(q.received) * 100n) / BigInt(q.amountIn)) / 100).toFixed(2) : null;

function BetDeck({ play, f }: { play: Play; f: Extract<Featured, { mode: "bet" }> }) {
  const player = usePlayer();
  const seat = useSeat();
  const myRound = useMyRound(f.row.round.address);
  const deckEl = useRef<HTMLDivElement>(null);
  const deckOnScreen = useOnScreen(deckEl);
  const market = f.row.market;
  // A choice belongs to its market: the next round starts with a fresh one. The first may come from the link.
  const arrived = useSearch({ from: "/cam/$feed" }).side;
  const [choice, setChoice] = useState<{ market: string; side: Side } | null>(
    arrived ? { market: market.address, side: arrived } : null,
  );
  const side = choice?.market === market.address ? choice.side : null;
  const [stakeText, setStakeText] = useState("10");
  const [busy, setBusy] = useState(false);
  const stake = parseUsdc(stakeText);
  const quotes = useQuotes(market, stake);
  const quote = side === "yes" ? quotes.yes : side === "no" ? quotes.no : null;
  const balance = player?.balances?.usdc;
  const playable = player?.playable ?? false;
  // A visitor who has not signed in: START signs them in (their wallet and its play money come with it); the side
  // they picked stays picked for when they are back.
  const signedOut = seat.kind === "signedOut";

  const pick = (s: Side) => {
    setChoice({ market: market.address, side: s });
    sound("press");
  };

  const problem = signedOut
    ? null
    : stake === null || stake <= 0n
      ? "Enter a stake"
      : playable && balance !== undefined && stake > balance
        ? "Not enough mUSDC"
        : side === null
          ? "Pick YES or NO"
          : quote?.query.status === "error"
            ? quote.query.error.message
            : !quote?.current || quotes.amount !== stake
              ? "Quoting…"
              : !player
                ? seat.kind === "failed"
                  ? "Wallet offline"
                  : "Starting your wallet…"
                : null;

  const start = async () => {
    if (seat.kind === "signedOut") return seat.signIn();
    // Read again at the press, not from the last render: a tab back from the background may not have re-rendered yet.
    const quoted = quote ? currentQuote(quoteState(quote.query), Date.now()) : undefined;
    if (problem || !player || side === null || stake === null || !quoted || busy) return;
    setBusy(true);
    try {
      const minOutput = leastOf(BigInt(quoted.received));
      await player.buy(market, side, stake, minOutput);
      sound("coin");
      notify("ok", `${side} · ${fmtUsdc(stake)} in`, `wins ${fmtUsdc(quoted.received)} if right`);
      // The bet is in: START no longer offers the same bet again (a second press would double it). The deck now says
      // what the player holds; adding to it is a fresh choice.
      setChoice(null);
      play.setPreferBet(false);
    } catch (e) {
      sound("error");
      // A jammed coin is shown on the deck itself (CoinSlot), with its retry.
      if (!(e instanceof FundingError)) notify("error", "No sale", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  useKeys({ y: () => pick("yes"), n: () => pick("no"), enter: () => void start() });

  const yesBps = f.row.stage.priceBps;
  const startLabel = signedOut
    ? "SIGN IN TO TRADE"
    : busy
      ? player?.funding.state === "funding"
        ? "COIN IN…"
        : player?.funding.state === "reclaiming"
          ? "CLEARING…"
          : "SENDING"
      : "START";
  return (
    <div ref={deckEl} className="grid items-center gap-6 lg:grid-cols-[1.25fr_1fr_1fr_1.35fr_1.1fr] lg:gap-7">
      <ThumbBar
        hidden={deckOnScreen}
        sides={[
          {
            tone: "yes",
            cap: "YES",
            detail: `${multiple(quotes.yes.current) ?? "-.--"}×`,
            chosen: side === null ? null : side === "yes",
            onPress: () => pick("yes"),
          },
          {
            tone: "no",
            cap: "NO",
            detail: `${multiple(quotes.no.current) ?? "-.--"}×`,
            chosen: side === null ? null : side === "no",
            onPress: () => pick("no"),
          },
        ]}
        action={{
          label: signedOut || busy || stake === null ? startLabel : `${startLabel} · ${fmtUsdc(stake)}`,
          disabled: problem !== null || busy,
          onPress: () => void start(),
        }}
      />
      {seat.kind === "failed" && <WalletDown error={seat.error} />}
      {player && <CoinSlot funding={player.funding} now={play.now} onRetry={() => void start()} />}
      <div>
        {play.preferBet && (
          <button
            type="button"
            onClick={() => play.setPreferBet(false)}
            className="mb-3 inline-flex items-center gap-1.5 text-xs font-extrabold tracking-[0.12em] text-amber"
          >
            <ArrowLeft size={14} strokeWidth={3} aria-hidden /> BACK TO YOUR ROUND
          </button>
        )}
        <label htmlFor="stake" className="block">
          <Cap>Stake · mUSDC</Cap>
        </label>
        <input
          id="stake"
          inputMode="decimal"
          autoComplete="off"
          value={stakeText}
          onChange={(e) => setStakeText(e.target.value)}
          className="led w-[5.5ch] bg-transparent font-seg text-[38px]"
        />
        <div className="mt-2 flex flex-wrap gap-1.5">
          {CHIPS.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setStakeText(String(c))}
              className={cx(
                "rounded-[7px] border-2 px-2.5 py-1 text-xs font-extrabold",
                stake === usdc(c) ? "border-amber bg-amber text-ink" : "border-deck-line",
              )}
            >
              {c}
            </button>
          ))}
          {playable && balance !== undefined && (
            <button
              type="button"
              onClick={() => setStakeText(fmtUsdc(balance).replace(/,/g, ""))}
              className="rounded-[7px] border-2 border-deck-line px-2.5 py-1 text-xs font-extrabold"
            >
              MAX
            </button>
          )}
        </div>
      </div>
      <ArcadeButton
        tone="yes"
        cap="YES"
        chosen={side === null ? null : side === "yes"}
        onPress={() => pick("yes")}
        keyHint="Y"
      >
        Over {market.threshold}
        <Pays x={multiple(quotes.yes.current)} bps={yesBps} />
      </ArcadeButton>
      <ArcadeButton
        tone="no"
        cap="NO"
        chosen={side === null ? null : side === "no"}
        onPress={() => pick("no")}
        keyHint="N"
      >
        {market.threshold} or less
        <Pays x={multiple(quotes.no.current)} bps={10_000 - yesBps} />
      </ArcadeButton>
      <Summary
        market={market}
        side={side}
        stake={stake}
        quote={quote?.current}
        position={f.position}
        unfunded={player !== null && player.balances !== undefined && !player.playable}
        call={myRound.call ?? null}
      />
      <StartButton
        label={startLabel}
        detail={
          signedOut ? "EMAIL · FREE PLAY MONEY" : (problem ?? `buy ${side} · ${stake !== null ? fmtUsdc(stake) : ""}`)
        }
        disabled={problem !== null}
        busy={busy}
        onPress={() => void start()}
      />
    </div>
  );
}

/** What a cash-out says of the rest it keeps, by why pm-AMM refused to buy it (`keptWhy`; a closed market offers none). */
const KEPT: Record<Exclude<KeptWhy, "closed">, (side: string) => string> = {
  dust: (side) => `The last ${side} is too small to sell: it stays in your position and pays if right.`,
  unsellable: (side) => `The pool can't take your last ${side} right now: it stays in your position and pays if right.`,
};

/**
 * Cashing the whole ticket out before the minute starts, both sides of it, at an exact quote (`planExit`, the rule
 * valuation.ts values a ticket by): its pairs (one YES and one NO) redeemed for 1 mUSDC each, and what the rest fetches
 * sold back now, fee and price impact included, the sale refused rather than filled more than 1% worse; a rest pm-AMM
 * would pay nothing for stays on the ticket for the payout. Offered only while the market trades (the bet deck is that
 * stage).
 */

function CashOut({ market, position }: { market: Market; position: Position }) {
  const source = useDataSource();
  const player = usePlayer();
  const held = cashOutOf(ticketOf(position, market));
  const exit = held && exitOf(held.yes, held.no);
  const rest = exit?.rest ?? null;
  const quote = useQuery({
    ...q.quote(source, market, rest?.direction ?? "yesToUsdc", rest?.amount ?? 0n),
    enabled: rest !== null,
  });
  const [busy, setBusy] = useState(false);
  if (!exit || !player) return null;
  // Null while the rest's latest quote is not in (lib/play/exit.ts: why the API's quote is valuation.ts's).
  const plan = planFromQuote(exit, quoteState(quote), Date.now());
  if (plan !== null && !exits(plan)) return null;
  const cashOut = async () => {
    // Planned again at the press, not from the last render: a tab back from the background may not have re-rendered.
    const fresh = planFromQuote(exit, quoteState(quote), Date.now());
    if (fresh === null || !exits(fresh) || busy) return;
    setBusy(true);
    try {
      await player.cashOut(market, fresh, fresh.sold ? leastOf(fresh.sold.received) : 0n);
      sound("coin");
      notify("ok", "Cashed out", `${fmtUsdc(fresh.returns)} mUSDC back`);
    } catch (e) {
      sound("error");
      // A ticket that changed since the quote is re-read (the session refreshes the wallet): the next quote is for it.
      notify(
        e instanceof TicketChanged ? "info" : "error",
        "Couldn't cash out",
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        disabled={plan === null || busy}
        onClick={() => void cashOut()}
        className="mt-1 justify-self-start rounded-[10px] border-[3px] border-deck-line px-3 py-1.5 font-display text-base font-black tracking-[0.06em] text-lit hover:border-amber disabled:text-dim"
      >
        {busy ? "CASHING OUT…" : plan === null ? "CASH OUT · QUOTING…" : `CASH OUT · ${fmtUsdc(plan.returns)}`}
      </button>
      {plan?.kept && (
        <p className="text-[12px] font-semibold text-dim">
          Cashes out {fmtUsdc(plan.pairs)} pairs. {KEPT[plan.kept.why](plan.kept.side.toUpperCase())}
        </p>
      )}
    </>
  );
}

/** A side's payout multiple on its button, with the share price beneath. */
function Pays({ x, bps }: { x: string | null; bps: number }) {
  return (
    <span className="mt-1 block">
      <span className="flex items-baseline gap-1">
        <span className="text-[11px] font-extrabold tracking-[0.1em] text-dim">PAYS</span>
        <Segment value={x ?? "-.--"} className="text-[26px]" label={x ? `pays ${x} times the stake` : "quoting"} />
        <span aria-hidden className="font-sans text-sm font-extrabold text-amber">
          ×
        </span>
      </span>
      <span className="block text-[11px] font-bold text-dim">{cents(bps)}¢ a share</span>
    </span>
  );
}

function Summary({
  market,
  side,
  stake,
  quote,
  position,
  unfunded,
  call,
}: {
  market: Market;
  side: Side | null;
  stake: bigint | null;
  quote: Quote | undefined;
  position: Position | null;
  /** A wallet that has no play money yet: its first START drops some in. */
  unfunded: boolean;
  /** The player's free call on this minute, made before its market opened: it still counts. */
  call: Call | null;
}) {
  const held = position ? ticketOf(position, market) : null;
  if (side === null || stake === null)
    return held?.side ? (
      // The bet the player just placed, said where their thumb is (on a phone the CRT and ticker are scrolled away).
      <div className="grid gap-1" role="status">
        <p className="font-display text-xl font-black tracking-[0.06em] text-amber">
          YOU'RE IN · {held.side.toUpperCase()} · {sideLine(held.side, market.threshold)}
        </p>
        <p className="text-[13px] font-semibold text-lit">
          Pays {fmtUsdc(held.shares)} mUSDC if right{held.other > 0n && `, ${fmtUsdc(held.other)} if not`}. Pick a side
          to add to it until the minute starts.
        </p>
        {position && <CashOut market={market} position={position} />}
      </div>
    ) : (
      <p className="text-[13px] font-semibold leading-relaxed text-dim">
        The right side pays out, the other pays nothing. Fee 2%, half to the verifiers who count.
        {call && (
          <b className="mt-1 block text-lit">
            Your free call on this minute, {call.side === "over" ? `over ${call.line}` : `${call.line} or fewer`}, still
            counts for your streak.
          </b>
        )}
        {unfunded && <b className="mt-1 block text-lit">Your first START drops devnet mUSDC into your wallet.</b>}
      </p>
    );
  const cond = side === "yes" ? `over ${market.threshold}` : `${market.threshold} or less`;
  return (
    <dl className="grid gap-1 text-[13px]" aria-live="polite">
      <div className="flex items-baseline justify-between gap-3 text-[15px] text-amber">
        <dt>
          Bet {fmtUsdc(stake)}, win if {cond}
        </dt>
        <dd className="font-extrabold">{quote ? fmtUsdc(quote.received) : "…"}</dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt>Fee 2% (half to verifiers)</dt>
        <dd className="font-extrabold">{quote ? fmtUsdc(quote.fee) : "…"}</dd>
      </div>
      <div className="flex justify-between gap-3">
        <dt>Price moves</dt>
        <dd className="font-extrabold">
          {quote
            ? `${cents(side === "yes" ? quote.priceBeforeBps : 10_000 - quote.priceBeforeBps)}¢ → ${cents(side === "yes" ? quote.priceAfterBps : 10_000 - quote.priceAfterBps)}¢`
            : "…"}
        </dd>
      </div>
    </dl>
  );
}

/** On the player's own round: the ticket, and the way to the next bet while it plays out. */
function JourneyDeck({ play, position, market }: { play: Play; position: Position; market: Market }) {
  const { side, shares, other, state } = ticketOf(position, market);
  const initials = play.wallet?.initials ?? null;
  const won = (state.kind === "won" || state.kind === "collected") && BigInt(position.profit) > 0n;
  return (
    <div className="grid items-center gap-5 lg:grid-cols-[1.4fr_1fr_1.1fr] lg:gap-8">
      <div className="grid gap-3">
        {won && initials === null && <InitialsEntry current={null} />}
        <div>
          <Cap>Your position</Cap>
          <p className="mt-1 font-display text-3xl font-black tracking-[0.04em] text-marquee">
            {side === null ? "SOLD" : `${side.toUpperCase()} · ${sideLine(side, market.threshold)}`}
          </p>
        </div>
      </div>
      <div>
        <Cap>{state.kind === "waiting" ? "Pays if right" : state.kind === "won" ? "To collect" : "Result"}</Cap>
        {state.kind === "waiting" || state.kind === "won" ? (
          <>
            <Segment value={fmtUsdc(shares)} className="mt-1 block text-4xl" label={`${fmtUsdc(shares)} mUSDC`} />
            {state.kind === "waiting" && other > 0n && (
              <p className="mt-1 text-[13px] font-semibold text-dim">{fmtUsdc(other)} mUSDC if not</p>
            )}
          </>
        ) : (
          <Segment
            value={fmtUsdc(position.profit, { sign: true })}
            tone={BigInt(position.profit) >= 0n ? "green" : "red"}
            className="mt-1 block text-4xl"
            label={`${fmtUsdc(position.profit, { sign: true })} mUSDC`}
          />
        )}
      </div>
      <NextRoundButton play={play} quiet={state.kind === "won"} />
    </div>
  );
}

/** Step from the round on stage (a ticket's, or a call's) to the next round taking bets. */
/** `quiet` while the player has winnings to collect: COLLECT is the moment, not the next bet (one amber slab). */
function NextRoundButton({ play, quiet = false }: { play: Play; quiet?: boolean }) {
  const next = play.view.trade;
  return (
    <button
      type="button"
      disabled={!next}
      onClick={() => {
        play.setPreferBet(true);
        sound("press");
      }}
      className={cx(
        "flex items-center justify-between gap-3 rounded-2xl px-5 py-4 text-left",
        quiet
          ? "border-[3px] border-deck-line text-lit hover:border-amber disabled:text-dim"
          : "border-4 border-ink bg-[radial-gradient(ellipse_at_50%_20%,oklch(0.92_0.12_95),var(--color-amber)_70%)] text-ink shadow-[0_7px_0_oklch(0.12_0.01_50)] enabled:active:translate-y-[5px] disabled:bg-none disabled:bg-deck-2 disabled:text-dim",
      )}
    >
      <span>
        <span className="block font-display text-2xl font-black leading-none tracking-[0.06em]">NEXT ROUND</span>
        <span className="mt-1 block text-[11px] font-extrabold tracking-[0.14em]">
          {next ? `BET THE ${clock(next.round.windowStart, play.cab.timeZone)} MINUTE` : "OPENS SHORTLY"}
        </span>
      </span>
      <ArrowRight size={26} strokeWidth={3} aria-hidden />
    </button>
  );
}

/** A called round on stage: the call, the player's streak, and the step to the next bet. */
function CalledDeck({ play, call }: { play: Play; call: Call }) {
  const record = callRecord(useMyRounds());
  return (
    <div className="grid items-center gap-5 lg:grid-cols-[1.4fr_1fr_1.1fr] lg:gap-8">
      <div>
        <Cap>Your free call</Cap>
        <p className="mt-1 font-display text-3xl font-black tracking-[0.04em] text-marquee">
          {call.side === "over" ? `OVER ${call.line}` : `${call.line} OR FEWER`}
        </p>
      </div>
      <div>
        <Cap>Streak</Cap>
        <Segment
          value={String(record.streak)}
          width={2}
          className="mt-1 block text-4xl"
          label={`${record.streak} in a row`}
        />
      </div>
      <NextRoundButton play={play} />
    </div>
  );
}

/** No market taking trades: call the next counted round for free. */
function CallDeck({ play, round }: { play: Play; round: { address: string; windowStart: number } }) {
  const { cab, feed } = play;
  const line = usualCount(feed, round.windowStart);
  const deckEl = useRef<HTMLDivElement>(null);
  const deckOnScreen = useOnScreen(deckEl);
  const source = useDataSource();
  const eligibility = useQuery({
    ...q.eligibility(source, feed.name, round.windowStart, line ?? 0),
    enabled: line !== null,
  });
  const mine = useMyRound(round.address);
  const record = callRecord(useMyRounds());
  const choose = (side: "over" | "under") => {
    if (line === null) return;
    call(round.address, { side, line, windowStart: round.windowStart });
    sound("press");
  };
  useKeys({ y: () => choose("over"), n: () => choose("under") });
  if (line === null)
    return (
      <div className="py-3 text-center">
        <p className="font-display text-2xl font-black tracking-[0.08em] text-marquee">
          FIRST COUNTS OF THE HOUR · WATCH THE {clock(round.windowStart, cab.timeZone)} MINUTE
        </p>
        <p className="mx-auto mt-1 max-w-[60ch] text-[13px] font-semibold text-dim">
          No minute in this hour has a verified count yet, so there's no usual count to call against. This one's count
          sets the line for the next free call; markets follow once the hour has a few counted minutes.
        </p>
      </div>
    );
  const chosen = mine.call?.side ?? null;
  const outlook = eligibility.data ? outlookOf(eligibility.data) : null;
  return (
    <div ref={deckEl} className="grid items-center gap-6 lg:grid-cols-[1.6fr_1fr_1fr_1.4fr] lg:gap-8">
      <ThumbBar
        hidden={deckOnScreen}
        sides={[
          {
            tone: "yes",
            cap: "OVER",
            detail: `> ${line}`,
            chosen: chosen === null ? null : chosen === "over",
            onPress: () => choose("over"),
          },
          {
            tone: "no",
            cap: "UNDER",
            detail: `≤ ${line}`,
            chosen: chosen === null ? null : chosen === "under",
            onPress: () => choose("under"),
          },
        ]}
      />
      <div>
        <p className="font-display text-2xl font-black leading-tight tracking-[0.04em] text-marquee">
          {outlook?.coming ? "FREE CALL · MARKET COMING" : "FREE CALL · NO MARKET YET"}
        </p>
        <p className="mt-1 text-[13px] font-semibold text-dim">
          {outlook && <span className="block text-lit">{outlook.why}</span>}
          Call the {clock(round.windowStart, cab.timeZone)} minute against its usual count. No money moves; your streak
          lives in this browser
          {record.won + record.lost > 0
            ? ` · streak ${record.streak}, best ${record.best}, ${record.won}–${record.lost}`
            : "."}
        </p>
      </div>
      <ArcadeButton
        tone="yes"
        cap="OVER"
        size="md"
        chosen={chosen === null ? null : chosen === "over"}
        onPress={() => choose("over")}
        keyHint="Y"
      >
        more than {line} vehicles
      </ArcadeButton>
      <ArcadeButton
        tone="no"
        cap="UNDER"
        size="md"
        chosen={chosen === null ? null : chosen === "under"}
        onPress={() => choose("under")}
        keyHint="N"
      >
        {line} or fewer
      </ArcadeButton>
      <p className="text-[13px] font-bold text-lit">
        {chosen
          ? `Called ${chosen.toUpperCase()} ${line}. Scored when the verifiers reveal.`
          : `Usual count for this hour: ${line}.`}
      </p>
    </div>
  );
}
