// The round receipt: the proof, printed like an arcade ticket. Who counted, what each sealed and revealed, the
// median the program took, every crossing second by second, the transactions, and the command to rerun it.
import { useQuery } from "@tanstack/react-query";
import { verifySignedReading } from "@parallax/core";
import { cabOf, cabTitle } from "@/lib/cabs";
import type { Feed, Market, RoundDetail, StoredReading } from "@/lib/api/types";
import { stageOf, marketOn, voidReason } from "@/lib/game/stage";
import { clock } from "@/lib/game/time";
import { useNow } from "@/lib/data/now";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { Segment } from "@/ui/Segment";
import { cx } from "@/ui/cx";

const short = (s: string, n = 4) => `${s.slice(0, n)}…${s.slice(-n)}`;
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

export function Receipt({ round, feed, markets }: { round: RoundDetail; feed: Feed; markets: Market[] }) {
  const source = useDataSource();
  const now = useNow();
  const readings = useQuery(q.readings(source, round.address));
  const spec = useQuery(q.spec(source, round.specHash));
  const cab = cabOf(feed);
  const market = marketOn(markets, feed.address, round.windowStart);
  const windowSecs = spec.data?.window.lengthS ?? 60;
  const stage = stageOf({ round, market, windowSecs, quorum: feed.quorum, now });
  const iso = new Date(round.windowStart * 1000).toISOString().replace(".000Z", "Z");
  const checked = (readings.data ?? []).map(check);
  const invalid = checked.filter((c) => !c.ok).length;
  const median = medianCrossings(checked);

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
      <Kv k="SPEC" v={short(round.specHash, 6)} />
      <Kv k="SOURCE" v={round.source.locator} />
      {market && <Kv k="MARKET" v={`over ${market.threshold}? · ${market.trades} plays`} />}
      <Hr />
      {round.commits.length === 0 ? (
        <p className="font-semibold">
          No counts sealed yet. Verifiers seal theirs between {clock(round.commitStart, cab.timeZone)} and{" "}
          {clock(round.commitEnd, cab.timeZone)}.
        </p>
      ) : (
        <ol className="grid gap-2">
          {round.commits.map((c, i) => (
            <li key={c.verifier} className="grid grid-cols-[32px_1fr_auto] items-center gap-x-2.5">
              <span className="row-span-2 grid size-8 place-items-center rounded-full border-2 border-ink text-xs font-black">
                V{i + 1}
              </span>
              <span className="font-mono text-xs">{short(c.verifier)}</span>
              <span className="row-span-2 font-seg text-2xl">
                {c.reveal ? (c.reveal.status === "ok" ? c.reveal.value : "--") : "--"}
              </span>
              <span className="text-[11px] text-ink/60">
                sealed {short(c.commitment, 4)} · {c.reveal ? `revealed ${c.reveal.status}` : "not opened yet"}
                {c.settlement && (c.settlement.agreed ? " · agreed" : " · disagreed")}
              </span>
            </li>
          ))}
        </ol>
      )}
      <Hr />
      <ResultBar stage={stage} />
      {round.transactions.finalized && (
        <Kv
          k="RESOLVED BY"
          v={
            <a
              className="font-mono underline"
              href={explorer(round.transactions.finalized.signature)}
              target="_blank"
              rel="noreferrer"
            >
              oracle program · {short(round.transactions.finalized.signature, 5)}
            </a>
          }
        />
      )}
      {stage.kind === "final" && <Kv k="SIGNED BY A PERSON" v="nobody" />}
      {market?.resolved && (
        <Kv
          k="MARKET PAID"
          v={
            <a
              className="font-mono underline"
              href={explorer(market.resolved.tx.signature)}
              target="_blank"
              rel="noreferrer"
            >
              {market.resolved.outcome.toUpperCase()} · {short(market.resolved.tx.signature, 5)}
            </a>
          }
        />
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
          <div className="flex justify-between font-bold tracking-[0.04em]">
            <span>{median.length} CROSSINGS, SECOND BY SECOND</span>
          </div>
          <Crossings tMs={median} windowMs={windowSecs * 1000} />
        </>
      )}
      <Hr />
      <p className="font-bold">Rerun it yourself</p>
      <pre className="mt-1.5 whitespace-pre-wrap break-all rounded-md bg-ink/[0.06] p-2.5 font-mono text-[11px] leading-relaxed">
        {`parallax read --spec specs/${round.specHash}.json \\\n  --start ${iso} --source ${round.source.locator}`}
      </pre>
      <p className="mt-1.5 text-[11px] text-ink/65">
        Works while the stream still holds that minute. Same spec, same video, same count.
      </p>
      <Hr />
      <p className="text-[11px] leading-relaxed text-ink/70">
        The view check proves which camera was read, not when. A paused stream or blocked lens voids the round; its
        market moves to the next window. Accuracy figures come only from the held-out score.
      </p>
    </article>
  );
}

