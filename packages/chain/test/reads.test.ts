// Reads that are pure functions of an account: the rent-exempt minimum from the Rent sysvar, against the runtime's own.

import { ACCOUNT_SIZE, MINT_SIZE } from "@solana/spl-token";
import { PublicKey, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import { LiteSVM } from "litesvm";
import { expect, test } from "bun:test";
import { rentExemptMinimum, SYSVAR_OWNER } from "../src";
import { LiteSvmChain, overrideChain } from "../src/testing";

test("the rent-exempt minimum is the runtime's, from the Rent sysvar", async () => {
  const svm = new LiteSVM();
  const chain = new LiteSvmChain(svm);
  for (const size of [0, ACCOUNT_SIZE, MINT_SIZE, 10_240])
    expect(await rentExemptMinimum(chain, size)).toBe(Number(svm.minimumBalanceForRentExemption(BigInt(size))));
  // The threshold counts: with mainnet's and devnet's Rent (3480 lamports per byte-year, twice that to be exempt), a
  // token account's well-known 2,039,280 lamports.
  const rent = (owner: PublicKey, data: Buffer) =>
    overrideChain(chain, {
      accounts: async (a) =>
        a.map((p) => (p.equals(SYSVAR_RENT_PUBKEY) ? { data, owner, lamports: 1, executable: false } : null)),
    });
  const cluster = Buffer.alloc(17);
  cluster.writeBigUInt64LE(3480n, 0);
  cluster.writeDoubleLE(2, 8);
  cluster[16] = 50;
  expect(await rentExemptMinimum(rent(SYSVAR_OWNER, cluster), ACCOUNT_SIZE)).toBe(2_039_280);
  // Anything but the sysvar at its address is refused, never read as rent.
  await expect(rentExemptMinimum(rent(SYSVAR_RENT_PUBKEY, cluster), ACCOUNT_SIZE)).rejects.toThrow(
    "not the Rent sysvar",
  );
});
