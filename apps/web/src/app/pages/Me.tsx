import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { callRecord, type Call } from "@/lib/game/calls";
import { fmtUsdc } from "@/lib/game/money";
import { clock } from "@/lib/game/time";
import { useMyRounds } from "@/lib/play/calls";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import type { Player } from "@/lib/play/session";
import { Cap, Panel } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { useIdentity, usePlayerName } from "@/lib/play/identity";
import { useCollect } from "@/lib/play/useCollect";
import { ticketOf } from "@/lib/game/ticket";
import { InitialsEntry } from "../play/InitialsEntry";
import { Ticket } from "../play/Tickets";
import { TopBar } from "../shell/TopBar";
import { Fault, Loading, WithPlayer } from "../shell/States";
import { cabOf } from "@/lib/cabs";

export function Me() {
  return <WithPlayer>{(player) => <MePage player={player} />}</WithPlayer>;
}

function MePage({ player }: { player: Player }) {
  const source = useDataSource();
  const wallet = useQuery(q.wallet(source, player.account.address));
  const markets = useQuery(q.allMarkets(source));
  const record = callRecord(useMyRounds());
  const { collect, busy } = useCollect();
  const error = wallet.error ?? markets.error;
  if (error) return <Fault title="TICKETS OFFLINE" error={error} />;
  if (!wallet.data || !markets.data) return <Loading />;
  const held = wallet.data.markets
    .flatMap((p) => {
      const m = markets.data.find((x) => x.address === p.market);
      return m ? [{ p, m, state: ticketOf(p, m).state }] : [];
    })
    .sort((a, b) => b.m.windowStart - a.m.windowStart);
  const winnings = held.flatMap(({ m, state }) => (state.kind === "won" ? [{ market: m, pays: state.pays }] : []));
  const toCollect = winnings.reduce((sum, w) => sum + w.pays, 0n);
  const groups = [
    { title: "To collect", rows: held.filter((h) => h.state.kind === "won") },
    { title: "Playing", rows: held.filter((h) => h.state.kind === "waiting") },
    { title: "Past rounds", rows: held.filter((h) => h.state.kind !== "won" && h.state.kind !== "waiting") },
  ].filter((g) => g.rows.length > 0);
  return (
    <div className="min-h-dvh pb-16">
      <TopBar feed={null} cab={null} />
      <main className="mx-auto mt-8 grid max-w-4xl gap-5 px-3 sm:px-6 md:grid-cols-[1fr_1.4fr]">
        <PlayerCard player={player} profit={wallet.data.profit}>
          {held.length > 0 ? (
            <InitialsEntry current={wallet.data.initials} />
          ) : (
            <p className="text-[13px] font-semibold text-dim">Play a round to put your initials on the board.</p>
          )}
          <SaveProgress />
        </PlayerCard>
        <Panel
          title="All tickets"
          action={
            winnings.length > 1 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void collect(winnings)}
                className="rounded-lg border-[3px] border-ink bg-amber px-3 py-1.5 font-display text-base font-black tracking-[0.06em] text-ink shadow-[0_4px_0_var(--color-ink)] active:translate-y-1 active:shadow-none disabled:opacity-60"
              >
                {busy ? "COLLECTING…" : `COLLECT ALL · ${fmtUsdc(toCollect)}`}
              </button>
            )
          }
        >
          {held.length === 0 ? (
            <p className="text-[13px] text-dim">No tickets yet.</p>
          ) : (
            groups.map((g) => (
              <section key={g.title} aria-label={g.title} className="grid gap-2">
                <Cap>
                  {g.title} · {g.rows.length}
                </Cap>
                <ul className="grid gap-2.5">
                  {g.rows.map(({ p, m }) => (
                    <Ticket
                      key={m.address}
                      position={p}
                      market={m}
                      timeZone={cabOf({ name: m.feedName ?? "" }).timeZone}
                    />
                  ))}
                </ul>
              </section>
            ))
          )}
        </Panel>
        <Panel title="Free calls" className="md:col-span-2">
          {record.calls.length === 0 ? (
            <p className="text-[13px] text-dim">
              No calls yet. Between markets, call a round over or under its usual count for free.
            </p>
          ) : (
            <div className="grid gap-5 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-10">
              <dl className="grid grid-cols-4 gap-4 self-start rounded-xl border-2 border-deck-line bg-glass p-4 sm:grid-cols-2 sm:gap-x-6">
                <Readout k="Streak" v={record.streak} tone="green" />
                <Readout k="Best" v={record.best} />
                <Readout k="Won" v={record.won} tone="green" />
                <Readout k="Lost" v={record.lost} tone="red" />
              </dl>
              <ul className="grid content-start gap-1.5 text-[13px] font-bold">
                {record.calls.slice(0, 12).map(({ round, call }) => (
                  <CallRow key={round} round={round} call={call} />
                ))}
              </ul>
            </div>
          )}
        </Panel>
      </main>
    </div>
  );
}

