// A feed's live cabinet state, fetched and derived once: what the play screen and the landing page both show.
import { useQuery } from "@tanstack/react-query";
import type { Spec } from "@parallax/core";
import type { Feed, Market, RoundDetail } from "../api/types";
import { cabOf, type Cab } from "../cabs";
import { cabView, type CabView } from "../game/cab";
import { stageOf, type Stage } from "../game/stage";
import { useNow } from "./now";
import { q } from "./queries";
import { useDataSource } from "./source";

type LineSpec = Extract<Spec["metric"], { kind: "line_crossing" }>;

export type CabState = {
  now: number;
  feed: Feed;
  cab: Cab;
  windowSecs: number;
  line: LineSpec["line"] | null;
  view: CabView;
  /** The focus round with its commits, and its stage computed from them. */
  focusDetail: RoundDetail | undefined;
  focusStage: Stage | null;
  markets: Market[];
};

export function useCab(feedName: string | undefined): { cab: CabState | null; error: Error | null } {
  const source = useDataSource();
  const now = useNow();
  const name = feedName ?? "";
  const on = feedName !== undefined;
  const feed = useQuery({ ...q.feed(source, name), enabled: on });
  const spec = useQuery({ ...q.spec(source, feed.data?.spec.hash ?? ""), enabled: feed.data !== undefined });
  const rounds = useQuery({ ...q.rounds(source, name), enabled: on });
  const markets = useQuery({ ...q.markets(source, name), enabled: on });

  const ready = feed.data && spec.data && rounds.data && markets.data;
  const view = ready
    ? cabView({
        feed: feed.data,
        rounds: rounds.data,
        markets: markets.data,
        windowSecs: spec.data.window.lengthS,
        now,
      })
    : null;
  const focusAddress = view?.focus?.round.address;
  const detail = useQuery({ ...q.round(source, focusAddress ?? ""), enabled: focusAddress !== undefined });

  const error = feed.error ?? spec.error ?? rounds.error ?? markets.error ?? null;
  if (!ready || !view) return { cab: null, error };
  const windowSecs = spec.data.window.lengthS;
  const focusStage = view.focus
    ? stageOf({
        round: detail.data?.address === view.focus.round.address ? detail.data : view.focus.round,
        market: view.focus.market,
        windowSecs,
        quorum: feed.data.quorum,
        now,
      })
    : null;
  return {
    cab: {
      now,
      feed: feed.data,
      cab: cabOf(feed.data),
      windowSecs,
      line: spec.data.metric.kind === "line_crossing" ? spec.data.metric.line : null,
      view,
      focusDetail: detail.data,
      focusStage,
      markets: markets.data,
    },
    error,
  };
}
