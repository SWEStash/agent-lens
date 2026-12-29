/**
 * Agent Lens — ingest engine (the DB-writing core of Stage 2), separated from the run driver in
 * run.ts so it can be driven in-process by tests against an :memory: DB. run.ts handles argv/env,
 * the disk walk, and the incremental-skip check; everything here operates on an open DB + file content.
 */
import { createHash } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import { packRaw, runNamed, transaction, type PrRef, type SourceAdapter, type SourceFile, type TurnRow } from "@agent-lens/core";
import { isCommandResultCarrier, promptTitle } from "@agent-lens/transcript-format";
import { projectId, sessionCwd, worktreeOf } from "./canonicalize.js";
import { type DB } from "./db.js";
import { createDirtySet } from "./dirtyset.js";
import { ARG_TRAILERS, maskDynamic, maskKnownValues, mergeSlots, type Slot } from "./skillslots.js";
import { parseStored } from "./storedjson.js";

type Stmt = StatementSync;

export interface IngestStats {
  files: number;
  skipped: number;
  malformed: number;
  newEvents: number;
}

export function newStats(): IngestStats {
  return { files: 0, skipped: 0, malformed: 0, newEvents: 0 };
}

function preview(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 140);
}

const SKILL_INJECT_PREFIX = "Base directory for this skill:";

/** Final name token of a skill id/dir, ignoring path and plugin prefix: "plugin:foo" / ".../foo" → "foo". */
function skillNameKey(name: string): string {
  const afterSlash = name.split("/").pop() ?? name;
  const afterColon = afterSlash.split(":").pop() ?? afterSlash;
  return afterColon.trim();
}

/**
 * Parse a skill-body injection event. A Skill firing injects an isMeta user message of the shape
 *   `Base directory for this skill: <abs path>/<name>\n\n<SKILL.md body>\n\nARGUMENTS: <args>`
 * (or with the args under a trailing `## User Request` section — see ARG_TRAILERS)
 * into the transcript — the only place the real skill content appears. We split off the
 * Base-directory line (path differs per install) and the trailing args block (per-call) so the
 * remaining body is stable across installs/args and can be content-hashed into a version.
 */
export function parseSkillInjection(
  text: string,
): { baseDir: string | null; nameKey: string; body: string; args: string | null } | null {
  if (!text.startsWith(SKILL_INJECT_PREFIX)) return null;
  const firstNl = text.indexOf("\n");
  const firstLine = (firstNl >= 0 ? text.slice(0, firstNl) : text).slice(SKILL_INJECT_PREFIX.length).trim();
  const baseDir = firstLine || null;
  let body = firstNl >= 0 ? text.slice(firstNl + 1) : "";
  // Strip the trailing per-call args block, in whichever harness format it came (lastIndexOf — the
  // body may mention the marker itself; the latest-starting trailer is the real one).
  let args: string | null = null;
  let argIdx = -1;
  let trailer = "";
  for (const t of ARG_TRAILERS) {
    const i = body.lastIndexOf(t);
    if (i > argIdx) [argIdx, trailer] = [i, t];
  }
  if (argIdx >= 0) {
    args = body.slice(argIdx + trailer.length).trim() || null;
    body = body.slice(0, argIdx);
  }
  return { baseDir, nameKey: baseDir ? skillNameKey(baseDir) : "", body: body.trim(), args };
}

/** First markdown heading (or first non-empty line) of a body, for list/detail display. */
function skillSummary(body: string): string | null {
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    return (t.startsWith("#") ? t.replace(/^#+\s*/, "").trim() : t).slice(0, 200) || null;
  }
  return null;
}

/** Content-addressed skill version id: hash of name + normalized body (matches the project's sha1 id convention). */
function skillVersionId(name: string, body: string): string {
  return createHash("sha1").update(name).update("\0").update(body).digest("hex").slice(0, 16);
}

/**
 * Remove every session whose project path is in `excludedPaths` — plus its subagent descendants —
 * along with all dependent rows (events → FTS via trigger, token_usage, tool_calls, turns,
 * classifications, findings) and the ingest_state for its files. This is what makes the global exclude list
 * take effect on the NEXT ingest, incremental or full: add a project and its data leaves the DB.
 * Matches projects.path exactly or by path-prefix. Returns the number of sessions pruned.
 */
export function pruneExcluded(db: DB, excludedPaths: string[]): number {
  if (!excludedPaths.length) return 0;
  const projects = db.prepare("SELECT id, path FROM projects").all() as Array<{ id: string; path: string }>;
  const projIds = projects.filter((p) => excludedPaths.some((e) => p.path === e || p.path.startsWith(e + "/"))).map((p) => p.id);
  if (!projIds.length) return 0;

  const seed = db.prepare(`SELECT id FROM sessions WHERE project_id IN (${projIds.map(() => "?").join(",")})`).all(...projIds) as Array<{ id: string }>;
  createDirtySet(db, "_prune", seed.map((s) => s.id));
  // Transitive: subagents whose parent is being pruned (covers cross-project linkage). Fixpoint.
  const expand = db.prepare("INSERT OR IGNORE INTO _prune (id) SELECT id FROM sessions WHERE parent_session_id IN (SELECT id FROM _prune)");
  const cnt = db.prepare("SELECT COUNT(*) n FROM _prune");
  for (let prev = -1; ; ) {
    const n = (cnt.get() as { n: number }).n;
    if (n === prev) break;
    prev = n;
    expand.run();
  }
  const total = (cnt.get() as { n: number }).n;
  if (!total) {
    db.exec("DROP TABLE IF EXISTS _prune");
    return 0;
  }
  const files = (db.prepare("SELECT DISTINCT source_file f FROM events WHERE session_id IN (SELECT id FROM _prune) AND source_file IS NOT NULL").all() as Array<{ f: string }>).map((r) => r.f);

  // The toggle must stay OUTSIDE the transaction: `PRAGMA foreign_keys` is a silent no-op inside one,
  // so moving it in would disable nothing and raise no error. `finally` so a failed delete can't leave
  // the connection unguarded for every later pass in the process.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    transaction(db, () => {
      db.exec("DELETE FROM findings WHERE session_id IN (SELECT id FROM _prune)");
      db.exec("DELETE FROM file_changes WHERE session_id IN (SELECT id FROM _prune)");
      for (const t of ["token_usage", "tool_calls", "turns", "events"]) db.exec(`DELETE FROM ${t} WHERE session_id IN (SELECT id FROM _prune)`);
      db.exec("DELETE FROM classifications WHERE scope = 'session' AND target_id IN (SELECT id FROM _prune)");
      db.exec("UPDATE sessions SET continued_from_session_id = NULL WHERE continued_from_session_id IN (SELECT id FROM _prune)");
      db.exec("DELETE FROM session_continuations WHERE session_id IN (SELECT id FROM _prune) OR origin_session_id IN (SELECT id FROM _prune)");
      for (const t of ["session_prs", "session_branches"]) db.exec(`DELETE FROM ${t} WHERE session_id IN (SELECT id FROM _prune)`);
      db.exec("DELETE FROM sessions WHERE id IN (SELECT id FROM _prune)");
      const delState = db.prepare("DELETE FROM ingest_state WHERE file_path = ?");
      for (const f of files) delState.run(f);
      // Drop now-empty projects (an excluded project leaves no sessions behind).
      db.exec("DELETE FROM projects WHERE id NOT IN (SELECT DISTINCT project_id FROM sessions WHERE project_id IS NOT NULL)");
    })();
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
  db.exec("DROP TABLE IF EXISTS _prune");
  return total;
}

