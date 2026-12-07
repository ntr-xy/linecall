// The programs this package talks to, from their IDLs. `idl/` holds byte-for-byte copies of what
// `scripts/build-sbf.sh <name>` emits (target/idl/<name>.json, target/types/<name>.ts); scripts/check.sh fails if
// they drift from a fresh build, so the client can never disagree with the programs in this checkout.

import { Program, type Idl, type Provider } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import oracleJson from "../idl/oracle.json";
import type { Oracle } from "../idl/oracle";
import pmammJson from "../idl/pmamm.json";
import type { Pmamm } from "../idl/pmamm";
// pm-AMM's upstream IDL, vendored at the repo root for the adapter's declare_program!.
import pmAmmJson from "../../../programs/pmamm/idls/pm_amm.json";

export type { Oracle, Pmamm };

export const ORACLE_IDL = oracleJson as unknown as Oracle;
export const PMAMM_IDL = pmammJson as unknown as Pmamm;

/**
 * Anchor programs used only for their coders and instruction builders. They never send or fetch (this package's
 * Chain does), so they get a provider without a connection; using one for RPC is a bug and throws.
 */
const offline = {
  get connection(): never {
    throw new Error("@parallax/chain: Anchor programs here are offline; use a Chain to send or fetch");
  },
} as unknown as Provider;

export const oracleProgram = new Program<Oracle>(ORACLE_IDL, offline);
export const pmammProgram = new Program<Pmamm>(PMAMM_IDL, offline);
/**
 * pm-AMM itself, from its vendored upstream IDL, for the liquidity side of markets (deposit, withdraw, claims). The
 * upstream IDL ships without generated types, so its accounts and builders are typed by hand in pm-amm.ts.
 */
export const pmAmmProgram = new Program(pmAmmJson as Idl, offline);

/** Solana's upgradeable BPF loader: the owner of every deployed program here, and of its ProgramData. */
export const BPF_LOADER_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

export const ORACLE_PROGRAM_ID = oracleProgram.programId;
export const PMAMM_PROGRAM_ID = pmammProgram.programId;

/** An instruction account's fixed address, as the IDL pins it. */
function pinnedAddress(
  idl: { instructions: readonly { name: string; accounts: readonly unknown[] }[] },
  ix: string,
  account: string,
): PublicKey {
  const found = idl.instructions
    .find((i) => i.name === ix)
    ?.accounts.find((a) => (a as { name: string }).name === account) as { address?: string } | undefined;
  if (!found?.address) throw new Error(`IDL: ${ix}.${account} has no fixed address`);
  return new PublicKey(found.address);
}

/** pm-AMM, which the adapter CPIs (its address is pinned in the adapter's IDL). */
export const PM_AMM_PROGRAM_ID = pinnedAddress(pmammJson, "open_market", "pm_amm_program");
/** The adapter's collateral: pm-AMM's devnet mock USDC (6 decimals), also the oracle's stake mint on devnet. */
export const COLLATERAL_MINT = pinnedAddress(pmammJson, "open_market", "collateral_mint");
/** COLLATERAL_MINT's decimals (`TransferChecked` refuses any other). */
export const COLLATERAL_DECIMALS = 6;
/** Metaplex Token Metadata, which pm-AMM calls to name a market's outcome mints (pinned in pm-AMM's IDL). */
export const TOKEN_METADATA_PROGRAM_ID = pinnedAddress(pmAmmJson, "initialize_market", "token_metadata_program");
