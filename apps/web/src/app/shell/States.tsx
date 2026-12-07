// Whole-screen states: loading the cabinet, a fault that says what failed, and the wait for the player's wallet.
import type { ReactNode } from "react";
import { useSeat } from "@/lib/play/seat";
import { usePlayer, type Player } from "@/lib/play/session";
import { Segment } from "@/ui/Segment";

export function Loading({ what = "Warming up the cabinet" }: { what?: string }) {
  return (
    <div className="grid min-h-dvh place-content-center gap-3 text-center" role="status">
      <Segment value="LOADING" kind={14} className="text-3xl" />
      <span className="text-sm font-bold">{what}</span>
    </div>
  );
}

/** Anything thrown, said plainly. */
export function Fault({ title, error }: { title: string; error: unknown }) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="grid min-h-dvh place-content-center p-6" role="alert">
      <div className="deck-panel max-w-lg p-6">
        <h1 className="font-display text-3xl font-black tracking-[0.06em] text-led-red">{title}</h1>
        <p className="mt-2 text-sm font-semibold text-lit">{message}</p>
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

/** A screen that is about the player's wallet: shown once it is seated; until then, its start or its failure. */
export function WithPlayer({ children }: { children: (player: Player) => ReactNode }) {
  const seat = useSeat();
  const player = usePlayer();
  if (player) return children(player);
  if (seat.kind === "failed") return <Fault title="WALLET OFFLINE" error={seat.error} />;
  return <Loading what="Starting your play wallet" />;
}
