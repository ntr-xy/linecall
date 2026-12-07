// The drip: what a new burner wallet needs to play, fee SOL and a play stake of collateral (mUSDC), in one transaction
// from a wallet of its own and that wallet's collateral account, its pool (architecture §12 "Drip"; DESIGN.md §7).
//
//   - 0.01 SOL and `collateral` mUSDC, once per wallet ever, only to a keypair's address (on the ed25519 curve) holding
//     under 0.005 SOL;
//   - at most `perClientPerHour` per client key (limits.ts: the peer, through trusted proxies only; IPv6 per /64), and
//     `perSitePerHour` per IPv6 /48 across its /64s;
//   - global budgets over any hour and any 24 hours, counted from the recorded sends, so a restart forgets nothing;
//   - never below the reserve: the wallet's balance, less every send still pending and this one (at their cost: the SOL
//     sent, the rent of the recipient's collateral account and the fee), must stay at or above it;
//   - never past the pool: the pool's balance, less the collateral of every send still pending and this one, must not
//     go below zero. SOL and collateral move in one transaction, so a wallet never gets one without the other.
//
// A send is recorded `pending`, with its signature and its blockhash's last valid height, in the same SQLite
// transaction that re-checks every limit and the reserve, before it is broadcast (PreparedSends). One process serves
// the drip of a database: it holds an exclusive lock on `<database>.drip-lock` while it lives (the OS releases it if
// the process dies), and a second one refuses to start. That lock is the one mechanism against a concurrent writer:
// the drip's own requests take turns, and the re-check and the record run synchronously on the process's one
// connection, so nothing can run between them. From then on only its fate changes its state: `landed` (confirmed),
// `failed` (executed and failed: only the fee was spent), `expired` (the finalized chain is past its last valid height
// and it is nowhere: it never will land). The reconciler asks the fate of every
// pending send at start and periodically, so a send broadcast just before a crash is found landed (or expired) after
// the restart. Pending and landed sends count against the wallet, the client and the budgets; failed and expired ones
// do not, and only they let a wallet ask again: a send whose fate is unknown is never repeated.
//
// The pool is ours to refill (from pm-AMM's devnet faucet, whose mint authority is not ours): the faucet's per-IP daily
// limit, met by a room of players on one network, is why the stake comes from here and not from the faucet.

