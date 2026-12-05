// A v0 transaction whose swap loads the market's accounts through an address lookup table is attributed like any
// other: account indexes past the message's own keys resolve to the loaded addresses.

import { COLLATERAL_MINT, outcomeTokenAccounts, pmAmmPda, tokenBalance } from "@parallax/chain";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ComputeBudgetProgram } from "@solana/web3.js";
import { expect, test } from "bun:test";
import { indexed } from "./harness";
import { swapIx, USDC, window, world } from "./world";

test("a swap loading its accounts from a lookup table", async () => {
  const w = await world();
  const b = await w.round(window(6));
  const m = await w.market(b, 11n, 45n);
  const t = await w.trader([m.pmAmmMarket]);
  const o = outcomeTokenAccounts(m.pmAmmMarket, t.publicKey);
  const table = w.chain.lookupTable([
    m.pmAmmMarket,
    o.yesMint,
    o.noMint,
    pmAmmPda.vault(m.pmAmmMarket),
    o.userYes,
    getAssociatedTokenAddressSync(COLLATERAL_MINT, t.publicKey),
  ]);
  const signature = await w.chain.submit(
    [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      await swapIx({ signer: t.publicKey, pmAmmMarket: m.pmAmmMarket, direction: "usdcToYes", amountIn: USDC }),
    ],
    [t],
    [table],
  );
  const tx = (await w.chain.fetchTransaction(signature))!;
  expect(tx.meta!.err).toBeNull();
  expect(tx.meta!.loadedAddresses!.writable.length).toBeGreaterThan(0);
  const ix = indexed(w);
  await ix.indexer.sync();
  expect(ix.db.query("SELECT trader, collateral, yes FROM pm_flows WHERE signature = ?").all(signature)).toEqual([
    {
      trader: t.publicKey.toBase58(),
      collateral: (-USDC).toString(),
      yes: (await tokenBalance(w.chain, o.userYes))!.toString(),
    },
  ]);
}, 120_000);