function ResultBar({ stage }: { stage: ReturnType<typeof stageOf> }) {
  if (stage.kind === "final")
    return (
      <div className="flex items-center justify-between rounded-md bg-ink px-3 py-2.5 text-marquee">
        <b className="font-display text-2xl font-black tracking-[0.06em]">
          MEDIAN{stage.result ? ` · ${stage.result.outcome === "yes" ? "OVER" : "UNDER"} WINS` : ""}
        </b>
        <Segment value={String(stage.value)} className="text-[28px]" />
      </div>
    );
  if (stage.kind === "void")
    return (
      <div className="rounded-md bg-ink px-3 py-2.5 text-lit">
        <b className="font-display text-2xl font-black tracking-[0.06em] text-led-red">ROUND VOID</b>
        <p className="mt-1 text-xs font-semibold">{voidReason(stage.reason)}</p>
      </div>
    );
  return (
    <div className="rounded-md bg-ink px-3 py-2.5 font-display text-xl font-black tracking-[0.06em] text-amber">
      RESULT PENDING
    </div>
  );
}

/** Each published reading checked here, in the browser: schema-valid and signed by its verifier's operator key. */
type Checked = { ok: true; reading: ReturnType<typeof verifySignedReading>["reading"] } | { ok: false; error: string };
function check(r: StoredReading): Checked {
  try {
    return { ok: true, reading: verifySignedReading(r.envelope).reading };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** The median verifier's crossings: the valid reading whose count is the median (any one, they agree). */
function medianCrossings(checked: Checked[]): number[] | null {
  const ok = checked.flatMap((c) => (c.ok && c.reading.status === "ok" ? [c.reading] : []));
  if (ok.length === 0) return null;
  const sorted = [...ok].sort((a, b) => a.value - b.value);
  const mid = sorted[Math.floor((sorted.length - 1) / 2)]!;
  return mid.metric.events.map((e) => e.tMs);
}

function Crossings({ tMs, windowMs }: { tMs: number[]; windowMs: number }) {
  return (
    <div
      className="relative mt-2 h-9 bg-[repeating-linear-gradient(90deg,oklch(0.75_0.02_70)_0_1px,transparent_1px_calc(100%/60))]"
      role="img"
      aria-label={`${tMs.length} crossings across the minute`}
    >
      {tMs.map((t, i) => (
        <i
          key={i}
          className="absolute bottom-1 h-[22px] w-1 rounded-sm bg-ink"
          style={{ left: `${(t / windowMs) * 100}%` }}
        />
      ))}
    </div>
  );
}

const Hr = () => <hr className="my-3 border-0 border-t-2 border-dashed border-paper-line" />;
const Kv = ({ k, v }: { k: string; v: React.ReactNode }) => (
  <div className={cx("flex justify-between gap-3")}>
    <span className="font-bold tracking-[0.04em]">{k}</span>
    <span className="text-right font-mono text-xs">{v}</span>
  </div>
);
