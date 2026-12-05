// pm-AMM flows on our markets, attributed per instruction (DESIGN.md §3). pm-AMM is upstream and emits no events, so a
// trade is read from the executed instruction itself: decoded with pm-AMM's vendored IDL, its flows are the net SPL
// Token movements of the inner instructions it invoked itself (its own subtree) on its own user token accounts, and
// they belong to its signer. Nothing else in the transaction (other swaps, transfers, other programs) can add to them,
// and the transaction's balance changes are never used: they are per transaction, not per instruction.

import { BorshInstructionCoder } from "@anchor-lang/core";
import { normalize, PM_AMM_PROGRAM_ID, pmAmmProgram } from "@parallax/chain";
import { base58 } from "@scure/base";
import {
  decodeBurnCheckedInstruction,
  decodeBurnInstruction,
  decodeMintToCheckedInstruction,
  decodeMintToInstruction,
  decodeTransferCheckedInstruction,
  decodeTransferInstruction,
  TOKEN_PROGRAM_ID,
  TokenInstruction,
} from "@solana/spl-token";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { IndexedTransaction } from "./history";
import { toJson, type Json } from "./json";

/** Why a pm-AMM instruction on one of our markets cannot be attributed: ingestion halts on its transaction. */
export class AttributionError extends Error {
  override name = "AttributionError";
}

/**
 * pm-AMM instructions whose flows the ledger records. Any other pm-AMM instruction on our market is ignored if its own
 * subtree moves no tokens (accrue, resolve_market, initialize_market, the permissionless suggest_l_zero: halting on
 * those would let anyone stop the index), and halts ingestion if it does (the ledger would be incomplete).
 */
export const FLOW_KINDS = [
  "swap",
  "redeemPair",
  "claimWinnings",
  "depositLiquidity",
  "withdrawLiquidity",
  "claimLpResiduals",
] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];

/** One pm-AMM instruction on one of our markets and what it moved for its signer (base units; + in, - out). */
export type PmFlow = {
  /** The top-level instruction it is, or that invoked it. */
  instruction: number;
  /** Its index among that top-level instruction's inner instructions; -1 if it is the top-level instruction. */
  inner: number;
  pmAmmMarket: PublicKey;
  kind: FlowKind;
  trader: PublicKey;
  args: Json;
  collateral: bigint;
  yes: bigint;
  no: bigint;
};

const coder = new BorshInstructionCoder(pmAmmProgram.idl);

/** Each pm-AMM instruction's account names, in order (the IDL's account order is the instruction's). */
const ACCOUNT_NAMES: ReadonlyMap<string, readonly string[]> = new Map(
  (pmAmmProgram.idl.instructions as readonly { name: string; accounts: readonly { name: string }[] }[]).map((i) => [
    i.name,
    i.accounts.map((a) => a.name),
  ]),
);

/** An executed instruction, top-level or inner, with its place in the transaction. */
type Executed = {
  programId: PublicKey;
  accounts: PublicKey[];
  data: Uint8Array;
  instruction: number;
  inner: number;
  /** 1 for top-level; an inner instruction's recorded height (null if not recorded). */
  stackHeight: number | null;
};

/** The transaction's account keys as instructions index them: its own, then those its lookups loaded. */
function accountKeys(tx: IndexedTransaction): PublicKey[] {
  const loaded = tx.meta?.loadedAddresses ?? { writable: [], readonly: [] };
  const lookups = tx.transaction.message.addressTableLookups;
  const writable = lookups.reduce((n, l) => n + l.writableIndexes.length, 0);
  const readonly = lookups.reduce((n, l) => n + l.readonlyIndexes.length, 0);
  if (loaded.writable.length !== writable || loaded.readonly.length !== readonly)
    throw new AttributionError(
      `the meta loads ${loaded.writable.length} + ${loaded.readonly.length} addresses for lookups of ${writable} + ${readonly}`,
    );
  return [...tx.transaction.message.staticAccountKeys, ...loaded.writable, ...loaded.readonly];
}

/** Every executed instruction in execution order: each top-level one followed by its inner instructions. */
function executed(tx: IndexedTransaction): Executed[] {
  const keys = accountKeys(tx);
  const key = (i: number) => {
    const k = keys[i];
    if (k === undefined) throw new AttributionError(`account index ${i} past the ${keys.length} account keys`);
    return k;
  };
  const bytes = (data: string) => {
    try {
      return base58.decode(data);
    } catch (e) {
      throw new AttributionError(`instruction data is not base58: ${(e as Error).message}`);
    }
  };
  const inners = new Map((tx.meta?.innerInstructions ?? []).map((i) => [i.index, i.instructions]));
  const out: Executed[] = [];
  tx.transaction.message.instructions.forEach((ix, instruction) => {
    out.push({
      programId: key(ix.programIdIndex),
      accounts: ix.accounts.map(key),
      data: bytes(ix.data),
      instruction,
      inner: -1,
      stackHeight: 1,
    });
    (inners.get(instruction) ?? []).forEach((x, inner) =>
      out.push({
        programId: key(x.programIdIndex),
        accounts: x.accounts.map(key),
        data: bytes(x.data),
        instruction,
        inner,
        stackHeight: x.stackHeight,
      }),
    );
  });
  return out;
}

/** The inner instructions `all[at]` invoked itself (DESIGN.md §3 step 3). */
function subtree(all: readonly Executed[], at: number): Executed[] {
  const self = all[at]!;
  const out: Executed[] = [];
  for (let j = at + 1; j < all.length; j++) {
    const x = all[j]!;
    if (x.instruction !== self.instruction) break;
    if (self.inner === -1) {
      out.push(x);
      continue;
    }
    if (self.stackHeight === null || x.stackHeight === null)
      throw new AttributionError(
        `pm-AMM instruction ${self.instruction}.${self.inner} was invoked by CPI and the transaction does not record ` +
          `stack heights: its own inner instructions cannot be told apart`,
      );
    if (x.stackHeight <= self.stackHeight) break;
    out.push(x);
  }
  return out;
}