function durationMs(start: string | null, end: string | null): number | null {
  if (!start || !end) return null;
  const a = Date.parse(start);
  const b = Date.parse(end);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.max(0, b - a);
}

/** A name for the session from its prompts, for when the agent wrote no title: the first prompt,
 * skipping slash commands with no arguments (a session that opened with `/model` and then asked a
 * question is named by the question; one started as `/work 42 background` is named by that). Only
 * bare commands → the first of them. */
export function sessionPromptTitle(turns: TurnRow[], rows: Array<{ uuid: string; text: string | null }>): string | null {
  const text = new Map(rows.map((r) => [r.uuid, r.text]));
  let firstBare: string | null = null;
  for (const t of turns) {
    const body = t.user_event_uuid ? text.get(t.user_event_uuid) : null;
    const p = body ? promptTitle(body) : null;
    if (!p) continue;
    if (!p.bare) return p.title;
    firstBare ??= p.title;
  }
  return firstBare;
}

/** Whether an event opens a turn. A turn starts at a user prompt with real text. Sidechain (subagent)
 * sessions are entirely sidechain — verified no file mixes main+sidechain events — so their task
 * prompt starts a turn too; we don't filter on is_sidechain here. Tool-result carrier messages have
 * empty text, and a slash command's output rides on a user line without being a prompt (`/login`
 * logs its stdout with the same timestamp as the command). */
function isTurnStart(e: { type: string; is_meta: number; text: string | null }): boolean {
  const body = e.text?.trim() ?? "";
  return e.type === "user" && e.is_meta === 0 && body.length > 0 && !isCommandResultCarrier(body);
}

/** The events columns buildTurns reads. */
type TurnEventRow = { uuid: string; seq: number | null; type: string; is_sidechain: number; is_meta: number; timestamp: string | null; model: string | null; effort: string | null; text: string | null };

/** Group a session's events into turns and return the turns + a uuid→turn_id map. */
export function buildTurns(
  sessionId: string,
  rows: TurnEventRow[],
): { turns: TurnRow[]; eventTurn: Map<string, string> } {
  // Ties on timestamp are common and meaningful — a slash command and its output share one to the
  // millisecond — so the tiebreak decides which of them opens the turn and which events land in it.
  // `seq` is the line order as first observed, i.e. the order Claude Code actually wrote them; uuid
  // is random and silently reversed such pairs. This matches how the server reads events back.
  rows.sort(
    (x, y) =>
      (x.timestamp ?? "").localeCompare(y.timestamp ?? "") ||
      (x.seq ?? 0) - (y.seq ?? 0) ||
      x.uuid.localeCompare(y.uuid),
  );
  const turns: TurnRow[] = [];
  const eventTurn = new Map<string, string>();
  let cur: TurnRow | null = null;
  let seq = 0;

  for (const e of rows) {
    if (isTurnStart(e)) {
      cur = {
        id: `${sessionId}:${seq}`,
        session_id: sessionId,
        seq,
        user_event_uuid: e.uuid,
        prompt_preview: preview(e.text!),
        model: null,
        effort: null,
        started_at: e.timestamp,
        ended_at: e.timestamp,
        duration_ms: null,
      };
      turns.push(cur);
      seq++;
    }
    if (cur) {
      eventTurn.set(e.uuid, cur.id);
      if (e.model) cur.model = e.model;
      if (e.effort) cur.effort = e.effort;
      if (e.timestamp && (!cur.ended_at || e.timestamp > cur.ended_at)) cur.ended_at = e.timestamp;
    }
  }
  for (const t of turns) t.duration_ms = durationMs(t.started_at, t.ended_at);
  return { turns, eventTurn };
}

/**
 * Rebuild derived tables (turns, turn_id linkage, subagent parent linkage, session aggregates) from
 * the idempotent events/tool_calls tables.
 *
 * `dirty` is the set of session ids touched by this ingest run (incremental). When provided, only the
 * affected sessions are rebuilt — but the set is first expanded to its **linkage neighborhood** (the
 * subagent children spawned by a dirty session, and the parent session that spawned a dirty sidechain)
 * via a fixpoint, so cross-session parent/child links stay correct even when parent and child
 * transcripts arrive in different runs (ADR-010). When `dirty` is null/undefined (`--full`), every
 * session is rebuilt — the migration/reset path. Returns the expanded id set (or null for the full
 * path) so `classify()` can reuse it without re-expanding.
 */
/** SQL fragments that scope every derived-data statement to the rebuild's session set: empty strings
 * for a full rebuild, else a restriction to the materialized `_dirty` temp table. */
interface Scope {
  bySession: string;
  byId: string;
  andId: string;
  andSelfId: string;
}

/** Materialize the dirty set, then grow it to the whole linkage neighborhood: a dirty parent pulls in
 * the children it spawned, and a dirty child pulls in its spawner parent. Loops to a fixpoint (covers
 * nested subagents), bounded by the session count. */
