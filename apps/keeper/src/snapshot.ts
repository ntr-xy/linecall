// What the keeper reads from the chain at the start of a tick. Everything the keeper decides is derived from this
// snapshot (plus its configuration), so a restart at any point resumes from the chain alone.
//
// Reads per tick: the chain clock; one getMultipleAccounts for the config, the served feeds, the adapter program, the
// wallet and the adapter's fee account; one getProgramAccounts each for the oracle's Round and Commit accounts; with
// the adapter deployed, one for its Market accounts and one getMultipleAccounts for their pm-AMM markets, the keeper's
// positions and outcome-token accounts (and the feeds of markets on feeds the keeper does not serve).

import {
  allMarkets,
  allOracleAccounts,
  COLLATERAL_MINT,
  decodeLpPosition,
  decodeOracle,
  decodePmAmmMarket,
  oraclePda,
  outcomeTokenAccounts,
  PMAMM_PROGRAM_ID,
  pmammPda,
  pmAmmPda,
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
import { getAssociatedTokenAddressSync, unpackAccount } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";

export type FeedEntry = { name: string; address: PublicKey; feed: Feed | null };
export type RoundEntry = { address: PublicKey; round: Round; lamports: number };
export type CommitEntry = { address: PublicKey; commit: Commit };

/** One adapter market with what the keeper needs around it. */
export type MarketEntry = {
  address: PublicKey;
  market: Market;
  pmAmmMarket: PmAmmMarket;
  /** The keeper's liquidity position, if it has one. */
  position: LpPosition | null;
  /** The keeper's YES and NO token balances (null where it has no account). */
  yes: bigint | null;
  no: bigint | null;
};

export type Snapshot = {
  /** Chain time (unix seconds). */
  now: number;
  config: Config;
  /** The served feeds, in configuration order (null where no such feed exists). */
  served: FeedEntry[];
  /** Feeds by address: the served ones and those of every adapter market. */
  feeds: Map<string, Feed>;
  rounds: RoundEntry[];
  commits: CommitEntry[];
  adapterDeployed: boolean;
  markets: MarketEntry[];
  wallet: { lamports: bigint; usdc: bigint | null };
  /** Creator fees waiting in the adapter PDA's collateral account (null if it has none). */
  feesToSweep: bigint | null;
};

const amount = (address: PublicKey, info: AccountData | null) =>
  info ? unpackAccount(address, { ...info, data: Buffer.from(info.data) }).amount : null;

export async function readSnapshot(chain: Chain, feedNames: readonly string[], keeper: PublicKey): Promise<Snapshot> {
  const now = await chain.now();
  const feedAddresses = feedNames.map((n) => oraclePda.feed(n));
  const walletUsdc = getAssociatedTokenAddressSync(COLLATERAL_MINT, keeper);
  const feeAccount = getAssociatedTokenAddressSync(COLLATERAL_MINT, pmammPda.authority(), true);
  const [configInfo, adapter, wallet, usdc, fees, ...feedInfos] = await chain.accounts([
    oraclePda.config(),
    PMAMM_PROGRAM_ID,
    keeper,
    walletUsdc,
    feeAccount,
    ...feedAddresses,
  ]);
  if (!configInfo) throw new Error(`no oracle config at ${oraclePda.config().toBase58()}`);
  const config = decodeOracle("config", configInfo);
  const served = feedNames.map((name, i) => {
    const info = feedInfos[i];
    return { name, address: feedAddresses[i]!, feed: info ? decodeOracle("feed", info) : null };
  });
  const feeds = new Map<string, Feed>();
  for (const s of served) if (s.feed) feeds.set(s.address.toBase58(), s.feed);

  const rounds = (await allOracleAccounts(chain, "round")).map(({ address, account, lamports }) => ({
    address,
    round: account,
    lamports,
  }));
  const commits = (await allOracleAccounts(chain, "commit")).map(({ address, account }) => ({
    address,
    commit: account,
  }));

  const adapterDeployed = adapter?.executable === true;
  const markets: MarketEntry[] = [];
  if (adapterDeployed) {
    const found = await allMarkets(chain);
    const otherFeeds = [...new Set(found.map((m) => m.market.feed.toBase58()))]
      .filter((f) => !feeds.has(f))
      .map((f) => new PublicKey(f));
    const tokens = found.map(({ market }) => outcomeTokenAccounts(market.pmAmmMarket, keeper));
    const infos = await chain.accounts([
      ...found.flatMap(({ market }, i) => [
        market.pmAmmMarket,
        pmAmmPda.lpPosition(market.pmAmmMarket, keeper),
        tokens[i]!.userYes,
        tokens[i]!.userNo,
      ]),
      ...otherFeeds,
    ]);
    found.forEach(({ address, market }, i) => {
      const [pm, position, yes, no] = infos.slice(4 * i, 4 * i + 4);
      if (!pm) throw new Error(`adapter market ${address.toBase58()}: its pm-AMM market is missing`);
      markets.push({
        address,
        market,
        pmAmmMarket: decodePmAmmMarket(pm),
        position: position ? decodeLpPosition(position) : null,
        yes: amount(tokens[i]!.userYes, yes ?? null),
        no: amount(tokens[i]!.userNo, no ?? null),
      });
    });
    otherFeeds.forEach((f, i) => {
      const info = infos[4 * found.length + i];
      if (!info) throw new Error(`feed ${f.toBase58()} of an adapter market does not exist`);
      feeds.set(f.toBase58(), decodeOracle("feed", info));
    });
  }

  return {
    now,
    config,
    served,
    feeds,
    rounds,
    commits,
    adapterDeployed,
    markets,
    wallet: { lamports: BigInt(wallet?.lamports ?? 0), usdc: amount(walletUsdc, usdc ?? null) },
    feesToSweep: amount(feeAccount, fees ?? null),
  };
}
