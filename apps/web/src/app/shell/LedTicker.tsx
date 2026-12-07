// Transaction and error notices as an LED ticker under the marquee (sonner underneath, restyled).
import { Toaster } from "sonner";

export function LedTicker() {
  return (
    <Toaster
      position="top-center"
      // Below the marquee, clear of the control deck and its START button.
      offset={96}
      toastOptions={{
        unstyled: true,
        classNames: {
          toast:
            "flex w-[min(92vw,440px)] items-center gap-3 rounded-xl border-[3px] border-ink bg-glass px-4 py-3 font-sans text-sm font-bold text-amber shadow-[0_8px_24px_-6px_oklch(0.2_0.05_40/0.6)]",
          title: "font-display text-lg font-black tracking-[0.08em]",
          description: "text-[12px] font-semibold text-lit",
          error: "!text-led-red",
          success: "!text-led-green",
        },
      }}
    />
  );
}