function expandDirtyScope(db: DB, dirty: Set<string>): void {
  createDirtySet(db, "_dirty", dirty);
  const expand = db.prepare(`
    INSERT OR IGNORE INTO _dirty (id)
      SELECT spawned_session_id FROM tool_calls
        WHERE session_id IN (SELECT id FROM _dirty) AND spawned_session_id IS NOT NULL
      UNION
      SELECT session_id FROM tool_calls
        WHERE spawned_session_id IN (SELECT id FROM _dirty)
      UNION
      -- structural (path-based) workflow linkage: a dirty parent pulls in its subagent children,
      -- and a dirty child pulls in its structural parent, so the fallback link stays correct when
      -- parent and child transcripts arrive in different runs (ADR-010).
      SELECT id FROM sessions
        WHERE spawn_parent_id IN (SELECT id FROM _dirty)
      UNION
      SELECT spawn_parent_id FROM sessions
        WHERE id IN (SELECT id FROM _dirty) AND spawn_parent_id IS NOT NULL
      UNION
      -- continuation evidence (ADR-038): a dirty origin pulls in its copies, since its pointer (or
      -- its being pruned) changes their link. A dirty copy relinks itself; its origin is unaffected.
      SELECT session_id FROM session_continuations
        WHERE origin_session_id IN (SELECT id FROM _dirty)
  `);
  const count = db.prepare("SELECT COUNT(*) n FROM _dirty");
  let prev = -1;
  for (;;) {
    const n = (count.get() as { n: number }).n;
    if (n === prev) break;
    prev = n;
    expand.run();
  }
}

/** Rebuild turns from the (idempotent) events table for the scoped sessions, then propagate the new
 * turn_ids to the dependent tables. Referencing turn_ids are nulled BEFORE the turns are deleted
 * (FK: events/token_usage/tool_calls/sessions -> turns), and skill-version links are cleared for the
 * scope so a changed/removed body can't leave a stale link. */
function rebuildTurns(db: DB, scope: Scope, sessionIds: Array<{ id: string }>): void {
  const selEvents = db.prepare(
    "SELECT uuid, seq, type, is_sidechain, is_meta, timestamp, model, effort, text, turn_id FROM events WHERE session_id = ?",
  );
  const insTurn = db.prepare(
    `INSERT INTO turns (id, session_id, seq, user_event_uuid, prompt_preview, model, effort, started_at, ended_at, duration_ms)
     VALUES (@id, @session_id, @seq, @user_event_uuid, @prompt_preview, @model, @effort, @started_at, @ended_at, @duration_ms)`,
  );
  const updEventTurn = db.prepare("UPDATE events SET turn_id = ? WHERE uuid = ?");
  const updPromptTitle = db.prepare("UPDATE sessions SET prompt_title = ? WHERE id = ? AND prompt_title IS NOT ?");

  const tx = transaction(db, () => {
    for (const { id } of sessionIds) {
      const rows = selEvents.all(id) as unknown as Array<TurnEventRow & { turn_id: string | null }>;
      const { turns, eventTurn } = buildTurns(id, rows);
      for (const t of turns) runNamed(insTurn, t);
      const title = sessionPromptTitle(turns, rows);
      updPromptTitle.run(title, id, title);
      // An events row is a few KB and setting turn_id resizes it, so each write rewrites the row.
      // Most already hold the right id (--full inserts one, an earlier run set it): skip those.
      for (const r of rows) {
        const turnId = eventTurn.get(r.uuid) ?? null;
        if (turnId !== r.turn_id) updEventTurn.run(turnId, r.uuid);
      }
    }
  });
  tx();

  db.exec(`UPDATE token_usage SET turn_id = (SELECT turn_id FROM events WHERE events.uuid = token_usage.event_uuid)${scope.bySession}`);
  db.exec(`UPDATE tool_calls SET turn_id = (SELECT turn_id FROM events WHERE events.uuid = tool_calls.event_uuid)${scope.bySession}`);
}

// Type aliases, not interfaces, so a node:sqlite row array casts to them directly.
export type SkillCall = { id: string; event_uuid: string | null; skill_name: string | null; input_json: string | null };
export type SkillEvent = { uuid: string; type: string; is_meta: number; timestamp: string | null; text: string | null };
/** One Skill call paired with the body its firing injected (already masked for known values). */
export interface SkillMatch {
  callId: string;
  name: string;
  baseDir: string | null;
  body: string;
  ts: string | null;
}

/**
 * Pair one session's Skill calls with the body injections that follow them. Walking the events in
 * time order, each call joins a queue keyed by its skill-name token; each injection takes a queued
 * call with the same token, preferring one whose args equal the injection's ARGUMENTS and otherwise
 * the earliest. An injection with no pending call, and a call whose body never arrived, match
 * nothing. Known per-call values (args, base dir, session id) are masked out of the body. Pure.
 */
export function matchSkillInjections(sessionId: string, calls: readonly SkillCall[], events: readonly SkillEvent[]): SkillMatch[] {
  const ordered = [...events].sort((x, y) => (x.timestamp ?? "").localeCompare(y.timestamp ?? "") || x.uuid.localeCompare(y.uuid));
  const callByEvent = new Map<string, SkillCall[]>();
  for (const c of calls) {
    if (!c.event_uuid) continue;
    const arr = callByEvent.get(c.event_uuid) ?? [];
    arr.push(c);
    callByEvent.set(c.event_uuid, arr);
  }
  const matches: SkillMatch[] = [];
  // Queue of pending Skill calls awaiting their body injection, keyed by skill-name token.
  const pending = new Map<string, Array<{ id: string; name: string; args: string | null }>>();
  for (const e of ordered) {
    for (const c of callByEvent.get(e.uuid) ?? []) {
      if (!c.skill_name) continue;
      const key = skillNameKey(c.skill_name);
      const raw = parseStored<{ args?: unknown }>(c.input_json, "skill versions: tool_calls.input_json")?.args;
      const args = typeof raw === "string" ? raw.trim() || null : raw != null ? JSON.stringify(raw) : null;
      const arr = pending.get(key) ?? [];
      arr.push({ id: c.id, name: c.skill_name, args });
      pending.set(key, arr);
    }
    if (e.is_meta !== 1 || e.type !== "user" || !e.text) continue;
    const inj = parseSkillInjection(e.text);
    if (!inj) continue;
    const queue = pending.get(inj.nameKey);
    if (!queue || !queue.length) continue;
    // Prefer a call whose args match the injection's ARGUMENTS; else take the earliest pending.
    let idx = inj.args != null ? queue.findIndex((q) => q.args === inj.args) : -1;
    if (idx < 0) idx = 0;
    const [match] = queue.splice(idx, 1);
    const body = maskKnownValues(inj.body, { args: match.args ?? inj.args, baseDir: inj.baseDir, sessionId });
    matches.push({ callId: match.id, name: match.name, baseDir: inj.baseDir, body, ts: e.timestamp });
  }
  return matches;
}

