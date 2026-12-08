// The round receipt: the proof, printed like an arcade ticket. Who counted, what each sealed and revealed and whether
// its view check found the pinned camera, the median the program took, every crossing second by second, the
// transactions (each on the explorer), and the command to rerun it.
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { verifySignedReading, type SignedReading } from "@parallax/core";
import { cabOf, cabTitle } from "@/lib/cabs";
import type { Commit, Feed, Market, RoundDetail, StoredReading } from "@/lib/api/types";
import { API_URL, APP_URL } from "@/lib/env";
import { explorerAddress, explorerTx } from "@/lib/explorer";
import { stageOf, marketOn, revealStatusText, voidReason } from "@/lib/game/stage";
import { clock } from "@/lib/game/time";
import { viewCheckWords, type ViewCheckLine } from "@/lib/game/view";
import { rerunCommand } from "@/lib/rerun";
import { useNow } from "@/lib/data/now";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { Segment } from "@/ui/Segment";
import { CrossingReplay } from "./CrossingReplay";
import { cx } from "@/ui/cx";
import { BRAND } from "@/lib/brand";
import { shortKey } from "@/lib/format";

export function Receipt({ round, feed, markets }: { round: RoundDetail; feed: Feed; markets: Market[] }) {
  const source = useDataSource();
  const now = useNow();
  const readings = useQuery(q.readings(source, round.address));
  const spec = useQuery(q.spec(source, round.specHash));
  const cab = cabOf(feed);
  const market = marketOn(markets, feed.address, round.windowStart);
  const windowSecs = spec.data?.window.lengthS ?? 60;
  const stage = stageOf({ round, market, windowSecs, quorum: feed.quorum, now });
  // Memoized on the readings (react-query keeps their identity until they change): the replay restarts when its
  // crossings array changes, and this page re-renders every second.
  const checked = useMemo(() => (readings.data ?? []).map(check), [readings.data]);
  const invalid = checked.filter((c) => !c.ok).length;
  const median = useMemo(() => medianCrossings(checked), [checked]);

  return (
    <article className="relative mx-auto w-full min-w-0 max-w-[480px] bg-paper px-7 pb-10 pt-7 text-[13px] leading-normal text-ink shadow-[0_10px_0_var(--color-shell-lo),0_24px_40px_-10px_oklch(0.3_0.12_40/0.55)] [mask:conic-gradient(from_-45deg_at_bottom,#0000,#000_1deg_89deg,#0000_90deg)_bottom/16px_51%_repeat-x,linear-gradient(#000_0_0)_top/100%_calc(100%-8px)_no-repeat]">
      <h1 className="text-center font-display text-3xl font-black leading-none tracking-[0.06em]">
        {cabTitle(cab).split(" · ")[0]} · ROUND RECEIPT
      </h1>
      <p className="mt-1 text-center text-xs font-bold tracking-[0.14em]">
        {cab.place.toUpperCase()}
        {cab.city && `, ${cab.city.toUpperCase()}`}
      </p>
      <Hr />
      <Kv
        k="WINDOW"
        v={`${clock(round.windowStart, cab.timeZone, true)}–${clock(round.windowStart + windowSecs, cab.timeZone, true)} ${cab.zoneLabel}`}
      />
      <Kv
        k="SPEC"
        v={
          <Out href={`${API_URL}/v1/specs/${round.specHash}`} where="the Linecall API">
            {shortKey(round.specHash, 6)}
          </Out>
        }
      />
      <Kv k="SOURCE" v={round.source.locator} />
      {market && <Kv k="MARKET" v={`over ${market.threshold}? · ${market.trades} trades`} />}
      {round.transactions.opened && (
        <Kv k="ROUND OPENED" v={<TxLink signature={round.transactions.opened.signature} />} />
      )}
      <Hr />
      {round.commits.length === 0 ? (
        <p className="font-semibold">
          No counts sealed yet. Verifiers seal theirs between {clock(round.commitStart, cab.timeZone)} and{" "}
          {clock(round.commitEnd, cab.timeZone)}.
        </p>
      ) : (
        <>
          <ol className="grid gap-3.5">
            {round.commits.map((c, i) => (
              <Verifier key={c.verifier} n={i + 1} commit={c} reading={readingOf(checked, c.verifier)} />
            ))}
          </ol>
          <p className="mt-3 text-[11px] leading-relaxed text-ink/70">
            The view check compares five frames of the minute with the pinned camera's scenery and aim (shift in cells
            of a 160 by 90 grid). It proves which camera was read, not when.
          </p>
        </>
      )}
      <Hr />
      <ResultBar stage={stage} />
      {round.transactions.finalized && (
        <Kv k="RESOLVED BY" v={<TxLink signature={round.transactions.finalized.signature} label="oracle program" />} />
      )}
      {stage.kind === "final" && <Kv k="SIGNED BY A PERSON" v="nobody" />}
      {market?.resolved && (
        <Kv
          k="MARKET PAID"
          v={<TxLink signature={market.resolved.tx.signature} label={market.resolved.outcome.toUpperCase()} />}
        />
      )}
      {round.transactions.closed && (
        <Kv k="ROUND CLOSED" v={<TxLink signature={round.transactions.closed.signature} />} />
      )}
      {checked.length > 0 && (
        <Kv
          k="READINGS CHECKED HERE"
          v={
            invalid === 0
              ? `${checked.length} signed, all valid`
              : `${invalid} of ${checked.length} FAILED their signature check`
          }
        />
      )}
      {median && (
        <>
          <Hr />
          <CrossingReplay tMs={median} windowMs={windowSecs * 1000} />
        </>
      )}
      <Hr />
      <p className="font-bold">Rerun it yourself</p>
      <pre className="mt-1.5 whitespace-pre-wrap break-all rounded-md bg-ink/[0.06] p-2.5 font-mono text-[11px] leading-relaxed">
        {rerunCommand(round)}
      </pre>
      <p className="mt-1.5 text-[11px] text-ink/65">
        From a checkout of{" "}
        <Out href={`${BRAND.repo}#develop`} where="GitHub" className="font-sans">
          the repo
        </Out>
        , within about 10 minutes of the window's end, while the round is still taking commits. After that, YouTube can
        no longer place that minute exactly, and the command refuses rather than guess. Same spec, same video, same
        count.
      </p>
      <Hr />
      <p className="text-[11px] leading-relaxed text-ink/70">
        A paused stream or blocked lens voids the round; its market moves to the next window. No accuracy figure is
        published yet; it will come only from the held-out score.{" "}
        <a
          href={`${APP_URL}/proof#trust`}
          // On the landing site's proof band this leads into the app, which opens in a new tab like every link there.
          {...(location.origin === new URL(APP_URL).origin ? {} : { target: "_blank", rel: "noopener" })}
          className="font-bold underline underline-offset-2"
        >
          What you trust
        </a>
      </p>
    </article>
  );
}

