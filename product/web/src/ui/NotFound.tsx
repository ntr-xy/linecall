// The 404 screen both sites share: a dark cabinet panel with the code lit on its display, one sentence, and the ways
// back. Each site passes its own ways: the app sends the player back to the cab, the landing site to its front page.
import { ArrowRight } from "lucide-react";
import { Segment } from "./Segment";
import { cx } from "./cx";

/** A way out of the 404; `newTab` opens it in a new tab (a link from the landing site into the app). */
export type Way = { label: string; href: string; newTab?: boolean };

export function NotFound({ primary, secondary, className }: { primary: Way; secondary?: Way; className?: string }) {
  return (
    <section
      aria-labelledby="not-found-title"
      className={cx("deck-panel mx-auto w-full max-w-lg p-6 text-center sm:p-8", className)}
    >
      <div className="mx-auto w-fit rounded-xl border-[3px] border-deck-line bg-[oklch(0.16_0.01_50)] px-6 py-3">
        <Segment value="404" className="text-6xl sm:text-7xl" label="Error 404" />
      </div>
      <h1 id="not-found-title" className="mt-5 font-display text-4xl font-black tracking-[0.06em] text-marquee">
        NO SIGNAL
      </h1>
      <p className="mx-auto mt-2 max-w-[34ch] text-[15px] font-semibold leading-relaxed text-lit">
        Nothing plays on this channel. The link may be wrong or out of date.
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-x-6 gap-y-3">
        <a
          href={primary.href}
          className="inline-flex items-center gap-2 rounded-lg border-[3px] border-ink bg-amber px-5 py-2.5 font-display text-xl font-black tracking-[0.06em] text-ink transition-transform hover:-translate-y-0.5"
        >
          {primary.label}
          <ArrowRight aria-hidden className="size-5" strokeWidth={3} />
        </a>
        {secondary && (
          <a
            href={secondary.href}
            {...(secondary.newTab ? { target: "_blank", rel: "noopener" } : {})}
            className="text-sm font-extrabold uppercase tracking-[0.12em] text-dim underline decoration-2 underline-offset-4 hover:text-lit"
          >
            {secondary.label}
          </a>
        )}
      </div>
    </section>
  );
}
