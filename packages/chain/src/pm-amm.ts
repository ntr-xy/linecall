// pm-AMM's own accounts and the liquidity-provider instructions (sparkfun-labs/pm-amm @ d5b407b, vendored IDL
// idls/pm_amm.json): what a market maker needs around an adapter market. Encoding, account order and layouts come from
// the IDL through Anchor's coder; the types below only name the decoded fields this package's users read.
//
// A liquidity provider's cycle: `depositLiquidity` (shares); once trading has ended and before resolution,
// `withdrawLiquidity` (the shares' YES and NO tokens, residuals included; it closes a fully withdrawn position, and
// pm-AMM refuses it once the market is resolved), then `redeemPair` (equal YES and NO back to collateral, at any
// time) and, after resolution, `claimWinnings` (the winning side's tokens for collateral). A position still holding
// shares at resolution can only `claimLpResiduals` (its tokens; the position account then stays open).

import { BN } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { AccountDecodeError } from "./accounts";
import { checkedMethods } from "./args";
import type { Chain } from "./chain";
import { accountFilter } from "./filters";
import { pmAmmPda } from "./pda";
import { COLLATERAL_MINT, PM_AMM_PROGRAM_ID, pmAmmProgram } from "./programs";

/** pm-AMM `Market`: the fields consumers read. `winningSide`: 1 YES, 2 NO (pm-AMM's `set_winning_side`). */
export type PmAmmMarket = {
  authority: PublicKey;
  marketId: bigint;
  endTs: bigint;
  totalLpShares: bigint;
  /** Q64.64 accumulators of the outcome tokens released per LP share. */
  cumYesPerShare: bigint;
  cumNoPerShare: bigint;
  resolved: boolean;
  winningSide: number;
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
  return {
    authority: m.authority as PublicKey,
    marketId: big(m.marketId),
    endTs: big(m.endTs),
    totalLpShares: big(m.totalLpShares),
    cumYesPerShare: big(m.cumYesPerShare),
    cumNoPerShare: big(m.cumNoPerShare),
    resolved: m.resolved as boolean,
    winningSide: m.winningSide as number,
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

/** Every liquidity position `owner` holds in any pm-AMM market, with its address. */
export async function lpPositionsOf(
  chain: Chain,
  owner: PublicKey,
): Promise<{ address: PublicKey; position: LpPosition }[]> {
  const found = await chain.programAccounts(PM_AMM_PROGRAM_ID, accountFilter("pmAmm", "lpPosition", { owner }));
  return found.map(({ address, account }) => ({ address, position: decodeLpPosition(account) }));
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

export const pmAmmIx = {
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
