// The drip against LiteSVM (blockhashes expire by its block height): once per wallet, per-client and global budgets
// counted from the recorded sends (across restarts), the reserve, every refusal; a send is recorded before it is
// broadcast and only its fate settles it, so a send broadcast before a crash is found landed after the restart, one
// never broadcast expires and frees its wallet, and nothing is sent twice. The record re-checks every limit and the
// reserve in the transaction that records it, and one process serves a database's drip (a lock file). Through the app: the route, its client key
// (spoofed X-Forwarded-For ignored, IPv6 per /64) and Retry-After.

import type { Database } from "bun:sqlite";
import { BLOCKHASH_VALID_BLOCKS, LiteSvmChain } from "@parallax/chain/testing";
import { RpcUnavailable, type PreparedTransaction } from "@parallax/chain";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { LiteSVM } from "litesvm";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base58 } from "@scure/base";
import { openDatabase } from "../src/db";
import {
  Drip,
  DRIP_FEE_LAMPORTS,
  DRIP_LAMPORTS,
  DripLocked,
  DripRefused,
  loadKeypair,
  type DripChain,
  type DripOptions,
} from "../src/drip";
import { parseCidr } from "../src/limits";
import { lineLogger } from "../src/log";
import { bareApp } from "./harness";

const SOL = 1_000_000_000;
const LIMITS = {
  hourlyLamports: 100 * DRIP_LAMPORTS,
  dailyLamports: 1000 * DRIP_LAMPORTS,
  reserveLamports: SOL / 10,
  perClientPerHour: 100,
  perSitePerHour: 100,
};

/** A drip over a fresh LiteSVM with a funded drip wallet, a settable local clock, and its log lines. */
function setup(
  o: Partial<DripOptions> & { db?: Database; balance?: number; chain?: (c: LiteSvmChain) => DripChain } = {},
) {
  const { db: given, balance: funds, chain: wrap, ...options } = o;
  const svm = new LiteSvmChain(new LiteSVM());
  const keypair = Keypair.generate();
  svm.airdrop(keypair.publicKey, (funds ?? 10 * SOL) / SOL);
  const db = given ?? openDatabase(":memory:");
  const lines: string[] = [];
  const clock = { now: 1_800_000_000 };
  const make = (database: Database, chain: DripChain) =>
    new Drip({
      db: database,
      chain,
      keypair,
      log: lineLogger((l) => lines.push(l)),
      ...LIMITS,
      waitMs: 2_000,
      clock: () => clock.now,
      ...options,
    });
  const drip = make(db, wrap ? wrap(svm) : svm);
  const balance = async (p: PublicKey) => (await svm.accounts([p]))[0]?.lamports ?? 0;
  const rows = (d: Database = db) =>
    d.query("SELECT signature, wallet, client, state FROM drips ORDER BY requested_at, rowid").all() as {
      signature: string;
      wallet: string;
      client: string;
      state: string;
    }[];
  return { svm, keypair, db, drip, make, clock, lines, balance, rows };
}

