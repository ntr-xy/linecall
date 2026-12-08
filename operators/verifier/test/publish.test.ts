import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Publisher } from "../src/publish";
import { Store, type NewRound } from "../src/store";

const round = (n: number): NewRound => ({
  round: `round-${n}`,
  feed: "feed",
  feedName: "tokyo",
  windowStart: 1_000 + n * 600,
  specHash: "aa",
  commitStart: 1_090 + n * 600,
  commitEnd: 1_570 + n * 600,
  revealEnd: 1_690 + n * 600,
});

type Answer = { status: number; body?: unknown; retryAfter?: number } | Error;

/** A store with one queued entry per round, a fake API answering from a script, and a settable clock (ms). */
function setup(rounds: number[]) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "verifier-publish-")), "v.sqlite"));
  for (const n of rounds) {
    store.discover(round(n));
    store.enqueue(`round-${n}`, "revealed", { n });
  }
  const answers: Answer[] = [];
  const posts: { url: string; body: unknown }[] = [];
  const logs: string[] = [];
  let now = 1_000_000;
  const publisher = new Publisher({
    store,
    api: "http://api.test:8787",
    log: {
      info: (m) => logs.push(`info ${m}`),
      warn: (m) => logs.push(`warn ${m}`),
      error: (m) => logs.push(`error ${m}`),
    },
    clock: () => now,
    fetch: async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body as string) });
      const a = answers.shift() ?? { status: 201, body: {} };
      if (a instanceof Error) throw a;
      const headers = new Headers({ "content-type": "application/json" });
      if (a.retryAfter !== undefined) headers.set("retry-after", String(a.retryAfter));
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers });
    },
  });
  return { store, publisher, answers, posts, logs, advance: (ms: number) => (now += ms), now: () => now };
}

