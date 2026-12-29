/**
 * Agent Lens — metric-preserving transcript redactor (validation Layer 4).
 *
 * Produces a privacy-safe corpus that is realistic enough to validate the whole compute pipeline
 * end-to-end, by an explicit contract:
 *
 *   PRESERVE (so metrics are identical to the raw input): uuid, parentUuid, type, timestamp,
 *   isSidechain, isMeta, agentId (opaque hex, drives subagent linkage), message.{role,id,model,
 *   usage,stop_reason}, toolUseResult numeric/linkage fields, permissionDecision codes, PR numbers
 *   and actions (repository and branch pseudonymized, URLs dropped — ADR-041), tool_use
 *   {id,name}, and — crucially — the *line count* of Edit/Write payloads + the *distinctness &
 *   extension* of file paths (these feed the LoC / files complexity sub-scores).
 *
 *   REDACT (deny-by-default): all message text/thinking, tool_result content, cwd & file paths
 *   (pseudonymized, usernames stripped), slug/aiTitle/gitBranch, and any other free text. Stable
 *   irreversible pseudonyms keep joins/counts intact (same input → same pseudonym).
 *
 * Token accounting, cost, durations, counts, subagent linkage, and the complexity *score* are
 * therefore identical between raw and redacted. The classifier *category* is text-derived and is
 * NOT preserved (validated separately by golden fixtures) — callers must exclude it from oracle
 * equality checks.
 *
 * HARD RULES (docs/VALIDATION.md, redaction oracle): never emit data from the agent-lens project
 * itself; scrub project names, paths, users, hosts, secrets. The CLI filters agent-lens sessions
 * and runs a final leak-scan before writing.
 */
import { createHash, randomBytes } from "node:crypto";
import { parseSkillInjection } from "./pipeline.js";
import { maskDynamic, maskKnownValues, mergeSlots, type Slot } from "./skillslots.js";
import { countLines } from "./lines.js";

const PLACEHOLDER = "[redacted]";

/** The permissionDecision keys the corpus keeps (ADR-040), and the only value shape it accepts: a
 * short code with no spaces, slashes or other text-bearing characters, so the object can never carry
 * a command, a path or prose even if Claude Code starts writing one there. */
const PERMISSION_KEYS = ["decision", "source", "reasonType", "ruleSource", "grantScope", "reasonCode", "classifierCategory", "circuitBreaker"];
const PERMISSION_CODE = /^[A-Za-z0-9_:+.-]{1,80}$/;

/** The parts of a Bash result's `gitOperation` the corpus keeps (ADR-041): a PR's number and action
 * code, and a pushed branch's pseudonym. URLs, commit hashes and everything else are dropped. */
function gitOperationCodes(v: unknown, branch: (b: string) => string): Record<string, unknown> | null {
  if (!v || typeof v !== "object") return null;
  const op = v as Record<string, any>;
  const out: Record<string, unknown> = {};
  if (op.pr && typeof op.pr === "object" && typeof op.pr.number === "number") {
    out.pr = { number: op.pr.number, ...(typeof op.pr.action === "string" && PERMISSION_CODE.test(op.pr.action) ? { action: op.pr.action } : {}) };
  }
  if (op.push && typeof op.push === "object" && typeof op.push.branch === "string") out.push = { branch: branch(op.push.branch) };
  return Object.keys(out).length ? out : null;
}

