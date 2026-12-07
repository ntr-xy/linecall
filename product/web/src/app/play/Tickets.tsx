// The player's tickets: each market they hold shares in, what it pays, and COLLECT once it has paid out.
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Market, Wallet } from "@/lib/api/types";
import type { Cab } from "@/lib/cabs";
import { fmtUsdc } from "@/lib/game/money";
import { clock } from "@/lib/game/time";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { usePlayer } from "@/lib/play/session";
import { useCollect } from "@/lib/play/useCollect";
import { sideLine, ticketOf } from "@/lib/game/ticket";
import { boardName } from "@/lib/game/names";
import { ReceiptLink } from "../proof/ReceiptLink";
import { Panel } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";
import type { Play } from "./usePlay";

type Position = Wallet["markets"][number];

export function Tickets({ play }: { play: Play }) {
  const held = (play.wallet?.markets ?? [])
    .map((p) => ({ p, m: play.markets.find((m) => m.address === p.market) }))
    .filter((x): x is { p: Position; m: Market } => x.m !== undefined)
    .sort((a, b) => b.m.windowStart - a.m.windowStart)
    .slice(0, 4);
  return (
    <Panel
      title="Your tickets"
      action={
        <Link to="/me" className="text-xs font-extrabold tracking-[0.12em] text-amber underline">
          ALL
        </Link>
      }
    >
      {held.length === 0 ? (
        <p className="text-[13px] font-semibold leading-relaxed text-dim">
          No tickets yet. Pick YES or NO on the deck and press START.
        </p>
      ) : (
        <ul className="grid gap-2.5">
          {held.map(({ p, m }) => (
            <Ticket key={m.address} position={p} market={m} cab={play.cab} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

/** `cab`: the market's cabinet, whose zone its times are shown and labelled in. */
export function Ticket({
  position,
  market,
  cab,
}: {
  position: Position;
  market: Market;
  cab: Pick<Cab, "timeZone" | "zoneLabel">;
}) {
  const { timeZone } = cab;
  const { collect, busy } = useCollect();
  const { side, shares, other, state } = ticketOf(position, market);
  const Side = side === null ? "SOLD" : side.toUpperCase();
  return (
    <li
      className={cx(
        "relative grid grid-cols-[1fr_auto] gap-x-3 rounded-md bg-paper py-3 pl-4 pr-3 text-ink",
        (state.kind === "lost" || state.kind === "cashedOut") && "opacity-60",
      )}
    >
      <div className="min-w-0">
        <b
          className={cx("font-display text-xl font-black tracking-[0.04em]", side === "yes" ? "text-yes" : "text-ink")}
        >
          {state.kind === "cashedOut"
            ? `CASHED OUT · ${state.played.toUpperCase()} · ${sideLine(state.played, market.threshold)}`
            : side === null
              ? `OVER ${market.threshold}?`
              : `${Side} · ${sideLine(side, market.threshold)}`}
        </b>
        <span className="block text-xs font-semibold opacity-75">
          {clock(market.opened?.windowStart ?? market.windowStart, timeZone)} {cab.zoneLabel} round
          {shares > 0n && ` · ${fmtUsdc(shares)} shares`}
          {market.attempts > 1 &&
            market.status === "unresolved" &&
            ` · rolled to ${clock(market.windowStart, timeZone)}`}
          {market.status !== "unresolved" && (
            <>
              {" · "}
              <ReceiptLink market={market} className="underline underline-offset-2">
                receipt
              </ReceiptLink>
            </>
          )}
        </span>
      </div>
      <div className="flex min-w-[84px] flex-col items-end justify-center border-l-2 border-dashed border-paper-line pl-3 text-right text-[10px] font-extrabold tracking-[0.06em]">
        {state.kind === "waiting" && (
          <>
            <span>PAYS IF {Side}</span>
            <Segment value={fmtUsdc(shares)} tone="ink" className="mt-1 text-lg" />
            {other > 0n && <span className="mt-1">{fmtUsdc(other)} IF NOT</span>}
          </>
        )}
        {state.kind === "won" && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void collect([{ market, pays: state.pays }])}
            className="rounded-lg border-[3px] border-ink bg-amber px-2.5 py-1.5 font-display text-base font-black tracking-[0.06em] shadow-[0_4px_0_var(--color-ink)] active:translate-y-1 active:shadow-none disabled:opacity-60"
          >
            {busy ? "…" : `COLLECT ${fmtUsdc(state.pays)}`}
          </button>
        )}
        {(state.kind === "collected" || state.kind === "lost" || state.kind === "cashedOut") && (
          <>
            <span>{state.kind === "collected" ? "PAID" : state.kind === "lost" ? "MISSED" : "CASHED OUT"}</span>
            <span className="mt-1 font-display text-lg font-black tracking-normal">
              {fmtUsdc(position.profit, { sign: true })}
            </span>
            {state.kind === "collected" && BigInt(position.profit) > 0n && (
              <Link to="/win/$market" params={{ market: market.address }} className="mt-1 underline underline-offset-2">
                SHARE
              </Link>
            )}
          </>
        )}
      </div>
    </li>
  );
}

export function Leaderboard() {
  const source = useDataSource();
  const board = useQuery(q.leaderboard(source));
  const player = usePlayer();
  const rows = board.data?.slice(0, 5) ?? [];
  return (
    <Panel
      title="Leaderboard"
      action={
        <Link to="/leaderboard" className="text-xs font-extrabold tracking-[0.12em] text-amber underline">
          ALL
        </Link>
      }
    >
      <ol className="grid gap-1.5 text-[13px]">
        {board.data === undefined ? (
          <li className="font-semibold text-dim">Loading the board…</li>
        ) : (
          rows.length === 0 && (
            <li className="font-semibold leading-relaxed text-lit">
              Nobody on the board yet. Trade a minute and take the top spot.
            </li>
          )
        )}
        {rows.map((r) => (
          <li key={r.wallet} className="grid grid-cols-[20px_48px_1fr] items-baseline gap-2">
            <span className="font-extrabold text-dim">{r.rank}</span>
            <span className="font-display text-base font-black tracking-[0.08em] text-amber">{boardName(r).text}</span>
            <span
              className={cx("text-right font-extrabold", BigInt(r.profit) >= 0n ? "text-led-green" : "text-led-red")}
            >
              {fmtUsdc(r.profit, { sign: true })}
              {r.wallet === player?.account.address && <span className="ml-1.5 text-amber">YOU</span>}
            </span>
          </li>
        ))}
      </ol>
    </Panel>
  );
}
