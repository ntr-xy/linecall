// The drip: what a new player's wallet needs to play, fee SOL and a play stake of collateral (mUSDC), in one
// transaction from a wallet of its own and that wallet's collateral account, its pool (architecture §12 "Drip";
// DESIGN.md §7).
//
//   - only to a signed-in player's own wallet: each request carries the player's Privy identity token (privy.ts), which
//     must be valid (Privy's signature, our app, not expired; else 401 `signInRequired`), of a user who signed in with an
//     email or Google (a guest has neither: 403 `signInRequired`), and the wallet must be one of that user's embedded
//     Solana wallets (403 `notYourWallet`). So minting guests or naming someone else's wallet gets nothing;
//   - one player per wallet and one wallet per player: every send records its player (the token's Privy user id). A
//     player whose counted sends went to another wallet is refused (409 `playerHasWallet`), and so is a wallet whose
//     counted sends are another player's (409 `walletTaken`). A wallet funded before sends named their player (none
//     recorded) may be continued by the player who proves it is theirs, and is recorded as theirs from then on;
//   - a first drip: 0.01 SOL and `collateral` mUSDC, only to a keypair's address (on the ed25519 curve) holding under
//     0.005 SOL that the drip never funded;
//   - a continue: a wallet the drip funded that has lost its stake (holds under 1 mUSDC) may ask again, at most once
//     every `continueSecs` (6 h) after its last send: another stake, and the 0.01 SOL only if it holds under 0.005 SOL;
//   - at most `perClientPerHour` per client key (limits.ts: the peer, through trusted proxies only; IPv6 per /64), and
//     `perSitePerHour` per IPv6 /48 across its /64s;
//   - global budgets over any hour and any 24 hours, counted from the recorded sends, so a restart forgets nothing;
//   - never below the reserve: the wallet's balance, less every send still pending and this one (at their cost: the SOL
//     sent, the rent of the recipient's collateral account when the send creates it, and the fee), must stay at or
//     above it;
//   - never past the pool: the pool's balance, less the collateral of every send still pending and this one, must not
//     go below zero. SOL and collateral move in one transaction, so a wallet never gets one without the other.
//
// The identity is checked after the attempts per client per minute (`attemptsPerClientPerMinute`, refused before
// anything else is read) and before the turn: every request a client makes counts against its attempts, a forged or
// stale token included, so the verifier (a signature check, and a fetch of Privy's keys when a token names a key not
// yet seen) does at most that much work per client, and a slow key fetch never holds up other players' turns. Privy's
// keys out of reach is no fault of the token: 503 `identityUnavailable`.
//
// A send is recorded `pending`, with its signature, its blockhash's last valid height and its player, in the same
// SQLite transaction that re-checks the player rules, every limit and the reserve, before it is broadcast
// (PreparedSends). One process serves the drip of a database: it holds an exclusive lock on `<database>.drip-lock` while it lives (the OS releases it if
// the process dies), and a second one refuses to start. That lock is the one mechanism against a concurrent writer:
// the drip's own requests take turns, and the re-check and the record run synchronously on the process's one
// connection, so nothing can run between them. From then on only its fate changes its state: `landed` (confirmed),
// `failed` (executed and failed: only the fee was spent), `expired` (the finalized chain is past its last valid height
// and it is nowhere: it never will land). The reconciler asks the fate of every
// pending send at start and periodically, so a send broadcast just before a crash is found landed (or expired) after
// the restart. Pending and landed sends count against the wallet, the client and the budgets; failed and expired ones
// do not. A wallet has at most one send pending (a partial unique index): a send whose fate is unknown is never
// repeated, and its continue waits for it.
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
import { IdentityInvalid, IdentityUnavailable, type PrivyIdentity, type PrivyUser } from "./privy";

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
/** A funded wallet holding less collateral than this (1 mUSDC, the least stake) has lost its stake: it may continue. */
export const CONTINUE_BELOW_COLLATERAL = 1_000_000n;
/** How long a funded wallet waits after its last send before it may continue, by default (6 h). */
export const DRIP_CONTINUE_SECS = 21_600;

