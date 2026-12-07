// The command that reruns a round's count on your own machine, spelled once: the round receipt and the landing page's
// service panel both show it. It is the root README's "Check a round yourself", run from a checkout of the repo.
import type { RoundSummary } from "./api/types";

/** The window start as the CLI takes it: ISO 8601 UTC, whole seconds. */
const isoStart = (windowStart: number): string => new Date(windowStart * 1000).toISOString().replace(".000Z", "Z");

/** `bunx parallax read` for a round's spec, window and source, broken across two lines for a narrow receipt. */
export function rerunCommand(round: Pick<RoundSummary, "specHash" | "windowStart" | "source">): string {
  return (
    `bunx parallax read --spec specs/${round.specHash}.json \\\n` +
    `  --start ${isoStart(round.windowStart)} --source ${round.source.locator}`
  );
}
