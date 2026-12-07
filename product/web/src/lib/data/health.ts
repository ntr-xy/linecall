// The API's readiness, said on the marquee ticker when it matters: the API unreachable, or its index behind the chain
// (GET /v1/health answers 503 when a pass is stale, failing or halted). While all is well the ticker says nothing
// about it.
import { useQuery } from "@tanstack/react-query";
import type { Health } from "../api/types";
import { q } from "./queries";
import { useDataSource } from "./source";

export type HealthLine = { tone: "error" | "info"; text: string };

/**
 * What the ticker should say about the API, or null when there is nothing to say. `error` is the latest health read's
 * failure (a previous answer may still be cached: the failure wins). Ages are measured on the API's own clock.
 */
export function healthLine(health: Health | undefined, error: Error | null): HealthLine | null {
  if (error) return { tone: "error", text: "Can't reach the Linecall API · retrying" };
  if (!health || health.ok) return null;
  if (health.halts.length > 0) return { tone: "error", text: "Indexer halted · round data is not updating" };
  const passes = [health.reconcile, health.history];
  // A pass's `at` is its latest attempt: a failing pass has no "last synced" to tell.
  if (passes.some((p) => p.error !== null))
    return { tone: "info", text: "Data delayed · the indexer can't read the chain right now" };
  // Both passes succeeded, at least one too long ago (or none has run yet).
  const ats = passes.map((p) => p.at);
  const last = ats.includes(null) ? null : Math.min(...(ats as number[]));
  return {
    tone: "info",
    text:
      last === null
        ? "Data delayed · the indexer is starting up"
        : `Data delayed · last synced ${ago(health.now - last)}`,
  };
}

const ago = (secs: number): string =>
  secs < 90
    ? `${Math.max(0, Math.round(secs))} s ago`
    : secs < 5_400
      ? `${Math.round(secs / 60)} min ago`
      : `${Math.round(secs / 3_600)} h ago`;

export function useHealthLine(): HealthLine | null {
  const source = useDataSource();
  const health = useQuery(q.health(source));
  return healthLine(health.data, health.error);
}