function ResultBar({ stage }: { stage: ReturnType<typeof stageOf> }) {
  if (stage.kind === "final")
    return (
      <div className="flex items-center justify-between gap-3 rounded-md bg-ink px-3 py-2.5 text-marquee">
        <b className="font-display text-2xl font-black tracking-[0.06em]">
          MEDIAN{stage.result ? ` · ${stage.result.outcome === "yes" ? "OVER" : "UNDER"} WINS` : ""}
        </b>
        <Segment value={String(stage.value)} className="text-[28px]" />
      </div>
    );
  if (stage.kind === "void")
    return (
      <div className="rounded-md bg-ink px-3 py-2.5 text-lit">
        <b className="font-display text-2xl font-black tracking-[0.06em] text-led-red">
          ROUND VOID · {voidReason(stage.reason).headline}
        </b>
        <p className="mt-1 text-xs font-semibold">{voidReason(stage.reason).explain}</p>
      </div>
    );
  return (
    <div className="rounded-md bg-ink px-3 py-2.5 font-display text-xl font-black tracking-[0.06em] text-amber">
      RESULT PENDING
    </div>
  );
}

/** One verifier's line: who (on the explorer), what it sealed and revealed, how it settled, and its view check. */
function Verifier({ n, commit, reading }: { n: number; commit: Commit; reading: Checked | undefined }) {
  const { reveal, settlement } = commit;
  return (
    <li className="grid grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-x-2.5">
      <span className="row-span-2 grid size-8 place-items-center rounded-full border-2 border-ink text-xs font-black">
        V{n}
      </span>
      <Out href={explorerAddress(commit.verifier)} where="Solana Explorer" className="justify-self-start text-xs">
        {shortKey(commit.verifier)}
      </Out>
      <span className="row-span-2 font-seg text-2xl">{reveal?.status === "ok" ? reveal.value : "--"}</span>
      <span className="text-[11px] text-ink/75">
        sealed {shortKey(commit.commitment, 4)} ·{" "}
        {reveal ? `revealed · ${revealStatusText(reveal.status)}` : "not opened yet"}
        {settlement && (
          <>
            {" · "}
            <Out href={explorerTx(settlement.tx.signature)} where="Solana Explorer">
              {settlement.agreed ? "agreed" : "disagreed"}
            </Out>
          </>
        )}
      </span>
      {reveal && (
        <div className="col-span-3 mt-2 sm:col-span-2 sm:col-start-2 sm:mt-1.5">
          <ViewCheck reading={reading} />
        </div>
      )}
    </li>
  );
}

