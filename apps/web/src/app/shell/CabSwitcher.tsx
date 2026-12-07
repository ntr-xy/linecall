// The cab chip on the marquee: the cab on screen, and a pull-down of every cab on the floor. Feeds on-chain switch the
// screen; a camera the frozen calibration left out (lib/cabs.ts `lineup`) is listed dark, with the reason.
import { Menu } from "@base-ui/react/menu";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import { lineup, type CabSlot } from "@/lib/cabs";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { cx } from "@/ui/cx";

const place = (s: CabSlot) => `${s.cab.place}${s.cab.city ? `, ${s.cab.city}` : ""}`;

export function CabSwitcher({ feed }: { feed: string }) {
  const source = useDataSource();
  const feeds = useQuery(q.feeds(source));
  const slots = lineup(feeds.data ?? []);
  const here = slots.find((s) => s.feed === feed);
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={here ? `Cab ${here.cab.number}, ${place(here)}: switch cab` : "Switch cab"}
        className="flex items-center gap-2 whitespace-nowrap rounded-[10px] border-2 border-ink px-3 py-1.5 text-[13px] font-extrabold uppercase tracking-[0.08em] text-ink hover:bg-ink/10 data-[popup-open]:bg-ink data-[popup-open]:text-marquee"
      >
        <span aria-hidden className="size-2.5 rounded-full bg-led-red shadow-[0_0_8px_var(--color-led-red)]" />
        <span>CAB {here?.cab.number ?? "--"}</span>
        {here && <span className="hidden 2xl:inline">· {place(here)}</span>}
        <ChevronDown size={16} strokeWidth={3} aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={10} align="start" className="z-40">
          <Menu.Popup className="deck-panel w-[min(340px,calc(100vw-24px))] origin-[var(--transform-origin)] p-2 transition-[opacity,transform] duration-150 ease-out data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0">
            <p className="px-3 pb-2 pt-1 font-display text-sm font-black tracking-[0.14em] text-marquee">THE FLOOR</p>
            {slots.map((s) =>
              s.kind === "feed" ? (
                <FeedItem key={s.feed} slot={s} here={s.feed === feed} />
              ) : (
                <Dark key={s.feed} slot={s} />
              ),
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

const row = "grid grid-cols-[auto_1fr_auto] items-start gap-x-3 rounded-[10px] px-3 py-2.5";

function FeedItem({ slot, here }: { slot: Extract<CabSlot, { kind: "feed" }>; here: boolean }) {
  const live = slot.status === "active";
  return (
    <Menu.LinkItem
      closeOnClick
      render={<Link to="/cab/$feed" params={{ feed: slot.feed }} />}
      aria-current={here ? "page" : undefined}
      className={cx(row, "text-lit outline-none data-[highlighted]:bg-deck-2", here && "bg-deck-2")}
    >
      <Lamp on={live} />
      <span>
        <b className="block text-sm font-extrabold tracking-[0.06em]">CAB {slot.cab.number}</b>
        <span className="block text-sm text-dim">{place(slot)}</span>
      </span>
      <span className={cx("text-[11px] font-extrabold tracking-[0.14em]", live ? "led-red" : "text-dim")}>
        {here ? "ON SCREEN" : live ? "LIVE" : "RETIRED"}
      </span>
    </Menu.LinkItem>
  );
}

function Dark({ slot }: { slot: Extract<CabSlot, { kind: "notCertified" }> }) {
  return (
    <Menu.Item disabled className={cx(row, "text-dim")}>
      <Lamp on={false} />
      <span>
        <b className="block text-sm font-extrabold tracking-[0.06em]">CAB {slot.cab.number}</b>
        <span className="block text-sm">{place(slot)}</span>
        <span className="mt-1 block text-xs leading-snug">
          Failed its camera check in calibration, so it was never put on-chain.
        </span>
      </span>
      <span className="text-[11px] font-extrabold tracking-[0.14em]">NOT CERTIFIED</span>
    </Menu.Item>
  );
}

/** Red means live (the Lamp Meaning Rule); an unlit lamp keeps its socket. */
const Lamp = ({ on }: { on: boolean }) => (
  <span
    aria-hidden
    className={cx(
      "mt-1 size-2.5 rounded-full",
      on ? "bg-led-red shadow-[0_0_8px_var(--color-led-red)]" : "border-2 border-deck-line bg-transparent",
    )}
  />
);
