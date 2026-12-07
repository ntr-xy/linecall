// What the keeper reads from the chain at the start of a tick. Everything it decides is derived from this snapshot
// (plus its configuration), so a restart at any point resumes from the chain alone.
//
// Reads are scoped, so their cost does not grow with the oracle's or the adapter's history:
//   oracle side: the config, the served feeds and the wallet (one getMultipleAccounts); the rounds of each served feed
//     and of each feed an unresolved market follows, and the rounds the keeper paid for (one getProgramAccounts each,
//     filtered on the Round's feed or payer); the commits of the rounds that need them (settling, or settled with
//     commits left).
//   market side: whether the adapter is deployed; the unresolved adapter Markets (filtered on their status) with their
//     pm-AMM markets; the keeper's own liquidity positions (pm-AMM LpPositions filtered on their owner) and outcome
//     tokens (its token accounts, whose mints pm-AMM's markets mint); the adapter's fee account.
// The config, the feeds and the wallet are point reads: if they fail, the tick fails. The round side (rounds and
// commits) and the market side are read separately, each whole or not at all: a scan that returns an account it cannot
// decode fails its side (`allDecoded`), since acting on a partial view could, say, finalize a round without one of its
// revealed commits. A side that fails is reported in the snapshot with its error; the tick still does the other side's
// duties (see plan.ts for which depend on both) and raises an alert.

import {
  allDecoded,
  COLLATERAL_MINT,
  commitsOfRound,
  decodeOracle,
  decodePmAmmMarket,
  isSettled,
  lpPositionsOf,
  oracleAccountsWhere,
  oraclePda,
  outcomeTokenAccounts,
  phase,
  PMAMM_PROGRAM_ID,
  pmammPda,
  pmAmmPda,
  unresolvedMarkets,
  type AccountData,
  type Chain,
  type Commit,
  type Config,
  type Feed,
  type LpPosition,
  type Market,
  type PmAmmMarket,
  type Round,
} from "@parallax/chain";
import {
  ACCOUNT_SIZE,
  AccountLayout,
  getAssociatedTokenAddressSync,
  MintLayout,
  TOKEN_PROGRAM_ID,
  unpackAccount,
} from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";

export type FeedEntry = { name: string; address: PublicKey; feed: Feed | null };
export type RoundEntry = { address: PublicKey; round: Round; lamports: number };
export type CommitEntry = { address: PublicKey; commit: Commit };

/** An unresolved adapter market. */
export type MarketEntry = { address: PublicKey; market: Market; pmAmmMarket: PmAmmMarket };

/** A pm-AMM market the keeper has a stake in: a liquidity position and/or outcome tokens. */
export type Holding = {
  pmAmmMarketAddress: PublicKey;
  pmAmmMarket: PmAmmMarket;
  position: LpPosition | null;
  /** Balances of the keeper's associated YES and NO token accounts (null where there is none). */
  yes: bigint | null;
  no: bigint | null;
};

/** The rounds the keeper reads and the commits of those that need them, or why they could not be read. */
export type RoundSide =
  | { ok: false; error: string }
  | {
      ok: true;
      rounds: RoundEntry[];
      /** Commits by round address, for the rounds that need them (settling, or settled with commits left). */
      commits: Map<string, CommitEntry[]>;
    };

export type MarketSide =
  | { ok: false; error: string }
  | {
      ok: true;
      adapterDeployed: boolean;
      unresolved: MarketEntry[];
      holdings: Holding[];
      /** Creator fees waiting in the adapter PDA's collateral account (null if it has none). */
      feesToSweep: bigint | null;
    };

export type Snapshot = {
  /** Chain time (unix seconds). */
  now: number;
  config: Config;
  /** The served feeds, in configuration order (null where no such feed exists). */
  served: FeedEntry[];
  /** Feeds by address: the served ones and those of every unresolved market. */
  feeds: Map<string, Feed>;
  rounds: RoundSide;
  wallet: { lamports: bigint; usdc: bigint | null };
  markets: MarketSide;
};