const wallet = () => Keypair.generate().publicKey.toBase58();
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
  test("0.01 SOL, confirmed, once per wallet ever", async () => {
    const { drip, balance, rows, keypair, svm } = setup();
    const w = wallet();
    const before = await balance(keypair.publicKey);
    const r = await drip.request(w, "203.0.113.7");
    expect(r).toMatchObject({ lamports: DRIP_LAMPORTS, status: "confirmed" });
    expect(await balance(new PublicKey(w))).toBe(DRIP_LAMPORTS);
    expect(await balance(keypair.publicKey)).toBe(before - DRIP_LAMPORTS - DRIP_FEE_LAMPORTS);
    expect(rows()).toEqual([{ signature: r.signature, wallet: w, client: "203.0.113.7", state: "landed" }]);
    expect(await svm.fate({ signature: r.signature, lastValidBlockHeight: 1e9 })).toBe("confirmed");
    expect(await refusal(drip.request(w, "198.51.100.1"))).toMatchObject({ status: 409, code: "alreadyDripped" });
  });

  test("refuses what is not a fresh keypair's canonical address, and an unknown client", async () => {
    const { drip, svm, keypair, rows } = setup();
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
      expect(await refusal(drip.request(w, "203.0.113.7"))).toMatchObject({ status: 400, code });
    expect(await refusal(drip.request(wallet(), null))).toMatchObject({ status: 400, code: "unidentifiedClient" });
    expect(await refusal(drip.request(funded.toBase58(), "203.0.113.7"))).toMatchObject({
      status: 409,
      code: "walletFunded",
    });
    expect(rows()).toEqual([]);
  });

  test("recorded pending, with its signature, before anything is broadcast", async () => {
    let seen: unknown[] = [];
    const s = setup({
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
    const r = await s.drip.request(wallet(), "203.0.113.7");
    expect(seen).toEqual([[r.signature, "pending"]]);
  });

  test("the keypair is never logged, and a bad keypair file is refused without quoting it", async () => {
    const { drip, lines, keypair } = setup();
    await drip.request(wallet(), "203.0.113.7");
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
    const { drip, clock } = setup({ perClientPerHour: 2 });
    await drip.request(wallet(), "203.0.113.7");
    clock.now += 600;
    await drip.request(wallet(), "203.0.113.7");
    expect(await refusal(drip.request(wallet(), "203.0.113.7"))).toEqual({
      status: 429,
      code: "clientLimit",
      retryAfter: 3_000,
    });
    await drip.request(wallet(), "198.51.100.1");
    clock.now += 3_000;
    await drip.request(wallet(), "203.0.113.7");
  });

  test("an IPv6 /48 is limited across its /64s, attempts and drips", async () => {
    const { drip } = setup({ perClientPerHour: 2, perSitePerHour: 3, attemptsPerClientPerMinute: 2 });
    for (const sub of [1, 2, 3]) await drip.request(wallet(), `2001:db8:7:${sub}::/64`);
    expect(await refusal(drip.request(wallet(), "2001:db8:7:4::/64"))).toMatchObject({
      status: 429,
      code: "clientLimit",
      retryAfter: 3600,
    });
    expect((await drip.request(wallet(), "2001:db8:8:1::/64")).status).toBe("confirmed");
    // Attempts: 4 × 2 a minute per /48, whatever the /64s: the ninth in the minute is refused before anything is read.
    for (const sub of [5, 6, 7, 8]) await refusal(drip.request(wallet(), `2001:db8:7:${sub}::/64`));
    expect(await refusal(drip.request(wallet(), "2001:db8:7:9::/64"))).toMatchObject({
      status: 429,
      code: "tooManyAttempts",
    });
  });

  test("global hourly and daily budgets, over sliding windows", async () => {
    const { drip, clock } = setup({ hourlyLamports: 2 * DRIP_LAMPORTS, dailyLamports: 3 * DRIP_LAMPORTS });
    await drip.request(wallet(), "198.51.100.1");
    clock.now += 100;
    await drip.request(wallet(), "198.51.100.2");
    expect(await refusal(drip.request(wallet(), "198.51.100.3"))).toEqual({
      status: 503,
      code: "hourlyBudget",
      retryAfter: 3_500,
    });
    clock.now += 3_500;
    await drip.request(wallet(), "198.51.100.3");
    expect(await refusal(drip.request(wallet(), "198.51.100.4"))).toMatchObject({ status: 503, code: "hourlyBudget" });
    clock.now += 3_600;
    expect(await refusal(drip.request(wallet(), "198.51.100.4"))).toEqual({
      status: 503,
      code: "dailyBudget",
      retryAfter: 86_400 - 3_600 - 3_600,
    });
    clock.now += 86_400 - 7_200;
    await drip.request(wallet(), "198.51.100.4");

    // A budget that is not a whole number of drips is never overrun.
    const odd = setup({ hourlyLamports: 2.5 * DRIP_LAMPORTS });
    await odd.drip.request(wallet(), "198.51.100.1");
    await odd.drip.request(wallet(), "198.51.100.2");
    expect(await refusal(odd.drip.request(wallet(), "198.51.100.3"))).toMatchObject({ code: "hourlyBudget" });
  });

  test("budgets, the client limit and once-per-wallet survive a restart", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "drip-db-")), "api.db");
    const first = setup({ db: openDatabase(path), hourlyLamports: 2 * DRIP_LAMPORTS, perClientPerHour: 1 });
    const w = wallet();
    await first.drip.request(w, "203.0.113.7");
    await first.drip.request(wallet(), "198.51.100.1");
    first.drip.close();
    first.db.close();

    const db = openDatabase(path);
    const again = first.make(db, first.svm);
    expect(await refusal(again.request(w, "192.0.2.1"))).toMatchObject({ code: "alreadyDripped" });
    expect(await refusal(again.request(wallet(), "203.0.113.7"))).toMatchObject({ code: "clientLimit" });
    expect(await refusal(again.request(wallet(), "192.0.2.1"))).toMatchObject({ code: "hourlyBudget" });
    db.close();
  });

  test("the reserve: never below it, counting the sends still pending", async () => {
    const reserve = SOL / 10;
    const room = reserve + 2 * (DRIP_LAMPORTS + DRIP_FEE_LAMPORTS);
    // Broadcasts never settle here: every send stays pending.
    const s = setup({
      balance: room,
      waitMs: 10,
      chain: (c) => ({ ...bound(c), broadcast: () => new Promise(() => {}) }),
    });
    expect((await s.drip.request(wallet(), "198.51.100.1")).status).toBe("pending");
    expect((await s.drip.request(wallet(), "198.51.100.2")).status).toBe("pending");
    expect(await refusal(s.drip.request(wallet(), "198.51.100.3"))).toMatchObject({ status: 503, code: "reserveLow" });
    expect(s.lines.some((l) => l.includes("ERROR") && l.includes("reserve"))).toBe(true);
    expect(s.rows().map((r) => r.state)).toEqual(["pending", "pending"]);
  });

  test("the reserve is checked again where the send is recorded, against the balance read", async () => {
    const room = SOL / 10 + 2 * (DRIP_LAMPORTS + DRIP_FEE_LAMPORTS);
    let other: (() => void) | null = null;
    // While this request prepares, another writer records a pending send (what the drip lock exists to prevent): the
    // balance this request read no longer covers both.
    const s = setup({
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
    expect((await s.drip.request(wallet(), "198.51.100.1")).status).toBe("pending");
    other = () =>
      s.db
        .query(
          `INSERT INTO drips (signature, wallet, client, lamports, last_valid_block_height, requested_at, state)
           VALUES ('elsewhere', ?, '192.0.2.99', ?, 1000, ?, 'pending')`,
        )
        .run(wallet(), DRIP_LAMPORTS, s.clock.now);
    expect(await refusal(s.drip.request(wallet(), "198.51.100.2"))).toMatchObject({ status: 503, code: "reserveLow" });
    expect(s.rows().map((r) => [r.signature === "elsewhere", r.state])).toEqual([
      [false, "pending"],
      [true, "pending"],
    ]);
  });

  test("one drip per database: a second instance, in this process or another, refuses to start", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "drip-db-")), "api.db");
    const first = setup({ db: openDatabase(path) });
    const second = openDatabase(path);
    expect(() => first.make(second, first.svm)).toThrow(DripLocked);
    const script = `import { lockDrip } from ${JSON.stringify(join(import.meta.dir, "../src/drip.ts"))};
      try { lockDrip(${JSON.stringify(path)}); console.log("locked"); } catch (e) { console.log(e.name); }`;
    const other = Bun.spawnSync(["bun", "-e", script]);
    expect(other.stdout.toString().trim()).toBe("DripLocked");
    // Released when the drip closes (or its process ends): the next one starts.
    first.drip.close();
    expect(Bun.spawnSync(["bun", "-e", script]).stdout.toString().trim()).toBe("locked");
    const next = first.make(second, first.svm);
    expect((await next.request(wallet(), "203.0.113.7")).status).toBe("confirmed");
    expect(await refusal(first.drip.request(wallet(), "203.0.113.8"))).toMatchObject({ code: "dripDisabled" });
    next.close();
  });

  test("concurrent requests take turns: one wallet is dripped once, a budget is never overrun", async () => {
    const { drip, rows, balance } = setup({ hourlyLamports: 3 * DRIP_LAMPORTS });
    const w = wallet();
    const same = await Promise.allSettled([1, 2, 3].map((i) => drip.request(w, `198.51.100.${i}`)));
    expect(same.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await balance(new PublicKey(w))).toBe(DRIP_LAMPORTS);
    const many = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => drip.request(wallet(), `192.0.2.${i}`)));
    expect(many.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(rows().filter((r) => r.state === "landed")).toHaveLength(3);
  });

  test("attempts per client are limited before anything is read; too many waiting is busy", async () => {
    const { drip } = setup({ attemptsPerClientPerMinute: 2 });
    const w = wallet();
    await drip.request(w, "203.0.113.7");
    expect(await refusal(drip.request(w, "203.0.113.7"))).toMatchObject({ code: "alreadyDripped" });
    expect(await refusal(drip.request(wallet(), "203.0.113.7"))).toMatchObject({
      status: 429,
      code: "tooManyAttempts",
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = setup({
      maxQueued: 2,
      chain: (c) => ({ ...bound(c), accounts: async (a) => (await gate, c.accounts(a)) }),
    });
    const waiting = [slow.drip.request(wallet(), "192.0.2.1"), slow.drip.request(wallet(), "192.0.2.2")];
    expect(await refusal(slow.drip.request(wallet(), "192.0.2.3"))).toMatchObject({ status: 503, code: "busy" });
    release();
    expect((await Promise.all(waiting)).map((r) => r.status)).toEqual(["confirmed", "confirmed"]);
  });
});