/** Link each Skill tool_call to a content-addressed skill *version*. A firing injects the full
 * SKILL.md body as an isMeta user event right after the launch; we pair each Skill tool_call with
 * the following injection (by skill-name token, ARGUMENTS as tiebreak), normalize + hash the body,
 * UPSERT the version, and stamp tool_calls.skill_id. Firings without a captured body keep skill_id
 * NULL (skill_name stays set). Runs over the same scoped session set as the turn rebuild.
 * Dynamic-injection output (skillslots.ts) is masked before hashing; slots are learned per skill name
 * from this run's bodies plus the linked versions already stored, and those stored versions are
 * re-masked afterwards, so the result doesn't depend on which session revealed a slot first. */
function linkSkillVersions(db: DB, sessionIds: Array<{ id: string }>): void {
  const selEventsOrdered = db.prepare(
    "SELECT uuid, type, is_meta, timestamp, text FROM events WHERE session_id = ?",
  );
  const selSkillCalls = db.prepare(
    "SELECT id, event_uuid, skill_name, input_json FROM tool_calls WHERE session_id = ? AND tool_name = 'Skill'",
  );
  const upsertSkill = db.prepare(
    `INSERT INTO skills (id, name, base_dir, body, summary, body_bytes, first_seen, last_seen)
     VALUES (@id, @name, @base_dir, @body, @summary, @body_bytes, @ts, @ts)
     ON CONFLICT(id) DO UPDATE SET
       last_seen  = MAX(last_seen,  excluded.last_seen),
       first_seen = MIN(first_seen, excluded.first_seen),
       base_dir   = excluded.base_dir`,
  );
  const linkCall = db.prepare("UPDATE tool_calls SET skill_id = ? WHERE id = ?");
  const selLinkedVersions = db.prepare(
    "SELECT id, base_dir, body, first_seen, last_seen FROM skills WHERE name = ? AND id IN (SELECT skill_id FROM tool_calls WHERE skill_id IS NOT NULL)",
  );
  const upsertRemasked = db.prepare(
    `INSERT INTO skills (id, name, base_dir, body, summary, body_bytes, first_seen, last_seen)
     VALUES (@id, @name, @base_dir, @body, @summary, @body_bytes, @first_seen, @last_seen)
     ON CONFLICT(id) DO UPDATE SET
       last_seen  = MAX(last_seen,  excluded.last_seen),
       first_seen = MIN(first_seen, excluded.first_seen)`,
  );
  const relinkVersion = db.prepare("UPDATE tool_calls SET skill_id = ? WHERE skill_id = ?");
  const delVersion = db.prepare("DELETE FROM skills WHERE id = ?");

  const matches: SkillMatch[] = [];

  const linkTx = transaction(db, () => {
    for (const { id: sid } of sessionIds) {
      const calls = selSkillCalls.all(sid) as SkillCall[];
      if (!calls.length) continue;
      matches.push(...matchSkillInjections(sid, calls, selEventsOrdered.all(sid) as SkillEvent[]));
    }

    const slotsByName = new Map<string, Slot[]>();
    const addSlots = (name: string, body: string) => slotsByName.set(name, mergeSlots(slotsByName.get(name) ?? [], body));
    for (const m of matches) addSlots(m.name, m.body);
    for (const name of slotsByName.keys()) {
      for (const v of selLinkedVersions.all(name) as Array<{ body: string }>) addSlots(name, v.body);
    }

    for (const m of matches) {
      const body = maskDynamic(m.body, slotsByName.get(m.name)!);
      const vid = skillVersionId(m.name, body);
      upsertSkill.run({
        id: vid,
        name: m.name,
        base_dir: m.baseDir,
        body,
        summary: skillSummary(body),
        body_bytes: Buffer.byteLength(body, "utf8"),
        ts: m.ts,
      });
      linkCall.run(vid, m.callId);
    }

    // Re-mask versions stored before a slot was known (non-dirty sessions on an incremental run).
    for (const [name, slots] of slotsByName) {
      if (!slots.length) continue;
      const versions = selLinkedVersions.all(name) as Array<{ id: string; base_dir: string | null; body: string; first_seen: string | null; last_seen: string | null }>;
      for (const v of versions) {
        const body = maskDynamic(v.body, slots);
        if (body === v.body) continue;
        const vid = skillVersionId(name, body);
        upsertRemasked.run({
          id: vid,
          name,
          base_dir: v.base_dir,
          body,
          summary: skillSummary(body),
          body_bytes: Buffer.byteLength(body, "utf8"),
          first_seen: v.first_seen,
          last_seen: v.last_seen,
        });
        relinkVersion.run(vid, v.id);
        delVersion.run(v.id);
      }
    }
  });
  linkTx();
}

/** Attribute every subagent (sidechain) session to the parent turn/session that spawned it, in
 * three passes of decreasing precision — each later pass only fills what the earlier one left NULL. */
