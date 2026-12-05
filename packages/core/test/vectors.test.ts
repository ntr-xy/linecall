// The shared golden vectors in vectors/ (written by vectors/reference.py, an independent implementation).
// crates/parallax-core runs the same files for the layouts it implements.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  canonicalize,
  COMMIT_TAG,
  commitment,
  commitmentPreimage,
  decodeSpec,
  DETECTION_RECIPE_TAG,
  detectionRecipe,
  detectionRecipeHash,
  encodeSpec,
  EVIDENCE_TAG,
  evidenceRoot,
  fromHex,
  JcsError,
  MpegTsError,
  parseCanonical,
  READING_STATUS,
  READING_STATUSES,
  READING_TAG,
  ReadingMismatch,
  ReadingV2,
  aimMatches,
  checkEngineIdentity,
  checkReading,
  identityMatches,
  viewMatches,
  decodeSource,
  encodeSource,
  formatSource,
  parseSource,
  PLATFORM_NAMES,
  PLATFORMS,
  SOURCE_ID_CAPACITY,
  SOURCE_LEN,
  SourceError,
  SourceLocatorJson,
  sourceFromJson,
  sha256,
  signReading,
  verifySignedReading,
  readingDigest,
  Reveal,
  revealOf,
  segmentEvidence,
  SPEC_TAG,
  isFootageDerived,
  statusCode,
  statusFromCode,
  toHex,
  videoPayload,
  type EncodedSpec,
} from "../src";

const VECTORS = join(import.meta.dir, "../../../vectors");
const load = (name: string) => Bun.file(join(VECTORS, name)).json();
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const utf8 = (s: string) => new TextEncoder().encode(s);
const V = {
  status: await load("status.json"),
  jcs: await load("jcs.json"),
  spec: await load("spec_hash.json"),
  commitment: await load("commitment.json"),
  evidence: await load("evidence.json"),
  mpegts: await load("mpegts.json"),
  reading: await load("reading.json"),
  source: await load("source.json"),
};

describe("status", () => {
  const v = V.status;
  test("table matches", () => {
    expect(v.statuses.map((s: { name: string; code: number }) => [s.name, s.code])).toEqual(
      Object.entries(READING_STATUS),
    );
    for (const s of v.statuses) {
      expect(statusFromCode(s.code)).toBe(s.name);
      expect(isFootageDerived(s.name)).toBe(s.footageDerived);
    }
    expect(() => statusFromCode(READING_STATUSES.length)).toThrow();
  });
  test("names are exact and own", () => {
    for (const bad of ["OK", "missing-segments", "constructor", "toString", "__proto__", ""])
      expect(() => statusCode(bad)).toThrow();
  });
});

describe("jcs", () => {
  const v = V.jcs;
  for (const c of v.canonicalize)
    test(`canonicalize: ${c.name}`, () => {
      const out = canonicalize(JSON.parse(c.input));
      expect(out).toBe(c.canonical);
      expect(canonicalize(parseCanonical(utf8(out)))).toBe(out); // canonical output is accepted as canonical bytes
    });
  for (const c of v.rejectValue)
    test(`reject value: ${c.name}`, () => expect(() => canonicalize(JSON.parse(c.input))).toThrow(JcsError));
  for (const c of v.rejectBytes)
    test(`reject bytes: ${c.name}`, () => expect(() => parseCanonical(fromHex(c.hex))).toThrow(JcsError));
});

describe("spec", () => {
  const v = V.spec;
  test("tag", () => expect(text(SPEC_TAG)).toBe(v.tag));
  for (const c of v.valid)
    test(`valid: ${c.name}`, () => {
      const bytes = utf8(c.canonical);
      const decoded = decodeSpec(bytes);
      expect(decoded.hash).toBe(c.hash);
      const encoded = encodeSpec(JSON.parse(c.canonical));
      expect(text(encoded.bytes)).toBe(c.canonical);
      expect(encoded.hash).toBe(c.hash);
    });
  for (const c of v.invalid)
    test(`schema rejects: ${c.name}`, () => {
      expect(() => decodeSpec(utf8(c.canonical))).toThrow();
      expect(() => encodeSpec(JSON.parse(c.canonical))).toThrow();
    });
  for (const c of v.notCanonical)
    test(`not canonical: ${c.name}`, () => {
      expect(() => decodeSpec(utf8(c.text))).toThrow(JcsError);
    });
});

