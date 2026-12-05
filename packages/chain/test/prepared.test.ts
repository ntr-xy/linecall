// Sending in steps (PreparedSends): prepare signs and simulates without sending, broadcast sends exactly those bytes,
// and fate judges a recorded signature from the cluster alone. RpcChain against fake JSON-RPC endpoints, where the
// order and commitment of fate's reads matter; LiteSvmChain end to end, as the API's drip tests use it.

import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { LiteSVM } from "litesvm";
import { afterAll, describe, expect, test } from "bun:test";
import { isProgramError, ORACLE_PROGRAM_ID, RpcChain, ProgramError, TransactionNotLanded } from "../src";
import { BLOCKHASH_VALID_BLOCKS, LiteSvmChain } from "../src/testing";

type Handler = (method: string, params: unknown[]) => unknown;
const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => servers.forEach((s) => s.stop(true)));

function fake(handler: Handler) {
  const calls: { method: string; params: unknown[] }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { id: unknown; method: string; params: unknown[] };
      calls.push({ method: body.method, params: body.params ?? [] });
      try {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: handler(body.method, body.params ?? []) });
      } catch {
        return new Response("unavailable", { status: 503 });
      }
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, calls };
}

const ctx = { context: { slot: 100 } };
const options = { attempts: 2, backoffMs: 1, requestTimeoutMs: 300 };
const payer = Keypair.generate();
const ix = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: PublicKey.default, lamports: 1 });
const blockhash = { ...ctx, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 50 } };
const simulated = { ...ctx, value: { err: null, logs: [], accounts: null, unitsConsumed: 1, returnData: null } };

describe("RpcChain", () => {
  test("prepare signs and simulates, and sends nothing", async () => {
    const a = fake((method) => {
      if (method === "getLatestBlockhash") return blockhash;
      if (method === "simulateTransaction") return simulated;
      throw new Error(`unexpected ${method}`);
    });
    const tx = await new RpcChain({ endpoints: [a.url], ...options }).prepare([ix], [payer]);
    expect(tx.lastValidBlockHeight).toBe(50);
    expect(tx.signature.length).toBeGreaterThan(80);
    expect(a.calls.map((c) => c.method)).toEqual(["getLatestBlockhash", "simulateTransaction"]);
  });

  test("prepare throws the decoded simulation error", async () => {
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
    const err = await new RpcChain({ endpoints: [a.url], ...options }).prepare([ix], [payer]).catch((e) => e);
    expect(isProgramError(err, "notCommitPhase")).toBe(true);
  });

  test("broadcast sends the prepared bytes, never others, and reports expiry", async () => {
    const a = fake((method) => {
      if (method === "sendTransaction") return "sig";
      if (method === "getBlockHeight") return 51;
      if (method === "getSignatureStatuses") return { ...ctx, value: [null] };
      throw new Error(`unexpected ${method}`);
    });
    const tx = { signature: "S", bytes: Uint8Array.from([1, 2, 3]), lastValidBlockHeight: 50 };
    const err = await new RpcChain({ endpoints: [a.url], ...options }).broadcast(tx).catch((e) => e);
    expect(err).toBeInstanceOf(TransactionNotLanded);
    const sent = a.calls.filter((c) => c.method === "sendTransaction");
    expect(sent.map((c) => c.params[0])).toEqual([Buffer.from([1, 2, 3]).toString("base64")]);
    expect(a.calls.map((c) => c.method)).not.toContain("getLatestBlockhash");
  });

  /** getEpochInfo at finalized: block height `height` read at slot `slot`. */
  const epoch = (height: number, slot = 100) => ({
    epoch: 1,
    slotIndex: slot,
    slotsInEpoch: 432_000,
    absoluteSlot: slot,
    blockHeight: height,
    transactionCount: 0,
  });

  /** fate against a cluster at finalized height `height` serving `status` for the signature. */
  async function fate(height: number, status: unknown) {
    const a = fake((method, params) => {
      if (method === "getEpochInfo") {
        expect(params[0]).toMatchObject({ commitment: "finalized" });
        return epoch(height);
      }
      if (method === "getSignatureStatuses") {
        expect(params[1]).toEqual({ searchTransactionHistory: true });
        return { ...ctx, value: [status] };
      }
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [a.url], ...options, commitment: "confirmed" });
    const got = await chain.fate({ signature: "S", lastValidBlockHeight: 50 });
    // The height is read before the status: a landing before the height would show in the status read after it.
    expect(a.calls.map((c) => c.method)).toEqual(["getEpochInfo", "getSignatureStatuses"]);
    return got;
  }
  const st = (confirmationStatus: string, err: unknown = null) => ({
    slot: 1,
    confirmations: 1,
    err,
    confirmationStatus,
  });
  const failure = { InstructionError: [0, { Custom: 1 }] };

  test("fate: confirmed or finalized successes are confirmed, failures failed", async () => {
    expect(await fate(10, st("confirmed"))).toBe("confirmed");
    expect(await fate(60, st("finalized"))).toBe("confirmed");
    expect(await fate(10, st("confirmed", failure))).toBe("failed");
    expect(await fate(60, st("finalized", failure))).toBe("failed");
  });

  test("fate: expired only when nowhere and the finalized height is past the last valid one", async () => {
    expect(await fate(51, null)).toBe("expired");
    expect(await fate(50, null)).toBe("pending");
    expect(await fate(10, null)).toBe("pending");
  });

  test("fate: a status read from a view older than the height's slot never makes it expired", async () => {
    // One node behind a load balancer answers the height at finalized slot 100, a lagging one the status at slot 95.
    const lagging = fake((method) => {
      if (method === "getEpochInfo") return epoch(60, 100);
      if (method === "getSignatureStatuses") return { context: { slot: 95 }, value: [null] };
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [lagging.url], ...options });
    expect(await chain.fate({ signature: "S", lastValidBlockHeight: 50 })).toBe("pending");
    const current = fake((method) => {
      if (method === "getEpochInfo") return epoch(60, 100);
      if (method === "getSignatureStatuses") return { context: { slot: 100 }, value: [null] };
      throw new Error(`unexpected ${method}`);
    });
    expect(
      await new RpcChain({ endpoints: [current.url], ...options }).fate({ signature: "S", lastValidBlockHeight: 50 }),
    ).toBe("expired");
  });

  test("fate: both reads come from one endpoint, retried together on the next", async () => {
    // The first endpoint is past the last valid height, then fails the status read; the second, lagging, is not past
    // it. Its height must not be combined with the first's: pending, not expired.
    const ahead = fake((method) => {
      if (method === "getEpochInfo") return epoch(60, 100);
      throw new Error("down");
    });
    const behind = fake((method) => {
      if (method === "getEpochInfo") return epoch(40, 90);
      if (method === "getSignatureStatuses") return { context: { slot: 90 }, value: [null] };
      throw new Error(`unexpected ${method}`);
    });
    const chain = new RpcChain({ endpoints: [ahead.url, behind.url], ...options });
    expect(await chain.fate({ signature: "S", lastValidBlockHeight: 50 })).toBe("pending");
    expect(behind.calls.map((c) => c.method)).toEqual(["getEpochInfo", "getSignatureStatuses"]);
  });

  test("fate: a processed status is pending, success or failure, even past the last valid height", async () => {
    expect(await fate(10, st("processed"))).toBe("pending");
    expect(await fate(60, st("processed"))).toBe("pending");
    expect(await fate(60, st("processed", failure))).toBe("pending");
  });
});

