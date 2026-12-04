// The one interface every off-chain service uses to reach the chain, and its RPC implementation.
//
// RpcChain spreads calls over several endpoints (public devnet drops connections and rate-limits: FINDINGS S3/S6):
// every call has a timeout and a bounded number of attempts, rotating through the endpoints with backoff, and sticks
// to the last endpoint that answered. Sending simulates first (so a program error comes back decoded, with logs,
// before anything is broadcast), then broadcasts and rebroadcasts the same signed bytes until the transaction is
// confirmed or its blockhash expires; an expired transaction can never land, so it is rebuilt with a fresh blockhash
// a bounded number of times before the caller gets TransactionNotLanded.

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
import { RpcUnavailable, TransactionNotLanded, transactionError } from "./errors";

export type AccountData = Pick<AccountInfo<Buffer>, "data" | "owner" | "lamports" | "executable">;

export interface Chain {
  /** Accounts at `addresses`, in order; null where none exists. */
  accounts(addresses: readonly PublicKey[]): Promise<(AccountData | null)[]>;
  /** Accounts of `programId` matching every filter. */
  programAccounts(
    programId: PublicKey,
    filters: GetProgramAccountsFilter[],
  ): Promise<{ address: PublicKey; account: AccountData }[]>;
  /** Chain time as programs see it (`Clock::unix_timestamp`), unix seconds. */
  now(): Promise<number>;
  /**
   * Signs with `signers` (the first pays the fee), sends and waits for confirmation; returns the signature.
   * Throws ProgramError, TransactionRejected, TransactionNotLanded or RpcUnavailable (errors.ts).
   */
  send(instructions: readonly TransactionInstruction[], signers: readonly [Signer, ...Signer[]]): Promise<string>;
}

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
  commitment?: Commitment;
  log?: (line: string) => void;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class RpcChain implements Chain {
  readonly #connections: { url: string; connection: Connection }[];
  readonly #attempts: number;
  readonly #backoffMs: number;
  readonly #sendAttempts: number;
  readonly #clockRefreshMs: number;
  readonly #commitment: Commitment;
  readonly #log: (line: string) => void;
  #preferred = 0;
  #clock: { chainSecs: number; atMs: number } | undefined;

  constructor(options: RpcChainOptions) {
    if (options.endpoints.length === 0) throw new Error("RpcChain needs at least one endpoint");
    const timeout = options.requestTimeoutMs ?? 15_000;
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
    this.#log = options.log ?? (() => {});
  }

  /** One RPC call with bounded retries and failover. */
  async call<T>(what: string, fn: (c: Connection) => Promise<T>): Promise<T> {
    let last: unknown;
    const n = this.#connections.length;
    for (let attempt = 0; attempt < this.#attempts; attempt++) {
      const i = (this.#preferred + attempt) % n;
      const { url, connection } = this.#connections[i]!;
      try {
        const result = await fn(connection);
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
    throw new RpcUnavailable(`${what}: no endpoint answered in ${this.#attempts} attempts: ${message(last)}`);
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

  async programAccounts(programId: PublicKey, filters: GetProgramAccountsFilter[]) {
    const found = await this.call("getProgramAccounts", (c) => c.getProgramAccounts(programId, { filters }));
    return found.map(({ pubkey, account }) => ({ address: pubkey, account }));
  }

  async now(): Promise<number> {
    const at = Date.now();
    if (!this.#clock || at - this.#clock.atMs > this.#clockRefreshMs) {
      const info = await this.call("getAccountInfo(clock)", (c) => c.getAccountInfo(SYSVAR_CLOCK_PUBKEY));
      if (!info) throw new Error("the Clock sysvar is missing");
      // Clock: slot u64, epoch_start_timestamp i64, epoch u64, leader_schedule_epoch u64, unix_timestamp i64.
      this.#clock = { chainSecs: Number(info.data.readBigInt64LE(32)), atMs: Date.now() };
    }
    return this.#clock.chainSecs + Math.floor((Date.now() - this.#clock.atMs) / 1000);
  }

  async send(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
  ): Promise<string> {
    let signature = "";
    for (let attempt = 0; attempt < this.#sendAttempts; attempt++) {
      const { blockhash, lastValidBlockHeight } = await this.call("getLatestBlockhash", (c) =>
        c.getLatestBlockhash(this.#commitment),
      );
      const tx = new VersionedTransaction(
        new TransactionMessage({
          payerKey: signers[0].publicKey,
          recentBlockhash: blockhash,
          instructions: [...instructions],
        }).compileToV0Message(),
      );
      tx.sign([...signers]);
      signature = base58.encode(tx.signatures[0]!);

      const sim = await this.call("simulateTransaction", (c) =>
        c.simulateTransaction(tx, { sigVerify: false, commitment: this.#commitment }),
      );
      if (sim.value.err === "BlockhashNotFound") {
        this.#log(`send: the simulating node has not seen blockhash ${blockhash} yet; retrying`);
        continue;
      }
      if (sim.value.err) throw transactionError(sim.value.err, instructions, sim.value.logs ?? []);

      if (await this.#broadcastUntilSettled(tx.serialize(), signature, lastValidBlockHeight, instructions))
        return signature;
      this.#log(`send: ${signature} expired without landing (attempt ${attempt + 1}/${this.#sendAttempts})`);
    }
    throw new TransactionNotLanded(signature);
  }

  /** True once confirmed; false once the blockhash has expired with the transaction nowhere. */
  async #broadcastUntilSettled(
    raw: Uint8Array,
    signature: string,
    lastValidBlockHeight: number,
    instructions: readonly TransactionInstruction[],
  ): Promise<boolean> {
    let lastBroadcast = 0;
    for (;;) {
      if (Date.now() - lastBroadcast >= 2_000) {
        lastBroadcast = Date.now();
        await this.call("sendRawTransaction", (c) => c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }))
          // Losing a broadcast is not losing the transaction: the status poll below decides.
          .catch((e) => this.#log(`send: broadcast of ${signature} failed: ${message(e)}`));
      }
      const settled = await this.#status(signature, instructions);
      if (settled) return true;
      const height = await this.call("getBlockHeight", (c) => c.getBlockHeight(this.#commitment));
      if (height > lastValidBlockHeight) return this.#status(signature, instructions, true);
      await sleep(1_000);
    }
  }

  /** True if confirmed; throws the decoded error if it executed and failed; false if not (yet) seen. */
  async #status(signature: string, instructions: readonly TransactionInstruction[], history = false) {
    const { value } = await this.call("getSignatureStatuses", (c) =>
      c.getSignatureStatuses([signature], { searchTransactionHistory: history }),
    );
    const status = value[0];
    if (!status) return false;
    if (status.err) {
      const logs = await this.call("getTransaction", (c) =>
        c.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }),
      ).then(
        (t) => t?.meta?.logMessages ?? [],
        () => [],
      );
      throw transactionError(status.err, instructions, logs);
    }
    return status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized";
  }
}

/** A finished transaction's explorer link. */
export const explorerTx = (signature: string, cluster = "devnet") =>
  `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;

export const explorerAddress = (address: PublicKey | string, cluster = "devnet") =>
  `https://explorer.solana.com/address/${address.toString()}?cluster=${cluster}`;
