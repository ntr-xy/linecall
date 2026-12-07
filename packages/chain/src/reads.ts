// Typed reads over a Chain.

import { unpackAccount } from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";
import { accountFilter, variantByte } from "./filters";
import {
  decodeOracle,
  decodePmamm,
  decodeScan,
  type Commit,
  type Market,
  type OracleAccountName,
  type OracleAccounts,
  type PmammAccountName,
  type PmammAccounts,
  type Scanned,
} from "./accounts";
import type { AccountReader, Chain } from "./chain";
import { oraclePda } from "./pda";
import { ORACLE_PROGRAM_ID, PMAMM_PROGRAM_ID } from "./programs";

/** Oracle accounts of one type at `addresses`, in order; null where none exists. */
export async function fetchOracleAccounts<K extends OracleAccountName>(
  chain: Chain,
  name: K,
  addresses: readonly PublicKey[],
): Promise<(OracleAccounts[K] | null)[]> {
  return (await chain.accounts(addresses)).map((info) => (info ? decodeOracle(name, info) : null));
}

export async function fetchOracleAccount<K extends OracleAccountName>(
  chain: Chain,
  name: K,
  address: PublicKey,
): Promise<OracleAccounts[K] | null> {
  return (await fetchOracleAccounts(chain, name, [address]))[0]!;
}

export async function fetchPmammAccount<K extends PmammAccountName>(
  chain: Chain,
  name: K,
  address: PublicKey,
): Promise<PmammAccounts[K] | null> {
  const [info] = await chain.accounts([address]);
  return info ? decodePmamm(name, info) : null;
}

/** The config; throws if the oracle has none (not initialized on this cluster). */
export async function fetchConfig(chain: Chain) {
  const config = await fetchOracleAccount(chain, "config", oraclePda.config());
  if (!config) throw new Error(`no oracle config at ${oraclePda.config().toBase58()}`);
  return config;
}

/**
 * A `getProgramAccounts` filter on an oracle account type whose `field` equals `value` (e.g. every Commit of a round,
 * every Round of a feed), the offset computed from the IDL (filters.ts).
 */
export function firstFieldFilter(name: OracleAccountName, field: string, value: PublicKey) {
  return accountFilter("oracle", name, { [field]: value });
}

// Scans (getProgramAccounts) return every account found, each decoded or with its decode error (`Scanned`); point
// reads (fetch*) throw.

/** Oracle accounts of one type whose fields equal the given values (every one of that type without any). */
export async function oracleAccountsWhere<K extends OracleAccountName>(
  chain: Chain,
  name: K,
  fields: Record<string, PublicKey | Uint8Array> = {},
): Promise<Scanned<OracleAccounts[K]>[]> {
  const found = await chain.programAccounts(ORACLE_PROGRAM_ID, accountFilter("oracle", name, fields));
  return decodeScan(found, (info) => decodeOracle(name, info));
}

/** Every oracle account of one type. */
export const allOracleAccounts = <K extends OracleAccountName>(chain: Chain, name: K) =>
  oracleAccountsWhere(chain, name);

async function marketsWhere(chain: Chain, fields: Record<string, PublicKey | Uint8Array>) {
  const found = await chain.programAccounts(PMAMM_PROGRAM_ID, accountFilter("pmamm", "market", fields));
  return decodeScan(found, (info) => decodePmamm("market", info));
}

/** Every adapter Market. */
export const allMarkets = (chain: Chain): Promise<Scanned<Market>[]> => marketsWhere(chain, {});

/** The adapter Markets not yet resolved (the only ones whose rounds still matter). */
export const unresolvedMarkets = (chain: Chain): Promise<Scanned<Market>[]> =>
  marketsWhere(chain, { status: variantByte("pmamm", "marketStatus", "unresolved") });

/** Every Commit account of a round (revealed or not). */
export async function commitsOfRound(chain: Chain, round: PublicKey): Promise<Scanned<Commit>[]> {
  const found = await chain.programAccounts(ORACLE_PROGRAM_ID, firstFieldFilter("commit", "round", round));
  return decodeScan(found, (info) => decodeOracle("commit", info));
}

/** An SPL token account's balance in base units, or null if there is no such account. */
export async function tokenBalance(chain: AccountReader, address: PublicKey): Promise<bigint | null> {
  const [info] = await chain.accounts([address]);
  return info ? unpackAccount(address, { ...info, data: Buffer.from(info.data) }).amount : null;
}
