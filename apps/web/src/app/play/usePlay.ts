// Everything the play screen needs for one feed, fetched and derived once.
import { useQuery } from "@tanstack/react-query";
import type { Spec } from "@parallax/core";
import { cabOf, type Cab } from "@/lib/cabs";
import type { Feed, Market, RoundDetail, Wallet } from "@/lib/api/types";
import { cabView, type CabView } from "@/lib/game/cab";
import { stageOf, type Stage } from "@/lib/game/stage";
import { useNow } from "@/lib/data/now";
import { q } from "@/lib/data/queries";
import { useDataSource } from "@/lib/data/source";
import { usePlayer } from "@/lib/play/session";

type LineSpec = Extract<Spec["metric"], { kind: "line_crossing" }>;

export type Play = {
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
  wallet: Wallet | undefined;
};

export function usePlay(feedName: string): { play: Play | null; error: Error | null } {
  const source = useDataSource();
  const player = usePlayer();
  const now = useNow();
  const feed = useQuery(q.feed(source, feedName));
  const spec = useQuery({ ...q.spec(source, feed.data?.spec.hash ?? ""), enabled: feed.data !== undefined });
  const rounds = useQuery(q.rounds(source, feedName));
  const markets = useQuery(q.markets(source, feedName));
  const wallet = useQuery(q.wallet(source, player.account.address));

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
  if (!ready || !view) return { play: null, error };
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
    play: {
      now,
      feed: feed.data,
      cab: cabOf(feed.data),
      windowSecs,
      line: spec.data.metric.kind === "line_crossing" ? spec.data.metric.line : null,
      view,
      focusDetail: detail.data,
      focusStage,
      markets: markets.data,
      wallet: wallet.data,
    },
    error,
  };
}