const HOUR = 3_600;
const DAY = 86_400;

/** The linked accounts (Privy's types) that make a user a signed-in player; a guest has none of them. */
export const SIGN_INS: ReadonlySet<string> = new Set(["email", "google_oauth"]);

/** Who a request's identity token says it is (PrivyIdentity, or a verifier with local keys in tests). */
export type DripIdentity = Pick<PrivyIdentity, "user">;

export type DripLimits = {
  /** Global budget over any hour, lamports. */
  hourlyLamports: number;
  /** Global budget over any 24 hours, lamports. */
  dailyLamports: number;
  /**
   * Sends (each one stake of collateral) over any hour and any 24 hours: the cap on play money handed out, which the
   * lamport budgets alone are not (a continue to a wallet that can pay fees costs the drip wallet only the fee).
   */
  hourlyStakes: number;
  dailyStakes: number;
  /** The drip wallet keeps at least this. */
  reserveLamports: number;
  perClientPerHour: number;
  /** Drips per IPv6 /48 (limits.ts `siteKey`) per hour, across its /64s. */
  perSitePerHour: number;
};

export type DripOptions = DripLimits & {
  /** Collateral (COLLATERAL_MINT base units) each drip sends from the pool. */
  collateral: bigint;
  /** A funded wallet may continue this long after its last send, at the soonest (default 6 h). */
  continueSecs?: number;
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
  | "signInRequired"
  | "notYourWallet"
  | "identityUnavailable"
  | "playerHasWallet"
  | "walletTaken"
  | "busy"
  | "dripInProgress"
  | "continueTooSoon"
  | "stillPlaying"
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
    readonly status: 400 | 401 | 403 | 409 | 429 | 502 | 503,
    readonly code: DripCode,
    message: string,
    /** Seconds after which asking again can succeed, when known. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export type DripChain = Pick<Chain, "accounts"> & PreparedSends;

/** What a drip serves with: its database, chain, wallet, log, and who verifies its players' identity tokens. */
type DripDeps = { db: Database; chain: DripChain; keypair: Keypair; log: Logger; identity: DripIdentity };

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
  /** A wallet's first drip, or a continue after it lost its stake. */
  kind: DripKind;
  /** The SOL sent (none on a continue to a wallet that still holds fee SOL). */
  lamports: number;
  /** The collateral sent (base units, decimal). */
  collateral: string;
  status: "confirmed" | "pending";
};

export type DripKind = "first" | "continue";

/** The drip wallet's SOL and its pool's collateral, read together at local time `at` (unix s). */
type Balances = { at: number; lamports: number; collateral: bigint };

/**
 * One send, as the balances read decide it: its kind, the SOL it sends, whether it creates the player's collateral
 * account (only when the read found none), and what it costs the drip wallet (that SOL, that account's rent, the fee).
 */
