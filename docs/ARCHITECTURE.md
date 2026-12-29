# Architecture

What the pieces are, how data flows, and how ingest scales. Commands and settings are in the
[usage guide](USAGE.md) and the [ingest runbook](INGEST-RUNBOOK.md); the reasons behind each choice
are in the [ADRs](decisions/).

## 1. Context

Agent Lens turns the session traces that coding agents (today, Claude Code) write and later prune
into a durable store you browse locally. It is a local-only (ADR-005) pipeline of three stages: a
simple **collector**, a rerunnable **ingest** parser, and a read-only **browse** server. The archive
is the source of truth, and the database can always be rebuilt from it (ADR-001).

```mermaid
flowchart LR
  subgraph Sources["Agent config dirs (per account)"]
    CC["~/.claude/projects/**.jsonl<br/>(deleted after cleanupPeriodDays, default 30)"]
  end
  CC -->|"Stage 1 · agent-lens collect<br/>append-verify + .versions (Node)"| AR[("data/archive/&lt;label&gt;/")]
  AR -->|"Stage 2 · agent-lens ingest (+ classify)<br/>dedupe by uuid, derive"| DB[("data/agent-lens.db<br/>SQLite + FTS5")]
  DB -->|"Stage 3 · agent-lens serve (read-only)"| WEB["Web UI · search · dashboards<br/>127.0.0.1"]
```

## 2. Containers

```mermaid
flowchart TB
  subgraph repo["agent-lens (pnpm monorepo)"]
    CONTRACTS["packages/contracts<br/>pure types, zero runtime<br/>DB rows · API responses"]
    TFORMAT["packages/transcript-format<br/>node-free, zero deps<br/>command / task-notification / agent-message tags"]
    CORE["packages/core<br/>schema (DDL) · types · pricing · markdown<br/>raw_json codec (packRaw/unpackRaw)"]
    INGEST["packages/ingest<br/>parser + engine · ClaudeCodeAdapter<br/>heuristic classifier"]
    SERVER["packages/server<br/>Fastify read-only API"]
    WEB["packages/web<br/>Vite + React SPA (light/dark)"]
    CLI["packages/cli<br/>bundled `agent-lens` binary (tsup)"]
  end
  ARCHIVE[("data/archive/")]
  DB[("data/agent-lens.db (WAL)")]
  SCHED["OS scheduler<br/>systemd / launchd / schtasks"]

  CONTRACTS --> CORE
  CONTRACTS --> SERVER
  CONTRACTS --> WEB
  TFORMAT --> INGEST
  TFORMAT --> SERVER
  TFORMAT --> WEB
  CORE --> INGEST
  CORE --> SERVER
  CORE --> CLI
  INGEST --> CLI
  SERVER --> CLI
  SCHED -->|"agent-lens collect --then-ingest"| ARCHIVE
  ARCHIVE --> INGEST
  INGEST -->|"writes"| DB
  DB -->|"reads (readOnly, query_only)"| SERVER
  SERVER --> WEB
```

`contracts` holds the types that cross package boundaries: DB rows that mirror the DDL (ADR-024) and
the HTTP responses (ADR-026). It has no runtime code and no `node:` imports, so the browser bundle
shares the exact shapes the server sends. `core` re-exports the row types for `ingest`, `server`,
and `cli`; `web` imports `contracts` directly.

`core` owns the schema and the agent-agnostic runtime: the collector, paths, pricing, and service
install. A new agent is a new `SourceAdapter` in `ingest`, with no schema change (ADR-003, ADR-008).

**Concurrency.** SQLite runs in WAL mode (`PRAGMA journal_mode = WAL`). Ingest is the single writer (a
oneshot that opens, writes, closes); the server is a long-lived reader opened read-only
(`readOnly`, `query_only = ON`). WAL lets the reader and writer coexist. Each ingest run, `--full`
included, is one write transaction, so the server keeps reading the previous state until the run
commits and never sees a half-rebuilt store; a run that fails rolls back whole.

## 3. Ingest runtime (Stage 2)

Ingest discovers transcript files, skips the unchanged ones cheaply, writes events idempotently, then
rebuilds only the derived rows that could have changed. The archive is re-read, never mutated.