/** A revealed verifier's view check, from its signed reading: the pinned camera or not, aimed as pinned or not. */
function ViewCheck({ reading }: { reading: Checked | undefined }) {
  if (!reading) return <p className="text-[11px] text-ink/75">View check: no signed reading published for it.</p>;
  if (!reading.ok)
    return (
      <p className="text-[11px] font-semibold">
        View check not shown: its signed reading FAILED the signature check here.
      </p>
    );
  const r = reading.signed.reading;
  if (!("view" in r))
    return <p className="text-[11px] text-ink/75">No view check: the reading has no frames to check.</p>;
  const words = viewCheckWords(r.view);
  return (
    <dl className="grid grid-cols-[auto_auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-1.5 text-[11px] leading-snug">
      <CheckRow name="CAMERA" line={words.camera} />
      <CheckRow name="AIM" line={words.aim} />
    </dl>
  );
}

function CheckRow({ name, line }: { name: string; line: ViewCheckLine }) {
  return (
    <>
      <dt className="font-extrabold tracking-[0.12em]">{name}</dt>
      <dd>
        <span
          className={cx(
            "inline-block w-[42px] rounded-[3px] border-[1.5px] border-ink text-center text-[10px] font-black leading-[14px] tracking-[0.12em]",
            !line.pass && "bg-ink text-paper",
          )}
        >
          {line.pass ? "PASS" : "FAIL"}
        </span>
      </dd>
      <dd>
        <b className="block font-bold">{line.verdict}</b>
        <span className="block text-ink/65">
          {line.numbers.map((n, i) => (
            <span key={n}>
              {i > 0 && " · "}
              <span className="whitespace-nowrap">{n}</span>
            </span>
          ))}
        </span>
      </dd>
    </>
  );
}

/** Each published reading checked here, in the browser: schema-valid and signed by its verifier's operator key. */
type Checked = { verifier: string; ok: true; signed: SignedReading } | { verifier: string; ok: false; error: string };
function check(r: StoredReading): Checked {
  const verifier = r.envelope.verifier;
  try {
    return { verifier, ok: true, signed: verifySignedReading(r.envelope) };
  } catch (e) {
    return { verifier, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** A verifier's checked reading (the API keeps one reading per round and verifier). */
const readingOf = (checked: Checked[], verifier: string): Checked | undefined =>
  checked.find((c) => c.verifier === verifier);

/** The median verifier's crossings: the valid reading whose count is the median (any one, they agree). */
function medianCrossings(checked: Checked[]): number[] | null {
  const ok = checked.flatMap((c) => (c.ok && c.signed.reading.status === "ok" ? [c.signed.reading] : []));
  if (ok.length === 0) return null;
  const sorted = [...ok].sort((a, b) => a.value - b.value);
  const mid = sorted[Math.floor((sorted.length - 1) / 2)]!;
  return mid.metric.events.map((e) => e.tMs);
}

/** A link out of the app (explorer, API), opened in a new tab; `where` names the destination for screen readers. */
function Out({
  href,
  where,
  className,
  children,
}: {
  href: string;
  where: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={cx(
        "font-mono underline decoration-ink/40 decoration-1 underline-offset-2 hover:decoration-ink hover:decoration-2",
        className,
      )}
    >
      {children}
      <span className="sr-only"> on {where}</span>
    </a>
  );
}

/** A transaction on the explorer, shortened, after an optional label ("oracle program · 4xQb…9kLm"). */
const TxLink = ({ signature, label }: { signature: string; label?: string }) => (
  <Out href={explorerTx(signature)} where="Solana Explorer">
    {label && `${label} · `}
    {shortKey(signature, 5)}
  </Out>
);

const Hr = () => <hr className="my-3 border-0 border-t-2 border-dashed border-paper-line" />;
const Kv = ({ k, v }: { k: string; v: React.ReactNode }) => (
  <div className={cx("flex justify-between gap-3")}>
    <span className="shrink-0 font-bold tracking-[0.04em]">{k}</span>
    <span className="text-right font-mono text-xs">{v}</span>
  </div>
);
