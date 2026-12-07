import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateConflict, Store, type NewRound } from "../src/store";
import { fixture } from "./fixtures";

const fresh = () => new Store(join(mkdtempSync(join(tmpdir(), "verifier-store-")), "v.sqlite"));
const round = (n: number, feedName = "tokyo"): NewRound => ({
  round: `round-${n}`,
  feed: "feed",
  feedName,
  windowStart: 1_000 + n * 600,
  specHash: "aa",
  commitStart: 1_090 + n * 600,
  commitEnd: 1_570 + n * 600,
  revealEnd: 1_690 + n * 600,
});
const reading = fixture().ok;

describe("store", () => {
  test("discovering a known round leaves it as it is", () => {
    const s = fresh();
    expect(s.discover(round(1))).toBe(true);
    s.prepare("round-1", reading, "11".repeat(32), "c1");
    expect(s.discover(round(1))).toBe(false);
    expect(s.get("round-1")!.state).toBe("prepared");
  });

  test("a salt can serve one round only", () => {
    const s = fresh();
    s.discover(round(1));
    s.discover(round(2));
    s.prepare("round-1", reading, "11".repeat(32), "c1");
    expect(() => s.prepare("round-2", reading, "11".repeat(32), "c2")).toThrow(/UNIQUE/);
    expect(s.get("round-2")!.state).toBe("pending");
  });

  test("a round is prepared once: its Reading, salt and commitment never change", () => {
    const s = fresh();
    s.discover(round(1));
    s.prepare("round-1", reading, "11".repeat(32), "c1");
    expect(() => s.prepare("round-1", reading, "22".repeat(32), "c2")).toThrow(StateConflict);
    expect(s.get("round-1")!.salt).toBe("11".repeat(32));
  });

  test("transitions only from their source states", () => {
    const s = fresh();
    s.discover(round(1));
    expect(() => s.committed("round-1", null)).toThrow(StateConflict);
    expect(() => s.revealed("round-1", null)).toThrow(StateConflict);
    s.prepare("round-1", reading, "11".repeat(32), "c1");
    expect(() => s.abstained("round-1", "late")).toThrow(StateConflict);
    s.committed("round-1", "sig");
    s.revealed("round-1", "sig2");
    s.settled("round-1", null);
    expect(s.get("round-1")!.state).toBe("settled");
    expect(s.active()).toEqual([]);
  });

  test("an abstained round never holds a Reading (schema check)", () => {
    const s = fresh();
    s.discover(round(1));
    s.abstained("round-1", "feed down");
    expect(() =>
      s.db.query("UPDATE rounds SET reading = '{}', salt = 'x', commitment = 'y' WHERE round = 'round-1'").run(),
    ).toThrow(/CHECK/);
  });

  test("survives reopening: the stored secrets are what was written", () => {
    const dir = mkdtempSync(join(tmpdir(), "verifier-store-"));
    const a = new Store(join(dir, "v.sqlite"));
    a.discover(round(1));
    a.prepare("round-1", reading, "11".repeat(32), "c1");
    a.close();
    const b = new Store(join(dir, "v.sqlite"));
    const row = b.get("round-1")!;
    expect([row.state, row.salt, row.commitment]).toEqual(["prepared", "11".repeat(32), "c1"]);
    expect(row.reading).toEqual(reading);
  });

  test("consecutive abstentions count back from each feed's latest decided round", () => {
    const s = fresh();
    for (const n of [1, 2, 3, 4]) s.discover(round(n));
    s.discover(round(5, "jackson"));
    s.prepare("round-1", reading, "11".repeat(32), "c1");
    s.abstained("round-2", "x");
    s.abstained("round-3", "x");
    s.abstained("round-5", "x");
    // round-4 is still pending: not counted either way.
    expect(Object.fromEntries(s.consecutiveAbstentions())).toEqual({ tokyo: 2, jackson: 1 });
  });

  test("outbox: a revealed envelope is queued once; an observation keeps the latest", () => {
    const s = fresh();
    s.discover(round(1));
    s.enqueue("round-1", "observation", { n: 1 });
    s.enqueue("round-1", "observation", { n: 2 });
    s.enqueue("round-1", "revealed", { r: 1 });
    s.enqueue("round-1", "revealed", { r: 2 });
    expect(s.outbox().map((e) => [e.kind, e.envelope])).toEqual([
      ["observation", { n: 2 }],
      ["revealed", { r: 1 }],
    ]);
  });

  test("writes are fully synchronous (a committed write survives power loss)", () => {
    const s = fresh();
    expect((s.db.query("PRAGMA synchronous").get() as { synchronous: number }).synchronous).toBe(2);
  });

  test("cleanup candidates are finished rounds only, before the given window start, oldest first, bounded", () => {
    const s = fresh();
    for (const n of [1, 2, 3, 4, 5]) s.discover(round(n));
    s.abstained("round-1", "x");
    s.abstained("round-2", "x");
    s.abstained("round-5", "x");
    // round-3 and round-4 are still active (pending).
    expect(s.archivedRounds(1_000 + 4 * 600, 10).map((r) => r.round)).toEqual(["round-1", "round-2"]);
    expect(s.archivedRounds(1_000 + 9 * 600, 1).map((r) => r.round)).toEqual(["round-1"]);
    s.archiveDeleted("round-1");
    expect(s.archivedRounds(1_000 + 9 * 600, 10).map((r) => r.round)).toEqual(["round-2", "round-5"]);
  });

  test("a sent-but-unseen signature is recorded only in the state that sends it", () => {
    const s = fresh();
    s.discover(round(1));
    expect(() => s.sent("round-1", "commit", "sig")).toThrow(StateConflict);
    s.prepare("round-1", reading, "11".repeat(32), "c1");
    s.sent("round-1", "commit", "sig");
    expect(s.get("round-1")!.commitSig).toBe("sig");
    expect(() => s.sent("round-1", "reveal", "sig2")).toThrow(StateConflict);
  });

  test("a read records the stream it read; a store from before that gains the column", () => {
    const path = join(mkdtempSync(join(tmpdir(), "verifier-store-")), "v.sqlite");
    // The reads table as stores wrote it before reads recorded their source.
    const old = new Database(path, { create: true });
    old.exec(`CREATE TABLE reads (id INTEGER PRIMARY KEY, round TEXT NOT NULL, started_at INTEGER NOT NULL,
      lock_wait_ms INTEGER NOT NULL, engine_ms INTEGER NOT NULL, exit_code INTEGER, status TEXT, detail TEXT)`);
    old.exec("INSERT INTO reads (round, started_at, lock_wait_ms, engine_ms) VALUES ('round-0', 1, 0, 0)");
    old.close();
    const s = new Store(path);
    s.discover(round(1));
    const read = { startedAt: 2, lockWaitMs: 0, engineMs: 5, exitCode: 0, status: "ok", detail: null };
    s.recordRead({ round: "round-1", ...read, source: "youtube:DoUOrTJbIu4" });
    expect(s.reads("round-1").map((r) => r.source)).toEqual(["youtube:DoUOrTJbIu4"]);
    expect(s.reads("round-0").map((r) => r.source)).toEqual([null]);
    s.close();
    expect(() => new Store(path).close()).not.toThrow(); // reopening does not add it twice
  });
});
