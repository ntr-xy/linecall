// The landing site's chrome, shared by its two pages (the landing and the docs): the lit marquee across the top and
// the cabinet's base at the foot (the footer), plus the links into the app.
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ArrowUpRight, Mail } from "lucide-react";
import { useLayoutEffect, useRef, type AnchorHTMLAttributes, type ReactNode } from "react";
import { BRAND } from "@/lib/brand";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import type { CabState } from "@/lib/data/useCab";
import type { BoardRow } from "@/lib/game/cab";
import type { Stage } from "@/lib/game/stage";
import { API_URL, APP_URL, DATA_SOURCE } from "@/lib/env";
import { clock } from "@/lib/game/time";
import { useDripTerms } from "@/lib/play/dripTerms";
import { cx } from "@/ui/cx";
import { GithubMark } from "@/ui/GithubMark";
import { Wordmark } from "@/ui/Wordmark";

export type Side = "yes" | "no";
/** The site's pages: the landing, the docs, and the 404 page Cloudflare serves for any path the site does not have. */
export type Page = "landing" | "docs" | "notFound";

/** The app's camera page for a feed, with the side chosen here when there is one (the route reads `side`: yes | no). */
export const cabLink = (feed: string, side?: Side): string =>
  `${APP_URL}/cam/${encodeURIComponent(feed)}${side ? `?side=${side}` : ""}`;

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

/** Where every TRADE button goes: the live cab, or the app's front door while no feed is live. */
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
/** The round a trader wants to see: the newest one a market settled on, else the newest counted at all. */
export const lastSettled = (cab: CabState | null): Counted | null =>
  cab?.view.board.find((r): r is Counted => r.stage.kind === "final" && r.stage.result !== null) ?? lastCounted(cab);

/** A path on the landing site: the docs live at /docs/, the landing's sections at /#id. */
const onLanding = (page: Page, hash: string) => (page === "landing" ? `#${hash}` : `/#${hash}`);

/** Where the camera is and whether it's on: "Kabukicho, Tokyo · live now", or when its next round is. */
function onAir(cab: CabState): string {
  const place = [cab.cab.place, cab.cab.city].filter(Boolean).join(", ");
  const next = cab.view.nextWindow;
  if (cab.view.open) return `${place} · live now`;
  return next === null ? place : `${place} · next round ${clock(next, cab.cab.timeZone)} ${cab.cab.zoneLabel}`;
}

/**
 * Publishes the marquee's height as `--marquee-h` on the root while it is stuck to the top of the window (laptop width
 * up), and 0 while it scrolls away with the page. The site's CSS reads it for everything that must clear the marquee:
 * the scroll padding that lands a `#section` link below it, and the top of every sticky column.
 */
function useMarqueeHeight() {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const publish = () => {
      const stuck = getComputedStyle(el).position === "sticky";
      root.style.setProperty("--marquee-h", `${stuck ? Math.ceil(el.getBoundingClientRect().height) : 0}px`);
    };
    publish();
    const resize = new ResizeObserver(publish);
    resize.observe(el);
    // The breakpoint can flip sticky on or off without changing the marquee's size.
    const wide = matchMedia("(min-width: 64rem)");
    wide.addEventListener("change", publish);
    return () => {
      resize.disconnect();
      wide.removeEventListener("change", publish);
      root.style.removeProperty("--marquee-h");
    };
  }, []);
  return ref;
}

