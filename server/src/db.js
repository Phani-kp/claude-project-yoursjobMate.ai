import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { validateDatabaseConfig } from './config.js';
import { acquireDataDirectoryLock } from './dataDirectoryLock.js';

/**
 * PostgreSQL storage.
 * - DATABASE_URL set: connects to that server (Neon, Supabase, AWS RDS, Render, Railway…). Use this in production.
 * - Not set: runs an embedded Postgres (PGlite) stored in server/data/pgdata, for local development without installing anything.
 *   DB_PATH=':memory:' keeps it in memory (tests).
 * Queries use `?` placeholders, which are converted to Postgres's $1, $2…
 */

validateDatabaseConfig();

// BIGINT and COUNT(*) come back as JS numbers (all our values fit safely).
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

const toPg = (sql) => {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
};

/**
 * Windows: OneDrive and some tools set the read-only attribute on folders. Windows itself ignores it for folders,
 * but Node reports such a folder as unwritable and PGlite's file layer then refuses to create or remove anything
 * inside ("could not remove old lock file postmaster.pid: Permission denied"). Clearing the flag changes no data.
 */
function clearReadOnlyFolders(dir) {
  if (process.platform !== 'win32' || !fs.existsSync(dir)) return;
  const walk = (d) => {
    if (!(fs.statSync(d).mode & 0o200)) fs.chmodSync(d, 0o777);
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) if (entry.isDirectory()) walk(path.join(d, entry.name));
  };
  try { walk(dir); } catch (error) { console.warn(`[db] could not clear read-only folders in ${dir}: ${error.message}`); }
}

