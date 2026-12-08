// The drip against LiteSVM (blockhashes expire by its block height): fee SOL and a play stake of collateral in one
// transaction, once per wallet, per-client and global budgets at each drip's cost counted from the recorded sends
// (across restarts), the reserve and the pool, every refusal; a send is recorded before it is
// broadcast and only its fate settles it, so a send broadcast before a crash is found landed after the restart, one
// never broadcast expires and frees its wallet, and nothing is sent twice. The record re-checks every limit and the
// reserve in the transaction that records it, and one process serves a database's drip (a lock file). Who receives: a
// signed-in Privy player's own embedded wallet, one wallet per player and one player per wallet (identity tokens signed
// by a local key, test/identity.ts). Through the app: the route, its identity header, its client key (spoofed
// X-Forwarded-For ignored, IPv6 per /64) and Retry-After.

import type { Database } from "bun:sqlite";
import { BLOCKHASH_VALID_BLOCKS, LiteSvmChain, setCollateralMint } from "@parallax/chain/testing";
import {
  COLLATERAL_DECIMALS,
  COLLATERAL_MINT,
  RpcUnavailable,
  tokenBalance,
  type PreparedTransaction,
} from "@parallax/chain";
import {
  ACCOUNT_SIZE,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { LiteSVM } from "litesvm";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base58 } from "@scure/base";
import { generateKeyPair } from "jose";
import { openDatabase } from "../src/db";
import {
  CONTINUE_BELOW_COLLATERAL,
  Drip,
  DRIP_COLLATERAL,
  DRIP_CONTINUE_SECS,
  DRIP_FEE_LAMPORTS,
  DRIP_LAMPORTS,
  DripLocked,
  DripRefused,
  loadKeypair,
  type DripChain,
  type DripIdentity,
  type DripOptions,
} from "../src/drip";
import { parseCidr } from "../src/limits";
import { PrivyIdentity } from "../src/privy";
import { lineLogger } from "../src/log";
import { bareApp } from "./harness";
import { APP_ID, EMAIL, GOOGLE, embedded, identity, idToken, playerOf } from "./identity";

const SOL = 1_000_000_000;
/** What one drip costs the drip wallet: the SOL sent, the rent of the player's collateral account, the fee. */
const COST =
  DRIP_LAMPORTS + Number(new LiteSVM().minimumBalanceForRentExemption(BigInt(ACCOUNT_SIZE))) + DRIP_FEE_LAMPORTS;
const LIMITS = {
  hourlyLamports: 100 * COST,
  dailyLamports: 1000 * COST,
  hourlyStakes: 1000,
  dailyStakes: 10_000,
  reserveLamports: SOL / 10,
  perClientPerHour: 100,
  perSitePerHour: 100,
};

/**
 * A drip over a fresh LiteSVM with a funded drip wallet and pool (`pool` collateral; default 1000 drips' worth), a
 * settable local clock, and its log lines.
 */
async function setup(
  o: Partial<DripOptions> & {
    db?: Database;
    balance?: number;
    /** Collateral in the pool; null: no pool account. */
    pool?: bigint | null;
    chain?: (c: LiteSvmChain) => DripChain;
    /** Default: Privy identity tokens signed by test/identity.ts's key. */
    identity?: DripIdentity;
  } = {},
) {
  const { db: given, balance: funds, pool: stake, chain: wrap, ...options } = o;
  const svm = new LiteSvmChain(new LiteSVM());
  const keypair = Keypair.generate();
  svm.airdrop(keypair.publicKey, (funds ?? 10 * SOL) / SOL);
  // The pool, created and filled by a minter that pays for it (as ops does from the faucet).
  const minter = Keypair.generate();
  svm.airdrop(minter.publicKey, 1);
  setCollateralMint(svm.svm, minter.publicKey);
  const pool = getAssociatedTokenAddressSync(COLLATERAL_MINT, keypair.publicKey);
  const mint = (to: PublicKey, owner: PublicKey, amount: bigint) =>
    svm.send(
      [
        createAssociatedTokenAccountIdempotentInstruction(minter.publicKey, to, owner, COLLATERAL_MINT),
        ...(amount > 0n ? [createMintToInstruction(COLLATERAL_MINT, to, minter.publicKey, amount)] : []),
      ],
      [minter],
    );
  if (stake !== null) await mint(pool, keypair.publicKey, stake ?? 1000n * (options.collateral ?? DRIP_COLLATERAL));
  const db = given ?? openDatabase(":memory:");
  const lines: string[] = [];
  const clock = { now: 1_800_000_000 };
  const make = (database: Database, chain: DripChain) =>
    Drip.open({
      db: database,
      chain,
      keypair,
      log: lineLogger((l) => lines.push(l)),
      identity,
      ...LIMITS,
      collateral: DRIP_COLLATERAL,
      waitMs: 2_000,
      clock: () => clock.now,
      ...options,
    });
  const drip = await make(db, wrap ? wrap(svm) : svm);
  const balance = async (p: PublicKey) => (await svm.accounts([p]))[0]?.lamports ?? 0;
  /** `owner`'s collateral (its associated account's), null if it has no account. */
  const tokens = (owner: PublicKey) => tokenBalance(svm, getAssociatedTokenAddressSync(COLLATERAL_MINT, owner));
  const rows = (d: Database = db) =>
    d.query("SELECT signature, wallet, client, state FROM drips ORDER BY requested_at, rowid").all() as {
      signature: string;
      wallet: string;
      client: string;
      state: string;
    }[];
  /** Each recorded send's cost, oldest first. */
  const costs = () =>
    (db.query("SELECT lamports FROM drips ORDER BY requested_at, rowid").all() as { lamports: number }[]).map(
      (r) => r.lamports,
    );
  return { svm, keypair, minter, pool, mint, db, drip, make, clock, lines, balance, tokens, rows, costs };
}

/**
 * The player loses: sends all its collateral away (and, with `sol`, all but 0.001 SOL; with `close`, closes its
 * emptied collateral account, its rent coming back to it).
 */
async function lose(s: Awaited<ReturnType<typeof setup>>, player: Keypair, o: { sol?: boolean; close?: boolean } = {}) {
  const sink = Keypair.generate().publicKey;
  const sinkAccount = getAssociatedTokenAddressSync(COLLATERAL_MINT, sink);
  await s.mint(sinkAccount, sink, 0n);
  const account = getAssociatedTokenAddressSync(COLLATERAL_MINT, player.publicKey);
  const held = (await s.tokens(player.publicKey))!;
  await s.svm.send(
    [
      createTransferCheckedInstruction(
        account,
        COLLATERAL_MINT,
        sinkAccount,
        player.publicKey,
        held,
        COLLATERAL_DECIMALS,
      ),
      ...(o.close ? [createCloseAccountInstruction(account, player.publicKey, player.publicKey)] : []),
    ],
    [player],
  );
  if (o.sol) {
    const left = await s.balance(player.publicKey);
    await s.svm.send(
      [SystemProgram.transfer({ fromPubkey: player.publicKey, toPubkey: sink, lamports: left - SOL / 1000 - 5_000 })],
      [player],
    );
  }
}

