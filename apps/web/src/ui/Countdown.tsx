// A countdown on segment LEDs, spoken as words ("4 minutes 12 seconds"), not as the digits a screen reader would read.
import { countdown, spokenCountdown } from "@/lib/game/time";
import { Segment } from "./Segment";

export function Countdown({ secs, className }: { secs: number; className?: string }) {
  return (
    <Segment value={countdown(secs)} label={spokenCountdown(secs)} {...(className !== undefined && { className })} />
  );
}
