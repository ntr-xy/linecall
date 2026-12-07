// Scores the player's open free calls: each call whose round has not been scored yet is read through the data source
// (the API, or the simulation) until its round settles, and its result is recorded in the store. Mounted once at the
// app's root, so a call is scored even if the player was away when its round settled.
import { useQueries } from "@tanstack/react-query";
import { useEffect } from "react";
import { scoreCall } from "../game/calls";
import { q } from "../data/queries";
import { useDataSource } from "../data/source";
import { settleCall, useMyRounds } from "./calls";

/** Open calls are re-read this often (a round settles ~15 minutes after its window starts). */
const OPEN_CALL_MS = 30_000;

export function useCallScorer(): void {
  const source = useDataSource();
  const rounds = useMyRounds();
  const open = Object.entries(rounds).flatMap(([round, r]) =>
    r.call && !r.call.result ? [{ round, call: r.call }] : [],
  );
  const reads = useQueries({
    queries: open.map(({ round }) => ({ ...q.round(source, round), refetchInterval: OPEN_CALL_MS })),
  });
  const outcomes = reads.map((r) => r.data?.outcome);
  useEffect(() => {
    open.forEach(({ round, call }, i) => {
      const outcome = outcomes[i];
      const result = outcome ? scoreCall(call, outcome) : null;
      if (result) settleCall(round, result);
    });
  });
}

export function CallScorer(): null {
  useCallScorer();
  return null;
}