function linkParents(db: DB, scope: Scope): void {
  // 1. The deterministic key: the spawning Task/Agent tool_call's spawned_session_id (== this session id).
  db.exec(`
    UPDATE sessions SET
      parent_session_id = (SELECT tc.session_id FROM tool_calls tc WHERE tc.spawned_session_id = sessions.id),
      parent_turn_id    = (SELECT tc.turn_id    FROM tool_calls tc WHERE tc.spawned_session_id = sessions.id)
    WHERE EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.spawned_session_id = sessions.id)${scope.andSelfId}
  `);

  // 2. Workflow fan-out carries no toolUseResult.agentId, so the link above never fires for it
  // (finding #1). But the launching Workflow tool_call's result DOES carry a run id (wf_<id>), and the
  // run's subagents nest under …/subagents/workflows/<runId>/ — so sessions.workflow_run_id matches
  // tool_calls.workflow_run_id. That gives workflow agents BOTH their parent session and the exact
  // launching turn. (LIMIT 1: a run id maps to a single Workflow tool_call.)
  db.exec(`
    UPDATE sessions SET
      parent_session_id = COALESCE(parent_session_id, (SELECT tc.session_id FROM tool_calls tc WHERE tc.workflow_run_id = sessions.workflow_run_id LIMIT 1)),
      parent_turn_id    = COALESCE(parent_turn_id,    (SELECT tc.turn_id    FROM tool_calls tc WHERE tc.workflow_run_id = sessions.workflow_run_id LIMIT 1))
    WHERE sessions.workflow_run_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.workflow_run_id = sessions.workflow_run_id)${scope.andSelfId}
  `);

  // 3. Final fallback for any sidechain still unlinked (e.g. its Workflow tool_call/runId wasn't
  // captured, or a non-workflow nested agent): attribute to the structural parent captured at ingest
  // from the transcript's directory location (<parent>/subagents/…) — the deterministic,
  // redaction-surviving signal. parent_turn_id stays NULL here. Tokens stay siloed → no double-count.
  db.exec(`
    UPDATE sessions SET parent_session_id = spawn_parent_id
    WHERE parent_session_id IS NULL
      AND spawn_parent_id IS NOT NULL
      AND spawn_parent_id IN (SELECT id FROM sessions)${scope.andSelfId}
  `);
}

/** Link each copy to the session it continues (ADR-038): a pointer wins, else the origin it shares
 * the most lines with. Runs after pruneOrphans, so only an origin that survived the run is linked. */
function linkContinuations(db: DB, scope: Scope): void {
  db.exec(`
    UPDATE sessions SET continued_from_session_id = COALESCE(
      (SELECT c.origin_session_id FROM session_continuations c
        WHERE c.session_id = sessions.id AND c.evidence = 'pointer' AND c.origin_session_id <> sessions.id
          AND c.origin_session_id IN (SELECT id FROM sessions)
        ORDER BY c.origin_session_id LIMIT 1),
      (SELECT c.origin_session_id FROM session_continuations c
        WHERE c.session_id = sessions.id AND c.evidence = 'shared-history' AND c.origin_session_id <> sessions.id
          AND c.origin_session_id IN (SELECT id FROM sessions)
        ORDER BY c.shared_events DESC, c.origin_session_id LIMIT 1))
    WHERE EXISTS (SELECT 1 FROM session_continuations c WHERE c.session_id = sessions.id)${scope.andSelfId}
  `);
}

/** Recompute the per-session aggregates (counts, wall-clock span, sidechain flag) from events/turns. */
function recomputeSessionAggregates(db: DB, scope: Scope): void {
  db.exec(`
    UPDATE sessions SET
      event_count = (SELECT COUNT(*) FROM events e WHERE e.session_id = sessions.id),
      started_at  = (SELECT MIN(timestamp) FROM events e WHERE e.session_id = sessions.id),
      ended_at    = (SELECT MAX(timestamp) FROM events e WHERE e.session_id = sessions.id),
      turn_count  = (SELECT COUNT(*) FROM turns t WHERE t.session_id = sessions.id),
      is_sidechain = (SELECT CASE WHEN MIN(is_sidechain) = 1 THEN 1 ELSE 0 END FROM events e WHERE e.session_id = sessions.id)${scope.byId}
  `);
  db.exec(`
    UPDATE sessions SET duration_ms =
      CAST((julianday(ended_at) - julianday(started_at)) * 86400000 AS INTEGER)
    WHERE started_at IS NOT NULL AND ended_at IS NOT NULL${scope.andId}
  `);
}

/** Prune phantom sessions: any with zero events is not a real transcript. discover() walks every
 * *.jsonl under projects/, which sweeps up non-transcript files that happen to live there — e.g.
 * a Workflow tool's `journal.jsonl` (lines carry no `uuid`, so they yield no events). insSessionStub
 * still created a row (and they all share the basename → one phantom "journal" session). A zero-event
 * session has no events/turns/token_usage/tool_calls referencing it, so the delete is FK-safe.
 *
 * The dependent sweeps stay GLOBAL rather than scoped: classifications has no FK and is one row per
 * session, while detect() and deriveFileChanges run after this rebuild over the dirty scope only — so
 * a vanished non-dirty session's rows must be cleared here or they leak. */
function pruneOrphans(db: DB, scope: Scope, incremental: boolean): void {
  // A copy may already link to a session about to go (ADR-038); unlink it so the delete stays FK-safe.
  db.exec(`UPDATE sessions SET continued_from_session_id = NULL
    WHERE continued_from_session_id IN (SELECT id FROM sessions WHERE event_count = 0${scope.andId})`);
  db.exec(`DELETE FROM sessions WHERE event_count = 0${scope.andId}`);
  db.exec("DELETE FROM classifications WHERE scope = 'session' AND target_id NOT IN (SELECT id FROM sessions)");
  db.exec("DELETE FROM findings WHERE session_id NOT IN (SELECT id FROM sessions)");
  db.exec("DELETE FROM file_changes WHERE session_id NOT IN (SELECT id FROM sessions)");
  for (const t of ["session_prs", "session_branches"]) db.exec(`DELETE FROM ${t} WHERE session_id NOT IN (SELECT id FROM sessions)`);
  // Sweep skill versions no longer referenced by any tool_call. Full path only: an incremental run
  // only re-derives dirty sessions, so a version could still be referenced by a non-dirty session.
  if (!incremental) {
    db.exec("DELETE FROM skills WHERE id NOT IN (SELECT skill_id FROM tool_calls WHERE skill_id IS NOT NULL)");
  }
}

