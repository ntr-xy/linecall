// Writes the vectors pm-amm-math.ts is checked against (test/pm-amm-vectors.json) by executing the pinned pm_amm
// binary (fixtures/programs.json) in LiteSVM: markets at several opening prices, depths and durations; swaps in every
// direction and size, over time (so accrual runs), into its refusals; liquidity withdrawals and residual claims. Each
// case is the state before (the market's fields, the mints' supplies, the vault, the clock), the instruction, and what
// the program did: the trader's token changes and the market after, or its error. Nothing is computed here: every
// expected value is the program's. pm-amm-math.test.ts fails if the committed file differs from what the binary
// produces now; `BLESS=1 bun test test/pm-amm-math.test.ts` rewrites it.

import { BN } from "@anchor-lang/core";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
  unpackMint,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  COLLATERAL_MINT,
  decodeLpPosition,
  decodePmAmmMarket,
  outcomeTokenAccounts,
  PM_AMM_PROTOCOL_DAO,
  pmAmmIx,
  pmAmmPda,
  pmAmmProgram,
  TOKEN_METADATA_PROGRAM_ID,
  type LpPosition,
  type PmAmmMarket,
  type SwapDirection,
} from "../src";
import { OracleEnv, T0 } from "../src/testing";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";

export const VECTORS_PATH = new URL("./pm-amm-vectors.json", import.meta.url).pathname;

const USDC = 1_000_000n;

/** The market fields the maths read and write, as decimal strings (u128/i64/u64) and booleans. */
export type MarketJson = Record<
  | "endTs"
  | "lZero"
  | "reserveYes"
  | "reserveNo"
  | "lastAccrualTs"
  | "cumYesPerShare"
  | "cumNoPerShare"
  | "totalYesDistributed"
  | "totalNoDistributed"
  | "totalLpShares"
  | "unclaimedExcessYes"
  | "unclaimedExcessNo",
  string
> & { resolved: boolean };

export type PositionJson = Record<
  "shares" | "yesPerShareCheckpoint" | "noPerShareCheckpoint" | "excessYes" | "excessNo",
  string
>;

export type Before = { now: string; market: MarketJson; yesSupply: string; noSupply: string; vault: string };
export type Op =
  | { kind: "swap"; direction: SwapDirection; amountIn: string; minOutput: string }
  | { kind: "withdraw"; shares: string; position: PositionJson }
  | { kind: "claim"; position: PositionJson };
export type After =
  { ok: true; collateral: string; yes: string; no: string; market: MarketJson } | { ok: false; error: string };
export type Case = { name: string; before: Before; op: Op; after: After };

const MARKET_FIELDS = [
  "endTs",
  "lZero",
  "reserveYes",
  "reserveNo",
  "lastAccrualTs",
  "cumYesPerShare",
  "cumNoPerShare",
  "totalYesDistributed",
  "totalNoDistributed",
  "totalLpShares",
  "unclaimedExcessYes",
  "unclaimedExcessNo",
] as const;

export const marketJson = (m: PmAmmMarket): MarketJson => ({
  ...(Object.fromEntries(MARKET_FIELDS.map((f) => [f, m[f].toString()])) as Omit<MarketJson, "resolved">),
  resolved: m.resolved,
});

const positionJson = (p: LpPosition): PositionJson => ({
  shares: p.shares.toString(),
  yesPerShareCheckpoint: p.yesPerShareCheckpoint.toString(),
  noPerShareCheckpoint: p.noPerShareCheckpoint.toString(),
  excessYes: p.excessYes.toString(),
  excessNo: p.excessNo.toString(),
});

/** A fixed key, so the vectors do not depend on randomness. */
const key = (n: number) => Keypair.fromSeed(new Uint8Array(32).fill(n));

const PM_AMM_ERRORS = new Map(
  (pmAmmProgram.idl.errors ?? []).map((e) => [e.code, e.name.charAt(0).toLowerCase() + e.name.slice(1)]),
);

/** The pm-AMM error a failed transaction's error JSON names, camelCase, else the JSON itself. */
function errorName(err: unknown): string {
  const ie = (err as { InstructionError?: [number, unknown] }).InstructionError;
  const custom = (ie?.[1] as { Custom?: number } | undefined)?.Custom;
  if (custom !== undefined) return PM_AMM_ERRORS.get(custom) ?? `custom ${custom}`;
  return `other ${JSON.stringify(err)}`;
}

