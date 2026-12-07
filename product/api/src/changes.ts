// The indexer's change stream: what a reconcile or a history pass changed, as the topics WebSocket clients subscribe
// to (live.ts). A notification says only "this changed": clients refetch it over REST, so nothing is served twice and
// the stream cannot disagree with the routes.
//
//   feed:{name}       the feed's account, or an event naming the feed
//   round:{feed name} a round of the feed (its account, its commits, or an event naming it); key: the round
//   market:{address}  an adapter market (its account, its pm-AMM market's account, supplies or vault, an event naming
//                     it, a pm-AMM flow on it); key: the market
//   markets:{feed name}  any market of the feed, as above (a market opening, say); key: the market
//
// Time alone changes nothing here: a round's phase follows from its deadlines, which the round serves.

import type { Database } from "bun:sqlite";

export type Change = { topic: string; key: string };

/** What a pass touched, by address; turned into topics against the index once the pass is written. */
export class Touched {
  readonly feeds = new Set<string>();
  readonly rounds = new Set<string>();
  readonly markets = new Set<string>();
  readonly pmAmmMarkets = new Set<string>();

  get empty(): boolean {
    return this.feeds.size + this.rounds.size + this.markets.size + this.pmAmmMarkets.size === 0;
  }

  /**
   * The changes, deduplicated, in topic order. A round, market or feed the index cannot place (no account and no
   * event names it) is reported to `unplaced` and left out: it cannot be named by a topic.
   */
  changes(db: Database, unplaced: (what: string) => void): Change[] {
    const one = <T>(sql: string, key: string) => db.query(sql).get(key) as T | null;
    const feedName = (feed: string) =>
      one<{ n: string }>("SELECT name AS n FROM feed_accounts WHERE address = ?", feed)?.n ??
      one<{ n: string }>(
        "SELECT json_extract(data, '$.name') AS n FROM events WHERE name = 'feedRegistered' AND feed = ?",
        feed,
      )?.n ??
      null;
    const roundFeed = (round: string) =>
      one<{ f: string }>("SELECT feed AS f FROM round_accounts WHERE address = ?", round)?.f ??
      one<{ f: string }>("SELECT feed AS f FROM events WHERE name = 'roundOpened' AND round = ?", round)?.f ??
      null;
    const marketFeed = (market: string) =>
      one<{ f: string }>("SELECT feed AS f FROM market_accounts WHERE address = ?", market)?.f ??
      one<{ f: string }>("SELECT feed AS f FROM events WHERE name = 'marketOpened' AND market = ?", market)?.f ??
      null;
    const adapterMarket = (pm: string) =>
      one<{ m: string }>("SELECT address AS m FROM market_accounts WHERE pm_amm_market = ?", pm)?.m ??
      one<{ m: string }>(
        "SELECT market AS m FROM events WHERE name = 'marketOpened' AND json_extract(data, '$.pmAmmMarket') = ?",
        pm,
      )?.m ??
      null;

    const out = new Map<string, Change>();
    const add = (topic: string, key: string) => out.set(`${topic} ${key}`, { topic, key });
    for (const f of this.feeds) {
      const name = feedName(f);
      if (name === null) unplaced(`feed ${f}`);
      else add(`feed:${name}`, f);
    }
    for (const r of this.rounds) {
      const feed = roundFeed(r);
      const name = feed === null ? null : feedName(feed);
      if (name === null) unplaced(`round ${r}`);
      else add(`round:${name}`, r);
    }
    const markets = new Set(this.markets);
    for (const pm of this.pmAmmMarkets) {
      const m = adapterMarket(pm);
      if (m === null) unplaced(`pm-AMM market ${pm}`);
      else markets.add(m);
    }
    for (const m of markets) {
      add(`market:${m}`, m);
      const feed = marketFeed(m);
      const name = feed === null ? null : feedName(feed);
      if (name === null) unplaced(`market ${m}`);
      else add(`markets:${name}`, m);
    }
    return [...out.values()].sort((a, b) => a.topic.localeCompare(b.topic) || a.key.localeCompare(b.key));
  }
}
