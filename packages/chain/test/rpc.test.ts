// RpcChain against local fake JSON-RPC endpoints: failover, bounded attempts, timeouts, the chain clock, and the
// send path (decoded simulation errors, confirmation, expiry without landing).

import { Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { afterAll, describe, expect, test } from "bun:test";
import {
  DeadlineReached,
  DEVNET_GENESIS_HASH,
  isProgramError,
  ORACLE_PROGRAM_ID,
  ProgramError,
  RpcChain,
  RpcUnavailable,
  TransactionNotLanded,
  transactionError,
} from "../src";

type Handler = (method: string, params: unknown[]) => unknown;
type Fake = { url: string; calls: string[]; params: unknown[][]; stop: () => void };
const servers: Fake[] = [];
afterAll(() => servers.forEach((s) => s.stop()));

/** A JSON-RPC endpoint answering with `handler`; a thrown "hang" never answers, any other throw is HTTP 503. */
function fake(handler: Handler): Fake {
  const calls: string[] = [];
  const params: unknown[][] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { id: unknown; method: string; params: unknown[] };
      calls.push(body.method);
      params.push(body.params ?? []);
      try {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: handler(body.method, body.params ?? []) });
      } catch (e) {
        if ((e as Error).message === "hang") return new Promise<Response>(() => {});
        return new Response("unavailable", { status: 503 });
      }
    },
  });
  const f = { url: `http://127.0.0.1:${server.port}`, calls, params, stop: () => server.stop(true) };
  servers.push(f);
  return f;
}

const ctx = { context: { slot: 100 } };
const account = (data: Buffer) => ({
  data: [data.toString("base64"), "base64"],
  executable: false,
  lamports: 1_000,
  owner: ORACLE_PROGRAM_ID.toBase58(),
  rentEpoch: 0,
  space: data.length,
});
const down = () => {
  throw new Error("down");
};
const options = { attempts: 4, backoffMs: 1, requestTimeoutMs: 300 };