describe("LiteSvmChain", () => {
  const setup = () => {
    const chain = new LiteSvmChain(new LiteSVM());
    const from = Keypair.generate();
    chain.airdrop(from.publicKey, 1);
    const to = Keypair.generate().publicKey;
    const transfer = SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: 1_000_000 });
    const balance = async () => (await chain.accounts([to]))[0]?.lamports ?? 0;
    return { chain, from, to, transfer, balance };
  };

  test("prepared, nothing moves; broadcast once, it lands once however often it is broadcast", async () => {
    const { chain, from, transfer, balance } = setup();
    const tx = await chain.prepare([transfer], [from]);
    expect(await chain.fate(tx)).toBe("pending");
    expect(await balance()).toBe(0);
    await chain.broadcast(tx);
    await chain.broadcast(tx);
    expect(await chain.fate(tx)).toBe("confirmed");
    expect(await balance()).toBe(1_000_000);
  });

  test("a prepared transaction never broadcast expires after its last valid height, and cannot land then", async () => {
    const { chain, from, transfer, balance } = setup();
    const tx = await chain.prepare([transfer], [from]);
    chain.advanceBlocks(BLOCKHASH_VALID_BLOCKS);
    expect(await chain.fate(tx)).toBe("pending");
    chain.advanceBlocks(1);
    expect(await chain.fate(tx)).toBe("expired");
    await expect(chain.broadcast(tx)).rejects.toBeInstanceOf(TransactionNotLanded);
    expect(await balance()).toBe(0);
  });

  test("prepare refuses what would fail; one that fails on broadcast is failed", async () => {
    const { chain, from, to } = setup();
    const tooMuch = SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports: 2 * LAMPORTS_PER_SOL,
    });
    await expect(chain.prepare([tooMuch], [from])).rejects.toBeInstanceOf(ProgramError);
    const half = SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: LAMPORTS_PER_SOL / 2 });
    const a = await chain.prepare([half], [from]);
    const b = await chain.prepare(
      [SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: LAMPORTS_PER_SOL / 2 + 1 })],
      [from],
    );
    await chain.broadcast(a);
    await expect(chain.broadcast(b)).rejects.toBeInstanceOf(ProgramError);
    expect(await chain.fate(b)).toBe("failed");
  });
});