```mermaid
flowchart TD
  START(["agent-lens-ingest"]) --> FULL{"--full?"}
  FULL -->|yes| RESET["openRaw + resetSchema(bulk)<br/>(drop and recreate: the migration path;<br/>4 events indexes + FTS left out)"]
  FULL -->|no| OPEN["openDb (apply schema if absent)"]
  RESET --> DISC
  OPEN --> DISC["adapter.discover()<br/>mirror + .versions/*"]
  DISC --> LOOP["for each file"]
  LOOP --> STAT{"size + mtime ==<br/>ingest_state?"}
  STAT -->|yes| SKIP["skip (no read/hash)"] --> LOOP
  STAT -->|no| READ{"size > 8 MB?"}
  READ -->|no| WHOLE["readFileSync + hash"]
  READ -->|yes| STREAM["stream: chunked hash + lazy lines"]
  WHOLE --> HASHCHK
  STREAM --> HASHCHK{"hash == stored?"}
  HASHCHK -->|yes| REFRESH["refresh mtime, skip"] --> LOOP
  HASHCHK -->|no| INGEST["ingestFile: events / token_usage / tool_calls<br/>(ON CONFLICT dedupe) · raw_json gzipped<br/>upsert session + project · setState"]
  INGEST --> MARK["dirty.add(sessionId)"] --> LOOP
  LOOP --> REBUILD["rebuildDerived(dirty)<br/>expand linkage neighborhood → rebuild turns,<br/>turn_id, parent linkage, aggregates"]
  REBUILD --> BULK{"--full?"}
  BULK -->|yes| FINISH["finishBulkLoad<br/>build those indexes + FTS once"] --> CLASSIFY
  BULK -->|no| CLASSIFY["classify(expanded)<br/>category + complexity bands"]
  CLASSIFY --> DETECT["detect(expanded)<br/>security findings (rules over tool_calls)"]
  DETECT --> ERRCLS["classifyErrors(expanded)<br/>error_type on failed tool_calls"]
  ERRCLS --> REPORT(["report: files/skipped/new_events, totals, cost, findings"]) 
```

Key properties (full rationale in [ADR-010](decisions/ADR-010-incremental-scalable-ingest.md)):

- **Stat short-circuit.** A file with unchanged `size` and `mtime` is skipped without reading or
  hashing, so a run's I/O tracks what changed, not the size of the archive.
- **Idempotent writes.** Events are keyed by `uuid` with `ON CONFLICT DO NOTHING`; ingesting the mirror
  and all divergence backups deduplicates to the maximal history (ADR-001/002). A line's token and
  tool rows are written only by the session that stores its event, and a run ingests files oldest
  content first, so history a continued session repeats stays with its original (ADR-038).
- **Dirty-session rebuild.** Only the sessions touched this run, plus their linked subagents and
  parents (expanded to a fixpoint), get their turns, aggregates, linkage, classification, findings,
  and error types recomputed. `--full` rebuilds everything.
- **Streaming.** Files over 8 MB stream in 64 KB chunks with a boundary-safe `StringDecoder`, bounding
  memory; the streaming hash equals the whole-file hash so skip decisions are path-independent.

### Session → turn → event hierarchy

The store is event-grained (ADR-003): `session › turn › event`. A *turn* is one user prompt and the
assistant's answer, derived in `rebuildDerived`. A subagent session links back to the parent turn
that spawned it through the `Task` or `Agent` tool call's `spawned_session_id`. `raw_json` is stored
gzip-compressed (ADR-011) and decoded only when a line has to be re-derived. Reading a transcript
never touches it, because an event's `text` and `thinking` are their own columns (ADR-031).

```mermaid
erDiagram
  sessions ||--o{ turns : has
  sessions ||--o{ events : has
  turns ||--o{ events : groups
  events ||--o| token_usage : "usage"
  events ||--o{ tool_calls : "invokes"
  sessions ||--o| classifications : "category/complexity"
  tool_calls ||--o{ findings : "security findings"
  sessions }o--o| sessions : "parent (subagent linkage)"
  sessions ||--o{ session_prs : "PRs touched"
  sessions ||--o{ session_branches : "branches pushed"
```

## 4. Decisions index

