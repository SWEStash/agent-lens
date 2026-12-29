/**
 * Agent Lens — normalized, agent-agnostic data model (SQLite DDL).
 *
 * Design notes
 * - Agent-agnostic: Claude Code is one *source adapter*. Adding another agent later means a new
 *   adapter that emits rows for these same tables — no schema change (see ADR-003).
 * - Event-grained source of truth: every transcript line becomes a row in `events`, keyed by its
 *   stable `uuid`. Re-ingesting the same event is an UPSERT, so ingesting the mirror plus all
 *   `.versions/` divergence backups deduplicates to the *maximal* history and recovers
 *   compaction-dropped events (see ADR-001 / ADR-002).
 * - Hierarchy: session › turn › event. A "turn" = one user prompt → assistant completion.
 * - `raw_json` keeps the original line verbatim for lossless re-derivation; structured columns are
 *   projections for querying/dashboards. It is stored gzip-compressed as a BLOB (ADR-011) — write via
 *   `packRaw`, read via `unpackRaw` (both in `rawjson.ts`).
 * - An event's displayable halves are *stored*, never re-derived: `text` and `thinking` are separate
 *   columns so readers never parse a transcript record (ADR-031). Only the adapter knows that shape.
 *
 * This module only declares the schema. Connection handling and migrations live in `db.ts`.
 * Bump SCHEMA_VERSION on any DDL change.
 */

export const SCHEMA_VERSION = 22;

/**
 * Refresh the query planner's statistics. Run by ingest after every write pass. Without
 * `sqlite_stat1` the planner resolves an `events` or `tool_calls` join through the unique primary-key
 * index and then reads the table row. Those rows are kilobytes wide, so it ignores the narrow
 * covering indexes that the dashboard aggregates are built to use. `analysis_limit` samples each
 * index instead of walking it whole, which keeps this to ~0.1 s on the 2.3 GB real store.
 */
export const ANALYZE_SQL = "PRAGMA analysis_limit = 1000; ANALYZE;";

/**
 * What `ingest --full` leaves out while it loads, then builds once from SCHEMA_SQL (resetSchema's
 * `bulk`, finishBulkLoad). Maintaining these per row made a rebuild write ~20 GB for a 2.5 GB store:
 * two are keyed on random UUIDs, and the triggers feed FTS one row at a time. Nothing that runs
 * before finishBulkLoad needs them. The uuid primary key and idx_events_session stay, because the
 * load looks rows up through both.
 */
export const BULK_DEFERRED = {
  indexes: ["idx_events_type", "idx_events_ts", "idx_events_turn_reply", "idx_events_uuid_attrs"],
  triggers: ["events_ai", "events_ad", "events_au"],
} as const;

