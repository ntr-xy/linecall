// Proof: the cabinet's bookkeeping, on the CRT glass the way a real cabinet's service mode shows its books: the
// verifiers' agreement record first (who counted each minute, and whether they agreed), then the programs that hold
// the rules (who can upgrade them, whether their published IDL is the source's) with what a player trusts us for
// (#trust), then each cab's rounds as the oracle settled them, then the markets. Everything here is what GET /v1/stats
// serves, but for the trust list, which says what the code and the operations are.
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import type { Stats } from "@/lib/api/types";
import { cabOf, cabTitle } from "@/lib/cabs";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { explorerAddress } from "@/lib/explorer";
import { fmtUsdc } from "@/lib/game/money";
import { voidReason } from "@/lib/game/stage";
import { clock } from "@/lib/game/time";
import { cx } from "@/ui/cx";
import { Cap } from "@/ui/Panel";
import { Segment } from "@/ui/Segment";
import { TopBar } from "../shell/TopBar";
import { Fault, Loading } from "../shell/States";
import { shortKey } from "@/lib/format";

type Verifier = Stats["verifiers"][number];
type Feed = Stats["feeds"][number];
type Program = Stats["programs"]["programs"][number];

/** The unit keeps its case inside an uppercase label. */
const MUSDC = <span className="normal-case">mUSDC</span>;

