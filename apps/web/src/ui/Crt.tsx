// The CRT: a black bezel, curved glass, scanlines and a vignette over whatever plays inside.
import type { ReactNode } from "react";
import { cx } from "./cx";

export function Crt({ children, className, dim }: { children: ReactNode; className?: string; dim?: boolean }) {
  return (
    <div
      className={cx(
        "rounded-cab bg-ink p-3 shadow-[inset_0_0_0_3px_oklch(0.32_0.02_50),0_10px_0_var(--color-shell-lo),0_22px_40px_-12px_oklch(0.3_0.12_40/0.6)] sm:p-[18px]",
        className,
      )}
    >
      <div className="scanlines relative aspect-video overflow-hidden rounded-[30px/24px] bg-glass">
        <div
          className={cx(
            "absolute inset-0 transition-[filter] duration-700",
            dim && "brightness-[0.45] grayscale-[0.7]",
          )}
        >
          {children}
        </div>
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-[3] bg-[radial-gradient(ellipse_at_50%_45%,transparent_55%,oklch(0_0_0/0.55))]"
        />
      </div>
    </div>
  );
}

/** Content laid over the CRT glass, above the scanlines. */
export function CrtLayer({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("absolute inset-0 z-[4]", className)}>{children}</div>;
}