const wallet = () => Keypair.generate().publicKey.toBase58();
/** A request for `w` by the signed-in player whose embedded wallet it is (its own player: test/identity.ts). */
const ask = async (drip: Drip, w: string, client: string | null) => drip.request(w, client, await idToken(w));
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("not refused");
    },
    (e) => {
      if (!(e instanceof DripRefused)) throw e;
      return { status: e.status, code: e.code, retryAfter: e.retryAfter };
    },
  );

describe("one drip", () => {
  test("0.01 SOL and the play stake in one transaction, confirmed, at its cost; no second until a continue", async () => {
    const { drip, balance, tokens, rows, keypair, pool, svm } = await setup();
    expect(drip.cost).toBe(COST);
    const w = wallet();
    const before = await balance(keypair.publicKey);
    const pooled = (await tokenBalance(svm, pool))!;
    const r = await ask(drip, w, "203.0.113.7");
    expect(r).toMatchObject({
      kind: "first",
      lamports: DRIP_LAMPORTS,
      collateral: DRIP_COLLATERAL.toString(),
      status: "confirmed",
    });
    expect(await balance(new PublicKey(w))).toBe(DRIP_LAMPORTS);
    expect(await tokens(new PublicKey(w))).toBe(DRIP_COLLATERAL);
    expect(await tokenBalance(svm, pool)).toBe(pooled - DRIP_COLLATERAL);
    // The drip wallet paid the SOL, the player's collateral account and the fee: exactly the cost it counts.
    expect(await balance(keypair.publicKey)).toBe(before - COST);
    expect(rows()).toEqual([{ signature: r.signature, wallet: w, client: "203.0.113.7", state: "landed" }]);
    expect(await svm.fate({ signature: r.signature, lastValidBlockHeight: 1e9 })).toBe("confirmed");
    // Funded: the next send is a continue, not due for 6 h.
    expect(await refusal(ask(drip, w, "198.51.100.1"))).toEqual({
      status: 429,
      code: "continueTooSoon",
      retryAfter: DRIP_CONTINUE_SECS,
    });
  });

  test("a player who already has a collateral account keeps it, gets the stake added, and costs no rent", async () => {
    const { drip, tokens, mint, balance, keypair, costs } = await setup();
    const w = Keypair.generate().publicKey;
    await mint(getAssociatedTokenAddressSync(COLLATERAL_MINT, w), w, 7n);
    const before = await balance(keypair.publicKey);
    expect((await ask(drip, w.toBase58(), "203.0.113.7")).status).toBe("confirmed");
    expect(await tokens(w)).toBe(7n + DRIP_COLLATERAL);
    expect(costs()).toEqual([DRIP_LAMPORTS + DRIP_FEE_LAMPORTS]);
    expect(await balance(keypair.publicKey)).toBe(before - DRIP_LAMPORTS - DRIP_FEE_LAMPORTS);
  });

  test("refuses what is not a fresh keypair's canonical address, and an unknown client", async () => {
    const { drip, svm, keypair, rows } = await setup();
    const offCurve = PublicKey.findProgramAddressSync([Buffer.from("x")], PublicKey.default)[0].toBase58();
    const funded = Keypair.generate().publicKey;
    svm.airdrop(funded, 0.005);
    const nonCanonical = "1" + wallet();
    for (const [w, code] of [
      ["not a key", "invalidWallet"],
      [nonCanonical, "invalidWallet"],
      [offCurve, "invalidWallet"],
      [keypair.publicKey.toBase58(), "invalidWallet"],
    ] as const)
      expect(await refusal(ask(drip, w, "203.0.113.7"))).toMatchObject({ status: 400, code });
    expect(await refusal(ask(drip, wallet(), null))).toMatchObject({ status: 400, code: "unidentifiedClient" });
    expect(await refusal(ask(drip, funded.toBase58(), "203.0.113.7"))).toMatchObject({
      status: 409,
      code: "walletFunded",
    });
    expect(rows()).toEqual([]);
  });

  test("recorded pending, with its signature, before anything is broadcast", async () => {
    let seen: unknown[] = [];
    const s = await setup({
      chain: (c) => ({
        accounts: (a) => c.accounts(a),
        prepare: (i, k) => c.prepare(i, k),
        fate: (t) => c.fate(t),
        broadcast: (tx) => {
          seen = s.rows().map((r) => [r.signature, r.state]);
          expect(seen).toEqual([[tx.signature, "pending"]]);
          return c.broadcast(tx);
        },
      }),
    });
    const r = await ask(s.drip, wallet(), "203.0.113.7");
    expect(seen).toEqual([[r.signature, "pending"]]);
  });

  test("the keypair is never logged, and a bad keypair file is refused without quoting it", async () => {
    const { drip, lines, keypair } = await setup();
    await ask(drip, wallet(), "203.0.113.7");
    const secret = base58.encode(keypair.secretKey);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(secret);
    expect(lines.join("\n")).not.toContain(JSON.stringify(Array.from(keypair.secretKey)).slice(1, 40));

    const dir = mkdtempSync(join(tmpdir(), "drip-key-"));
    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify(Array.from(keypair.secretKey)));
    expect(loadKeypair(good).publicKey.equals(keypair.publicKey)).toBe(true);
    const short = join(dir, "short.json");
    writeFileSync(short, JSON.stringify(Array.from(keypair.secretKey.slice(0, 63))));
    const err = (() => {
      try {
        loadKeypair(short);
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(err).toContain("not a keypair");
    expect(err).not.toContain(String(keypair.secretKey[0]) + ",");
    const torn = join(dir, "torn.json");
    const bytes = Array.from(keypair.secretKey);
    bytes[63] = (bytes[63]! + 1) % 256;
    writeFileSync(torn, JSON.stringify(bytes));
    expect(() => loadKeypair(torn)).toThrow("does not match");
  });
});

describe("limits", () => {
  test("per client per hour, counted from recorded sends; Retry-After when the oldest leaves the hour", async () => {
    const { drip, clock } = await setup({ perClientPerHour: 2 });
    await ask(drip, wallet(), "203.0.113.7");
    clock.now += 600;
    await ask(drip, wallet(), "203.0.113.7");
    expect(await refusal(ask(drip, wallet(), "203.0.113.7"))).toEqual({
      status: 429,
      code: "clientLimit",
      retryAfter: 3_000,
    });
    await ask(drip, wallet(), "198.51.100.1");
    clock.now += 3_000;
    await ask(drip, wallet(), "203.0.113.7");
  });

  test("an IPv6 /48 is limited across its /64s, attempts and drips", async () => {
    const { drip } = await setup({ perClientPerHour: 2, perSitePerHour: 3, attemptsPerClientPerMinute: 2 });
    for (const sub of [1, 2, 3]) await ask(drip, wallet(), `2001:db8:7:${sub}::/64`);
    expect(await refusal(ask(drip, wallet(), "2001:db8:7:4::/64"))).toMatchObject({
      status: 429,
      code: "clientLimit",
      retryAfter: 3600,
    });
    expect((await ask(drip, wallet(), "2001:db8:8:1::/64")).status).toBe("confirmed");
    // Attempts: 4 × 2 a minute per /48, whatever the /64s: the ninth in the minute is refused before anything is read.
    for (const sub of [5, 6, 7, 8]) await refusal(ask(drip, wallet(), `2001:db8:7:${sub}::/64`));
    expect(await refusal(ask(drip, wallet(), "2001:db8:7:9::/64"))).toMatchObject({
      status: 429,
      code: "tooManyAttempts",
    });
  });

  test("global hourly and daily budgets, over sliding windows", async () => {
    const { drip, clock } = await setup({ hourlyLamports: 2 * COST, dailyLamports: 3 * COST });
    await ask(drip, wallet(), "198.51.100.1");
    clock.now += 100;
    await ask(drip, wallet(), "198.51.100.2");
    expect(await refusal(ask(drip, wallet(), "198.51.100.3"))).toEqual({
      status: 503,
      code: "hourlyBudget",
      retryAfter: 3_500,
    });
    clock.now += 3_500;
    await ask(drip, wallet(), "198.51.100.3");
    expect(await refusal(ask(drip, wallet(), "198.51.100.4"))).toMatchObject({ status: 503, code: "hourlyBudget" });
    clock.now += 3_600;
    expect(await refusal(ask(drip, wallet(), "198.51.100.4"))).toEqual({
      status: 503,
      code: "dailyBudget",
      retryAfter: 86_400 - 3_600 - 3_600,
    });
    clock.now += 86_400 - 7_200;
    await ask(drip, wallet(), "198.51.100.4");

    // A budget that is not a whole number of drips is never overrun (at each drip's whole cost: rent and fee included).
    const odd = await setup({ hourlyLamports: 3 * COST - 1 });
    await ask(odd.drip, wallet(), "198.51.100.1");
    await ask(odd.drip, wallet(), "198.51.100.2");
    expect(await refusal(ask(odd.drip, wallet(), "198.51.100.3"))).toMatchObject({ code: "hourlyBudget" });
  });

  test("budgets, the client limit and once-per-wallet survive a restart", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "drip-db-")), "api.db");
    const first = await setup({ db: openDatabase(path), hourlyLamports: 2 * COST, perClientPerHour: 1 });
    const w = wallet();
    await ask(first.drip, w, "203.0.113.7");
    await ask(first.drip, wallet(), "198.51.100.1");
    first.drip.close();
    first.db.close();

    const db = openDatabase(path);
    const again = await first.make(db, first.svm);
    expect(await refusal(ask(again, w, "192.0.2.1"))).toMatchObject({ code: "continueTooSoon" });
    expect(await refusal(ask(again, wallet(), "203.0.113.7"))).toMatchObject({ code: "clientLimit" });
    expect(await refusal(ask(again, wallet(), "192.0.2.1"))).toMatchObject({ code: "hourlyBudget" });
    db.close();
  });

  test("the reserve: never below it, counting the sends still pending", async () => {
    const reserve = SOL / 10;
    const room = reserve + 3 * COST - 1;
    // Broadcasts never settle here: every send stays pending.
    const s = await setup({
      balance: room,
      waitMs: 10,
      chain: (c) => ({ ...bound(c), broadcast: () => new Promise(() => {}) }),
    });
    expect((await ask(s.drip, wallet(), "198.51.100.1")).status).toBe("pending");
    expect((await ask(s.drip, wallet(), "198.51.100.2")).status).toBe("pending");
    expect(await refusal(ask(s.drip, wallet(), "198.51.100.3"))).toMatchObject({ status: 503, code: "reserveLow" });
    expect(s.lines.some((l) => l.includes("ERROR") && l.includes("reserve"))).toBe(true);
    expect(s.rows().map((r) => r.state)).toEqual(["pending", "pending"]);
  });

  test("the pool: never past it, counting the sends still pending; nothing is sent without the stake", async () => {
    const s = await setup({
      pool: 3n * DRIP_COLLATERAL - 1n,
      waitMs: 10,
      chain: (c) => ({ ...bound(c), broadcast: () => new Promise(() => {}) }),
    });
    expect((await ask(s.drip, wallet(), "198.51.100.1")).status).toBe("pending");
    expect((await ask(s.drip, wallet(), "198.51.100.2")).status).toBe("pending");
    const w = wallet();
    expect(await refusal(ask(s.drip, w, "198.51.100.3"))).toMatchObject({ status: 503, code: "poolLow" });
    expect(s.lines.some((l) => l.includes("ERROR") && l.includes("pool"))).toBe(true);
    expect(s.rows().map((r) => r.state)).toEqual(["pending", "pending"]);
    expect(await s.balance(new PublicKey(w))).toBe(0);
    // A drip wallet with no pool account at all has a pool of nothing, refused the same way.
    const none = await setup({ pool: null });
    expect(await refusal(ask(none.drip, wallet(), "198.51.100.1"))).toMatchObject({ code: "poolLow" });
  });

  test("a transfer whose stake fails sends no SOL either: one transaction", async () => {
    // The pool is drained between prepare and broadcast: the transaction executes and fails as a whole.
    const s = await setup({
      chain: (c) => ({
        ...bound(c),
        broadcast: async (tx) => {
          const sink = Keypair.generate().publicKey;
          const left = (await tokenBalance(c, s.pool))!;
          await s.mint(getAssociatedTokenAddressSync(COLLATERAL_MINT, sink), sink, 0n);
          await c.send(
            [
              createTransferCheckedInstruction(
                s.pool,
                COLLATERAL_MINT,
                getAssociatedTokenAddressSync(COLLATERAL_MINT, sink),
                s.keypair.publicKey,
                left,
                COLLATERAL_DECIMALS,
              ),
            ],
            [s.keypair],
          );
          return c.broadcast(tx);
        },
      }),
    });
    const w = Keypair.generate().publicKey;
    expect(await refusal(ask(s.drip, w.toBase58(), "203.0.113.7"))).toMatchObject({
      status: 502,
      code: "dripFailed",
    });
    expect(s.rows().map((r) => r.state)).toEqual(["failed"]);
    expect(await s.balance(w)).toBe(0);
    expect(await s.tokens(w)).toBeNull();
  });

  test("the status serves the balances last read, by a drip or the reconciler, never on request", async () => {
    const s = await setup();
    expect(s.drip.status().balances).toBeNull();
    await s.drip.reconcile();
    expect(s.drip.status().balances).toEqual({
      at: s.clock.now,
      lamports: 10 * SOL,
      collateral: (1000n * DRIP_COLLATERAL).toString(),
      dripsLeft: { sol: Math.floor((10 * SOL - LIMITS.reserveLamports) / COST), pool: 1000 },
    });
    // The pool is refilled; the status shows it at the next read.
    s.clock.now += 30;
    await s.mint(s.pool, s.keypair.publicKey, DRIP_COLLATERAL);
    expect(s.drip.status().balances?.dripsLeft.pool).toBe(1000);
    await s.drip.reconcile();
    expect(s.drip.status().balances).toMatchObject({ at: s.clock.now, dripsLeft: { pool: 1001 } });
  });

  test("the reserve is checked again where the send is recorded, against the balance read", async () => {
    const room = SOL / 10 + 2 * COST;
    let other: (() => void) | null = null;
    // While this request prepares, another writer records a pending send (what the drip lock exists to prevent): the
    // balance this request read no longer covers both.
    const s = await setup({
      balance: room,
      waitMs: 10,
      chain: (c) => ({
        ...bound(c),
        broadcast: () => new Promise(() => {}),
        prepare: async (i, k) => {
          other?.();
          return c.prepare(i, k);
        },
      }),
    });
    expect((await ask(s.drip, wallet(), "198.51.100.1")).status).toBe("pending");
    other = () =>
      s.db
        .query(
          `INSERT INTO drips (signature, wallet, client, lamports, collateral, last_valid_block_height, requested_at, state)
           VALUES ('elsewhere', ?, '192.0.2.99', ?, ?, 1000, ?, 'pending')`,
        )
        .run(wallet(), COST, DRIP_COLLATERAL.toString(), s.clock.now);
    expect(await refusal(ask(s.drip, wallet(), "198.51.100.2"))).toMatchObject({ status: 503, code: "reserveLow" });
    expect(s.rows().map((r) => [r.signature === "elsewhere", r.state])).toEqual([
      [false, "pending"],
      [true, "pending"],
    ]);
  });

  test("one drip per database: a second instance, in this process or another, refuses to start", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "drip-db-")), "api.db");
    const first = await setup({ db: openDatabase(path) });
    const second = openDatabase(path);
    await expect(first.make(second, first.svm)).rejects.toThrow(DripLocked);
    const script = `import { lockDrip } from ${JSON.stringify(join(import.meta.dir, "../src/drip.ts"))};
      try { lockDrip(${JSON.stringify(path)}); console.log("locked"); } catch (e) { console.log(e.name); }`;
    const other = Bun.spawnSync(["bun", "-e", script]);
    expect(other.stdout.toString().trim()).toBe("DripLocked");
    // Released when the drip closes (or its process ends): the next one starts.
    first.drip.close();
    expect(Bun.spawnSync(["bun", "-e", script]).stdout.toString().trim()).toBe("locked");
    const next = await first.make(second, first.svm);
    expect((await ask(next, wallet(), "203.0.113.7")).status).toBe("confirmed");
    expect(await refusal(ask(first.drip, wallet(), "203.0.113.8"))).toMatchObject({ code: "dripDisabled" });
    next.close();
  });

  test("concurrent requests take turns: one wallet is dripped once, a budget is never overrun", async () => {
    const { drip, rows, balance } = await setup({ hourlyLamports: 3 * COST });
    const w = wallet();
    const same = await Promise.allSettled([1, 2, 3].map((i) => ask(drip, w, `198.51.100.${i}`)));
    expect(same.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await balance(new PublicKey(w))).toBe(DRIP_LAMPORTS);
    const many = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => ask(drip, wallet(), `192.0.2.${i}`)));
    expect(many.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(rows().filter((r) => r.state === "landed")).toHaveLength(3);
  });

  test("attempts per client are limited before anything is read; too many waiting is busy", async () => {
    const { drip } = await setup({ attemptsPerClientPerMinute: 2 });
    const w = wallet();
    await ask(drip, w, "203.0.113.7");
    expect(await refusal(ask(drip, w, "203.0.113.7"))).toMatchObject({ code: "continueTooSoon" });
    expect(await refusal(ask(drip, wallet(), "203.0.113.7"))).toMatchObject({
      status: 429,
      code: "tooManyAttempts",
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let gated = false;
    const slow = await setup({
      maxQueued: 2,
      chain: (c) => ({ ...bound(c), accounts: async (a) => (gated && (await gate), c.accounts(a)) }),
    });
    gated = true;
    // A request takes its place in line once its identity is checked, so the third to be checked finds two waiting
    // (the first held at its balance read by the gate): it alone is refused, at once.
    const three = [1, 2, 3].map((i) =>
      ask(slow.drip, wallet(), `192.0.2.${i}`).then(
        (r) => r.status,
        (e) => `${(e as DripRefused).status} ${(e as DripRefused).code}`,
      ),
    );
    expect(await Promise.race(three)).toBe("503 busy");
    release();
    expect((await Promise.all(three)).sort()).toEqual(["503 busy", "confirmed", "confirmed"]);
  });
});

