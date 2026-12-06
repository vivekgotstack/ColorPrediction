import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { Pool, types, type PoolClient } from "pg";
import { defaults } from "./game";

type Row = Record<string, SQLOutputValue>;
type QueryResult = { rows: Row[]; changes: number };
type Executor = (statement: string, params: SQLInputValue[], write: boolean) => Promise<QueryResult>;
type LocalStore = { db: DatabaseSync; statements: Map<string, StatementSync>; queue: Promise<void> };
type Store = { local: LocalStore } | { pool: Pool };

const persistent = globalThis as typeof globalThis & { chromaPersistence?: Promise<Store> };
const transactionClient = new AsyncLocalStorage<Executor>();
const lock = 8_539_211_408;
const configInsert = "INSERT INTO config (id, data, revision) VALUES (1, ?, 1) ON CONFLICT (id) DO NOTHING";
const schema = `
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
    CREATE TABLE IF NOT EXISTS delivery_wakeups (
      slot INTEGER PRIMARY KEY, created_at INTEGER NOT NULL
    ) STRICT;
  `;

export class GameError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function postgresSchema() {
  return schema
    .replace(/CREATE TABLE IF NOT EXISTS (alerts|push_jobs|alert_schedules|withdrawals) \(\s+id INTEGER PRIMARY KEY,/g,
      "CREATE TABLE IF NOT EXISTS $1 (id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,")
    .replaceAll(") STRICT;", ");")
    .replace(/\bINTEGER\b/g, "BIGINT");
}

function postgresQuery(query: string) {
  let position = 0;
  return query.replace(/\?/g, () => "$" + (++position));
}

function openLocal() {
  const path = resolve(/* turbopackIgnore: true */ process.env.GAME_DB_PATH || ".data/chroma.db");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: 2500, enableForeignKeyConstraints: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  db.exec(schema);
  db.prepare(configInsert).run(JSON.stringify(defaults));
  return { local: { db, statements: new Map(), queue: Promise.resolve() } };
}

async function openPostgres(value: string): Promise<Store> {
  const url = new URL(value);
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new GameError(503, "DATABASE_URL must be a PostgreSQL connection URI.");
  }
  const local = !process.env.VERCEL && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const plain = local && url.searchParams.get("sslmode") === "disable";
  const ca = process.env.DATABASE_CA?.replace(/\\n/g, "\n").trim();
  if (url.hostname.endsWith(".aivencloud.com") && !ca) {
    throw new GameError(503, "Set DATABASE_CA to the Aiven service CA certificate.");
  }
  for (const key of ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "uselibpqcompat"]) url.searchParams.delete(key);

  const pool = new Pool({
    connectionString: url.toString(),
    ssl: plain ? false : { rejectUnauthorized: true, ca },
    max: process.env.VERCEL ? 1 : 4,
    connectionTimeoutMillis: 6000,
    idleTimeoutMillis: 5000,
    allowExitOnIdle: true,
    statement_timeout: 8000,
    types: { getTypeParser: (oid, format) => oid === types.builtins.INT8 && format !== "binary"
      ? Number : types.getTypeParser(oid, format) },
  });
  pool.on("error", () => console.error("Chroma retired an idle PostgreSQL connection."));
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [lock]);
      const ready = await client.query("SELECT to_regclass('chroma_schema_v1') AS version");
      if (!ready.rows[0].version) {
        await client.query(postgresSchema());
        await client.query(postgresQuery(configInsert), [JSON.stringify(defaults)]);
        await client.query("CREATE TABLE chroma_schema_v1 (installed_at TIMESTAMPTZ NOT NULL DEFAULT current_timestamp)");
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return { pool };
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}

function store() {
  persistent.chromaPersistence ??= Promise.resolve().then(() => {
    const dataUrl = process.env.DATABASE_URL;
    if (dataUrl) return openPostgres(dataUrl);
    if (process.env.VERCEL) throw new GameError(503, "Set DATABASE_URL in Vercel to connect the game database.");
    return openLocal();
  }).catch((error: unknown) => {
    persistent.chromaPersistence = undefined;
    throw error;
  });
  return persistent.chromaPersistence;
}

function localQueue<T>(store: LocalStore, work: () => Promise<T>) {
  const previous = store.queue;
  let release!: () => void;
  store.queue = new Promise<void>((done) => { release = done; });
  return previous.then(work).finally(release);
}

function localExecutor(store: LocalStore): Executor {
  return async (query, params, write) => {
    const stmt = store.statements.get(query) ?? store.db.prepare(query);
    store.statements.set(query, stmt);
    return write ? { rows: [], changes: Number(stmt.run(...params).changes) } : { rows: stmt.all(...params), changes: 0 };
  };
}

function pgExecutor(client: Pool | PoolClient): Executor {
  return async (query, params) => {
    const result = await client.query<Row>(postgresQuery(query), params);
    return { rows: result.rows, changes: result.rowCount ?? 0 };
  };
}

async function execute(query: string, params: SQLInputValue[], write: boolean) {
  const active = transactionClient.getStore();
  if (active) return active(query, params, write);
  const db = await store();
  if ("pool" in db) return pgExecutor(db.pool)(query, params, write);
  return localQueue(db.local, () => localExecutor(db.local)(query, params, write));
}

export function sql(query: string) {
  return {
    async get(...params: SQLInputValue[]) { return (await execute(query, params, false)).rows[0]; },
    async all(...params: SQLInputValue[]) { return (await execute(query, params, false)).rows; },
    async run(...params: SQLInputValue[]) { return execute(query, params, true); },
  };
}

export async function transaction<T>(work: () => Promise<T>, write = true): Promise<T> {
  const db = await store();
  if ("pool" in db) {
    const client = await db.pool.connect();
    try {
      await client.query(write ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      if (write) await client.query("SELECT pg_advisory_xact_lock($1)", [lock]);
      const result = await transactionClient.run(pgExecutor(client), work);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return localQueue(db.local, async () => {
    db.local.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = await transactionClient.run(localExecutor(db.local), work);
      db.local.db.exec("COMMIT");
      return result;
    } catch (error) {
      db.local.db.exec("ROLLBACK");
      throw error;
    }
  });
}
