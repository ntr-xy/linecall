// Signed readings verifiers publish (architecture §3.1, §12 "Commit policy"): accepted only when everything checkable
// checks out against the index, stored once per (verifier, round) as the exact canonical envelope. A reading is
// accepted for a round iff
//   - it is a valid signed envelope whose signature verifies (reading-version.ts: the one place the version lives);
//   - it is of the round (its spec hash and window are the round's) and follows that spec (checkReading);
//   - `operator` is the operator of the Verifier account `verifier` (as last reconciled);
//   - commits are sealed: the reconciled state is past the round's commit phase, so publishing cannot help anyone
//     commit, and the index has seen every commit;
//   - and either the verifier committed and revealed and the reading is exactly what it revealed (kind `revealed`), or
//     it did not commit and is approved (kind `observation`: a verifier that abstained, e.g. on `feed_down`, publishes
//     its failure reading signed but uncommitted; these explain a NoQuorum on chain). A commit not yet revealed, or
//     never revealed, has nothing to check the reading against: refused. An observation carries a failure status:
//     a footage-derived one (`ok`, `view_mismatch`) is what verifiers commit, never publish uncommitted (commit policy).
//   - Committed or not, and the reveal, are decided from what the reconciles saw (`commits_seen`, kept after the
//     accounts close), not from history, which a flood can keep behind (DESIGN.md §2a). A commit account lives from
//     its commit through the reveal end (closing needs the round settled) and then the keeper's close grace, so a
//     reconcile past the commit end reads every commit of the round and seals it (`commit_sets`): a verifier absent
//     from a sealed round did not commit. A reveal is final once a reconcile read the commit at or past the reveal end.
//   - A round the reconciles never saw whole (its commits closed before this index read them: it started late, or
//     its reconciles failed throughout) is decided from the oracle's history once that is read past the reveal end
//     with no halt (every commit and reveal is then indexed); before, 409 with a Retry-After.
// Requests never reach the chain: everything is checked against the reconciled index, so a reading posted before the
// index has caught up is refused with 409 and a Retry-After.

import type { Database } from "bun:sqlite";
import { decodeOracle, ORACLE_PROGRAM_ID } from "@parallax/chain";
import { isFootageDerived, ReadingMismatch, toHex, type SourceLocator } from "@parallax/core";
import { ZodError } from "zod";
import {
  canonicalEnvelope,
  checkAgainstRound,
  readingOf,
  revealFor,
  verifyEnvelope,
  type Envelope,
} from "./reading-version";
import type { SpecStore } from "./specs";
import type { Views } from "./views";

export type ReadingKind = "revealed" | "observation";
export type StoredReading = { kind: ReadingKind; receivedAt: number; envelope: Envelope };