export function rebuildDerived(db: DB, dirty?: Set<string> | null): Set<string> | null {
  const incremental = dirty != null;
  const scope: Scope = {
    bySession: incremental ? " WHERE session_id IN (SELECT id FROM _dirty)" : "",
    byId: incremental ? " WHERE id IN (SELECT id FROM _dirty)" : "",
    andId: incremental ? " AND id IN (SELECT id FROM _dirty)" : "",
    andSelfId: incremental ? " AND sessions.id IN (SELECT id FROM _dirty)" : "",
  };

  return transaction(db, () => {
    if (dirty != null) expandDirtyScope(db, dirty);

    // events keep their turn_id across the turn delete below: the turns come back with the same ids,
    // and rebuildTurns rewrites only the events whose turn changed. Deferring FKs to the outermost
    // COMMIT allows the gap; a violation still fails that commit. The other tables are small, so
    // their references are nulled BEFORE the delete as before (linkParents relies on parent_turn_id
    // starting NULL).
    db.exec("PRAGMA defer_foreign_keys = ON");
    db.exec(`UPDATE token_usage SET turn_id = NULL${scope.bySession}`);
    db.exec(`UPDATE tool_calls SET turn_id = NULL${scope.bySession}`);
    // Clear skill-version links for the scope so changed/removed bodies don't leave a stale link.
    db.exec(`UPDATE tool_calls SET skill_id = NULL${scope.bySession}`);
    db.exec(`UPDATE sessions SET parent_turn_id = NULL${scope.byId}`);
    db.exec(`UPDATE sessions SET continued_from_session_id = NULL${scope.byId}`);
    db.exec(`DELETE FROM turns${scope.bySession}`);

    const sessionIds = db.prepare(`SELECT id FROM sessions${scope.byId}`).all() as Array<{ id: string }>;

    rebuildTurns(db, scope, sessionIds);
    linkSkillVersions(db, sessionIds);
    linkParents(db, scope);
    recomputeSessionAggregates(db, scope);
    pruneOrphans(db, scope, incremental);
    linkContinuations(db, scope);

    if (incremental) {
      const expanded = new Set(
        (db.prepare("SELECT id FROM _dirty").all() as Array<{ id: string }>).map((r) => r.id),
      );
      db.exec("DROP TABLE IF EXISTS _dirty");
      return expanded;
    }
    return null;
  })();
}

export interface IngestStatements {
  insAgent: Stmt;
  insSource: Stmt;
  getState: Stmt;
  setState: Stmt;
  insEvent: Stmt;
  insTokens: Stmt;
  insTool: Stmt;
  patchTool: Stmt;
  upsertProject: Stmt;
  insSessionStub: Stmt;
  upsertSession: Stmt;
  eventOwner: Stmt;
  upsertContinuation: Stmt;
  upsertPr: Stmt;
  prRepoByNumber: Stmt;
  upsertBranch: Stmt;
}

