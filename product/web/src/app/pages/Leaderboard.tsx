import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { fmtUsdc } from "@/lib/game/money";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { usePlayer } from "@/lib/play/session";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";
import { boardName } from "@/lib/game/names";
import { explorerAddress } from "@/lib/explorer";
import { shortKey } from "@/lib/format";
import { TopBar } from "../shell/TopBar";
import { Fault, Loading } from "../shell/States";

export function LeaderboardPage() {
  const source = useDataSource();
  const player = usePlayer();
  const board = useQuery(q.leaderboard(source));
  if (board.error) return <Fault title="LEADERBOARD OFFLINE" error={board.error} />;
  if (!board.data) return <Loading />;
  return (
    <div className="min-h-dvh pb-16">
      <TopBar feed={null} cab={null} />
      <main className="mx-auto mt-8 max-w-3xl px-3 sm:px-6">
        <div className="rounded-cab border-4 border-ink bg-glass p-6 shadow-[0_10px_0_var(--color-shell-lo)] sm:p-10">
          <h1 className="text-center font-display text-[clamp(2rem,11vw,3rem)] font-black tracking-[0.08em] text-marquee sm:tracking-[0.14em]">
            LEADERBOARD
          </h1>
          <p className="mt-2 text-center text-sm font-semibold text-lit">
            Profit from recorded trades only. Transfers and faucet money never count.
          </p>
          <ol className="mt-8 grid gap-2">
            {board.data.length === 0 && (
              <li className="grid justify-items-center gap-4 rounded-xl border-2 border-dashed border-deck-line px-5 py-8 text-center">
                <p className="max-w-[46ch] text-[15px] font-semibold leading-relaxed text-lit">
                  Nobody on the board yet. A market opens on a camera once its counts are reliable (no more than 1 round
                  in 10 void); the first trader in profit takes the top spot.
                </p>
                <Link
                  to="/"
                  className="group inline-flex items-center gap-2.5 rounded-[12px] border-[3px] border-ink bg-amber px-4 py-2.5 font-display text-xl font-black tracking-[0.06em] text-ink shadow-[0_5px_0_var(--color-ink)] transition-transform hover:-translate-y-px active:translate-y-1 active:shadow-none"
                >
                  TRADE THE LIVE CAMERA
                  <ArrowRight
                    aria-hidden
                    className="size-5 transition-transform group-hover:translate-x-0.5"
                    strokeWidth={3}
                  />
                </Link>
              </li>
            )}
            {board.data.map((r) => {
              const you = r.wallet === player?.account.address;
              return (
                <li
                  key={r.wallet}
                  className={cx(
                    "grid grid-cols-[48px_80px_1fr_auto] items-center gap-4 rounded-lg px-3 py-2",
                    you && "bg-amber/15 outline-2 outline-amber",
                  )}
                >
                  <Segment value={String(r.rank)} width={2} className="text-2xl" />
                  <Segment value={boardName(r).text} kind={14} className="text-2xl" />
                  <span className="truncate font-mono text-xs text-dim">
                    <a
                      href={explorerAddress(r.wallet)}
                      target="_blank"
                      rel="noreferrer"
                      title={r.wallet}
                      aria-label={`Wallet ${r.wallet} on the Solana explorer`}
                      className="underline decoration-dotted underline-offset-2 hover:text-lit"
                    >
                      {shortKey(r.wallet)}
                    </a>{" "}
                    · {r.markets} markets {you && <b className="text-amber">· YOU</b>}
                  </span>
                  <Segment
                    value={fmtUsdc(r.profit, { sign: true })}
                    tone={BigInt(r.profit) >= 0n ? "green" : "red"}
                    className="text-2xl"
                  />
                </li>
              );
            })}
          </ol>
        </div>
      </main>
    </div>
  );
}
