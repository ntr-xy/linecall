// Migrations that rewrite rows: what an upgraded database holds is pinned here, since no other test starts from an
// older database.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, MIGRATIONS, openDatabase, snapshotBeforeMigrating } from "../src/db";

/** A database migrated up to (not including) migration `n`. */
function at(n: number): Database {
  const db = new Database(":memory:", { strict: true });
  for (let v = 0; v < n; v++) db.exec(MIGRATIONS[v]!);
  db.exec(`PRAGMA user_version = ${n}`);
  return db;
}

test("6: a SOL-only drip's recorded cost gains its fee, and it sent no collateral", () => {
  const db = at(5);
  db.query(
    "INSERT INTO drips (signature, wallet, client, lamports, last_valid_block_height, requested_at, state) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("S1", "W1", "203.0.113.7", 10_000_000, 1, 1, "landed");
  migrate(db);
  expect(db.query("SELECT lamports, collateral FROM drips").get()).toEqual({ lamports: 10_005_000, collateral: "0" });
});

test("8: a wallet may have several landed sends, never two pending", () => {
  const db = at(7);
  const insert = (signature: string, state: string) =>
    db
      .query(
        `INSERT INTO drips (signature, wallet, client, lamports, last_valid_block_height, requested_at, state)
         VALUES (?, 'W1', '203.0.113.7', 1, 1, 1, ?)`,
      )
      .run(signature, state);
  insert("S1", "landed");
  expect(() => insert("S2", "landed")).toThrow();
  migrate(db);
  insert("S2", "landed");
  insert("S3", "pending");
  expect(() => insert("S4", "pending")).toThrow("UNIQUE");
  insert("S5", "failed");
  expect(db.query("SELECT COUNT(*) AS n FROM drips WHERE wallet = 'W1'").get()).toEqual({ n: 4 });
});

test("10: sends recorded before name no player; sends from then on name theirs, looked up by player", () => {
  const db = at(9);
  db.query(
    `INSERT INTO drips (signature, wallet, client, lamports, collateral, last_valid_block_height, requested_at, state)
     VALUES ('S1', 'W1', '203.0.113.7', 1, '1', 1, 1, 'landed')`,
  ).run();
  migrate(db);
  expect(db.query("SELECT signature, player FROM drips").all()).toEqual([{ signature: "S1", player: null }]);
  db.query(
    `INSERT INTO drips (signature, wallet, player, client, lamports, collateral, last_valid_block_height, requested_at,
       state)
     VALUES ('S2', 'W1', 'did:privy:p', '203.0.113.7', 1, '1', 1, 2, 'pending')`,
  ).run();
  expect(db.query("SELECT signature, player FROM drips ORDER BY signature").all()).toEqual([
    { signature: "S1", player: null },
    { signature: "S2", player: "did:privy:p" },
  ]);
  const plan = db
    .query("EXPLAIN QUERY PLAN SELECT 1 FROM drips WHERE state IN ('pending', 'landed') AND player = ? AND wallet <> ?")
    .all("did:privy:p", "W2") as { detail: string }[];
  expect(plan.map((p) => p.detail).join("; ")).toContain("drips_player");
});

/** A database file migrated up to (not including) migration `n`, holding one drip. */
function fileAt(n: number): string {
  const path = join(mkdtempSync(join(tmpdir(), "parallax-db-")), "api.db");
  const db = new Database(path, { create: true, strict: true });
  for (let v = 0; v < n; v++) db.exec(MIGRATIONS[v]!);
  db.exec(`PRAGMA user_version = ${n}`);
  db.query(
    "INSERT INTO drips (signature, wallet, client, lamports, last_valid_block_height, requested_at, state) VALUES ('S1', 'W1', '203.0.113.7', 1, 1, 1, 'landed')",
  ).run();
  db.close();
  return path;
}

test("opening a database with migrations pending first keeps a copy of it as it stood", () => {
  const behind = MIGRATIONS.length - 1;
  const path = fileAt(behind);
  openDatabase(path).close();
  const kept = new Database(`${path}.pre-migration-${behind}`, { readonly: true, strict: true });
  expect(kept.query("PRAGMA user_version").get()).toEqual({ user_version: behind });
  expect(kept.query("SELECT signature FROM drips").all()).toEqual([{ signature: "S1" }]);
  const migrated = new Database(path, { readonly: true, strict: true });
  expect(migrated.query("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
});

test("one copy per version: a restart at the same version replaces it with the newer state", () => {
  const behind = MIGRATIONS.length - 1;
  const path = fileAt(behind);
  const dir = path.slice(0, path.lastIndexOf("/"));
  const db = new Database(path, { strict: true });
  expect(snapshotBeforeMigrating(db, path)).toBe(`${path}.pre-migration-${behind}`);
  db.query(
    "INSERT INTO drips (signature, wallet, client, lamports, last_valid_block_height, requested_at, state) VALUES ('S2', 'W2', '203.0.113.8', 1, 1, 1, 'landed')",
  ).run();
  snapshotBeforeMigrating(db, path);
  db.close();
  expect(
    readdirSync(dir)
      .filter((f) => f.includes("pre-migration"))
      .sort(),
  ).toEqual([`api.db.pre-migration-${behind}`]);
  const kept = new Database(`${path}.pre-migration-${behind}`, { readonly: true, strict: true });
  expect(kept.query("SELECT signature FROM drips ORDER BY signature").all()).toEqual([
    { signature: "S1" },
    { signature: "S2" },
  ]);
});

test("a copy left half-made by an earlier start does not stop the next one", () => {
  const behind = MIGRATIONS.length - 1;
  const path = fileAt(behind);
  writeFileSync(`${path}.pre-migration-${behind}.partial`, "torn");
  openDatabase(path).close();
  const kept = new Database(`${path}.pre-migration-${behind}`, { readonly: true, strict: true });
  expect(kept.query("SELECT signature FROM drips").all()).toEqual([{ signature: "S1" }]);
});

test("a new database, or one already up to date, is opened without a copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "parallax-db-"));
  const path = join(dir, "api.db");
  openDatabase(path).close();
  openDatabase(path).close();
  expect(readdirSync(dir).filter((f) => f.includes("pre-migration"))).toEqual([]);
});