export function prepareStatements(db: DB): IngestStatements {
  return {
    insAgent: db.prepare("INSERT OR IGNORE INTO agents (id, name, kind) VALUES (?, ?, 'cli')"),
    insSource: db.prepare(
      `INSERT INTO sources (id, label, agent_id, config_dir) VALUES (@id, @label, @agent_id, @config_dir)
       ON CONFLICT(id) DO UPDATE SET label=excluded.label, agent_id=excluded.agent_id, config_dir=excluded.config_dir`,
    ),
    getState: db.prepare("SELECT size, mtime_ms, sha256, events_ingested FROM ingest_state WHERE file_path = ?"),
    setState: db.prepare(
      `INSERT INTO ingest_state (file_path, size, mtime_ms, sha256, events_ingested, ingested_at)
       VALUES (@file_path, @size, @mtime_ms, @sha256, @events_ingested, @ingested_at)
       ON CONFLICT(file_path) DO UPDATE SET
         size=excluded.size, mtime_ms=excluded.mtime_ms, sha256=excluded.sha256,
         events_ingested=excluded.events_ingested, ingested_at=excluded.ingested_at`,
    ),
    insEvent: db.prepare(
      `INSERT INTO events (uuid, session_id, turn_id, parent_uuid, seq, type, role, timestamp, model, effort, is_sidechain, is_meta, text, thinking, raw_json, source_file)
       VALUES (@uuid, @session_id, @turn_id, @parent_uuid, @seq, @type, @role, @timestamp, @model, @effort, @is_sidechain, @is_meta, @text, @thinking, @raw_json, @source_file)
       ON CONFLICT(uuid) DO NOTHING`,
    ),
    insTokens: db.prepare(
      // Bare ON CONFLICT (no target) so the insert is skipped on EITHER the event_uuid PK or the
      // unique message_id index — the latter collapses a response's repeated per-content-block
      // usage lines into a single row, and keeps a copy in another session from charging it again.
      `INSERT INTO token_usage (event_uuid, session_id, turn_id, message_id, model, effort, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, service_tier)
       VALUES (@event_uuid, @session_id, @turn_id, @message_id, @model, @effort, @input_tokens, @output_tokens, @cache_creation_input_tokens, @cache_read_input_tokens, @service_tier)
       ON CONFLICT DO NOTHING`,
    ),
    insTool: db.prepare(
      `INSERT INTO tool_calls (id, event_uuid, session_id, turn_id, tool_name, caller, skill_name, skill_id, agent_type, spawned_session_id, workflow_run_id, workflow_name, resolved_model, status, total_duration_ms, total_tokens, total_tool_use_count, input_json, result_summary)
       VALUES (@id, @event_uuid, @session_id, @turn_id, @tool_name, @caller, @skill_name, @skill_id, @agent_type, @spawned_session_id, @workflow_run_id, @workflow_name, @resolved_model, @status, @total_duration_ms, @total_tokens, @total_tool_use_count, @input_json, @result_summary)
       ON CONFLICT(id) DO NOTHING`,
    ),
    patchTool: db.prepare(
      `UPDATE tool_calls SET
         status = COALESCE(@status, status),
         agent_type = COALESCE(@agent_type, agent_type),
         spawned_session_id = COALESCE(@spawned_session_id, spawned_session_id),
         workflow_run_id = COALESCE(@workflow_run_id, workflow_run_id),
         workflow_name = COALESCE(@workflow_name, workflow_name),
         resolved_model = COALESCE(@resolved_model, resolved_model),
         total_duration_ms = COALESCE(@total_duration_ms, total_duration_ms),
         total_tokens = COALESCE(@total_tokens, total_tokens),
         total_tool_use_count = COALESCE(@total_tool_use_count, total_tool_use_count),
         result_summary = COALESCE(@result_summary, result_summary),
         permission_decision = COALESCE(@permission_decision, permission_decision),
         permission_via = COALESCE(@permission_via, permission_via),
         permission_scope = COALESCE(@permission_scope, permission_scope),
         permission_rule_source = COALESCE(@permission_rule_source, permission_rule_source),
         permission_reason = COALESCE(@permission_reason, permission_reason)
       WHERE id = @tool_use_id`,
    ),
    upsertProject: db.prepare(
      `INSERT INTO projects (id, agent_id, path, encoded_dir, first_seen, last_seen)
       VALUES (@id, @agent_id, @path, @encoded_dir, @now, @now)
       ON CONFLICT(id) DO UPDATE SET last_seen = @now, encoded_dir = COALESCE(excluded.encoded_dir, encoded_dir)`,
    ),
    insSessionStub: db.prepare("INSERT OR IGNORE INTO sessions (id, agent_id, source_id) VALUES (?, ?, ?)"),
    eventOwner: db.prepare("SELECT session_id FROM events WHERE uuid = ?"),
    // A file is always re-read whole, so its shared-line count replaces the previous one.
    upsertContinuation: db.prepare(
      `INSERT INTO session_continuations (session_id, origin_session_id, evidence, shared_events)
       VALUES (@session_id, @origin_session_id, @evidence, @shared_events)
       ON CONFLICT(session_id, origin_session_id, evidence) DO UPDATE SET shared_events = excluded.shared_events`,
    ),
    // A session's refs accumulate across its mirror and .versions/ copies, so these only ever add:
    // the earliest sighting, any URL, and "opened here" once seen are kept whatever the file order.
    upsertPr: db.prepare(
      `INSERT INTO session_prs (session_id, repository, number, url, first_seen_at, opened_here)
       VALUES (@session_id, @repository, @number, @url, @at, @opened_here)
       ON CONFLICT(session_id, repository, number) DO UPDATE SET
         url = COALESCE(url, excluded.url),
         first_seen_at = CASE WHEN first_seen_at IS NULL OR excluded.first_seen_at < first_seen_at
                              THEN excluded.first_seen_at ELSE first_seen_at END,
         opened_here = MAX(opened_here, excluded.opened_here)`,
    ),
    prRepoByNumber: db.prepare("SELECT repository FROM session_prs WHERE session_id = ? AND number = ?"),
    upsertBranch: db.prepare(
      `INSERT INTO session_branches (session_id, branch, first_pushed_at) VALUES (@session_id, @branch, @at)
       ON CONFLICT(session_id, branch) DO UPDATE SET
         first_pushed_at = CASE WHEN first_pushed_at IS NULL OR excluded.first_pushed_at < first_pushed_at
                                THEN excluded.first_pushed_at ELSE first_pushed_at END`,
    ),
    upsertSession: db.prepare(
      `INSERT INTO sessions (id, agent_id, source_id, project_id, slug, custom_title, ai_title, cli_version, entrypoint, git_branch, worktree, spawn_parent_id, workflow_run_id)
       VALUES (@id, @agent_id, @source_id, @project_id, @slug, @custom_title, @ai_title, @cli_version, @entrypoint, @git_branch, @worktree, @spawn_parent_id, @workflow_run_id)
       ON CONFLICT(id) DO UPDATE SET
         source_id = COALESCE(excluded.source_id, source_id),
         project_id = COALESCE(excluded.project_id, project_id),
         slug = COALESCE(excluded.slug, slug),
         -- a .versions/ copy is older than the mirror and is ingested after it, so it only fills a gap
         custom_title = CASE WHEN @is_version THEN COALESCE(custom_title, excluded.custom_title)
                             ELSE COALESCE(excluded.custom_title, custom_title) END,
         ai_title = COALESCE(excluded.ai_title, ai_title),
         cli_version = COALESCE(excluded.cli_version, cli_version),
         entrypoint = COALESCE(excluded.entrypoint, entrypoint),
         git_branch = COALESCE(excluded.git_branch, git_branch),
         worktree = COALESCE(excluded.worktree, worktree),
         spawn_parent_id = COALESCE(excluded.spawn_parent_id, spawn_parent_id),
         workflow_run_id = COALESCE(excluded.workflow_run_id, workflow_run_id)`,
    ),
  };
}

/**
 * Store the PRs and pushed branches one file recorded for its session (ADR-041). A ref that names
 * only a number (a `gitOperation` close or merge carries no URL) takes its repository from a ref in
 * this file with the same number, else from one already stored for the session. It is dropped when
 * neither exists or the number is ambiguous, rather than guessed.
 */
function writeGitRefs(
  stmts: IngestStatements,
  sessionId: string,
  prs: PrRef[],
  branches: { branch: string; at: string | null }[],
): void {
  const reposByNumber = new Map<number, Set<string>>();
  for (const p of prs) if (p.repository) (reposByNumber.get(p.number) ?? reposByNumber.set(p.number, new Set()).get(p.number)!).add(p.repository);
  for (const p of prs) {
    let repository = p.repository;
    if (!repository) {
      const local = reposByNumber.get(p.number);
      const known = local?.size ? [...local] : (stmts.prRepoByNumber.all(sessionId, p.number) as Array<{ repository: string }>).map((r) => r.repository);
      if (known.length !== 1) continue;
      repository = known[0];
    }
    stmts.upsertPr.run({
      session_id: sessionId,
      repository,
      number: p.number,
      url: p.url,
      at: p.at,
      opened_here: p.action === "created" ? 1 : 0,
    });
  }
  for (const b of branches) stmts.upsertBranch.run({ session_id: sessionId, branch: b.branch, at: b.at });
}

/**
 * Ingest one transcript file's lines in a single transaction: parse each line via the adapter,
 * insert events/token_usage/tool_calls (deduped by their keys), patch tool results, and upsert the
 * session + project metadata. `lines` is an iterable of newline-stripped lines — the caller chooses
 * whole-file read (small files) or a streaming reader (large files), so this engine never holds the
 * full file as one string. `meta` carries the disk stats recorded into ingest_state (tests pass
 * synthetic values). Derived tables (turns, linkage, aggregates) are rebuilt separately afterwards.
 */
