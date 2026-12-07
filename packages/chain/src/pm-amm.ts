// pm-AMM's own accounts and instructions (sparkfun-labs/pm-amm @ d5b407b, vendored IDL idls/pm_amm.json): what a
// market maker and a trader need around an adapter market. Encoding, account order and layouts come from the IDL
// through Anchor's coder; the types below name the decoded fields. Its maths are mirrored in pm-amm-math.ts.
//
// A trader `swap`s between collateral, YES and NO (a 2% fee on the collateral leg, half to pm-AMM's DAO, half to the
// market's authority).
//
// A liquidity provider's cycle: `depositLiquidity` (shares); once trading has ended and before resolution,
// `withdrawLiquidity` (the shares' YES and NO tokens, residuals included; it closes a fully withdrawn position, and
// pm-AMM refuses it once the market is resolved), then `redeemPair` (equal YES and NO back to collateral, at any
// time) and, after resolution, `claimWinnings` (the winning side's tokens for collateral). A position still holding
// shares at resolution can only `claimLpResiduals` (its tokens; the position account then stays open).

import { BN } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { AccountDecodeError, decodeScan, type Scanned } from "./accounts";
import { checkedMethods } from "./args";
import type { Chain } from "./chain";
import { accountFilter } from "./filters";
import { pmAmmPda, pmammPda } from "./pda";
import { COLLATERAL_MINT, PM_AMM_PROGRAM_ID, pmAmmProgram } from "./programs";

/**
 * pm-AMM `Market`, every field. Q80.48 fixed-point fields (pm-AMM's I80F48, stored as u128 bits) are their raw bits:
 * the value is `bits / 2^48` (pm-amm-math.ts works on them). `winningSide`: 1 YES, 2 NO (pm-AMM's
 * `set_winning_side`).
 */
export type PmAmmMarket = {
  authority: PublicKey;
  marketId: bigint;
  collateralMint: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  vault: PublicKey;
  startTs: bigint;
  endTs: bigint;
  /** Q80.48 bits: L_0, the liquidity scale (L_eff = L_0 · √(end − now)). */
  lZero: bigint;
  /** Q80.48 bits: the pool's YES (x) and NO (y) reserves. */
  reserveYes: bigint;
  reserveNo: bigint;
  lastAccrualTs: bigint;
  /** Q80.48 bits: the outcome tokens released per LP share so far. */
  cumYesPerShare: bigint;
  cumNoPerShare: bigint;
  totalYesDistributed: bigint;
  totalNoDistributed: bigint;
  /** Q80.48 bits. */
  totalLpShares: bigint;
  resolved: boolean;
  winningSide: number;
  bump: number;
  /** The market's name (its 64-byte field up to the first zero). */
  name: string;
  initialPriceBps: number;
  group: PublicKey;
  /** Entry-side surplus owed to LPs, not yet minted (base units). */
  unclaimedExcessYes: bigint;
  unclaimedExcessNo: bigint;
};

/** pm-AMM `LpPosition`. */
export type LpPosition = {
  owner: PublicKey;
  market: PublicKey;
  shares: bigint;
  collateralDeposited: bigint;
  /** The accumulators at its last claim: residuals are pending while they differ from the market's. */
  yesPerShareCheckpoint: bigint;
  noPerShareCheckpoint: bigint;
  /** Entry-side surplus owed to the position. */
  excessYes: bigint;
  excessNo: bigint;
};

type Decoded = Record<string, unknown>;
const big = (v: unknown) => BigInt((v as BN).toString());

function decode(name: "market" | "lpPosition", info: { data: Uint8Array; owner: PublicKey }): Decoded {
  if (!info.owner.equals(PM_AMM_PROGRAM_ID))
    throw new AccountDecodeError(`pm-AMM ${name}: owned by ${info.owner.toBase58()}, not ${PM_AMM_PROGRAM_ID}`);
  try {
    return pmAmmProgram.coder.accounts.decode(name, Buffer.from(info.data)) as Decoded;
  } catch (e) {
    throw new AccountDecodeError(`pm-AMM ${name}: ${(e as Error).message}`);
  }
}

