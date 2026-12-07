// Which sound the stage's last change earns: "lock" when the minute the player was betting on closes without their
// bet, "go" when a minute they hold (a ticket or a free call) starts playing. Decided from two consecutive looks at the
// stage, because the stage moves on to the next round the instant betting closes.
import type { Featured } from "./feature";
import type { Stage } from "./stage";

/** One look at the stage. */
export type StageLook = { address: string; mode: Featured["mode"]; kind: Stage["kind"] | null; start: number };

export const lookOf = (f: Featured, stage: Stage | null): StageLook | null =>
  f.mode === "closed"
    ? null
    : { address: f.row.round.address, mode: f.mode, kind: stage?.kind ?? null, start: f.row.round.windowStart };

export function stageCue(prev: StageLook | null, cur: StageLook | null, now: number): "lock" | "go" | null {
  if (!prev || !cur) return null;
  // The player's own minute starts (it may have just replaced the bet it was placed from).
  if (
    cur.kind === "live" &&
    (prev.address !== cur.address || prev.kind !== "live") &&
    cur.mode !== "bet" &&
    cur.mode !== "call"
  )
    return "go";
  // The minute on the deck closed for bets, and the deck moved on without the player in it.
  if (prev.mode === "bet" && prev.address !== cur.address && now >= prev.start) return "lock";
  return null;
}
