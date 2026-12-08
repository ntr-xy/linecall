// Whole-screen states: loading the cabinet, a fault that says what failed, a page that does not exist, and the wait for
// the player's wallet.
import type { ReactNode } from "react";
import { ApiError } from "@/lib/api/source";
import { SITE_URL } from "@/lib/env";
import { faultCopy } from "@/lib/fault";
import { playMoneyRule, useDripTerms } from "@/lib/play/dripTerms";
import { useSeat } from "@/lib/play/seat";
import { usePlayer, type Player } from "@/lib/play/session";
import { NotFound } from "@/ui/NotFound";
import { TopBar } from "./TopBar";
import { Segment } from "@/ui/Segment";

export function Loading({ what = "Warming up the cabinet" }: { what?: string }) {
  return (
    <div className="grid min-h-dvh place-content-center gap-3 text-center" role="status">
      <Segment value="LOADING" kind={14} className="text-3xl" />
      <span className="text-sm font-bold">{what}</span>
    </div>
  );
}

/** A path no route matches, or a round, feed or market the API does not know: the way back to the cab. */
export function Missing() {
  return (
    <div className="grid min-h-dvh place-content-center p-6">
      <NotFound
        primary={{ label: "BACK TO THE CAB", href: "/" }}
        secondary={{ label: "How it plays", href: SITE_URL }}
      />
    </div>
  );
}

/** A route that failed: an API 404 is a missing page (retrying cannot help), anything else a fault. */
export function RouteFault({ error }: { error: unknown }) {
  if (error instanceof ApiError && error.status === 404) return <Missing />;
  return <Fault title="CAB OUT OF ORDER" error={error} />;
}

/** Anything thrown, said plainly (lib/fault.ts), with the raw error one tap away for a bug report. */
export function Fault({ title, error }: { title: string; error: unknown }) {
  const { plain, detail } = faultCopy(error);
  return (
    <div className="grid min-h-dvh place-content-center p-6" role="alert">
      <div className="deck-panel max-w-lg p-6">
        <h1 className="font-display text-3xl font-black tracking-[0.06em] text-led-red">{title}</h1>
        <p className="mt-2 text-sm font-semibold text-lit">{plain}</p>
        {detail !== null && (
          <details className="mt-3 text-xs text-dim">
            <summary className="cursor-pointer font-extrabold tracking-[0.12em]">WHAT FAILED</summary>
            <p className="mt-1.5 break-words font-mono">{detail}</p>
          </details>
        )}
        <button
          type="button"
          onClick={() => location.reload()}
          className="mt-4 rounded-lg border-[3px] border-ink bg-amber px-4 py-2 font-display text-lg font-black text-ink"
        >
          TRY AGAIN
        </button>
      </div>
    </div>
  );
}

/**
 * A screen that is about the player's wallet: shown once it is seated; until then the way to sign in, the wallet's
 * start, or its failure.
 */
export function WithPlayer({ children }: { children: (player: Player) => ReactNode }) {
  const seat = useSeat();
  const player = usePlayer();
  if (player) return children(player);
  if (seat.kind === "signedOut")
    return (
      <>
        <TopBar feed={null} cab={null} />
        <SignInPanel signIn={seat.signIn} />
      </>
    );
  if (seat.kind === "failed") return <Fault title="WALLET OFFLINE" error={seat.error} />;
  return <Loading what="Starting your wallet" />;
}

/** Signed out: what signing in gives, and the one button that does it. */
export function SignInPanel({ signIn }: { signIn(): void }) {
  const terms = useDripTerms();
  return (
    <div className="grid min-h-[60dvh] place-content-center p-6">
      <section aria-labelledby="sign-in-title" className="deck-panel grid max-w-md gap-4 p-6">
        <h1 id="sign-in-title" className="font-display text-4xl font-black tracking-[0.06em] text-marquee">
          SIGN IN TO PLAY
        </h1>
        <p className="text-[15px] font-semibold leading-relaxed text-lit">
          Sign in with your email. You get a wallet and free devnet play money (mUSDC) to trade with. No wallet app, no
          seed phrase.
        </p>
        <p className="text-[13px] font-semibold leading-relaxed text-dim">{playMoneyRule(terms)} It has no value.</p>
        <button
          type="button"
          onClick={signIn}
          className="justify-self-start rounded-lg border-[3px] border-ink bg-amber px-5 py-2.5 font-display text-xl font-black tracking-[0.06em] text-ink transition-transform hover:-translate-y-0.5"
        >
          SIGN IN
        </button>
      </section>
    </div>
  );
}
