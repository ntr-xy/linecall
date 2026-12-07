// The one interface every off-chain service uses to reach the chain, and its RPC implementation.
//
// RpcChain spreads calls over several endpoints (public devnet drops connections and rate-limits: FINDINGS S3/S6):
// every call has a timeout and a bounded number of attempts, rotating through the endpoints with backoff, and sticks
// to the last endpoint that answered. Sending simulates first (so a program error comes back decoded, with logs,
// before anything is broadcast), then broadcasts and rebroadcasts the same signed bytes until the transaction is
// confirmed or its blockhash expires; an expired transaction can never land, so it is rebuilt with a fresh blockhash
// a bounded number of times before the caller gets TransactionNotLanded. A send with a deadline (the end of the phase
// it targets) never outlives it: no attempt, broadcast or retry starts after it. The same steps are offered one at a
// time (PreparedSends, prepared.ts) to callers that must record a transaction before it is broadcast.

import {
  Connection,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  TransactionMessage,
  VersionedTransaction,
  type AccountInfo,
  type Commitment,
  type GetProgramAccountsFilter,
  type Signer,
  type TransactionInstruction,
} from "@solana/web3.js";
import { base58 } from "@scure/base";
import { DeadlineReached, RpcUnavailable, TransactionNotLanded, transactionError } from "./errors";
import type { PreparedSends, PreparedTransaction, TransactionFate } from "./prepared";
import {
  recordedTransactionFromJson,
  SignaturesJson,
  type ChainHistory,
  type HistoryPage,
  type RecordedTransaction,
  type SignatureInfo,
} from "./history";

export type AccountData = Pick<AccountInfo<Buffer>, "data" | "owner" | "lamports" | "executable">;

export type SendOptions = {
  /**
   * Chain time (unix seconds) the send never outlives, typically the end of the phase the transaction targets: no
   * attempt, broadcast or RPC retry starts at or after it, and the send then throws DeadlineReached (re-read the chain
   * to learn whether the transaction landed before it).
   */
  deadline?: number;
};

/**
 * What reading accounts needs, and nothing else: a Chain is one, and so is a browser's web3 Connection through
 * `connectionReader`, so balance reads (`tokenBalance`, `outcomeHolding`) are shared with clients that send through a
 * wallet instead of a Chain.
 */
export type AccountReader = Pick<Chain, "accounts">;

/** An AccountReader over a web3 Connection, at `commitment`: one request, so at most 100 addresses (the RPC's limit). */
export const connectionReader = (connection: Connection, commitment: Commitment = "confirmed"): AccountReader => ({
  accounts: (addresses) => connection.getMultipleAccountsInfo([...addresses], commitment),
});

export interface Chain {
  /** Accounts at `addresses`, in order; null where none exists. */
  accounts(addresses: readonly PublicKey[]): Promise<(AccountData | null)[]>;
  /**
   * The first `length` bytes of the data of each account at `addresses` (fewer where an account is shorter; the rest
   * is never transferred), in order; null where none exists. For a header of a large account, such as a program's
   * ProgramData (the program's whole binary).
   */
  accountHeads(addresses: readonly PublicKey[], length: number): Promise<(AccountData | null)[]>;
  /** Accounts of `programId` matching every filter. */
  programAccounts(
    programId: PublicKey,
    filters: GetProgramAccountsFilter[],
  ): Promise<{ address: PublicKey; account: AccountData }[]>;
  /** Chain time as programs see it (`Clock::unix_timestamp`), unix seconds. */
  now(): Promise<number>;
  /**
   * Signs with `signers` (the first pays the fee), sends and waits for confirmation; returns the signature.
   * Throws ProgramError, TransactionRejected, TransactionNotLanded, DeadlineReached or RpcUnavailable (errors.ts).
   */
  send(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
    options?: SendOptions,
  ): Promise<string>;
  /**
   * Whether the transaction with this signature executed successfully and is confirmed (searching the status
   * history): how to learn the fate of a send that ended in DeadlineReached or an RPC failure.
   */
  signatureLanded(signature: string): Promise<boolean>;
}

/** The owner of every sysvar account. */
export const SYSVAR_OWNER = new PublicKey("Sysvar1111111111111111111111111111111111111");

