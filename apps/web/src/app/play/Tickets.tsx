// The player's tickets: each market they hold shares in, what it pays, and COLLECT once it has paid out.
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import type { Market, Wallet } from "@/lib/api/types";
import { fmtUsdc } from "@/lib/game/money";
import { clock } from "@/lib/game/time";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { usePlayer } from "@/lib/play/session";
import { play as sound } from "@/lib/sound";
import { Panel } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";
import type { Play } from "./usePlay";

type Position = Wallet["markets"][number];

/** What a held position is, for the player. */
export type TicketState =
  { kind: "waiting" } | { kind: "won"; pays: bigint; collected: false } | { kind: "collected" } | { kind: "lost" };

export function ticketState(p: Position, m: Market): TicketState {
  const yes = BigInt(p.yes);
  const no = BigInt(p.no);
  if (m.status === "unresolved") return { kind: "waiting" };
  const winning = m.status === "yes" ? yes : no;
  if (winning > 0n) return { kind: "won", pays: winning, collected: false };
  // Nothing left on the winning side: either collected (profit recorded) or the position was on the losing side.
  return BigInt(p.profit) > 0n ? { kind: "collected" } : { kind: "lost" };
}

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
            <Ticket key={m.address} position={p} market={m} timeZone={play.cab.timeZone} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function Ticket({ position, market, timeZone }: { position: Position; market: Market; timeZone: string }) {
  const player = usePlayer();
  const [busy, setBusy] = useState(false);
  const yes = BigInt(position.yes);
  const no = BigInt(position.no);
  const side = yes >= no ? "YES" : "NO";
  const shares = yes >= no ? yes : no;
  const state = ticketState(position, market);
  const collect = async () => {
    setBusy(true);
    try {
      await player.collect(market);
      sound("win");
      toast.success("COLLECTED", { description: `${state.kind === "won" ? fmtUsdc(state.pays) : ""} mUSDC added` });
    } catch (e) {
      sound("error");
      toast.error("COULDN'T COLLECT", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <li
      className={cx(
        "relative grid grid-cols-[1fr_auto] gap-x-3 rounded-md bg-paper py-3 pl-4 pr-3 text-ink",
        state.kind === "lost" && "opacity-60",
      )}
    >
      <div>
        <b
          className={cx("font-display text-xl font-black tracking-[0.04em]", side === "YES" ? "text-yes" : "text-ink")}
        >
          {side} · {side === "YES" ? `OVER ${market.threshold}` : `${market.threshold} OR LESS`}
        </b>
        <span className="block text-xs font-semibold opacity-75">
          {clock(market.opened?.windowStart ?? market.windowStart, timeZone)} round · {fmtUsdc(shares)} shares
          {market.attempts > 1 &&
            market.status === "unresolved" &&
            ` · rolled to ${clock(market.windowStart, timeZone)}`}
        </span>
      </div>
      <div className="flex min-w-[84px] flex-col items-end justify-center border-l-2 border-dashed border-paper-line pl-3 text-right text-[10px] font-extrabold tracking-[0.06em]">
        {state.kind === "waiting" && (
          <>
            <span>PAYS IF {side}</span>
            <Segment value={fmtUsdc(shares)} tone="ink" className="mt-1 text-lg" />
          </>
        )}
        {state.kind === "won" && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void collect()}
            className="rounded-lg border-[3px] border-ink bg-amber px-2.5 py-1.5 font-display text-base font-black tracking-[0.06em] shadow-[0_4px_0_var(--color-ink)] active:translate-y-1 active:shadow-none disabled:opacity-60"
          >
            {busy ? "…" : `COLLECT ${fmtUsdc(state.pays)}`}
          </button>
        )}
        {state.kind === "collected" && <>PAID</>}
        {state.kind === "lost" && <>MISSED</>}
      </div>
    </li>
  );
}

export function HighScores() {
  const source = useDataSource();
  const board = useQuery(q.leaderboard(source));
  const player = usePlayer();
  const rows = board.data?.slice(0, 5) ?? [];
  return (
    <Panel
      title="High scores"
      action={
        <Link to="/scores" className="text-xs font-extrabold tracking-[0.12em] text-amber underline">
          ALL
        </Link>
      }
    >
      <ol className="grid gap-1.5 text-[13px]">
        {rows.map((r) => (
          <li key={r.wallet} className="grid grid-cols-[20px_48px_1fr] items-baseline gap-2">
            <span className="font-extrabold text-dim">{r.rank}</span>
            <span className="font-display text-base font-black tracking-[0.08em] text-amber">{initials(r.wallet)}</span>
            <span
              className={cx("text-right font-extrabold", BigInt(r.profit) >= 0n ? "text-led-green" : "text-led-red")}
            >
              {fmtUsdc(r.profit, { sign: true })}
              {r.wallet === player.account.address && <span className="ml-1.5 text-amber">YOU</span>}
            </span>
          </li>
        ))}
      </ol>
    </Panel>
  );
}

/** Arcade initials for a wallet: the first three letters of its address (until a player saves a name). */
export const initials = (wallet: string): string =>
  wallet
    .replace(/[^A-Za-z]/g, "")
    .slice(0, 3)
    .toUpperCase();