export function ProofPage() {
  const source = useDataSource();
  const stats = useQuery(q.stats(source));
  if (stats.error) return <Fault title="PROOF OFFLINE" error={stats.error} />;
  if (!stats.data) return <Loading />;
  const s = stats.data;
  const readAt = clock(s.computedAt, "UTC", true);
  return (
    <div className="min-h-dvh pb-16">
      <TopBar feed={null} cab={null} />
      <main className="mx-auto mt-8 max-w-5xl px-3 sm:px-6">
        <div className="rounded-cab border-4 border-ink bg-glass px-5 py-7 text-lit shadow-[inset_0_0_0_3px_oklch(0.32_0.02_50),0_10px_0_var(--color-shell-lo),0_22px_40px_-12px_oklch(0.3_0.12_40/0.6)] sm:px-9 sm:py-9">
          <header className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
            <div>
              <h1 className="font-display text-[clamp(2.5rem,5vw,3.25rem)] font-black uppercase leading-none tracking-[0.1em] text-marquee">
                Proof
              </h1>
              <p className="mt-3 max-w-[60ch] text-[15px] font-semibold leading-relaxed text-dim">
                Who counted each minute and whether they agreed, how each round settled, and what was traded on it.
                Every number here is read from Solana devnet.
              </p>
            </div>
            <div className="grid gap-1.5 sm:justify-items-end">
              <Cap>Read at · UTC</Cap>
              <Segment value={readAt} label={`read at ${readAt} UTC`} className="text-2xl" />
            </div>
          </header>

          <Section id="verifiers" title="The verifiers">
            <p className="max-w-[68ch] text-[15px] font-semibold leading-relaxed">
              Each verifier stakes mUSDC, seals its own count of the minute, then opens it. A count that agrees with the
              final one earns a share of the reward. A count that disagrees, or one never opened, is slashed from the
              stake. Void rounds, and minutes a verifier couldn't read, do neither.
            </p>
            {s.verifiers.length === 0 ? (
              <p className="mt-6 text-[15px] font-semibold text-dim">No verifiers registered yet.</p>
            ) : (
              <ol className="mt-6 grid gap-4">
                {s.verifiers.map((v, i) => (
                  <VerifierRow key={v.address} n={i + 1} v={v} />
                ))}
              </ol>
            )}
            <p className="mt-5 text-[13px] font-semibold text-dim">
              All three verifiers run on one machine today. Verifiers are allowlisted on devnet; anyone can rerun a
              count from a round's receipt.
            </p>
          </Section>

          <Section id="programs" title="The programs">
            <p className="max-w-[68ch] text-[15px] font-semibold leading-relaxed">
              Two Solana programs hold the rules: the oracle settles each round from the verifiers' counts, and the
              pm-AMM adapter opens markets on rounds and resolves each from its round. A program's published IDL is what
              explorers decode its transactions with; each is checked here against this source.
            </p>
            {s.programs.programs.length === 0 ? (
              <p className="mt-6 text-[15px] font-semibold text-dim">Not read yet.</p>
            ) : (
              <ul className="mt-6 grid gap-4 md:grid-cols-2">
                {s.programs.programs.map((p) => (
                  <ProgramRow key={p.id} p={p} />
                ))}
              </ul>
            )}
            <ProgramsRead read={s.programs} />
            <h3
              id="trust"
              className="mt-8 scroll-mt-6 font-display text-xl font-black uppercase tracking-[0.1em] text-marquee"
            >
              What you trust
            </h3>
            <ul className="mt-3 grid max-w-[68ch] list-disc gap-2 pl-5 text-[15px] font-semibold leading-relaxed marker:text-dim">
              <li>
                One devnet key can upgrade both programs, replacing their code. The same key is the oracle's config
                authority, which can:
                <ul className="mt-1.5 grid list-[circle] gap-1 pl-5">
                  <li>approve and revoke verifiers;</li>
                  <li>
                    set the oracle's parameters (verifier stake, feed bond, slash amount, round phases, reward share,
                    round retention) for feeds registered and rounds opened afterwards;
                  </li>
                  <li>set each feed's quorum and tolerance, and whether it earns rewards;</li>
                  <li>withdraw slashed stake from the treasury;</li>
                  <li>
                    on every rewarded feed, which it holds as custodian: change the counting spec, set the operating
                    hours, appoint who may move the cab to a new camera stream, and retire the feed;
                  </li>
                  <li>hand its role to another key.</li>
                </ul>
                It moves to a Squads multisig before mainnet.
              </li>
              <li>
                Our keeper opens every market and seeds its first liquidity in the same transaction. The adapter would
                let anyone open one.
              </li>
              <li>The three verifiers run on one machine today.</li>
              <li>
                Every trade pays a 2% fee on its mUSDC side. Half goes to the pm-AMM protocol DAO, half to the market's
                authority, the adapter, which can only pass it on to the verifiers' reward pool.
              </li>
              <li>
                mUSDC is the pm-AMM faucet's devnet token. It has no name in wallets, so yours may list it as an unknown
                token.
              </li>
            </ul>
          </Section>

          <div className="grid gap-x-12 lg:grid-cols-2">
            <Section id="oracle" title="The oracle">
              <p className="max-w-[52ch] text-[15px] font-semibold leading-relaxed">
                Each round is one minute on a cab's camera. The verifiers' counts settle it: counted, or void when they
                can't settle on one number.
              </p>
              <ul className="mt-6 grid gap-6">
                {s.feeds.map((f) => (
                  <FeedRounds key={f.address} feed={f} />
                ))}
              </ul>
            </Section>
            <Section id="markets" title="The markets">
              <p className="max-w-[52ch] text-[15px] font-semibold leading-relaxed">
                Every market on every cab, from its trades on the pm-AMM.
              </p>
              <dl className="mt-6 grid grid-cols-3 gap-x-6 gap-y-5">
                <Figure k={<>Volume · {MUSDC}</>} v={fmtUsdc(s.markets.volume)} className="col-span-3" />
                <Figure k="Markets" v={String(s.markets.opened)} />
                <Figure k="Paid YES" v={String(s.markets.resolvedYes)} />
                <Figure k="Paid NO" v={String(s.markets.resolvedNo)} />
                <Figure k="Trades" v={String(s.markets.trades)} />
                <Figure k="Players" v={String(s.markets.traders)} />
              </dl>
            </Section>
          </div>
        </div>
      </main>
    </div>
  );
}

