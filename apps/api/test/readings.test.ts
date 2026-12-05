// Readings verifiers publish, and their failure observations: accepted only against the reconciled index (never the
// chain), once commits are sealed; a revealed reading must be exactly what was revealed; an approved verifier that did
// not commit publishes an observation; everything else is refused with its reason. Specs and blobs are served by hash.

import { evidenceRoot, fromHex, ReadingV1, revealOf, signReading, toHex, type Reading } from "@parallax/core";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { beforeAll, describe, expect, test } from "bun:test";
import readingVectors from "../../../vectors/reading.json";
import { indexed, SPEC, type Indexed } from "./harness";
import { window, world, type World } from "./world";

const vectorReading = (name: string) =>
  ReadingV1.parse(readingVectors.againstSpec.find((c) => c.name === name)!.reading);

/** A golden reading moved to the window starting at `windowStart` (unix seconds), its evidence root recomputed. */
function moved(r: Reading, windowStart: number): Reading {
  const delta = windowStart * 1000 - r.window.startMs;
  const segments = r.segments.map((s) => ({ ...s, pdtMs: s.pdtMs + delta }));
  const root = evidenceRoot(segments.map((s) => ({ ...s, payloadHash: fromHex(s.payloadHash) })));
  return ReadingV1.parse({
    ...r,
    window: { ...r.window, startMs: windowStart * 1000 },
    segments,
    evidenceRoot: toHex(root),
  });
}