/** The LiteSVM chain's drip methods, bound (to override one). */
const bound = (c: LiteSvmChain): DripChain => ({
  accounts: (a) => c.accounts(a),
  prepare: (i, k) => c.prepare(i, k),
  broadcast: (t) => c.broadcast(t),
  fate: (t) => c.fate(t),
});

describe("continues", () => {
  const HOURS_6 = DRIP_CONTINUE_SECS;

  test("a funded wallet that lost its stake continues after 6 h: the stake, and SOL only if it has none", async () => {
    const s = await setup();
    const player = Keypair.generate();
    const w = player.publicKey.toBase58();
    expect((await ask(s.drip, w, "203.0.113.7")).kind).toBe("first");
    await lose(s, player);
    s.clock.now += HOURS_6;
    const before = await s.balance(s.keypair.publicKey);
    const sol = await s.balance(player.publicKey);
    // It still holds fee SOL: the stake only, into its existing account, costing the fee alone.
    const r = await ask(s.drip, w, "203.0.113.7");
    expect(r).toMatchObject({
      kind: "continue",
      lamports: 0,
      collateral: DRIP_COLLATERAL.toString(),
      status: "confirmed",
    });
    expect(await s.tokens(player.publicKey)).toBe(DRIP_COLLATERAL);
    expect(await s.balance(player.publicKey)).toBe(sol);
    expect(s.costs()).toEqual([COST, DRIP_FEE_LAMPORTS]);
    expect(await s.balance(s.keypair.publicKey)).toBe(before - DRIP_FEE_LAMPORTS);
    // The next one is 6 h after this one.
    expect(await refusal(ask(s.drip, w, "203.0.113.7"))).toEqual({
      status: 429,
      code: "continueTooSoon",
      retryAfter: HOURS_6,
    });

    // Out of SOL too, with its collateral account closed: the SOL, the account and the stake, at what they cost.
    await lose(s, player, { sol: true, close: true });
    s.clock.now += HOURS_6;
    const before2 = await s.balance(s.keypair.publicKey);
    const again = await ask(s.drip, w, "203.0.113.7");
    expect(again).toMatchObject({ kind: "continue", lamports: DRIP_LAMPORTS, status: "confirmed" });
    expect(await s.tokens(player.publicKey)).toBe(DRIP_COLLATERAL);
    expect(s.costs()).toEqual([COST, DRIP_FEE_LAMPORTS, COST]);
    expect(await s.balance(s.keypair.publicKey)).toBe(before2 - COST);
  });

  test("too soon: Retry-After is the seconds until it is due; still playing: refused, nothing read twice", async () => {
    const s = await setup();
    const player = Keypair.generate();
    const w = player.publicKey.toBase58();
    await ask(s.drip, w, "203.0.113.7");
    s.clock.now += HOURS_6 - 1;
    expect(await refusal(ask(s.drip, w, "203.0.113.7"))).toEqual({
      status: 429,
      code: "continueTooSoon",
      retryAfter: 1,
    });
    s.clock.now += 1;
    // Its stake is untouched: it is still playing.
    expect(await refusal(ask(s.drip, w, "203.0.113.7"))).toMatchObject({ status: 409, code: "stillPlaying" });
    // Down to just under 1 mUSDC is a lost stake.
    const sink = Keypair.generate().publicKey;
    await s.mint(getAssociatedTokenAddressSync(COLLATERAL_MINT, sink), sink, 0n);
    await s.svm.send(
      [
        createTransferCheckedInstruction(
          getAssociatedTokenAddressSync(COLLATERAL_MINT, player.publicKey),
          COLLATERAL_MINT,
          getAssociatedTokenAddressSync(COLLATERAL_MINT, sink),
          player.publicKey,
          DRIP_COLLATERAL - CONTINUE_BELOW_COLLATERAL,
          COLLATERAL_DECIMALS,
        ),
      ],
      [player],
    );
    expect(await refusal(ask(s.drip, w, "203.0.113.7"))).toMatchObject({ code: "stillPlaying" });
    await lose(s, player);
    expect((await ask(s.drip, w, "203.0.113.7")).kind).toBe("continue");
    expect(s.rows().map((r) => r.state)).toEqual(["landed", "landed"]);
  });

  test("a wallet out of fee SOL cannot play either: it continues though it still has play money", async () => {
    const s = await setup();
    const player = Keypair.generate();
    const w = player.publicKey.toBase58();
    await ask(s.drip, w, "203.0.113.7");
    s.clock.now += HOURS_6;
    expect(await refusal(ask(s.drip, w, "203.0.113.7"))).toMatchObject({ code: "stillPlaying" });
    // Its SOL spent (its open tickets' account rent, say), its stake kept.
    const sink = Keypair.generate().publicKey;
    const left = await s.balance(player.publicKey);
    await s.svm.send(
      [SystemProgram.transfer({ fromPubkey: player.publicKey, toPubkey: sink, lamports: left - SOL / 1000 - 5_000 })],
      [player],
    );
    expect(await ask(s.drip, w, "203.0.113.7")).toMatchObject({ kind: "continue", lamports: DRIP_LAMPORTS });
  });

  test("stakes handed out are capped per hour and per day, whatever each send costs", async () => {
    const s = await setup({ hourlyStakes: 2, dailyStakes: 3 });
    const players = [1, 2, 3, 4].map(() => Keypair.generate());
    await ask(s.drip, players[0]!.publicKey.toBase58(), "198.51.100.1");
    s.clock.now += 10;
    await ask(s.drip, players[1]!.publicKey.toBase58(), "198.51.100.2");
    expect(await refusal(ask(s.drip, players[2]!.publicKey.toBase58(), "198.51.100.3"))).toEqual({
      status: 503,
      code: "hourlyBudget",
      // When the older of the hour's two sends leaves the window.
      retryAfter: 3_590,
    });
    s.clock.now += 3_600;
    await ask(s.drip, players[2]!.publicKey.toBase58(), "198.51.100.3");
    expect(await refusal(ask(s.drip, players[3]!.publicKey.toBase58(), "198.51.100.4"))).toMatchObject({
      status: 503,
      code: "dailyBudget",
    });
  });

  test("concurrent continues for one wallet: one is sent, the others wait for it as in flight", async () => {
    // The send that goes first is held at its broadcast until the others are answered, so they find it in flight.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let holding = false;
    const s = await setup({
      chain: (c) => ({ ...bound(c), broadcast: async (t) => (holding && (await held), c.broadcast(t)) }),
    });
    const player = Keypair.generate();
    const w = player.publicKey.toBase58();
    await ask(s.drip, w, "203.0.113.7");
    await lose(s, player);
    s.clock.now += HOURS_6;
    holding = true;
    const refused: string[] = [];
    let othersAnswered!: () => void;
    const answered = new Promise<void>((r) => (othersAnswered = r));
    const all = [1, 2, 3].map((i) =>
      ask(s.drip, w, `198.51.100.${i}`).then(
        (r) => r.kind,
        (e) => {
          refused.push((e as DripRefused).code);
          if (refused.length === 2) othersAnswered();
          return (e as DripRefused).code;
        },
      ),
    );
    await answered;
    expect(refused).toEqual(["dripInProgress", "dripInProgress"]);
    release();
    expect((await Promise.all(all)).sort()).toEqual(["continue", "dripInProgress", "dripInProgress"]);
    expect(await s.tokens(player.publicKey)).toBe(DRIP_COLLATERAL);
  });

  test("the continue rule is checked again where the send is recorded", async () => {
    let other: (() => void) | null = null;
    // While this continue prepares, another writer records a send to the same wallet (what the drip lock prevents).
    const s = await setup({
      chain: (c) => ({
        ...bound(c),
        prepare: async (i, k) => {
          other?.();
          return c.prepare(i, k);
        },
      }),
    });
    const player = Keypair.generate();
    const w = player.publicKey.toBase58();
    await ask(s.drip, w, "203.0.113.7");
    await lose(s, player);
    s.clock.now += HOURS_6;
    other = () =>
      s.db
        .query(
          `INSERT INTO drips (signature, wallet, client, lamports, collateral, last_valid_block_height, requested_at, state)
           VALUES ('elsewhere', ?, '192.0.2.99', 1, '1', 1000, ?, 'landed')`,
        )
        .run(w, s.clock.now);
    expect(await refusal(ask(s.drip, w, "198.51.100.2"))).toMatchObject({ status: 429, code: "continueTooSoon" });
    expect(await s.tokens(player.publicKey)).toBe(0n);
  });

  test("continues count against the budgets and the reserve at what they cost", async () => {
    const s = await setup({ hourlyLamports: COST + 2 * DRIP_FEE_LAMPORTS - 1, continueSecs: 60 });
    const player = Keypair.generate();
    const w = player.publicKey.toBase58();
    await ask(s.drip, w, "203.0.113.7");
    for (const expected of ["continue", "hourlyBudget"]) {
      await lose(s, player);
      s.clock.now += 60;
      const r: string = await ask(s.drip, w, "203.0.113.7").then(
        (x) => x.kind,
        (e) => (e as DripRefused).code,
      );
      expect(r).toBe(expected);
    }
    expect(s.drip.status().hourly.spent).toBe(COST + DRIP_FEE_LAMPORTS);

    // The reserve: room for a first drip and one continue of the stake alone, less one lamport.
    for (const [extra, expected] of [
      [0, "continue"],
      [-1, "reserveLow"],
    ] as const) {
      const r = await setup({ balance: SOL / 10 + COST + DRIP_FEE_LAMPORTS + extra });
      const p = Keypair.generate();
      await ask(r.drip, p.publicKey.toBase58(), "203.0.113.7");
      await lose(r, p);
      r.clock.now += HOURS_6;
      const got = await ask(r.drip, p.publicKey.toBase58(), "203.0.113.7").then(
        (x) => x.kind,
        (e) => (e as DripRefused).code,
      );
      expect(got).toBe(expected);
    }
  });
});

