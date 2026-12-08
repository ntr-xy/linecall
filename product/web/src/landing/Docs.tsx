// The docs: the cabinet's service manual. Everything the landing page leaves out for players lives here, for judges
// and builders: how a round is counted and settled, the command that reruns a count, what a count proves and what is
// still trusted, the API, running a verifier, what is deployed on devnet, and the fine print. A paper manual on the
// shell, its section index beside it. The live parts (the last round's command, the programs, the numbers) are read
// from the same data as the rest of the site.
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Feed, Stats } from "@/lib/api/types";
import { BRAND } from "@/lib/brand";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { useCab } from "@/lib/data/useCab";
import { API_URL, APP_URL } from "@/lib/env";
import { explorerAddress } from "@/lib/explorer";
import { shortKey } from "@/lib/format";
import { fmtUsdc } from "@/lib/game/money";
import { rerunCommand } from "@/lib/rerun";
import { Segment } from "@/ui/Segment";
import { TrustList } from "@/ui/TrustList";
import { lastCounted, SimTag, SiteFooter, SiteMarquee, useLiveFeed } from "./Site";

const SECTIONS = [
  ["round", "How a round works"],
  ["check", "Check a round yourself"],
  ["proves", "What a count proves"],
  ["trust", "What you trust"],
  ["api", "The API"],
  ["verifier", "Run a verifier"],
  ["deployment", "On devnet"],
  ["fine-print", "Fine print"],
] as const;

