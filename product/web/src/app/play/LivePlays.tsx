// Who is playing the market on stage: its latest buys and sells, newest first, as arcade initials, the side, the
// stake and how long ago. The keeper's own liquidity moves are not plays and are left out.
import { useQuery } from "@tanstack/react-query";
import type { Trade } from "@/lib/api/types";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { fmtUsdc } from "@/lib/game/money";
import { usePlayer } from "@/lib/play/session";
import { Panel } from "@/ui/Panel";
import { boardName } from "@/lib/game/names";
import type { Play } from "./usePlay";

export function LivePlays({ play }: { play: Play }) {
  const f = play.stage.featured;
  const market = f.mode === "bet" ? f.row.market : f.mode === "journey" ? f.market : null;
  const source = useDataSource();
  const player = usePlayer();
  const trades = useQuery({ ...q.trades(source, market?.address ?? ""), enabled: market !== null });
  if (!market) return null;
  const plays = (trades.data ?? []).filter((t) => !t.house).slice(0, 6);
  return (
    <Panel title="Live trades">
      {plays.length === 0 ? (
        <p className="text-[13px] text-dim">
          {trades.isPending
            ? "Reading trades…"
            : trades.isError
              ? "Couldn't load the trades. Trying again…"
              : "No trades yet. Be the first."}
        </p>
      ) : (
        <ol className="grid gap-1.5 text-[13px]">
          {plays.map((t) => {
            const p = describe(t);
            return (
              <li key={`${t.tx.signature}`} className="grid grid-cols-[48px_1fr_auto] items-baseline gap-2">
                <span className="font-display text-base font-black tracking-[0.08em] text-amber">
                  {t.trader === player?.account.address
                    ? "YOU"
                    : boardName({ wallet: t.trader, initials: t.initials }).text}
                </span>
                <span className="font-extrabold">
                  <span className={p.side === "YES" ? "text-yes-hi" : "text-no"}>
                    {p.verb} {p.side}
                  </span>{" "}
                  {fmtUsdc(p.stake)}
                </span>
                <span className="text-right text-[11px] font-bold text-dim">{ago(play.now, t.tx.at)}</span>
              </li>
            );
          })}
        </ol>
      )}
      {trades.isError && plays.length > 0 && (
        <p className="mt-2 text-[11px] font-bold text-dim">Not updating: couldn't reach the server. Trying again…</p>
      )}
    </Panel>
  );
}

/** A swap from the trader's side: bought or sold which outcome, for how much collateral. */
function describe(t: Trade): { verb: "BUY" | "SELL" | "SWITCH"; side: "YES" | "NO"; stake: bigint } {
  const collateral = BigInt(t.collateral);
  const yes = BigInt(t.yes);
  const side = t.direction === "usdcToYes" || t.direction === "yesToUsdc" || t.direction === "noToYes" ? "YES" : "NO";
  if (collateral < 0n) return { verb: "BUY", side, stake: -collateral };
  if (collateral > 0n) return { verb: "SELL", side, stake: collateral };
  return { verb: "SWITCH", side, stake: yes < 0n ? -yes : yes };
}

const ago = (now: number, at: number | null): string => {
  if (at === null) return "just now";
  const s = Math.max(0, now - at);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
};
