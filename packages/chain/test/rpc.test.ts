// RpcChain against local fake JSON-RPC endpoints: failover, bounded attempts, timeouts, the chain clock, and the
// send path (decoded simulation errors, confirmation, expiry without landing).

import { Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { afterAll, describe, expect, test } from "bun:test";
import { isProgramError, ORACLE_PROGRAM_ID, RpcChain, RpcUnavailable, TransactionNotLanded } from "../src";

type Handler = (method: string, params: unknown[]) => unknown;
type Fake = { url: string; calls: string[]; stop: () => void };
const servers: Fake[] = [];
afterAll(() => servers.forEach((s) => s.stop()));

/** A JSON-RPC endpoint answering with `handler`; a thrown "hang" never answers, any other throw is HTTP 503. */
function fake(handler: Handler): Fake {
  const calls: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { id: unknown; method: string; params: unknown[] };
      calls.push(body.method);
      try {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: handler(body.method, body.params ?? []) });
      } catch (e) {
        if ((e as Error).message === "hang") return new Promise<Response>(() => {});
        return new Response("unavailable", { status: 503 });
      }
    },
  });
  const f = { url: `http://127.0.0.1:${server.port}`, calls, stop: () => server.stop(true) };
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

  test("now() reads Clock::unix_timestamp", async () => {
    const clock = Buffer.alloc(40);
    clock.writeBigInt64LE(1_796_461_234n, 32);
    const a = fake((method, params) => {
      expect(method).toBe("getAccountInfo");
      expect(params[0]).toBe(SYSVAR_CLOCK_PUBKEY.toBase58());
      return { ...ctx, value: account(clock) };
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options });
    const now = await chain.now();
    expect(now - 1_796_461_234).toBeLessThanOrEqual(1);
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
});