| ADR | Topic |
|-----|-------|
| [001](decisions/ADR-001-two-stage-collection.md) | Two-stage collection: raw archive + re-runnable parser |
| [002](decisions/ADR-002-collection-mechanism.md) | Collection mechanism: rsync `--append-verify` + `.versions` |
| [003](decisions/ADR-003-data-model-and-store.md) | Agent-agnostic normalized model in SQLite + FTS5 |
| [004](decisions/ADR-004-heuristic-classification.md) | Heuristic (no-AI) category & complexity classification |
| [005](decisions/ADR-005-privacy-posture.md) | Local-only privacy posture |
| [006](decisions/ADR-006-stack.md) | Implementation stack (TypeScript/Node, SQLite, Vite+React) |
| [007](decisions/ADR-007-labeled-sources.md) | Labeled sources (multiple accounts) |
| [008](decisions/ADR-008-adapter-extensibility-seam.md) | Adapter extensibility seam |
| [009](decisions/ADR-009-retention-and-at-rest.md) | Retention window and at-rest stance |
| [010](decisions/ADR-010-incremental-scalable-ingest.md) | Incremental, volume-scalable ingest |
| [011](decisions/ADR-011-compressed-raw-json.md) | Compressed `raw_json` at rest (gzip BLOB) |
| [012](decisions/ADR-012-single-cli-distribution.md) | Single bundled `agent-lens` CLI (npm distribution) |
| [013](decisions/ADR-013-portable-collection-scheduling.md) | Portable Node collection + cross-platform scheduling |
| [014](decisions/ADR-014-unified-service-command.md) | Unified `agent-lens service` command (collector timer + server daemon) |
| [015](decisions/ADR-015-refresh-action-endpoint.md) | Scoped write-action endpoint: `POST /api/refresh` |
| [016](decisions/ADR-016-npm-release-and-versioning.md) | npm publishing + automated versioning (semantic-release) |
| [017](decisions/ADR-017-security-findings.md) | Retrospective security findings via a deterministic rule engine |
| [018](decisions/ADR-018-security-triage-store.md) | Security-finding triage in a separate writable store |
| [019](decisions/ADR-019-tool-error-observability.md) | Tool-error observability: `is_error` capture + a deterministic error taxonomy |
| [020](decisions/ADR-020-redacted-export.md) | Redacted, export-only session sharing |
| [021](decisions/ADR-021-fixed-data-layout.md) | The archive and triage store are fixed to the data dir |
| [022](decisions/ADR-022-file-modification-provenance.md) | File-modification provenance from tool calls (level 1) |
| [023](decisions/ADR-023-canonical-project-roots.md) | Canonical project roots |
| [024](decisions/ADR-024-shared-contract-types.md) | Shared contract types package (`@agent-lens/contracts`) |
| [025](decisions/ADR-025-web-data-fetching-convention.md) | One data-fetching and URL-state convention for the SPA |
| [026](decisions/ADR-026-api-response-contracts.md) | API response contracts live in the shared package |
| [027](decisions/ADR-027-runtime-diagnostics-surface.md) | Read-only diagnostics surface; runtime version resolution |
| [028](decisions/ADR-028-model-pricing.md) | Cost derived at read time; config-overridable price table; unpriced models flagged |
| [029](decisions/ADR-029-node-sqlite-driver.md) | SQLite via Node's built-in `node:sqlite`; no compiled dependencies |
| [030](decisions/ADR-030-in-session-search.md) | Find-in-session: client-side, highlight-and-navigate, reveals what the view hides |
| [031](decisions/ADR-031-transcript-text-is-stored.md) | Transcript text is stored, not re-derived on read (`events.thinking`; shared markup vocabulary) |
| [032](decisions/ADR-032-per-event-token-attribution.md) | Per-event token usage is attributed to the message that renders it, not the raw `token_usage` row |
| [033](decisions/ADR-033-time-analytics-bucketing.md) | Time analytics bucket token burn by event time, and the browser localizes the hours |
| [034](decisions/ADR-034-heatmap-metric.md) | The weekday × hour heatmap counts turns, not tokens, and encodes them as a continuous gradient |
| [035](decisions/ADR-035-dashboard-model-filter.md) | The dashboard's model filter narrows each aggregate at its own grain; an empty selection filters nothing |
| [036](decisions/ADR-036-dashboard-audit-endpoint.md) | Four audit tiles behind one endpoint, reporting observables rather than scoring efficiency |
| [037](decisions/ADR-037-canonical-model-key.md) | A model id groups and filters at its minor version; a dated snapshot and its alias are one model |
| [038](decisions/ADR-038-shared-session-history.md) | History shared between sessions has one owner, and the copy links to it |
| [039](decisions/ADR-039-otel-is-enrichment-not-source.md) | OpenTelemetry is an optional enrichment signal; the transcript archive stays the system of record |
| [040](decisions/ADR-040-tool-call-permission-decisions.md) | Each tool call records how it was approved, as an agent-agnostic channel; missing means not recorded |
| [041](decisions/ADR-041-session-pr-and-branch-links.md) | Sessions record the PRs and branches they touched, read from the transcript; keyed by repository and number |
| [042](decisions/ADR-042-cli-read-surface.md) | The CLI answers questions from the store through the server's queries; JSON is the API contract; the terminal browser is our own module |
| [043](decisions/ADR-043-worktree-sessions-fold-into-their-repository.md) | A session run in a git worktree belongs to the worktree's repository; the worktree is a chip on the session |
| [044](decisions/ADR-044-configured-project-folders.md) | A config key maps a folder to the project its sessions belong to, for separate clones |
| [045](decisions/ADR-045-effort-per-reply.md) | Each reply's effort setting is stored where its model is, and the dashboard filters by it the same way; missing is a selectable "unknown" |
