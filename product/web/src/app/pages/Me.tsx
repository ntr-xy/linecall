import { useQuery } from "@tanstack/react-query";
import { useOwnWallet } from "@/lib/play/ownWallet";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ArrowUpRight, Check, Copy, LogOut } from "lucide-react";
import { explorerAddress } from "@/lib/explorer";
import { callRecord, type Call } from "@/lib/game/calls";
import { fmtUsdc } from "@/lib/game/money";
import { clock } from "@/lib/game/time";
import { useMyRounds } from "@/lib/play/calls";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import type { Player } from "@/lib/play/session";
import { Cap, Panel } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { useIdentity } from "@/lib/play/identity";
import { playMoneyRule, useDripTerms } from "@/lib/play/dripTerms";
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
  const wallet = useOwnWallet(player.account);
  const markets = useQuery(q.allMarkets(source));
  const record = callRecord(useMyRounds());
  const { collect, busy } = useCollect();
  const error = wallet.error ?? markets.error;
  if (error) return <Fault title="PORTFOLIO OFFLINE" error={error} />;
  if (!wallet.data || !markets.data) return <Loading />;
  const held = wallet.data.markets
    .flatMap((p) => {
      const m = markets.data.find((x) => x.address === p.market);
      return m ? [{ p, m, state: ticketOf(p, m).state }] : [];
    })
    .sort((a, b) => b.m.windowStart - a.m.windowStart);
  const winnings = held.flatMap(({ m, state }) => (state.kind === "won" ? [{ market: m, pays: state.pays }] : []));
  const toCollect = winnings.reduce((sum, w) => sum + w.pays, 0n);
  const open = held.filter((h) => h.state.kind === "waiting").length;
  const groups = [
    { title: "To collect", rows: held.filter((h) => h.state.kind === "won") },
    { title: "Open", rows: held.filter((h) => h.state.kind === "waiting") },
    { title: "Past rounds", rows: held.filter((h) => h.state.kind !== "won" && h.state.kind !== "waiting") },
  ].filter((g) => g.rows.length > 0);
  const score = BigInt(wallet.data.profit);
  return (
    <div className="min-h-dvh pb-24 lg:pb-16">
      <TopBar feed={null} cab={null} />
      <main className="mx-auto mt-8 grid max-w-5xl gap-5 px-3 sm:px-6">
        <PlayerCard player={player} initials={wallet.data.initials} />
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[18px] border-[3px] border-ink bg-ink shadow-[0_6px_0_-1px_var(--color-shell-lo),0_14px_28px_-8px_oklch(0.3_0.12_40/0.55)] md:grid-cols-4">
          <Stat
            k={
              <>
                Balance · <span className="normal-case">mUSDC</span>
              </>
            }
          >
            {player.balances ? (
              <Segment value={fmtUsdc(player.balances.usdc)} className="text-3xl" />
            ) : (
              <Segment value="--.--" label="not read yet" className="text-3xl" />
            )}
          </Stat>
          <Stat k="Profit / loss" note="Settled trades, plus open ones at what they'd sell for now.">
            <Segment value={fmtUsdc(score, { sign: true })} tone={score >= 0n ? "green" : "red"} className="text-3xl" />
          </Stat>
          <Stat k="Open trades">
            <Segment value={String(open)} className="text-3xl" />
          </Stat>
          <Stat k="To collect">
            <Segment value={fmtUsdc(toCollect)} tone={toCollect > 0n ? "green" : "amber"} className="text-3xl" />
          </Stat>
        </dl>
        <Panel
          title="Your trades"
          action={
            winnings.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void collect(winnings)}
                className="rounded-lg border-[3px] border-ink bg-amber px-3 py-1.5 font-display text-base font-black tracking-[0.06em] text-ink shadow-[0_4px_0_var(--color-ink)] active:translate-y-1 active:shadow-none disabled:opacity-60"
              >
                {busy ? "COLLECTING…" : `COLLECT ${winnings.length > 1 ? "ALL " : ""}· ${fmtUsdc(toCollect)}`}
              </button>
            )
          }
        >
          {held.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border-2 border-dashed border-deck-line p-5">
              <p className="max-w-[46ch] text-[15px] font-semibold leading-relaxed text-lit">
                No trades yet. Pick YES or NO on the live camera: your trades, what they pay and what's ready to collect
                show up here.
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
            </div>
          ) : (
            groups.map((g) => (
              <section key={g.title} aria-label={g.title} className="grid gap-2">
                <Cap>
                  {g.title} · {g.rows.length}
                </Cap>
                <ul className="grid gap-2.5 md:grid-cols-2">
                  {g.rows.map(({ p, m }) => (
                    <Ticket key={m.address} position={p} market={m} cab={cabOf({ name: m.feedName ?? "" })} />
                  ))}
                </ul>
              </section>
            ))
          )}
        </Panel>
        <Panel title="Free calls">
          {record.calls.length === 0 ? (
            <p className="text-[13px] font-semibold leading-relaxed text-dim">
              No calls yet. When a round has no market, you can still call it over or under its usual count for free.
              Your streak is kept in this browser.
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

/** One figure on the portfolio's meter strip: its label, the readout, and what it counts when that needs saying. */
function Stat({ k, note, children }: { k: ReactNode; note?: string; children: ReactNode }) {
  return (
    <div className="grid content-start gap-1.5 bg-glass px-4 py-3.5">
      <dt>
        <Cap>{k}</Cap>
      </dt>
      <dd className="grid gap-1">
        {children}
        {note && <span className="text-xs leading-snug text-dim">{note}</span>}
      </dd>
    </div>
  );
}

/**
 * Who the player is: the initials the boards show them by (entered or changed right here), the wallet behind them
 * (copy it, or open it on the explorer), and the account it belongs to, with the way out beside it.
 */
function PlayerCard({ player, initials }: { player: Player; initials: string | null }) {
  const identity = useIdentity();
  const terms = useDripTerms();
  const address = player.account.address;
  return (
    <section
      aria-labelledby="player-name"
      className="deck-panel grid gap-5 p-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] md:gap-8"
    >
      <div className="grid content-start gap-3">
        <h1 id="player-name" className="sr-only">
          {initials ? `Portfolio of ${initials}` : "Your portfolio"}
        </h1>
        <InitialsEntry current={initials} />
        <p className="text-xs leading-relaxed text-dim">
          Three letters or digits: what the leaderboard and live trades show instead of your wallet. Change them any
          time.
        </p>
      </div>
      <div className="grid content-start gap-4">
        <div className="grid gap-1.5">
          <Cap>Wallet · Solana devnet</Cap>
          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 break-all rounded-lg bg-glass px-3 py-2 font-mono text-[13px] text-lit">
              {address}
            </code>
            <CopyButton text={address} />
            <a
              href={explorerAddress(address)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-10 items-center gap-1.5 rounded-[10px] border-2 border-deck-line px-3 text-xs font-extrabold tracking-[0.1em] text-lit transition-colors hover:border-amber hover:text-amber"
            >
              EXPLORER
              <ArrowUpRight aria-hidden className="size-4" strokeWidth={2.75} />
              <span className="sr-only"> (Solana Explorer, opens in a new tab)</span>
            </a>
          </div>
        </div>
        {identity?.kind === "player" && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-deck-line p-3">
            <p className="min-w-0 text-[13px] font-semibold leading-relaxed text-lit">
              Signed in
              {identity.email ? (
                <>
                  {" "}
                  as <span className="break-all">{identity.email}</span>
                </>
              ) : (
                ""
              )}
              . Use the same email on any device to get this wallet back.
            </p>
            <button
              type="button"
              onClick={identity.signOut}
              className="inline-flex min-h-10 items-center gap-2 rounded-[10px] border-2 border-deck-line px-3.5 text-xs font-extrabold tracking-[0.1em] text-lit transition-colors hover:border-led-red hover:text-led-red"
            >
              <LogOut aria-hidden className="size-4" strokeWidth={2.75} />
              SIGN OUT
            </button>
          </div>
        )}
        <p className="text-xs leading-relaxed text-dim">
          {playMoneyRule(terms)} mUSDC is Solana devnet test money: it has no value and can't be cashed out.
        </p>
      </div>
    </section>
  );
}

/** Copies the wallet's address, and says so (or says to select it, where the clipboard is refused). */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const t = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      onClick={() => {
        // No clipboard (an insecure origin, an old browser) is a refusal like any other: say to select it.
        if (!navigator.clipboard) return setCopied("failed");
        navigator.clipboard.writeText(text).then(
          () => setCopied("yes"),
          () => setCopied("failed"),
        );
      }}
      className="inline-flex min-h-10 items-center gap-1.5 rounded-[10px] border-2 border-ink bg-amber px-3 text-xs font-extrabold tracking-[0.1em] text-ink shadow-[0_3px_0_var(--color-ink)] active:translate-y-0.5 active:shadow-none"
    >
      {copied === "yes" ? (
        <Check aria-hidden className="size-4" strokeWidth={3} />
      ) : (
        <Copy aria-hidden className="size-4" strokeWidth={2.75} />
      )}
      <span aria-live="polite">{copied === "yes" ? "COPIED" : copied === "failed" ? "SELECT TO COPY" : "COPY"}</span>
    </button>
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
