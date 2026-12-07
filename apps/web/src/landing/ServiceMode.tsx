// The cabinet's service mode, for developers and judges: the API's OpenAPI document, the live feed's pinned spec with
// the command that reruns a counted minute, and the repo for running the engine a verifier runs. A test menu on the
// cabinet's glass, not a card grid.
import { ArrowUpRight } from "lucide-react";
import type { Feed, RoundSummary } from "@/lib/api/types";
import { BRAND } from "@/lib/brand";
import { API_URL } from "@/lib/env";
import { rerunCommand } from "@/lib/rerun";
import { shortKey } from "@/lib/format";

const repoPath = BRAND.repo.replace(/^https:\/\//, "");

export function ServiceMode({ feed, round }: { feed: Feed | null; round: RoundSummary | null }) {
  return (
    <section
      id="service"
      aria-labelledby="service-title"
      className="mx-auto mt-14 max-w-6xl rounded-[18px] border-4 border-ink bg-glass px-5 py-7 text-lit shadow-[0_6px_0_var(--color-shell-lo),0_14px_28px_-8px_oklch(0.3_0.12_40/0.5)] sm:px-9 sm:py-9"
    >
      <h2
        id="service-title"
        className="font-display text-[clamp(2.25rem,4vw,3rem)] font-black uppercase leading-none tracking-[0.08em] text-marquee"
      >
        Service mode
      </h2>
      <p className="mt-3 max-w-[60ch] text-[15px] font-semibold leading-relaxed text-dim">
        For developers and judges: read the data the cabinet runs on, check the recipe that counts it, and run the
        counter on your own machine.
      </p>
      <ul className="mt-7">
        <Item name="The API">
          <p>
            Every feed, round, signed reading and market as JSON. The OpenAPI document describes each route and what it
            returns.
          </p>
          <Out href={`${API_URL}/v1/openapi.json`}>GET /v1/openapi.json</Out>
        </Item>
        <Item name="The pinned spec">
          <p>
            The live feed's recipe, fixed by its hash: which stream, the detector model, the counting line and the view
            check. Rerun a counted minute with it and you get the verifiers' number.
          </p>
          {feed && (
            <Out href={`${API_URL}/v1/specs/${feed.spec.hash}`}>GET /v1/specs/{shortKey(feed.spec.hash, 6)}</Out>
          )}
          {round ? (
            <>
              <pre className="mt-4 whitespace-pre-wrap break-all rounded-lg border-2 border-deck-line bg-ink px-3.5 py-3 font-mono text-xs leading-relaxed text-lit">
                {rerunCommand(round)}
              </pre>
              <p className="mt-2 text-[13px] text-dim">
                The last counted minute, from a checkout of the repo, while YouTube still holds it (about an hour).{" "}
                <Out href={`${BRAND.repo}#check-a-round-yourself`} inline>
                  Check a round yourself
                </Out>
              </p>
            </>
          ) : (
            <p className="mt-2 text-[13px] text-dim">
              The command to rerun a minute prints here, and on its receipt, once the first one is counted.
            </p>
          )}
        </Item>
        <Item name="Run a verifier">
          <p>
            The engine every verifier runs is in the repo: set it up, fetch the pinned model and read any window
            yourself. Verifiers are allowlisted on devnet, so committing counts to rounds takes the config authority's
            approval.
          </p>
          <Out href={`${BRAND.repo}#setup`}>{repoPath} · setup</Out>
        </Item>
      </ul>
    </section>
  );
}

function Item({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <li className="grid gap-x-10 gap-y-2 border-t-2 border-dashed border-deck-line py-6 last:pb-0 md:grid-cols-[220px_minmax(0,1fr)]">
      <h3 className="font-display text-2xl font-black uppercase leading-tight tracking-[0.08em] text-marquee">
        {name}
      </h3>
      <div className="max-w-[68ch] text-[15px] font-semibold leading-relaxed">{children}</div>
    </li>
  );
}

/** A link out (API, repo), in amber: it opens a new tab, and says so to screen readers. */
function Out({ href, inline, children }: { href: string; inline?: boolean; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={
        inline
          ? "font-bold text-amber underline underline-offset-2"
          : "mt-3 inline-flex items-center gap-1.5 font-mono text-[13px] font-bold text-amber underline decoration-amber/45 underline-offset-4 hover:decoration-amber"
      }
    >
      {children}
      <ArrowUpRight aria-hidden className="inline size-4 shrink-0 align-[-3px]" strokeWidth={2.75} />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
