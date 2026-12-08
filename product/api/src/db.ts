// The API's SQLite store (bun:sqlite, WAL): one file, one writer (this process). Migrations are versioned in code and
// applied in order at open; `PRAGMA user_version` records the last one applied, and a database newer than this code is
// refused rather than guessed at. DESIGN.md §1 and §5 say what is stored and why.
//
//   *_accounts   current state: the raw bytes of every account of that type, as of the last reconcile (replaced
//                wholesale, so a closed account is gone); decoded on read by @parallax/chain
//   transactions every transaction read from a followed address's history (finalized), ok or failed: once here, it is
//                never fetched again
//   pm_amm_transactions  the recorded form of each successful one that executed pm-AMM (re-attributed from here)
//   events       our programs' CPI events of successful transactions, keyed (signature, position)
//   pm_flows     pm-AMM instructions on our markets with their own token flows, keyed (signature, instruction, inner)
//   cursors      per followed address, the newest signature up to which its history is ingested
//   halts        per address, the transaction ingestion stopped at, and why
//   commits_seen every commit any reconcile read, with its reveal once seen (kept after the account closes)
//   commit_sets  rounds whose every commit is in commits_seen (sealed by a reconcile past the commit end)
//   readings     signed readings verifiers published (not chain data: kept across everything else)
//   drips        the drip's sends (SOL and collateral) and the player each is for: recorded before broadcast, settled
//                by their fate (not chain data either)
//   initials     each wallet's arcade initials, as it last signed them (not chain data)
//   program_deployments  each of our programs' deployment as the last successful read found it (@parallax/chain
//                readDeployments: its loader, upgrade authority, deploy slot, its published IDL against the build),
//                replaced wholesale; program_reads: the last read attempted, and when the rows were read
//
// Amounts are decimal TEXT (u64 range, signed for deltas), summed as bigint in TypeScript.

import { Database } from "bun:sqlite";
import { renameSync, rmSync } from "node:fs";