describe("reads", () => {
  test("fail over to the next endpoint and stick to it", async () => {
    const a = fake(down);
    const b = fake((method) => {
      if (method === "getMultipleAccounts") return { ...ctx, value: [account(Buffer.from([1, 2, 3])), null] };
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [a.url, b.url], ...options });
    const got = await chain.accounts([PublicKey.default, ORACLE_PROGRAM_ID]);
    expect(got[0]!.data).toEqual(Buffer.from([1, 2, 3]));
    expect(got[1]).toBeNull();
    await chain.accounts([PublicKey.default]);
    expect(a.calls.length).toBe(1);
    expect(b.calls.length).toBe(2);
  });

  test("account heads ask the RPC for the first bytes only (dataSlice), never the whole account", async () => {
    const a = fake((method, params) => {
      expect(method).toBe("getMultipleAccounts");
      expect(params[1]).toMatchObject({ dataSlice: { offset: 0, length: 45 } });
      return { ...ctx, value: [account(Buffer.alloc(45, 7))] };
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options });
    expect((await chain.accountHeads([PublicKey.default], 45))[0]!.data).toEqual(Buffer.alloc(45, 7));
  });

  test("a hung endpoint times out and the call fails over", async () => {
    const a = fake(() => {
      throw new Error("hang");
    });
    const b = fake(() => ({ ...ctx, value: [null] }));
    const chain = new RpcChain({ endpoints: [a.url, b.url], ...options });
    const started = Date.now();
    expect(await chain.accounts([PublicKey.default])).toEqual([null]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("attempts are bounded: RpcUnavailable once every endpoint has failed them", async () => {
    const a = fake(down);
    const b = fake(down);
    const chain = new RpcChain({ endpoints: [a.url, b.url], ...options });
    expect(chain.accounts([PublicKey.default])).rejects.toBeInstanceOf(RpcUnavailable);
    await Bun.sleep(200);
    expect(a.calls.length + b.calls.length).toBe(options.attempts);
  });

  test("now() is Clock::unix_timestamp (offset 32), extrapolated by local time until the next read", async () => {
    const clock = Buffer.alloc(40, 0xff);
    clock.writeBigInt64LE(1_796_461_234n, 32);
    const a = fake((method, params) => {
      expect(method).toBe("getAccountInfo");
      expect(params[0]).toBe(SYSVAR_CLOCK_PUBKEY.toBase58());
      return { ...ctx, value: { ...account(clock), owner: "Sysvar1111111111111111111111111111111111111" } };
    });
    let local = 1_000_000;
    const chain = new RpcChain({ endpoints: [a.url], ...options, clock: () => local, clockRefreshMs: 20_000 });
    expect(await chain.now()).toBe(1_796_461_234);
    local += 12_999;
    expect(await chain.now()).toBe(1_796_461_246);
    expect(a.calls.length).toBe(1);
    // Past the refresh interval the sysvar is read again (and the new value used as is).
    clock.writeBigInt64LE(1_796_461_300n, 32);
    local += 7_002;
    expect(await chain.now()).toBe(1_796_461_300);
    expect(a.calls.length).toBe(2);
  });

  test("now() refuses an account that is not the Clock sysvar", async () => {
    const clock = Buffer.alloc(40);
    const a = fake(() => ({ ...ctx, value: account(clock) }));
    expect(new RpcChain({ endpoints: [a.url], ...options }).now()).rejects.toThrow(/not the Clock sysvar/);
  });

  test("checkCluster refuses an endpoint of another cluster", async () => {
    const devnet = fake(() => DEVNET_GENESIS_HASH);
    const other = fake(() => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
    await new RpcChain({ endpoints: [devnet.url], ...options }).checkCluster(DEVNET_GENESIS_HASH);
    const both = new RpcChain({ endpoints: [devnet.url, other.url], ...options });
    expect(both.checkCluster(DEVNET_GENESIS_HASH)).rejects.toThrow(/not the expected/);
  });
});

describe("send", () => {
  const payer = Keypair.generate();
  const ix = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: PublicKey.default, lamports: 1 });
  const blockhash = { ...ctx, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 50 } };

  test("a simulation failure comes back as the program's named error, before anything is broadcast", async () => {
    const a = fake((method) => {
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction")
        return {
          ...ctx,
          value: {
            err: { InstructionError: [0, { Custom: 6012 }] },
            logs: [`Program ${ORACLE_PROGRAM_ID.toBase58()} failed: custom program error: 0x177c`],
            accounts: null,
            unitsConsumed: 1,
            returnData: null,
          },
        };
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options });
    const err = await chain.send([ix], [payer]).catch((e) => e);
    expect(isProgramError(err, "notCommitPhase")).toBe(true);
    expect(a.calls).not.toContain("sendTransaction");
  });

  const simulated = { ...ctx, value: { err: null, logs: [], accounts: null, unitsConsumed: 1, returnData: null } };

  test("returns the signature once the transaction is confirmed", async () => {
    let polls = 0;
    const a = fake((method, params) => {
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction") return simulated;
      if (method === "sendTransaction") return "sig";
      if (method === "getBlockHeight") return 10;
      if (method === "getSignatureStatuses")
        return {
          ...ctx,
          value: [++polls < 2 ? null : { slot: 99, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
        };
      throw new Error(`unexpected ${method} ${JSON.stringify(params)}`);
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options });
    const sig = await chain.send([ix], [payer]);
    expect(sig.length).toBeGreaterThan(80);
  });

  test("a transaction whose blockhash expires is rebuilt a bounded number of times, then TransactionNotLanded", async () => {
    const a = fake((method) => {
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction") return simulated;
      if (method === "sendTransaction") return "sig";
      if (method === "getBlockHeight") return 51;
      if (method === "getSignatureStatuses") return { ...ctx, value: [null] };
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options, sendAttempts: 2 });
    expect(chain.send([ix], [payer])).rejects.toBeInstanceOf(TransactionNotLanded);
    await Bun.sleep(300);
    expect(a.calls.filter((m) => m === "getLatestBlockhash").length).toBe(2);
  });

  const status = (confirmationStatus: string, err: unknown = null) => ({
    ...ctx,
    value: [{ slot: 99, confirmations: 1, err, confirmationStatus }],
  });

  test("a transaction that executed and failed is an error, not a signature", async () => {
    const a = fake((method) => {
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction") return simulated;
      if (method === "sendTransaction") return "sig";
      if (method === "getSignatureStatuses") return status("confirmed", { InstructionError: [0, { Custom: 6013 }] });
      if (method === "getTransaction") return null;
      throw new Error(`unexpected ${method}`);
    });
    const err = await new RpcChain({ endpoints: [a.url], ...options }).send([ix], [payer]).catch((e) => e);
    expect(err).toBeInstanceOf(ProgramError);
    expect(err.code).toBe(6013);
  });

  test("'processed' is not landed: at expiry the history is searched once, and a processed status there still is not", async () => {
    const a = fake((method) => {
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction") return simulated;
      if (method === "sendTransaction") return "sig";
      if (method === "getBlockHeight") return 51;
      if (method === "getSignatureStatuses") return status("processed");
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options, sendAttempts: 1 });
    expect(await chain.send([ix], [payer]).catch((e) => e)).toBeInstanceOf(TransactionNotLanded);
    const lookups = a.params.filter((_, i) => a.calls[i] === "getSignatureStatuses");
    expect(lookups.map((p) => (p[1] as { searchTransactionHistory: boolean }).searchTransactionHistory)).toEqual([
      false,
      true,
    ]);
  });

  test("a transaction found only in the history at expiry has landed", async () => {
    const a = fake((method, params) => {
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction") return simulated;
      if (method === "sendTransaction") return "sig";
      if (method === "getBlockHeight") return 51;
      if (method === "getSignatureStatuses")
        return (params[1] as { searchTransactionHistory: boolean }).searchTransactionHistory
          ? status("finalized")
          : { ...ctx, value: [null] };
      throw new Error(`unexpected ${method}`);
    });
    const sig = await new RpcChain({ endpoints: [a.url], ...options, sendAttempts: 1 }).send([ix], [payer]);
    expect(sig.length).toBeGreaterThan(80);
  });

  test("a send never outlives its deadline: none started after it, and one in flight stops at it", async () => {
    const clock = Buffer.alloc(40);
    clock.writeBigInt64LE(1_000n, 32);
    const a = fake((method) => {
      if (method === "getAccountInfo")
        return { ...ctx, value: { ...account(clock), owner: "Sysvar1111111111111111111111111111111111111" } };
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction") return simulated;
      if (method === "sendTransaction") return "sig";
      if (method === "getBlockHeight") return 10;
      if (method === "getSignatureStatuses") return { ...ctx, value: [null] };
      throw new Error(`unexpected ${method}`);
    });
    const late = new RpcChain({ endpoints: [a.url], ...options });
    const before = await late.send([ix], [payer], { deadline: 1_000 }).catch((e) => e);
    expect(before).toBeInstanceOf(DeadlineReached);
    expect(before.signature).toBeNull();
    expect(a.calls).not.toContain("getLatestBlockhash");

    const inFlight = new RpcChain({ endpoints: [a.url], ...options, pollMs: 50 });
    const started = Date.now();
    const err = await inFlight.send([ix], [payer], { deadline: 1_001 }).catch((e) => e);
    expect(err).toBeInstanceOf(DeadlineReached);
    expect(err.signature).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(2_500);
  });
});

describe("error names", () => {
  test("Anchor framework errors of our programs are named as in LangErrorCode", () => {
    const err = transactionError({ InstructionError: [0, { Custom: 3012 }] }, [
      `Program ${ORACLE_PROGRAM_ID.toBase58()} failed: custom program error: 0xbc4`,
    ]);
    expect(isProgramError(err, "AccountNotInitialized")).toBe(true);
  });

  test("a CPI'd program's error is attributed to the innermost failing program, unnamed if not ours", () => {
    const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    const err = transactionError({ InstructionError: [0, { Custom: 1 }] }, [
      `Program ${token} failed: custom program error: 0x1`,
      `Program ${ORACLE_PROGRAM_ID.toBase58()} failed: custom program error: 0x1`,
    ]) as ProgramError;
    expect(err.programId?.toBase58()).toBe(token);
    expect(err.errorName).toBeUndefined();
  });

  test("a failure without logs is attributed to no program and named nothing", () => {
    const err = transactionError({ InstructionError: [0, { Custom: 0 }] }, []) as ProgramError;
    expect(err).toBeInstanceOf(ProgramError);
    expect(err.programId).toBeNull();
    expect(err.errorName).toBeUndefined();
  });
});

describe("deadlines inside a send", () => {
  const payer = Keypair.generate();
  const ix = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: PublicKey.default, lamports: 1 });
  const clockAt = (secs: bigint) => {
    const data = Buffer.alloc(40);
    data.writeBigInt64LE(secs, 32);
    return { ...ctx, value: { ...account(data), owner: "Sysvar1111111111111111111111111111111111111" } };
  };
  const blockhash = { ...ctx, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 50 } };

  test("a deadline that passes during simulation stops the send before anything is broadcast", async () => {
    let local = 1_000_000;
    const a = fake((method) => {
      if (method === "getAccountInfo") return clockAt(5_000n);
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction") {
        local += 10_000; // the simulation outlasts the deadline
        return { ...ctx, value: { err: null, logs: [], accounts: null, unitsConsumed: 1, returnData: null } };
      }
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options, clock: () => local });
    const err = await chain.send([ix], [payer], { deadline: 5_005 }).catch((e) => e);
    expect(err).toBeInstanceOf(DeadlineReached);
    expect(err.signature).toBeNull();
    expect(a.calls).not.toContain("sendTransaction");
  });

  test("an RPC call stops retrying at the deadline, and the send reports the deadline", async () => {
    let local = 1_000_000;
    let blockhashCalls = 0;
    const a = fake((method) => {
      if (method === "getAccountInfo") return clockAt(5_000n);
      if (method === "getLatestBlockhash") {
        blockhashCalls++;
        local += 10_000; // each failed attempt takes past the deadline
        throw new Error("down");
      }
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options, clock: () => local });
    const err = await chain.send([ix], [payer], { deadline: 5_005 }).catch((e) => e);
    expect(err).toBeInstanceOf(DeadlineReached);
    expect(blockhashCalls).toBe(1);
  });

  test("an RPC call failing past the deadline after a broadcast reports the deadline with the signature", async () => {
    let local = 1_000_000;
    const a = fake((method) => {
      if (method === "getAccountInfo") return clockAt(5_000n);
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction")
        return { ...ctx, value: { err: null, logs: [], accounts: null, unitsConsumed: 1, returnData: null } };
      if (method === "sendTransaction") return "sig";
      if (method === "getSignatureStatuses") {
        local += 20_000; // the status poll fails, and the deadline passes meanwhile
        throw new Error("down");
      }
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options, clock: () => local });
    const err = await chain.send([ix], [payer], { deadline: 5_010 }).catch((e) => e);
    expect(err).toBeInstanceOf(DeadlineReached);
    expect(typeof err.signature).toBe("string");
    expect(err.signature.length).toBeGreaterThan(80);
    expect(a.calls).toContain("sendTransaction");
  });

  test("signatureLanded searches the history and accepts only a confirmed success", async () => {
    const statuses: Record<string, unknown> = {
      ok: { slot: 1, confirmations: null, err: null, confirmationStatus: "finalized" },
      failed: {
        slot: 1,
        confirmations: null,
        err: { InstructionError: [0, { Custom: 1 }] },
        confirmationStatus: "finalized",
      },
      processed: { slot: 1, confirmations: 0, err: null, confirmationStatus: "processed" },
    };
    const a = fake((method, params) => {
      expect(method).toBe("getSignatureStatuses");
      expect((params[1] as { searchTransactionHistory: boolean }).searchTransactionHistory).toBe(true);
      return { ...ctx, value: [statuses[(params[0] as string[])[0]!] ?? null] };
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options });
    expect(await chain.signatureLanded("ok")).toBe(true);
    expect(await chain.signatureLanded("failed")).toBe(false);
    expect(await chain.signatureLanded("processed")).toBe(false);
    expect(await chain.signatureLanded("unknown")).toBe(false);
  });
});