/** One verifier's record: who it is, its stake, and how its settled commits went, as figures and as one meter. */
function VerifierRow({ n, v }: { n: number; v: Verifier }) {
  const served = BigInt(v.roundsServed);
  const agreed = BigInt(v.agreements);
  const slashes = BigInt(v.slashes);
  /** Settled commits neither rewarded nor slashed: void rounds, and minutes the verifier couldn't read. */
  const neither = served - agreed - slashes;
  return (
    <li className="grid grid-cols-[44px_minmax(0,1fr)] items-center gap-x-4 gap-y-4 rounded-[14px] border-2 border-deck-line bg-ink/60 p-4 sm:grid-cols-[52px_minmax(0,1fr)] sm:p-5">
      <span
        aria-hidden
        className="grid size-11 place-items-center rounded-full border-[3px] border-lit font-display text-lg font-black text-lit sm:size-[52px] sm:text-xl"
      >
        V{n}
      </span>
      <div className="grid content-center gap-1">
        <h3 className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="sr-only">Verifier {n}, </span>
          <KeyLink address={v.address} />
          <StatusChip status={v.status} />
        </h3>
        <p className="text-[13px] font-semibold text-dim">
          {v.commits} counts sealed · {v.reveals} opened
        </p>
      </div>
      <dl className="col-span-2 grid grid-cols-6 gap-x-5 gap-y-4 sm:grid-cols-5">
        <Figure k={<>Stake · {MUSDC}</>} v={fmtUsdc(v.stake)} className="col-span-3 sm:col-span-1" />
        <Figure k="Served" v={served.toString()} className="col-span-3 sm:col-span-1" />
        <Figure
          k="Agreed"
          v={agreed.toString()}
          lamp="bg-led-green"
          tone="green"
          className="col-span-2 sm:col-span-1"
        />
        <Figure
          k="Slashed"
          className="col-span-2 sm:col-span-1"
          v={slashes.toString()}
          lamp="bg-led-red"
          {...(slashes > 0n && { tone: "red" as const })}
          note={`${fmtUsdc(v.slashed)} mUSDC taken`}
        />
        <Figure k="No verdict" v={neither.toString()} lamp="bg-dim" className="col-span-2 sm:col-span-1" />
      </dl>
      {served > 0n && (
        <div
          aria-hidden
          className="col-span-2 flex h-2.5 gap-[3px] overflow-hidden rounded-full bg-ink p-[2px] ring-1 ring-deck-line"
        >
          <span className="rounded-full bg-led-green" style={{ flexGrow: Number(agreed) }} />
          <span className="rounded-full bg-led-red" style={{ flexGrow: Number(slashes) }} />
          <span className="rounded-full bg-dim" style={{ flexGrow: Number(neither) }} />
        </div>
      )}
    </li>
  );
}

/** An account's short key, linked to Solana Explorer; the full key is its title. */
function KeyLink({ address }: { address: string }) {
  return (
    <a
      href={explorerAddress(address)}
      target="_blank"
      rel="noreferrer"
      title={address}
      className="inline-flex items-center gap-1 font-mono text-[15px] font-bold text-amber underline decoration-amber/45 underline-offset-4 hover:decoration-amber"
    >
      {shortKey(address)}
      <ArrowUpRight aria-hidden className="size-4 shrink-0" strokeWidth={2.75} />
      <span className="sr-only"> (on Solana Explorer, opens in a new tab)</span>
    </a>
  );
}

/** What each program is, by the name its IDL gives it. */
const PROGRAM_TITLE: Record<string, string> = { oracle: "Oracle", pmamm: "pm-AMM adapter" };

/** The published IDL against this source: green when it matches, red otherwise (an explorer decodes with it). */
const IDL_LINE: Record<Program["idl"]["status"], { text: string; ok: boolean }> = {
  matches: { text: "IDL published, matches the source", ok: true },
  differs: { text: "IDL published, differs from the source", ok: false },
  missing: { text: "No IDL published", ok: false },
  unreadable: { text: "IDL published, unreadable", ok: false },
};

/** How a program not deployed by the upgradeable loader stands, as the API reads it (ours deploy with that loader). */
const LOADER_LINE: Record<Exclude<Program["loader"], "upgradeable">, string> = {
  closed: "Closed: it no longer runs",
  missing: "No program at this address",
  v1: "Deployed by loader v1 (immutable)",
  v2: "Deployed by loader v2 (immutable)",
  v4: "Deployed by loader v4 (its upgrade key is not read here)",
  notProgram: "Not a program",
};

/** When the programs were read, and why the last read failed if it did (what is shown is the last good read). */
function ProgramsRead({ read }: { read: Stats["programs"] }) {
  const at = read.readAt === null ? null : clock(read.readAt, "UTC", true);
  return (
    <p className={cx("mt-3 text-[13px] font-semibold", read.ok ? "text-dim" : "text-led-red")}>
      {at && <>Read from devnet at {at} UTC. </>}
      {!read.ok && read.error !== null && <>The last read failed: {read.error}</>}
    </p>
  );
}