export function decodePmAmmMarket(info: { data: Uint8Array; owner: PublicKey }): PmAmmMarket {
  const m = decode("market", info);
  const name = Uint8Array.from(m.name as number[]);
  const end = name.indexOf(0);
  return {
    authority: m.authority as PublicKey,
    marketId: big(m.marketId),
    collateralMint: m.collateralMint as PublicKey,
    yesMint: m.yesMint as PublicKey,
    noMint: m.noMint as PublicKey,
    vault: m.vault as PublicKey,
    startTs: big(m.startTs),
    endTs: big(m.endTs),
    lZero: big(m.lZero),
    reserveYes: big(m.reserveYes),
    reserveNo: big(m.reserveNo),
    lastAccrualTs: big(m.lastAccrualTs),
    cumYesPerShare: big(m.cumYesPerShare),
    cumNoPerShare: big(m.cumNoPerShare),
    totalYesDistributed: big(m.totalYesDistributed),
    totalNoDistributed: big(m.totalNoDistributed),
    totalLpShares: big(m.totalLpShares),
    resolved: m.resolved as boolean,
    winningSide: m.winningSide as number,
    bump: m.bump as number,
    name: new TextDecoder().decode(end < 0 ? name : name.subarray(0, end)),
    initialPriceBps: m.initialPriceBps as number,
    group: m.group as PublicKey,
    unclaimedExcessYes: big(m.unclaimedExcessYes),
    unclaimedExcessNo: big(m.unclaimedExcessNo),
  };
}

export function decodeLpPosition(info: { data: Uint8Array; owner: PublicKey }): LpPosition {
  const p = decode("lpPosition", info);
  return {
    owner: p.owner as PublicKey,
    market: p.market as PublicKey,
    shares: big(p.shares),
    collateralDeposited: big(p.collateralDeposited),
    yesPerShareCheckpoint: big(p.yesPerShareCheckpoint),
    noPerShareCheckpoint: big(p.noPerShareCheckpoint),
    excessYes: big(p.excessYes),
    excessNo: big(p.excessNo),
  };
}

/** Every liquidity position `owner` holds in any pm-AMM market (a scan: each decoded or with its error). */
export async function lpPositionsOf(chain: Chain, owner: PublicKey): Promise<Scanned<LpPosition>[]> {
  const found = await chain.programAccounts(PM_AMM_PROGRAM_ID, accountFilter("pmAmm", "lpPosition", { owner }));
  return decodeScan(found, decodeLpPosition);
}

const m = checkedMethods(pmAmmProgram);

/** `owner`'s associated token accounts for the market's YES and NO mints (what pm-AMM's own SDK uses). */
export function outcomeTokenAccounts(pmAmmMarket: PublicKey, owner: PublicKey) {
  const yesMint = pmAmmPda.yesMint(pmAmmMarket);
  const noMint = pmAmmPda.noMint(pmAmmMarket);
  return {
    yesMint,
    noMint,
    userYes: getAssociatedTokenAddressSync(yesMint, owner),
    userNo: getAssociatedTokenAddressSync(noMint, owner),
  };
}

/**
 * pm-AMM's protocol DAO: its collateral account takes half of every swap fee, the market authority's the other half
 * (`swap::PROTOCOL_DAO`, sparkfun-labs/pm-amm @ d5b407b; the program checks the account's owner).
 */
export const PM_AMM_PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

/**
 * The compute-unit limit of every transaction with a pm-AMM swap, deposit or withdrawal: Solana's per-transaction
 * ceiling. pm-AMM first accrues the market's liquidity decay when time has passed since its last accrual, and solves
 * its curve iteratively (a longer binary search at extreme prices), so its cost has no bound a sweep can promise: on a
 * 50 mUSDC market buys measured up to ~856k and sales up to ~649k (test/trade.test.ts). Without a priority fee the
 * limit itself costs nothing.
 */
export const PM_AMM_COMPUTE_UNITS = 1_400_000;
export const pmAmmComputeLimit = (): TransactionInstruction =>
  ComputeBudgetProgram.setComputeUnitLimit({ units: PM_AMM_COMPUTE_UNITS });

/** pm-AMM `SwapDirection`, as Anchor names its variants (IDL order). */
export const SWAP_DIRECTIONS = ["usdcToYes", "usdcToNo", "yesToUsdc", "noToUsdc", "yesToNo", "noToYes"] as const;
export type SwapDirection = (typeof SWAP_DIRECTIONS)[number];

