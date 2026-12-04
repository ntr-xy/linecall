// How a transaction can fail, as one closed set the callers branch on:
//   ProgramError          a program rejected it (decoded to the program's error name where we know the program);
//   TransactionRejected   the runtime rejected it for another reason (fees, account in use, …);
//   TransactionNotLanded  it was sent but its blockhash expired before it was confirmed: it never executed and never
//                         will, so retrying (after re-reading state) is safe;
//   DeadlineReached       the send's deadline (the end of the phase it targets) passed first;
//   RpcUnavailable        no endpoint answered within the retry budget.

import { LangErrorCode } from "@anchor-lang/core";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { ORACLE_PROGRAM_ID, oracleProgram, PMAMM_PROGRAM_ID, pmammProgram } from "./programs";

export type OracleErrorName = (typeof oracleProgram.idl)["errors"][number]["name"];
export type PmammErrorName = (typeof pmammProgram.idl)["errors"][number]["name"];

const byCode = (errors: readonly { code: number; name: string }[]) => new Map(errors.map((e) => [e.code, e.name]));
const ANCHOR_ERRORS = new Map(Object.entries(LangErrorCode).map(([name, code]) => [code, name]));
// The adapter links the oracle crate and passes its errors through unchanged (open_market runs
// oracle::odds::check_eligible), so its codes are its own (from 7000) plus the oracle's (from 6000).
const PROGRAM_ERRORS = new Map<string, Map<number, string>>([
  [ORACLE_PROGRAM_ID.toBase58(), byCode(oracleProgram.idl.errors)],
  [PMAMM_PROGRAM_ID.toBase58(), byCode([...oracleProgram.idl.errors, ...pmammProgram.idl.errors])],
]);

/** A program returned an error. `errorName` is set for our programs' own errors (camelCase, as in the IDL types) and Anchor's framework errors (as in `LangErrorCode`). */
export class ProgramError extends Error {
  override name = "ProgramError";
  constructor(
    readonly programId: PublicKey,
    readonly instruction: number,
    readonly code: number,
    readonly errorName: string | undefined,
    readonly logs: readonly string[],
  ) {
    super(`${errorName ?? `custom error ${code}`} from ${programId.toBase58()} in instruction ${instruction}`);
  }
}

export class TransactionRejected extends Error {
  override name = "TransactionRejected";
  constructor(
    readonly reason: string,
    readonly logs: readonly string[],
  ) {
    super(`transaction rejected: ${reason}`);
  }
}

export class TransactionNotLanded extends Error {
  override name = "TransactionNotLanded";
  constructor(readonly signature: string) {
    super(`transaction ${signature} expired without landing`);
  }
}

/**
 * The send's deadline (the end of the phase it targets) passed first. `signature` is set if a transaction was
 * broadcast: it may have landed before the deadline, so re-read the chain.
 */
export class DeadlineReached extends Error {
  override name = "DeadlineReached";
  constructor(readonly signature: string | null) {
    super(`send deadline reached${signature ? ` after broadcasting ${signature}` : " before broadcasting"}`);
  }
}

export class RpcUnavailable extends Error {
  override name = "RpcUnavailable";
}

/** Whether `e` is a ProgramError with this name (an oracle, adapter or Anchor framework error name). */
export function isProgramError(
  e: unknown,
  name: OracleErrorName | PmammErrorName | keyof typeof LangErrorCode,
): e is ProgramError {
  return e instanceof ProgramError && e.errorName === name;
}

/**
 * The program that raised the error: the first "Program <id> failed" log line names the innermost failing program
 * (a CPI's error surfaces on the outer instruction, whose own "failed" line follows). Without logs, the
 * instruction's own program.
 */
function failingProgram(logs: readonly string[], fallback: PublicKey): PublicKey {
  for (const line of logs) {
    const m = /^Program (\w{32,44}) failed/.exec(line);
    if (m) return new PublicKey(m[1]!);
  }
  return fallback;
}

function errorName(program: PublicKey, code: number): string | undefined {
  const own = PROGRAM_ERRORS.get(program.toBase58());
  if (!own) return undefined;
  return own.get(code) ?? ANCHOR_ERRORS.get(code);
}

/**
 * The error of a failed transaction from its RPC `TransactionError` JSON (`{ InstructionError: [i, { Custom: n }] }`,
 * `{ InstructionError: [i, "InvalidAccountData"] }`, `"AccountInUse"`, …).
 */
export function transactionError(
  err: unknown,
  instructions: readonly TransactionInstruction[],
  logs: readonly string[],
): ProgramError | TransactionRejected {
  if (err !== null && typeof err === "object" && "InstructionError" in err) {
    const [index, inner] = (err as { InstructionError: [number, unknown] }).InstructionError;
    if (inner !== null && typeof inner === "object" && "Custom" in inner) {
      const code = (inner as { Custom: number }).Custom;
      const ix = instructions[index];
      const program = failingProgram(logs, ix?.programId ?? PublicKey.default);
      return new ProgramError(program, index, code, errorName(program, code), logs);
    }
    return new TransactionRejected(`instruction ${index}: ${JSON.stringify(inner)}`, logs);
  }
  return new TransactionRejected(JSON.stringify(err), logs);
}
