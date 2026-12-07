// Arcade initials: a wallet's signed claim is stored and served on the leaderboard, its trades and its record; a claim
// is refused when it is not the wallet's signature over the exact message, not three of A-Z and 0-9, denied, signed
// too far from now, or not newer than the stored one (a replay); and claims are limited per client.

import { initialsMessage } from "@parallax/core";
import { Keypair } from "@solana/web3.js";
import { base58 } from "@scure/base";
import { describe, expect, test } from "bun:test";
import { createPrivateKey, sign as signBytes } from "node:crypto";
import { bareApp, indexed } from "./harness";
import { USDC, window, world } from "./world";

const NOW = 1_800_000_000;

/** `kp`'s claim to `initials` at `at`, signed over the message the web app signs (ed25519, by node:crypto). */
function claim(kp: Keypair, initials: string, at = NOW) {
  const wallet = kp.publicKey.toBase58();
  // PKCS#8 for an ed25519 seed (the first half of a Solana secret key).
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), kp.secretKey.subarray(0, 32)]),
    format: "der",
    type: "pkcs8",
  });
  const signature = base58.encode(signBytes(null, Buffer.from(initialsMessage({ wallet, initials, at })), key));
  return { wallet, initials, at, signature };
}

/**
 * Records a drip send to `kp`'s wallet in `state` (default landed: the drip funded it; only a wallet that played or was
 * funded may claim initials).
 */
const funded = (db: ReturnType<typeof bareApp>["db"], kp: Keypair, state = "landed") =>
  db
    .query(
      "INSERT INTO drips (signature, wallet, client, lamports, last_valid_block_height, requested_at, state) VALUES (?, ?, 'test', 1, 0, 0, ?)",
    )
    .run(`sig-${state}-${kp.publicKey.toBase58()}`, kp.publicKey.toBase58(), state);

