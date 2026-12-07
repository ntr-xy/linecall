// The control deck: choose a side, set the stake, read the exact quote, press START. With no market taking trades
// the same deck takes a free call on the next round instead (kept in this browser, scored against the verified count).
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { Market, RoundSummary } from "@/lib/api/types";
import { cents, fmtUsdc, parseUsdc, usdc } from "@/lib/game/money";
import { clock } from "@/lib/game/time";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import type { Side } from "@/lib/play/account";
import { call, useMyRound } from "@/lib/play/calls";
import { usePlayer } from "@/lib/play/session";
import { play as sound } from "@/lib/sound";
import { ArcadeButton } from "@/ui/ArcadeButton";
import { Cap } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { StartButton } from "@/ui/StartButton";
import { cx } from "@/ui/cx";
import type { Play } from "./usePlay";

/** A buy fails rather than fill more than 1% worse than the quote it was sent on. */
const SLIPPAGE_BPS = 100n;
const CHIPS = [1, 5, 10, 25] as const;

export function Deck({ play }: { play: Play }) {
  return (
    <section
      aria-label="Control deck"
      className="relative mx-3 rounded-[28px] border-4 border-ink lg:rounded-b-none lg:border-b-0 lg:rounded-t-[34px] bg-[linear-gradient(180deg,var(--color-deck-2),var(--color-deck)_30%)] px-5 py-5 text-lit sm:mx-6 sm:px-10"
    >
      {play.view.trade ? <MarketDeck play={play} trade={play.view.trade} /> : <CallDeck play={play} />}
    </section>
  );
}

function useKeys(handlers: Record<string, () => void>) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, [contenteditable]") || e.metaKey || e.ctrlKey || e.altKey) return;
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

