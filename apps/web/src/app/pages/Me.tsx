import { useQuery } from "@tanstack/react-query";
import { callRecord, type Call } from "@/lib/game/calls";
import { fmtUsdc } from "@/lib/game/money";
import { clock } from "@/lib/game/time";
import { useMyRounds } from "@/lib/play/calls";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { usePlayer } from "@/lib/play/session";
import { Cap, Panel } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { Ticket } from "../play/Tickets";
import { TopBar } from "../shell/TopBar";
import { Fault, Loading } from "../shell/States";
import { cabOf } from "@/lib/cabs";

export function Me() {
  const source = useDataSource();
  const player = usePlayer();
  const wallet = useQuery(q.wallet(source, player.account.address));
  const markets = useQuery(q.allMarkets(source));
  const record = callRecord(useMyRounds());
  const error = wallet.error ?? markets.error;
  if (error) return <Fault title="TICKETS OFFLINE" error={error} />;
  if (!wallet.data || !markets.data) return <Loading />;
  const held = wallet.data.markets.flatMap((p) => {
    const m = markets.data.find((x) => x.address === p.market);
    return m ? [{ p, m }] : [];
  });
  return (
    <div className="min-h-dvh pb-16">
      <TopBar feed={null} cab={null} />
      <main className="mx-auto mt-8 grid max-w-4xl gap-5 px-3 sm:px-6 md:grid-cols-[1fr_1.4fr]">
        <Panel title="Player 1">
          <dl className="grid gap-3">
            <div>
              <dt>
                <Cap>Credit · mUSDC</Cap>
              </dt>
              <dd>
                <Segment value={player.balances ? fmtUsdc(player.balances.usdc) : "0.00"} className="text-4xl" />
              </dd>
            </div>
            <div>
              <dt>
                <Cap>Score · profit</Cap>
              </dt>
              <dd>
                <Segment
                  value={fmtUsdc(wallet.data.profit, { sign: true })}
                  tone={BigInt(wallet.data.profit) >= 0n ? "green" : "red"}
                  className="text-3xl"
                />
              </dd>
            </div>
          </dl>
          <p className="break-all font-mono text-[11px] text-dim">{player.account.address}</p>
          <p className="text-xs text-dim">
            Play money on Solana devnet. It has no value and can't be withdrawn to a bank.
          </p>
        </Panel>
        <Panel title="All tickets">
          {held.length === 0 ? (
            <p className="text-[13px] text-dim">No tickets yet.</p>
          ) : (
            <ul className="grid gap-2.5">
              {held
                .sort((a, b) => b.m.windowStart - a.m.windowStart)
                .map(({ p, m }) => (
                  <Ticket
                    key={m.address}
                    position={p}
                    market={m}
                    timeZone={cabOf({ name: m.feedName ?? "" }).timeZone}
                  />
                ))}
            </ul>
          )}
        </Panel>
        <Panel title="Free calls" className="md:col-span-2">
          {record.calls.length === 0 ? (
            <p className="text-[13px] text-dim">
              No calls yet. Between markets, call a round over or under its usual count for free.
            </p>
          ) : (
            <div className="grid gap-4 sm:grid-cols-[auto_1fr] sm:gap-8">
              <dl className="grid grid-cols-3 gap-4 sm:grid-cols-1 sm:gap-2">
                <div>
                  <dt>
                    <Cap>Streak</Cap>
                  </dt>
                  <dd>
                    <Segment value={String(record.streak)} width={2} tone="green" className="text-3xl" />
                  </dd>
                </div>
                <div>
                  <dt>
                    <Cap>Best</Cap>
                  </dt>
                  <dd>
                    <Segment value={String(record.best)} width={2} className="text-3xl" />
                  </dd>
                </div>
                <div>
                  <dt>
                    <Cap>Won–lost</Cap>
                  </dt>
                  <dd className="font-display text-2xl font-black">
                    {record.won}–{record.lost}
                  </dd>
                </div>
              </dl>
              <ul className="grid content-start gap-1.5 text-[13px] font-bold">
                {record.calls.slice(0, 12).map(({ round, call }) => (
                  <li key={round} className="flex justify-between gap-3 border-b border-deck-2 pb-1.5">
                    <span>
                      {call.windowStart !== undefined ? clock(call.windowStart, LOCAL) : "earlier"} ·{" "}
                      {call.side === "over" ? `over ${call.line}` : `${call.line} or fewer`}
                    </span>
                    <span className={resultTone(call)}>{resultText(call)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Panel>
      </main>
    </div>
  );
}

const LOCAL = Intl.DateTimeFormat().resolvedOptions().timeZone;

function resultText(call: Call): string {
  const r = call.result;
  if (!r) return "waiting for the count";
  if (r.kind === "void") return "round void";
  return `${r.kind === "won" ? "called it" : "missed"} · count ${r.value}`;
}

const resultTone = (call: Call) =>
  call.result?.kind === "won" ? "text-led-green" : call.result?.kind === "lost" ? "text-led-red" : "text-dim";