const post = (request: ReturnType<typeof bareApp>["request"], body: unknown, ip = "203.0.113.7") =>
  request("/v1/names", {
    method: "POST",
    ip,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("POST /v1/names", () => {
  test("a signed claim is stored; the same claim again changes nothing; a newer one replaces it", async () => {
    const clock = { now: NOW };
    const { request, db } = bareApp({ clock: () => clock.now });
    const kp = Keypair.generate();
    funded(db, kp);
    const first = claim(kp, "ACE");
    const ok = await post(request, first);
    expect([ok.status, ok.body]).toEqual([200, { wallet: first.wallet, initials: "ACE", at: NOW }]);
    expect((await post(request, first)).status).toBe(200);
    clock.now += 60;
    expect((await post(request, claim(kp, "B0B", NOW + 60))).body).toEqual({
      wallet: first.wallet,
      initials: "B0B",
      at: NOW + 60,
    });
    expect(db.query("SELECT wallet, initials, at FROM initials").all()).toEqual([
      { wallet: first.wallet, initials: "B0B", at: NOW + 60 },
    ]);
  });

  test("refusals, each with its code, store nothing", async () => {
    const { request, db } = bareApp({ clock: () => NOW });
    const kp = Keypair.generate();
    funded(db, kp);
    const good = claim(kp, "ACE");
    const cases: [unknown, number, string][] = [
      // Not the wallet's signature: another key's, or over other initials or another time.
      [{ ...claim(Keypair.generate(), "ACE"), wallet: good.wallet }, 401, "badSignature"],
      [{ ...good, initials: "ACF" }, 401, "badSignature"],
      [{ ...good, at: NOW + 1 }, 401, "badSignature"],
      [{ ...good, signature: "not base58 0OIl" }, 401, "badSignature"],
      // Signed too far from now, either way.
      [claim(kp, "ACE", NOW - 301), 422, "clockSkew"],
      [claim(kp, "ACE", NOW + 301), 422, "clockSkew"],
      [claim(kp, "ace"), 400, "invalidInitials"],
      [claim(kp, "AC"), 400, "invalidInitials"],
      [claim(kp, "ACES"), 400, "invalidInitials"],
      [claim(kp, "FUK"), 422, "deniedInitials"],
      [{ ...good, wallet: "1" + good.wallet }, 400, "invalidWallet"],
      [{ ...good, wallet: "nope" }, 400, "invalidWallet"],
      // A well-signed claim by a wallet that never played nor was funded.
      [claim(Keypair.generate(), "ACE"), 403, "unknownWallet"],
    ];
    for (const [body, status, code] of cases) {
      const res = await post(request, body);
      expect([res.status, res.body.code]).toEqual([status, code]);
    }
    expect((await post(request, { ...good, extra: 1 })).status).toBe(400);
    expect(db.query("SELECT COUNT(*) AS n FROM initials").get()).toEqual({ n: 0 });
    // Within the skew on either side is accepted.
    expect((await post(request, claim(kp, "ACE", NOW - 300))).status).toBe(200);
  });

  test("a drip that failed or expired funded nothing: its wallet is not known", async () => {
    const { request, db } = bareApp({ clock: () => NOW });
    for (const state of ["failed", "expired"]) {
      const kp = Keypair.generate();
      funded(db, kp, state);
      const res = await post(request, claim(kp, "ACE"));
      expect([state, res.status, res.body.code]).toEqual([state, 403, "unknownWallet"]);
    }
    // One in flight counts (it may land), as one landed does.
    const pending = Keypair.generate();
    funded(db, pending, "pending");
    expect((await post(request, claim(pending, "ACE"))).status).toBe(200);
  });

  test("a claim signed before the stored one is a replay: refused, the newer one kept", async () => {
    const clock = { now: NOW };
    const { request, db } = bareApp({ clock: () => clock.now });
    const kp = Keypair.generate();
    funded(db, kp);
    const older = claim(kp, "OLD", NOW - 10);
    const newer = claim(kp, "NEW", NOW);
    expect((await post(request, newer)).status).toBe(200);
    const replay = await post(request, older);
    expect([replay.status, replay.body.code]).toEqual([409, "replayed"]);
    // Another claim at the same time as the stored one is not newer either.
    const same = await post(request, claim(kp, "TIE", NOW));
    expect([same.status, same.body.code]).toEqual([409, "replayed"]);
    expect(db.query("SELECT initials FROM initials").all()).toEqual([{ initials: "NEW" }]);
  });

  test("limited per client key before anything is verified, with Retry-After", async () => {
    const { request, db } = bareApp({ clock: () => NOW, namesPerMinute: 2 });
    const kp = Keypair.generate();
    const other = Keypair.generate();
    funded(db, kp);
    funded(db, other);
    expect((await post(request, claim(kp, "ACE"))).status).toBe(200);
    expect((await post(request, { ...claim(kp, "ACE"), signature: "x" })).status).toBe(401);
    const limited = await post(request, claim(Keypair.generate(), "ACE"));
    expect([limited.status, limited.body.code, limited.headers.get("retry-after")]).toEqual([
      429,
      "tooManyAttempts",
      "60",
    ]);
    // Another client is not limited by it.
    expect((await post(request, claim(other, "ACE"), "198.51.100.1")).status).toBe(200);
  });
});

test("initials are served on the leaderboard, the trader's trades and the wallet", async () => {
  const w = await world();
  const b = await w.round(window(6));
  const m = await w.market(b, 11n, 45n);
  const t = await w.trader([m.pmAmmMarket], 100n * USDC);
  await w.swap(t, m.pmAmmMarket, "usdcToYes", 2n * USDC);
  const ix = indexed(w, { clock: () => NOW });
  await ix.indexer.sync();
  const wallet = t.publicKey.toBase58();
  const entry = () => ix.views.leaderboard(100).find((e) => e.wallet === wallet);
  expect(entry()?.initials).toBeNull();

  const res = await ix.request("/v1/names", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(claim(t, "WIN")),
  });
  expect(res.status).toBe(200);
  // At once, though the ranking itself is cached.
  expect(
    (await ix.request("/v1/leaderboard")).body.leaderboard.find((e: { wallet: string }) => e.wallet === wallet),
  ).toMatchObject({ wallet, initials: "WIN" });
  const { trades } = (await ix.request(`/v1/markets/${m.market.toBase58()}/trades`)).body;
  expect(trades.map((x: { trader: string; initials: string | null }) => [x.trader, x.initials])).toEqual([
    [wallet, "WIN"],
  ]);
  expect((await ix.request(`/v1/wallets/${wallet}`)).body).toMatchObject({ wallet, initials: "WIN" });
  // A wallet without initials has none.
  const other = Keypair.generate().publicKey.toBase58();
  expect((await ix.request(`/v1/wallets/${other}`)).body.initials).toBeNull();
}, 120_000);