export const pmAmmIx = {
  /**
   * Swaps `amountIn` (base units) of `signer`'s collateral, YES or NO (its associated token accounts, which must exist
   * and which pm-AMM requires to be the signer's) the given way, refusing less than `minOutput` (after the fee). The
   * fee goes half to pm-AMM's DAO and half to the market's authority (`creator`; for our markets the adapter PDA, which
   * never swaps, so its account is always given).
   */
  swap: (a: {
    signer: PublicKey;
    pmAmmMarket: PublicKey;
    direction: SwapDirection;
    amountIn: bigint;
    minOutput: bigint;
    creator?: PublicKey;
  }): Promise<TransactionInstruction> => {
    const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
    return m.swap!({ [a.direction]: {} }, new BN(a.amountIn.toString()), new BN(a.minOutput.toString()))
      .accountsStrict({
        signer: a.signer,
        market: a.pmAmmMarket,
        collateralMint: COLLATERAL_MINT,
        yesMint: t.yesMint,
        noMint: t.noMint,
        vault: pmAmmPda.vault(a.pmAmmMarket),
        userCollateral: getAssociatedTokenAddressSync(COLLATERAL_MINT, a.signer),
        userYes: t.userYes,
        userNo: t.userNo,
        daoUsdc: getAssociatedTokenAddressSync(COLLATERAL_MINT, PM_AMM_PROTOCOL_DAO, true),
        creatorUsdc: getAssociatedTokenAddressSync(COLLATERAL_MINT, a.creator ?? pmammPda.authority(), true),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  },

  /** Deposits `amount` collateral (base units) from `signer`'s associated collateral account as liquidity. */
  depositLiquidity: (a: {
    signer: PublicKey;
    pmAmmMarket: PublicKey;
    amount: bigint;
  }): Promise<TransactionInstruction> =>
    m.depositLiquidity!(new BN(a.amount.toString()))
      .accountsStrict({
        signer: a.signer,
        market: a.pmAmmMarket,
        collateralMint: COLLATERAL_MINT,
        vault: pmAmmPda.vault(a.pmAmmMarket),
        userCollateral: getAssociatedTokenAddressSync(COLLATERAL_MINT, a.signer),
        lpPosition: pmAmmPda.lpPosition(a.pmAmmMarket, a.signer),
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),

  /** Burns `shares` of `signer`'s position for their YES and NO tokens (into its associated token accounts). */
  withdrawLiquidity: (a: { signer: PublicKey; pmAmmMarket: PublicKey; shares: bigint }) => {
    const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
    return m.withdrawLiquidity!(new BN(a.shares.toString()))
      .accountsStrict({
        signer: a.signer,
        market: a.pmAmmMarket,
        collateralMint: COLLATERAL_MINT,
        yesMint: t.yesMint,
        noMint: t.noMint,
        lpPosition: pmAmmPda.lpPosition(a.pmAmmMarket, a.signer),
        userYes: t.userYes,
        userNo: t.userNo,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  },

  /** Moves the YES and NO tokens the decaying liquidity released to `signer`'s position into its token accounts. */
  claimLpResiduals: (a: { signer: PublicKey; pmAmmMarket: PublicKey }) => {
    const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
    return m.claimLpResiduals!()
      .accountsStrict({
        signer: a.signer,
        market: a.pmAmmMarket,
        yesMint: t.yesMint,
        noMint: t.noMint,
        lpPosition: pmAmmPda.lpPosition(a.pmAmmMarket, a.signer),
        userYes: t.userYes,
        userNo: t.userNo,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  },

  /** Burns `amount` YES and `amount` NO of `signer`'s for `amount` collateral; allowed resolved or not. */
  redeemPair: (a: { signer: PublicKey; pmAmmMarket: PublicKey; amount: bigint }) => {
    const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
    return m.redeemPair!(new BN(a.amount.toString()))
      .accountsStrict({
        signer: a.signer,
        market: a.pmAmmMarket,
        collateralMint: COLLATERAL_MINT,
        yesMint: t.yesMint,
        noMint: t.noMint,
        vault: pmAmmPda.vault(a.pmAmmMarket),
        userYes: t.userYes,
        userNo: t.userNo,
        userCollateral: getAssociatedTokenAddressSync(COLLATERAL_MINT, a.signer),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  },

  /** After resolution: redeems all of `signer`'s winning tokens for collateral (pm-AMM ignores the amount). */
  claimWinnings: (a: { signer: PublicKey; pmAmmMarket: PublicKey }) => {
    const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
    return m.claimWinnings!(new BN(0))
      .accountsStrict({
        signer: a.signer,
        market: a.pmAmmMarket,
        collateralMint: COLLATERAL_MINT,
        yesMint: t.yesMint,
        noMint: t.noMint,
        vault: pmAmmPda.vault(a.pmAmmMarket),
        userYes: t.userYes,
        userNo: t.userNo,
        userCollateral: getAssociatedTokenAddressSync(COLLATERAL_MINT, a.signer),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  },
};