function permissionCodes(pd: Record<string, unknown>): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const k of PERMISSION_KEYS) {
    const v = pd[k];
    if (typeof v === "string" && PERMISSION_CODE.test(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** A dummy string whose countLines() == n (so LoC sub-scores are preserved). */
function dummyLines(n: number): string {
  return n <= 0 ? "" : Array(n).fill("x").join("\n");
}

export class Redactor {
  private cache = new Map<string, string>();
  /** Dynamic-injection slots seen so far, per skill name — later firings are masked with them too. */
  private skillSlots = new Map<string, Slot[]>();
  /** Per-firing values the harness may substitute into the next skill body (see maskKnownValues). */
  private lastSkillArgs: string | null = null;
  private sessionId: string | null = null;
  constructor(private salt: string = randomBytes(8).toString("hex")) {}

  private hash(s: string, n = 6): string {
    return createHash("sha256").update(this.salt).update(s).digest("hex").slice(0, n);
  }
  private stable(kind: string, s: string): string {
    const key = `${kind}:${s}`;
    let v = this.cache.get(key);
    if (!v) {
      v = `${kind}-${this.hash(key)}`;
      this.cache.set(key, v);
    }
    return v;
  }

  /** Pseudonymize a path: strip the user's home, pseudonymize each segment, keep depth + extension. */
  path(p: unknown): string | null {
    if (typeof p !== "string" || !p) return typeof p === "string" ? p : null;
    const abs = p.startsWith("/");
    const segs = p.split("/").filter(Boolean);
    const out: string[] = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      // Drop the "<user>" right after a home root so usernames never survive.
      if ((segs[i - 1] === "home" || segs[i - 1] === "Users") && i >= 1) {
        out.push("user");
        continue;
      }
      if (seg === "home" || seg === "Users") {
        out.push(seg);
        continue;
      }
      const last = i === segs.length - 1;
      const dot = last ? seg.lastIndexOf(".") : -1;
      if (dot > 0) out.push(`file-${this.hash(seg)}${seg.slice(dot)}`); // keep extension
      else out.push(this.stable("dir", seg));
    }
    return (abs ? "/" : "") + out.join("/");
  }

  /** Pseudonymize a free-form identifier (slug, label, branch). */
  ident(kind: string, s: unknown): string {
    return typeof s === "string" && s ? this.stable(kind, s) : `${kind}-none`;
  }

  /** Replace free text with a placeholder, PRESERVING emptiness (turn detection depends on it). */
  private text(s: unknown): string {
    return typeof s === "string" && s.length > 0 ? PLACEHOLDER : "";
  }

  /**
   * Preserve a skill-body injection ("Base directory for this skill: …\n\n<SKILL.md body>\n\nARGUMENTS:…")
   * instead of redacting it — the body is the only real skill content and drives version tracking.
   * We strip the per-call args block, replace the home-path base-dir line with a non-leaking
   * `/skills/<name>` (keeping the skill-name tail so ingest still links it), keep the body verbatim,
   * and fail closed: if the result trips the leak scan, return null so the caller fully redacts it.
   * Args, skill dir and session id substituted into the body, and dynamic-injection output
   * (skillslots.ts), are the user's data, so they are masked too.
   * Returns null when `s` is not a skill injection.
   */
  private skillText(s: unknown): string | null {
    if (typeof s !== "string") return null;
    const inj = parseSkillInjection(s);
    if (!inj) return null;
    const nameTail = (inj.baseDir ?? "").split("/").filter(Boolean).pop() ?? "";
    const body = maskKnownValues(inj.body, { args: this.lastSkillArgs ?? inj.args, baseDir: inj.baseDir, sessionId: this.sessionId });
    const slots = mergeSlots(this.skillSlots.get(nameTail) ?? [], body);
    this.skillSlots.set(nameTail, slots);
    const rebuilt = `Base directory for this skill: /skills/${nameTail}\n\n${maskDynamic(body, slots)}\n`;
    return findLeak(rebuilt) ? null : rebuilt;
  }

  private toolInput(name: string, input: unknown): Record<string, unknown> {
    if (!input || typeof input !== "object") return {};
    const inp = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    // Skill name (skill_name metric); only the Skill tool's command is non-sensitive enough to keep.
    if (typeof inp.skill === "string") out.skill = inp.skill;
    if (name === "Skill" && typeof inp.command === "string") out.command = inp.command;
    if (name === "Skill") this.lastSkillArgs = typeof inp.args === "string" ? inp.args : null;
    // Subagent type (agent_type metric).
    if ((name === "Task" || name === "Agent") && typeof inp.subagent_type === "string") out.subagent_type = inp.subagent_type;
    // LoC-bearing payloads: keep line counts + a pseudonymized path with its extension.
    if (name === "Write") {
      out.file_path = this.path(inp.file_path);
      out.content = dummyLines(countLines(inp.content));
    } else if (name === "Edit") {
      out.file_path = this.path(inp.file_path);
      out.old_string = dummyLines(countLines(inp.old_string));
      out.new_string = dummyLines(countLines(inp.new_string));
    }
    return out;
  }

  private block(b: unknown): unknown {
    if (!b || typeof b !== "object") return b;
    const blk = b as Record<string, unknown>;
    switch (blk.type) {
      case "text":
        return { type: "text", text: this.skillText(blk.text) ?? this.text(blk.text) };
      case "thinking":
        return { type: "thinking", thinking: this.text(blk.thinking) };
      case "tool_use":
        return { type: "tool_use", id: blk.id, name: blk.name, input: this.toolInput(String(blk.name), blk.input), ...(blk.caller ? { caller: blk.caller } : {}) };
      case "tool_result":
        return { type: "tool_result", tool_use_id: blk.tool_use_id, content: PLACEHOLDER, ...(blk.is_error ? { is_error: true } : {}) };
      default:
        return { type: blk.type };
    }
  }

  private message(m: unknown): unknown {
    if (!m || typeof m !== "object") return m;
    const msg = m as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of ["role", "id", "model", "type", "usage", "stop_reason", "stop_sequence"]) if (k in msg) out[k] = msg[k];
    if (typeof msg.content === "string") out.content = this.skillText(msg.content) ?? this.text(msg.content);
    else if (Array.isArray(msg.content)) out.content = msg.content.map((b: unknown) => this.block(b));
    return out;
  }

  /** Redact one parsed transcript line (object). */
  line(r: unknown): unknown {
    if (!r || typeof r !== "object") return r;
    const rec = r as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    if (typeof rec.sessionId === "string") this.sessionId = rec.sessionId;
    // Structural / metric-bearing scalars kept verbatim.
    for (const k of ["uuid", "parentUuid", "type", "timestamp", "isSidechain", "isMeta", "agentId", "userType", "version"]) if (k in rec) out[k] = rec[k];
    for (const k of ["effort", "perTurnEffort"]) if (typeof rec[k] === "string") out[k] = rec[k];
    if (typeof rec.cwd === "string") out.cwd = this.path(rec.cwd);
    if (typeof rec.gitBranch === "string") out.gitBranch = this.ident("branch", rec.gitBranch);
    if (typeof rec.slug === "string") out.slug = this.ident("slug", rec.slug);
    if (rec.type === "custom-title") out.customTitle = "Redacted name";
    if (rec.type === "ai-title") out.aiTitle = "Redacted session";
    // PR links (ADR-041): the number survives, the repository is pseudonymized, the URL is dropped
    // (the leak scan rejects any URL, and the repository comes from the pseudonym instead).
    if (rec.type === "pr-link") {
      if (typeof rec.prNumber === "number") out.prNumber = rec.prNumber;
      if (typeof rec.prRepository === "string") out.prRepository = this.ident("repo", rec.prRepository);
    }
    if (rec.toolUseResult && typeof rec.toolUseResult === "object") {
      const t = rec.toolUseResult as Record<string, unknown>;
      const tu: Record<string, unknown> = {};
      for (const k of ["status", "agentType", "agentId", "resolvedModel", "totalDurationMs", "totalTokens", "totalToolUseCount"]) if (k in t) tu[k] = t[k];
      const op = gitOperationCodes(t.gitOperation, (b) => this.ident("branch", b));
      if (op) tu.gitOperation = op;
      out.toolUseResult = tu;
    }
    if (rec.permissionDecision && typeof rec.permissionDecision === "object") {
      const pd = permissionCodes(rec.permissionDecision as Record<string, unknown>);
      if (pd) out.permissionDecision = pd;
    }
    if ("message" in rec) out.message = this.message(rec.message);
    return out;
  }

  /** Redact a whole JSONL transcript (string in, string out). Malformed lines are dropped. */
  transcript(content: string): string {
    const lines: string[] = [];
    for (const raw of content.split("\n")) {
      if (!raw.trim()) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(raw);
      } catch {
        continue;
      }
      lines.push(JSON.stringify(this.line(obj)));
    }
    return lines.join("\n") + "\n";
  }
}

// Canonical Claude Code project-dir encoder now lives in core so collect + ingest agree exactly.
export { encodeProjectPath } from "@agent-lens/core";
// The fail-closed leak scan now lives in core (shared with the redacted-export sanitizer). Re-export
// so this module's consumers (redact-cli.ts, tests) keep their `./redact.js` import unchanged.
export { findLeak } from "@agent-lens/core";
import { findLeak } from "@agent-lens/core";

/** True if `encodedDir` is (or sits under) any excluded project path — used to keep data out of the corpus. */
export function isExcludedDir(encodedDir: string, excluded: string[]): boolean {
  return excluded.some((e) => encodedDir === e || encodedDir.startsWith(e + "-"));
}

/**
 * True if an archive file path belongs to an excluded project. Matches the `/projects/<encodedDir>/`
 * segment, so it catches both the main transcript AND its nested `<UUID>/subagents/agent-*.jsonl`.
 * `excluded` is the encoded-dir list (`encodeProjectPath` of each excluded path).
 */
export function isExcludedArchivePath(filePath: string, excluded: string[]): boolean {
  return excluded.some((e) => filePath.includes(`/projects/${e}/`));
}
