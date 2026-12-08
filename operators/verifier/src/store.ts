// The verifier's durable state: one SQLite file per verifier key (WAL, synchronous=FULL, so a committed write
// survives a crash or power loss).
//
// A round's row holds what only this machine knows: the Reading it committed to, the salt, and the commitment. They
// are written together, in one statement, before the commit transaction is built, and never change afterwards; the
// salt column is UNIQUE, so no salt can ever serve two rounds. Everything else about progress (did the commit land,
// was it revealed, did the round settle) is read back from the chain on every pass, so a crash between any two steps
// resumes from the chain's view and the stored secrets.
//
// States:
//   pending     discovered; no committable Reading yet (reading, or retrying the engine)
//   prepared    Reading + salt + commitment stored; commit not (yet) seen on chain
//   committed   our commitment is on chain
//   revealed    our reveal is on chain
//   settled     the round settled and our commit was closed (or was already gone)
//   abstained   no committable Reading before the commit deadline; never committed
//   missed      prepared, but the commit phase ended without our commit landing; never committed
//   unrevealed  committed, but the reveal phase ended without our reveal (the commit is penalized when closed); the
//               agent closes it once the round settles, to release the exposure it holds
//   forfeited   unrevealed, and our commit was closed (penalized) or was already gone
//   conflict    a commit by this verifier is on chain with a commitment we did not store (another process holds this
//               key); never revealed
// Terminal states only wait for the round account to close, when the archived segments are deleted.

import { Database } from "bun:sqlite";
import type { Reading } from "@parallax/core";

export type RoundState =
  | "pending"
  | "prepared"
  | "committed"
  | "revealed"
  | "settled"
  | "abstained"
  | "missed"
  | "unrevealed"
  | "forfeited"
  | "conflict";

/** States with chain work left. */
export const ACTIVE_STATES = [
  "pending",
  "prepared",
  "committed",
  "revealed",
  "unrevealed",
] as const satisfies readonly RoundState[];

export type RoundRow = {
  round: string;
  feed: string;
  feedName: string;
  windowStart: number;
  specHash: string;
  commitStart: number;
  commitEnd: number;
  revealEnd: number;
  state: RoundState;
  reading: Reading | null;
  salt: string | null;
  commitment: string | null;
  commitSig: string | null;
  revealSig: string | null;
  closeSig: string | null;
  note: string | null;
  /** Whether the archive directory may still hold segments. */
  archived: boolean;
};

export type NewRound = Pick<
  RoundRow,
  "round" | "feed" | "feedName" | "windowStart" | "specHash" | "commitStart" | "commitEnd" | "revealEnd"
>;

export type ReadAttempt = {
  round: string;
  startedAt: number;
  lockWaitMs: number;
  engineMs: number;
  exitCode: number | null;
  status: string | null;
  detail: string | null;
  /** The stream read (the Round's source at read time, `<platform>:<id>`), or null before the Round was read. */
  source: string | null;
};

