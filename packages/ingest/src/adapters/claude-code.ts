import { parseAgentMessage } from "@agent-lens/transcript-format";
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  ParsedLine,
  SourceAdapter,
  SourceFile,
  GitRefs,
  PermissionDecision,
  PermissionVia,
  PrRef,
  ToolCallRow,
  ToolResultPatch,
} from "@agent-lens/core";

/** The displayable halves of a message `content`, kept apart. Stored as two columns so nothing
 * downstream has to re-parse a transcript record to tell prose from reasoning — this adapter is the
 * only place that knows the record's shape (ADR-008). */
export interface RecordParts {
  text: string | null;
  thinking: string | null;
}

/** Split a message `content` (string or block array) into visible text and reasoning. */
function extractParts(content: unknown): RecordParts {
  if (content == null) return { text: null, thinking: null };
  if (typeof content === "string") return { text: content.trim() || null, thinking: null };
  if (!Array.isArray(content)) return { text: null, thinking: null };
  const texts: string[] = [];
  const thoughts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    else if (b.type === "thinking" && typeof b.thinking === "string") thoughts.push(b.thinking);
  }
  return { text: texts.join("\n").trim() || null, thinking: thoughts.join("\n").trim() || null };
}

/** Just the visible text — for the places that only ever carry prose (a queued prompt, a tool result). */
function flattenText(content: unknown): string | null {
  return extractParts(content).text;
}

/** Recover the text of a message the user typed while a turn was still running. Claude Code doesn't
 * log it as a `user` event; it appends an `attachment` whose `prompt` holds what was typed (a string,
 * or content blocks when something was pasted alongside it). Without this the words survive only in
 * raw_json — the transcript renders nothing for a body-less event, so the message just disappears.
 *
 * Scoped to `commandMode: "prompt"`, plus agent hand-backs written without a mode. The other mode,
 * "task-notification", is Claude Code queuing its own notice, and that one IS replayed afterwards as
 * a real user event — reading it here would show it twice. */
function queuedPromptText(attachment: unknown): string | null {
  if (!attachment || typeof attachment !== "object") return null;
  const a = attachment as Record<string, unknown>;
  if (a.type !== "queued_command") return null;
  // A few agent hand-backs carry no commandMode at all; they are still never replayed.
  const peer = (a.origin as Record<string, unknown> | undefined)?.kind === "peer";
  if (a.commandMode !== "prompt" && !(a.commandMode === undefined && peer)) return null;
  return flattenText(a.prompt);
}

/** A queued prompt that another agent sent — a subagent's hand-back, or a message between agents.
 * It rides the same queue as the user's own mid-turn messages, so it must not be labeled as the user
 * speaking. Recent builds say so in `origin.kind` ("human" for the user); older ones only in the
 * `<agent-message>` tag the prompt starts with. */
function queuedFromAgent(attachment: unknown, text: string): boolean {
  const origin = (attachment as Record<string, any> | null)?.origin;
  if (origin && typeof origin === "object" && typeof origin.kind === "string") return origin.kind !== "human";
  return parseAgentMessage(text) != null;
}

/** Compact projection of a tool result for the transcript view. Preserves line structure — so console
 * output (build logs, git output, …) renders as lines instead of one run-on line — while staying
 * bounded: trailing per-line whitespace and runs of blank lines are trimmed, and the text is capped by
 * both line count and characters so a large result can't be dumped wholesale into the DB. Internal
 * spacing is kept intact so column-aligned output survives. The full untruncated output, when big
 * enough, is spilled by Claude Code to tool-results/<name>.txt and surfaced separately (full_result). */
