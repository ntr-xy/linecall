// The landing site's chrome, shared by its two pages (the landing and the docs): the lit marquee across the top and
// the cabinet's base at the foot (the footer), plus the links into the app.
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { BRAND } from "@/lib/brand";
import { cabTitle } from "@/lib/cabs";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import type { CabState } from "@/lib/data/useCab";
import type { BoardRow } from "@/lib/game/cab";
import type { Stage } from "@/lib/game/stage";
import { API_URL, APP_URL, DATA_SOURCE } from "@/lib/env";
import { cx } from "@/ui/cx";
import { Wordmark } from "@/ui/Wordmark";

export type Side = "yes" | "no";
/** The site's pages: the landing, the docs, and the 404 page Cloudflare serves for any path the site does not have. */
export type Page = "landing" | "docs" | "notFound";

/** The app's cab for a feed, with the side chosen here when there is one (the cab route reads `side`: yes | no). */
export const cabLink = (feed: string, side?: Side): string =>
  `${APP_URL}/cab/${encodeURIComponent(feed)}${side ? `?side=${side}` : ""}`;

/**
 * A link from the site into the app (the cab, the leaderboard, the proof): it opens the app in a new tab, so the site
 * stays where the visitor left it, and says so to screen readers. Every app-bound link on the site is one of these.
 */
export function AppLink({ children, ...a }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a {...a} target="_blank" rel="noopener">
      {children}
      <span className="sr-only"> (opens the app in a new tab)</span>
    </a>
  );
}

/** Where PRESS START goes: the live cab, or the app's front door while no feed is live. */
export function useLiveFeed() {
  const source = useDataSource();
  const feeds = useQuery(q.feeds(source));
  const live = feeds.data?.find((f) => f.status === "active") ?? null;
  return { live, play: live ? cabLink(live.name) : APP_URL };
}

/** Marks simulated figures as such wherever the site shows them (the build's default data is the simulation). */
export function SimTag({ className }: { className?: string }) {
  if (DATA_SOURCE !== "mock") return null;
  return (
    <span
      className={cx(
        "inline-block rounded-md bg-amber px-2 py-1 text-[10px] font-extrabold tracking-[0.18em] text-ink",
        className,
      )}
    >
      SIMULATION · DEMO DATA
    </span>
  );
}

/** A round the verifiers counted and the program settled. */
export type Counted = BoardRow & { stage: Extract<Stage, { kind: "final" }> };
export const lastCounted = (cab: CabState | null): Counted | null =>
  cab?.view.board.find((r): r is Counted => r.stage.kind === "final") ?? null;

/** A path on the landing site: the docs live at /docs/, the landing's sections at /#id. */
const onLanding = (page: Page, hash: string) => (page === "landing" ? `#${hash}` : `/#${hash}`);

export function SiteMarquee({ page, play, cab }: { page: Page; play: string; cab: CabState | null }) {
  const nav =
    "rounded-md px-1 underline-offset-4 decoration-2 hover:underline focus-visible:outline-3 focus-visible:outline-ink";
  return (
    // The cabinet's sign as lit acrylic: translucent over the shell, so what scrolls under it (it stays in view from
    // laptop width up) blurs through the plastic, lit from behind like the cream marquee it was.
    <header className="marquee-glass z-40 mx-3 mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[14px] border-4 border-ink px-5 py-3 sm:mx-8 lg:sticky lg:top-3 lg:mx-12 lg:px-7 xl:mx-[120px] xl:gap-x-8">
      <a
        href={page === "landing" ? "#top" : "/"}
        className="text-[44px] sm:text-[56px]"
        aria-label={`${BRAND.name} home`}
      >
        <Wordmark />
      </a>
      <nav aria-label="Site" className="hidden gap-5 text-sm font-extrabold uppercase tracking-[0.08em] lg:flex">
        <a className={nav} href={onLanding(page, "how")}>
          How it plays
        </a>
        <a className={nav} href="/docs/" aria-current={page === "docs" ? "page" : undefined}>
          Docs
        </a>
        <AppLink className={nav} href={`${APP_URL}/leaderboard`}>
          Leaderboard
        </AppLink>
      </nav>
      {/* The cab plate belongs to the cab's page, on screens wide enough to keep the marquee one row. */}
      {page === "landing" && (
        <div className="ml-auto hidden text-right text-[11px] font-extrabold leading-relaxed tracking-[0.22em] min-[1600px]:block">
          <span className="block">{cab ? cabTitle(cab.cab) : "CAB 01"}</span>
          <span className="block uppercase">{BRAND.subtitle}</span>
        </div>
      )}
      {/* The way in, on every page and at every width: a lit cabinet button (its lamp goes amber when it is pressed). */}
      <AppLink
        href={play}
        className={cx(
          "group ml-auto inline-flex items-center gap-2.5 rounded-[10px] bg-ink py-2.5 pl-3 pr-4 font-display text-lg font-black tracking-[0.08em] text-marquee shadow-[0_4px_0_oklch(0.12_0.01_50)] transition-[transform,box-shadow] hover:-translate-y-px active:translate-y-1 active:shadow-none focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ink",
          page === "landing" && "min-[1600px]:ml-0",
        )}
      >
        <span
          aria-hidden
          className="h-5 w-2 rounded-full bg-ink shadow-[inset_0_0_0_2px_var(--color-led-red),0_0_10px_var(--color-led-red)] transition-shadow group-hover:shadow-[inset_0_0_0_2px_var(--color-amber),0_0_12px_var(--color-amber)]"
        />
        PLAY
        <ArrowUpRight aria-hidden className="size-4 text-amber" strokeWidth={3} />
      </AppLink>
      <span className="basis-full font-display text-lg font-black uppercase leading-tight tracking-[0.03em] lg:hidden">
        {BRAND.tagline.join(" ")}
      </span>
    </header>
  );
}