/** The LiteSVM chain's drip methods, bound (to override one). */
const bound = (c: LiteSvmChain): DripChain => ({
  accounts: (a) => c.accounts(a),
  prepare: (i, k) => c.prepare(i, k),
  broadcast: (t) => c.broadcast(t),
  fate: (t) => c.fate(t),
});

describe("fate and reconciliation", () => {
  test("broadcast, then the process dies: after the restart the send is found landed and counted", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "drip-db-")), "api.db");
    let landed: PreparedTransaction | null = null;
    // The transaction lands; the process never learns (it dies before the broadcast returns).
    const s = setup({
      db: openDatabase(path),
      waitMs: 10,
      hourlyLamports: DRIP_LAMPORTS,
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
    expect((await s.drip.request(w, "203.0.113.7")).status).toBe("pending");
    expect(landed).not.toBeNull();
    expect(s.rows().map((r) => r.state)).toEqual(["pending"]);
    s.drip.close();
    s.db.close();

    const db = openDatabase(path);
    const restarted = s.make(db, s.svm);
    // Before reconciling, the pending send already counts: nothing can be sent twice.
    expect(await refusal(restarted.request(w, "192.0.2.1"))).toMatchObject({ code: "dripInProgress" });
    await restarted.reconcile();
    expect(s.rows(db).map((r) => r.state)).toEqual(["landed"]);
    expect(await refusal(restarted.request(w, "192.0.2.1"))).toMatchObject({ code: "alreadyDripped" });
    expect(await refusal(restarted.request(wallet(), "192.0.2.1"))).toMatchObject({ code: "hourlyBudget" });
    expect(await s.balance(new PublicKey(w))).toBe(DRIP_LAMPORTS);
    db.close();
  });

  test("recorded, never broadcast: pending until its blockhash expires, then expired, freeing wallet and budget", async () => {
    const s = setup({
      waitMs: 10,
      hourlyLamports: DRIP_LAMPORTS,
      chain: (c) => ({ ...bound(c), broadcast: () => new Promise(() => {}) }),
    });
    const w = wallet();
    const first = await s.drip.request(w, "203.0.113.7");
    expect(await refusal(s.drip.request(wallet(), "198.51.100.1"))).toMatchObject({ code: "hourlyBudget" });
    s.svm.advanceBlocks(BLOCKHASH_VALID_BLOCKS);
    await s.drip.reconcile();
    expect(s.rows().map((r) => r.state)).toEqual(["pending"]);
    s.svm.advanceBlocks(1);
    await s.drip.reconcile();
    expect(s.rows().map((r) => r.state)).toEqual(["expired"]);
    // The expired bytes can never land; the wallet may ask again, and gets one new send.
    await expect(s.svm.broadcast({ ...first, bytes: new Uint8Array(), lastValidBlockHeight: 0 })).rejects.toThrow();
    const restarted = s.make(s.db, s.svm);
    expect((await restarted.request(w, "203.0.113.7")).status).toBe("confirmed");
    expect(s.rows().map((r) => r.state)).toEqual(["expired", "landed"]);
    expect(await s.balance(new PublicKey(w))).toBe(DRIP_LAMPORTS);
  });

  test("a send whose fate cannot be read stays pending and counts; one that executed and failed frees its wallet", async () => {
    let down = true;
    const s = setup({
      waitMs: 1_000,
      chain: (c) => ({
        ...bound(c),
        fate: (t) => (down ? Promise.reject(new RpcUnavailable("down")) : c.fate(t)),
      }),
    });
    const w = wallet();
    expect((await s.drip.request(w, "203.0.113.7")).status).toBe("pending");
    await s.drip.reconcile();
    expect(s.rows().map((r) => r.state)).toEqual(["pending"]);
    expect(await refusal(s.drip.request(w, "198.51.100.1"))).toMatchObject({ code: "dripInProgress" });
    down = false;
    await s.drip.reconcile();
    expect(s.rows().map((r) => r.state)).toEqual(["landed"]);

    // Executed and failed: the drip wallet was drained between prepare and broadcast (it still pays the fee).
    const f = setup({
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
    expect(await refusal(f.drip.request(v, "203.0.113.7"))).toMatchObject({ status: 502, code: "dripFailed" });
    expect(f.rows().map((r) => r.state)).toEqual(["failed"]);
    expect(f.drip.status().hourly.spent).toBe(0);
  });
});