const TOKEN_OWNER_OFFSET = (() => {
  const offset = AccountLayout.offsetOf("owner");
  if (offset === undefined) throw new Error("spl-token's Account layout has no owner");
  return offset;
})();

const amount = (address: PublicKey, info: AccountData | null) =>
  info ? unpackAccount(address, { ...info, data: Buffer.from(info.data) }).amount : null;

export type SnapshotOptions = { feedNames: readonly string[]; keeper: PublicKey };

export async function readSnapshot(chain: Chain, o: SnapshotOptions): Promise<Snapshot> {
  const now = await chain.now();
  const feedAddresses = o.feedNames.map((n) => oraclePda.feed(n));
  const walletUsdc = getAssociatedTokenAddressSync(COLLATERAL_MINT, o.keeper);
  const [configInfo, wallet, usdc, ...feedInfos] = await chain.accounts([
    oraclePda.config(),
    o.keeper,
    walletUsdc,
    ...feedAddresses,
  ]);
  if (!configInfo) throw new Error(`no oracle config at ${oraclePda.config().toBase58()}`);
  const config = decodeOracle("config", configInfo);
  const served = o.feedNames.map((name, i) => {
    const info = feedInfos[i];
    return { name, address: feedAddresses[i]!, feed: info ? decodeOracle("feed", info) : null };
  });
  const feeds = new Map<string, Feed>();
  for (const s of served) if (s.feed) feeds.set(s.address.toBase58(), s.feed);

  let markets: MarketSide;
  try {
    markets = await readMarkets(chain, o.keeper, feeds);
  } catch (e) {
    markets = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  const roundFeeds = new Set(served.map((s) => s.address.toBase58()));
  if (markets.ok) for (const m of markets.unresolved) roundFeeds.add(m.market.feed.toBase58());
  let rounds: RoundSide;
  try {
    rounds = await readRounds(
      chain,
      [...roundFeeds].map((f) => new PublicKey(f)),
      o.keeper,
      now,
    );
  } catch (e) {
    rounds = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  return {
    now,
    config,
    served,
    feeds,
    rounds,
    wallet: { lamports: BigInt(wallet?.lamports ?? 0), usdc: amount(walletUsdc, usdc ?? null) },
    markets,
  };
}

/** The rounds of `feeds` and those `keeper` paid for, and the commits of those that need them. */
async function readRounds(
  chain: Chain,
  feeds: readonly PublicKey[],
  keeper: PublicKey,
  now: number,
): Promise<RoundSide> {
  const byAddress = new Map<string, RoundEntry>();
  const add = (list: { address: PublicKey; account: Round; lamports: number }[]) => {
    for (const r of list)
      byAddress.set(r.address.toBase58(), { address: r.address, round: r.account, lamports: r.lamports });
  };
  for (const feed of feeds) add(allDecoded(await oracleAccountsWhere(chain, "round", { feed })));
  add(allDecoded(await oracleAccountsWhere(chain, "round", { payer: keeper })));
  const rounds = [...byAddress.values()];

  const commits = new Map<string, CommitEntry[]>();
  for (const { address, round } of rounds) {
    const settling = phase(round, now) === "settling";
    const leftover = isSettled(round) && round.settledCount < round.commitCount;
    if (settling || leftover)
      commits.set(
        address.toBase58(),
        allDecoded(await commitsOfRound(chain, address)).map((c) => ({ address: c.address, commit: c.account })),
      );
  }
  return { ok: true, rounds, commits };
}

/**
 * The adapter's creator-fee account: the adapter PDA's collateral account, the creator account of every market it
 * opens. pm-AMM pays half of each swap's fee into it and refuses a swap while it does not exist; sweep_fees drains it.
 */
export const adapterFeeAccount = (): PublicKey =>
  getAssociatedTokenAddressSync(COLLATERAL_MINT, pmammPda.authority(), true);

async function readMarkets(chain: Chain, keeper: PublicKey, feeds: Map<string, Feed>): Promise<MarketSide> {
  const feeAccount = adapterFeeAccount();
  const [adapter, fees] = await chain.accounts([PMAMM_PROGRAM_ID, feeAccount]);
  if (adapter?.executable !== true)
    return { ok: true, adapterDeployed: false, unresolved: [], holdings: [], feesToSweep: null };

  // Unresolved markets, their pm-AMM markets, and the feeds of those on feeds the keeper does not serve.
  const found = allDecoded(await unresolvedMarkets(chain)).map(({ address, account }) => ({
    address,
    market: account,
  }));
  const otherFeeds = [...new Set(found.map((m) => m.market.feed.toBase58()))]
    .filter((f) => !feeds.has(f))
    .map((f) => new PublicKey(f));
  const infos = await chain.accounts([...found.map((m) => m.market.pmAmmMarket), ...otherFeeds]);
  const unresolved = found.map(({ address, market }, i) => {
    const pm = infos[i];
    if (!pm) throw new Error(`adapter market ${address.toBase58()}: its pm-AMM market is missing`);
    return { address, market, pmAmmMarket: decodePmAmmMarket(pm) };
  });
  otherFeeds.forEach((f, i) => {
    const info = infos[found.length + i];
    if (!info) throw new Error(`feed ${f.toBase58()} of an adapter market does not exist`);
    feeds.set(f.toBase58(), decodeOracle("feed", info));
  });

  // The keeper's stakes: its positions, and its token accounts whose mint is a pm-AMM market's YES or NO mint.
  const positions = allDecoded(await lpPositionsOf(chain, keeper)).map((p) => p.account);
  const tokenAccounts = (
    await chain.programAccounts(TOKEN_PROGRAM_ID, [
      { dataSize: ACCOUNT_SIZE },
      { memcmp: { offset: TOKEN_OWNER_OFFSET, bytes: keeper.toBase58() } },
    ])
  ).map(({ address, account }) => unpackAccount(address, { ...account, data: Buffer.from(account.data) }));
  const outcomeMints = tokenAccounts.map((t) => t.mint).filter((m) => !m.equals(COLLATERAL_MINT));
  const mintInfos = await chain.accounts(outcomeMints);
  const marketOfMint = new Map<string, PublicKey>();
  outcomeMints.forEach((mint, i) => {
    const info = mintInfos[i];
    if (!info) return;
    const authority = MintLayout.decode(Buffer.from(info.data)).mintAuthority;
    // pm-AMM's outcome mints are PDAs of their market, which is their mint authority.
    if (pmAmmPda.yesMint(authority).equals(mint) || pmAmmPda.noMint(authority).equals(mint))
      marketOfMint.set(mint.toBase58(), authority);
  });
  const stakeMarkets = new Map<string, PublicKey>();
  for (const position of positions) stakeMarkets.set(position.market.toBase58(), position.market);
  for (const m of marketOfMint.values()) stakeMarkets.set(m.toBase58(), m);

  const list = [...stakeMarkets.values()];
  const stakeInfos = await chain.accounts(
    list.flatMap((m) => {
      const t = outcomeTokenAccounts(m, keeper);
      return [m, t.userYes, t.userNo];
    }),
  );
  const holdings: Holding[] = [];
  list.forEach((m, i) => {
    const [pm, yes, no] = stakeInfos.slice(3 * i, 3 * i + 3);
    // A mint at one of a market's outcome-mint addresses can only have been created by pm-AMM for that market (they are
    // pm-AMM PDAs), so the authority is a pm-AMM Market; decoding checks its owner and fails loudly if not.
    if (!pm) return;
    const t = outcomeTokenAccounts(m, keeper);
    holdings.push({
      pmAmmMarketAddress: m,
      pmAmmMarket: decodePmAmmMarket(pm),
      position: positions.find((p) => p.market.equals(m)) ?? null,
      yes: amount(t.userYes, yes ?? null),
      no: amount(t.userNo, no ?? null),
    });
  });

  return { ok: true, adapterDeployed: true, unresolved, holdings, feesToSweep: amount(feeAccount, fees ?? null) };
}