type Send = { kind: DripKind; lamports: number; createsAccount: boolean; cost: number };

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
  readonly #identity: DripIdentity;
  readonly #limits: DripLimits;
  /** Collateral each drip sends. */
  readonly #collateral: bigint;
  /** The rent of a token account (the player's collateral account, when a send creates it). */
  readonly #accountRent: number;
  /** Lamports a drip costs the drip wallet at most: the SOL, the player's collateral account's rent, the fee. */
  readonly #cost: number;
  readonly #continueSecs: number;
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
  static async open(o: DripDeps & DripOptions): Promise<Drip> {
    return new Drip(o, await rentExemptMinimum(o.chain, ACCOUNT_SIZE));
  }

  private constructor(o: DripDeps & DripOptions, accountRent: number) {
    if (o.collateral <= 0n) throw new Error("a drip sends some collateral");
    this.#lock = lockDrip(o.db.filename);
    this.#db = o.db;
    this.#chain = o.chain;
    this.#keypair = o.keypair;
    this.#log = o.log;
    this.#identity = o.identity;
    this.#limits = {
      hourlyLamports: o.hourlyLamports,
      dailyLamports: o.dailyLamports,
      hourlyStakes: o.hourlyStakes,
      dailyStakes: o.dailyStakes,
      reserveLamports: o.reserveLamports,
      perClientPerHour: o.perClientPerHour,
      perSitePerHour: o.perSitePerHour,
    };
    this.#collateral = o.collateral;
    this.#accountRent = accountRent;
    this.#cost = DRIP_LAMPORTS + accountRent + DRIP_FEE_LAMPORTS;
    this.#continueSecs = o.continueSecs ?? DRIP_CONTINUE_SECS;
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

  /** Lamports a drip costs the drip wallet, at most (a send is recorded, and counted, at what it costs). */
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
   * The refusal of a budget of `budget` lamports over `window` seconds for one more send costing `cost`, or null.
   * Retry-After: when enough of the counted sends will have left the window.
   */
  #overBudget(budget: number, window: number, now: number, cost: number, code: DripCode): DripRefused | null {
    const rows = this.#counted(now - window);
    const spent = rows.reduce((s, r) => s + r.lamports, 0);
    if (spent + cost <= budget) return null;
    let freed = 0;
    let retryAfter: number | undefined;
    for (const r of rows) {
      freed += r.lamports;
      if (spent - freed + cost <= budget) {
        retryAfter = r.requested_at + window - now;
        break;
      }
    }
    const span = window === HOUR ? "hour" : "24 hours";
    return new DripRefused(503, code, `the drip has spent its budget for this ${span}; try again later`, retryAfter);
  }

  /**
   * What `wallet` may have now by what is recorded: a first drip (no send to it ever landed), a continue (its last
   * landed send is `continueSecs` old), or a refusal (one is in flight; too soon).
   */
  #walletRule(wallet: string, now: number): DripRefused | DripKind {
    if (this.#db.query("SELECT 1 FROM drips WHERE wallet = ? AND state = 'pending'").get(wallet))
      return new DripRefused(409, "dripInProgress", "a drip to this wallet is in flight; it may still land");
    const { last } = this.#db
      .query("SELECT MAX(requested_at) AS last FROM drips WHERE wallet = ? AND state = 'landed'")
      .get(wallet) as { last: number | null };
    if (last === null) return "first";
    const wait = last + this.#continueSecs - now;
    if (wait > 0) return new DripRefused(429, "continueTooSoon", `this wallet's next continue is in ${wait} s`, wait);
    return "continue";
  }

  /**
   * Why `player` may not have a send to `wallet` by what is recorded, or null: its counted sends went to another wallet
   * (one wallet per player), or the wallet's counted sends are another player's (one player per wallet). A send that
   * names no player (recorded before sends named theirs) is no one's: `player <> ?` is never true of it.
   */
  #playerRule(wallet: string, player: string): DripRefused | null {
    if (this.#db.query(`SELECT 1 FROM drips WHERE ${LIVE} AND player = ? AND wallet <> ?`).get(player, wallet))
      return new DripRefused(409, "playerHasWallet", "this player's play money goes to its other wallet");
    if (this.#db.query(`SELECT 1 FROM drips WHERE ${LIVE} AND wallet = ? AND player <> ?`).get(wallet, player))
      return new DripRefused(409, "walletTaken", "this wallet is another player's");
    return null;
  }

  /** The least a send of `kind` can cost: its fee, and a first drip's SOL (its collateral account may exist). */
  #leastCost(kind: DripKind): number {
    return DRIP_FEE_LAMPORTS + (kind === "first" ? DRIP_LAMPORTS : 0);
  }

  /** Why one more send costing `cost` for `client` would be refused now by what is recorded, or null. */
  #refusal(client: string, now: number, cost: number): DripRefused | null {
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
      this.#overStakes(this.#limits.hourlyStakes, HOUR, now, "hourlyBudget") ??
      this.#overStakes(this.#limits.dailyStakes, DAY, now, "dailyBudget") ??
      this.#overBudget(this.#limits.hourlyLamports, HOUR, now, cost, "hourlyBudget") ??
      this.#overBudget(this.#limits.dailyLamports, DAY, now, cost, "dailyBudget")
    );
  }

  /** The refusal of one more send when `limit` sends were counted over `window` seconds, or null. */
  #overStakes(limit: number, window: number, now: number, code: DripCode): DripRefused | null {
    const rows = this.#counted(now - window);
    if (rows.length < limit) return null;
    const span = window === HOUR ? "hour" : "24 hours";
    return new DripRefused(
      503,
      code,
      `the drip has handed out its ${limit} stakes for this ${span}; try again later`,
      rows[rows.length - limit]!.requested_at + window - now,
    );
  }

  /**
   * What the balances `b` leave for more sends: `lamports`, the drip wallet's above the reserve, and `collateral`, the
   * pool's, each less every send that may not show in them (pending ones, and those settled landed or failed since the
   * read; a send already in the balances is subtracted twice, and a failed one's collateral too, which only refuses
   * sooner).
   */
  #room(b: Balances): { lamports: number; collateral: bigint } {
    const sends = this.#db
      .query(
        `SELECT lamports, collateral FROM drips
         WHERE state = 'pending' OR (state IN ('landed', 'failed') AND settled_at >= ?)`,
      )
      .all(b.at) as { lamports: number; collateral: string }[];
    return {
      lamports: b.lamports - this.#limits.reserveLamports - sends.reduce((n, d) => n + d.lamports, 0),
      collateral: b.collateral - sends.reduce((n, d) => n + BigInt(d.collateral), 0n),
    };
  }

  /** How many more drips (at their most) the balances `b` cover: `sol` above the reserve, and `pool`. */
  #left(b: Balances): { sol: number; pool: number } {
    const room = this.#room(b);
    return {
      sol: room.lamports <= 0 ? 0 : Math.floor(room.lamports / this.#cost),
      pool: room.collateral <= 0n ? 0 : Number(room.collateral / this.#collateral),
    };
  }

  /** The refusal of one more send costing `cost` by the reserve or the pool, given the balances `b`, or null. */
  #balanceRefusal(b: Balances, cost: number): DripRefused | null {
    const room = this.#room(b);
    if (room.lamports < cost) {
      this.#log.error(`drip wallet ${this.wallet.toBase58()} is at its reserve: ${b.lamports} lamports`);
      return new DripRefused(503, "reserveLow", "the drip is empty for now; try again later");
    }
    if (room.collateral < this.#collateral) {
      this.#log.error(`drip pool ${this.#pool.toBase58()} is low: ${b.collateral} of ${this.#collateral} a drip`);
      return new DripRefused(503, "poolLow", "the drip's play money is used up for now; try again later");
    }
    return null;
  }

  /**
   * Reads the drip wallet's SOL and its pool's collateral (and `wallet`'s SOL and collateral, null where it has no
   * collateral account, when given) in one request, and keeps the drip wallet's for the status. A missing account
   * holds nothing. Throws DripRefused `chainUnavailable` when the chain cannot be read.
   */
  async #readBalances(
    wallet?: PublicKey,
  ): Promise<{ own: Balances; wallet: { lamports: number; collateral: bigint | null } }> {
    const at = this.#clock();
    const account = wallet && getAssociatedTokenAddressSync(COLLATERAL_MINT, wallet);
    let accounts: Awaited<ReturnType<DripChain["accounts"]>>;
    try {
      accounts = await this.#chain.accounts([this.wallet, this.#pool, ...(wallet && account ? [wallet, account] : [])]);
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
    return {
      own,
      wallet: {
        lamports: accounts[2]?.lamports ?? 0,
        collateral: account ? tokenAmount(account, accounts[3] ?? null) : null,
      },
    };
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
      continueSecs: this.#continueSecs,
      continueBelow: CONTINUE_BELOW_COLLATERAL.toString(),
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
   * The player `token` (a Privy identity token; null: none was sent) proves to be, if it may have a drip to `wallet`: a
   * signed-in user (an email or Google account linked) of whose embedded Solana wallets `wallet` is one. Throws
   * DripRefused.
   */
  async #player(token: string | null, wallet: string): Promise<string> {
    if (token === null) throw new DripRefused(401, "signInRequired", "sign in to get play money (no identity token)");
    let user: PrivyUser;
    try {
      user = await this.#identity.user(token);
    } catch (e) {
      if (e instanceof IdentityInvalid)
        throw new DripRefused(401, "signInRequired", `sign in again: the identity token is not valid (${e.message})`);
      if (e instanceof IdentityUnavailable) {
        this.#log.warn(`drip: identity unverifiable: ${e.message}`);
        throw new DripRefused(503, "identityUnavailable", "sign-ins cannot be checked now; try again later", 10);
      }
      throw e;
    }
    if (!user.accounts.some((type) => SIGN_INS.has(type)))
      throw new DripRefused(403, "signInRequired", "a guest gets no play money: sign in with an email or Google");
    if (!user.wallets.some((w) => w.address === wallet && w.chainType === "solana" && w.clientType === "privy"))
      throw new DripRefused(403, "notYourWallet", "the wallet is not this player's embedded Solana wallet");
    return user.id;
  }

  /**
   * Drips to `walletText` for `client` (its key, limits.ts), for the player `idToken` (its Privy identity token, null
   * when none was sent) proves. Resolves once the send is confirmed, or as `pending` when it has not settled within the
   * wait (its fate is then the reconciler's). Throws DripRefused.
   */
  async request(walletText: string, client: string | null, idToken: string | null): Promise<DripResult> {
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
    // After the attempts (a client's every request counts, a bad token too), before the turn (header comment).
    const player = await this.#player(idToken, walletText);

    const { tx, send } = await this.#inTurn(() => this.#prepareAndRecord(wallet, client, player));

    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      this.#chain.broadcast(tx).then(
        () => true,
        (e) => (this.#log.warn(`drip ${tx.signature}: broadcast: ${message(e)}`), true),
      ),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), this.#waitMs))),
    ]);
    clearTimeout(timer);
    const result = {
      signature: tx.signature,
      kind: send.kind,
      lamports: send.lamports,
      collateral: this.#collateral.toString(),
    };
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

  async #prepareAndRecord(
    wallet: PublicKey,
    client: string,
    player: string,
  ): Promise<{ tx: PreparedTransaction; send: Send }> {
    const key = wallet.toBase58();
    const now = this.#clock();
    const theirs = this.#playerRule(key, player);
    if (theirs) throw theirs;
    const kind = this.#walletRule(key, now);
    if (kind instanceof DripRefused) throw kind;
    const refused = this.#refusal(client, now, this.#leastCost(kind));
    if (refused) throw refused;

    const read = await this.#readBalances(wallet);
    const send = this.#send(kind, read.wallet);
    const own = read.own;
    const low = this.#balanceRefusal(own, send.cost);
    if (low) throw low;

    let tx: PreparedTransaction;
    try {
      tx = await this.#chain.prepare(this.#transfer(wallet, send), [this.#keypair]);
    } catch (e) {
      this.#log.warn(`drip to ${key}: not prepared: ${message(e)}`);
      if (e instanceof RpcUnavailable)
        throw new DripRefused(503, "chainUnavailable", "the chain cannot be reached now; try again later", 10);
      throw new DripRefused(502, "dripFailed", "the transfer would fail; nothing was sent");
    }

    // Recorded before it can exist on chain, in the transaction that re-checks the player rules, the limits and the
    // reserve against the balance read above (sends recorded or settled since that read count). It runs synchronously
    // on this process's one connection, and the drip lock keeps every other process out: of two requests for one
    // wallet by two players, or for two wallets by one player, the second to record sees the first.
    this.#db.transaction(() => {
      const theirs = this.#playerRule(key, player);
      if (theirs) throw theirs;
      const rule = this.#walletRule(key, now);
      if (rule instanceof DripRefused) throw rule;
      // A send of another kind than the one prepared (a send to it landed meanwhile): ask again.
      if (rule !== send.kind) throw new DripRefused(503, "busy", "the drip is busy; try again shortly", 2);
      const again = this.#refusal(client, now, send.cost) ?? this.#balanceRefusal(own, send.cost);
      if (again) throw again;
      // The same transfer signed with the same blockhash is the same transaction: one recorded already (it failed or
      // expired) cannot be recorded again. A fresh blockhash comes within a slot.
      if (this.#db.query("SELECT 1 FROM drips WHERE signature = ?").get(tx.signature))
        throw new DripRefused(503, "busy", "the drip is busy; try again shortly", 2);
      this.#db
        .query(
          `INSERT INTO drips
             (signature, wallet, player, client, lamports, collateral, last_valid_block_height, requested_at, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        )
        .run(tx.signature, key, player, client, send.cost, this.#collateral.toString(), tx.lastValidBlockHeight, now);
    })();
    this.#log.info(
      `drip ${tx.signature}: ${send.kind}, ${send.lamports} lamports and ${this.#collateral} collateral to ${key}, ` +
        `costing ${send.cost}, recorded`,
    );
    return { tx, send };
  }

  /**
   * The send `kind` makes to a wallet holding `w` (its SOL, and its collateral: null without a collateral account), or
   * its refusal: a first drip only to a wallet that cannot pay fees yet; a continue only to one that lost its stake,
   * with the SOL only if it cannot pay fees.
   */
  #send(kind: DripKind, w: { lamports: number; collateral: bigint | null }): Send {
    if (kind === "first" && w.lamports >= WALLET_BELOW_LAMPORTS)
      throw new DripRefused(409, "walletFunded", `the wallet holds ${w.lamports} lamports: it can already pay fees`);
    // A continue is for a wallet that cannot play: out of play money, or out of fee SOL (the rent of its open tickets'
    // accounts comes back only as they are collected).
    if (kind === "continue" && (w.collateral ?? 0n) >= CONTINUE_BELOW_COLLATERAL && w.lamports >= WALLET_BELOW_LAMPORTS)
      throw new DripRefused(
        409,
        "stillPlaying",
        `the wallet still holds ${w.collateral} of play money and its fee SOL`,
      );
    const lamports = w.lamports < WALLET_BELOW_LAMPORTS ? DRIP_LAMPORTS : 0;
    const createsAccount = w.collateral === null;
    return {
      kind,
      lamports,
      createsAccount,
      cost: DRIP_FEE_LAMPORTS + lamports + (createsAccount ? this.#accountRent : 0),
    };
  }

  /**
   * One send to `wallet`, all paid and signed by the drip wallet: its collateral account if the read found none (if
   * one was closed since, the transfer fails and only the fee is spent: never more than the send's cost), the
   * collateral from the pool, then the SOL if any.
   */
  #transfer(wallet: PublicKey, send: Send) {
    const account = getAssociatedTokenAddressSync(COLLATERAL_MINT, wallet);
    return [
      ...(send.createsAccount
        ? [createAssociatedTokenAccountIdempotentInstruction(this.wallet, account, wallet, COLLATERAL_MINT)]
        : []),
      createTransferCheckedInstruction(
        this.#pool,
        COLLATERAL_MINT,
        account,
        this.wallet,
        this.#collateral,
        COLLATERAL_DECIMALS,
      ),
      ...(send.lamports > 0
        ? [SystemProgram.transfer({ fromPubkey: this.wallet, toPubkey: wallet, lamports: send.lamports })]
        : []),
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