async function connect() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    const url = databaseUrl;
    if (/\[YOUR-PASSWORD\]/i.test(url)) throw new Error('DATABASE_URL still contains [YOUR-PASSWORD]: replace it (brackets included) with your database password');
    // Verify cloud TLS certificates by default; explicit URL TLS settings take precedence.
    const local = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);
    const ssl = /[?&](sslmode|sslrootcert|sslcert|sslkey)=/.test(url) || local ? undefined : { rejectUnauthorized: true };
    const pool = new pg.Pool({
      connectionString: url,
      ssl,
      // Small by default: hosted poolers cap connections (Supabase's free session pooler allows 15 in total).
      max: Number(process.env.DB_POOL_SIZE) || 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on('error', (err) => console.error('[db] idle client error:', err.message));
    const wrapClient = (c) => ({ query: async (sql, params = []) => { const r = await c.query(toPg(sql), params); return { rows: r.rows, count: r.rowCount }; } });
    return {
      kind: 'postgres',
      ...wrapClient(pool),
      exec: (sql) => pool.query(sql),
      async transaction(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(wrapClient(client));
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }

  const { PGlite, types } = await import('@electric-sql/pglite');
  // Keep the same database whether invoked from the repo root or from server/.
  const dir = process.env.DB_PATH === ':memory:' ? undefined : path.resolve(import.meta.dirname, '..', process.env.DB_PATH?.trim() || 'data/pgdata');
  const release = dir ? acquireDataDirectoryLock(dir) : () => {};
  if (dir) clearReadOnlyFolders(dir);
  const startupMessages = [];
  let initializing = true;
  let lite;
  try {
    lite = await PGlite.create(dir, {
      parsers: { [types.INT8]: Number },
      onStderr(line) {
        if (initializing) {
          startupMessages.push(String(line).trim().slice(0, 1000));
          if (startupMessages.length > 12) startupMessages.shift();
        }
        return false;
      },
    });
  } catch (error) {
    release();
    const detail = startupMessages.findLast((line) => /PANIC:|FATAL:/i.test(line)) || error.message;
    throw Object.assign(new Error(`Embedded PostgreSQL could not open ${dir || 'the in-memory database'}: ${detail}. No database was reset. Stop other API processes and restore a known-good backup if recovery is needed.`), { code: 'PGLITE_STARTUP' });
  } finally {
    initializing = false;
  }
  let closing;
  const wrapClient = (c) => ({ query: async (sql, params = []) => { const r = await c.query(toPg(sql), params); return { rows: r.rows, count: r.affectedRows ?? r.rows.length }; } });
  return {
    kind: 'pglite',
    ...wrapClient(lite),
    exec: (sql) => lite.exec(sql),
    transaction: (fn) => lite.transaction((tx) => fn(wrapClient(tx))),
    close: () => closing ||= (async () => {
      await lite.close();
      release();
    })(),
  };
}

const conn = await connect();

export const db = {
  kind: conn.kind,
  /** All matching rows. */
  all: async (sql, ...params) => (await conn.query(sql, params)).rows,
  /** First matching row, or undefined. */
  get: async (sql, ...params) => (await conn.query(sql, params)).rows[0],
  /** Runs a statement. Returns { count, rows } (rows holds anything from RETURNING). */
  run: (sql, ...params) => conn.query(sql, params),
  /** Runs fn inside a transaction; fn receives an object with the same get/all/run helpers. */
  transaction: (fn) => conn.transaction((c) => fn({
    all: async (sql, ...p) => (await c.query(sql, p)).rows,
    get: async (sql, ...p) => (await c.query(sql, p)).rows[0],
    run: (sql, ...p) => c.query(sql, p),
  })),
  close: () => conn.close(),
};

// Schema. Every statement is safe to re-run, so existing databases upgrade in place on startup.
await conn.exec(`
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  otp_hash TEXT,
  otp_purpose TEXT,                -- 'verify' | 'reset'
  otp_expires_at BIGINT,           -- ms since epoch
  otp_sent_at BIGINT,
  otp_attempts INTEGER NOT NULL DEFAULT 0,
  token_version INTEGER NOT NULL DEFAULT 0, -- bumped on password reset to sign out every session
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  headline TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  linkedin TEXT DEFAULT '',
  resume_text TEXT DEFAULT '',
  resume_file TEXT DEFAULT '',
  resume_mime TEXT DEFAULT '',
  resume_data BYTEA,
  skills TEXT DEFAULT '',
  titles TEXT DEFAULT '',
  locations TEXT DEFAULT '',
  remote_only INTEGER DEFAULT 0,
  experience_years INTEGER DEFAULT 0,
  min_salary INTEGER DEFAULT 0,
  auto_apply INTEGER DEFAULT 0,
  daily_limit INTEGER DEFAULT 10,
  min_match INTEGER DEFAULT 60
);

-- User-authored projects, work and coursework omitted from the uploaded resume.
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS resume_evidence TEXT DEFAULT '[]';

CREATE TABLE IF NOT EXISTS jobs (
  id SERIAL PRIMARY KEY,
  external_id TEXT UNIQUE NOT NULL,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location TEXT DEFAULT '',
  remote INTEGER DEFAULT 0,
  salary TEXT DEFAULT '',
  job_type TEXT DEFAULT '',
  url TEXT DEFAULT '',
  description TEXT DEFAULT '',
  tags TEXT DEFAULT '',
  posted_at TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS applications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location TEXT DEFAULT '',
  url TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  match_score INTEGER DEFAULT 0,
  cover_letter TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  method TEXT NOT NULL DEFAULT 'auto',
  applied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id, job_id)
);

CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  application_id INTEGER REFERENCES applications(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One ATS-tailored resume per user and job (regenerating replaces it).
CREATE TABLE IF NOT EXISTS tailored_resumes (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  resume TEXT NOT NULL,            -- JSON, see RESUME_SCHEMA in resume.js
  changes TEXT NOT NULL DEFAULT '[]',
  ats_before INTEGER NOT NULL DEFAULT 0,
  ats_after INTEGER NOT NULL DEFAULT 0,
  report TEXT NOT NULL DEFAULT '{}', -- JSON: keyword match before/after
  ai INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id, job_id)
);

CREATE INDEX IF NOT EXISTS idx_apps_user ON applications(user_id, status);
CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_posted ON jobs(posted_at DESC);

-- US location and freshness, used by the Job Matches filters.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS city TEXT DEFAULT '';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS states TEXT DEFAULT '';   -- ",CA,NY," so one job can match several state filters
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS country TEXT;             -- 'US' for every job kept
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS source_key TEXT;          -- e.g. "greenhouse:stripe": closed postings are removed per source
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS posted_ts TIMESTAMPTZ;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_jobs_posted_ts ON jobs(posted_ts DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_company ON jobs(company);
CREATE INDEX IF NOT EXISTS idx_jobs_source_key ON jobs(source_key);

-- Company career sites added from the app (on top of the built-in list in companies.js); synced for everyone.
CREATE TABLE IF NOT EXISTS company_boards (
  id SERIAL PRIMARY KEY,
  ats TEXT NOT NULL,
  token TEXT NOT NULL,
  name TEXT NOT NULL,
  added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(ats, token)
);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS details_fetched INTEGER DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS dedupe_key TEXT DEFAULT '';  -- normalised "company|title": the same posting from different sources shares it
CREATE INDEX IF NOT EXISTS idx_jobs_dedupe ON jobs(dedupe_key);

-- Jobs a user bookmarked to tailor and apply to later.
CREATE TABLE IF NOT EXISTS saved_jobs (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, job_id)
);

-- Lookups by job alone: the clean-up's "never delete a job someone applied to or saved" checks run per job row,
-- and the (user_id, job_id) keys above can't serve them. Same for an application's event timeline.
CREATE INDEX IF NOT EXISTS idx_apps_job ON applications(job_id);
CREATE INDEX IF NOT EXISTS idx_saved_job ON saved_jobs(job_id);
CREATE INDEX IF NOT EXISTS idx_events_app ON events(application_id);

-- Row-level security with no policies: blocks hosted auto-generated APIs (such as Supabase's public Data API)
-- from reading these tables. The app's own connection owns the tables, so it is unaffected.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE tailored_resumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_boards ENABLE ROW LEVEL SECURITY;
`);

export const STATUSES = ['queued', 'applying', 'applied', 'viewed', 'interview', 'offer', 'rejected', 'failed'];

export const csv = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);