export async function generatePmAmmVectors(): Promise<Case[]> {
  const env = await OracleEnv.create({ markets: true });
  const { chain, admin } = env;
  const authority = key(1);
  const lp = key(2);
  const trader = key(3);
  for (const k of [authority, lp, trader]) chain.airdrop(k.publicKey, 10);
  await env.fund(lp.publicKey, 100_000n * USDC);
  await env.fund(trader.publicKey, 100_000n * USDC);
  await chain.send(
    [PM_AMM_PROTOCOL_DAO, authority.publicKey].map((owner) =>
      createAssociatedTokenAccountIdempotentInstruction(
        admin.publicKey,
        getAssociatedTokenAddressSync(COLLATERAL_MINT, owner, true),
        owner,
        COLLATERAL_MINT,
      ),
    ),
    [admin],
  );
  const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
  const cases: Case[] = [];

  const MARKETS: { id: bigint; priceBps: number; depth: bigint; duration: number }[] = [
    { id: 1n, priceBps: 5000, depth: 100n * USDC, duration: 3600 },
    { id: 2n, priceBps: 1500, depth: 50n * USDC, duration: 7200 },
    { id: 3n, priceBps: 8500, depth: 1000n * USDC, duration: 86_400 },
    { id: 4n, priceBps: 100, depth: 20n * USDC, duration: 900 },
    { id: 5n, priceBps: 9900, depth: 20n * USDC, duration: 1800 },
  ];

  for (const spec of MARKETS) {
    chain.setTime(T0);
    const market = pmAmmPda.market(spec.id);
    const { yesMint, noMint, userYes, userNo } = outcomeTokenAccounts(market, trader.publicKey);
    const vault = pmAmmPda.vault(market);
    await chain.send(
      [
        cu,
        await pmAmmProgram.methods.initializeMarket!(
          new BN(spec.id.toString()),
          new BN(T0 + spec.duration),
          `m${spec.id}`,
          spec.priceBps,
        )
          .accountsStrict({
            authority: authority.publicKey,
            market,
            collateralMint: COLLATERAL_MINT,
            yesMint,
            noMint,
            vault,
            yesMetadata: pmAmmPda.metadata(yesMint),
            noMetadata: pmAmmPda.metadata(noMint),
            tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
            tokenProgram: TOKEN_PROGRAM_ID,
            rent: SYSVAR_RENT_PUBKEY,
          })
          .instruction(),
      ],
      [authority],
    );
    await chain.send(
      [cu, await pmAmmIx.depositLiquidity({ signer: lp.publicKey, pmAmmMarket: market, amount: spec.depth })],
      [lp],
    );
    const lpOutcomes = outcomeTokenAccounts(market, lp.publicKey);
    await chain.send(
      [
        createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, userYes, trader.publicKey, yesMint),
        createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, userNo, trader.publicKey, noMint),
        createAssociatedTokenAccountIdempotentInstruction(lp.publicKey, lpOutcomes.userYes, lp.publicKey, yesMint),
        createAssociatedTokenAccountIdempotentInstruction(lp.publicKey, lpOutcomes.userNo, lp.publicKey, noMint),
      ],
      [trader, lp],
    );

    const read = async () => {
      const [m, y, n, v] = await chain.accounts([market, yesMint, noMint, vault]);
      return {
        market: decodePmAmmMarket(m!),
        yesSupply: unpackMint(yesMint, { ...y!, data: Buffer.from(y!.data) }).supply,
        noSupply: unpackMint(noMint, { ...n!, data: Buffer.from(n!.data) }).supply,
        vault: unpackAccount(vault, { ...v!, data: Buffer.from(v!.data) }).amount,
      };
    };
    const balances = async (owner: PublicKey) => {
      const o = outcomeTokenAccounts(market, owner);
      const addresses = [getAssociatedTokenAddressSync(COLLATERAL_MINT, owner), o.userYes, o.userNo];
      const accounts = await chain.accounts(addresses);
      return accounts.map((a, i) =>
        a ? unpackAccount(addresses[i]!, { ...a, data: Buffer.from(a.data) }).amount : 0n,
      ) as [bigint, bigint, bigint];
    };
    const position = async () =>
      decodeLpPosition((await chain.accounts([pmAmmPda.lpPosition(market, lp.publicKey)]))[0]!);

    /** Runs `ix` signed by `signer` and records the case. */
    const run = async (name: string, op: Op, signer: Keypair, ix: TransactionInstruction) => {
      const before = await read();
      const start = await balances(signer.publicKey);
      const signature = await chain.submit([cu, ix], [signer]);
      const err = chain.transaction(signature).meta!.err;
      const end = await balances(signer.publicKey);
      const after: After =
        err === null
          ? {
              ok: true,
              collateral: (end[0] - start[0]).toString(),
              yes: (end[1] - start[1]).toString(),
              no: (end[2] - start[2]).toString(),
              market: marketJson((await read()).market),
            }
          : { ok: false, error: errorName(err) };
      cases.push({
        name: `m${spec.id} ${name}`,
        before: {
          now: (await chain.now()).toString(),
          market: marketJson(before.market),
          yesSupply: before.yesSupply.toString(),
          noSupply: before.noSupply.toString(),
          vault: before.vault.toString(),
        },
        op,
        after,
      });
      return err === null;
    };
    const doSwap = async (name: string, direction: SwapDirection, amountIn: bigint, minOutput = 0n) =>
      run(
        `${name}: ${direction} ${amountIn}`,
        { kind: "swap", direction, amountIn: amountIn.toString(), minOutput: minOutput.toString() },
        trader,
        await pmAmmIx.swap({
          signer: trader.publicKey,
          pmAmmMarket: market,
          direction,
          amountIn,
          minOutput,
          creator: authority.publicKey,
        }),
      );
    const held = async () => {
      const [, y, n] = await balances(trader.publicKey);
      return { y, n };
    };
    const at = (secs: number) => chain.setTime(T0 + secs);

    at(10);
    await doSwap("buy", "usdcToYes", USDC);
    await doSwap("buy", "usdcToNo", 5n * USDC);
    await doSwap("dust", "usdcToYes", 1n);
    await doSwap("zero", "usdcToNo", 0n);
    at(Math.floor(spec.duration / 10));
    await doSwap("after accrual", "usdcToYes", 3n * USDC + 123_457n);
    let h = await held();
    await doSwap("sell half", "yesToUsdc", h.y / 2n);
    await doSwap("convert", "noToYes", h.n / 3n);
    h = await held();
    await doSwap("convert back", "yesToNo", h.y / 4n);
    await doSwap("dust sell", "yesToUsdc", 1n);
    at(Math.floor(spec.duration / 3));
    h = await held();
    await doSwap("sell", "noToUsdc", h.n / 2n);
    await doSwap("slippage", "usdcToYes", USDC, 10n * USDC);
    await doSwap("whale", "usdcToNo", 10n * spec.depth);
    await doSwap("whale back", "usdcToYes", 20n * spec.depth);
    h = await held();
    await doSwap("dump", "yesToUsdc", h.y);
    // Odd markets trade again before the withdrawal; on even ones, pm-AMM's solvency guard then refuses late buys.
    if (spec.id % 2n === 1n) {
      at(Math.floor((spec.duration * 2) / 5));
      await doSwap("before withdrawal", "usdcToNo", 2n * USDC);
      h = await held();
      await doSwap("before withdrawal", "noToYes", h.n / 2n);
    }
    at(Math.floor(spec.duration / 2));
    const p = await position();
    await run(
      "withdraw a third",
      { kind: "withdraw", shares: (p.shares / 3n).toString(), position: positionJson(p) },
      lp,
      await pmAmmIx.withdrawLiquidity({ signer: lp.publicKey, pmAmmMarket: market, shares: p.shares / 3n }),
    );
    at(Math.floor((spec.duration * 3) / 4));
    await doSwap("late", "usdcToYes", 2n * USDC);
    const q = await position();
    await run(
      "claim residuals",
      { kind: "claim", position: positionJson(q) },
      lp,
      await pmAmmIx.claimLpResiduals({ signer: lp.publicKey, pmAmmMarket: market }),
    );
    at(spec.duration - 1);
    await doSwap("last second", "usdcToNo", USDC);
    at(spec.duration + 5);
    await doSwap("expired", "usdcToYes", USDC);
  }
  return cases;
}
