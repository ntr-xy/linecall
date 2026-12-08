// The API's change stream, turned into query refetches: each topic names what changed, and `invalidations` says which
// of the app's queries (queries.ts keys) read it. Every feed the app knows is followed for as long as the app runs.
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect } from "react";
import type { Changed } from "../api/live";
import { q } from "./queries";
import { useDataSource } from "./source";

/** The topics that cover everything the app reads about a feed (a market's own topic is inside `markets:`). */
export const feedTopics = (feed: string): string[] => [`feed:${feed}`, `round:${feed}`, `markets:${feed}`];

/** The query keys to refetch when `topic` reports `changed`. Prefix keys: each covers every query under it. */
export function invalidations(topic: string, changed: Changed): QueryKey[] {
  const colon = topic.indexOf(":");
  const kind = topic.slice(0, colon);
  const name = topic.slice(colon + 1);
  const each = (prefix: string): QueryKey[] => (changed === "all" ? [[prefix]] : changed.map((k) => [prefix, k]));
  switch (kind) {
    case "feed":
      return [["feeds"], ["feed", name]];
    case "round":
      return [["rounds", name], ...each("round"), ...each("readings")];
    case "markets":
      // A market's account, price, flows or payout: the lists, its plays, its quotes (a trade moves the price at once,
      // not at the next poll), and everything computed from positions.
      return [["markets"], ...each("trades"), ...each("quote"), ["wallet"], ["leaderboard"], ["stats"]];
    default:
      return [];
  }
}

/** Follows every known feed's topics and refetches what each change names. Mounted once, beside the data source. */
export function useLiveUpdates(): void {
  const source = useDataSource();
  const qc = useQueryClient();
  const feeds = useQuery(q.feeds(source));
  const names = (feeds.data ?? []).map((f) => f.name).join("\n");

  useEffect(() => {
    const live = source.live;
    if (!live || names === "") return;
    const stops = names
      .split("\n")
      .flatMap(feedTopics)
      .map((topic) =>
        live.subscribe(topic, (changed) => {
          for (const queryKey of invalidations(topic, changed)) void qc.invalidateQueries({ queryKey });
        }),
      );
    return () => {
      for (const stop of stops) stop();
    };
  }, [source, qc, names]);
}