import { Database } from "bun:sqlite";
import {
  COLLATERAL_DECIMALS,
  COLLATERAL_MINT,
  rentExemptMinimum,
  RpcUnavailable,
  tokenAmount,
  type Chain,
  type PreparedSends,
  type PreparedTransaction,
} from "@parallax/chain";
import {
  ACCOUNT_SIZE,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { RateLimit, siteKey, siteLike } from "./limits";
import type { Logger } from "./log";

/** The SOL one drip sends (architecture §12: 0.01 SOL). */
export const DRIP_LAMPORTS = 10_000_000;
/** Only wallets holding less than this (one that cannot pay fees yet). */
export const WALLET_BELOW_LAMPORTS = 5_000_000;
/** How long a request waits for its send to settle before answering `pending` (default of `waitMs`). */
export const DRIP_WAIT_MS = 20_000;
/** The fee of one drip transaction: one signature (the drip wallet's, which pays everything), no priority fee. */
export const DRIP_FEE_LAMPORTS = 5_000;
/** The collateral one drip sends by default (base units: 100 mUSDC). */
export const DRIP_COLLATERAL = 100_000_000n;

const HOUR = 3_600;
const DAY = 86_400;

export type DripLimits = {
  /** Global budget over any hour, lamports. */
  hourlyLamports: number;
  /** Global budget over any 24 hours, lamports. */
  dailyLamports: number;
  /** The drip wallet keeps at least this. */
  reserveLamports: number;
  perClientPerHour: number;
  /** Drips per IPv6 /48 (limits.ts `siteKey`) per hour, across its /64s. */
  perSitePerHour: number;
};

export type DripOptions = DripLimits & {
  /** Collateral (COLLATERAL_MINT base units) each drip sends from the pool. */
  collateral: bigint;
  /** Requests a client may make per minute, refused before anything is read (default 10; an IPv6 /48, 4 times that). */
  attemptsPerClientPerMinute?: number;
  /** How long a request waits for its send to settle before answering `pending` (default 20 s). */
  waitMs?: number;
  /** Requests waiting their turn (one prepares at a time) before more are refused as busy (default 16). */
  maxQueued?: number;
  /** Local time, unix seconds (tests). */
  clock?: () => number;
};

export type DripCode =
  | "dripDisabled"
  | "invalidWallet"
  | "unidentifiedClient"
  | "tooManyAttempts"
  | "busy"
  | "dripInProgress"
  | "alreadyDripped"
  | "clientLimit"
  | "hourlyBudget"
  | "dailyBudget"
  | "walletFunded"
  | "reserveLow"
  | "poolLow"
  | "dripFailed"
  | "chainUnavailable";

export class DripRefused extends Error {
  override name = "DripRefused";
  constructor(
    readonly status: 400 | 409 | 429 | 502 | 503,
    readonly code: DripCode,
    message: string,
    /** Seconds after which asking again can succeed, when known. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export type DripChain = Pick<Chain, "accounts"> & PreparedSends;

/** Another process (or Drip) already serves the drip of this database. */
export class DripLocked extends Error {
  override name = "DripLocked";
}

/**
 * Takes the drip's lock for the database at `dbPath`: an exclusive SQLite lock on `<dbPath>.drip-lock`, held until the
 * returned handle is closed or the process ends (the OS releases it). Throws DripLocked if another holds it. An
 * in-memory database has no file to share: null.
 */
export function lockDrip(dbPath: string): Database | null {
  if (dbPath === "" || dbPath === ":memory:") return null;
  const lock = new Database(`${dbPath}.drip-lock`, { create: true });
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    lock.exec("PRAGMA locking_mode = EXCLUSIVE");
    lock.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    lock.close();
    throw new DripLocked(`another process serves the drip of ${dbPath}: ${(e as Error).message}`);
  }
  return lock;
}

export type DripResult = {
  signature: string;
  /** The SOL sent. */
  lamports: number;
  /** The collateral sent (base units, decimal). */
  collateral: string;
  status: "confirmed" | "pending";
};

/** The drip wallet's SOL and its pool's collateral, read together at local time `at` (unix s). */
type Balances = { at: number; lamports: number; collateral: bigint };

/** A solana-keygen keypair file (a JSON array of the 64 secret key bytes). Errors never quote the file. */
export function loadKeypair(path: string): Keypair {
  let bytes: unknown;
  try {
    bytes = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("the drip keypair file cannot be read as JSON");
  }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255))
    throw new Error("the drip keypair file is not a keypair (a JSON array of 64 bytes)");
  try {
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  } catch {
    throw new Error("the drip keypair file's public half does not match its secret");
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** States that count: the send may land or has. */
const LIVE = "state IN ('pending', 'landed')";

export class Drip {
  readonly #db: Database;
  readonly #chain: DripChain;
  readonly #keypair: Keypair;
  readonly #log: Logger;
  readonly #limits: DripLimits;
  /** Collateral each drip sends. */
  readonly #collateral: bigint;
  /**
   * Lamports each drip costs the drip wallet, at most: the SOL sent, the rent of the recipient's collateral account
   * (counted whether or not it exists already) and the fee. What the budgets and the reserve count.
   */
  readonly #cost: number;
  /** The drip wallet's collateral account, which every drip's collateral comes from. */
  readonly #pool: PublicKey;
  /** The balances last read (by a request or the reconciler); null until the first read. */
  #read: Balances | null = null;
  readonly #waitMs: number;
  readonly #maxQueued: number;
  readonly #clock: () => number;
  readonly #attempts: RateLimit;
  readonly #siteAttempts: RateLimit;
  /** One request prepares and records at a time (balance reads, reserve and limits see every earlier send). */
  #turn: Promise<void> = Promise.resolve();
  #queued = 0;
  #reconciling: Promise<void> | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  /** The drip's lock on its database (lockDrip); kept referenced for as long as this drip serves. */
  #lock: Database | null;
  #closed = false;

  /**
   * A drip serving `db`: reads the rent of a token account (what each drip's collateral account costs) from the chain
   * first. Throws DripLocked if another process (or Drip) serves the drip of this database.
   */
  static async open(o: { db: Database; chain: DripChain; keypair: Keypair; log: Logger } & DripOptions): Promise<Drip> {
    return new Drip(o, await rentExemptMinimum(o.chain, ACCOUNT_SIZE));
  }

  private constructor(
    o: { db: Database; chain: DripChain; keypair: Keypair; log: Logger } & DripOptions,
    accountRent: number,
  ) {
    if (o.collateral <= 0n) throw new Error("a drip sends some collateral");
    this.#lock = lockDrip(o.db.filename);
    this.#db = o.db;
    this.#chain = o.chain;
    this.#keypair = o.keypair;
    this.#log = o.log;
    this.#limits = {
      hourlyLamports: o.hourlyLamports,
      dailyLamports: o.dailyLamports,
      reserveLamports: o.reserveLamports,
      perClientPerHour: o.perClientPerHour,
      perSitePerHour: o.perSitePerHour,
    };
    this.#collateral = o.collateral;
    this.#cost = DRIP_LAMPORTS + accountRent + DRIP_FEE_LAMPORTS;
    this.#pool = getAssociatedTokenAddressSync(COLLATERAL_MINT, o.keypair.publicKey);
    this.#waitMs = o.waitMs ?? DRIP_WAIT_MS;
    this.#maxQueued = o.maxQueued ?? 16;
    this.#clock = o.clock ?? (() => Math.floor(Date.now() / 1000));
    this.#attempts = new RateLimit(o.attemptsPerClientPerMinute ?? 10, () => this.#clock() * 1000);
    this.#siteAttempts = new RateLimit(4 * (o.attemptsPerClientPerMinute ?? 10), () => this.#clock() * 1000);
  }

  get wallet(): PublicKey {
    return this.#keypair.publicKey;
  }

  /** Lamports each drip costs the drip wallet, at most (what the budgets and the reserve count). */
  get cost(): number {
    return this.#cost;
  }

  /** The drip wallet's collateral account (the pool ops refills). */
  get pool(): PublicKey {
    return this.#pool;
  }

  /**
   * Lamports of counted sends requested after `since` (local unix s), oldest first: all, one client key's, or (`site`)
   * every client key of an IPv6 /48.
   */
  #counted(since: number, by?: { client: string } | { site: string }): { requested_at: number; lamports: number }[] {
    const sql = `SELECT requested_at, lamports FROM drips WHERE ${LIVE} AND requested_at > ?`;
    return (
      by === undefined
        ? this.#db.query(`${sql} ORDER BY requested_at`).all(since)
        : "client" in by
          ? this.#db.query(`${sql} AND client = ? ORDER BY requested_at`).all(since, by.client)
          : this.#db.query(`${sql} AND client LIKE ? ORDER BY requested_at`).all(since, siteLike(by.site))
    ) as { requested_at: number; lamports: number }[];
  }

  /**
   * The refusal of a budget of `budget` lamports over `window` seconds for one more drip, or null. Retry-After: when
   * enough of the counted sends will have left the window.
   */
  #overBudget(budget: number, window: number, now: number, code: DripCode): DripRefused | null {
    const rows = this.#counted(now - window);
    const spent = rows.reduce((s, r) => s + r.lamports, 0);
    if (spent + this.#cost <= budget) return null;
    let freed = 0;
    let retryAfter: number | undefined;
    for (const r of rows) {
      freed += r.lamports;
      if (spent - freed + this.#cost <= budget) {
        retryAfter = r.requested_at + window - now;
        break;
      }
    }
    const span = window === HOUR ? "hour" : "24 hours";
    return new DripRefused(503, code, `the drip has spent its budget for this ${span}; try again later`, retryAfter);
  }

  /** Why a drip to `wallet` for `client` would be refused now by what is recorded, or null. */
  #refusal(wallet: string, client: string, now: number): DripRefused | null {
    const prior = this.#db.query(`SELECT state FROM drips WHERE wallet = ? AND ${LIVE}`).get(wallet) as {
      state: string;
    } | null;
    if (prior?.state === "pending")
      return new DripRefused(409, "dripInProgress", "a drip to this wallet is in flight; it may still land");
    if (prior) return new DripRefused(409, "alreadyDripped", "this wallet was already dripped");
    const mine = this.#counted(now - HOUR, { client });
    if (mine.length >= this.#limits.perClientPerHour)
      return new DripRefused(
        429,
        "clientLimit",
        `at most ${this.#limits.perClientPerHour} drips per client address per hour`,
        mine[mine.length - this.#limits.perClientPerHour]!.requested_at + HOUR - now,
      );
    const site = siteKey(client);
    const ours = site === null ? [] : this.#counted(now - HOUR, { site });
    if (ours.length >= this.#limits.perSitePerHour)
      return new DripRefused(
        429,
        "clientLimit",
        `at most ${this.#limits.perSitePerHour} drips per IPv6 /48 per hour`,
        ours[ours.length - this.#limits.perSitePerHour]!.requested_at + HOUR - now,
      );
    return (
      this.#overBudget(this.#limits.hourlyLamports, HOUR, now, "hourlyBudget") ??
      this.#overBudget(this.#limits.dailyLamports, DAY, now, "dailyBudget")
    );
  }

  /**
   * How many more drips the balances `b` cover: `sol`, the drip wallet's lamports above the reserve, and `pool`, the
   * pool's collateral, each less every send that may not show in them (pending ones, and those settled landed or failed
   * since the read; a send already in the balances is subtracted twice, and a failed one's collateral too, which only
   * refuses sooner), at each drip's cost.
   */
  #left(b: Balances): { sol: number; pool: number } {
    const sends = this.#db
      .query(
        `SELECT lamports, collateral FROM drips
         WHERE state = 'pending' OR (state IN ('landed', 'failed') AND settled_at >= ?)`,
      )
      .all(b.at) as { lamports: number; collateral: string }[];
    const lamports = b.lamports - this.#limits.reserveLamports - sends.reduce((n, d) => n + d.lamports, 0);
    const collateral = b.collateral - sends.reduce((n, d) => n + BigInt(d.collateral), 0n);
    return {
      sol: lamports <= 0 ? 0 : Math.floor(lamports / this.#cost),
      pool: collateral <= 0n ? 0 : Number(collateral / this.#collateral),
    };
  }

  /** The refusal of one more drip by the reserve or the pool, given the balances `b`, or null. */
  #balanceRefusal(b: Balances): DripRefused | null {
    const left = this.#left(b);
    if (left.sol < 1) {
      this.#log.error(`drip wallet ${this.wallet.toBase58()} is at its reserve: ${b.lamports} lamports`);
      return new DripRefused(503, "reserveLow", "the drip is empty for now; try again later");
    }
    if (left.pool < 1) {
      this.#log.error(`drip pool ${this.#pool.toBase58()} is low: ${b.collateral} of ${this.#collateral} a drip`);
      return new DripRefused(503, "poolLow", "the drip's play money is used up for now; try again later");
    }
    return null;
  }

  /**
   * Reads the drip wallet's SOL and its pool's collateral (and `wallet`'s SOL, when given) in one request, and keeps
   * the balances for the status. A missing account holds nothing. Throws DripRefused `chainUnavailable` when the chain
   * cannot be read.
   */
  async #readBalances(wallet?: PublicKey): Promise<{ own: Balances; wallet: number }> {
    const at = this.#clock();
    let accounts: Awaited<ReturnType<DripChain["accounts"]>>;
    try {
      accounts = await this.#chain.accounts([this.wallet, this.#pool, ...(wallet ? [wallet] : [])]);
    } catch (e) {
      this.#log.warn(`drip: balances unreadable: ${message(e)}`);
      throw new DripRefused(503, "chainUnavailable", "the chain cannot be read now; try again later", 10);
    }
    const own = {
      at,
      lamports: accounts[0]?.lamports ?? 0,
      collateral: tokenAmount(this.#pool, accounts[1] ?? null) ?? 0n,
    };
    if (this.#read === null || this.#read.at <= at) this.#read = own;
    return { own, wallet: accounts[2]?.lamports ?? 0 };
  }

  /** Runs `fn` when every earlier request has prepared and recorded its send; refuses when too many wait. */
  async #inTurn<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#queued >= this.#maxQueued) throw new DripRefused(503, "busy", "the drip is busy; try again shortly", 5);
    this.#queued++;
    const before = this.#turn;
    let done!: () => void;
    this.#turn = new Promise<void>((r) => (done = r));
    try {
      await before;
      return await fn();
    } finally {
      this.#queued--;
      done();
    }
  }

  /** What the drip gives and has left now (GET /v1/drip). */
  status() {
    const now = this.#clock();
    const spent = (window: number) => this.#counted(now - window).reduce((s, r) => s + r.lamports, 0);
    const read = this.#read;
    return {
      wallet: this.wallet.toBase58(),
      lamports: DRIP_LAMPORTS,
      collateral: this.#collateral.toString(),
      mint: COLLATERAL_MINT.toBase58(),
      pool: this.#pool.toBase58(),
      cost: this.#cost,
      perClientPerHour: this.#limits.perClientPerHour,
      hourly: { budget: this.#limits.hourlyLamports, spent: spent(HOUR) },
      daily: { budget: this.#limits.dailyLamports, spent: spent(DAY) },
      balances: read && {
        at: read.at,
        lamports: read.lamports,
        collateral: read.collateral.toString(),
        dripsLeft: this.#left(read),
      },
    };
  }

  /**
   * Drips to `walletText` for `client` (its key, limits.ts). Resolves once the send is confirmed, or as `pending`
   * when it has not settled within the wait (its fate is then the reconciler's). Throws DripRefused.
   */
  async request(walletText: string, client: string | null): Promise<DripResult> {
    let wallet: PublicKey;
    try {
      wallet = new PublicKey(walletText);
    } catch {
      throw new DripRefused(400, "invalidWallet", "wallet is not a public key");
    }
    if (wallet.toBase58() !== walletText)
      throw new DripRefused(400, "invalidWallet", "wallet is not a canonical base58 public key");
    if (!PublicKey.isOnCurve(wallet.toBytes()))
      throw new DripRefused(400, "invalidWallet", "wallet is not a keypair's address");
    if (wallet.equals(this.wallet)) throw new DripRefused(400, "invalidWallet", "wallet is the drip's own");
    if (client === null) throw new DripRefused(400, "unidentifiedClient", "the client's address is unknown");
    if (this.#closed) throw new DripRefused(503, "dripDisabled", "the drip is shutting down");
    const site = siteKey(client);
    if (!this.#attempts.take(client) || (site !== null && !this.#siteAttempts.take(site)))
      throw new DripRefused(429, "tooManyAttempts", "too many drip requests from this address; retry in a minute", 60);

    const tx = await this.#inTurn(() => this.#prepareAndRecord(wallet, client));

    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      this.#chain.broadcast(tx).then(
        () => true,
        (e) => (this.#log.warn(`drip ${tx.signature}: broadcast: ${message(e)}`), true),
      ),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), this.#waitMs))),
    ]);
    clearTimeout(timer);
    const result = { signature: tx.signature, lamports: DRIP_LAMPORTS, collateral: this.#collateral.toString() };
    if (!settled) return { ...result, status: "pending" };
    const state = await this.#settle(tx.signature, tx.lastValidBlockHeight).catch((e) => {
      this.#log.warn(`drip ${tx.signature}: fate unknown for now: ${message(e)}`);
      return "pending" as const;
    });
    if (state === "landed") return { ...result, status: "confirmed" };
    if (state === "pending") return { ...result, status: "pending" };
    throw new DripRefused(
      502,
      "dripFailed",
      state === "failed"
        ? "the transfer executed and failed; this wallet may ask again"
        : "the transfer did not land; this wallet may ask again",
    );
  }

  async #prepareAndRecord(wallet: PublicKey, client: string): Promise<PreparedTransaction> {
    const key = wallet.toBase58();
    const now = this.#clock();
    const refused = this.#refusal(key, client, now);
    if (refused) throw refused;

    const read = await this.#readBalances(wallet);
    if (read.wallet >= WALLET_BELOW_LAMPORTS)
      throw new DripRefused(409, "walletFunded", `the wallet holds ${read.wallet} lamports: it can already pay fees`);
    const own = read.own;
    const low = this.#balanceRefusal(own);
    if (low) throw low;

    let tx: PreparedTransaction;
    try {
      tx = await this.#chain.prepare(this.#transfer(wallet), [this.#keypair]);
    } catch (e) {
      this.#log.warn(`drip to ${key}: not prepared: ${message(e)}`);
      if (e instanceof RpcUnavailable)
        throw new DripRefused(503, "chainUnavailable", "the chain cannot be reached now; try again later", 10);
      throw new DripRefused(502, "dripFailed", "the transfer would fail; nothing was sent");
    }

    // Recorded before it can exist on chain, in the transaction that re-checks the limits and the reserve against the
    // balance read above (sends recorded or settled since that read count). It runs synchronously on this process's
    // one connection, and the drip lock keeps every other process out.
    this.#db.transaction(() => {
      const again = this.#refusal(key, client, now) ?? this.#balanceRefusal(own);
      if (again) throw again;
      // The same transfer signed with the same blockhash is the same transaction: one recorded already (it failed or
      // expired) cannot be recorded again. A fresh blockhash comes within a slot.
      if (this.#db.query("SELECT 1 FROM drips WHERE signature = ?").get(tx.signature))
        throw new DripRefused(503, "busy", "the drip is busy; try again shortly", 2);
      this.#db
        .query(
          `INSERT INTO drips
             (signature, wallet, client, lamports, collateral, last_valid_block_height, requested_at, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
        )
        .run(tx.signature, key, client, this.#cost, this.#collateral.toString(), tx.lastValidBlockHeight, now);
    })();
    this.#log.info(
      `drip ${tx.signature}: ${DRIP_LAMPORTS} lamports and ${this.#collateral} collateral to ${key}, recorded`,
    );
    return tx;
  }

  /**
   * One drip to `wallet`, all paid and signed by the drip wallet: its collateral account (created if it does not exist:
   * its rent is part of the cost), the collateral from the pool, then the SOL.
   */
  #transfer(wallet: PublicKey) {
    const account = getAssociatedTokenAddressSync(COLLATERAL_MINT, wallet);
    return [
      createAssociatedTokenAccountIdempotentInstruction(this.wallet, account, wallet, COLLATERAL_MINT),
      createTransferCheckedInstruction(
        this.#pool,
        COLLATERAL_MINT,
        account,
        this.wallet,
        this.#collateral,
        COLLATERAL_DECIMALS,
      ),
      SystemProgram.transfer({ fromPubkey: this.wallet, toPubkey: wallet, lamports: DRIP_LAMPORTS }),
    ];
  }

  /** Asks the send's fate and records it if settled; its state after. */
  async #settle(signature: string, lastValidBlockHeight: number): Promise<"pending" | "landed" | "failed" | "expired"> {
    const fate = await this.#chain.fate({ signature, lastValidBlockHeight });
    if (fate === "pending") return "pending";
    const state = fate === "confirmed" ? "landed" : fate;
    this.#db
      .query("UPDATE drips SET state = ?, settled_at = ? WHERE signature = ? AND state = 'pending'")
      .run(state, this.#clock(), signature);
    if (state !== "landed") this.#log.warn(`drip ${signature}: ${state}`);
    return state;
  }

  /**
   * Asks the fate of every pending send and records the settled ones, then reads the balances (for the status). A send
   * whose fate cannot be read stays pending (it still counts). Concurrent calls share one run.
   */
  reconcile(): Promise<void> {
    this.#reconciling ??= (async () => {
      try {
        const pending = this.#db
          .query("SELECT signature, last_valid_block_height FROM drips WHERE state = 'pending' ORDER BY requested_at")
          .all() as { signature: string; last_valid_block_height: number }[];
        for (const p of pending)
          await this.#settle(p.signature, p.last_valid_block_height).catch((e) =>
            this.#log.warn(`drip ${p.signature}: fate unknown for now: ${message(e)}`),
          );
        // For the status, which serves them with their read time, so balances that stop being read show as old. An
        // unreadable chain is already logged; anything else (the pool is not a token account) is an error.
        await this.#readBalances().catch((e) => {
          if (!(e instanceof DripRefused)) this.#log.error(`drip: balances: ${message(e)}`);
        });
      } finally {
        this.#reconciling = null;
      }
    })();
    return this.#reconciling;
  }

  /** Reconciles now and every `secs`. */
  start(secs: number): void {
    this.#timer = setInterval(() => void this.reconcile(), secs * 1000);
    void this.reconcile();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Stops, refuses further requests and releases the database's drip lock (shutdown). */
  close(): void {
    this.stop();
    this.#closed = true;
    this.#lock?.close();
    this.#lock = null;
  }
}