describe("detection recipe", () => {
  const v = V.spec.recipe;
  type Recipe = { canonical: string; hash: string };
  const same = (spec: EncodedSpec, want: Recipe) => {
    expect(canonicalize(detectionRecipe(spec.spec))).toBe(want.canonical);
    expect(detectionRecipeHash(spec.spec)).toBe(want.hash);
  };
  const base: Recipe = V.spec.valid.find((c: { name: string }) => c.name === v.base).recipe;
  test("tag", () => expect(text(DETECTION_RECIPE_TAG)).toBe(v.tag));
  for (const c of V.spec.valid) test(`of ${c.name}`, () => same(decodeSpec(utf8(c.canonical)), c.recipe));
  for (const c of v.cases)
    test(`${c.name} ${c.changes ? "changes" : "does not change"} it`, () => {
      same(encodeSpec(JSON.parse(c.canonical)), c.recipe);
      expect(c.recipe.hash !== base.hash).toBe(c.changes);
    });
});

describe("commitment", () => {
  const v = V.commitment;
  test("tag", () => expect(text(COMMIT_TAG)).toBe(v.tag));
  for (const c of v.valid)
    test(c.name, () => {
      const input = {
        round: fromHex(c.round),
        verifier: fromHex(c.verifier),
        reveal: Reveal.of(BigInt(c.value), fromHex(c.evidenceRoot), c.status),
        salt: fromHex(c.salt),
      };
      const pre = commitmentPreimage(input);
      expect(pre.length).toBe(v.preimageLength);
      expect(toHex(pre)).toBe(c.preimage);
      expect(toHex(commitment(input))).toBe(c.commitment);
    });
  test("a reveal can't be forged structurally or built with a bad root or status", () => {
    const forged = { value: 5n, evidenceRoot: new Uint8Array(31), status: "feed_down" } as unknown as Reveal;
    const z = new Uint8Array(32);
    expect(() => commitmentPreimage({ round: z, verifier: z, reveal: forged, salt: z })).toThrow();
    expect(() => Reveal.of(0n, new Uint8Array(31), "ok")).toThrow();
    expect(() => Reveal.of(0n, z, "bogus")).toThrow();
    expect(() => Reveal.of(1n << 64n, z, "ok")).toThrow();
    const r = Reveal.of(1n, z, "ok");
    r.evidenceRoot[0] = 9;
    expect(r.evidenceRoot[0]).toBe(0);
  });
  for (const c of v.invalidReveal)
    test(`invalid reveal: ${c.name}`, () =>
      expect(() => Reveal.of(BigInt(c.value), new Uint8Array(32), c.status)).toThrow());
});

type Seg = { sq: string; pdtMs: string; durMs: string; payloadHash: string };
const segs = (list: Seg[]) =>
  list.map((s) => ({
    sq: Number(s.sq),
    pdtMs: Number(s.pdtMs),
    durMs: Number(s.durMs),
    payloadHash: fromHex(s.payloadHash),
  }));

describe("evidence", () => {
  const v = V.evidence;
  test("tag", () => expect(text(EVIDENCE_TAG)).toBe(v.tag));
  for (const c of v.valid) test(c.name, () => expect(toHex(evidenceRoot(segs(c.segments)))).toBe(c.root));
  for (const c of v.reject) test(`reject: ${c.name}`, () => expect(() => evidenceRoot(segs(c.segments))).toThrow());
});

type Mutation =
  | { kind: "truncate"; length: number }
  | { kind: "xor_byte"; offset: number; mask: number }
  | { kind: "drop_packet"; index: number }
  | { kind: "duplicate_packet"; index: number };

function mutate(b: Uint8Array, m: Mutation): Uint8Array {
  switch (m.kind) {
    case "truncate":
      return b.slice(0, m.length);
    case "xor_byte": {
      const out = b.slice();
      out[m.offset]! ^= m.mask;
      return out;
    }
    case "drop_packet": {
      const out = new Uint8Array(b.length - 188);
      out.set(b.subarray(0, m.index * 188));
      out.set(b.subarray((m.index + 1) * 188), m.index * 188);
      return out;
    }
    case "duplicate_packet": {
      const at = (m.index + 1) * 188;
      const out = new Uint8Array(b.length + 188);
      out.set(b.subarray(0, at));
      out.set(b.subarray(m.index * 188, at), at);
      out.set(b.subarray(at), at + 188);
      return out;
    }
  }
}

