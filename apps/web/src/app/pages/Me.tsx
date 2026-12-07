import { useQuery } from "@tanstack/react-query";
import { fmtUsdc } from "@/lib/game/money";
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
      </main>
    </div>
  );
}