export class StateConflict extends Error {
  override name = "StateConflict";
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rounds (
  round TEXT PRIMARY KEY,
  feed TEXT NOT NULL,
  feed_name TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  spec_hash TEXT NOT NULL,
  commit_start INTEGER NOT NULL,
  commit_end INTEGER NOT NULL,
  reveal_end INTEGER NOT NULL,
  state TEXT NOT NULL,
  reading TEXT,
  salt TEXT UNIQUE,
  commitment TEXT,
  commit_sig TEXT,
  reveal_sig TEXT,
  close_sig TEXT,
  note TEXT,
  archived INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- A Reading (with its salt and commitment) exactly from prepared on; never for a round that did not commit to one.
  CHECK ((reading IS NULL) = (state IN ('pending', 'abstained'))),
  CHECK ((reading IS NULL) = (salt IS NULL) AND (salt IS NULL) = (commitment IS NULL))
);
CREATE INDEX IF NOT EXISTS rounds_feed_window ON rounds (feed, window_start);
CREATE TABLE IF NOT EXISTS reads (
  id INTEGER PRIMARY KEY,
  round TEXT NOT NULL REFERENCES rounds (round),
  started_at INTEGER NOT NULL,
  lock_wait_ms INTEGER NOT NULL,
  engine_ms INTEGER NOT NULL,
  exit_code INTEGER,
  status TEXT,
  detail TEXT,
  -- The stream the engine was asked to read (the Round's source at read time), as <platform>:<id>; NULL if the read
  -- failed before the Round was read.
  source TEXT
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY,
  round TEXT NOT NULL REFERENCES rounds (round),
  -- revealed: the Reading we committed and revealed; observation: the latest uncommitted failure Reading.
  kind TEXT NOT NULL CHECK (kind IN ('revealed', 'observation')),
  envelope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  posted_at INTEGER,
  -- Publishing (publish.ts): failed attempts so far, when the next may be made (ms), and the API's reason when it
  -- refused the envelope for good (it is then never sent again).
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER,
  refused TEXT,
  UNIQUE (round, kind)
);
`;

type Raw = {
  round: string;
  feed: string;
  feed_name: string;
  window_start: number;
  spec_hash: string;
  commit_start: number;
  commit_end: number;
  reveal_end: number;
  state: RoundState;
  reading: string | null;
  salt: string | null;
  commitment: string | null;
  commit_sig: string | null;
  reveal_sig: string | null;
  close_sig: string | null;
  note: string | null;
  archived: number;
};

const fromRaw = (r: Raw): RoundRow => ({
  round: r.round,
  feed: r.feed,
  feedName: r.feed_name,
  windowStart: r.window_start,
  specHash: r.spec_hash,
  commitStart: r.commit_start,
  commitEnd: r.commit_end,
  revealEnd: r.reveal_end,
  state: r.state,
  reading: r.reading === null ? null : (JSON.parse(r.reading) as Reading),
  salt: r.salt,
  commitment: r.commitment,
  commitSig: r.commit_sig,
  revealSig: r.reveal_sig,
  closeSig: r.close_sig,
  note: r.note,
  archived: r.archived === 1,
});

export class Store {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    // A store written before reads recorded their source gains the column (its earlier reads have none).
    const readColumns = this.db.query("SELECT name FROM pragma_table_info('reads')").all() as { name: string }[];
    if (!readColumns.some((c) => c.name === "source")) this.db.exec("ALTER TABLE reads ADD COLUMN source TEXT");
    // A store written before the outbox was published gains its publishing columns (nothing was ever sent from it).
    const outboxColumns = new Set(
      (this.db.query("SELECT name FROM pragma_table_info('outbox')").all() as { name: string }[]).map((c) => c.name),
    );
    if (!outboxColumns.has("attempts"))
      this.db.exec("ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    if (!outboxColumns.has("next_at")) this.db.exec("ALTER TABLE outbox ADD COLUMN next_at INTEGER");
    if (!outboxColumns.has("refused")) this.db.exec("ALTER TABLE outbox ADD COLUMN refused TEXT");
  }

  close(): void {
    this.db.close();
  }

  /** Records a newly discovered round (pending). A round already known is left as it is. */
  discover(r: NewRound): boolean {
    const res = this.db
      .query(
        `INSERT INTO rounds (round, feed, feed_name, window_start, spec_hash, commit_start, commit_end, reveal_end,
                             state, created_at, updated_at)
         VALUES ($round, $feed, $feedName, $windowStart, $specHash, $commitStart, $commitEnd, $revealEnd,
                 'pending', $now, $now)
         ON CONFLICT (round) DO NOTHING`,
      )
      .run({ ...r, now: Date.now() });
    return res.changes === 1;
  }

  get(round: string): RoundRow | null {
    const raw = this.db.query("SELECT * FROM rounds WHERE round = ?").get(round) as Raw | null;
    return raw && fromRaw(raw);
  }

  /** Rounds with chain work left, oldest window first. */
  active(): RoundRow[] {
    const states = ACTIVE_STATES.map((s) => `'${s}'`).join(",");
    return (
      this.db.query(`SELECT * FROM rounds WHERE state IN (${states}) ORDER BY window_start, round`).all() as Raw[]
    ).map(fromRaw);
  }

  /**
   * Up to `limit` finished rounds whose archive may still exist and whose window started before `windowStartBefore`
   * (no round can be closed earlier than its retention after its window starts), oldest first.
   */
  archivedRounds(windowStartBefore: number, limit: number): RoundRow[] {
    const active = ACTIVE_STATES.map((s) => `'${s}'`).join(",");
    return (
      this.db
        .query(
          `SELECT * FROM rounds WHERE archived = 1 AND state NOT IN (${active}) AND window_start < ?
           ORDER BY window_start LIMIT ?`,
        )
        .all(windowStartBefore, limit) as Raw[]
    ).map(fromRaw);
  }

  all(): RoundRow[] {
    return (this.db.query("SELECT * FROM rounds ORDER BY window_start, round").all() as Raw[]).map(fromRaw);
  }

  /** Moves `round` from exactly `from` to `to`, setting `extra` columns; throws StateConflict otherwise. */
  #transition(round: string, from: readonly RoundState[], to: RoundState, extra: Record<string, string | null> = {}) {
    const sets = Object.keys(extra).map((k) => `${k} = $${k}`);
    const res = this.db
      .query(
        `UPDATE rounds SET state = $to, updated_at = $now${sets.map((s) => `, ${s}`).join("")}
         WHERE round = $round AND state IN (${from.map((s) => `'${s}'`).join(",")})`,
      )
      .run({ round, to, now: Date.now(), ...extra });
    if (res.changes !== 1) {
      const current = this.get(round)?.state ?? "unknown";
      throw new StateConflict(`round ${round}: ${current} → ${to} (expected from ${from.join("|")})`);
    }
  }

  /**
   * Stores the Reading this verifier commits to, with its salt and commitment, in one write: the only way a round
   * gets them, and only once (pending → prepared). A salt already used by any round is refused (UNIQUE).
   */
  prepare(round: string, reading: Reading, salt: string, commitment: string): void {
    this.#transition(round, ["pending"], "prepared", { reading: JSON.stringify(reading), salt, commitment });
  }

  committed(round: string, signature: string | null): void {
    this.#transition(round, ["prepared"], "committed", { commit_sig: signature });
  }

  revealed(round: string, signature: string | null): void {
    this.#transition(round, ["committed"], "revealed", { reveal_sig: signature });
  }

  settled(round: string, signature: string | null): void {
    this.#transition(round, ["revealed"], "settled", { close_sig: signature });
  }

  abstained(round: string, reason: string): void {
    this.#transition(round, ["pending"], "abstained", { note: reason });
  }

  missed(round: string, reason: string): void {
    this.#transition(round, ["prepared"], "missed", { note: reason });
  }

  unrevealed(round: string, reason: string): void {
    this.#transition(round, ["committed"], "unrevealed", { note: reason });
  }

  forfeited(round: string, signature: string | null): void {
    this.#transition(round, ["unrevealed"], "forfeited", { close_sig: signature });
  }

  conflict(round: string, reason: string): void {
    this.#transition(round, ["prepared", "committed"], "conflict", { note: reason });
  }

  /**
   * Records the signature of a commit or reveal that was broadcast but not seen confirmed (its send reached its
   * deadline): before the round is labelled, the agent looks it up.
   */
  sent(round: string, what: "commit" | "reveal", signature: string): void {
    const [column, state] = what === "commit" ? ["commit_sig", "prepared"] : ["reveal_sig", "committed"];
    const res = this.db
      .query(`UPDATE rounds SET ${column} = ?, updated_at = ? WHERE round = ? AND state = ?`)
      .run(signature, Date.now(), round, state);
    if (res.changes !== 1) throw new StateConflict(`round ${round}: no ${what} to record in state ${state}`);
  }

  /** A transient problem worth showing in status; does not change the state. */
  note(round: string, note: string): void {
    this.db.query("UPDATE rounds SET note = ?, updated_at = ? WHERE round = ?").run(note, Date.now(), round);
  }

  archiveDeleted(round: string): void {
    this.db.query("UPDATE rounds SET archived = 0, updated_at = ? WHERE round = ?").run(Date.now(), round);
  }

  recordRead(a: ReadAttempt): void {
    this.db
      .query(
        `INSERT INTO reads (round, started_at, lock_wait_ms, engine_ms, exit_code, status, detail, source)
         VALUES ($round, $startedAt, $lockWaitMs, $engineMs, $exitCode, $status, $detail, $source)`,
      )
      .run(a);
  }

  reads(round?: string): ReadAttempt[] {
    const rows = (
      round
        ? this.db.query("SELECT * FROM reads WHERE round = ? ORDER BY id").all(round)
        : this.db.query("SELECT * FROM reads ORDER BY id").all()
    ) as Record<string, unknown>[];
    return rows.map((r) => ({
      round: r.round as string,
      startedAt: r.started_at as number,
      lockWaitMs: r.lock_wait_ms as number,
      engineMs: r.engine_ms as number,
      exitCode: r.exit_code as number | null,
      status: r.status as string | null,
      detail: r.detail as string | null,
      source: r.source as string | null,
    }));
  }

  /**
   * Queues a signed envelope for the API: the revealed Reading once per round; for an observation (an uncommitted
   * failure Reading) the latest replaces an earlier one that was not posted yet.
   */
  enqueue(round: string, kind: "revealed" | "observation", envelope: unknown): void {
    const onConflict =
      kind === "revealed"
        ? "DO NOTHING"
        : "DO UPDATE SET envelope = excluded.envelope, created_at = excluded.created_at, attempts = 0, next_at = NULL, " +
          "refused = NULL WHERE posted_at IS NULL";
    this.db
      .query(
        `INSERT INTO outbox (round, kind, envelope, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (round, kind) ${onConflict}`,
      )
      .run(round, kind, JSON.stringify(envelope), Date.now());
  }

  outbox(): OutboxEntry[] {
    return (this.db.query("SELECT * FROM outbox ORDER BY id").all() as Record<string, unknown>[]).map(outboxEntry);
  }

  /**
   * Entries to publish at `nowMs`: not posted, not refused for good, and past their retry time; newest first, so a fresh
   * reading (what a receipt is waiting for) never queues behind a backlog.
   */
  dueOutbox(nowMs: number, limit: number): OutboxEntry[] {
    return (
      this.db
        .query(
          `SELECT * FROM outbox WHERE posted_at IS NULL AND refused IS NULL AND (next_at IS NULL OR next_at <= ?)
           ORDER BY id DESC LIMIT ?`,
        )
        .all(nowMs, limit) as Record<string, unknown>[]
    ).map(outboxEntry);
  }

  // Each outcome is recorded against the envelope that was sent (`sent`, its stored text): an observation replaced
  // while its post was in flight keeps the replacement unsent and due.

  /** The API stored the envelope (or already held exactly it). */
  outboxPosted(entry: OutboxEntry, atMs: number): void {
    this.db
      .query("UPDATE outbox SET posted_at = ?, next_at = NULL WHERE id = ? AND envelope = ?")
      .run(atMs, entry.id, entry.sent);
  }

  /** A failed attempt that may succeed later: try again at `nextAtMs`. */
  outboxRetry(entry: OutboxEntry, nextAtMs: number): void {
    this.db
      .query("UPDATE outbox SET attempts = attempts + 1, next_at = ? WHERE id = ? AND envelope = ?")
      .run(nextAtMs, entry.id, entry.sent);
  }

  /** The API refused the envelope for good, or never settled it: never sent again (a replacing observation clears it). */
  outboxRefused(entry: OutboxEntry, reason: string): void {
    this.db
      .query("UPDATE outbox SET attempts = attempts + 1, refused = ? WHERE id = ? AND envelope = ?")
      .run(reason, entry.id, entry.sent);
  }

  /** Consecutive abstentions at the end of each feed's history (rounds that reached a decision only). */
  consecutiveAbstentions(): Map<string, number> {
    const out = new Map<string, number>();
    const rows = this.db
      .query(`SELECT feed_name, state FROM rounds WHERE state != 'pending' ORDER BY feed_name, window_start DESC`)
      .all() as { feed_name: string; state: RoundState }[];
    const done = new Set<string>();
    for (const r of rows) {
      if (!out.has(r.feed_name)) out.set(r.feed_name, 0);
      if (done.has(r.feed_name)) continue;
      if (r.state === "abstained") out.set(r.feed_name, out.get(r.feed_name)! + 1);
      else done.add(r.feed_name);
    }
    return out;
  }
}

/** A signed Reading queued for the API (publish.ts). */
export type OutboxEntry = {
  id: number;
  round: string;
  kind: "revealed" | "observation";
  envelope: unknown;
  /** The envelope's stored JSON text: what is posted, byte for byte, and what an outcome is recorded against. */
  sent: string;
  postedAt: number | null;
  attempts: number;
  nextAt: number | null;
  refused: string | null;
};

function outboxEntry(r: Record<string, unknown>): OutboxEntry {
  return {
    id: r.id as number,
    round: r.round as string,
    kind: r.kind as "revealed" | "observation",
    envelope: JSON.parse(r.envelope as string),
    sent: r.envelope as string,
    postedAt: r.posted_at as number | null,
    attempts: r.attempts as number,
    nextAt: r.next_at as number | null,
    refused: r.refused as string | null,
  };
}
