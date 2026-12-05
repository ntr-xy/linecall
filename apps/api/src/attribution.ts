// pm-AMM flows on our markets, attributed per instruction (DESIGN.md §3). pm-AMM is upstream and emits no events, so a
// trade is read from the executed instruction itself: decoded with pm-AMM's vendored IDL, its flows are the net SPL
// Token movements of the inner instructions it invoked itself (its own subtree) on its own user token accounts, and
// they belong to its signer. Nothing else in the transaction (other swaps, transfers, other programs) can add to them,
// and the transaction's balance changes are never used: they are per transaction, not per instruction.
//
// An instruction is on our market only through the IDL's declared `market` slot. Accounts past the IDL's list (Anchor's
// remaining accounts, which the program ignores) are never read: anyone can append our market to any instruction, so
// they cannot decide anything, least of all a halt.

import { BorshInstructionCoder } from "@anchor-lang/core";
import {
  normalize,
  pmAmmPda,
  PM_AMM_PROGRAM_ID,
  pmAmmProgram,
  transactionAccountKeys,
  type RecordedTransaction,
} from "@parallax/chain";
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
import { toJson, type Json } from "./json";

/**
 * Our pm-AMM markets (by address) and the accounts only they control: each market itself (the authority of its vault
 * and mints), its vault and its YES and NO mints.
 */
export type OurMarkets = {
  /** Whether `address` is one of our pm-AMM markets. */
  market(address: string): boolean;
  /** Whether `account` is one of our markets, or its vault or YES or NO mint. */
  guarded(account: string): boolean;
};

const guardedOf = new Map<string, readonly string[]>();

/** OurMarkets for these pm-AMM market addresses (their PDAs derived once per process). */
export function ourMarketsOf(markets: Iterable<string>): OurMarkets {
  const set = new Set(markets);
  const guarded = new Set<string>();
  for (const m of set) {
    let derived = guardedOf.get(m);
    if (!derived) {
      const k = new PublicKey(m);
      derived = [m, pmAmmPda.vault(k), pmAmmPda.yesMint(k), pmAmmPda.noMint(k)].map((a) => a.toString());
      guardedOf.set(m, derived);
    }
    for (const a of derived) guarded.add(a);
  }
  return { market: (a) => set.has(a), guarded: (a) => guarded.has(a) };
}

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

/** Every executed instruction in execution order: each top-level one followed by its inner instructions. */
function executed(tx: RecordedTransaction): Executed[] {
  const keys = transactionAccountKeys(tx);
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

/**
 * The indexes (into `all`) of the inner instructions `all[at]` invoked itself (DESIGN.md §3 step 3). Without recorded
 * stack heights an instruction invoked by CPI has no exact subtree: `bound` then answers every later inner instruction
 * of its top-level instruction (a superset), otherwise it throws.
 */
function subtree(all: readonly Executed[], at: number, bound = false): number[] {
  const self = all[at]!;
  const out: number[] = [];
  for (let j = at + 1; j < all.length; j++) {
    const x = all[j]!;
    if (x.instruction !== self.instruction) break;
    if (self.inner === -1) {
      out.push(j);
      continue;
    }
    if (self.stackHeight === null || x.stackHeight === null) {
      if (bound) {
        out.push(j);
        continue;
      }
      throw new AttributionError(
        `pm-AMM instruction ${self.instruction}.${self.inner} was invoked by CPI and the transaction does not record ` +
          `stack heights: its own inner instructions cannot be told apart`,
      );
    }
    if (x.stackHeight <= self.stackHeight) break;
    out.push(j);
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
 * Every pm-AMM instruction on one of our markets (`ours`) that the successful transaction `tx` executed, top-level or
 * by CPI, with its own flows. A failed transaction has none. Throws AttributionError when an instruction cannot be
 * attributed (DESIGN.md §3): the caller halts on the transaction.
 *
 * An instruction is on our market iff the account in its IDL `market` slot is ours. Any other pm-AMM instruction (on
 * another market, with no `market` slot, or not decodable with the IDL) is ignored unless an SPL Token instruction in
 * its own subtree, outside the subtree of an instruction on our market, names one of our markets' guarded accounts
 * (the market as authority, its vault, its mints): that would be a token flow on our market the ledger cannot place.
 */
export function pmAmmFlows(tx: RecordedTransaction, ours: OurMarkets): PmFlow[] {
  if (tx.meta === null) throw new AttributionError("the transaction has no meta: its outcome is unknown");
  if (tx.meta.err !== null) return [];
  const all = executed(tx);
  const out: PmFlow[] = [];
  /** Executed instructions inside the subtree of a pm-AMM instruction on our market (attributed there). */
  const attributed = new Set<number>();
  const others: { at: number; where: string }[] = [];
  all.forEach((ix, at) => {
    if (!ix.programId.equals(PM_AMM_PROGRAM_ID)) return;
    const where = `pm-AMM instruction ${ix.instruction}${ix.inner === -1 ? "" : `.${ix.inner}`}`;
    let decoded: { name: string; data: unknown } | null = null;
    try {
      decoded = coder.decode(Buffer.from(ix.data));
    } catch {
      decoded = null;
    }
    const names = decoded && ACCOUNT_NAMES.get(decoded.name);
    if (!decoded || !names) {
      others.push({ at, where: `${where} (not decodable with pm-AMM's IDL)` });
      return;
    }
    // The IDL's declared slots only: accounts past them are remaining accounts, which pm-AMM ignores.
    const account = (name: string) => {
      const i = names.indexOf(name);
      return i < 0 ? undefined : ix.accounts[i];
    };
    const market = account("market");
    if (market === undefined || !ours.market(market.toBase58())) {
      others.push({ at, where: `${where} (${decoded.name})` });
      return;
    }
    const own = subtree(all, at);
    for (const j of own) attributed.add(j);
    const moved = tokenMovements(own.map((j) => all[j]!));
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
  for (const { at, where } of others)
    for (const j of subtree(all, at, true)) {
      const x = all[j]!;
      if (attributed.has(j) || !x.programId.equals(TOKEN_PROGRAM_ID)) continue;
      const touched = x.accounts.find((a) => ours.guarded(a.toBase58()));
      if (touched)
        throw new AttributionError(
          `${where} is not on our market, yet an SPL Token instruction in its subtree names ${touched.toBase58()}, ` +
            `an account of one of our markets`,
        );
    }
  return out;
}
