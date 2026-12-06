// The drip: fee SOL for a new burner wallet, from a wallet of its own (architecture §12 "Drip"; DESIGN.md §7).
//
//   - 0.01 SOL, once per wallet ever, only to a keypair's address (on the ed25519 curve) holding under 0.005 SOL;
//   - at most `perClientPerHour` per client key (limits.ts: the peer, through trusted proxies only; IPv6 per /64), and
//     `perSitePerHour` per IPv6 /48 across its /64s;
//   - global budgets over any hour and any 24 hours, counted from the recorded sends, so a restart forgets nothing;
//   - never below the reserve: the wallet's balance, less every send still pending and this one (with fees), must stay
//     at or above it.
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
// The drip sends SOL only. Collateral (mUSDC) comes from pm-AMM's own faucet, whose mint authority is not ours; and the
// rent of a trader's emptied token accounts returns to the trader when the client closes them in its claim
// transaction, which the API does not build.

import { Database } from "bun:sqlite";
import { RpcUnavailable, type Chain, type PreparedSends, type PreparedTransaction } from "@parallax/chain";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { RateLimit, siteKey, siteLike } from "./limits";
import type { Logger } from "./log";

/** What one drip sends (architecture §12: 0.01 SOL). */
export const DRIP_LAMPORTS = 10_000_000;
/** Only wallets holding less than this (one that cannot pay fees yet). */
export const WALLET_BELOW_LAMPORTS = 5_000_000;
/** How long a request waits for its send to settle before answering `pending` (default of `waitMs`). */
export const DRIP_WAIT_MS = 20_000;
/** The fee of one drip transaction: one signature, no priority fee. */
export const DRIP_FEE_LAMPORTS = 5_000;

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

export type DripResult = { signature: string; lamports: number; status: "confirmed" | "pending" };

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

  /** Throws DripLocked if another process (or Drip) serves the drip of this database. */
  constructor(o: { db: Database; chain: DripChain; keypair: Keypair; log: Logger } & DripOptions) {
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
    this.#waitMs = o.waitMs ?? DRIP_WAIT_MS;
    this.#maxQueued = o.maxQueued ?? 16;
    this.#clock = o.clock ?? (() => Math.floor(Date.now() / 1000));
    this.#attempts = new RateLimit(o.attemptsPerClientPerMinute ?? 10, () => this.#clock() * 1000);
    this.#siteAttempts = new RateLimit(4 * (o.attemptsPerClientPerMinute ?? 10), () => this.#clock() * 1000);
  }

  get wallet(): PublicKey {
    return this.#keypair.publicKey;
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
    if (spent + DRIP_LAMPORTS <= budget) return null;
    let freed = 0;
    let retryAfter: number | undefined;
    for (const r of rows) {
      freed += r.lamports;
      if (spent - freed + DRIP_LAMPORTS <= budget) {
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
   * The reserve's refusal of one more drip, or null: the drip wallet's balance `own` (read at local time `readAt`), less
   * every send that may not show in it with their fees (pending ones, and those settled landed or failed since the
   * read; a pending send already in the balance is subtracted twice, which only refuses sooner), less this one, must
   * stay at or above the reserve.
   */
  #reserveRefusal(own: number, readAt: number): DripRefused | null {
    const sends = this.#db
      .query(
        `SELECT COUNT(*) AS n, COALESCE(SUM(lamports), 0) AS lamports FROM drips
         WHERE state = 'pending' OR (state IN ('landed', 'failed') AND settled_at >= ?)`,
      )
      .get(readAt) as { n: number; lamports: number };
    const left = own - sends.lamports - sends.n * DRIP_FEE_LAMPORTS - DRIP_LAMPORTS - DRIP_FEE_LAMPORTS;
    if (left >= this.#limits.reserveLamports) return null;
    this.#log.error(`drip wallet ${this.wallet.toBase58()} is at its reserve: ${own} lamports`);
    return new DripRefused(503, "reserveLow", "the drip is empty for now; try again later");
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
    return {
      wallet: this.wallet.toBase58(),
      lamports: DRIP_LAMPORTS,
      perClientPerHour: this.#limits.perClientPerHour,
      hourly: { budget: this.#limits.hourlyLamports, spent: spent(HOUR) },
      daily: { budget: this.#limits.dailyLamports, spent: spent(DAY) },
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
    const result = { signature: tx.signature, lamports: DRIP_LAMPORTS };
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

    let accounts: Awaited<ReturnType<DripChain["accounts"]>>;
    try {
      accounts = await this.#chain.accounts([wallet, this.wallet]);
    } catch (e) {
      this.#log.warn(`drip: balances unreadable: ${message(e)}`);
      throw new DripRefused(503, "chainUnavailable", "the chain cannot be read now; try again later", 10);
    }
    // A missing account holds no lamports.
    const balance = accounts[0]?.lamports ?? 0;
    if (balance >= WALLET_BELOW_LAMPORTS)
      throw new DripRefused(409, "walletFunded", `the wallet holds ${balance} lamports: it can already pay fees`);
    const own = accounts[1]?.lamports ?? 0;
    const low = this.#reserveRefusal(own, now);
    if (low) throw low;

    let tx: PreparedTransaction;
    try {
      tx = await this.#chain.prepare(
        [SystemProgram.transfer({ fromPubkey: this.wallet, toPubkey: wallet, lamports: DRIP_LAMPORTS })],
        [this.#keypair],
      );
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
      const again = this.#refusal(key, client, now) ?? this.#reserveRefusal(own, now);
      if (again) throw again;
      // The same transfer signed with the same blockhash is the same transaction: one recorded already (it failed or
      // expired) cannot be recorded again. A fresh blockhash comes within a slot.
      if (this.#db.query("SELECT 1 FROM drips WHERE signature = ?").get(tx.signature))
        throw new DripRefused(503, "busy", "the drip is busy; try again shortly", 2);
      this.#db
        .query(
          `INSERT INTO drips (signature, wallet, client, lamports, last_valid_block_height, requested_at, state)
           VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
        )
        .run(tx.signature, key, client, DRIP_LAMPORTS, tx.lastValidBlockHeight, now);
    })();
    this.#log.info(`drip ${tx.signature}: ${DRIP_LAMPORTS} lamports to ${key}, recorded`);
    return tx;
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
   * Asks the fate of every pending send and records the settled ones. A send whose fate cannot be read stays
   * pending (it still counts). Concurrent calls share one run.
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