const RESULT_SUMMARY_MAX_LINES = 40;
const RESULT_SUMMARY_MAX_CHARS = 2000;
function summarizeResult(content: unknown): string | null {
  let s: string | null = null;
  if (typeof content === "string") s = content;
  else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const b = block as Record<string, unknown>;
      if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
    s = parts.join("\n");
  } else if (content != null) {
    s = JSON.stringify(content);
  }
  if (!s) return null;
  // Normalize newlines, drop trailing per-line whitespace, and collapse 3+ blank lines — but keep
  // internal spacing and single blank lines so the structure reads like the original console output.
  s = s.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!s) return null;
  let truncated = false;
  const lines = s.split("\n");
  if (lines.length > RESULT_SUMMARY_MAX_LINES) {
    s = lines.slice(0, RESULT_SUMMARY_MAX_LINES).join("\n");
    truncated = true;
  }
  if (s.length > RESULT_SUMMARY_MAX_CHARS) {
    s = s.slice(0, RESULT_SUMMARY_MAX_CHARS);
    const nl = s.lastIndexOf("\n");
    if (nl > RESULT_SUMMARY_MAX_CHARS - 200) s = s.slice(0, nl); // prefer a clean line boundary
    truncated = true;
  }
  s = s.trimEnd();
  return (truncated ? s + "\n… (truncated)" : s) || null;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Normalize a result line's `permissionDecision` (ADR-040). Claude Code's `source`/`reasonType` codes
 * map onto the agent-agnostic `via` set; the finer detail is kept verbatim. Defensive by design: the
 * format is internal to Claude Code, so only string values are read, an unknown code maps to `other`,
 * and anything that is not a clear accept/reject records nothing rather than a guess.
 */
export function parsePermissionDecision(v: unknown): PermissionDecision | null {
  if (!v || typeof v !== "object") return null;
  const p = v as Record<string, unknown>;
  const decision = asString(p.decision);
  if (decision !== "accept" && decision !== "reject") return null;
  const source = asString(p.source);
  const reasonType = asString(p.reasonType);
  const via: PermissionVia =
    source === "user_temporary" || source === "user_reject"
      ? "user"
      : source === "hook" || reasonType === "hook"
        ? "hook"
        : reasonType === "classifier"
          ? "classifier"
          : reasonType === "mode"
            ? "mode"
            : reasonType === "rule" || reasonType === "subcommandResults"
              ? "rule"
              : reasonType === "safetyCheck"
                ? "safety_check"
                : "other";
  return {
    decision,
    via,
    scope: asString(p.grantScope),
    rule_source: asString(p.ruleSource),
    reason: asString(p.reasonCode) ?? asString(p.classifierCategory) ?? asString(p.circuitBreaker),
  };
}

/** `owner/repo` and number from a GitHub pull URL or a GitLab merge-request URL (any host, so GitHub
 * Enterprise and self-hosted GitLab work too). Null for anything that is not an http(s) PR URL — the
 * URL is rendered as a link, so nothing else may pass. */
export function parsePrUrl(v: unknown): { url: string; repository: string; number: number } | null {
  const s = asString(v);
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const m = /^\/(.+?)\/(?:pull|-\/merge_requests)\/(\d+)\/?$/.exec(u.pathname);
  if (!m) return null;
  return { url: s, repository: decodeURIComponent(m[1]), number: Number(m[2]) };
}

function asPrNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

/** A PR reference from its parts. The URL wins for repository and number when it parses, since
 * the two come from the same record. Null when there is no usable number. */
function prRef(number: unknown, url: unknown, repository: unknown, action: unknown, at: string | null): PrRef | null {
  const fromUrl = parsePrUrl(url);
  const n = fromUrl?.number ?? asPrNumber(number);
  if (n == null) return null;
  return {
    repository: fromUrl?.repository ?? asString(repository),
    number: n,
    url: fromUrl?.url ?? null,
    action: asString(action),
    at,
  };
}

/**
 * Git activity on a line (ADR-041): a `pr-link` record, or the `gitOperation` Claude Code attaches to
 * a Bash result (a push's branch, a PR it created or changed). Null when there is none.
 */