/** The cabinet's base: the name and the way in, every link the site has, and the one line about money. */
export function SiteFooter({ page, play }: { page: Page; play: string }) {
  const docs = (hash: string) => (page === "docs" ? `#${hash}` : `/docs/#${hash}`);
  return (
    <footer className="mx-3 mt-16 rounded-t-[40px] border-4 border-b-0 border-ink bg-[linear-gradient(180deg,var(--color-deck-2),var(--color-deck)_120px)] px-6 pb-[calc(2.5rem+env(safe-area-inset-bottom))] pt-10 text-lit sm:mx-8 sm:px-10 lg:mx-[60px] lg:px-14 lg:pt-12">
      <div className="mx-auto grid max-w-6xl gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)]">
        <div className="flex flex-col items-start gap-5">
          <Wordmark tone="lit" className="text-5xl" />
          <p className="max-w-[30ch] text-[15px] font-semibold leading-relaxed text-dim">
            {BRAND.subtitle}. {BRAND.tagline.join(" ")}
          </p>
          <AppLink
            href={play}
            className="group inline-flex items-center gap-3 rounded-[14px] border-[3px] border-deck-line bg-[oklch(0.2_0.01_50)] px-4 py-3 transition-colors hover:border-amber"
          >
            <span
              aria-hidden
              className="h-9 w-2.5 rounded-full bg-ink shadow-[inset_0_0_0_3px_var(--color-led-red),0_0_14px_var(--color-led-red)] transition-shadow group-hover:shadow-[inset_0_0_0_3px_var(--color-amber),0_0_18px_var(--color-amber)]"
            />
            <span className="font-display text-2xl font-black tracking-[0.06em] text-marquee">PRESS START</span>
            <ArrowRight aria-hidden className="size-5 text-amber" strokeWidth={3} />
          </AppLink>
        </div>
        <div className="grid grid-cols-2 gap-x-8 gap-y-8 sm:grid-cols-3">
          <Column title="Play">
            <Item href={play} app>
              Open the cab
            </Item>
            <Item href={`${APP_URL}/leaderboard`} app>
              Leaderboard
            </Item>
            <Item href={`${APP_URL}/proof`} app>
              Proof
            </Item>
            <Item href={`${APP_URL}/me`} app>
              Your tickets
            </Item>
          </Column>
          <Column title="Docs">
            <Item href={docs("round")}>How a round works</Item>
            <Item href={docs("check")}>Check a round</Item>
            <Item href={docs("trust")}>What you trust</Item>
            <Item href={docs("api")}>The API</Item>
            <Item href={docs("verifier")}>Run a verifier</Item>
          </Column>
          <Column title="Source">
            <Item href={BRAND.repo} out>
              GitHub
            </Item>
            <Item href={`${API_URL}/v1/openapi.json`} out>
              OpenAPI
            </Item>
            <Item href={docs("deployment")}>Devnet programs</Item>
          </Column>
        </div>
      </div>
      <p className="mx-auto mt-10 max-w-6xl border-t-2 border-dashed border-deck-line pt-6 text-[13px] font-semibold leading-relaxed text-dim">
        <b className="text-lit">Solana devnet.</b> Trades are in devnet mUSDC, which has no value and can't be cashed
        out. The video is the camera owner's YouTube stream, embedded, never rehosted.{" "}
        <a href={docs("fine-print")} className="font-bold text-amber underline underline-offset-4">
          Fine print
        </a>
      </p>
    </footer>
  );
}

function Column({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h2 className="font-display text-xl font-black uppercase tracking-[0.08em] text-marquee">{title}</h2>
      <ul className="mt-3 grid gap-2.5 text-[15px] font-semibold">{children}</ul>
    </div>
  );
}

/** A footer link: `out` leaves the site (marked with an arrow), `app` opens the app in a new tab (AppLink). */
function Item({ href, out, app, children }: { href: string; out?: boolean; app?: boolean; children: ReactNode }) {
  const className =
    "inline-flex items-center gap-1 text-lit decoration-amber decoration-2 underline-offset-4 hover:text-amber hover:underline";
  if (app)
    return (
      <li>
        <AppLink href={href} className={className}>
          {children}
        </AppLink>
      </li>
    );
  return (
    <li>
      <a
        href={href}
        {...(out ? { target: "_blank", rel: "noreferrer" } : {})}
        className="inline-flex items-center gap-1 text-lit decoration-amber decoration-2 underline-offset-4 hover:text-amber hover:underline"
      >
        {children}
        {out && (
          <>
            <ArrowUpRight aria-hidden className="size-4" strokeWidth={2.75} />
            <span className="sr-only"> (opens in a new tab)</span>
          </>
        )}
      </a>
    </li>
  );
}
