import { getSolanaErrorFromJsonRpcError } from "@solana/kit";
import { describe, expect, test } from "bun:test";
import { preflightRefusal } from "./refusal";

/** A preflight refusal as kit builds it from the node's JSON-RPC error (what Privy's send throws). */
const refused = (err: unknown, logs: string[] = []) =>
  getSolanaErrorFromJsonRpcError({
    code: -32002,
    message: "Transaction simulation failed",
    data: { err, logs, accounts: null, unitsConsumed: 1 },
  });

describe("a preflight refusal, in words", () => {
  test("a token transfer short of funds is not enough mUSDC", () => {
    const e = refused({ InstructionError: [3, { Custom: 1 }] }, ["Program log: Error: insufficient funds"]);
    expect(preflightRefusal(e)).toBe("Not enough mUSDC in your wallet. Nothing was sent or spent. Try again.");
  });

  test("pm-AMM's slippage and expiry, a node behind on blocks, a wallet short of fee SOL", () => {
    expect(preflightRefusal(refused({ InstructionError: [3, { Custom: 6007 }] }))).toStartWith("The price moved");
    expect(preflightRefusal(refused({ InstructionError: [3, { Custom: 6005 }] }))).toStartWith("The price moved");
    expect(preflightRefusal(refused({ InstructionError: [3, { Custom: 6002 }] }))).toStartWith("Trading on this round");
    expect(preflightRefusal(refused("BlockhashNotFound"))).toStartWith("The network hadn't caught up");
    expect(preflightRefusal(refused("InsufficientFundsForFee"))).toStartWith("Not enough SOL");
  });

  test("a closed round is not to be tried again; a fee payer with no account has no SOL", () => {
    expect(preflightRefusal(refused({ InstructionError: [3, { Custom: 6002 }] }))).toBe(
      "Trading on this round has closed. Nothing was sent or spent.",
    );
    expect(preflightRefusal(refused("AccountNotFound"))).toStartWith("Not enough SOL");
  });

  test("found when wrapped; an unknown reason still says nothing was spent", () => {
    const wrapped = new Error("send failed", { cause: refused("InvalidAccountForFee") });
    expect(preflightRefusal(wrapped)).toBe("The network refused it. Nothing was sent or spent. Try again.");
  });

  test("a transaction that landed (AlreadyProcessed), or any other error, is not called unspent", () => {
    expect(preflightRefusal(refused("AlreadyProcessed"))).toBeNull();
    expect(preflightRefusal(new Error("Transaction confirmation timed out"))).toBeNull();
  });
});