/** The player's card: who the cabinet calls them, their credit and score on a segment display, and their wallet. */
function PlayerCard({ player, profit, children }: { player: Player; profit: string; children: ReactNode }) {
  const name = usePlayerName();
  const identity = useIdentity();
  const score = BigInt(profit);
  return (
    <section aria-labelledby="player-name" className="deck-panel flex flex-col gap-4 p-4">
      <header className="flex items-center gap-3">
        {identity?.kind === "saved" && identity.avatar && (
          <img src={identity.avatar} alt="" className="size-10 rounded-full border-[3px] border-amber" />
        )}
        <h1
          id="player-name"
          className="min-w-0 break-words font-display text-4xl font-black uppercase leading-none tracking-[0.12em] text-marquee"
        >
          {name}
        </h1>
      </header>
      <dl className="grid gap-3 rounded-xl border-2 border-deck-line bg-glass px-4 py-3.5">
        <div className="grid gap-1.5">
          <dt>
            <Cap>
              Credit · <span className="normal-case">mUSDC</span>
            </Cap>
          </dt>
          <dd>
            {player.balances ? (
              <Segment value={fmtUsdc(player.balances.usdc)} width={8} className="text-4xl" />
            ) : (
              <Segment value="--.--" width={8} label="not read yet" className="text-4xl" />
            )}
          </dd>
        </div>
        <div className="grid gap-1.5 border-t-2 border-dashed border-deck-line pt-3">
          <dt>
            <Cap>Score · profit</Cap>
          </dt>
          <dd>
            <Segment
              value={fmtUsdc(score, { sign: true })}
              width={8}
              tone={score >= 0n ? "green" : "red"}
              className="text-3xl"
            />
          </dd>
        </div>
      </dl>
      {children}
      <div className="grid gap-1">
        <Cap>Wallet</Cap>
        <p className="break-all font-mono text-[11px] text-lit">{player.account.address}</p>
      </div>
      <p className="text-xs text-dim">Play money on Solana devnet. It has no value and can't be withdrawn to a bank.</p>
    </section>
  );
}

function Readout({ k, v, tone }: { k: string; v: number; tone?: "green" | "red" }) {
  return (
    <div className="grid gap-1.5">
      <dt>
        <Cap>{k}</Cap>
      </dt>
      <dd>
        <Segment value={String(v)} width={2} {...(tone && { tone })} className="text-3xl" />
      </dd>
    </div>
  );
}

/** One free call: its minute in its cab's own time, labelled with the zone (read from the round, which says which
 *  cab it was on), the call, and how it went. */
function CallRow({ round, call }: { round: string; call: Call }) {
  const source = useDataSource();
  // A round's cab and minute never change: read it once.
  const r = useQuery({ ...q.round(source, round), refetchInterval: false, staleTime: Infinity });
  const cab = r.data ? cabOf({ name: r.data.feedName ?? "" }) : null;
  return (
    <li className="flex justify-between gap-3 border-b border-deck-2 pb-1.5">
      <span>
        {r.data && cab ? (
          <time dateTime={new Date(r.data.windowStart * 1000).toISOString()}>
            {clock(r.data.windowStart, cab.timeZone)} {cab.zoneLabel}
          </time>
        ) : r.error ? (
          <span className="text-dim">time unreadable</span>
        ) : (
          <span className="text-dim">--:--</span>
        )}{" "}
        · {call.side === "over" ? `over ${call.line}` : `${call.line} or fewer`}
      </span>
      <span className={resultTone(call)}>{resultText(call)}</span>
    </li>
  );
}

function resultText(call: Call): string {
  const r = call.result;
  if (!r) return "waiting for the count";
  if (r.kind === "void") return "round void";
  return `${r.kind === "won" ? "called it" : "missed"} · count ${r.value}`;
}

const resultTone = (call: Call) =>
  call.result?.kind === "won" ? "text-led-green" : call.result?.kind === "lost" ? "text-led-red" : "text-dim";

/** A guest keeps this browser's wallet on any device by logging in; a saved player sees who they are saved as. */
function SaveProgress() {
  const identity = useIdentity();
  if (identity === null || identity.kind === "simulated") return null;
  if (identity.kind === "saved")
    return (
      <p className="text-[13px] font-semibold text-lit">
        Saved{identity.name ? ` as ${identity.name}` : ""}. Log in on any device to play with this wallet.
      </p>
    );
  return (
    <div className="grid gap-2 rounded-lg border-2 border-deck-line p-3">
      <p className="text-[13px] font-semibold leading-relaxed text-lit">
        You're playing as a guest: this browser holds your wallet. Save progress with your email to keep the same wallet
        and tickets on any device.
      </p>
      <button
        type="button"
        onClick={identity.save}
        className="justify-self-start rounded-[10px] border-2 border-ink bg-yes px-3.5 py-2 text-xs font-extrabold tracking-[0.1em] text-white"
      >
        SAVE PROGRESS
      </button>
    </div>
  );
}
