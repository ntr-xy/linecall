// Migrations that rewrite rows: what an upgraded database holds is pinned here, since no other test starts from an
// older database.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migrate, MIGRATIONS } from "../src/db";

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