describe("readings and observations", () => {
  let w: World;
  let ix: Indexed;
  let round: PublicKey;
  let ok: Reading;
  let down: Reading;
  const sign = (r: Reading, i: number) =>
    signReading(r, w.verifiers[i]!.verifier.toBase58(), w.verifiers[i]!.authority.secretKey.slice(0, 32));
  const post = (body: unknown, ip?: string) =>
    ix.request(`/v1/rounds/${round.toBase58()}/readings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(ip ? { ip } : {}),
    });

  beforeAll(async () => {
    w = await world();
    const feed = await w.env.registerFeed({ name: "tokyo-v1", tag: "tokyo", specHash: fromHex(SPEC.hash) });
    const start = window(3);
    round = await w.env.openRound(feed, start);
    ok = moved(vectorReading("ok follows tokyo"), start);
    down = moved(vectorReading("feed down follows tokyo"), start);
    ix = indexed(w, { readingsPerMinute: 20 });
    await ix.indexer.sync();
  }, 120_000);

  test("refused before commits are sealed, with a Retry-After", async () => {
    const res = await post(sign(ok, 0));
    expect(res.status).toBe(409);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("a revealed reading must be what was revealed; an abstainer's failure reading is an observation", async () => {
    // Verifiers 0 and 1 commit and reveal the ok reading's reveal; verifier 2 abstains.
    const r = await w.roundAccount(round);
    w.chain.setTime(Number(r.commitStart));
    for (const i of [0, 1]) await w.chain.send([await w.commit(round, i, revealOf(ok))], [w.verifiers[i]!.authority]);
    w.chain.setTime(Number(r.commitEnd));
    await ix.indexer.sync();
    // Committed, not yet revealed: retry later.
    expect((await post(sign(ok, 0))).status).toBe(409);
    for (const i of [0, 1]) await w.chain.send([await w.reveal(round, i, revealOf(ok))], [w.verifiers[i]!.authority]);
    // The index has not seen the reveals yet.
    expect((await post(sign(ok, 0))).status).toBe(409);
    await ix.indexer.sync();

    const first = await post(sign(ok, 0));
    expect([first.status, first.body.kind]).toEqual([201, "revealed"]);
    expect((await post(sign(ok, 0))).status).toBe(200); // idempotent
    // Verifier 1 revealed the ok reading: its feed_down reading is not what it revealed.
    expect((await post(sign(down, 1))).status).toBe(422);
    // A different reading of verifier 0 cannot replace the stored one.
    // (Another ffmpeg patch release still follows the spec and still reveals the same.)
    const tweaked = ReadingV1.parse({ ...ok, engine: { ...ok.engine, ffmpeg: "9.0.3" } });
    expect((await post(sign(tweaked, 0))).status).toBe(409);

    const observation = await post(sign(down, 2));
    expect([observation.status, observation.body.kind]).toEqual([201, "observation"]);
    const all = (await ix.request(`/v1/rounds/${round.toBase58()}/readings`)).body.readings;
    expect(all.map((x: { kind: string }) => x.kind)).toEqual(["revealed", "observation"]);
    const only = (await ix.request(`/v1/rounds/${round.toBase58()}/readings?kind=observation`)).body.readings;
    expect(only.map((x: { envelope: { verifier: string } }) => x.envelope.verifier)).toEqual([
      w.verifiers[2]!.verifier.toBase58(),
    ]);
    const obs = (await ix.request("/v1/feeds/tokyo-v1/observations")).body.observations;
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({ round: round.toBase58(), kind: "observation" });
    expect(obs[0].envelope.reading.status).toBe("feed_down");
    expect((await ix.request("/v1/feeds/nope/observations")).status).toBe(404);
  }, 60_000);

  test("signature, operator, approval, round and spec are checked", async () => {
    const env = sign(down, 2);
    expect((await post({ ...env, signature: sign(ok, 2).signature })).status).toBe(401);
    expect((await post({ nonsense: true })).status).toBe(400);
    // Signed by a key that is not the verifier's operator.
    const stranger = Keypair.generate();
    expect(
      (await post(signReading(down, w.verifiers[2]!.verifier.toBase58(), stranger.secretKey.slice(0, 32)))).status,
    ).toBe(403);
    // No such Verifier account.
    expect((await post(signReading(down, stranger.publicKey.toBase58(), stranger.secretKey.slice(0, 32)))).status).toBe(
      403,
    );
    // A reading of another window.
    expect((await post(sign(moved(down, window(4)), 2))).status).toBe(422);
    // A verifier not approved cannot publish observations.
    const pending = await w.env.addVerifier({ approve: false });
    await ix.indexer.sync();
    expect(
      (await post(signReading(down, pending.verifier.toBase58(), pending.authority.secretKey.slice(0, 32)))).status,
    ).toBe(403);
    // An API without the round's spec cannot check the reading.
    const bare = indexed(w, { specsDir: mkdtempSync(`${tmpdir()}/none-`) });
    await bare.indexer.sync();
    const blind = await bare.request(`/v1/rounds/${round.toBase58()}/readings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sign(down, 2)),
    });
    expect(blind.status).toBe(503);
    // A round of another spec.
    const unknown = await w.round(window(5));
    const res = await ix.request(`/v1/rounds/${unknown.toBase58()}/readings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sign(moved(down, window(5)), 2)),
    });
    expect(res.status).toBe(404); // not indexed yet
    await ix.indexer.sync();
    const again = await ix.request(`/v1/rounds/${unknown.toBase58()}/readings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sign(moved(down, window(5)), 2)),
    });
    // That round's spec is the world's own, which this reading does not follow.
    expect(again.status).toBe(422);
  }, 60_000);

  test("bodies over the cap and floods are refused before any verification", async () => {
    const big = "x".repeat(512 * 1024 + 1);
    const res = await ix.app.fetch(
      new Request(`http://api.test/v1/rounds/${round.toBase58()}/readings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: big,
      }),
      { ip: "198.51.100.1" },
    );
    expect(res.status).toBe(413);
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) statuses.push((await post({ flood: i }, "198.51.100.9")).status);
    expect(statuses.filter((s) => s === 429).length).toBe(5);
    expect((await post({ other: 1 }, "198.51.100.10")).status).toBe(400); // another address is not limited
  });

  test("specs and blobs, by hash, immutable", async () => {
    const spec = await ix.app.fetch(new Request(`http://api.test/v1/specs/${SPEC.hash}`), { ip: null });
    expect(spec.status).toBe(200);
    expect(Buffer.from(await spec.arrayBuffer()).equals(Buffer.from(SPEC.bytes))).toBe(true);
    expect(spec.headers.get("cache-control")).toContain("immutable");
    expect((await ix.request(`/v1/specs/${"0".repeat(64)}`)).status).toBe(404);
    const mask = new TextEncoder().encode("a view mask");
    const sha = new Bun.CryptoHasher("sha256").update(mask).digest("hex");
    const blob = await ix.request(`/v1/blobs/${sha}`);
    expect([blob.status, Buffer.from(blob.body as Uint8Array).toString()]).toEqual([200, "a view mask"]);
    expect((await ix.request("/v1/blobs/nothex")).status).toBe(404);
  });
});
