// A moulded deck panel with its heading in marquee lettering.
import type { ReactNode } from "react";
import { cx } from "./cx";

export function Panel({
  title,
  children,
  className,
  action,
}: {
  title?: string;
  children: ReactNode;
  className?: string;
  action?: ReactNode;
}) {
  return (
    <section className={cx("deck-panel flex flex-col gap-3 p-4", className)}>
      {title && (
        <header className="flex items-baseline justify-between gap-2">
          <h2 className="font-display text-xl font-black uppercase tracking-[0.12em] text-marquee">{title}</h2>
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

/** A small caps label on the deck. */
export function Cap({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cx("text-[11px] font-extrabold uppercase tracking-[0.18em] text-dim", className)}>{children}</span>
  );
}