describe("through the app", () => {
  const post = (request: ReturnType<typeof bareApp>["request"], w: string, ip: string | null, xff?: string) =>
    request("/v1/drip", {
      method: "POST",
      ip,
      headers: { "content-type": "application/json", ...(xff ? { "x-forwarded-for": xff } : {}) },
      body: JSON.stringify({ wallet: w }),
    });

  test("POST /v1/drip, its refusals with codes and Retry-After, GET /v1/drip", async () => {
    const s = setup({ perClientPerHour: 1 });
    const { request } = bareApp({ drip: s.drip });
    const w = wallet();
    const ok = await post(request, w, "203.0.113.7");
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ lamports: DRIP_LAMPORTS, status: "confirmed" });
    const again = await post(request, w, "198.51.100.1");
    expect([again.status, again.body.code]).toEqual([409, "alreadyDripped"]);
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
    const status = (await request("/v1/drip")).body;
    expect(status).toEqual({
      enabled: true,
      wallet: s.keypair.publicKey.toBase58(),
      lamports: DRIP_LAMPORTS,
      perClientPerHour: 1,
      hourly: { budget: LIMITS.hourlyLamports, spent: DRIP_LAMPORTS },
      daily: { budget: LIMITS.dailyLamports, spent: DRIP_LAMPORTS },
    });

    const off = bareApp({ drip: null });
    expect((await off.request("/v1/drip")).body).toEqual({ enabled: false });
    const disabled = await post(off.request, wallet(), "203.0.113.7");
    expect([disabled.status, disabled.body.code]).toEqual([503, "dripDisabled"]);
  });

  test("the client is the peer: X-Forwarded-For from an untrusted peer is ignored; IPv6 counts per /64", async () => {
    const s = setup({ perClientPerHour: 1 });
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
