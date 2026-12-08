// A countdown on segment LEDs, spoken as words ("4 minutes 12 seconds"), not as the digits a screen reader would read.
// Under an hour it is minutes and seconds ("4:12"); from an hour it is hours and minutes with their units ("1 H 03 M"),
// since "1:03:15" on a segment display reads as anything from a day to a clock time.
import { countdown, spokenCountdown } from "@/lib/game/time";
import { Segment } from "./Segment";

export function Countdown({ secs, className }: { secs: number; className?: string }) {
  const s = Math.max(0, Math.floor(secs));
  const label = spokenCountdown(s);
  if (s < 3600) return <Segment value={countdown(s)} label={label} {...(className !== undefined && { className })} />;
  const unit = "ml-1 mr-2 font-display text-base font-black tracking-[0.08em] last:mr-0";
  return (
    <span role="img" aria-label={label} className="inline-flex items-baseline">
      <Segment value={String(Math.floor(s / 3600))} {...(className !== undefined && { className })} />
      <span aria-hidden className={unit}>
        H
      </span>
      <Segment
        value={String(Math.floor((s % 3600) / 60)).padStart(2, "0")}
        {...(className !== undefined && { className })}
      />
      <span aria-hidden className={unit}>
        M
      </span>
    </span>
  );
}
