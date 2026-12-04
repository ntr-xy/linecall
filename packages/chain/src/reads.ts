// Typed reads over a Chain.

import { unpackAccount } from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";
import { base58 } from "@scure/base";
import {
  decodeOracle,
  decodePmamm,
  oracleDiscriminator,
  type Commit,
  type Market,
  type OracleAccountName,
  type OracleAccounts,
  type PmammAccountName,
  type PmammAccounts,
} from "./accounts";
import type { Chain } from "./chain";
import { oraclePda } from "./pda";
import { ORACLE_PROGRAM_ID, oracleProgram, PMAMM_PROGRAM_ID, pmammProgram } from "./programs";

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
 * A `getProgramAccounts` filter on an oracle account type whose first field equals `value` (e.g. every Commit of a
 * round, every Round of a feed). Checks against the IDL that `field` is the first field, so the offset (right after
 * the discriminator) cannot silently go stale.
 */
export function firstFieldFilter(name: OracleAccountName, field: string, value: PublicKey) {
  const def = oracleProgram.idl.types?.find((t) => t.name === name);
  const first =
    def?.type.kind === "struct" ? (def.type.fields as { name: string }[] | undefined)?.[0]?.name : undefined;
  if (first !== field) throw new Error(`IDL: the first field of ${name} is ${first}, not ${field}`);
  const discriminator = oracleDiscriminator(name);
  return [
    { memcmp: { offset: 0, bytes: base58.encode(discriminator) } },
    { memcmp: { offset: discriminator.length, bytes: value.toBase58() } },
  ];
}

/** Every oracle account of one type, decoded, with its address. */
export async function allOracleAccounts<K extends OracleAccountName>(
  chain: Chain,
  name: K,
): Promise<{ address: PublicKey; account: OracleAccounts[K]; lamports: number }[]> {
  const filter = [{ memcmp: { offset: 0, bytes: base58.encode(oracleDiscriminator(name)) } }];
  const found = await chain.programAccounts(ORACLE_PROGRAM_ID, filter);
  return found.map(({ address, account }) => ({
    address,
    account: decodeOracle(name, account),
    lamports: account.lamports,
  }));
}

/** Every adapter Market, decoded, with its address. */
export async function allMarkets(chain: Chain): Promise<{ address: PublicKey; market: Market }[]> {
  const def = pmammProgram.idl.accounts?.find((a) => a.name === "market");
  if (!def) throw new Error("IDL: the adapter has no Market account");
  const filter = [{ memcmp: { offset: 0, bytes: base58.encode(Uint8Array.from(def.discriminator)) } }];
  const found = await chain.programAccounts(PMAMM_PROGRAM_ID, filter);
  return found.map(({ address, account }) => ({ address, market: decodePmamm("market", account) }));
}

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