describe("fate and reconciliation", () => {
  test("broadcast, then the process dies: after the restart the send is found landed and counted", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "drip-db-")), "api.db");
    let landed: PreparedTransaction | null = null;
    // The transaction lands; the process never learns (it dies before the broadcast returns).
    const s = await setup({
      db: openDatabase(path),
      waitMs: 10,
      hourlyLamports: COST,
      chain: (c) => ({
        ...bound(c),
        broadcast: async (tx) => {
          await c.broadcast(tx);
          landed = tx;
          return new Promise(() => {});
        },
      }),
    });
    const w = wallet();
    expect((await ask(s.drip, w, "203.0.113.7")).status).toBe("pending");
    expect(landed).not.toBeNull();
    expect(s.rows().map((r) => r.state)).toEqual(["pending"]);
    s.drip.close();
    s.db.close();

    const db = openDatabase(path);
    const restarted = await s.make(db, s.svm);
    // Before reconciling, the pending send already counts: nothing can be sent twice.
    expect(await refusal(ask(restarted, w, "192.0.2.1"))).toMatchObject({ code: "dripInProgress" });
    await restarted.reconcile();
    expect(s.rows(db).map((r) => r.state)).toEqual(["landed"]);
    expect(await refusal(ask(restarted, w, "192.0.2.1"))).toMatchObject({ code: "continueTooSoon" });
    expect(await refusal(ask(restarted, wallet(), "192.0.2.1"))).toMatchObject({ code: "hourlyBudget" });
    expect(await s.balance(new PublicKey(w))).toBe(DRIP_LAMPORTS);
    db.close();
  });

  test("recorded, never broadcast: pending until its blockhash expires, then expired, freeing wallet and budget", async () => {
    const s = await setup({
      waitMs: 10,
      hourlyLamports: COST,
      chain: (c) => ({ ...bound(c), broadcast: () => new Promise(() => {}) }),
    });
    const w = wallet();
    const first = await ask(s.drip, w, "203.0.113.7");
    expect(await refusal(ask(s.drip, wallet(), "198.51.100.1"))).toMatchObject({ code: "hourlyBudget" });
    s.svm.advanceBlocks(BLOCKHASH_VALID_BLOCKS);
    await s.drip.reconcile();
    expect(s.rows().map((r) => r.state)).toEqual(["pending"]);
    s.svm.advanceBlocks(1);
    await s.drip.reconcile();
    expect(s.rows().map((r) => r.state)).toEqual(["expired"]);
    // The expired bytes can never land; the wallet may ask again, and gets one new send.
    await expect(s.svm.broadcast({ ...first, bytes: new Uint8Array(), lastValidBlockHeight: 0 })).rejects.toThrow();
    const restarted = await s.make(s.db, s.svm);
    expect((await ask(restarted, w, "203.0.113.7")).status).toBe("confirmed");
    expect(s.rows().map((r) => r.state)).toEqual(["expired", "landed"]);
    expect(await s.balance(new PublicKey(w))).toBe(DRIP_LAMPORTS);
  });

  test("a send whose fate cannot be read stays pending and counts; one that executed and failed frees its wallet", async () => {
    let down = true;
    const s = await setup({
      waitMs: 1_000,
      chain: (c) => ({
        ...bound(c),
        fate: (t) => (down ? Promise.reject(new RpcUnavailable("down")) : c.fate(t)),
      }),
    });
    const w = wallet();
    expect((await ask(s.drip, w, "203.0.113.7")).status).toBe("pending");
    await s.drip.reconcile();
    expect(s.rows().map((r) => r.state)).toEqual(["pending"]);
    expect(await refusal(ask(s.drip, w, "198.51.100.1"))).toMatchObject({ code: "dripInProgress" });
    down = false;
    await s.drip.reconcile();
    expect(s.rows().map((r) => r.state)).toEqual(["landed"]);

    // Executed and failed: the drip wallet was drained between prepare and broadcast (it still pays the fee).
    const f = await setup({
      chain: (c) => ({
        ...bound(c),
        broadcast: async (tx) => {
          const left = (await c.accounts([f.keypair.publicKey]))[0]!.lamports;
          const sink = Keypair.generate().publicKey;
          await c.send(
            [SystemProgram.transfer({ fromPubkey: f.keypair.publicKey, toPubkey: sink, lamports: left - SOL / 1000 })],
            [f.keypair],
          );
          return c.broadcast(tx);
        },
      }),
    });
    const v = wallet();
    expect(await refusal(ask(f.drip, v, "203.0.113.7"))).toMatchObject({ status: 502, code: "dripFailed" });
    expect(f.rows().map((r) => r.state)).toEqual(["failed"]);
    expect(f.drip.status().hourly.spent).toBe(0);
  });
});