describe("publisher", () => {
  test("posts each due envelope to its round's readings route and marks it posted", async () => {
    const t = setup([1, 2]);
    t.answers.push({ status: 201 }, { status: 200 });
    expect(await t.publisher.flush()).toEqual(["posted", "posted"]);
    expect(t.posts).toEqual([
      { url: "http://api.test:8787/v1/rounds/round-2/readings", body: { n: 2 } },
      { url: "http://api.test:8787/v1/rounds/round-1/readings", body: { n: 1 } },
    ]);
    expect(t.store.outbox().map((e) => e.postedAt)).toEqual([t.now(), t.now()]);
    expect(await t.publisher.flush()).toEqual([]); // nothing is sent twice
  });

  test("409 with Retry-After waits exactly that long, then sends again", async () => {
    const t = setup([1]);
    t.answers.push({ status: 409, body: { error: "commits are sealed at …" }, retryAfter: 120 });
    expect(await t.publisher.flush()).toEqual(["retry"]);
    t.advance(119_000);
    expect(await t.publisher.flush()).toEqual([]);
    t.advance(1_000);
    expect(await t.publisher.flush()).toEqual(["posted"]);
  });

  test.each([400, 401, 403, 409, 422])(
    "%i without Retry-After is refused for good, with the API's reason",
    async (status) => {
      const t = setup([1]);
      t.answers.push({ status, body: { error: "a different reading by this verifier is already stored" } });
      expect(await t.publisher.flush()).toEqual(["refused"]);
      const [entry] = t.store.outbox();
      expect(entry!.refused).toBe(`${status}: a different reading by this verifier is already stored`);
      expect(entry!.postedAt).toBeNull();
      t.advance(24 * 3600_000);
      expect(await t.publisher.flush()).toEqual([]);
      expect(t.logs.some((l) => l.startsWith("error "))).toBe(true);
    },
  );

  test.each<Answer>([{ status: 404 }, { status: 503 }, { status: 500 }, new Error("ECONNREFUSED")])(
    "a transient failure (%p) backs off exponentially, capped at an hour",
    async (failure) => {
      const t = setup([1]);
      const waits: number[] = [];
      for (let i = 0; i < 9; i++) {
        t.answers.push(failure);
        const before = t.now();
        expect(await t.publisher.flush()).toEqual(["retry"]);
        const next = t.store.outbox()[0]!.nextAt!;
        waits.push(next - before);
        t.advance(next - before);
      }
      expect(waits).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600, 3600].map((s) => s * 1000));
      expect(await t.publisher.flush()).toEqual(["posted"]);
    },
  );

  test("a backlog drains in batches of ten, newest first: a fresh reading never waits behind it", async () => {
    const t = setup(Array.from({ length: 23 }, (_, i) => i + 1));
    expect((await t.publisher.flush()).length).toBe(10);
    expect((await t.publisher.flush()).length).toBe(10);
    expect((await t.publisher.flush()).length).toBe(3);
    expect(t.posts.map((p) => (p.body as { n: number }).n)).toEqual(Array.from({ length: 23 }, (_, i) => 23 - i));
  });

  test("429 (the per-address limit every local verifier shares) ends the pass; the entry waits Retry-After, else a minute", async () => {
    const t = setup([1, 2, 3]);
    t.answers.push({ status: 201 }, { status: 429, body: { error: "too many readings" } });
    expect(await t.publisher.flush()).toEqual(["posted", "throttled"]); // round 1 is never asked this pass
    expect(t.store.outbox().find((e) => e.round === "round-2")!.nextAt).toBe(t.now() + 60_000);
    t.answers.push({ status: 429, body: {}, retryAfter: 5 });
    expect(await t.publisher.flush()).toEqual(["throttled"]); // round 1 now
    expect(t.store.outbox().find((e) => e.round === "round-1")!.nextAt).toBe(t.now() + 5_000);
  });

  test("an entry the API never settles is given up after 24 attempts, with the last reason", async () => {
    const t = setup([1]);
    const outcomes: string[] = [];
    for (let i = 0; i < 24; i++) {
      t.answers.push({ status: 404, body: { error: "no round round-1" } });
      outcomes.push(...(await t.publisher.flush()));
      t.advance(3_600_000);
    }
    expect(outcomes).toEqual([...Array(23).fill("retry"), "refused"]);
    expect(t.store.outbox()[0]!.refused).toBe("never settled after 24 attempts; last: 404: no round round-1");
    expect(await t.publisher.flush()).toEqual([]);
  });

  test("an observation replaced while its post is in flight stays unsent and due: outcomes bind to what was sent", async () => {
    const t = setup([]);
    t.store.discover(round(1));
    t.store.enqueue("round-1", "observation", { o: 1 });
    t.answers.push({ status: 201 });
    const [entry] = t.store.dueOutbox(t.now(), 10);
    t.store.enqueue("round-1", "observation", { o: 2 }); // the agent re-observes during the post
    t.store.outboxPosted(entry!, t.now());
    const [row] = t.store.outbox();
    expect([row!.envelope, row!.postedAt]).toEqual([{ o: 2 }, null]);
    expect(await t.publisher.flush()).toEqual(["posted"]);
    expect(t.posts.map((p) => p.body)).toEqual([{ o: 2 }]);
  });

  test("a replacing observation is sent again even after its predecessor was refused", async () => {
    const t = setup([]);
    t.store.discover(round(1));
    t.store.enqueue("round-1", "observation", { o: 1 });
    t.answers.push({ status: 422, body: { error: "not of this round" } });
    expect(await t.publisher.flush()).toEqual(["refused"]);
    t.store.enqueue("round-1", "observation", { o: 2 });
    expect(await t.publisher.flush()).toEqual(["posted"]);
    expect(t.posts.map((p) => p.body)).toEqual([{ o: 1 }, { o: 2 }]);
  });

  test("a malformed API URL fails at construction", () => {
    const t = setup([]);
    expect(() => new Publisher({ store: t.store, api: "not a url", log: console })).toThrow(/not a URL/);
  });

  test("a store written before publishing gains its columns, keeping its queued entries unposted", () => {
    const path = join(mkdtempSync(join(tmpdir(), "verifier-publish-")), "v.sqlite");
    new Store(path).close();
    const db = new Database(path);
    db.exec(
      "ALTER TABLE outbox DROP COLUMN attempts; ALTER TABLE outbox DROP COLUMN next_at; ALTER TABLE outbox DROP COLUMN refused;",
    );
    db.close();
    const store = new Store(path);
    store.discover(round(1));
    store.enqueue("round-1", "revealed", { n: 1 });
    expect(store.dueOutbox(0, 10).map((e) => [e.round, e.attempts, e.nextAt, e.refused])).toEqual([
      ["round-1", 0, null, null],
    ]);
  });
});