export function parseGitRefs(r: Record<string, any>): GitRefs | null {
  const at = asString(r.timestamp);
  const prs: PrRef[] = [];
  const pushed: { branch: string; at: string | null }[] = [];
  if (r.type === "pr-link") {
    const ref = prRef(r.prNumber, r.prUrl, r.prRepository, null, at);
    if (ref) prs.push(ref);
  }
  const op = r.toolUseResult?.gitOperation;
  if (op && typeof op === "object") {
    if (op.pr && typeof op.pr === "object") {
      const ref = prRef(op.pr.number, op.pr.url, null, op.pr.action, at);
      if (ref) prs.push(ref);
    }
    const branch = op.push && typeof op.push === "object" ? asString(op.push.branch) : null;
    if (branch) pushed.push({ branch, at });
  }
  if (!prs.length && !pushed.length) return null;
  return { ...(prs.length ? { prs } : {}), ...(pushed.length ? { pushed_branches: pushed } : {}) };
}

function asInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0;
}

/**
 * Derive the parent session id for a subagent transcript from its on-disk path. Claude Code nests
 * subagent transcripts under the spawning session's directory:
 *   Task/Agent:  <...>/projects/<enc>/<PARENT_SESSION_ID>/subagents/agent-<id>.jsonl
 *   Workflow:    <...>/projects/<enc>/<PARENT_SESSION_ID>/subagents/workflows/wf_<runId>/agent-<id>.jsonl
 * In both layouts the parent session id is the path segment immediately before `subagents/`. This is
 * the deterministic, redaction-surviving link (the Workflow tool emits no toolUseResult.agentId, so
 * the tool_calls.spawned_session_id path never fires for workflow fan-out). Returns null for a main
 * session (no `subagents/` segment).
 */
export function parentSessionFromPath(path: string): string | null {
  const parts = path.split("/");
  const i = parts.indexOf("subagents");
  return i > 0 ? parts[i - 1] : null;
}

/**
 * For a Workflow-tool subagent, the run id from its path. Workflow fan-out nests under
 * `…/subagents/workflows/<runId>/agent-<id>.jsonl`, so the run id is the segment after `workflows/`
 * (e.g. `wf_ab787f1c-ff7`). Returns null for Task/Agent subagents (no `workflows/` segment) and main
 * sessions. The same id appears in the launching Workflow tool_call's result (toolUseResult.runId),
 * which is how a run's agents group and link back to the turn that started them.
 */
export function workflowRunFromPath(path: string): string | null {
  const parts = path.split("/");
  const i = parts.indexOf("workflows");
  return i >= 0 && i + 1 < parts.length ? parts[i + 1] : null;
}

function recurseJsonl(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) recurseJsonl(p, out);
    else if (e.isFile() && transcriptSessionId(e.name)) out.push(p);
  }
}

/** A transcript file name → the session it belongs to. Claude Code writes `<session>.jsonl`, and
 * sets a previous transcript aside instead of overwriting it as `<session>.orphaned-<ts>-<suffix>.jsonl`
 * or `<session>.jsonl.superseded-<ts>`. A set-aside file is earlier history of the same session, so it
 * is ingested like a `.versions/` snapshot. Null for a file that is not a transcript. */
const SET_ASIDE = /^(.+?)(?:\.orphaned-[^/]*\.jsonl|\.jsonl\.superseded-[^/]*)$/;
export function transcriptSessionId(name: string): { sessionId: string; setAside: boolean } | null {
  const m = SET_ASIDE.exec(name);
  if (m) return { sessionId: m[1], setAside: true };
  return name.endsWith(".jsonl") ? { sessionId: name.slice(0, -".jsonl".length), setAside: false } : null;
}

export class ClaudeCodeAdapter implements SourceAdapter {
  agentId = "claude-code";
  agentName = "Claude Code CLI";