export function SiteMarquee({ page, play, cab }: { page: Page; play: string; cab: CabState | null }) {
  const ref = useMarqueeHeight();
  const nav =
    "rounded-md px-1 py-1 underline-offset-[6px] decoration-[3px] decoration-shell-lo hover:underline aria-[current=page]:underline focus-visible:outline-3 focus-visible:outline-ink";
  return (
    // The cabinet's sign as lit acrylic, hung from the top edge of the window: nothing of the page shows above it, and
    // what scrolls under it (it stays in view from laptop width up) blurs through the plastic.
    <header
      ref={ref}
      className="marquee-glass z-40 mx-3 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-b-[14px] border-4 border-t-0 border-ink px-5 pb-3 pt-[calc(0.75rem+env(safe-area-inset-top))] sm:mx-8 lg:sticky lg:top-0 lg:mx-12 lg:px-7 xl:mx-[120px] xl:gap-x-8"
    >
      <a
        href={page === "landing" ? "#top" : "/"}
        className="text-[36px] min-[400px]:text-[44px] sm:text-[56px]"
        aria-label={`${BRAND.name} home`}
      >
        <Wordmark />
      </a>
      {/* On a tablet the links take the marquee's second row (where a phone shows the tagline); on a laptop, its first. */}
      <nav
        aria-label="Site"
        className="hidden gap-5 text-sm font-extrabold uppercase tracking-[0.08em] md:order-last md:flex md:basis-full lg:order-none lg:basis-auto"
      >
        <a className={nav} href={onLanding(page, "how")}>
          How it works
        </a>
        <a className={nav} href="/docs/" aria-current={page === "docs" ? "page" : undefined}>
          Docs
        </a>
        <AppLink className={nav} href={`${APP_URL}/leaderboard`}>
          Leaderboard
        </AppLink>
      </nav>
      {/* Which street is on, on screens wide enough to keep the marquee one row. */}
      {page === "landing" && (
        <div className="ml-auto hidden text-right text-[11px] font-extrabold uppercase leading-relaxed tracking-[0.22em] min-[1600px]:block">
          <span className="block">{cab ? onAir(cab) : "Live street cameras"}</span>
          <span className="block">{BRAND.subtitle}</span>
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
        TRADE
        <ArrowUpRight aria-hidden className="size-4 text-amber" strokeWidth={3} />
      </AppLink>
      <span className="basis-full font-display text-lg font-black uppercase leading-tight tracking-[0.03em] md:hidden">
        {BRAND.tagline.join(" ")}
      </span>
    </header>
  );
}

/** The play money a new player is sent ("50"), as the API states it; null while unknown (or in the simulation). */
export function useFreeStake(): string | null {
  const terms = useDripTerms();
  return terms ? terms.stake.replace(/\.0+$/, "") : null;
}

/** The play-money line under every START TRADING, in the API's own numbers when it says them. */
export function FreeMoney({ className }: { className?: string }) {
  const free = useFreeStake();
  return (
    <span className={className}>
      {free ? `${free} free test mUSDC` : "Free test mUSDC"} when you sign in with email
    </span>
  );
}

/** The cabinet's base: the name and the way in, every link the site has, how to reach us, and the one line about money. */
export function SiteFooter({ page, play }: { page: Page; play: string }) {
  const docs = (hash: string) => (page === "docs" ? `#${hash}` : `/docs/#${hash}`);
  return (
    <footer className="mx-3 mt-16 rounded-t-[40px] border-4 border-b-0 border-ink bg-[linear-gradient(180deg,var(--color-deck-2),var(--color-deck)_120px)] px-6 pb-[calc(2rem+env(safe-area-inset-bottom))] pt-10 text-lit sm:mx-8 sm:px-10 lg:mx-[60px] lg:px-14 lg:pt-12">
      <div className="mx-auto grid max-w-6xl gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)]">
        <div className="flex flex-col items-start gap-5">
          <Wordmark tone="lit" className="text-5xl" />
          <p className="max-w-[32ch] text-[15px] font-semibold leading-relaxed text-dim">
            {BRAND.subtitle}. {BRAND.tagline.join(" ")}
          </p>
          <div className="grid gap-2">
            <AppLink
              href={play}
              className="group inline-flex items-center gap-3 justify-self-start rounded-[14px] border-[3px] border-deck-line bg-[oklch(0.2_0.01_50)] px-4 py-3 transition-colors hover:border-amber active:border-amber"
            >
              <span
                aria-hidden
                className="h-9 w-2.5 rounded-full bg-ink shadow-[inset_0_0_0_3px_var(--color-led-red),0_0_14px_var(--color-led-red)] transition-shadow group-hover:shadow-[inset_0_0_0_3px_var(--color-amber),0_0_18px_var(--color-amber)]"
              />
              <span className="font-display text-2xl font-black tracking-[0.06em] text-marquee">START TRADING</span>
              <ArrowRight
                aria-hidden
                className="size-5 text-amber transition-transform group-hover:translate-x-0.5"
                strokeWidth={3}
              />
            </AppLink>
            <FreeMoney className="text-[13px] font-semibold text-dim" />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-x-8 gap-y-8 sm:grid-cols-3">
          <Column title="Trade">
            <Item href={play} app>
              The live camera
            </Item>
            <Item href={`${APP_URL}/leaderboard`} app>
              Leaderboard
            </Item>
            <Item href={`${APP_URL}/me`} app>
              Your portfolio
            </Item>
            <Item href={`${APP_URL}/proof`} app>
              Proof
            </Item>
          </Column>
          <Column title="Learn">
            <Item href={docs("round")}>How a round works</Item>
            <Item href={docs("trading")}>Prices and payouts</Item>
            <Item href={docs("check")}>Check a round</Item>
            <Item href={docs("trust")}>What you trust</Item>
            <Item href={docs("fine-print")}>Fine print</Item>
          </Column>
          <Column title="Build">
            <Item href={docs("api")}>The API</Item>
            <Item href={`${API_URL}/v1/openapi.json`} out>
              OpenAPI
            </Item>
            <Item href={docs("verifier")}>Run a verifier</Item>
            <Item href={docs("deployment")}>Devnet programs</Item>
          </Column>
        </div>
      </div>
      <div className="mx-auto mt-10 flex max-w-6xl flex-col gap-5 border-t-2 border-dashed border-deck-line pt-6 md:flex-row md:items-center md:justify-between">
        <p className="max-w-[78ch] text-[13px] font-semibold leading-relaxed text-dim">
          <b className="text-lit">Solana devnet.</b> Trades are in devnet mUSDC, which has no value and can't be cashed
          out. The video is the camera owner's YouTube stream, embedded, never rehosted.
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <a
            href={`mailto:${BRAND.contact}`}
            className="inline-flex min-h-11 items-center gap-2 rounded-[10px] border-2 border-deck-line px-3 text-[14px] font-bold text-lit transition-colors hover:border-amber hover:text-amber active:border-amber"
          >
            <Mail aria-hidden className="size-[18px]" strokeWidth={2.5} />
            {BRAND.contact}
          </a>
          <a
            href={BRAND.repo}
            target="_blank"
            rel="noreferrer"
            aria-label={`${BRAND.name} on GitHub (opens in a new tab)`}
            title="Source on GitHub"
            className="grid size-11 place-items-center rounded-[10px] border-2 border-deck-line text-lit transition-colors hover:border-amber hover:text-amber active:border-amber"
          >
            <GithubMark className="size-5" />
          </a>
        </div>
      </div>
    </footer>
  );
}

function Column({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h2 className="font-display text-xl font-black uppercase tracking-[0.08em] text-marquee">{title}</h2>
      <ul className="mt-3 grid gap-1 text-[15px] font-semibold">{children}</ul>
    </div>
  );
}

/** A footer link: `out` leaves the site (marked with an arrow), `app` opens the app in a new tab (AppLink). */
function Item({ href, out, app, children }: { href: string; out?: boolean; app?: boolean; children: ReactNode }) {
  // A row tall enough to tap, lit amber on hover and while pressed; links into the app or off the site show the arrow.
  const className =
    "inline-flex min-h-8 items-center gap-1 text-lit decoration-amber decoration-2 underline-offset-4 hover:text-amber hover:underline active:text-amber";
  const arrow = <ArrowUpRight aria-hidden className="size-3.5 opacity-60" strokeWidth={2.75} />;
  if (app)
    return (
      <li>
        <AppLink href={href} className={className}>
          {children}
          {arrow}
        </AppLink>
      </li>
    );
  return (
    <li>
      <a href={href} {...(out ? { target: "_blank", rel: "noreferrer" } : {})} className={className}>
        {children}
        {out && (
          <>
            {arrow}
            <span className="sr-only"> (opens in a new tab)</span>
          </>
        )}
      </a>
    </li>
  );
}
