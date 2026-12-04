// Typed reads over a Chain.

import { unpackAccount } from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";
import { accountFilter, variantByte } from "./filters";
import {
  decodeOracle,
  decodePmamm,
  type Commit,
  type Market,
  type OracleAccountName,
  type OracleAccounts,
  type PmammAccountName,
  type PmammAccounts,
} from "./accounts";
import type { Chain } from "./chain";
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

/** Oracle accounts of one type whose fields equal the given values (every one of that type without any), decoded. */
export async function oracleAccountsWhere<K extends OracleAccountName>(
  chain: Chain,
  name: K,
  fields: Record<string, PublicKey | Uint8Array> = {},
): Promise<{ address: PublicKey; account: OracleAccounts[K]; lamports: number }[]> {
  const found = await chain.programAccounts(ORACLE_PROGRAM_ID, accountFilter("oracle", name, fields));
  return found.map(({ address, account }) => ({
    address,
    account: decodeOracle(name, account),
    lamports: account.lamports,
  }));
}

/** Every oracle account of one type, decoded, with its address. */
export const allOracleAccounts = <K extends OracleAccountName>(chain: Chain, name: K) =>
  oracleAccountsWhere(chain, name);

async function marketsWhere(chain: Chain, fields: Record<string, PublicKey | Uint8Array>) {
  const found = await chain.programAccounts(PMAMM_PROGRAM_ID, accountFilter("pmamm", "market", fields));
  return found.map(({ address, account }) => ({ address, market: decodePmamm("market", account) }));
}

/** Every adapter Market, decoded, with its address. */
export const allMarkets = (chain: Chain): Promise<{ address: PublicKey; market: Market }[]> => marketsWhere(chain, {});

/** The adapter Markets not yet resolved (the only ones whose rounds still matter). */
export const unresolvedMarkets = (chain: Chain): Promise<{ address: PublicKey; market: Market }[]> =>
  marketsWhere(chain, { status: variantByte("pmamm", "marketStatus", "unresolved") });

/** Every Commit account of a round (revealed or not), with its address. */
export async function commitsOfRound(
  chain: Chain,
  round: PublicKey,
): Promise<{ address: PublicKey; commit: Commit }[]> {
  const found = await chain.programAccounts(ORACLE_PROGRAM_ID, firstFieldFilter("commit", "round", round));
  return found.map(({ address, account }) => ({ address, commit: decodeOracle("commit", account) }));
}

/** An SPL token account's balance in base units, or null if there is no such account. */
export async function tokenBalance(chain: Chain, address: PublicKey): Promise<bigint | null> {
  const [info] = await chain.accounts([address]);
  return info ? unpackAccount(address, { ...info, data: Buffer.from(info.data) }).amount : null;
}
