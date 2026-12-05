// RpcHistory against a local JSON-RPC server serving a real transaction (from LiteSVM) in getTransaction's JSON
// encoding: the parsed transaction reads to exactly what the recorded one does (events, per-instruction flows and the
// inner instructions' stack heights included), listings keep their order and failure flags, and a JSON-RPC error is
// an error, never an empty history.

import { RpcChain } from "@parallax/chain";
import { ComputeBudgetProgram, PublicKey } from "@solana/web3.js";
import { afterAll, expect, test } from "bun:test";
import { RpcHistory, type IndexedTransaction } from "../src/history";
import { readTransaction } from "../src/indexer";
import { swapIx, USDC, window, world } from "./world";

/** `tx` as getTransaction serves it with `encoding: "json"`. */
function rpcJson(tx: IndexedTransaction) {
  const keys = (list: readonly PublicKey[]) => list.map((k) => k.toBase58());
  return {
    slot: tx.slot,
    blockTime: tx.blockTime,
    version: 0,
    transaction: {
      signatures: [tx.signature],
      message: {
        accountKeys: keys(tx.transaction.message.staticAccountKeys),
        header: { numRequiredSignatures: 2, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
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
      preTokenBalances: [],
      postTokenBalances: [],
    },
  };
}

const servers: { stop(): void }[] = [];
afterAll(() => servers.forEach((s) => s.stop()));

test("RpcHistory parses a served transaction to what the indexer reads from the recorded one", async () => {
  const w = await world();
  const b = await w.round(window(6));
  const m = await w.market(b, 11n, 45n);
  const t = await w.trader([m.pmAmmMarket]);
  const signature = await w.chain.send(
    [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      await swapIx({ signer: t.publicKey, pmAmmMarket: m.pmAmmMarket, direction: "usdcToYes", amountIn: USDC }),
      await swapIx({ signer: t.publicKey, pmAmmMarket: m.pmAmmMarket, direction: "usdcToNo", amountIn: 2n * USDC }),
    ],
    [w.admin, t],
  );
  const recorded = (await w.history.transaction(signature))!;
  const listed = await w.history.signatures(m.pmAmmMarket, { limit: 10 });
  const requests: { method: string; params: unknown[] }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { id, method, params } = (await req.json()) as { id: unknown; method: string; params: unknown[] };
      requests.push({ method, params });
      const result =
        method === "getTransaction"
          ? params[0] === signature
            ? rpcJson(recorded)
            : null
          : method === "getSignaturesForAddress"
            ? listed.map((s) => ({
                signature: s.signature,
                slot: s.slot,
                err: s.failed ? { InstructionError: [0, "Custom"] } : null,
                memo: null,
                blockTime: null,
              }))
            : undefined;
      if (method === "getTransaction" && params[0] === "unserved-error")
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32009, message: "slot skipped" } });
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  servers.push(server);
  const history = new RpcHistory(new RpcChain({ endpoints: [`http://127.0.0.1:${server.port}`], attempts: 1 }));

  const served = (await history.transaction(signature))!;
  const ours = (x: string) => x === m.pmAmmMarket.toBase58();
  expect(readTransaction(served, ours)).toEqual(readTransaction(recorded, ours));
  expect(readTransaction(served, ours).flows.map((f) => f.instruction)).toEqual([1, 2]);
  expect(served.meta!.innerInstructions!.flatMap((i) => i.instructions.map((x) => x.stackHeight))).toEqual(
    recorded.meta!.innerInstructions!.flatMap((i) => i.instructions.map((x) => x.stackHeight)),
  );
  expect(requests.at(-1)!.params[1]).toEqual({
    encoding: "json",
    commitment: "finalized",
    maxSupportedTransactionVersion: 0,
  });

  expect(await history.signatures(m.pmAmmMarket, { limit: 10 })).toEqual(listed);
  expect((requests.at(-1)!.params[1] as { commitment: string }).commitment).toBe("finalized");
  expect(await history.transaction("unknown")).toBeNull();
  await expect(history.transaction("unserved-error")).rejects.toThrow(/slot skipped/);
}, 120_000);
