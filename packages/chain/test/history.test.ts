// Finalized history (ChainHistory): LiteSvmChain serves what it executed, in order, paged like getSignaturesForAddress,
// failed transactions flagged, inner instructions with their stack heights; RpcChain reads the same over JSON-RPC at
// finalized, so a served transaction is the recorded one.

import { Keypair } from "@solana/web3.js";
import { afterAll, describe, expect, test } from "bun:test";
import {
  ORACLE_PROGRAM_ID,
  oracleIx,
  recordedTransactionFromJson,
  recordedTransactionToJson,
  RpcChain,
  RpcUnavailable,
  type RecordedTransaction,
} from "../src";
import { OracleEnv } from "../src/testing";

/** `tx` as getTransaction serves it with `encoding: "json"`. */
function rpcJson(tx: RecordedTransaction) {
  return {
    slot: tx.slot,
    blockTime: tx.blockTime,
    version: 0,
    transaction: {
      signatures: [tx.signature],
      message: {
        accountKeys: tx.transaction.message.staticAccountKeys.map((k) => k.toBase58()),
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
        recentBlockhash: "11111111111111111111111111111111",
        instructions: tx.transaction.message.instructions.map((i) => ({ ...i, stackHeight: null })),
        addressTableLookups: [],
      },
    },
    meta: {
      err: tx.meta!.err,
      fee: 5000,
      innerInstructions: tx.meta!.innerInstructions,
      loadedAddresses: { writable: [], readonly: [] },
      logMessages: [],
    },
  };
}

const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => servers.forEach((s) => s.stop(true)));

describe("history", async () => {
  const env = await OracleEnv.create();
  const { chain, admin } = env;
  const stranger = Keypair.generate();
  chain.airdrop(stranger.publicKey, 1);
  const propose = () => oracleIx.proposeAuthority({ authority: admin.publicKey, newAuthority: stranger.publicKey });
  const ok1 = await chain.send([await propose()], [admin]);
  const failed = await chain.submit(
    [await propose(), await oracleIx.updateConfig({ authority: stranger.publicKey, params: env.params })],
    [admin, stranger],
  );
  const ok2 = await chain.send([await propose()], [admin]);

  test("LiteSvmChain lists newest first, pages, and flags failures", async () => {
    const all = await chain.signaturesFor(ORACLE_PROGRAM_ID, { limit: 1000 });
    expect(all.slice(0, 3).map((s) => [s.signature, s.failed])).toEqual([
      [ok2, false],
      [failed, true],
      [ok1, false],
    ]);
    expect(all.map((s) => s.slot)).toEqual([...all.map((s) => s.slot)].sort((a, b) => b - a));
    expect((await chain.signaturesFor(ORACLE_PROGRAM_ID, { limit: 1, before: ok2 }))[0]!.signature).toBe(failed);
    expect((await chain.signaturesFor(ORACLE_PROGRAM_ID, { limit: 10, until: ok1 })).map((s) => s.signature)).toEqual([
      ok2,
      failed,
    ]);
    expect(all.every((s) => typeof s.blockTime === "number")).toBe(true);
    expect(await chain.fetchTransaction("nope")).toBeNull();
  });

  test("a recorded transaction survives its JSON form", async () => {
    for (const s of [ok1, failed, ok2]) {
      const tx = (await chain.fetchTransaction(s))!;
      expect(recordedTransactionFromJson(JSON.parse(JSON.stringify(recordedTransactionToJson(tx))))).toEqual(tx);
    }
  });

  test("records the inner instructions' stack heights", async () => {
    const tx = (await chain.fetchTransaction(ok1))!;
    const heights = tx.meta!.innerInstructions!.flatMap((i) => i.instructions.map((x) => x.stackHeight));
    // The oracle's event self-CPI, invoked by the top-level instruction.
    expect(heights).toEqual([2]);
    expect(tx.transaction.message.instructions).toHaveLength(1);
  });

  test("RpcChain reads the same over JSON-RPC, at finalized", async () => {
    const requests: { method: string; params: unknown[] }[] = [];
    const recorded = (await chain.fetchTransaction(ok1))!;
    const listed = await chain.signaturesFor(ORACLE_PROGRAM_ID, { limit: 3 });
    let errors = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const { id, method, params } = (await req.json()) as { id: unknown; method: string; params: unknown[] };
        requests.push({ method, params });
        if (params[0] === "erroring") {
          errors++;
          return Response.json({ jsonrpc: "2.0", id, error: { code: -32009, message: "slot skipped" } });
        }
        const result =
          method === "getTransaction"
            ? params[0] === ok1
              ? rpcJson(recorded)
              : null
            : listed.map((s) => ({
                signature: s.signature,
                slot: s.slot,
                blockTime: s.blockTime,
                err: s.failed ? { x: 1 } : null,
                memo: null,
              }));
        return Response.json({ jsonrpc: "2.0", id, result });
      },
    });
    servers.push(server);
    const rpc = new RpcChain({ endpoints: [`http://127.0.0.1:${server.port}`], attempts: 2, backoffMs: 1 });
    const served = (await rpc.fetchTransaction(ok1))!;
    expect(served.signature).toBe(ok1);
    expect(served.meta!.innerInstructions).toEqual(recorded.meta!.innerInstructions!);
    expect(served.transaction.message.instructions).toEqual(recorded.transaction.message.instructions);
    expect(requests.at(-1)!.params[1]).toEqual({
      encoding: "json",
      commitment: "finalized",
      maxSupportedTransactionVersion: 0,
    });
    expect(await rpc.signaturesFor(ORACLE_PROGRAM_ID, { limit: 3, until: ok1 })).toEqual(listed);
    expect(requests.at(-1)!.params).toEqual([
      ORACLE_PROGRAM_ID.toBase58(),
      { commitment: "finalized", limit: 3, until: ok1 },
    ]);
    expect(await rpc.fetchTransaction("unknown")).toBeNull();
    // A JSON-RPC error is retried, then is the error: never an empty answer.
    const err = await rpc.fetchTransaction("erroring").catch((e) => e);
    expect(err).toBeInstanceOf(RpcUnavailable);
    expect(String(err.message)).toContain("slot skipped");
    expect(errors).toBe(2);
  });
});
