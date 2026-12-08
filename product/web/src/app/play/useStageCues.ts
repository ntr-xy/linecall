// The stage's sounds that no press causes: bets closing on the minute the deck offered, and the player's minute
// starting (cues.ts decides which). Each plays once, on the change that earns it.
import { useEffect, useRef } from "react";
import { lookOf, stageCue, type StageLook } from "@/lib/game/cues";
import { notify } from "@/lib/notice";
import { play as sound } from "@/lib/sound";
import type { Play } from "./usePlay";

export function useStageCues(play: Play): void {
  const cur = lookOf(play.stage.featured, play.stage.stage);
  const prev = useRef<StageLook | null>(cur);
  const key = cur ? `${cur.address} ${cur.mode} ${cur.kind}` : "closed";
  useEffect(() => {
    const cue = stageCue(prev.current, cur, play.now);
    if (cue) {
      sound(cue);
      // Seen on the ticker and heard by screen readers (it is a polite live region): sound is never the only signal.
      if (cue === "go") notify("info", "Your minute is playing", "tap each vehicle you see cross");
      else notify("info", "Trading closed", "that minute is playing; the deck moved to the next round");
    }
    prev.current = cur;
    // Only a change of the stage (its key) is a moment; the clock ticking is not. `cur` and `now` are this render's.
  }, [key]);
}