describe("who receives: a signed-in player's own wallet, one wallet per player, one player per wallet", () => {
  /** The players recorded for `w`'s sends, oldest first. */
  const playersOf = (db: Database, w: string) =>
    (
      db.query("SELECT player FROM drips WHERE wallet = ? ORDER BY requested_at, rowid").all(w) as {
        player: string | null;
      }[]
    ).map((r) => r.player);
  /** A send recorded before sends named their player: landed `ago` seconds before `now`, for no one. */
  const legacy = (db: Database, w: string, now: number, ago: number) =>
    db
      .query(
        `INSERT INTO drips (signature, wallet, client, lamports, collateral, last_valid_block_height, requested_at, state)
         VALUES (?, ?, '192.0.2.1', ?, ?, 1, ?, 'landed')`,
      )
      .run(`legacy-${w}`, w, COST, DRIP_COLLATERAL.toString(), now - ago);

  test("a player signed in by email or Google gets its embedded wallet's first drip, recorded as theirs", async () => {
    const s = await setup();
    const [a, b] = [wallet(), wallet()];
    const byEmail = await s.drip.request(a, "203.0.113.7", await idToken(a, { player: "did:privy:a" }));
    expect(byEmail).toMatchObject({ kind: "first", status: "confirmed" });
    const byGoogle = await idToken(b, { player: "did:privy:b", linked: [embedded(b), GOOGLE] });
    expect(await s.drip.request(b, "203.0.113.7", byGoogle)).toMatchObject({ kind: "first", status: "confirmed" });
    expect(await s.tokens(new PublicKey(b))).toBe(DRIP_COLLATERAL);
    expect([playersOf(s.db, a), playersOf(s.db, b)]).toEqual([["did:privy:a"], ["did:privy:b"]]);
  });

  test("no token, or not a valid token of this app, is 401 signInRequired: nothing read, nothing recorded", async () => {
    let reads = 0;
    const s = await setup({ chain: (c) => ({ ...bound(c), accounts: (a) => (reads++, c.accounts(a)) }) });
    reads = 0;
    const w = wallet();
    const otherKey = (await generateKeyPair("ES256")).privateKey;
    const bad = {
      none: null,
      malformed: "not.a.token",
      "signed by another key": await idToken(w, { key: otherKey }),
      "another issuer": await idToken(w, { issuer: "auth.example" }),
      "another app": await idToken(w, { audience: `${APP_ID}-other` }),
      expired: await idToken(w, { expiresIn: -1 }),
      "not a Privy user id": await idToken(w, { player: "someone" }),
      "linked accounts not JSON": await idToken(w, { claims: { linked_accounts: "[{" } }),
      "linked accounts not a list": await idToken(w, {
        claims: { linked_accounts: JSON.stringify({ type: "email" }) },
      }),
      "a linked wallet without its address": await idToken(w, {
        linked: [EMAIL, { type: "wallet", chain_type: "solana" }],
      }),
    };
    for (const [why, token] of Object.entries(bad))
      expect([why, await refusal(s.drip.request(w, "203.0.113.7", token))]).toEqual([
        why,
        { status: 401, code: "signInRequired", retryAfter: undefined },
      ]);
    expect([reads, s.rows()]).toEqual([0, []]);
    // Each counted against the client's attempts (checked first, so bad tokens cost the verifier at most that many
    // checks): its next request is refused before its token is looked at. A valid one from another client is served.
    expect(Object.keys(bad)).toHaveLength(10);
    expect(await refusal(ask(s.drip, w, "203.0.113.7"))).toMatchObject({ status: 429, code: "tooManyAttempts" });
    expect((await ask(s.drip, w, "198.51.100.1")).kind).toBe("first");
  });

  test("Privy's keys out of reach is no fault of the token: 503 identityUnavailable, Retry-After", async () => {
    const s = await setup({
      identity: new PrivyIdentity(APP_ID, async () => {
        throw new TypeError("fetch failed");
      }),
    });
    const w = wallet();
    expect(await refusal(ask(s.drip, w, "203.0.113.7"))).toEqual({
      status: 503,
      code: "identityUnavailable",
      retryAfter: 10,
    });
    expect(s.lines.some((l) => l.includes("WARN") && l.includes("fetch failed"))).toBe(true);
  });

  test("a guest (no email, no Google) is 403 signInRequired", async () => {
    const s = await setup();
    const w = wallet();
    for (const linked of [[embedded(w)], [embedded(w), { type: "phone", number: "+1 555 0100" }]])
      expect(await refusal(s.drip.request(w, "203.0.113.7", await idToken(w, { linked })))).toMatchObject({
        status: 403,
        code: "signInRequired",
      });
    expect(s.rows()).toEqual([]);
  });

  test("a wallet that is not one of the player's embedded Solana wallets is 403 notYourWallet", async () => {
    const s = await setup();
    const w = wallet();
    const own = wallet();
    for (const linked of [
      [EMAIL, embedded(own)],
      [EMAIL, embedded(own), { ...embedded(w), wallet_client_type: "phantom", connector_type: "solana_adapter" }],
      [EMAIL, { ...embedded(w), chain_type: "ethereum" }],
      [EMAIL],
    ])
      expect(await refusal(s.drip.request(w, "203.0.113.7", await idToken(own, { linked })))).toMatchObject({
        status: 403,
        code: "notYourWallet",
      });
    expect(s.rows()).toEqual([]);
  });

  test("one wallet per player: a second wallet for a player whose sends went to another is 409 playerHasWallet", async () => {
    const s = await setup();
    const [first, second] = [wallet(), wallet()];
    const token = await idToken(first, { player: "did:privy:p", linked: [EMAIL, embedded(first), embedded(second)] });
    expect((await s.drip.request(first, "203.0.113.7", token)).kind).toBe("first");
    expect(await refusal(s.drip.request(second, "198.51.100.1", token))).toEqual({
      status: 409,
      code: "playerHasWallet",
      retryAfter: undefined,
    });
    expect(playersOf(s.db, second)).toEqual([]);
  });

  test("one player per wallet: another player on a funded wallet is 409 walletTaken, even when a continue is due", async () => {
    const s = await setup();
    const player = Keypair.generate();
    const w = player.publicKey.toBase58();
    await ask(s.drip, w, "203.0.113.7");
    const another = await idToken(w, { player: "did:privy:another" });
    expect(await refusal(s.drip.request(w, "198.51.100.1", another))).toEqual({
      status: 409,
      code: "walletTaken",
      retryAfter: undefined,
    });
    await lose(s, player);
    s.clock.now += DRIP_CONTINUE_SECS;
    expect(await refusal(s.drip.request(w, "198.51.100.1", another))).toMatchObject({ code: "walletTaken" });
    expect((await ask(s.drip, w, "203.0.113.7")).kind).toBe("continue");
    expect(playersOf(s.db, w)).toEqual([playerOf(w), playerOf(w)]);
  });

  test("a failed or expired send makes no one's wallet: only sends that may land or have count", async () => {
    const s = await setup();
    const w = wallet();
    s.db
      .query(
        `INSERT INTO drips (signature, wallet, player, client, lamports, collateral, last_valid_block_height,
           requested_at, state)
         VALUES ('gone', ?, 'did:privy:earlier', '192.0.2.1', ?, ?, 1, ?, 'expired')`,
      )
      .run(w, COST, DRIP_COLLATERAL.toString(), s.clock.now - 60);
    expect((await ask(s.drip, w, "203.0.113.7")).kind).toBe("first");
  });

  test("a wallet funded before sends named their player is continued by the player who proves it theirs, then is theirs", async () => {
    const s = await setup();
    const w = wallet();
    legacy(s.db, w, s.clock.now, DRIP_CONTINUE_SECS);
    // Its stake is gone (it never had one here): a continue, for the player whose embedded wallet it is.
    const owner = await idToken(w, { player: "did:privy:owner" });
    expect(await s.drip.request(w, "203.0.113.7", owner)).toMatchObject({ kind: "continue", status: "confirmed" });
    expect(playersOf(s.db, w)).toEqual([null, "did:privy:owner"]);
    // Recorded as theirs: no one else's from now on, and they have no other wallet.
    s.clock.now += DRIP_CONTINUE_SECS;
    expect(
      await refusal(s.drip.request(w, "198.51.100.1", await idToken(w, { player: "did:privy:other" }))),
    ).toMatchObject({
      code: "walletTaken",
    });
    const second = wallet();
    const both = await idToken(w, { player: "did:privy:owner", linked: [EMAIL, embedded(w), embedded(second)] });
    expect(await refusal(s.drip.request(second, "198.51.100.1", both))).toMatchObject({ code: "playerHasWallet" });
  });

  test("the player rules are checked again where the send is recorded", async () => {
    let other: (() => void) | null = null;
    // While this request prepares, another writer records a send (what the drip lock exists to prevent).
    const s = await setup({
      chain: (c) => ({
        ...bound(c),
        prepare: async (i, k) => {
          other?.();
          return c.prepare(i, k);
        },
      }),
    });
    const record = (signature: string, w: string, player: string) =>
      s.db
        .query(
          `INSERT INTO drips (signature, wallet, player, client, lamports, collateral, last_valid_block_height,
             requested_at, state)
           VALUES (?, ?, ?, '192.0.2.99', ?, ?, 1000, ?, 'pending')`,
        )
        .run(signature, w, player, COST, DRIP_COLLATERAL.toString(), s.clock.now);
    // Another player's send to this wallet.
    const w = wallet();
    other = () => record("theirs", w, "did:privy:another");
    expect(await refusal(ask(s.drip, w, "203.0.113.7"))).toMatchObject({ status: 409, code: "walletTaken" });
    // This player's send to another wallet.
    const v = wallet();
    other = () => record("elsewhere", wallet(), playerOf(v));
    expect(await refusal(ask(s.drip, v, "203.0.113.7"))).toMatchObject({ status: 409, code: "playerHasWallet" });
    expect(
      s
        .rows()
        .map((r) => r.signature)
        .sort(),
    ).toEqual(["elsewhere", "theirs"]);
  });
});