describe("mpegts", () => {
  const v = V.mpegts;
  const fixture = (file: string) => Bun.file(join(VECTORS, file)).bytes();
  for (const f of v.fixtures)
    test(`payload: ${f.file}`, async () => {
      const ts = await fixture(f.file);
      expect(toHex(new Bun.CryptoHasher("sha256").update(ts).digest())).toBe(f.sha256);
      const ev = segmentEvidence(ts);
      expect(toHex(ev.payloadHash)).toBe(f.payloadSha256);
      expect(ev.accessUnits).toBe(f.accessUnits);
    });
  for (const r of v.reject)
    test(`reject: ${r.name}`, async () => {
      const damaged = mutate(await fixture(r.base), r.mutation);
      expect(() => videoPayload(damaged)).toThrow(MpegTsError);
    });
  for (const r of v.fewerAccessUnits)
    test(`fewer access units: ${r.name}`, async () => {
      const ev = segmentEvidence(mutate(await fixture(r.base), r.mutation));
      expect(ev.accessUnits).toBe(r.accessUnits);
      expect(toHex(ev.payloadHash)).toBe(r.payloadSha256);
    });
  for (const r of v.samePayload)
    test(`same payload: ${r.name}`, async () => {
      const base = await fixture(r.base);
      const changed = mutate(base, r.mutation);
      expect(toHex(changed)).not.toBe(toHex(base));
      expect(segmentEvidence(changed)).toEqual(segmentEvidence(base));
    });
});

describe("reading", () => {
  const v = V.reading;
  const specs = new Map<string, EncodedSpec>(
    V.spec.valid.map((c: { name: string; canonical: string }) => [c.name, decodeSpec(utf8(c.canonical))]),
  );
  test("tag", () => expect(text(READING_TAG)).toBe(v.tag));
  for (const c of v.valid)
    test(c.name, () => {
      const r = ReadingV2.parse(c.reading);
      expect(canonicalize(r)).toBe(c.canonical);
      expect(toHex(readingDigest(r, c.verifier))).toBe(c.digest);
      if (c.reveal === null) {
        expect(() => revealOf(r)).toThrow();
        return;
      }
      const rv = revealOf(r);
      expect([rv.value.toString(), toHex(rv.evidenceRoot), rv.status]).toEqual([
        c.reveal.value,
        c.reveal.evidenceRoot,
        c.reveal.status,
      ]);
    });
  for (const c of v.invalid)
    test(`invalid: ${c.name}`, () => expect(ReadingV2.safeParse(c.reading).success).toBe(false));
  test("the view rule: an ok reading's view matches, a view mismatch's does not, by both checks", () => {
    for (const c of v.valid) {
      const r = ReadingV2.parse(c.reading);
      if (r.status === "ok" || r.status === "view_mismatch") {
        expect(viewMatches(r.view)).toBe(r.status === "ok");
        expect(viewMatches(r.view)).toBe(identityMatches(r.view.identity) && aimMatches(r.view.aim));
      }
    }
    const moved = ReadingV2.parse(v.valid.find((c: { name: string }) => c.name === "view mismatch by aim").reading);
    if (moved.status !== "view_mismatch") throw new Error("not a view mismatch");
    expect([identityMatches(moved.view.identity), aimMatches(moved.view.aim)]).toEqual([true, false]);
  });
  test("an engine identity runs the spec's pins or is refused", () => {
    const { spec } = specs.get("tokyo-yasukuni v1")!;
    const engine = ReadingV2.parse(v.valid[0].reading).engine;
    expect(() => checkEngineIdentity(engine, spec)).not.toThrow();
    expect(() => checkEngineIdentity({ ...engine, ort: "1.31.2" }, spec)).toThrow(ReadingMismatch);
    expect(() => checkEngineIdentity({ ...engine, version: "0.3" }, spec)).toThrow(/malformed engine identity/);
  });
  for (const c of v.againstSpec)
    test(`against spec: ${c.name}`, () => {
      const spec = specs.get(c.spec)!;
      const check = () => checkReading(ReadingV2.parse(c.reading), spec, sourceFromJson(c.source));
      if (c.follows) check();
      else expect(check).toThrow(ReadingMismatch);
    });
});

