import { useQuery } from "@tanstack/react-query";
import { fmtUsdc } from "@/lib/game/money";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { Cap, Panel } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { TopBar } from "../shell/TopBar";
import { Fault, Loading } from "../shell/States";

export function StatsPage() {
  const source = useDataSource();
  const stats = useQuery(q.stats(source));
  if (stats.error) return <Fault title="STATS OFFLINE" error={stats.error} />;
  if (!stats.data) return <Loading />;
  const s = stats.data;
  const rounds = s.feeds.reduce(
    (a, f) => ({
      opened: a.opened + f.rounds.opened,
      finalized: a.finalized + f.rounds.finalized,
      failed: a.failed + f.rounds.failed,
    }),
    { opened: 0, finalized: 0, failed: 0 },
  );
  return (
    <div className="min-h-dvh pb-16">
      <TopBar feed={null} cab={null} />
      <main className="mx-auto mt-8 grid max-w-5xl gap-5 px-3 sm:px-6 md:grid-cols-2">
        <Panel title="The game">
          <dl className="grid grid-cols-2 gap-4">
            <Stat k="Markets opened" v={String(s.markets.opened)} />
            <Stat k="Trades" v={String(s.markets.trades)} />
            <Stat k="Players" v={String(s.markets.traders)} />
            <Stat k="Volume · mUSDC" v={fmtUsdc(s.markets.volume)} />
            <Stat k="Paid YES" v={String(s.markets.resolvedYes)} />
            <Stat k="Paid NO" v={String(s.markets.resolvedNo)} />
          </dl>
        </Panel>
        <Panel title="The oracle">
          <dl className="grid grid-cols-2 gap-4">
            <Stat k="Rounds opened" v={String(rounds.opened)} />
            <Stat k="Counted" v={String(rounds.finalized)} />
            <Stat k="Void" v={String(rounds.failed)} tone="red" />
          </dl>
        </Panel>
        <Panel title="Verifiers" className="md:col-span-2">
          <table className="w-full text-left text-[13px]">
            <thead>
              <tr className="text-dim">
                <th className="py-1 font-extrabold">Verifier</th>
                <th className="font-extrabold">Stake</th>
                <th className="font-extrabold">Rounds</th>
                <th className="font-extrabold">Agreed</th>
                <th className="font-extrabold">Slashed</th>
              </tr>
            </thead>
            <tbody>
              {s.verifiers.map((v) => (
                <tr key={v.address} className="border-t border-deck-line">
                  <td className="py-2 font-mono text-xs">{v.address.slice(0, 8)}…</td>
                  <td>{fmtUsdc(v.stake)}</td>
                  <td>{v.roundsServed}</td>
                  <td>{v.agreements}</td>
                  <td>{fmtUsdc(v.slashed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-xs text-dim">All demo verifiers run on one machine today; anyone can run another.</p>
        </Panel>
      </main>
    </div>
  );
}

function Stat({ k, v, tone }: { k: string; v: string; tone?: "red" }) {
  return (
    <div>
      <dt>
        <Cap>{k}</Cap>
      </dt>
      <dd>
        <Segment value={v} {...(tone && { tone })} className="text-3xl" />
      </dd>
    </div>
  );
}