function MarketDeck({ play, trade }: { play: Play; trade: NonNullable<Play["view"]["trade"]> }) {
  const source = useDataSource();
  const player = usePlayer();
  const market = trade.market;
  const [side, setSide] = useState<Side | null>(null);
  const [stakeText, setStakeText] = useState("10");
  const [busy, setBusy] = useState(false);
  const stake = parseUsdc(stakeText);
  const quoted = useDebounced(stake, 250);
  const direction = side === "no" ? "usdcToNo" : "usdcToYes";
  const quote = useQuery({
    ...q.quote(source, market, direction, quoted ?? 0n),
    enabled: side !== null && quoted !== null && quoted > 0n,
  });
  const balance = player.balances?.usdc;
  const yesBps = trade.stage.priceBps;

  // A new market (the next round) starts with a fresh choice.
  useEffect(() => setSide(null), [market.address]);

  const pick = (s: Side) => {
    setSide(s);
    sound("press");
  };

  const problem =
    stake === null || stake <= 0n
      ? "Enter a stake"
      : player.playable && balance !== undefined && stake > balance
        ? "Not enough mUSDC"
        : side === null
          ? "Pick YES or NO"
          : quote.error
            ? quote.error.message
            : null;

  const start = async () => {
    if (problem || side === null || stake === null || !quote.data || busy) return;
    setBusy(true);
    try {
      const minOutput = (BigInt(quote.data.received) * (10_000n - SLIPPAGE_BPS)) / 10_000n;
      if (!player.playable) toast("INSERTING COIN", { description: "Funding your play wallet with mUSDC and fee SOL" });
      await player.buy(market, side, stake, minOutput);
      sound("coin");
      toast.success(`${side.toUpperCase()} · ${fmtUsdc(stake)} IN`, {
        description: `${fmtUsdc(quote.data.received)} shares on the ${clock(trade.round.windowStart, play.cab.timeZone)} minute`,
      });
    } catch (e) {
      sound("error");
      toast.error("NO SALE", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  useKeys({ y: () => pick("yes"), n: () => pick("no"), enter: () => void start() });

  return (
    <div className="grid items-center gap-6 lg:grid-cols-[1.35fr_1fr_1fr_1.3fr_1.1fr] lg:gap-7">
      <div>
        <label htmlFor="stake" className="block">
          <Cap>Stake · mUSDC</Cap>
        </label>
        <div className="flex items-center gap-3">
          <input
            id="stake"
            inputMode="decimal"
            autoComplete="off"
            value={stakeText}
            onChange={(e) => setStakeText(e.target.value)}
            className="led w-[5.5ch] bg-transparent font-seg text-[38px] outline-none focus-visible:rounded-md focus-visible:outline-3 focus-visible:outline-amber"
          />
        </div>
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
          {player.playable && balance !== undefined && (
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
        <Segment value={cents(yesBps)} className="mt-1 block text-[28px]" label={`${cents(yesBps)} cents`} />
      </ArcadeButton>
      <ArcadeButton
        tone="no"
        cap="NO"
        chosen={side === null ? null : side === "no"}
        onPress={() => pick("no")}
        keyHint="N"
      >
        {market.threshold} or less
        <Segment
          value={cents(10_000 - yesBps)}
          className="mt-1 block text-[28px]"
          label={`${cents(10_000 - yesBps)} cents`}
        />
      </ArcadeButton>
      <QuoteLines market={market} side={side} quote={quote.data} loading={quote.isFetching && !quote.data} />
      <StartButton
        label={busy ? (player.funding.state === "funding" ? "COIN…" : "SENDING") : "START"}
        detail={problem ?? `buy ${side} · ${stake !== null ? fmtUsdc(stake) : ""}`}
        disabled={problem !== null}
        busy={busy}
        onPress={() => void start()}
      />
    </div>
  );
}

function QuoteLines({
  market,
  side,
  quote,
  loading,
}: {
  market: Market;
  side: Side | null;
  quote: { received: string; fee: string; priceBeforeBps: number; priceAfterBps: number } | undefined;
  loading: boolean;
}) {
  if (side === null)
    return (
      <p className="text-[13px] font-semibold leading-relaxed text-dim">
        A share pays 1 mUSDC if you're right. Trading closes when the minute starts. Fee 2%, half to the verifiers.
      </p>
    );
  const sideWord = side === "yes" ? `over ${market.threshold}` : `${market.threshold} or less`;
  return (
    <dl className={cx("grid gap-1 text-[13px]", loading && "opacity-50")} aria-live="polite">
      <Row k="You get" v={quote ? `${fmtUsdc(quote.received)} ${side.toUpperCase()} shares` : "…"} />
      <Row k="Fee 2% (half to verifiers)" v={quote ? fmtUsdc(quote.fee) : "…"} />
      <Row k={`Pays if ${sideWord}`} v={quote ? `${fmtUsdc(quote.received)} mUSDC` : "…"} strong />
      <Row
        k="Price after"
        v={
          quote
            ? `${cents(side === "yes" ? quote.priceBeforeBps : 10_000 - quote.priceBeforeBps)}¢ → ${cents(side === "yes" ? quote.priceAfterBps : 10_000 - quote.priceAfterBps)}¢`
            : "…"
        }
      />
    </dl>
  );
}

function Row({ k, v, strong }: { k: string; v: string; strong?: boolean }) {
  return (
    <div className={cx("flex justify-between gap-3", strong && "text-[15px] text-amber")}>
      <dt>{k}</dt>
      <dd className="font-extrabold">{v}</dd>
    </div>
  );
}

/** No market taking trades: call the next counted round for free. */
function CallDeck({ play }: { play: Play }) {
  const { view, now, cab, feed } = play;
  const next = view.board.filter((r) => r.round.windowStart > now).at(-1)?.round;
  const line = next ? typicalCount(feed, next) : null;
  const mine = useMyRound(next?.address);
  const choose = (side: "over" | "under") => {
    if (!next || line === null) return;
    call(next.address, { side, line });
    sound("press");
  };
  useKeys({ y: () => choose("over"), n: () => choose("under") });
  if (!next || line === null)
    return (
      <p className="py-6 text-center font-display text-2xl font-black tracking-[0.08em] text-marquee">
        NO ROUNDS SCHEDULED ·{" "}
        {view.nextWindow !== null ? `NEXT AT ${clock(view.nextWindow, cab.timeZone)} ${cab.zoneLabel}` : "CAB CLOSED"}
      </p>
    );
  const chosen = mine.call?.side ?? null;
  return (
    <div className="grid items-center gap-6 lg:grid-cols-[1.6fr_1fr_1fr_1.4fr] lg:gap-8">
      <div>
        <p className="font-display text-2xl font-black leading-tight tracking-[0.04em] text-marquee">
          FREE PLAY · NO MARKET ON THIS ROUND
        </p>
        <p className="mt-1 text-[13px] font-semibold text-dim">
          Call the {clock(next.windowStart, cab.timeZone)} minute against its usual count. No money moves; your streak
          lives in this browser.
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
        more than {line} cars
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
          ? `Called ${chosen.toUpperCase()} ${line}. Result after the verifiers reveal.`
          : `Usual count for this hour: ${line}.`}
      </p>
    </div>
  );
}

/** The feed's mean count for the round's UTC hour, from its on-chain histogram (what a market's line would follow). */
function typicalCount(feed: Play["feed"], round: RoundSummary): number | null {
  const hour = new Date(round.windowStart * 1000).getUTCHours();
  const mean = feed.histogram.find((h) => h.hour === hour)?.mean;
  return mean === null || mean === undefined ? null : Number(mean);
}
