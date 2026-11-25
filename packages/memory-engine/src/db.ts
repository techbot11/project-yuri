import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export type DB = Database.Database;

/**
 * Opens (and migrates) the Yuri SQLite database. Default location is
 * ~/.yuri/yuri.db; pass an explicit path (e.g. ':memory:') for tests.
 *
 * The schema is created idempotently with CREATE TABLE IF NOT EXISTS so this is
 * safe to call on every startup. WAL mode keeps concurrent reads (UI) and writes
 * (daemon) from blocking each other.
 */
export function openDb(dbPath?: string): DB {
  const resolved = dbPath ?? path.join(os.homedir(), '.yuri', 'yuri.db');

  if (resolved !== ':memory:') {
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new Database(resolved);
  db.pragma('journal_mode = WAL');
  // WAL's natural pair: fsync at checkpoints, not on every write (the voice path writes per utterance).
  db.pragma('synchronous = NORMAL');
  // A second daemon or the user's own sqlite3 session waits up to 5 s instead of failing SQLITE_BUSY.
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
  db.pragma('cache_size = -32000');
  db.pragma('mmap_size = 134217728');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

export function migrate(db: DB): void {
  dropPathKeyedVaultIndex(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id          TEXT PRIMARY KEY,
      started_at  INTEGER NOT NULL,
      ended_at    INTEGER,
      summary     TEXT
    );

    CREATE TABLE IF NOT EXISTS messages (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role            TEXT NOT NULL,
      content         TEXT NOT NULL,
      ts              INTEGER NOT NULL,
      tool_name       TEXT,
      meta_json       TEXT,
      person_id       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_messages_ts   ON messages(ts);

    -- Known people Yuri has spoken with. voice_vector is the running centroid
    -- of their speaker embedding (Float32 BLOB), nullable for name-only entries.
    CREATE TABLE IF NOT EXISTS persons (
      id            TEXT PRIMARY KEY,
      display_name  TEXT,
      voice_vector  BLOB,
      dims          INTEGER,
      utterances    INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL,
      last_seen     INTEGER NOT NULL,
      summary       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_persons_last_seen ON persons(last_seen);

    -- Multiple voiceprint EXEMPLARS per person. A single running-average centroid
    -- smears toward a generic mean (utterances differ acoustically), so the same
    -- speaker stopped matching themselves. Matching against the best-of-N exemplars
    -- is both far more robust and how speaker-ID is normally done.
    CREATE TABLE IF NOT EXISTS person_voiceprints (
      id         TEXT PRIMARY KEY,
      person_id  TEXT NOT NULL,
      vector     BLOB NOT NULL,
      dims       INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_voiceprints_person ON person_voiceprints(person_id);

    -- Full-text search over message content (keyword recall).
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content,
      message_id UNINDEXED
    );

    -- Semantic recall: one Float32 vector per message, stored as a BLOB.
    CREATE TABLE IF NOT EXISTS embeddings (
      message_id TEXT PRIMARY KEY,
      vector     BLOB NOT NULL,
      dims       INTEGER NOT NULL
    );

    -- Durable structured memory (facts, preferences, tasks, jobs).
    CREATE TABLE IF NOT EXISTS memories (
      id                  TEXT PRIMARY KEY,
      key                 TEXT,
      content             TEXT NOT NULL,
      kind                TEXT NOT NULL,
      status              TEXT,
      timestamp           TEXT NOT NULL,
      embedding           BLOB,
      source_conversation TEXT,
      last_used           TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind);

    -- Scheduled background tasks (survive daemon restarts).
    CREATE TABLE IF NOT EXISTS tasks (
      id              TEXT PRIMARY KEY,
      label           TEXT NOT NULL,
      kind            TEXT NOT NULL,
      every_seconds   INTEGER,
      fire_at_ms      INTEGER,
      action_json     TEXT NOT NULL,
      stop_when_json  TEXT,
      speak           INTEGER NOT NULL DEFAULT 1,
      status          TEXT NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

    -- Routines: user-defined recurring/one-off jobs, plus one row per run.
    CREATE TABLE IF NOT EXISTS routines (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      instruction   TEXT NOT NULL,
      schedule_json TEXT NOT NULL,
      delivery      TEXT NOT NULL,
      allow_changes INTEGER NOT NULL DEFAULT 0,
      enabled       INTEGER NOT NULL DEFAULT 1,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      anchor_at     INTEGER NOT NULL,
      next_run_at   INTEGER,
      last_run_id   TEXT,
      agent         TEXT,
      model         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_routines_due ON routines(enabled, next_run_at);
    CREATE TABLE IF NOT EXISTS routine_runs (
      id            TEXT PRIMARY KEY,
      routine_id    TEXT NOT NULL,
      scheduled_for INTEGER NOT NULL,
      late          INTEGER NOT NULL DEFAULT 0,
      started_at    INTEGER,
      finished_at   INTEGER,
      status        TEXT NOT NULL,
      summary       TEXT,
      details_md    TEXT,
      error         TEXT,
      job_id        TEXT,
      delivered_at  INTEGER,
      delivered_via TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_routine_runs_routine ON routine_runs(routine_id, scheduled_for);
    CREATE INDEX IF NOT EXISTS idx_routine_runs_status ON routine_runs(status);

    -- Per-(provider, model, day) model-usage tallies for quota monitoring.
    -- Keyed by day so a daemon restart doesn't zero the running daily count.
    CREATE TABLE IF NOT EXISTS model_usage (
      provider      TEXT NOT NULL,
      model         TEXT NOT NULL,
      day           TEXT NOT NULL,
      requests      INTEGER NOT NULL DEFAULT 0,
      tokens_in     INTEGER NOT NULL DEFAULT 0,
      tokens_out    INTEGER NOT NULL DEFAULT 0,
      errors        INTEGER NOT NULL DEFAULT 0,
      last_used_at  INTEGER,
      last_error_at INTEGER,
      PRIMARY KEY (provider, model, day)
    );
    CREATE INDEX IF NOT EXISTS idx_model_usage_day ON model_usage(day);

    -- What Yuri's agent work cost (one row per finished run), for the Home spend view.
    CREATE TABLE IF NOT EXISTS spend_entries (
      id           INTEGER PRIMARY KEY,
      at           INTEGER NOT NULL,
      day          TEXT NOT NULL,
      source       TEXT NOT NULL,
      agent        TEXT NOT NULL,
      ref_id       TEXT NOT NULL,
      label        TEXT NOT NULL,
      model        TEXT,
      cost_usd     REAL,
      tokens_in    INTEGER NOT NULL,
      tokens_out   INTEGER NOT NULL,
      tokens_cache INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_spend_day ON spend_entries(day);

    -- What background agents did, so Yuri remembers past work across restarts:
    -- the outcome (opencode's compacted summary, or the final answer), what it
    -- touched, and the session it ran in (to reopen or continue it).
    CREATE TABLE IF NOT EXISTS work_log (
      id          TEXT PRIMARY KEY,
      agent       TEXT NOT NULL,
      task        TEXT NOT NULL,
      status      TEXT NOT NULL,
      outcome     TEXT,
      files       TEXT,
      session_id  TEXT,
      directory   TEXT,
      started_at  INTEGER NOT NULL,
      ended_at    INTEGER
    );
    CREATE TABLE IF NOT EXISTS specialists (
      id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, initials TEXT NOT NULL,
      good_at TEXT NOT NULL, instructions TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL,
      effort TEXT NOT NULL, permission TEXT NOT NULL, folders_json TEXT NOT NULL,
      connectors_json TEXT NOT NULL, skills_json TEXT NOT NULL, enabled INTEGER NOT NULL,
      source_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, changed_by TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS specialist_decisions (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, run_id TEXT NOT NULL, specialist_id TEXT NOT NULL,
      kind TEXT NOT NULL, target TEXT NOT NULL, decision TEXT NOT NULL, reason_type TEXT NOT NULL,
      reason TEXT NOT NULL, verdict TEXT, cost_usd REAL
    );
    CREATE INDEX IF NOT EXISTS idx_specialist_decisions_at ON specialist_decisions(at DESC);
    CREATE INDEX IF NOT EXISTS idx_specialist_decisions_specialist_at ON specialist_decisions(specialist_id, at DESC);
    CREATE TABLE IF NOT EXISTS specialist_policy (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, pattern TEXT NOT NULL, decision TEXT NOT NULL,
      source TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS specialist_versions (
      id TEXT PRIMARY KEY, specialist_id TEXT NOT NULL, snapshot_json TEXT NOT NULL,
      changed_by TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_specialist_versions_specialist ON specialist_versions(specialist_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_work_log_started ON work_log(started_at);

    -- The Activity log, kept 7 days so it survives restarts. The daemon's
    -- in-memory ring stays the source for live updates; this is best-effort.
    CREATE TABLE IF NOT EXISTS activity_events (
      id         TEXT PRIMARY KEY,
      ts         INTEGER NOT NULL,
      kind       TEXT,
      title      TEXT,
      detail     TEXT,
      status     TEXT,
      ref_id     TEXT,
      debug_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_activity_ts ON activity_events(ts);
    CREATE INDEX IF NOT EXISTS idx_activity_ref ON activity_events(ref_id);

    -- Ambient awareness events (app focus, screen summaries, agent observations):
    -- context Yuri notices patterns in, not conversation history, so a longer
    -- retention than the Activity log is fine and still cheap. id is the
    -- autoincrement rowid used for (ts, id) cursor paging.
    CREATE TABLE IF NOT EXISTS awareness_events (
      id          INTEGER PRIMARY KEY,
      ts          INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      app         TEXT,
      title       TEXT,
      summary     TEXT,
      session_key TEXT,
      ref_id      TEXT,
      detail_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_awareness_ts ON awareness_events (ts DESC);
    CREATE INDEX IF NOT EXISTS idx_awareness_ref ON awareness_events (ref_id);

    -- What Yuri learned from feedback (spoken corrections, UI feedback, implicit
    -- signals), composed into her own prompt. The DB is the source of truth;
    -- ~/.yuri/lessons.md is regenerable from it, like state.md. superseded_by
    -- names the active row that took this one's place; idx_lessons_status_ts
    -- serves list()/topLessons() (active, newest first).
    CREATE TABLE IF NOT EXISTS lessons (
      id            INTEGER PRIMARY KEY,
      text          TEXT NOT NULL,
      source        TEXT NOT NULL,
      ts            INTEGER NOT NULL,
      status        TEXT NOT NULL DEFAULT 'active',
      helpful       INTEGER NOT NULL DEFAULT 0,
      not_helpful   INTEGER NOT NULL DEFAULT 0,
      superseded_by INTEGER,
      detail_json   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_lessons_status_ts ON lessons (status, ts DESC);

    -- Changes Yuri made to her own ~/.yuri/playbook.md (yuri_self_edit), with whole-file
    -- before/after snapshots: Undo restores the exact file, and only while nothing changed since.
    CREATE TABLE IF NOT EXISTS playbook_versions (
      id          INTEGER PRIMARY KEY,
      ts          INTEGER NOT NULL,
      section     TEXT NOT NULL,
      kind        TEXT NOT NULL,
      before_md   TEXT NOT NULL,
      after_md    TEXT NOT NULL,
      reverted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_playbook_versions_ts ON playbook_versions (ts DESC);

    -- Code projects the user works on with her. The prose (stack, rules, open
    -- tasks) lives in ~/.yuri/projects/<slug>.md; this is what finds it — by
    -- folder — and what says which one is current.
    CREATE TABLE IF NOT EXISTS projects (
      slug            TEXT PRIMARY KEY,
      root_path       TEXT NOT NULL UNIQUE,
      name            TEXT NOT NULL,
      last_active_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_projects_active ON projects(last_active_at);

    -- Derived index over the markdown memory vault (the files are the truth).
    -- id is the FTS rowid: an explicit INTEGER PRIMARY KEY so VACUUM can't renumber it.
    CREATE TABLE IF NOT EXISTS vault_notes (
      id             INTEGER PRIMARY KEY,
      path           TEXT NOT NULL UNIQUE,
      owner          TEXT NOT NULL,
      project_slug   TEXT,
      title          TEXT NOT NULL,
      kind           TEXT,
      tags_json      TEXT,
      updated_at     INTEGER NOT NULL,
      hash           TEXT NOT NULL,
      summary        TEXT,
      embedding      BLOB,
      embedded_hash  TEXT,
      file_mtime     REAL,
      file_size      INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_vault_notes_project ON vault_notes(project_slug);
    CREATE TABLE IF NOT EXISTS vault_links (
      from_path TEXT NOT NULL,
      target    TEXT NOT NULL,
      PRIMARY KEY (from_path, target)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS vault_notes_fts USING fts5(title, body);
    -- Which projects a conversation touched (graph "about" links + project extraction).
    CREATE TABLE IF NOT EXISTS conversation_projects (
      conversation_id TEXT NOT NULL,
      project_slug    TEXT NOT NULL,
      PRIMARY KEY (conversation_id, project_slug)
    );
    -- One compacted summary per past day, plus intra-day session summaries and a
    -- small kv for watermarks/counters (the continuous-conversation thread).
    CREATE TABLE IF NOT EXISTS day_summaries (
      day           TEXT PRIMARY KEY,
      summary       TEXT NOT NULL,
      message_count INTEGER,
      compacted_at  INTEGER,
      source        TEXT
    );
    -- Weeks/months rolled up from day summaries (period: '2026-W42' or '2026-09').
    CREATE TABLE IF NOT EXISTS period_summaries (
      period     TEXT PRIMARY KEY,
      kind       TEXT NOT NULL,
      start_day  TEXT NOT NULL,
      end_day    TEXT NOT NULL,
      summary    TEXT NOT NULL,
      day_count  INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      source     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_summaries (
      id      TEXT PRIMARY KEY,
      day     TEXT NOT NULL,
      from_ts INTEGER NOT NULL,
      to_ts   INTEGER NOT NULL,
      summary TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    -- Daily cap on user-note embeddings (gemini-embedding-001 quota).
    CREATE TABLE IF NOT EXISTS vault_embed_budget (
      day  TEXT PRIMARY KEY,
      used INTEGER NOT NULL DEFAULT 0
    );

    -- Harness run ledger (H2): durable trace from intake to honest outcome.
    CREATE TABLE IF NOT EXISTS harness_runs (
      run_id          TEXT PRIMARY KEY,
      kind            TEXT NOT NULL,
      origin          TEXT NOT NULL,
      task_summary    TEXT NOT NULL,
      task_class      TEXT,
      workspace       TEXT,
      profile         TEXT,
      tier            TEXT,
      policy_reason   TEXT,
      skills          TEXT,
      brief_hash      TEXT,
      brief_bytes     INTEGER,
      harness_version INTEGER NOT NULL DEFAULT 1,
      status          TEXT NOT NULL,
      outcome         TEXT,
      outcome_source  TEXT,
      created_at      INTEGER NOT NULL,
      finished_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_harness_runs_status ON harness_runs(status);
    CREATE INDEX IF NOT EXISTS idx_harness_runs_created ON harness_runs(created_at);
    CREATE INDEX IF NOT EXISTS idx_harness_runs_kind ON harness_runs(kind);

    CREATE TABLE IF NOT EXISTS harness_attempts (
      attempt_id       TEXT PRIMARY KEY,
      run_id           TEXT NOT NULL,
      agent            TEXT NOT NULL,
      model            TEXT,
      effort           TEXT,
      external_session TEXT,
      started_at       INTEGER NOT NULL,
      ended_at         INTEGER,
      status           TEXT NOT NULL,
      error_type       TEXT,
      fallback_reason  TEXT,
      cost_usd         REAL,
      cost_state       TEXT,
      tokens_in        INTEGER,
      tokens_out       INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_harness_attempts_run ON harness_attempts(run_id);
    CREATE INDEX IF NOT EXISTS idx_harness_attempts_agent ON harness_attempts(agent);

    CREATE TABLE IF NOT EXISTS harness_feedback (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id     TEXT NOT NULL,
      label      TEXT NOT NULL,
      source     TEXT NOT NULL,
      confidence REAL,
      at         INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_harness_feedback_run ON harness_feedback(run_id);
  `);

  // Idempotently add columns introduced after the original schema shipped.
  // CREATE TABLE IF NOT EXISTS won't alter a pre-existing table, so do it explicitly.
  addColumnIfMissing(db, 'messages', 'person_id', 'TEXT');
  // Which speaker model made a voiceprint (NULL = the original WavLM). Vectors from
  // different models can share a dimension (both 512) but never compare.
  addColumnIfMissing(db, 'person_voiceprints', 'model', 'TEXT');
  // 'taught' = recorded in Settings → Teach Yuri a voice; NULL = learned from conversation.
  addColumnIfMissing(db, 'person_voiceprints', 'source', 'TEXT');
  // How the person wants to be referred to ("she/her"), only as they or the user said it — never guessed.
  addColumnIfMissing(db, 'persons', 'pronouns', 'TEXT');
  // A policy rule may apply to one specialist only (null = every specialist).
  addColumnIfMissing(db, 'specialist_policy', 'specialist_id', 'TEXT');
  addColumnIfMissing(db, 'projects', 'bootstrap_attempted_at', 'INTEGER');

  // Yuri IDE: the user's projects, groups and agent sessions (ide-store.ts). Separate from `projects`
  // above, which is Yuri's own per-project memory.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ide_groups (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, gradient TEXT NOT NULL, ord INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ide_projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, color TEXT NOT NULL,
      group_id TEXT, badge TEXT, parent_project_id TEXT, worktree_branch TEXT, package_manager TEXT,
      worktree_setup TEXT, worktree_cleanup TEXT, ord INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ide_sessions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, cwd TEXT NOT NULL,
      adapter_id TEXT NOT NULL, view TEXT NOT NULL, resume_id TEXT, extra_args TEXT,
      pinned INTEGER NOT NULL DEFAULT 0, name_set_by_user INTEGER NOT NULL DEFAULT 0, ord INTEGER NOT NULL,
      created_at INTEGER NOT NULL, last_active_at INTEGER, archived_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS ide_sessions_project ON ide_sessions(project_id);
    CREATE TABLE IF NOT EXISTS ide_settings ( key TEXT PRIMARY KEY, value TEXT NOT NULL );
    CREATE TABLE IF NOT EXISTS ide_terminals (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, cwd TEXT NOT NULL,
      command TEXT, script_name TEXT, created_at INTEGER NOT NULL
    );
  `);
  // Yuri IDE team mode (Phase 4): tasks, their members (each an IDE session) and approval gates.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ide_tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL, status TEXT NOT NULL,
      approval_mode TEXT NOT NULL, role_ids TEXT NOT NULL, lead_session_id TEXT, summary TEXT,
      created_at INTEGER NOT NULL, ended_at INTEGER, ended_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS ide_task_members (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, session_id TEXT NOT NULL, project_id TEXT NOT NULL, role_id TEXT NOT NULL,
      role TEXT NOT NULL, title TEXT NOT NULL, charter TEXT NOT NULL, reports_to TEXT, writes INTEGER NOT NULL,
      skills_required TEXT NOT NULL, skills_seen TEXT NOT NULL, launch TEXT NOT NULL, hired_at INTEGER NOT NULL,
      dismissed_at INTEGER, state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ide_task_members_task ON ide_task_members(task_id);
    CREATE INDEX IF NOT EXISTS ide_task_members_session ON ide_task_members(session_id);
    CREATE TABLE IF NOT EXISTS ide_task_gates (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, member_id TEXT NOT NULL, checkpoint TEXT NOT NULL, summary TEXT NOT NULL,
      at INTEGER NOT NULL, decision TEXT, decided_at INTEGER, note TEXT
    );
  `);
  addColumnIfMissing(db, 'ide_sessions', 'parent_session_id', 'TEXT');
  addColumnIfMissing(db, 'ide_sessions', 'created_by', "TEXT NOT NULL DEFAULT 'user'");
  addColumnIfMissing(db, 'vault_notes', 'file_mtime', 'REAL');
  addColumnIfMissing(db, 'vault_notes', 'file_size', 'INTEGER');
  // The day backfill needs the user's time zone, so it is a daemon-side migration, not here.
  addColumnIfMissing(db, 'messages', 'day', 'TEXT');
  addColumnIfMissing(db, 'messages', 'archived', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'messages', 'origin_conversation_id', 'TEXT');
  addColumnIfMissing(db, 'conversation_projects', 'day', 'TEXT');
  addColumnIfMissing(db, 'persons', 'is_owner', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'day_summaries', 'recompact', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'harness_runs', 'task_class', 'TEXT');
  addColumnIfMissing(db, 'harness_attempts', 'tier', 'TEXT');
  addColumnIfMissing(db, 'harness_runs', 'skills', 'TEXT');
  addColumnIfMissing(db, 'harness_feedback', 'notes', 'TEXT');
  addColumnIfMissing(db, 'harness_feedback', 'target', 'TEXT');
  addColumnIfMissing(db, 'work_log', 'specialist_id', 'TEXT');
  addColumnIfMissing(db, 'work_log', 'brain', 'TEXT');
  addColumnIfMissing(db, 'work_log', 'model', 'TEXT');
  addColumnIfMissing(db, 'work_log', 'flagged', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'spend_entries', 'specialist_id', 'TEXT');
  addColumnIfMissing(db, 'specialists', 'color', 'TEXT');
  addColumnIfMissing(db, 'specialists', 'time_limit_min', 'INTEGER');
  addColumnIfMissing(db, 'routines', 'agent', 'TEXT');
  addColumnIfMissing(db, 'routines', 'model', 'TEXT');
  // Indexes on the new columns can only be created once the columns exist.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_day ON messages(day);
    CREATE INDEX IF NOT EXISTS idx_session_summaries_day ON session_summaries(day);
    CREATE INDEX IF NOT EXISTS idx_conv_projects_day ON conversation_projects(day);
    -- Every message is in 'main' now, so "newest N of a conversation" must not sort the whole table.
    CREATE INDEX IF NOT EXISTS idx_messages_conv_ts ON messages(conversation_id, ts);
    -- History joins spend to its run by ref_id and pages a specialist's work by time.
    CREATE INDEX IF NOT EXISTS idx_spend_ref ON spend_entries(ref_id);
    CREATE INDEX IF NOT EXISTS idx_work_specialist ON work_log(specialist_id, started_at);
    -- Awareness pages and the detectors read one kind over a time range.
    CREATE INDEX IF NOT EXISTS idx_awareness_kind_ts ON awareness_events(kind, ts);
  `);
}

const columns = (db: DB, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

/**
 * The first vault index keyed its FTS rows by an UNINDEXED path column, so every
 * upsert/delete/body read was a full scan (quadratic on a first Obsidian index).
 * The index is derived from the files, so the old layout is dropped and the next
 * rescan rebuilds it. Runs once: afterwards neither condition holds.
 */
function dropPathKeyedVaultIndex(db: DB): void {
  const fts = columns(db, 'vault_notes_fts');
  const notes = columns(db, 'vault_notes');
  const old = fts.includes('path') || (notes.length > 0 && !notes.includes('id'));
  if (!old) return;
  db.exec('DROP TABLE IF EXISTS vault_notes_fts; DROP TABLE IF EXISTS vault_notes; DROP TABLE IF EXISTS vault_links;');
}

/** Adds `column` to `table` if it isn't already present (safe to call on every startup). */
function addColumnIfMissing(db: DB, table: string, column: string, type: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

let shared: DB | null = null;

/** Process-wide singleton DB handle (lazily opened at the default path). */
export function getDb(): DB {
  if (!shared) {
    shared = openDb();
  }
  return shared;
}