/** The net amount each token account gained (+) or lost (-) through the SPL Token movements among `instructions`. */
function tokenMovements(instructions: readonly Executed[]): Map<string, bigint> {
  const moved = new Map<string, bigint>();
  const add = (account: PublicKey, amount: bigint) =>
    moved.set(account.toBase58(), (moved.get(account.toBase58()) ?? 0n) + amount);
  for (const ix of instructions) {
    if (!ix.programId.equals(TOKEN_PROGRAM_ID) || ix.data.length === 0) continue;
    const t = new TransactionInstruction({
      programId: ix.programId,
      keys: ix.accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
      data: Buffer.from(ix.data),
    });
    try {
      switch (ix.data[0]) {
        case TokenInstruction.Transfer: {
          const { keys, data } = decodeTransferInstruction(t);
          add(keys.source.pubkey, -data.amount);
          add(keys.destination.pubkey, data.amount);
          break;
        }
        case TokenInstruction.TransferChecked: {
          const { keys, data } = decodeTransferCheckedInstruction(t);
          add(keys.source.pubkey, -data.amount);
          add(keys.destination.pubkey, data.amount);
          break;
        }
        case TokenInstruction.MintTo: {
          const { keys, data } = decodeMintToInstruction(t);
          add(keys.destination.pubkey, data.amount);
          break;
        }
        case TokenInstruction.MintToChecked: {
          const { keys, data } = decodeMintToCheckedInstruction(t);
          add(keys.destination.pubkey, data.amount);
          break;
        }
        case TokenInstruction.Burn: {
          const { keys, data } = decodeBurnInstruction(t);
          add(keys.account.pubkey, -data.amount);
          break;
        }
        case TokenInstruction.BurnChecked: {
          const { keys, data } = decodeBurnCheckedInstruction(t);
          add(keys.account.pubkey, -data.amount);
          break;
        }
      }
    } catch (e) {
      throw new AttributionError(
        `an SPL Token instruction in a pm-AMM subtree does not decode: ${(e as Error).message}`,
      );
    }
  }
  return moved;
}

const isFlowKind = (name: string): name is FlowKind => (FLOW_KINDS as readonly string[]).includes(name);

/**
 * Every pm-AMM instruction on one of our markets (`ours`, by pm-AMM market address) that the successful transaction
 * `tx` executed, top-level or by CPI, with its own flows. A failed transaction has none. Throws AttributionError when
 * an instruction on one of our markets cannot be attributed (DESIGN.md §3): the caller halts on the transaction.
 */
export function pmAmmFlows(tx: IndexedTransaction, ours: (pmAmmMarket: string) => boolean): PmFlow[] {
  if (tx.meta === null) throw new AttributionError("the transaction has no meta: its outcome is unknown");
  if (tx.meta.err !== null) return [];
  const all = executed(tx);
  const out: PmFlow[] = [];
  all.forEach((ix, at) => {
    if (!ix.programId.equals(PM_AMM_PROGRAM_ID)) return;
    const touchesOurs = ix.accounts.some((a) => ours(a.toBase58()));
    const where = `pm-AMM instruction ${ix.instruction}${ix.inner === -1 ? "" : `.${ix.inner}`}`;
    let decoded: { name: string; data: unknown } | null = null;
    try {
      decoded = coder.decode(Buffer.from(ix.data));
    } catch {
      decoded = null;
    }
    if (decoded === null) {
      if (touchesOurs) throw new AttributionError(`${where} names one of our markets and does not decode`);
      return;
    }
    const names = ACCOUNT_NAMES.get(decoded.name);
    if (names === undefined) throw new AttributionError(`${where}: the IDL has no accounts for ${decoded.name}`);
    const account = (name: string) => {
      const i = names.indexOf(name);
      return i < 0 ? undefined : ix.accounts[i];
    };
    const market = account("market");
    const isOurs = market !== undefined && ours(market.toBase58());
    if (!isOurs) {
      if (touchesOurs)
        throw new AttributionError(`${where} (${decoded.name}) names one of our markets other than as its market`);
      return;
    }
    const moved = tokenMovements(subtree(all, at));
    if (!isFlowKind(decoded.name)) {
      if ([...moved.values()].every((v) => v === 0n)) return;
      throw new AttributionError(
        `${where} is ${decoded.name}, which moved tokens on one of our markets and the ledger does not attribute`,
      );
    }
    const signer = account("signer");
    if (signer === undefined) throw new AttributionError(`${where} (${decoded.name}) has no signer account`);
    const roles = ["userCollateral", "userYes", "userNo"] as const;
    const users = roles.map((r) => account(r));
    const present = users.filter((u): u is PublicKey => u !== undefined);
    if (new Set(present.map((u) => u.toBase58())).size !== present.length)
      throw new AttributionError(`${where} (${decoded.name}) passes one token account in two roles`);
    const of = (u: PublicKey | undefined) => (u === undefined ? 0n : (moved.get(u.toBase58()) ?? 0n));
    out.push({
      instruction: ix.instruction,
      inner: ix.inner,
      pmAmmMarket: market,
      kind: decoded.name,
      trader: signer,
      args: toJson(normalize(decoded.data)),
      collateral: of(users[0]),
      yes: of(users[1]),
      no: of(users[2]),
    });
  });
  return out;
}