export function Docs() {
  const { live, play } = useLiveFeed();
  const { cab } = useCab(live?.name);
  const last = lastCounted(cab);
  return (
    <div className="min-h-dvh">
      <SiteMarquee page="docs" play={play} cab={cab} />
      <div className="mx-auto mt-10 grid max-w-6xl grid-cols-[minmax(0,1fr)] gap-8 px-3 sm:px-8 lg:mt-14 lg:grid-cols-[250px_minmax(0,1fr)] lg:gap-12">
        <aside className="min-w-0 px-2 lg:sticky lg:top-8 lg:self-start lg:px-0">
          <h1 className="font-display text-[clamp(3rem,5vw,4.25rem)] font-black uppercase leading-[0.88]">
            Service manual
          </h1>
          <p className="mt-4 max-w-[40ch] text-base font-bold leading-relaxed">
            How {BRAND.name} counts a minute and settles it, and everything you can check yourself.
          </p>
          <nav
            aria-label="On this page"
            className="-mx-5 mt-6 overflow-x-auto px-5 pb-2 lg:mx-0 lg:overflow-visible lg:px-0"
          >
            <ol className="flex gap-2 lg:flex-col lg:gap-0.5">
              {SECTIONS.map(([id, title]) => (
                <li key={id} className="shrink-0">
                  <a
                    href={`#${id}`}
                    className="block whitespace-nowrap rounded-[10px] border-2 border-ink px-3 py-2 text-sm font-extrabold hover:bg-ink hover:text-marquee lg:border-0 lg:px-0 lg:py-1.5 lg:text-[15px] lg:hover:bg-transparent lg:hover:text-ink lg:hover:underline lg:decoration-2 lg:underline-offset-4"
                  >
                    {title}
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        </aside>

        <article className="min-w-0 rounded-[18px] border-4 border-ink bg-paper px-5 py-9 text-ink shadow-[0_10px_0_var(--color-shell-lo),0_24px_40px_-12px_oklch(0.3_0.12_40/0.5)] sm:px-10 sm:py-12 lg:px-14">
          <Section id="round" title="How a round works">
            <p>
              A round is one minute of one camera. Rounds run every 15 minutes in the feed's operating hours, and each
              round can carry a market that asks: will the verifiers count more than K vehicles crossing the line in
              that minute? K is the feed's average count at that hour of day, rounded down, so a market opens only once
              the feed has counted that hour before.
            </p>
            <p>
              A vehicle is a car, bus or truck: the three detector classes the feed's spec pins. Motorbikes, bicycles
              and people never count. A vehicle counts once, when it is seen on one side of the line and then the other,
              in either direction. On the Kabukicho camera the line runs across the road through the two yellow X road
              markings, just above the near crosswalk.
            </p>
            <Steps
              steps={[
                [
                  "A market opens",
                  "Our keeper opens it 30 minutes to 2 hours before its minute, and seeds its first liquidity on pm-AMM.",
                ],
                [
                  "You trade",
                  "Buy YES (more than K) or NO (K or less). A winning share pays 1 mUSDC; the price moves with every trade, and each trade pays a 2% fee. Trading closes the instant the minute starts.",
                ],
                ["The minute plays", "Sixty seconds of the street, live, on the camera owner's embedded stream."],
                [
                  "Verifiers count",
                  "Each staked verifier reads the same minute with the feed's pinned spec, seals its count in a commitment, and reveals it only after the commit phase closes. Nobody can copy another's number.",
                ],
                [
                  "The program settles",
                  "The oracle program takes the median of the revealed counts, once enough of them agree (2 of 3 today, within a tolerance), and the market resolves from it.",
                ],
                [
                  "You collect",
                  "Winning shares are claimed for mUSDC in the app. A verifier whose count agreed earns a share of the reward; one that disagreed or never revealed is slashed.",
                ],
              ]}
            />
            <h3 className="font-display text-2xl font-black uppercase tracking-[0.04em]">When a round fails</h3>
            <p>
              A stream glitch, a blocked lens or too few agreeing counts fails the round. Nothing is refunded: the
              market rolls to the feed's next window, 15 minutes later. After 12 failed windows in a row (a 3-hour
              outage) it resolves NO, the literal answer to "will the verifiers count more than K". Markets open only on
              feeds that fail at most 10% of their rounds.
            </p>
          </Section>

          <Section id="check" title="Check a round yourself">
            <p>
              Every revealed count commits to the exact video it read (hashes of the stream's segments, with their
              timestamps) and to the spec that counted it, by its hash: which stream, which detector model, which line.
              Rerun the same minute with the same spec and you get the verifiers' number.
            </p>
            {last ? (
              <>
                <SimTag className="justify-self-start" />
                <Code label="The command, for the last counted minute">{rerunCommand(last.round)}</Code>
                <p className="text-[15px] text-ink/75">
                  Run it from a checkout of the repo (<Link href={`${BRAND.repo}#develop`}>setup</Link>) within about 10
                  minutes of a window's end, while its round still takes commits: after that YouTube can no longer place
                  the minute exactly, and the engine refuses rather than guess. So a minute counted and settled is past
                  it; open the round that is counting now in the app, where every receipt prints its own command.
                </p>
              </>
            ) : (
              <p className="text-[15px] text-ink/75">
                The command to rerun the last counted minute prints here once the first minute is counted.
              </p>
            )}
            <LinkRow>
              {live && (
                <Link href={`${API_URL}/v1/specs/${live.spec.hash}`}>
                  The pinned spec · {shortKey(live.spec.hash, 6)}
                </Link>
              )}
              <Link href={`${BRAND.repo}#check-a-round-yourself`}>Step by step, in the README</Link>
            </LinkRow>
          </Section>

          <Section id="proves" title="What a count proves">
            <Bullets
              items={[
                [
                  "A count is checkable, not just claimed.",
                  "Anyone can rerun a minute and compare. The commitment ties each count to the video it read and the spec it used.",
                ],
                [
                  "Accuracy is not published yet.",
                  "It will come only from a blind count of held-out minutes, declared and sealed before scoring and scored once. Until then, treat counts as unvalidated.",
                ],
                [
                  "The view check proves which camera, not when.",
                  "Each reading's frames are checked against the camera's scenery and aim. A delayed restream of the same camera would still pass.",
                ],
                [
                  "Verifiers are allowlisted.",
                  "Anyone may register and stake, but only verifiers the config authority approves can commit: stake is free on devnet, so open admission would let one actor decide any round.",
                ],
                [
                  "The source operator can fail rounds.",
                  "A feed's stream is set by an appointed operator. Pointing it at the wrong stream fails rounds that have not started; every change is a public event.",
                ],
                [
                  "One camera is live.",
                  "Kabukicho, Tokyo, in its night hours, where its view check passes. Jackson Town Square failed calibration and is not live.",
                ],
              ]}
            />
          </Section>

          <Section id="trust" title="What you trust">
            <p>Some of it still rests on us. As this deployment stands:</p>
            <TrustList className="text-[17px] marker:text-shell-lo" />
            <LinkRow>
              <Link href={`${APP_URL}/proof`}>
                The live Proof page: each verifier's record and who can upgrade what
              </Link>
            </LinkRow>
          </Section>

          <Section id="api" title="The API">
            <p>
              Every feed, round, signed reading and market as JSON, plus <code>WS /v1/live</code> for change
              notifications. The OpenAPI document describes each route and what it returns.
            </p>
            <LinkRow>
              <Link href={`${API_URL}/v1/openapi.json`} mono>
                GET /v1/openapi.json
              </Link>
            </LinkRow>
          </Section>

          <Section id="verifier" title="Run a verifier">
            <p>
              The engine every verifier runs is in the repo: set it up, fetch the pinned model and read any minute
              yourself. Committing counts to rounds on devnet takes the config authority's approval, since verifiers are
              allowlisted.
            </p>
            <LinkRow>
              <Link href={`${BRAND.repo}#develop`}>Setup, in the README</Link>
            </LinkRow>
          </Section>

          <Section id="deployment" title="On devnet">
            <Deployment feed={live} />
          </Section>

          <Section id="fine-print" title="Fine print">
            <Bullets
              items={[
                [
                  "Devnet only.",
                  `${BRAND.name} runs on Solana devnet with mock USDC. It has no value and can't be cashed out.`,
                ],
                [
                  "Feeds pause.",
                  "A stream glitch or a blocked lens fails a round; its market rolls to the next window and resolves NO only if the feed stays down for hours.",
                ],
                ["The video is the owner's.", "Each camera plays in its owner's embedded player, never rehosted."],
              ]}
            />
          </Section>
        </article>
      </div>
      <SiteFooter page="docs" play={play} />
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className="scroll-mt-6 border-t-2 border-dashed border-paper-line pt-10 first:border-0 first:pt-0 [&+&]:mt-10"
    >
      <h2
        id={`${id}-title`}
        className="font-display text-[clamp(2.25rem,4vw,2.75rem)] font-black uppercase leading-none"
      >
        {title}
      </h2>
      <div className="mt-5 grid max-w-[68ch] gap-5 [&>*]:min-w-0 text-[17px] font-medium leading-relaxed [&_code]:rounded [&_code]:bg-ink/8 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[15px]">
        {children}
      </div>
    </section>
  );
}

/** A sequence the reader follows in order, numbered on amber lamps like the landing's how-to-play. */
function Steps({ steps }: { steps: readonly (readonly [string, string])[] }) {
  return (
    <ol className="grid gap-5">
      {steps.map(([title, body], i) => (
        <li key={title} className="grid grid-cols-[40px_minmax(0,1fr)] gap-4">
          <span className="grid size-10 place-items-center rounded-full border-[3px] border-ink bg-amber font-display text-xl font-black">
            {i + 1}
          </span>
          <div>
            <h3 className="font-display text-xl font-black uppercase tracking-[0.04em]">{title}</h3>
            <p className="mt-0.5">{body}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

function Bullets({ items }: { items: readonly (readonly [string, string])[] }) {
  return (
    <ul className="grid list-disc gap-3 pl-5 marker:text-shell-lo">
      {items.map(([lead, body]) => (
        <li key={lead}>
          <b className="font-extrabold">{lead}</b> {body}
        </li>
      ))}
    </ul>
  );
}

/** A command to copy: printed on the deck's ink, with a copy button (the selection works too). */
function Code({ label, children }: { label: string; children: string }) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const copy = () =>
    navigator.clipboard.writeText(children).then(
      () => setCopied("yes"),
      () => setCopied("failed"),
    );
  return (
    <figure className="overflow-hidden rounded-xl border-[3px] border-ink bg-ink text-lit">
      <figcaption className="flex items-center justify-between gap-4 border-b-2 border-deck-line px-4 py-2 text-[13px] font-extrabold text-dim">
        {label}
        <button
          type="button"
          onClick={copy}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-2 font-extrabold text-amber hover:bg-deck-2"
        >
          {copied === "yes" ? <Check aria-hidden className="size-4" /> : <Copy aria-hidden className="size-4" />}
          {copied === "yes" ? "Copied" : copied === "failed" ? "Select and copy" : "Copy"}
        </button>
      </figcaption>
      <pre className="overflow-x-auto px-4 py-3.5 font-mono text-[13px] leading-relaxed">{children}</pre>
    </figure>
  );
}

function LinkRow({ children }: { children: ReactNode }) {
  return <p className="flex flex-wrap gap-x-6 gap-y-2">{children}</p>;
}

/** A link out of the manual, in the shell's deep orange; it opens a new tab and says so to screen readers. */
function Link({ href, mono, children }: { href: string; mono?: boolean; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={`font-extrabold text-shell-lo underline decoration-shell-lo/40 decoration-2 underline-offset-4 hover:decoration-shell-lo ${mono ? "font-mono text-[15px]" : ""}`}
    >
      {children}
      <ArrowUpRight aria-hidden className="ml-1 inline size-4 align-[-2px]" strokeWidth={2.75} />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

const PROGRAM_NAMES: Record<string, string> = { oracle: "Oracle", pmamm: "pm-AMM adapter" };

/** The UTC hours a feed operates, as ranges ("08:00–20:59 UTC"). */
function hoursLabel(utc: readonly number[]): string {
  if (utc.length === 24) return "every hour";
  const ranges: [number, number][] = [];
  for (const h of utc) {
    const r = ranges.at(-1);
    if (r && r[1] === h - 1) r[1] = h;
    else ranges.push([h, h]);
  }
  const hh = (h: number) => String(h).padStart(2, "0");
  return `${ranges.map(([a, b]) => `${hh(a)}:00–${hh(b)}:59`).join(", ")} UTC`;
}

/** What is deployed, read live: the programs, the live feed, and the totals so far. */
function Deployment({ feed }: { feed: Feed | null }) {
  const source = useDataSource();
  const stats = useQuery(q.stats(source));
  const s = stats.data;
  return (
    <>
      <SimTag className="justify-self-start" />
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-[180px_minmax(0,1fr)]">
        {s?.programs.programs.map((p) => (
          <Row key={p.id} term={PROGRAM_NAMES[p.name] ?? p.name}>
            <Address value={p.id} />
          </Row>
        ))}
        {feed && (
          <Row term="Live feed">
            <span className="font-mono text-[15px]">{feed.name}</span> · every {feed.cadenceSecs / 60} minutes,{" "}
            {hoursLabel(feed.hours.utc)} · <Address value={feed.address} />
          </Row>
        )}
        <Row term="Collateral">mock USDC (mUSDC), the pm-AMM devnet faucet's token</Row>
      </dl>
      {stats.error ? (
        <p className="text-[15px] text-ink/75">The live figures can't be read right now.</p>
      ) : s ? (
        <Numbers s={s} />
      ) : (
        <p className="text-[15px] text-ink/75">Reading the live figures…</p>
      )}
      <LinkRow>
        <Link href={`${BRAND.repo}#verify-it-on-devnet`}>Verify the programs with the Solana CLI</Link>
      </LinkRow>
    </>
  );
}

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="font-extrabold">{term}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function Address({ value }: { value: string }) {
  return (
    <a
      href={explorerAddress(value)}
      target="_blank"
      rel="noreferrer"
      className="break-all font-mono text-[15px] text-shell-lo underline decoration-shell-lo/40 decoration-2 underline-offset-4 hover:decoration-shell-lo"
    >
      {value}
      <span className="sr-only"> (Solana Explorer, opens in a new tab)</span>
    </a>
  );
}

/** The totals so far, on the cabinet's LEDs: a meter window set into the manual's page. */
function Numbers({ s }: { s: Stats }) {
  const rounds = s.feeds.reduce((a, f) => a + f.rounds.opened, 0);
  const cells: [string, string][] = [
    ["Rounds", String(rounds)],
    ["Markets", String(s.markets.opened)],
    ["Trades", String(s.markets.trades)],
    ["Players", String(s.markets.traders)],
    ["mUSDC traded", fmtUsdc(s.markets.volume).replace(/\.\d+$/, "")],
  ];
  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border-[3px] border-ink bg-ink sm:grid-cols-3">
      {cells.map(([k, v]) => (
        <div key={k} className="bg-glass px-4 py-4 last:col-span-2">
          <dt className="text-[13px] font-extrabold text-lit">{k}</dt>
          <dd className="mt-1.5">
            <Segment value={v} className="text-3xl" />
          </dd>
        </div>
      ))}
    </dl>
  );
}