export const SCHEMA_SQL = /* sql */ `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Schema/version bookkeeping ------------------------------------------------
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- An agent *type* (e.g. 'claude-code'). Extensible to other agents. ---------
CREATE TABLE IF NOT EXISTS agents (
  id   TEXT PRIMARY KEY,           -- 'claude-code'
  name TEXT NOT NULL,              -- 'Claude Code CLI'
  kind TEXT NOT NULL DEFAULT 'cli'
);

-- A configured source = a labeled agent *instance* (e.g. account 'personal' --
-- of agent 'claude-code' rooted at ~/.claude). Sessions belong to a source. --
CREATE TABLE IF NOT EXISTS sources (
  id         TEXT PRIMARY KEY,     -- the (unique) label, e.g. 'personal'
  label      TEXT NOT NULL,
  agent_id   TEXT NOT NULL REFERENCES agents(id),
  config_dir TEXT
);

-- A project = a working directory a session ran in. ------------------------
CREATE TABLE IF NOT EXISTS projects (
  id          TEXT PRIMARY KEY,    -- stable hash of (agent_id, path)
  agent_id    TEXT NOT NULL REFERENCES agents(id),
  path        TEXT NOT NULL,       -- decoded absolute cwd
  encoded_dir TEXT,                -- original '-home-...' archive dir name
  first_seen  TEXT,                -- ISO8601
  last_seen   TEXT,
  UNIQUE (agent_id, path)
);

-- A session = one transcript file (sessionId). -----------------------------
CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,   -- sessionId (UUID)
  agent_id          TEXT NOT NULL REFERENCES agents(id),
  source_id         TEXT REFERENCES sources(id),
  project_id        TEXT REFERENCES projects(id),
  slug              TEXT,
  custom_title      TEXT,               -- the name the session was given (claude --name, /rename); wins over every other title
  ai_title          TEXT,
  prompt_title      TEXT,               -- a name derived from the session's first prompt, for when the agent wrote no ai_title/slug; derived in rebuildDerived
  cli_version       TEXT,
  entrypoint        TEXT,
  git_branch        TEXT,
  worktree          TEXT,               -- the git worktree the session ran in, by directory name (ADR-043); its project is the repository
  is_sidechain      INTEGER NOT NULL DEFAULT 0,  -- 1 = subagent thread
  spawn_parent_id   TEXT,                          -- structural parent from path (<parent>/subagents/…); raw link hint, set at ingest
  workflow_run_id   TEXT,                           -- for a Workflow-tool subagent: its run id (wf_<id>) from the path; groups fan-out by run
  parent_session_id TEXT REFERENCES sessions(id), -- spawning session (subagents only); derived in rebuildDerived
  parent_turn_id    TEXT REFERENCES turns(id),     -- the turn that spawned this subagent
  continued_from_session_id TEXT REFERENCES sessions(id), -- the session whose history this one repeats (ADR-038); derived in rebuildDerived
  started_at        TEXT,               -- ISO8601 of first event
  ended_at          TEXT,               -- ISO8601 of last event
  duration_ms       INTEGER,
  event_count       INTEGER NOT NULL DEFAULT 0,
  turn_count        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source_id);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_parent_session ON sessions(parent_session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_workflow_run ON sessions(workflow_run_id);
CREATE INDEX IF NOT EXISTS idx_sessions_parent_turn ON sessions(parent_turn_id);
CREATE INDEX IF NOT EXISTS idx_sessions_continued_from ON sessions(continued_from_session_id);

-- Evidence that one session continues another (ADR-038), written at ingest; rebuildDerived turns it
-- into sessions.continued_from_session_id. No foreign keys: either side may arrive first, or never.
--   pointer        the origin's transcript ends in {"type":"continued-in","continuedInSessionId":…}
--   shared-history this session's file repeated lines the origin already owned (shared_events of them)
CREATE TABLE IF NOT EXISTS session_continuations (
  session_id        TEXT NOT NULL,
  origin_session_id TEXT NOT NULL,
  evidence          TEXT NOT NULL CHECK (evidence IN ('pointer', 'shared-history')),
  shared_events     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, origin_session_id, evidence)
);
CREATE INDEX IF NOT EXISTS idx_session_continuations_origin ON session_continuations(origin_session_id);

-- Pull/merge requests and pushed branches a session touched (ADR-041), read by the adapter from what
-- the agent recorded. Upserted at ingest, never deleted per file: a session's mirror and .versions/
-- copies add to the same set. No foreign keys, like session_continuations.
CREATE TABLE IF NOT EXISTS session_prs (
  session_id    TEXT NOT NULL,
  repository    TEXT NOT NULL,              -- owner/repo (GitLab: the full group path)
  number        INTEGER NOT NULL,
  url           TEXT,                       -- http(s) only; NULL when no record carried one
  first_seen_at TEXT,
  opened_here   INTEGER NOT NULL DEFAULT 0, -- 1 when this session created it
  PRIMARY KEY (session_id, repository, number)
);
CREATE INDEX IF NOT EXISTS idx_session_prs_number ON session_prs(number);
CREATE INDEX IF NOT EXISTS idx_session_prs_url ON session_prs(url);

CREATE TABLE IF NOT EXISTS session_branches (
  session_id      TEXT NOT NULL,
  branch          TEXT NOT NULL,
  first_pushed_at TEXT,
  PRIMARY KEY (session_id, branch)
);

-- A turn = user prompt -> assistant completion within a session. ------------
CREATE TABLE IF NOT EXISTS turns (
  id              TEXT PRIMARY KEY,      -- hash(session_id, seq)
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  seq             INTEGER NOT NULL,      -- 0-based order within session
  user_event_uuid TEXT,                  -- the originating user event
  prompt_preview  TEXT,                  -- short, for lists (full text in events)
  model           TEXT,                  -- model that answered this turn
  effort          TEXT,                  -- last effort recorded in this turn (ADR-045); NULL = not recorded
  started_at      TEXT,
  ended_at        TEXT,
  duration_ms     INTEGER,
  UNIQUE (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);

-- Every transcript line. uuid is the dedup key across archive versions. -----
CREATE TABLE IF NOT EXISTS events (
  uuid         TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id),
  turn_id      TEXT REFERENCES turns(id),
  parent_uuid  TEXT,
  seq          INTEGER,                  -- line order as first observed
  type         TEXT NOT NULL,            -- user | assistant | system | attachment | ...
  role         TEXT,                     -- user | assistant (message.role)
  timestamp    TEXT,                     -- ISO8601
  model        TEXT,
  effort       TEXT,                     -- effort setting of an assistant reply, verbatim (ADR-045); NULL = not recorded
  is_sidechain INTEGER NOT NULL DEFAULT 0,
  is_meta      INTEGER NOT NULL DEFAULT 0,
  text         TEXT,                     -- visible message text, for search + preview
  thinking     TEXT,                     -- reasoning blocks, kept apart so the read path needs no parsing
  raw_json     BLOB NOT NULL,            -- original line, verbatim, gzip-compressed (ADR-011); read via unpackRaw()
  source_file  TEXT                      -- archive path the canonical copy came from
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(timestamp);
-- Covering indexes for the dashboard joins. An events row averages ~3.4 KB (raw_json + text), so
-- about one row fits per page, and a join that reads the row instead of an index pays one random
-- page read per event: on the real corpus /dashboard/time took 31s from a cold cache. These hold
-- exactly the columns those joins read. The PK lookups (token_usage, tool_calls, findings,
-- file_changes → events by uuid) want timestamp, model and effort, and model latency wants the first
-- assistant timestamp per turn. Both are index-only scans now, and the guard in
-- packages/server/test/query-plans.test.ts keeps them that way.
-- No SCHEMA_VERSION bump: indexes need no rebuild, and CREATE IF NOT EXISTS adds them on the next
-- incremental ingest. A bump would make that ingest refuse and demand --full.
-- An index's columns cannot be widened in place, so idx_events_turn and
-- idx_events_uuid_cover (which had no effort) are replaced under new names.
-- idx_events_turn_reply serves every lookup the old one did, because turn_id is still its prefix.
DROP INDEX IF EXISTS idx_events_turn;
DROP INDEX IF EXISTS idx_events_uuid_cover;
CREATE INDEX IF NOT EXISTS idx_events_turn_reply ON events(turn_id, role, timestamp);
CREATE INDEX IF NOT EXISTS idx_events_uuid_attrs ON events(uuid, timestamp, model, effort);

-- Tool invocations (incl. subagents / Task calls). -------------------------
CREATE TABLE IF NOT EXISTS tool_calls (
  id                  TEXT PRIMARY KEY,  -- tool_use id, or hash
  event_uuid          TEXT REFERENCES events(uuid),
  session_id          TEXT NOT NULL REFERENCES sessions(id),
  turn_id             TEXT REFERENCES turns(id),
  tool_name           TEXT NOT NULL,     -- Edit, Write, Bash, Skill, Task, ...
  caller              TEXT,
  skill_name          TEXT,              -- when tool_name = Skill
  skill_id            TEXT REFERENCES skills(id), -- the specific skill *version* this call fired (content hash); set in rebuildDerived
  agent_type          TEXT,              -- subagent type (toolUseResult.agentType)
  spawned_session_id  TEXT,              -- for Task/Agent: the subagent session id ('agent-'||agentId)
  workflow_run_id     TEXT,              -- for Workflow: the run id (toolUseResult.runId, e.g. wf_<id>) — ties the run to its subagents
  workflow_name       TEXT,              -- for Workflow: the workflow name (toolUseResult.workflowName)
  resolved_model      TEXT,
  status              TEXT,              -- success | error | ... ('error' when the tool_result had is_error)
  error_type          TEXT,             -- heuristic bucket for status='error' rows (see errors.ts); NULL otherwise
  total_duration_ms   INTEGER,
  total_tokens        INTEGER,
  total_tool_use_count INTEGER,
  -- How the call was approved (ADR-040). All NULL = not recorded, never a guess.
  permission_decision TEXT,              -- accept | reject
  permission_via      TEXT,              -- user | rule | mode | classifier | hook | safety_check | other
  permission_scope    TEXT,              -- once | session (a user grant's lifetime)
  permission_rule_source TEXT,           -- the settings source of the deciding rule
  permission_reason   TEXT,              -- the source's own reason code, verbatim
  input_json          TEXT,              -- tool input, verbatim
  result_summary      TEXT               -- short result projection (no secrets dumped wholesale)
);
-- Covering indexes for the dashboard aggregates. A tool_calls row averages ~2.3 KB (input_json), and
-- the aggregates read only a handful of narrow columns. Each index below carries all of them, so
-- whether the planner drives from sessions (a selective source/date filter) or scans tool_calls
-- (no filter), it never reads the row. Before this, the errored-calls series scanned the whole
-- table, 7.5s cold on the real corpus. packages/server/test/query-plans.test.ts holds the line.
-- They replace the single-column session/tool/skill/skill_id/error_type indexes under new names, because
-- CREATE IF NOT EXISTS cannot widen an index that already exists. Each new index begins with the old
-- index's column, so every existing lookup still uses it. Same no-bump reasoning as the events
-- indexes above.
DROP INDEX IF EXISTS idx_tool_calls_session;
DROP INDEX IF EXISTS idx_tool_calls_tool;
DROP INDEX IF EXISTS idx_tool_calls_skill;
DROP INDEX IF EXISTS idx_tool_calls_skill_id;
DROP INDEX IF EXISTS idx_tool_calls_error_type;
CREATE INDEX IF NOT EXISTS idx_tool_calls_by_session
  ON tool_calls(session_id, tool_name, status, error_type, skill_name, skill_id, agent_type, event_uuid);
CREATE INDEX IF NOT EXISTS idx_tool_calls_by_tool     ON tool_calls(tool_name, session_id, status, error_type, event_uuid);
CREATE INDEX IF NOT EXISTS idx_tool_calls_by_skill    ON tool_calls(skill_name, skill_id, session_id, event_uuid);
CREATE INDEX IF NOT EXISTS idx_tool_calls_by_skill_id ON tool_calls(skill_id, skill_name, session_id, event_uuid);
CREATE INDEX IF NOT EXISTS idx_tool_calls_by_error   ON tool_calls(error_type, status, session_id, event_uuid);
CREATE INDEX IF NOT EXISTS idx_tool_calls_spawned ON tool_calls(spawned_session_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_workflow_run ON tool_calls(workflow_run_id);
-- Every column that REFERENCES turns(id) needs an index: deleting a turn makes SQLite look up its
-- referencing rows, and without one that is a full scan of this table per deleted turn. The
-- incremental rebuild deletes the dirty sessions' turns, so five changed files cost 12.9 GB of reads.
CREATE INDEX IF NOT EXISTS idx_tool_calls_turn ON tool_calls(turn_id);

-- Skill *versions* (content-addressed). A skill firing injects the full SKILL.md body into the
-- transcript as an isMeta user event (begins "Base directory for this skill: …", then the body,
-- then a trailing "ARGUMENTS: …" block). That body is the only real skill content available (the
-- trace carries no description/created_at). We identify a version by hashing the *normalized* body
-- (Base-directory line + per-call ARGUMENTS block stripped, trailing whitespace trimmed) so the same
-- content from either install / any args is one version, and a content change shows as a new row.
-- Linked from tool_calls.skill_id in rebuildDerived. See plan: content-addressed skill versioning.
CREATE TABLE IF NOT EXISTS skills (
  id          TEXT PRIMARY KEY,   -- sha1 of name + NUL + normalized_body
  name        TEXT NOT NULL,
  base_dir    TEXT,               -- last-seen base directory (informational; NOT part of the hash)
  body        TEXT NOT NULL,      -- normalized SKILL.md body (Base-dir line + ARGUMENTS block stripped)
  summary     TEXT,               -- first heading/intro line, for list + detail display
  body_bytes  INTEGER,
  first_seen  TEXT,               -- earliest firing timestamp (MIN across firings)
  last_seen   TEXT                -- latest firing timestamp (MAX across firings)
);
CREATE INDEX IF NOT EXISTS idx_skills_name ON skills(name);

-- Token usage at the assistant-response grain. Cost derived later from model. --
-- One API response is logged across multiple JSONL lines (one per content block: text + each
-- tool_use), and Claude Code stamps the SAME usage object on every line. We dedup at the response
-- grain via the unique message_id index so a response's tokens are counted ONCE, not
-- once per content block (which over-counted tokens ~2.3x and cost ~3x). event_uuid stays the PK
-- (the row is attached to whichever content-block event won the insert). --
CREATE TABLE IF NOT EXISTS token_usage (
  event_uuid                  TEXT PRIMARY KEY REFERENCES events(uuid),
  session_id                  TEXT NOT NULL REFERENCES sessions(id),
  turn_id                     TEXT REFERENCES turns(id),
  message_id                  TEXT,              -- Anthropic response id (msg_…); dedup key
  model                       TEXT,
  effort                      TEXT,              -- same value as its event's (ADR-045)
  input_tokens                INTEGER NOT NULL DEFAULT 0,
  output_tokens               INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens     INTEGER NOT NULL DEFAULT 0,
  service_tier                TEXT
);
CREATE INDEX IF NOT EXISTS idx_token_usage_session ON token_usage(session_id);
-- Foreign-key lookup for deleting turns; see idx_tool_calls_turn.
CREATE INDEX IF NOT EXISTS idx_token_usage_turn ON token_usage(turn_id);
-- One response is one cost wherever its lines were copied (ADR-038), so message_id is unique across
-- sessions, not per session: a fork subagent re-emits its parent's reply under a new uuid with the same
-- message id and usage. The first session to store it (content order, ingestorder.ts) is charged.
-- Partial so rare usage rows lacking a message_id (e.g. <synthetic>) don't collide on NULL.
-- Renamed from idx_token_usage_msg (session_id, message_id): an index's columns cannot change in place. --
DROP INDEX IF EXISTS idx_token_usage_msg;
CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_message
  ON token_usage(message_id) WHERE message_id IS NOT NULL;

-- Heuristic classification (category + complexity), re-runnable. -----------
-- scope: 'session' | 'turn'; target_id references that entity. -------------
CREATE TABLE IF NOT EXISTS classifications (
  scope             TEXT NOT NULL,       -- 'session' | 'turn'
  target_id         TEXT NOT NULL,
  category          TEXT,                -- feature | bugfix | refactor | docs | ops | review | ...
  complexity_score  REAL,
  complexity_band   TEXT,                -- trivial | small | medium | large | xl
  signals_json      TEXT,               -- inputs used, for transparency/repro
  classifier_version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (scope, target_id)
);

-- Security findings (ADR-017), re-runnable. A deterministic rule engine (detect.ts) scans each
-- tool call's verbatim input/result for risky operations — destructive/data-loss, credential access,
-- data exfiltration, privilege/guardrail bypass — and records one row per (tool_call, rule) match.
-- Findings are 0..N per tool call (unlike classifications, which are 1-per-session), so an incremental
-- re-run DELETEs the touched sessions' rows and re-INSERTs (delete-then-insert) rather than upserting.
-- Every input/modifier is captured in signals_json so a finding is fully explainable; framework_ref
-- anchors it to OWASP Agentic / MITRE ATLAS. detector_version lets a future engine supersede rows.
CREATE TABLE IF NOT EXISTS findings (
  id               TEXT PRIMARY KEY,   -- deterministic hash(tool_call_id, rule_id)
  session_id       TEXT NOT NULL REFERENCES sessions(id),
  tool_call_id     TEXT REFERENCES tool_calls(id),
  event_uuid       TEXT,               -- the tool call's event, for jump-to-transcript
  turn_id          TEXT,
  rule_id          TEXT NOT NULL,      -- 'destructive.rm_rf'
  category         TEXT NOT NULL,      -- destructive | credential-access | exfiltration | privilege-bypass
  framework_ref    TEXT,               -- 'OWASP ASI02' | 'MITRE ATLAS AML.T0086' | ...
  severity         TEXT NOT NULL,      -- info | low | medium | high | critical
  title            TEXT,
  evidence         TEXT,               -- matched snippet, truncated (no wholesale secret dump)
  signals_json     TEXT,               -- why: rule, matched pattern, context modifiers
  detector_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_findings_session  ON findings(session_id);
CREATE INDEX IF NOT EXISTS idx_findings_severity ON findings(severity);
CREATE INDEX IF NOT EXISTS idx_findings_category ON findings(category);
CREATE INDEX IF NOT EXISTS idx_findings_rule     ON findings(rule_id);
CREATE INDEX IF NOT EXISTS idx_findings_tool_call ON findings(tool_call_id);

-- File modifications derived from tool calls (ADR-022). One row per (tool_call, file):
-- Edit/Write/NotebookEdit are 1:1; a Bash call can write several files, which the hash id already
-- accommodated without a schema break. Failed calls (status='error') are excluded
-- at derivation — they didn't change the file. Re-runnable like findings: incremental runs DELETE
-- the dirty sessions' rows and re-INSERT (delete-then-insert). Populated by ingest's
-- deriveFileChanges (filechanges.ts).
CREATE TABLE IF NOT EXISTS file_changes (
  id             TEXT PRIMARY KEY,                -- sha1(tool_call_id + NUL + file_path), 16 hex
  tool_call_id   TEXT NOT NULL REFERENCES tool_calls(id),
  session_id     TEXT NOT NULL REFERENCES sessions(id),
  turn_id        TEXT,               -- no FK: rebuildDerived recreates turns (same stance as findings)
  event_uuid     TEXT,                            -- jump-to-transcript anchor (#ev-<uuid>)
  project_id     TEXT REFERENCES projects(id),    -- from the session, for per-project grouping
  file_path      TEXT NOT NULL,                   -- normalized absolute path
  tool_name      TEXT NOT NULL,                   -- Edit | Write | NotebookEdit | Bash
  lines_added    INTEGER,                         -- newline-count delta (NULL when unknowable)
  lines_removed  INTEGER,
  timestamp      TEXT,                            -- ISO8601, from the tool call's event
  derive_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_file_changes_session ON file_changes(session_id);
CREATE INDEX IF NOT EXISTS idx_file_changes_file    ON file_changes(project_id, file_path, timestamp);

-- Workflow-tool run results, ingested from the sidecar JSON the runner writes next to the launching
-- session (…/projects/<enc>/<sessionId>/workflows/wf_<id>.json). The transcript only carries the
-- "launched in background" ack for an async run; this sidecar is the authoritative record of how the
-- run finished — status (completed/failed), summary, the returned result payload, and roll-up
-- tokens/tool-calls/duration/agent-count. One row per run id; UPSERT on re-ingest. Stored verbatim
-- (like tool_calls.input_json) — the DB is local; redaction is an export-time concern. --------------
CREATE TABLE IF NOT EXISTS workflow_results (
  run_id           TEXT PRIMARY KEY,   -- wf_<id> (matches tool_calls.workflow_run_id / sessions.workflow_run_id)
  source_id        TEXT,               -- which configured source (account) it came from
  session_id       TEXT,               -- launching session (path segment before /workflows/)
  task_id          TEXT,               -- async task id (the "Task ID: …" in the launch ack)
  workflow_name    TEXT,
  status           TEXT,               -- completed | failed | running | ...
  summary          TEXT,
  default_model    TEXT,               -- model the run executed on (e.g. claude-fable-5)
  result_json      TEXT,               -- the returned result object, verbatim JSON (null when none)
  phases_json      TEXT,               -- [{title}] the run's phase structure (e.g. Generate → Judge)
  logs_json        TEXT,               -- concise per-item outcome lines the runner emitted
  progress_json    TEXT,               -- workflowProgress: the phase/agent event timeline
  agent_count      INTEGER,            -- agents the run reports having fanned out to
  total_tokens     INTEGER,
  total_tool_calls INTEGER,
  duration_ms      INTEGER,
  started_at       TEXT,               -- ISO, from the sidecar startTime/timestamp
  ended_at         TEXT,               -- ISO, started_at + duration
  ingested_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_results_session ON workflow_results(session_id);

-- Per-subagent metadata sidecar (subagents/agent-<id>.meta.json). One row per subagent session,
-- joined at read time onto sessions (LEFT JOIN, may precede the session row's arrival). Supplies the
-- authoritative agentType/description/spawnDepth — Workflow fan-out subagents carry none in-transcript.
CREATE TABLE IF NOT EXISTS session_meta (
  session_id        TEXT PRIMARY KEY,   -- 'agent-<id>' = the subagent session id (meta filename stem)
  source_id         TEXT,
  agent_type        TEXT,               -- meta.agentType (e.g. 'Explore', 'claude-code-guide')
  agent_description TEXT,               -- meta.description (a real human title)
  spawn_depth       INTEGER,            -- meta.spawnDepth (optional; absent ⇒ top-level)
  tool_use_id       TEXT,               -- meta.toolUseId (the spawning tool_call)
  ingested_at       TEXT
);

-- Full un-truncated tool outputs spilled to disk (tool-results/<name>.txt) when a result was too large
-- for the transcript, which keeps only a 280-char summary naming the file. Joined at read time by
-- parsing that summary's '…/tool-results/<name>.txt' marker back to (session_id, name).
CREATE TABLE IF NOT EXISTS tool_results (
  session_id  TEXT,     -- session the tool ran in (from the archive path)
  name        TEXT,     -- file basename without .txt (matches the marker in tool_calls.result_summary)
  path        TEXT,     -- archive path (provenance)
  bytes       INTEGER,  -- original size, for the UI
  text        TEXT,     -- full un-truncated output, stored inline (self-contained DB)
  ingested_at TEXT,
  PRIMARY KEY (session_id, name)
);

-- Idempotent ingest bookkeeping per archive file. --------------------------
CREATE TABLE IF NOT EXISTS ingest_state (
  file_path       TEXT PRIMARY KEY,
  size            INTEGER,
  mtime_ms        INTEGER,
  sha256          TEXT,
  events_ingested INTEGER NOT NULL DEFAULT 0,
  ingested_at     TEXT
);

-- Full-text search over event text (contentless external-content FTS). ------
-- Both columns are indexed: search covered reasoning back when text carried it inline, and the
-- queries are unqualified MATCHes, which span every column — so indexing thinking here is what makes
-- splitting the columns invisible to search.
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text,
  thinking,
  content='events',
  content_rowid='rowid'
);

-- Keep FTS in sync with events. --------------------------------------------
CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text, thinking) VALUES (new.rowid, new.text, new.thinking);
END;
CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, thinking) VALUES ('delete', old.rowid, old.text, old.thinking);
END;
CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events
WHEN old.text IS NOT new.text OR old.thinking IS NOT new.thinking BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, thinking) VALUES ('delete', old.rowid, old.text, old.thinking);
  INSERT INTO events_fts(rowid, text, thinking) VALUES (new.rowid, new.text, new.thinking);
END;
`;