describe("through the app", () => {
  /** POST /v1/drip for `w`, with the identity token of the signed-in player whose embedded wallet it is. */
  const post = async (request: ReturnType<typeof bareApp>["request"], w: string, ip: string | null, xff?: string) =>
    request("/v1/drip", {
      method: "POST",
      ip,
      headers: {
        "content-type": "application/json",
        "privy-id-token": await idToken(w),
        ...(xff ? { "x-forwarded-for": xff } : {}),
      },
      body: JSON.stringify({ wallet: w }),
    });

  test("POST /v1/drip, its refusals with codes and Retry-After, GET /v1/drip", async () => {
    const s = await setup({ perClientPerHour: 1 });
    const { request } = bareApp({ drip: s.drip });
    const w = wallet();
    const ok = await post(request, w, "203.0.113.7");
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      kind: "first",
      lamports: DRIP_LAMPORTS,
      collateral: DRIP_COLLATERAL.toString(),
      status: "confirmed",
    });
    const again = await post(request, w, "198.51.100.1");
    expect([again.status, again.body.code, again.headers.get("retry-after")]).toEqual([
      429,
      "continueTooSoon",
      String(DRIP_CONTINUE_SECS),
    ]);
    const limited = await post(request, wallet(), "203.0.113.7");
    expect([limited.status, limited.body.code, limited.headers.get("retry-after")]).toEqual([
      429,
      "clientLimit",
      "3600",
    ]);
    expect((await post(request, "nope", "203.0.113.7")).body.code).toBe("invalidWallet");
    expect((await post(request, wallet(), null)).body.code).toBe("unidentifiedClient");
    const extra = await request("/v1/drip", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: wallet(), amount: 1 }),
    });
    expect(extra.status).toBe(400);
    // The balances as the drip read them before its send, less that send (settled since).
    const status = (await request("/v1/drip")).body;
    expect(status).toEqual({
      enabled: true,
      wallet: s.keypair.publicKey.toBase58(),
      lamports: DRIP_LAMPORTS,
      collateral: DRIP_COLLATERAL.toString(),
      mint: COLLATERAL_MINT.toBase58(),
      pool: s.pool.toBase58(),
      cost: COST,
      continueSecs: DRIP_CONTINUE_SECS,
      continueBelow: CONTINUE_BELOW_COLLATERAL.toString(),
      perClientPerHour: 1,
      hourly: { budget: LIMITS.hourlyLamports, spent: COST },
      daily: { budget: LIMITS.dailyLamports, spent: COST },
      balances: {
        at: s.clock.now,
        lamports: 10 * SOL,
        collateral: (1000n * DRIP_COLLATERAL).toString(),
        dripsLeft: { sol: Math.floor((10 * SOL - LIMITS.reserveLamports - COST) / COST), pool: 999 },
      },
    });

    const off = bareApp({ drip: null });
    expect((await off.request("/v1/drip")).body).toEqual({ enabled: false });
    const disabled = await post(off.request, wallet(), "203.0.113.7");
    expect([disabled.status, disabled.body.code]).toEqual([503, "dripDisabled"]);
  });

  test("the identity token comes in privy-id-token: none is 401, a guest or another's wallet 403, by code", async () => {
    const s = await setup();
    const { request } = bareApp({ drip: s.drip });
    const w = wallet();
    const send = async (token?: string) => {
      const r = await request("/v1/drip", {
        method: "POST",
        headers: { "content-type": "application/json", ...(token === undefined ? {} : { "privy-id-token": token }) },
        body: JSON.stringify({ wallet: w }),
      });
      return [r.status, r.body.code];
    };
    expect(await send()).toEqual([401, "signInRequired"]);
    expect(await send(await idToken(w, { expiresIn: -60 }))).toEqual([401, "signInRequired"]);
    expect(await send(await idToken(w, { linked: [embedded(w)] }))).toEqual([403, "signInRequired"]);
    expect(await send(await idToken(wallet()))).toEqual([403, "notYourWallet"]);
    expect(await send(await idToken(w))).toEqual([200, undefined]);
    expect(await send(await idToken(w, { player: "did:privy:another" }))).toEqual([409, "walletTaken"]);
  });

  test("the client is the peer: X-Forwarded-For from an untrusted peer is ignored; IPv6 counts per /64", async () => {
    const s = await setup({ perClientPerHour: 1 });
    const { request } = bareApp({ drip: s.drip, trustedProxies: [parseCidr("10.0.0.0/8")] });
    expect((await post(request, wallet(), "203.0.113.7", "198.51.100.1")).status).toBe(200);
    expect((await post(request, wallet(), "203.0.113.7", "198.51.100.2")).body.code).toBe("clientLimit");
    expect((await post(request, wallet(), "2001:db8:7:7::1")).status).toBe(200);
    expect((await post(request, wallet(), "2001:db8:7:7:abcd::99")).body.code).toBe("clientLimit");
    expect((await post(request, wallet(), "2001:db8:7:8::1")).status).toBe(200);
    // Through the trusted proxy: the client it forwarded, and a client-written entry before it changes nothing.
    expect((await post(request, wallet(), "10.1.2.3", "192.0.2.50")).status).toBe(200);
    expect((await post(request, wallet(), "10.1.2.3", "192.0.2.51, 192.0.2.50")).body.code).toBe("clientLimit");
    expect(s.rows().map((r) => r.client)).toEqual([
      "203.0.113.7",
      "2001:db8:7:7::/64",
      "2001:db8:7:8::/64",
      "192.0.2.50",
    ]);
  });
});