/**
 * The Clock sysvar's `unix_timestamp`: the chain time of the slot the account was read at (Clock: slot u64,
 * epoch_start_timestamp i64, epoch u64, leader_schedule_epoch u64, unix_timestamp i64).
 */
export function clockUnixTimestamp(clock: AccountData): number {
  if (!clock.owner.equals(SYSVAR_OWNER) || clock.data.length < 40) throw new Error("not the Clock sysvar");
  return Number(clock.data.readBigInt64LE(32));
}

/** Solana devnet's genesis hash (RpcChain.checkCluster). */
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

/** Endpoints from `SOLANA_RPC` (comma-separated), else public devnet. */
export function endpointsFromEnv(env: Record<string, string | undefined> = process.env): string[] {
  const list = (env.SOLANA_RPC ?? "https://api.devnet.solana.com")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error("SOLANA_RPC names no endpoint");
  return list;
}

export type RpcChainOptions = {
  /** Tried in order; the last one that answered is tried first. */
  endpoints: readonly string[];
  /** Per request. Default 15 s. */
  requestTimeoutMs?: number;
  /** Per call, across endpoints. Default 6. */
  attempts?: number;
  /** First backoff between attempts; doubles up to 8 s (public devnet answers 429 for seconds at a time). Default 500 ms. */
  backoffMs?: number;
  /** Fresh blockhashes per send before giving up with TransactionNotLanded. Default 3. */
  sendAttempts?: number;
  /** Re-reads the chain clock after this long. Default 20 s. */
  clockRefreshMs?: number;
  /** Between status polls while confirming. Default 1 s. */
  pollMs?: number;
  commitment?: Commitment;
  log?: (line: string) => void;
  /** The local clock, epoch ms (tests). Default Date.now. */
  clock?: () => number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class RpcChain implements Chain, ChainHistory, PreparedSends {
  readonly #connections: { url: string; connection: Connection }[];
  readonly #timeoutMs: number;
  readonly #attempts: number;
  readonly #backoffMs: number;
  readonly #sendAttempts: number;
  readonly #clockRefreshMs: number;
  readonly #pollMs: number;
  readonly #commitment: Commitment;
  readonly #log: (line: string) => void;
  readonly #localMs: () => number;
  #preferred = 0;
  #clock: { chainSecs: number; atMs: number } | undefined;

  constructor(options: RpcChainOptions) {
    if (options.endpoints.length === 0) throw new Error("RpcChain needs at least one endpoint");
    const timeout = options.requestTimeoutMs ?? 15_000;
    this.#timeoutMs = timeout;
    this.#commitment = options.commitment ?? "confirmed";
    this.#connections = options.endpoints.map((url) => ({
      url,
      connection: new Connection(url, {
        commitment: this.#commitment,
        // Retries are ours (bounded, with failover), not web3.js's unbounded 429 loop.
        disableRetryOnRateLimit: true,
        fetch: ((input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(timeout) })) as typeof fetch,
      }),
    }));
    this.#attempts = options.attempts ?? 6;
    this.#backoffMs = options.backoffMs ?? 500;
    this.#sendAttempts = options.sendAttempts ?? 3;
    this.#clockRefreshMs = options.clockRefreshMs ?? 20_000;
    this.#pollMs = options.pollMs ?? 1_000;
    this.#log = options.log ?? (() => {});
    this.#localMs = options.clock ?? Date.now;
  }

  /**
   * Refuses (throws) unless every endpoint serves the cluster with this genesis hash: an endpoint of another cluster
   * would answer every read plausibly and wrongly. Run it once at startup.
   */
  async checkCluster(genesisHash: string): Promise<void> {
    for (const { url, connection } of this.#connections) {
      let got: string | undefined;
      let last: unknown;
      for (let attempt = 0; attempt < this.#attempts && got === undefined; attempt++) {
        try {
          got = await connection.getGenesisHash();
        } catch (e) {
          last = e;
          if (attempt + 1 < this.#attempts) await sleep(Math.min(this.#backoffMs * 2 ** attempt, 8_000));
        }
      }
      const host = new URL(url).host;
      if (got === undefined) throw new RpcUnavailable(`${host}: could not read its genesis hash: ${message(last)}`);
      if (got !== genesisHash) throw new Error(`${host} serves genesis ${got}, not the expected ${genesisHash}`);
    }
  }

  /** One RPC call with bounded retries and failover; no retry starts at or after `deadlineMs` (local epoch ms). */
  call<T>(what: string, fn: (c: Connection) => Promise<T>, deadlineMs = Infinity): Promise<T> {
    return this.#attempt(what, (endpoint) => fn(endpoint.connection), deadlineMs);
  }

  /**
   * One JSON-RPC request, with `call`'s retries and failover; the result is checked by `parse`. A JSON-RPC error is
   * retried like a transport error (on another endpoint), and is the error if every attempt fails.
   */
  rpc<T>(method: string, params: unknown[], parse: (result: unknown) => T): Promise<T> {
    return this.#attempt(method, async ({ url }) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
      if (body.error) throw new Error(`${method}: ${body.error.code} ${body.error.message}`);
      if (!("result" in body)) throw new Error(`${method}: no result`);
      return parse(body.result);
    });
  }

  async #attempt<T>(
    what: string,
    fn: (endpoint: { url: string; connection: Connection }) => Promise<T>,
    deadlineMs = Infinity,
  ): Promise<T> {
    let last: unknown;
    const n = this.#connections.length;
    for (let attempt = 0; attempt < this.#attempts; attempt++) {
      if (attempt > 0 && this.#localMs() >= deadlineMs) break;
      const i = (this.#preferred + attempt) % n;
      const endpoint = this.#connections[i]!;
      const { url } = endpoint;
      try {
        const result = await fn(endpoint);
        this.#preferred = i;
        return result;
      } catch (e) {
        last = e;
        this.#log(
          `rpc ${what} via ${new URL(url).host} failed (attempt ${attempt + 1}/${this.#attempts}): ${message(e)}`,
        );
        if (attempt + 1 < this.#attempts) await sleep(Math.min(this.#backoffMs * 2 ** attempt, 8_000));
      }
    }
    throw new RpcUnavailable(`${what}: no endpoint answered: ${message(last)}`);
  }

  async accounts(addresses: readonly PublicKey[]): Promise<(AccountData | null)[]> {
    const out: (AccountData | null)[] = [];
    // getMultipleAccounts takes at most 100 keys.
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      out.push(...(await this.call("getMultipleAccountsInfo", (c) => c.getMultipleAccountsInfo([...chunk]))));
    }
    return out;
  }

  async accountHeads(addresses: readonly PublicKey[], length: number): Promise<(AccountData | null)[]> {
    const out: (AccountData | null)[] = [];
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      out.push(
        ...(await this.call("getMultipleAccountsInfo(dataSlice)", (c) =>
          c.getMultipleAccountsInfo([...chunk], { dataSlice: { offset: 0, length } }),
        )),
      );
    }
    return out;
  }

  async programAccounts(programId: PublicKey, filters: GetProgramAccountsFilter[]) {
    const found = await this.call("getProgramAccounts", (c) => c.getProgramAccounts(programId, { filters }));
    return found.map(({ pubkey, account }) => ({ address: pubkey, account }));
  }

  /** The Clock sysvar's unix_timestamp as last read, plus the local time elapsed since (re-read every clockRefreshMs). */
  async now(): Promise<number> {
    if (!this.#clock || this.#localMs() - this.#clock.atMs > this.#clockRefreshMs) {
      const info = await this.call("getAccountInfo(clock)", (c) => c.getAccountInfo(SYSVAR_CLOCK_PUBKEY));
      if (!info) throw new Error("the Clock sysvar is missing");
      this.#clock = { chainSecs: clockUnixTimestamp(info), atMs: this.#localMs() };
    }
    return this.#clock.chainSecs + Math.floor((this.#localMs() - this.#clock.atMs) / 1000);
  }

  /** ChainHistory: always at finalized, whatever this chain's commitment. */
  signaturesFor(address: PublicKey, page: HistoryPage): Promise<SignatureInfo[]> {
    const config = {
      commitment: "finalized",
      limit: page.limit,
      ...(page.before === undefined ? {} : { before: page.before }),
      ...(page.until === undefined ? {} : { until: page.until }),
    };
    return this.rpc("getSignaturesForAddress", [address.toBase58(), config], (r) =>
      SignaturesJson.parse(r).map((s) => ({
        signature: s.signature,
        slot: s.slot,
        blockTime: s.blockTime ?? null,
        failed: s.err != null,
      })),
    );
  }

  /** ChainHistory: the JSON encoding, which records the inner instructions' stack heights. */
  async fetchTransaction(signature: string): Promise<RecordedTransaction | null> {
    const tx = await this.rpc(
      "getTransaction",
      [signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }],
      (r) => (r === null ? null : recordedTransactionFromJson(r)),
    );
    if (tx !== null && tx.signature !== signature) throw new Error(`asked for ${signature}, served ${tx.signature}`);
    return tx;
  }

  async signatureLanded(signature: string): Promise<boolean> {
    const { value } = await this.call("getSignatureStatuses", (c) =>
      c.getSignatureStatuses([signature], { searchTransactionHistory: true }),
    );
    const status = value[0];
    return (
      !!status &&
      !status.err &&
      (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")
    );
  }

  async send(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
    options: SendOptions = {},
  ): Promise<string> {
    // The chain deadline as local time, from one clock reading.
    const deadlineMs =
      options.deadline === undefined ? Infinity : this.#localMs() + (options.deadline - (await this.now())) * 1000;
    const sent = { signature: null as string | null };
    try {
      return await this.#send(instructions, signers, deadlineMs, sent);
    } catch (e) {
      // An RPC call cut short by the deadline is the deadline.
      if (e instanceof RpcUnavailable && this.#localMs() >= deadlineMs) throw new DeadlineReached(sent.signature);
      throw e;
    }
  }

  async #send(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
    deadlineMs: number,
    sent: { signature: string | null },
  ): Promise<string> {
    for (let attempt = 0; attempt < this.#sendAttempts; attempt++) {
      if (this.#localMs() >= deadlineMs) throw new DeadlineReached(sent.signature);
      const tx = await this.#prepare(instructions, signers, deadlineMs);
      if (!tx) continue;
      if (this.#localMs() >= deadlineMs) throw new DeadlineReached(sent.signature);
      sent.signature = tx.signature;
      if (await this.#broadcastUntilSettled(tx.bytes, tx.signature, tx.lastValidBlockHeight, deadlineMs))
        return tx.signature;
      this.#log(`send: ${tx.signature} expired without landing (attempt ${attempt + 1}/${this.#sendAttempts})`);
    }
    throw new TransactionNotLanded(sent.signature ?? "(none sent)");
  }

  /** Built with a fresh blockhash, signed and simulated; null if the simulating node had not seen the blockhash yet. */
  async #prepare(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
    deadlineMs: number,
  ): Promise<PreparedTransaction | null> {
    const { blockhash, lastValidBlockHeight } = await this.call(
      "getLatestBlockhash",
      (c) => c.getLatestBlockhash(this.#commitment),
      deadlineMs,
    );
    const tx = new VersionedTransaction(
      new TransactionMessage({
        payerKey: signers[0].publicKey,
        recentBlockhash: blockhash,
        instructions: [...instructions],
      }).compileToV0Message(),
    );
    tx.sign([...signers]);
    const sim = await this.call(
      "simulateTransaction",
      (c) => c.simulateTransaction(tx, { sigVerify: false, commitment: this.#commitment }),
      deadlineMs,
    );
    if (sim.value.err === "BlockhashNotFound") {
      this.#log(`send: the simulating node has not seen blockhash ${blockhash} yet; retrying`);
      return null;
    }
    if (sim.value.err) throw transactionError(sim.value.err, sim.value.logs ?? []);
    return { signature: base58.encode(tx.signatures[0]!), bytes: tx.serialize(), lastValidBlockHeight };
  }

  /** PreparedSends: a fresh blockhash at most `sendAttempts` times (a node that has not seen it yet asks again). */
  async prepare(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
  ): Promise<PreparedTransaction> {
    for (let attempt = 0; attempt < this.#sendAttempts; attempt++) {
      const tx = await this.#prepare(instructions, signers, Infinity);
      if (tx) return tx;
    }
    throw new RpcUnavailable("prepare: no simulating node had seen a fresh blockhash");
  }

  async broadcast(tx: PreparedTransaction): Promise<void> {
    if (!(await this.#broadcastUntilSettled(tx.bytes, tx.signature, tx.lastValidBlockHeight, Infinity)))
      throw new TransactionNotLanded(tx.signature);
  }

  /**
   * PreparedSends. Both reads go to one endpoint (a call that fails on either is retried, both reads, on the next): the
   * finalized block height with the slot it was read at (getEpochInfo), then the status (searching the history). Once
   * the finalized chain is past the last valid height, a landing could only be in a finalized block, which a status
   * read of a view at least as new as that slot would show; a status answered from an older view (a lagging node behind
   * a load balancer) cannot rule it out, so the fate stays pending. Executed outcomes count only at confirmed commitment
   * or better: a processed status (success or failure) may be on a fork that is dropped, and the same bytes could then
   * execute differently elsewhere.
   */
  fate(tx: Pick<PreparedTransaction, "signature" | "lastValidBlockHeight">): Promise<TransactionFate> {
    return this.#attempt("fate", async ({ connection: c }) => {
      const finalized = await c.getEpochInfo("finalized");
      if (finalized.blockHeight === undefined) throw new Error("getEpochInfo answered no block height");
      const { context, value } = await c.getSignatureStatuses([tx.signature], { searchTransactionHistory: true });
      const status = value[0];
      if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized"))
        return status.err ? "failed" : "confirmed";
      if (status || context.slot < finalized.absoluteSlot) return "pending";
      return finalized.blockHeight > tx.lastValidBlockHeight ? "expired" : "pending";
    });
  }

  /**
   * True once confirmed; false once the blockhash has expired with the transaction nowhere (after a last look
   * through the status history). Throws DeadlineReached when `deadlineMs` passes first.
   */
  async #broadcastUntilSettled(
    raw: Uint8Array,
    signature: string,
    lastValidBlockHeight: number,
    deadlineMs: number,
  ): Promise<boolean> {
    let lastBroadcast = -Infinity;
    for (;;) {
      if (this.#localMs() >= deadlineMs) throw new DeadlineReached(signature);
      if (this.#localMs() - lastBroadcast >= 2_000) {
        lastBroadcast = this.#localMs();
        await this.call(
          "sendRawTransaction",
          (c) => c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }),
          deadlineMs,
        )
          // Losing a broadcast is not losing the transaction: the status poll below decides.
          .catch((e) => this.#log(`send: broadcast of ${signature} failed: ${message(e)}`));
      }
      if (await this.#confirmed(signature, false, deadlineMs)) return true;
      const height = await this.call("getBlockHeight", (c) => c.getBlockHeight(this.#commitment), deadlineMs);
      if (height > lastValidBlockHeight) return this.#confirmed(signature, true, deadlineMs);
      await sleep(this.#pollMs);
    }
  }

  /**
   * True if the transaction is confirmed or finalized ("processed" is not: it may still be dropped); throws the
   * decoded error if it executed and failed; false otherwise.
   */
  async #confirmed(signature: string, searchTransactionHistory: boolean, deadlineMs: number): Promise<boolean> {
    const { value } = await this.call(
      "getSignatureStatuses",
      (c) => c.getSignatureStatuses([signature], { searchTransactionHistory }),
      deadlineMs,
    );
    const status = value[0];
    if (!status) return false;
    if (status.err) {
      const logs = await this.call(
        "getTransaction",
        (c) => c.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }),
        deadlineMs,
      ).then(
        (t) => t?.meta?.logMessages ?? [],
        () => [],
      );
      throw transactionError(status.err, logs);
    }
    return status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized";
  }
}

/** A finished transaction's explorer link. */
export const explorerTx = (signature: string, cluster = "devnet") =>
  `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;

export const explorerAddress = (address: PublicKey | string, cluster = "devnet") =>
  `https://explorer.solana.com/address/${address.toString()}?cluster=${cluster}`;