export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE feed_accounts (address TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, data BLOB NOT NULL);
  CREATE TABLE round_accounts (
    address TEXT PRIMARY KEY,
    feed TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    data BLOB NOT NULL
  );
  CREATE INDEX round_accounts_feed ON round_accounts (feed, window_start);
  CREATE TABLE commit_accounts (
    address TEXT PRIMARY KEY,
    round TEXT NOT NULL,
    verifier TEXT NOT NULL,
    data BLOB NOT NULL
  );
  CREATE INDEX commit_accounts_round ON commit_accounts (round);
  CREATE TABLE market_accounts (
    address TEXT PRIMARY KEY,
    pm_amm_market TEXT NOT NULL UNIQUE,
    feed TEXT NOT NULL,
    data BLOB NOT NULL
  );
  CREATE TABLE pm_amm_market_accounts (address TEXT PRIMARY KEY, data BLOB NOT NULL);
  -- The chain clock at the last reconcile (one row).
  CREATE TABLE reconciled (id INTEGER PRIMARY KEY CHECK (id = 1), chain_now INTEGER NOT NULL);

  CREATE TABLE transactions (
    signature TEXT PRIMARY KEY,
    slot INTEGER NOT NULL,
    block_time INTEGER,
    failed INTEGER NOT NULL CHECK (failed IN (0, 1))
  );

  CREATE TABLE events (
    signature TEXT NOT NULL REFERENCES transactions (signature),
    position INTEGER NOT NULL,
    instruction INTEGER NOT NULL,
    slot INTEGER NOT NULL,
    block_time INTEGER,
    program TEXT NOT NULL CHECK (program IN ('oracle', 'pmamm')),
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    -- The round, feed and adapter market the event names, when it names one (copied from data, for lookups).
    round TEXT,
    feed TEXT,
    market TEXT,
    PRIMARY KEY (signature, position)
  );
  CREATE INDEX events_round ON events (round, name);
  CREATE INDEX events_feed ON events (feed, name);
  CREATE INDEX events_market ON events (market, name);
  CREATE INDEX events_name ON events (name);

  CREATE TABLE pm_flows (
    signature TEXT NOT NULL REFERENCES transactions (signature),
    instruction INTEGER NOT NULL,
    -- Index among the top-level instruction's inner instructions; -1 for the top-level instruction itself.
    inner INTEGER NOT NULL,
    slot INTEGER NOT NULL,
    block_time INTEGER,
    pm_amm_market TEXT NOT NULL,
    kind TEXT NOT NULL,
    trader TEXT NOT NULL,
    args TEXT NOT NULL,
    collateral TEXT NOT NULL,
    yes TEXT NOT NULL,
    no TEXT NOT NULL,
    PRIMARY KEY (signature, instruction, inner)
  );
  CREATE INDEX pm_flows_market ON pm_flows (pm_amm_market, slot);
  CREATE INDEX pm_flows_trader ON pm_flows (trader, pm_amm_market);

  CREATE TABLE cursors (address TEXT PRIMARY KEY, signature TEXT NOT NULL);
  CREATE TABLE halts (address TEXT PRIMARY KEY, signature TEXT NOT NULL, error TEXT NOT NULL);
  `,
  // 2: what quotes, the leaderboard and readings need: our pm-AMM markets with their mints' supplies and vault,
  // liquidity positions, Verifier accounts, and the readings verifiers publish.
  `
  DROP TABLE pm_amm_market_accounts;
  CREATE TABLE pm_amm_market_accounts (
    address TEXT PRIMARY KEY,
    data BLOB NOT NULL,
    yes_supply TEXT NOT NULL,
    no_supply TEXT NOT NULL,
    vault TEXT NOT NULL
  );
  -- Replaced per market whenever that market's positions are read (resolved markets less often).
  CREATE TABLE lp_position_accounts (
    address TEXT PRIMARY KEY,
    pm_amm_market TEXT NOT NULL,
    owner TEXT NOT NULL,
    data BLOB NOT NULL
  );
  CREATE INDEX lp_position_accounts_market ON lp_position_accounts (pm_amm_market);
  CREATE INDEX lp_position_accounts_owner ON lp_position_accounts (owner);
  CREATE TABLE verifier_accounts (address TEXT PRIMARY KEY, data BLOB NOT NULL);

  -- Signed readings, accepted once per (round, verifier); the envelope is its exact canonical JSON.
  CREATE TABLE readings (
    round TEXT NOT NULL,
    verifier TEXT NOT NULL,
    feed TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    operator TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('revealed', 'observation')),
    status TEXT NOT NULL,
    envelope TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (round, verifier)
  );
  CREATE INDEX readings_feed ON readings (feed, kind, window_start);
  `,
  // 3: the drip's sends, each recorded (pending) before it is broadcast; only its fate (drip.ts) settles it.
  `
  CREATE TABLE drips (
    signature TEXT PRIMARY KEY,
    wallet TEXT NOT NULL,
    -- The client key (limits.ts: an IPv4 address or an IPv6 /64).
    client TEXT NOT NULL,
    lamports INTEGER NOT NULL CHECK (lamports > 0),
    last_valid_block_height INTEGER NOT NULL,
    -- Local unix seconds.
    requested_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'landed', 'failed', 'expired')),
    settled_at INTEGER
  );
  -- A wallet is dripped at most once: one send in flight or landed, ever.
  CREATE UNIQUE INDEX drips_wallet_once ON drips (wallet) WHERE state IN ('pending', 'landed');
  CREATE INDEX drips_requested ON drips (requested_at);
  CREATE INDEX drips_client ON drips (client, requested_at);
  CREATE INDEX drips_pending ON drips (state) WHERE state = 'pending';
  `,
  // 4: each signature fetched once. A successful transaction that executed pm-AMM keeps its recorded form (getTransaction
  // JSON), re-attributed from here when another address lists it; history read before this has no recorded forms, so
  // it is read again from the start (readings and drips are not history and stay).
  `
  DELETE FROM pm_flows;
  DELETE FROM events;
  DELETE FROM transactions;
  DELETE FROM cursors;
  DELETE FROM halts;
  CREATE TABLE pm_amm_transactions (
    signature TEXT PRIMARY KEY REFERENCES transactions (signature),
    recorded TEXT NOT NULL
  );
  `,
  // 5: what the reconciles saw of each round's commits, kept after the accounts close (never pruned), so readings are
  // decided from accounts and not from history (DESIGN.md §5a). A commit account lives from its commit through the
  // reveal phase (closing one needs its round settled, which needs the reveal end) and then the keeper's close grace,
  // longer than one reconcile interval; commits are capped per round, so this cannot be spammed.
  `
  CREATE TABLE commits_seen (
    round TEXT NOT NULL,
    verifier TEXT NOT NULL,
    commitment TEXT NOT NULL,
    -- The reveal, once any reconcile saw one (a reveal is never undone on chain, so it is never cleared here).
    reveal_value TEXT,
    reveal_evidence_root TEXT,
    reveal_status INTEGER,
    -- The latest chain time of a reconcile that read the account.
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (round, verifier)
  );
  -- Rounds whose every commit is in commits_seen: a reconcile at or after the commit end read the Round with as many
  -- commits made (commitCount) as commits_seen holds for it. No commit can be made after the commit end.
  CREATE TABLE commit_sets (round TEXT PRIMARY KEY, commits INTEGER NOT NULL, sealed_at INTEGER NOT NULL);
  `,
  // 6: a drip also sends collateral (mUSDC) from the drip wallet's pool, and `lamports` becomes what a send costs the
  // drip wallet at most (the SOL sent, the rent of the recipient's collateral account, the fee), which the budgets and
  // the reserve count. Every earlier send moved SOL only, at a 5000-lamport fee.
  `
  ALTER TABLE drips ADD COLUMN collateral TEXT NOT NULL DEFAULT '0';
  UPDATE drips SET lamports = lamports + 5000;
  `,
  // 7: arcade initials, one claim per wallet, signed by it (names.ts); a newer claim replaces it.
  `
  CREATE TABLE initials (
    wallet TEXT PRIMARY KEY,
    initials TEXT NOT NULL,
    -- The signed claim's time (unix s): only a claim after it replaces it.
    at INTEGER NOT NULL,
    signature TEXT NOT NULL,
    -- Local unix seconds.
    received_at INTEGER NOT NULL
  );
  `,
  // 8: continues. A wallet the drip funded may be funded again once it has lost its stake (drip.ts), so a wallet is no
  // longer dripped once ever: it has at most one send in flight, and the time between its sends is checked where a
  // send is recorded. Its sends are looked up by wallet.
  `
  DROP INDEX drips_wallet_once;
  CREATE UNIQUE INDEX drips_wallet_pending ON drips (wallet) WHERE state = 'pending';
  CREATE INDEX drips_wallet ON drips (wallet, state, requested_at);
  `,
  // 9: our programs' deployments (GET /v1/stats `programs`), as the last successful read found them: how each is
  // deployed (its loader; for the upgradeable loader, who may upgrade it), and whether the IDL it published is the one
  // this API was built with (so it is re-decided by every read, after a restart on new code too). `program_reads`: the
  // last read attempted, and when the rows were read.
  `
  CREATE TABLE program_deployments (
    name TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    loader TEXT NOT NULL CHECK (loader IN ('upgradeable', 'closed', 'missing', 'v1', 'v2', 'v4', 'notProgram')),
    program_data TEXT,
    -- Upgradeable only; NULL there: nobody (the program is immutable).
    upgrade_authority TEXT,
    deploy_slot INTEGER,
    idl_status TEXT NOT NULL CHECK (idl_status IN ('matches', 'differs', 'missing', 'unreadable')),
    idl_metadata TEXT NOT NULL,
    -- Why it is unreadable (NULL otherwise).
    idl_reason TEXT
  );
  CREATE TABLE program_reads (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    attempted_at INTEGER NOT NULL,
    ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
    error TEXT,
    read_at INTEGER
  );
  `,
  // 10: the player each send is for (its Privy user id; drip.ts): a wallet is one player's, and a player has one
  // wallet. Sends recorded before this name no player (NULL): such a wallet may be continued by the player who proves
  // it is theirs, and is theirs from then on. A player's sends are looked up by player.
  `
  ALTER TABLE drips ADD COLUMN player TEXT;
  CREATE INDEX drips_player ON drips (player, state) WHERE player IS NOT NULL;
  `,
];

export class DatabaseTooNew extends Error {
  override name = "DatabaseTooNew";
}

/**
 * Opens (creating if needed) and migrates the database. `:memory:` works for tests. A file database that already holds
 * data and has migrations pending is first copied as it stands (`snapshotBeforeMigrating`), so a deploy whose migration
 * goes wrong, or that is rolled back to code this database is now too new for, is undone by restoring the copy.
 */
export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  if (path !== ":memory:") snapshotBeforeMigrating(db, path);
  migrate(db);
  return db;
}

/**
 * When `db` (the file at `path`) is past migration 0 and behind this code, copies it to `<path>.pre-migration-<version>`
 * and returns that path; otherwise null (a new database has nothing to keep; an up-to-date one changes nothing). One
 * copy per version: a start that fails its migration and is restarted (launchd) replaces it with the newest state the
 * database had at that version, which is the one to restore, and copies never pile up. The copy is made with VACUUM INTO
 * (consistent under WAL) beside it and renamed over the old one, so a failed copy leaves the previous one whole; a failed
 * copy fails the open, since migrating without it is what this prevents.
 */
export function snapshotBeforeMigrating(db: Database, path: string): string | null {
  const { user_version: current } = db.query("PRAGMA user_version").get() as { user_version: number };
  if (current === 0 || current >= MIGRATIONS.length) return null;
  const copy = `${path}.pre-migration-${current}`;
  const partial = `${copy}.partial`;
  rmSync(partial, { force: true });
  db.query("VACUUM INTO ?").run(partial);
  renameSync(partial, copy);
  return copy;
}

export function migrate(db: Database): void {
  const { user_version: current } = db.query("PRAGMA user_version").get() as { user_version: number };
  if (current > MIGRATIONS.length)
    throw new DatabaseTooNew(`database is at migration ${current}; this API knows ${MIGRATIONS.length}`);
  for (let v = current; v < MIGRATIONS.length; v++)
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
}