/** One program: its id, who can upgrade it, and its published IDL. */
function ProgramRow({ p }: { p: Program }) {
  const idl = IDL_LINE[p.idl.status];
  return (
    <li className="grid content-start gap-3 rounded-[14px] border-2 border-deck-line bg-ink/60 p-4 sm:p-5">
      <h3 className="font-display text-xl font-black uppercase tracking-[0.1em] text-marquee">
        {PROGRAM_TITLE[p.name] ?? p.name}
      </h3>
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
        <dt>
          <Cap>Program</Cap>
        </dt>
        <dd>
          <KeyLink address={p.id} />
        </dd>
        {p.loader === "upgradeable" && (
          <>
            <dt>
              <Cap>Upgrade key</Cap>
            </dt>
            <dd>
              {p.upgradeAuthority ? (
                <KeyLink address={p.upgradeAuthority} />
              ) : (
                <span className="text-[15px] font-bold">None: immutable</span>
              )}
            </dd>
          </>
        )}
      </dl>
      {p.loader !== "upgradeable" && (
        <p className="flex items-center gap-2 text-[15px] font-bold text-led-red">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-led-red" />
          {LOADER_LINE[p.loader]}
        </p>
      )}
      <p className="flex items-center gap-2 text-[15px] font-bold">
        <span aria-hidden className={cx("size-2 shrink-0 rounded-full", idl.ok ? "bg-led-green" : "bg-led-red")} />
        <a
          href={explorerAddress(p.idl.metadataAddress)}
          target="_blank"
          rel="noreferrer"
          className={cx(
            "underline underline-offset-4",
            idl.ok ? "decoration-led-green/45 hover:decoration-led-green" : "text-led-red decoration-led-red/45",
          )}
        >
          {idl.text}
          <span className="sr-only"> (its IDL account on Solana Explorer, opens in a new tab)</span>
        </a>
      </p>
      {p.idl.reason !== null && <p className="text-[13px] font-semibold text-dim">{p.idl.reason}</p>}
      {p.deploySlot !== null && (
        <p className="text-[13px] font-semibold text-dim">
          Last deployed at slot {p.deploySlot.toLocaleString("en-US")}
        </p>
      )}
    </li>
  );
}

const STATUS_TONE: Record<string, string> = {
  approved: "border-led-green text-led-green",
  revoked: "border-led-red text-led-red",
};

/** A verifier's approval as the oracle records it: approved lights green, revoked red, anything else stays dim. */
function StatusChip({ status }: { status: string }) {
  return (
    <span
      className={cx(
        "rounded-[7px] border-2 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-[0.16em]",
        STATUS_TONE[status] ?? "border-deck-line text-dim",
      )}
    >
      {status}
    </span>
  );
}

/** One cab's rounds: opened, counted and void, with why the void ones failed. */
function FeedRounds({ feed }: { feed: Feed }) {
  const cab = cabOf({ name: feed.name ?? shortKey(feed.address) });
  const reasons = Object.entries(feed.rounds.failedBy);
  return (
    <li>
      <h3 className="font-display text-xl font-black uppercase tracking-[0.1em] text-marquee">{cabTitle(cab)}</h3>
      <dl className="mt-3 grid grid-cols-3 gap-x-6">
        <Figure k="Opened" v={String(feed.rounds.opened)} />
        <Figure k="Counted" v={String(feed.rounds.finalized)} />
        <Figure k="Void" v={String(feed.rounds.failed)} tone="red" />
      </dl>
      {reasons.length > 0 && (
        <ul aria-label="Why rounds were void" className="mt-3 grid gap-1 text-[13px] font-semibold">
          {reasons.map(([reason, n]) => (
            <li key={reason} className="flex gap-2">
              <span className="font-extrabold text-led-red">{n}</span>
              <span>{voidReason(reason).headline.toLowerCase()}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`${id}-title`} className="mt-9 border-t-2 border-dashed border-deck-line pt-7">
      <h2
        id={`${id}-title`}
        className="font-display text-[clamp(1.75rem,3vw,2.25rem)] font-black uppercase leading-none tracking-[0.08em] text-marquee"
      >
        {title}
      </h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** A named readout: its label (with its lamp colour in the meter, if it has one), the segments, and a note. */
function Figure({
  k,
  v,
  tone,
  lamp,
  note,
  className,
}: {
  k: ReactNode;
  v: string;
  tone?: "red" | "green";
  lamp?: string;
  note?: string;
  className?: string;
}) {
  return (
    <div className={cx("grid content-start gap-1.5", className)}>
      <dt className="flex items-center gap-1.5">
        {lamp && <span aria-hidden className={cx("size-2 shrink-0 rounded-full", lamp)} />}
        <Cap>{k}</Cap>
      </dt>
      <dd className="grid gap-1">
        <Segment value={v} {...(tone && { tone })} className="text-[28px]" />
        {note && <span className="text-xs font-semibold text-dim">{note}</span>}
      </dd>
    </div>
  );
}