  discover(sourceArchiveDir: string, sourceId: string): SourceFile[] {
    const files: SourceFile[] = [];
    const archiveRoot = sourceArchiveDir;

    const addFrom = (projectsDir: string, isVersion: boolean) => {
      const found: string[] = [];
      recurseJsonl(projectsDir, found);
      for (const path of found) {
        // <...>/projects/<encodedDir>/<sessionId>.jsonl (or a set-aside form of it)
        const parts = path.split("/");
        const { sessionId, setAside } = transcriptSessionId(basename(path))!;
        const encodedDir = parts[parts.length - 2] ?? "";
        files.push({
          path,
          sessionId,
          encodedDir,
          isVersion: isVersion || setAside,
          sourceId,
          parentSessionId: parentSessionFromPath(path),
          workflowRunId: workflowRunFromPath(path),
        });
      }
    };

    addFrom(join(archiveRoot, "projects"), false);

    // .versions/<ts>/projects/<encodedDir>/<sessionId>.jsonl
    const versionsRoot = join(archiveRoot, ".versions");
    try {
      for (const ts of readdirSync(versionsRoot, { withFileTypes: true })) {
        if (ts.isDirectory()) addFrom(join(versionsRoot, ts.name, "projects"), true);
      }
    } catch {
      /* no versions yet */
    }
    return files;
  }