describe("signed reading", () => {
  const reading = ReadingV2.parse(V.reading.valid[0].reading);
  const verifier = V.reading.valid[0].verifier as string;
  const key = sha256(utf8("operator test key"));
  test("round trip", () => {
    const env = signReading(reading, verifier, key);
    expect(verifySignedReading(JSON.parse(JSON.stringify(env)))).toEqual(env);
  });
  test("re-attributed to another verifier", () => {
    const env = signReading(reading, verifier, key);
    expect(() => verifySignedReading({ ...env, verifier: env.operator })).toThrow();
  });
  test("tampered reading", () => {
    const env = signReading(reading, verifier, key);
    const tampered = { ...env, reading: { ...env.reading, metric: { kind: "line_crossing", events: [] }, value: 0 } };
    expect(() => verifySignedReading(tampered)).toThrow();
  });
  test("keys and signatures must decode to their exact lengths", () => {
    const env = signReading(reading, verifier, key);
    expect(() => verifySignedReading({ ...env, verifier: "z".repeat(44) })).toThrow();
    expect(() => verifySignedReading({ ...env, signature: env.signature.slice(1) })).toThrow();
  });
});

describe("source", () => {
  const v = V.source;
  /** The reason a source is refused for; throws if it is accepted or fails any other way. */
  const refusal = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      if (e instanceof SourceError) return e.reason;
      throw e;
    }
    throw new Error("accepted");
  };
  const LISTS = ["valid", "invalidBytes", "invalidText", "invalidJson"] as const;
  const checked = Object.fromEntries(LISTS.map((k) => [k, 0])) as Record<(typeof LISTS)[number], number>;
  test("every list has cases", () => {
    for (const k of LISTS) expect([k, v[k].length > 0]).toEqual([k, true]);
  });
  test("layout and platform table", () => {
    expect([SOURCE_LEN, SOURCE_ID_CAPACITY]).toEqual([v.length, v.idCapacity]);
    expect(
      v.platforms.map((p: { name: string; code: number; idLength: number }) => [p.name, p.code, p.idLength]),
    ).toEqual(PLATFORM_NAMES.map((n) => [n, PLATFORMS[n].code, PLATFORMS[n].idLength]));
    for (const p of v.platforms)
      for (let c = 0; c < 256; c++)
        expect([c, PLATFORMS[p.name as keyof typeof PLATFORMS].allows(c)]).toEqual([
          c,
          p.alphabet.includes(String.fromCharCode(c)),
        ]);
  });
  for (const c of v.valid)
    test(c.name, () => {
      const fromBytes = decodeSource(fromHex(c.bytes));
      expect(fromBytes).toEqual(c.json);
      expect(parseSource(c.text)).toEqual(c.json);
      expect(SourceLocatorJson.parse(c.json)).toEqual(c.json);
      expect(sourceFromJson(c.json)).toEqual(c.json);
      expect(canonicalize(fromBytes)).toBe(c.canonical);
      expect(toHex(encodeSource(c.json))).toBe(c.bytes);
      expect(formatSource(c.json)).toBe(c.text);
      checked.valid++;
    });
  for (const c of v.invalidBytes)
    test(`invalid bytes: ${c.name}`, () => {
      expect(refusal(() => decodeSource(fromHex(c.bytes)))).toBe(c.reason);
      checked.invalidBytes++;
    });
  for (const c of v.invalidText)
    test(`invalid text: ${c.name}`, () => {
      expect(refusal(() => parseSource(c.text))).toBe(c.reason);
      checked.invalidText++;
    });
  for (const c of v.invalidJson)
    test(`invalid JSON: ${c.name}`, () => {
      expect(SourceLocatorJson.safeParse(c.json).success).toBe(false);
      expect(refusal(() => sourceFromJson(c.json))).toBe(c.reason);
      checked.invalidJson++;
    });
  // Declared last, so it runs after every case above (bun runs a file's tests in order).
  test("every case was checked", () =>
    expect(checked).toEqual(Object.fromEntries(LISTS.map((k) => [k, v[k].length])) as typeof checked));
});
