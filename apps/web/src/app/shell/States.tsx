// Whole-screen states: loading the cabinet, and a fault that says what failed.
import { Segment } from "@/ui/Segment";

export function Loading() {
  return (
    <div className="grid min-h-dvh place-content-center gap-3 text-center" role="status">
      <Segment value="LOADING" kind={14} className="text-3xl" />
      <span className="text-sm font-bold">Warming up the cabinet</span>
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