  parseLine(raw: unknown, file: SourceFile, seq: number): ParsedLine {
    if (!raw || typeof raw !== "object") return {};
    const r = raw as Record<string, any>;

    // Session-level metadata from the common envelope + pointer lines.
    const meta: ParsedLine["meta"] = {};
    if (asString(r.cwd)) meta.cwd = r.cwd;
    if (asString(r.slug)) meta.slug = r.slug;
    if (asString(r.version)) meta.cli_version = r.version;
    if (asString(r.entrypoint)) meta.entrypoint = r.entrypoint;
    if (asString(r.gitBranch)) meta.git_branch = r.gitBranch;
    if (typeof r.isSidechain === "boolean") meta.is_sidechain = r.isSidechain;
    if (r.type === "custom-title" && asString(r.customTitle)) meta.custom_title = r.customTitle;
    if (r.type === "ai-title" && asString(r.aiTitle)) meta.ai_title = r.aiTitle;
    if (r.type === "continued-in" && asString(r.continuedInSessionId)) meta.continued_in_session_id = r.continuedInSessionId;

    const gitRefs = parseGitRefs(r);

    // Lines without a uuid (pointer/meta lines, `pr-link`) contribute metadata and git refs only.
    if (!asString(r.uuid)) return gitRefs ? { meta, gitRefs } : { meta };

    const message = (r.message ?? {}) as Record<string, any>;
    const queued = queuedPromptText(r.attachment);
    const parts = extractParts(message.content);
    const text = parts.text ?? queued;

    // What the reply ran at (ADR-045). Some lines carry only `perTurnEffort`; where both exist they agree.
    const effort = r.type === "assistant" ? asString(r.effort) ?? asString(r.perTurnEffort) : null;

    const result: ParsedLine = {
      meta,
      ...(gitRefs ? { gitRefs } : {}),
      event: {
        uuid: r.uuid,
        session_id: file.sessionId,
        turn_id: null,
        parent_uuid: asString(r.parentUuid),
        seq,
        type: asString(r.type) ?? "unknown",
        // A recovered queued prompt has no `message` to take a role from. When the user typed it, it
        // *is* the user speaking — without this the transcript labels their own words as a generic
        // attachment. A subagent's hand-back rides the same queue and must not be.
        role: asString(message.role) ?? (queued && !queuedFromAgent(r.attachment, queued) ? "user" : null),
        timestamp: asString(r.timestamp),
        model: asString(message.model),
        effort,
        is_sidechain: r.isSidechain ? 1 : 0,
        is_meta: r.isMeta ? 1 : 0,
        text,
        thinking: parts.thinking,
        raw_json: JSON.stringify(raw),
        source_file: file.path,
      },
    };

    // Token usage at the assistant-message grain.
    const usage = message.usage as Record<string, any> | undefined;
    if (usage) {
      result.tokenUsage = {
        event_uuid: r.uuid,
        session_id: file.sessionId,
        turn_id: null,
        message_id: asString(message.id),
        model: asString(message.model),
        effort,
        input_tokens: asInt(usage.input_tokens),
        output_tokens: asInt(usage.output_tokens),
        cache_creation_input_tokens: asInt(usage.cache_creation_input_tokens),
        cache_read_input_tokens: asInt(usage.cache_read_input_tokens),
        service_tier: asString(usage.service_tier),
      };
    }

    // Tool calls (tool_use blocks) and tool results (tool_result blocks + toolUseResult).
    const content = message.content;
    if (Array.isArray(content)) {
      const toolCalls: ToolCallRow[] = [];
      const toolResults: ToolResultPatch[] = [];
      const tur = r.toolUseResult as Record<string, any> | undefined;

      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, any>;

        if (b.type === "tool_use" && asString(b.id)) {
          const name = asString(b.name) ?? "unknown";
          const input = b.input ?? {};
          toolCalls.push({
            id: b.id,
            event_uuid: r.uuid,
            session_id: file.sessionId,
            turn_id: null,
            tool_name: name,
            caller: asString(b.caller),
            skill_name: name === "Skill" ? asString(input.skill) ?? asString(input.command) : null,
            skill_id: null, // content-addressed skill version; linked in rebuildDerived from the injected body
            agent_type:
              name === "Task" || name === "Agent" ? asString(input.subagent_type) : null,
            spawned_session_id: null, // patched in once the tool_result carries toolUseResult.agentId
            workflow_run_id: null, // patched in from the Workflow tool_result's runId
            workflow_name: name === "Workflow" ? asString(input.name) : null, // refined from the result
            resolved_model: null,
            status: null,
            total_duration_ms: null,
            total_tokens: null,
            total_tool_use_count: null,
            input_json: JSON.stringify(input),
            result_summary: null,
          });
        } else if (b.type === "tool_result" && asString(b.tool_use_id)) {
          // AskUserQuestion's result is structured (which option the user picked per question, plus any
          // free-text notes) and lives on toolUseResult, not in the block content. Capture it verbatim
          // as JSON so the UI can render the Q&A with the selection marked — the generic 280-char prose
          // summary would truncate multi-question prompts and drop the notes entirely. The questions +
          // options themselves are already in the tool_use input_json, so only answers/annotations are
          // stored here.
          const isAskUser = tur && tur.questions && tur.answers && typeof tur.answers === "object";
          toolResults.push({
            tool_use_id: b.tool_use_id,
            result_summary: isAskUser
              ? JSON.stringify({ answers: tur!.answers, annotations: tur!.annotations ?? {} })
              : summarizeResult(b.content),
            // Tool failure is signalled by `is_error` on the tool_result block itself — NOT by
            // toolUseResult.status (whose values are task/lifecycle states like completed/pending/
            // async_launched and never "error"). Map is_error → status="error" so the error roll-ups,
            // the transcript `tool-err` styling, and detect.ts's failed-attempt de-escalation all fire.
            // Non-error results fall back to the toolUseResult lifecycle status when present.
            status: b.is_error === true ? "error" : tur ? asString(tur.status) : null,
            // Line-level, not block-level: a line that carries one carries exactly one tool_result.
            permission: parsePermissionDecision(r.permissionDecision),
            ...(tur
              ? {
                  agent_type: asString(tur.agentType),
                  // Deterministic link: a Task/Agent subagent's transcript is keyed off its agentId
                  // ('agent-'||agentId is the session id assigned by discover()'s filename stem).
                  spawned_session_id: asString(tur.agentId) ? `agent-${tur.agentId}` : null,
                  // Workflow fan-out: the result carries the run id (wf_<id>) + workflow name; this is
                  // how a run's subagents (nested under subagents/workflows/<runId>/) link to this turn.
                  workflow_run_id: asString(tur.runId),
                  workflow_name: asString(tur.workflowName),
                  resolved_model: asString(tur.resolvedModel),
                  total_duration_ms: typeof tur.totalDurationMs === "number" ? tur.totalDurationMs : null,
                  total_tokens: typeof tur.totalTokens === "number" ? tur.totalTokens : null,
                  total_tool_use_count:
                    typeof tur.totalToolUseCount === "number" ? tur.totalToolUseCount : null,
                }
              : {}),
          });
        }
      }
      if (toolCalls.length) result.toolCalls = toolCalls;
      if (toolResults.length) result.toolResults = toolResults;
    }

    return result;
  }
}
