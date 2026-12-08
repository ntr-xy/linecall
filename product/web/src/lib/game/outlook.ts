// Whether a market is coming on a round that has none yet, said to a player: the oracle's eligibility (the API's
// mirror of oracle::odds) for the round's window. Eligible: the keeper opens one ahead of the minute. Not eligible:
// why not, in words; until then the round is a free call.
import type { Eligibility } from "../api/types";

export type Outlook = { coming: boolean; why: string };

const WHY: Record<string, string> = {
  ineligibleFeedHistory:
    "Markets start once the camera has a day of clean rounds behind it; until then every round is a free call.",
  ineligibleHourHistory: "Markets start once this hour has three counted minutes; until then it's a free call.",
  ineligibleExpectedValue: "This hour is too quiet for a market: too few vehicles on average.",
  ineligibleFailureRate: "Too many rounds went void lately; markets pause until the camera reads reliably again.",
  ineligibleThreshold: "The line sits too far from what this hour usually does to price a fair market.",
  feedNotActive: "This camera is retired.",
};

export function outlookOf(e: Eligibility): Outlook {
  if (e.eligible) return { coming: true, why: "A market opens on this round ahead of the minute." };
  return { coming: false, why: (e.refusal && WHY[e.refusal]) ?? "No market on this round." };
}
