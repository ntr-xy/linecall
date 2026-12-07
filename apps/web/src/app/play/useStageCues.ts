// The stage's sounds that no press causes: bets closing on the minute the deck offered, and the player's minute
// starting (cues.ts decides which). Each plays once, on the change that earns it.
import { useEffect, useRef } from "react";
import { lookOf, stageCue, type StageLook } from "@/lib/game/cues";
import { play as sound } from "@/lib/sound";
import type { Play } from "./usePlay";

export function useStageCues(play: Play): void {
  const cur = lookOf(play.stage.featured, play.stage.stage);
  const prev = useRef<StageLook | null>(cur);
  const key = cur ? `${cur.address} ${cur.mode} ${cur.kind}` : "closed";
  useEffect(() => {
    const cue = stageCue(prev.current, cur, play.now);
    if (cue) sound(cue);
    prev.current = cur;
    // Only a change of the stage (its key) is a moment; the clock ticking is not. `cur` and `now` are this render's.
  }, [key]);
}
