import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { defaults } from "./game";

type Store = { db: DatabaseSync; statements: Map<string, StatementSync> };

const persistent = globalThis as typeof globalThis & { chromaStore?: Store };

export class GameError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function store() {
  if (persistent.chromaStore) return persistent.chromaStore;
  const path = resolve(/* turbopackIgnore: true */ process.env.GAME_DB_PATH || ".data/chroma.db");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: 2500, enableForeignKeyConstraints: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS config (
      id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL, revision INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS rounds (
      id INTEGER PRIMARY KEY, opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL,
      seed TEXT NOT NULL, commitment TEXT NOT NULL, rules TEXT NOT NULL,
      result TEXT CHECK(result IN ('red','green','violet'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS players (
      id TEXT PRIMARY KEY, balance INTEGER NOT NULL CHECK(balance >= 0), refill_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS player_accounts (
      owner TEXT PRIMARY KEY REFERENCES players(id), username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS player_sessions (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES player_accounts(owner), expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS player_auth_attempts (username TEXT NOT NULL, attempted_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS predictions (
      player_id TEXT NOT NULL REFERENCES players(id), round_id INTEGER NOT NULL REFERENCES rounds(id),
      color TEXT NOT NULL CHECK(color IN ('red','green','violet')), stake INTEGER NOT NULL CHECK(stake > 0),
      reward INTEGER CHECK(reward >= 0), PRIMARY KEY(player_id, round_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS predictions_round ON predictions(round_id);
    CREATE TABLE IF NOT EXISTS admin_sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS login_failures (attempted_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS config_changes (revision INTEGER PRIMARY KEY, at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS alert_profiles (
      owner TEXT PRIMARY KEY, seen INTEGER NOT NULL DEFAULT 0,
      rounds INTEGER NOT NULL DEFAULT 0, newsletters INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY, event_key TEXT NOT NULL UNIQUE, owner TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('round','wallet','withdrawal','maintenance','newsletter')),
      title TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS alerts_owner ON alerts(owner, id DESC);
    CREATE TABLE IF NOT EXISTS push_devices (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL, binding TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS push_devices_owner ON push_devices(owner);
    CREATE TABLE IF NOT EXISTS push_jobs (
      id INTEGER PRIMARY KEY, alert_id INTEGER NOT NULL REFERENCES alerts(id),
      device_id TEXT NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','failed','skipped')),
      attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
      queued_at INTEGER, leased_until INTEGER, UNIQUE(alert_id, device_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS push_ready ON push_jobs(status, next_at);
    CREATE TABLE IF NOT EXISTS alert_schedules (
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('maintenance','newsletter')),
      title TEXT NOT NULL, body TEXT NOT NULL, starts_at INTEGER NOT NULL, ends_at INTEGER,
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','active','done','cancelled')),
      reminded INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS alert_schedules_due ON alert_schedules(status, starts_at);
    CREATE TABLE IF NOT EXISTS withdrawals (
      id INTEGER PRIMARY KEY, owner TEXT NOT NULL REFERENCES players(id),
      request_key TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount > 0),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','declined')),
      created_at INTEGER NOT NULL, resolved_at INTEGER, UNIQUE(owner, request_key)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_pending ON withdrawals(owner) WHERE status = 'pending';
  `);
  db.prepare("INSERT OR IGNORE INTO config (id, data, revision) VALUES (1, ?, 1)").run(JSON.stringify(defaults));
  persistent.chromaStore = { db, statements: new Map() };
  return persistent.chromaStore;
}

export function sql(query: string) {
  const { db, statements } = store();
  const cached = statements.get(query);
  if (cached) return cached;
  const statement = db.prepare(query);
  statements.set(query, statement);
  return statement;
}

export function transaction<T>(work: () => T, write = true): T {
  const { db } = store();
  db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
