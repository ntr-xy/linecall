// How a stage reads on the round board: a short description and a status word, in the cabinet's voice.
import type { Market } from "@/lib/api/types";
import type { Stage } from "@/lib/game/stage";

export type Tone = "open" | "live" | "busy" | "over" | "under" | "void" | "idle";

export function boardLabel(stage: Stage, market: Market | undefined): { what: string; status: string; tone: Tone } {
  const line = market ? `Over ${market.threshold}?` : null;
  switch (stage.kind) {
    case "trading":
      return { what: `${line} · trading`, status: "OPEN", tone: "open" };
    case "upcoming":
      // No market on it: a free call, and nothing more to say about its status.
      return line
        ? { what: `${line} · trading closed`, status: "CLOSED", tone: "idle" }
        : { what: "free call", status: "", tone: "idle" };
    case "live":
      return { what: "playing now", status: "LIVE", tone: "live" };
    case "reading":
      return { what: "verifiers reading", status: "COUNTING", tone: "busy" };
    case "committing":
      return { what: "counts sealing", status: "COUNTING", tone: "busy" };
    case "revealing":
      return { what: "counts opening", status: "REVEAL", tone: "busy" };
    case "settling":
      return { what: "settling on chain", status: "SETTLING", tone: "busy" };
    case "final":
      return stage.result
        ? {
            what: `${stage.value} vehicles`,
            status: stage.result.outcome === "yes" ? "OVER" : "UNDER",
            tone: stage.result.outcome === "yes" ? "over" : "under",
          }
        : { what: `${stage.value} vehicles`, status: "COUNTED", tone: "idle" };
    case "void":
      return {
        what: "void",
        status: stage.roll ? ("resolvedNo" in stage.roll ? "NO · LAST TRY" : "ROLLED") : "VOID",
        tone: "void",
      };
  }
}