export function ingestFile(
  db: DB,
  stmts: IngestStatements,
  adapter: SourceAdapter,
  file: SourceFile,
  lines: Iterable<string>,
  meta: { size: number; mtimeMs: number; hash: string },
  now: string,
  stats: IngestStats,
  opts: { provisionalTurns?: boolean } = {},
): void {
  const sessionMeta: Record<string, any> = {};
  let eventsInFile = 0;
  // `provisionalTurns` (--full, foreign keys off): insert each event with the turn its line order
  // implies, so rebuildTurns has to rewrite only where timestamps disagree (0.6% of real events).
  let turnSeq = -1;
  let firstCwd: string | null = null;
  // Lines this file repeats that another session already owns, by owner (ADR-038).
  const sharedWith = new Map<string, number>();
  const prRefs: PrRef[] = [];
  const pushedBranches: { branch: string; at: string | null }[] = [];

  const tx = transaction(db, () => {
    // Ensure the session row exists before any event references it (FK).
    stmts.insSessionStub.run(file.sessionId, adapter.agentId, file.sourceId);
    let seq = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        stats.malformed++;
        continue;
      }
      const parsed = adapter.parseLine(raw, file, seq++);
      if (parsed.meta) {
        if (parsed.meta.cwd && firstCwd === null) firstCwd = parsed.meta.cwd;
        Object.assign(sessionMeta, parsed.meta);
      }
      // A line's token_usage and tool_calls rows belong to the session that owns its event (ADR-038).
      // A line already stored (a re-read, a .versions/ copy, or history another session repeats)
      // adds none: its rows were written with the event, under the owner's session id.
      let inserted = false;
      let foreign = false; // the line is history another session owns
      if (parsed.event) {
        // raw_json is stored gzip-compressed (ADR-011); compress at this single write chokepoint so
        // adapters stay agent-agnostic and emit a plain string.
        let turnId = parsed.event.turn_id;
        if (opts.provisionalTurns) {
          if (isTurnStart(parsed.event)) turnSeq++;
          turnId = turnSeq < 0 ? null : `${file.sessionId}:${turnSeq}`;
        }
        const info = stmts.insEvent.run({ ...parsed.event, turn_id: turnId, raw_json: packRaw(parsed.event.raw_json) });
        if (info.changes > 0) {
          inserted = true;
          stats.newEvents++;
          eventsInFile++;
        } else {
          const owner = (stmts.eventOwner.get(parsed.event.uuid) as { session_id: string } | undefined)?.session_id;
          if (owner && owner !== file.sessionId) {
            foreign = true;
            sharedWith.set(owner, (sharedWith.get(owner) ?? 0) + 1);
          }
        }
      }
      // Git refs on a line another session owns are that session's history, not this one's (ADR-038).
      if (parsed.gitRefs && !foreign) {
        if (parsed.gitRefs.prs) prRefs.push(...parsed.gitRefs.prs);
        if (parsed.gitRefs.pushed_branches) pushedBranches.push(...parsed.gitRefs.pushed_branches);
      }
      if (inserted && parsed.tokenUsage) runNamed(stmts.insTokens, parsed.tokenUsage);
      if (inserted && parsed.toolCalls) for (const tc of parsed.toolCalls) runNamed(stmts.insTool, tc);
      if (parsed.toolResults)
        for (const tr of parsed.toolResults)
          stmts.patchTool.run({
            tool_use_id: tr.tool_use_id,
            status: tr.status ?? null,
            agent_type: tr.agent_type ?? null,
            spawned_session_id: tr.spawned_session_id ?? null,
            workflow_run_id: tr.workflow_run_id ?? null,
            workflow_name: tr.workflow_name ?? null,
            resolved_model: tr.resolved_model ?? null,
            total_duration_ms: tr.total_duration_ms ?? null,
            total_tokens: tr.total_tokens ?? null,
            total_tool_use_count: tr.total_tool_use_count ?? null,
            result_summary: tr.result_summary ?? null,
            permission_decision: tr.permission?.decision ?? null,
            permission_via: tr.permission?.via ?? null,
            permission_scope: tr.permission?.scope ?? null,
            permission_rule_source: tr.permission?.rule_source ?? null,
            permission_reason: tr.permission?.reason ?? null,
          });
    }

    // Persist session + project metadata (survives later skip runs).
    let project: string | null = null;
    if (sessionMeta.cwd) {
      const cwd = sessionCwd(firstCwd ?? sessionMeta.cwd, sessionMeta.cwd);
      project = projectId(adapter.agentId, cwd);
      stmts.upsertProject.run({
        id: project,
        agent_id: adapter.agentId,
        path: cwd,
        encoded_dir: file.encodedDir || null,
        now,
      });
    }
    stmts.upsertSession.run({
      id: file.sessionId,
      agent_id: adapter.agentId,
      source_id: file.sourceId,
      project_id: project,
      slug: sessionMeta.slug ?? null,
      custom_title: sessionMeta.custom_title ?? null,
      is_version: file.isVersion ? 1 : 0,
      ai_title: sessionMeta.ai_title ?? null,
      cli_version: sessionMeta.cli_version ?? null,
      entrypoint: sessionMeta.entrypoint ?? null,
      git_branch: sessionMeta.git_branch ?? null,
      // The last cwd, not the one the project is keyed on: a session that started at the repo root
      // and moved into a worktree still ran there (ADR-043).
      worktree: sessionMeta.cwd ? (worktreeOf(sessionMeta.cwd)?.name ?? null) : null,
      spawn_parent_id: file.parentSessionId ?? null,
      workflow_run_id: file.workflowRunId ?? null,
    });

    for (const [origin, n] of sharedWith) {
      stmts.upsertContinuation.run({ session_id: file.sessionId, origin_session_id: origin, evidence: "shared-history", shared_events: n });
    }
    if (sessionMeta.continued_in_session_id && sessionMeta.continued_in_session_id !== file.sessionId) {
      stmts.upsertContinuation.run({ session_id: sessionMeta.continued_in_session_id, origin_session_id: file.sessionId, evidence: "pointer", shared_events: 0 });
    }
    writeGitRefs(stmts, file.sessionId, prRefs, pushedBranches);

    stmts.setState.run({
      file_path: file.path,
      size: meta.size,
      mtime_ms: Math.trunc(meta.mtimeMs),
      sha256: meta.hash,
      events_ingested: eventsInFile,
      ingested_at: now,
    });
  });
  tx();
}