export class ReadingRefused extends Error {
  override name = "ReadingRefused";
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 503,
    message: string,
    /** Seconds after which retrying may succeed (409 while the index catches up). */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Readings {
  constructor(
    readonly o: {
      db: Database;
      views: Views;
      specs: SpecStore;
      /** The indexer's poll interval: how long a retry should wait for the index to catch up. */
      pollSecs: number;
      /** Local time, unix seconds. */
      clock?: () => number;
    },
  ) {}

  async submit(round: string, body: unknown): Promise<{ created: boolean } & StoredReading> {
    const { db, views, specs, pollSecs } = this.o;
    let env: Envelope;
    try {
      env = verifyEnvelope(body);
    } catch (e) {
      if (e instanceof ZodError)
        throw new ReadingRefused(400, `not a signed reading: ${e.issues.map((i) => i.message).join("; ")}`);
      throw new ReadingRefused(401, message(e));
    }
    const r = views.round(round);
    if (!r) throw new ReadingRefused(404, `no round ${round}`);
    const of = readingOf(env);
    if (of.specHash !== r.specHash || of.windowStart !== r.windowStart)
      throw new ReadingRefused(
        422,
        `the reading is of spec ${of.specHash} at ${of.windowStart}; the round is of spec ${r.specHash} at ${r.windowStart}`,
      );
    const spec = specs.spec(r.specHash);
    if (!spec) throw new ReadingRefused(503, `the API does not serve the round's spec ${r.specHash}`);
    try {
      checkAgainstRound(env, spec, { platform: r.source.platform, id: r.source.id } as SourceLocator);
    } catch (e) {
      if (e instanceof ReadingMismatch) throw new ReadingRefused(422, e.message);
      throw e;
    }

    const row = db.query("SELECT data FROM verifier_accounts WHERE address = ?").get(env.verifier) as {
      data: Uint8Array;
    } | null;
    if (!row) throw new ReadingRefused(403, `no Verifier account ${env.verifier}`);
    const verifier = decodeOracle("verifier", { owner: ORACLE_PROGRAM_ID, data: row.data });
    if (verifier.operator.toBase58() !== env.operator)
      throw new ReadingRefused(403, `${env.operator} is not the operator of verifier ${env.verifier}`);

    // The reconciled state must postdate the commit phase, so every commit of the round is in it.
    const seen = views.reconciledAt();
    if (seen === null || seen < r.commitEnd)
      throw new ReadingRefused(
        409,
        `commits are sealed at ${r.commitEnd}; the index has read the chain to ${seen ?? "nothing yet"}`,
        Math.max(pollSecs, r.commitEnd - (views.now() ?? r.commitEnd)),
      );

    // Committed or not, and the reveal, from what the reconciles saw of the round's commits (kept after the accounts
    // close: no history needed); history is asked only about rounds the reconciles never saw whole.
    const seenCommit = views.seenCommit(round, env.verifier);
    const indexed = r.commits.find((c) => c.verifier === env.verifier); // its account now, else its events
    // The oracle's history covers the reveal phase once its cursor's block time is past the reveal end: every earlier
    // transaction (every commit and reveal of the round) is then indexed.
    const readTo = views.historyReadTo(ORACLE_PROGRAM_ID.toBase58());
    const historyCovers = readTo !== null && readTo > r.revealEnd;
    const committed =
      seenCommit !== null || indexed !== undefined ? true : views.commitsSealed(round) || historyCovers ? false : null;
    if (committed === null)
      throw new ReadingRefused(
        409,
        `the reconciles did not see this round's commits whole (they closed before this index read them) and the ` +
          `oracle's history is read to ${readTo ?? "nothing (or is halted)"}, not past the reveal end ` +
          `${r.revealEnd}: retry`,
        pollSecs,
      );
    let kind: ReadingKind;
    if (committed) {
      const revealed = seenCommit?.reveal ?? indexed?.reveal ?? null;
      if (!revealed) {
        // No reveal can come once the reveal phase is over: a read at or past the reveal end without one settles it.
        if ((seenCommit === null || seenCommit.lastSeen < r.revealEnd) && !historyCovers)
          throw new ReadingRefused(409, "the verifier committed and its reveal is not indexed yet: retry", pollSecs);
        throw new ReadingRefused(
          409,
          "the verifier committed and never revealed: nothing to check its reading against",
        );
      }
      let ours: { value: string; evidenceRoot: string; status: string };
      try {
        const rv = revealFor(env);
        ours = { value: rv.value.toString(), evidenceRoot: toHex(rv.evidenceRoot), status: rv.status };
      } catch (e) {
        throw new ReadingRefused(
          422,
          `the verifier revealed in this round, so its reading must be committable: ${message(e)}`,
        );
      }
      if (
        ours.value !== revealed.value ||
        ours.evidenceRoot !== revealed.evidenceRoot ||
        ours.status !== revealed.status
      )
        throw new ReadingRefused(
          422,
          `the reading (${ours.status}, ${ours.value}, ${ours.evidenceRoot}) is not what the verifier revealed ` +
            `(${revealed.status}, ${revealed.value}, ${revealed.evidenceRoot})`,
        );
      kind = "revealed";
    } else {
      if (verifier.status !== "approved")
        throw new ReadingRefused(403, `observations are accepted from approved verifiers only (${verifier.status})`);
      if (isFootageDerived(of.status))
        throw new ReadingRefused(
          422,
          `an uncommitted reading must be a failure observation; ${of.status} is footage-derived, which verifiers ` +
            `commit and reveal`,
        );
      kind = "observation";
    }

    const canonical = canonicalEnvelope(env);
    const receivedAt = (this.o.clock ?? (() => Math.floor(Date.now() / 1000)))();
    const inserted = db
      .query(
        `INSERT INTO readings (round, verifier, feed, window_start, operator, kind, status, envelope, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (round, verifier) DO NOTHING`,
      )
      .run(round, env.verifier, r.feed, r.windowStart, env.operator, kind, of.status, canonical, receivedAt).changes;
    if (inserted === 1) return { created: true, kind, receivedAt, envelope: env };
    const stored = db
      .query("SELECT kind, envelope, received_at FROM readings WHERE round = ? AND verifier = ?")
      .get(round, env.verifier) as { kind: ReadingKind; envelope: string; received_at: number };
    if (stored.envelope !== canonical)
      throw new ReadingRefused(409, "a different reading by this verifier is already stored for this round");
    return { created: false, kind: stored.kind, receivedAt: stored.received_at, envelope: env };
  }

  /** The round's readings, oldest first (`kind` filters). */
  list(round: string, kind?: ReadingKind): StoredReading[] {
    const rows = (
      kind === undefined
        ? this.o.db
            .query("SELECT kind, envelope, received_at FROM readings WHERE round = ? ORDER BY received_at, rowid")
            .all(round)
        : this.o.db
            .query(
              "SELECT kind, envelope, received_at FROM readings WHERE round = ? AND kind = ? ORDER BY received_at, rowid",
            )
            .all(round, kind)
    ) as { kind: ReadingKind; envelope: string; received_at: number }[];
    return rows.map((r) => ({ kind: r.kind, receivedAt: r.received_at, envelope: JSON.parse(r.envelope) as Envelope }));
  }

  /** A feed's failure observations (uncommitted readings), newest window first. */
  observations(feed: string, before: number | null, limit: number): (StoredReading & { round: string })[] {
    const rows = this.o.db
      .query(
        `SELECT round, kind, envelope, received_at FROM readings WHERE feed = ? AND kind = 'observation' AND window_start < ?
         ORDER BY window_start DESC, received_at, rowid LIMIT ?`,
      )
      .all(feed, before ?? Number.MAX_SAFE_INTEGER, limit) as {
      round: string;
      kind: ReadingKind;
      envelope: string;
      received_at: number;
    }[];
    return rows.map((r) => ({
      round: r.round,
      kind: r.kind,
      receivedAt: r.received_at,
      envelope: JSON.parse(r.envelope) as Envelope,
    }));
  }
}
