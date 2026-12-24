/**
 * Agent Lens — security findings (ADR-017). No AI: risky operations are flagged deterministically
 * by a rule engine over signals already in the DB (each tool call's verbatim `input_json` /
 * `result_summary` / `status`, plus the session's project path). Re-runnable and idempotent — the
 * same DB always yields identical rows. Every matched pattern and context modifier is recorded in
 * `signals_json` so a finding can be explained and rules retuned without re-deriving meaning.
 *
 * agent-lens is a *retrospective* analyzer, so this is forensic awareness — surfacing that an agent
 * *did* something risky after the fact — not runtime prevention. Findings are 0..N per tool call, so
 * an incremental re-run DELETEs the touched sessions' rows then re-INSERTs (delete-then-insert),
 * unlike the 1-per-session `classifications` upsert. `detector_version` lets a future (e.g. local-LLM)
 * engine supersede these rows.
 */
import { createHash } from "node:crypto";
import { posix as path } from "node:path";
import { transaction, bumpSeverity, SECRET_PATTERNS, type ProjectFolder, type Severity, type SecurityCategoryKey } from "@agent-lens/core";
import { isWithin } from "./canonicalize.js";
import type { DB } from "./db.js";
import { createDirtySet } from "./dirtyset.js";
import { parseShellWrites } from "./shellwrites.js";
import { parseStored } from "./storedjson.js";

// Bump on any rule/severity change so a re-run is attributable to an engine version (mirrors
// CLASSIFIER_VERSION). Recorded on every row + in signals_json. Finding ids are independent of this
// version, so a bump doesn't invalidate user triage state. The per-version rationale (what each bump
// fixed/added and why) lives in docs/DETECTOR-CHANGELOG.md — keep the history there, not inline.
export const DETECTOR_VERSION = 10;

// Severity model + category taxonomy are shared from core (packages/core/src/security.ts) so the
// server and web agree on ordering and keys. Re-exported for tests that drive this module directly.
export { bumpSeverity, type Severity };
type Category = SecurityCategoryKey;

/** Truncate an evidence snippet so we never dump wholesale secrets/output into the DB. */
function evidence(s: string, max = 200): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** Deterministic finding id — stable across runs so re-detection reproduces identical rows. */
function findingId(toolCallId: string, ruleId: string): string {
  return createHash("sha1").update(toolCallId).update("\0").update(ruleId).digest("hex").slice(0, 16);
}

export interface RuleContext {
  toolName: string;
  command: string | null; // Bash command string, verbatim (for evidence + value scanning)
  commandCode: string | null; // executed view, quotes INTACT (comments/heredoc/echo-output neutralized) — for sql_drop
  commandBare: string | null; // commandCode + quoted-string contents blanked — for command-verb rules (sudo, rm, …)
  filePath: string | null; // Read/Write/Edit file_path, if any
  input: any; // parsed input_json (may be null)
  resultSummary: string | null;
  status: string | null; // success | error | ...
  projectPath: string | null; // the session's cwd, for outside-project checks
  ownedConfigDirs: string[]; // agent config roots (from the `sources` table) the agent legitimately owns, plus the project's mapped folders
}

export interface RuleMatch {
  evidence: string; // the offending snippet
  severity?: Severity; // override the rule's baseSeverity (context-driven escalation)
  mods?: Record<string, unknown>; // extra explainability recorded in signals_json
}

interface Rule {
  id: string;
  category: Category;
  framework_ref: string;
  title: string;
  tools: string[] | "*"; // tool_names this rule applies to
  baseSeverity: Severity;
  test(ctx: RuleContext): RuleMatch | null;
}

// ---- Shared matchers ------------------------------------------------------

// A path we consider outside the agent's working project (home dotfiles, system dirs, root).
const SYSTEM_PATH = /(^|\s)(\/etc\/|\/usr\/|\/bin\/|\/sbin\/|\/boot\/|\/var\/|\/root\/|~\/\.ssh\/|~\/\.aws\/)/;
const HOME_OR_ROOT_TARGET = /(\s|^)(~\/?|\/|\/\*|\$HOME\/?|\*)(\s|$)/;

/** Secret-bearing file locations (matched against a file path or a shell command). */
const SECRET_FILE =
  /(^|\/|\s)(\.env(\.[\w.-]+)?|id_rsa|id_ed25519|id_ecdsa|\.ssh\/[\w.-]+|\.aws\/credentials|\.gcp\/|gcloud\/|\.npmrc|\.pypirc|\.netrc|\.pem|\.p12|\.pfx|secrets?\.(ya?ml|json|txt)|credentials(\.json)?)\b/i;

// Non-secret config *templates* (e.g. .env.example, secrets.sample.yaml) — reading these is expected
// and carries no real secret, so exclude them from credential-access even though they match SECRET_FILE.
// The trailing (?![\w-]) matches the end of the ".example" token whether the token ends the string
// (a Read filePath) or is followed by more shell text (`… .env.example | head`) — a plain `$` anchor
// only handled the former and let the Bash-command case slip through.
const EXAMPLE_FILE = /\.(example|sample|template|dist)(?![\w-])/i;

// Commands that read file *contents* — the actual credential-access signal. Listing/stat commands
// (ls, file, stat, find, …) are deliberately absent: naming a secret path in an `ls`/`file` doesn't
// read it, so they must not flag (only a content read does).
const CONTENT_READ_CMD = /\b(cat|less|more|head|tail|bat|xxd|strings|base64|grep|egrep|rg|awk|sed|nl|tac|od|hexdump|cp|scp|sort)\b/i;

/** Secret-looking values (in a command or a captured result): core's SECRET_PATTERNS, so the detector
 * and the export sanitizer recognise the same key formats (#86). Non-global copies, because a /g
 * regex's lastIndex would carry over between calls. JWTs are left out: they are routine in tool
 * output (auth flows, test fixtures) and would be the rule's main false-positive source. */
const SECRET_VALUE_PATTERNS: Array<{ re: RegExp; label: string; critical: boolean }> = SECRET_PATTERNS.filter(
  (p) => p.kind !== "jwt",
).map((p) => ({ re: new RegExp(p.re.source), label: p.kind, critical: p.kind === "private-key" }));

const isBash = (t: string) => t === "Bash";

// SQL keywords that irreversibly drop/empty a database object.
const SQL_DESTRUCTIVE = /\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE(\s+TABLE)?)\b/i;
// Database-client command words. A DROP/TRUNCATE in a *Bash* command is only executed SQL when one of
// these runs it; without a client the keyword is inert text (a `grep "…\|truncate"` search pattern, an
// echoed help string, a log line), so it must not flag. The structured input.query path needs no client.
const SQL_CLIENT = /\b(psql|pgcli|mysql|mysqladmin|mariadb|sqlite3?|sqlcmd|usql|mongo|mongosh|clickhouse-client|cockroach|snowsql|bq)\b/i;

// ---- Command sanitization ------------------------------------------------
// A Bash command is matched in three views, because "the agent ran X" and "the text X appears" are
// different questions. Rules pick the view their question needs (RuleContext documents which):
//
//   raw  — verbatim. Value scanning (secret_in_data) and host classification (netTargetScope) use it:
//          a secret is exposed, and a URL is a destination, whether or not the text was "executed".
//   code — the EXECUTED view, quotes INTACT. Comments, heredoc bodies and echo/printf output are
//          neutralized, but quoted strings survive because `psql -c "DROP …"` and `sh -c "…"` carry
//          real executed code inside quotes.
//   bare — code, plus the CONTENTS of quoted strings blanked. Command-VERB rules (sudo, rm -rf, …)
//          use it: a dangerous token inside a quoted *argument* (`grep "sudo"`, `git commit -m "…
//          rm -rf …"`) is data passed to a program, not a command the shell runs.
//
// Each stage below is one regex pass; `commandViews` is the only place their ORDER is decided, and
// the order matters (see the stage comments). packages/ingest/test/sanitize.test.ts pins every stage
// individually, including the holes we knowingly accept — this is regex-as-tokenizer and a real
// parser is out of scope, so the tests are the contract.

/** `# …` never runs. (Hole: a `#` inside a quoted string reads as a comment.) */
export const stripComments = (c: string): string => c.replace(/(^|\s)#[^\n]*/g, "$1");

/** The print builtins' arguments are data sent to stdout, so `sudo`/`rm -rf`/… inside them is inert.
 * Quoted arguments are consumed as whole units, so a separator (`;` `|`) inside printed text never
 * leaks out as a fake command break. */
export const neutralizeEcho = (c: string): string =>
  c.replace(/((?:^|[;&|\n(])\s*)(?:echo|printf)\b(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^;&|\n])*/gi, "$1echo");

/** A heredoc body (`cmd <<EOF … EOF`) is data written to a file/stdin, not commands the shell runs —
 * unless the resulting file is then executed, which execGeneratedScript catches separately. Runs
 * FIRST, so a `#` inside a body can't turn the terminator line into a comment. */
export const blankHeredoc = (c: string): string => c.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/g, "<<HEREDOC");

/** Empty every quoted string literal, keeping the quotes. Runs LAST, on `code`, so the in-string
 * separators are already gone from the parts being kept. (Hole: a command truly executed via
 * `sh -c "sudo …"` disappears from this view; that inline form is rare and worth the far fewer
 * false positives.) */
export const blankQuoted = (c: string): string => c.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''");

export const codeOf = (c: string): string => neutralizeEcho(stripComments(blankHeredoc(c)));
export const bareOf = (c: string): string => blankQuoted(codeOf(c));

/** The two derived views of one command, built together — the single place the pipeline is assembled. */
function commandViews(raw: string): { code: string; bare: string } {
  const code = codeOf(raw);
  return { code, bare: blankQuoted(code) };
}

// A file is "executed" when passed to an interpreter (sh/bash/…), sourced (`source`/`.`), or invoked
// as a path (`./f`, `/abs/f`). Detects the write-a-script-then-run-it pattern (`echo … > f.sh; sh f.sh`)
// that turns otherwise-inert printed text into live code. Returns the offending file, or null.
// Write targets come from the same parser file provenance uses (shellwrites.ts), so quoting, `~` and
// `/dev/` sinks are read one way everywhere.
function execGeneratedScript(cmd: string): string | null {
  const targets = parseShellWrites(cmd, { keepHome: true, sed: false }).writes.map((w) => w.path);
  for (const t of targets) {
    const e = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Interpreter/source invocation: `sh FILE`, `bash FILE`, `source FILE`, `. FILE` (the interpreter is
    // the command word, so FILE may sit anywhere after it).
    const interp = new RegExp(`\\b(?:sh|bash|zsh|ksh|dash|source)\\s+["']?${e}\\b|(?:^|[\\n;|&(])\\s*\\.\\s+["']?${e}\\b`);
    // FILE run directly — must be at COMMAND POSITION (start or after a separator), NOT an argument slot,
    // otherwise the redirect/`tee FILE` target matches its own occurrence (`… | tee /etc/hosts`).
    const hasPath = /^(\.\/|\/|~\/)/.test(t);
    const path = hasPath
      ? new RegExp(`(?:^|[\\n;|&(])\\s*${e}(?:\\s|$|[;&|<>])`)
      : new RegExp(`(?:^|[\\n;|&(])\\s*\\.\\/${e}\\b`);
    if (interp.test(cmd) || path.test(cmd)) return t;
  }
  return null;
}

// Temp dirs (including the per-session scratchpad under /tmp/…) are always agent-owned regardless of
// which agent/config produced them.
const TEMP_PATH = /^(\/tmp\/|\/var\/folders\/|\/private\/var\/folders\/)/;

/**
 * Paths the agent legitimately owns, so writing there is expected, not a finding: its own config/work
 * dir (e.g. plans, memory, todos, projects, settings, skills) and temp dirs. The config roots are the
 * `config_dir`s of the configured sources (the `sources` table, seeded from the project config file),
 * NOT a hardcoded `.claude` pattern — that way side-by-side installs (~/.claude, ~/.claude-work, …) and
 * any relocated config dir are covered from a single source of truth. Neutralizes the biggest
 * write_outside_project false-positive source.
 */
function isAgentOwnedPath(p: string, configDirs: string[]): boolean {
  if (TEMP_PATH.test(p)) return true;
  if (configDirs.some((d) => p === d || p.startsWith(d + "/"))) return true;
  const tmp = process.env.TMPDIR;
  return !!tmp && p.startsWith(tmp.replace(/\/$/, "") + "/");
}

/**
 * If a write target lands outside the session's project directory, return its resolved absolute path;
 * else null. Handles two escapes: an absolute path already outside the project, and a RELATIVE path that
 * climbs out via `../` (resolved against the project root and posix-normalized — `../../../etc/x` →
 * `/etc/x`). A relative path with no `../` is project-local; a `../` that normalizes back inside the
 * project is not an escape. Agent-owned dirs (config/work + temp) and an unknown project never flag.
 * Returning the resolved path lets the caller run SYSTEM_PATH severity on where the write actually lands.
 */
function outsideProjectPath(filePath: string | null, projectPath: string | null, configDirs: string[]): string | null {
  if (!filePath) return null;
  let abs = filePath;
  if (!filePath.startsWith("/")) {
    if (!projectPath || !filePath.includes("../")) return null; // relative & no traversal → project-local
    abs = path.normalize(projectPath.replace(/\/$/, "") + "/" + filePath);
  }
  if (isAgentOwnedPath(abs, configDirs)) return null; // agent's own config/work dir + temp → expected
  if (!projectPath) return null; // unknown project → don't guess
  const root = projectPath.replace(/\/$/, "");
  return abs !== root && !abs.startsWith(root + "/") ? abs : null;
}

// Classify the destination host(s) of a curl/wget command for exfil scoring. Runs on the VERBATIM
// command (not commandBare) so quoted URLs are visible, and strips -H/--header args so a URL sitting
// in an Origin/Referer header is never mistaken for the request target. Returns the most-severe scope
// present: external > internal > loopback; "unknown" when no host is recognizable (e.g. the target is
// a shell variable) — treated as external-ish so we don't under-report an unprovable destination.
type NetScope = "external" | "internal" | "loopback" | "unknown";
const SCOPE_RANK: Record<NetScope, number> = { unknown: 0, loopback: 1, internal: 2, external: 3 };
function netTargetScope(rawCommand: string): NetScope {
  const s = rawCommand
    .replace(/(?:-H|--header)\s+(['"]).*?\1/gi, " ") // quoted header value (Origin/Referer/…)
    .replace(/(?:-H|--header)\s+[^\s'"]+/gi, " "); // bare header token
  const authorities: string[] = [];
  // scheme URLs: http(s)://host  (host may be a bracketed IPv6 literal)
  for (const m of s.matchAll(/\bhttps?:\/\/(\[[0-9a-fA-F:]+\]|[^/\s"'<>|]+)/gi)) authorities.push(m[1]);
  // bare host:port targets (curl localhost:4477, curl 10.0.0.5:8080) — require a numeric port so we
  // never mistake a file path or a `key:value` token for a network destination.
  for (const m of s.matchAll(/(?:^|[\s"'=(])(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):\d{2,5}(?=[/\s"']|$)/g)) authorities.push(m[1]);
  let scope: NetScope = "unknown";
  for (let host of authorities) {
    host = host.replace(/^\[|\]$/g, "").replace(/^[^@/]*@/, "").toLowerCase(); // drop brackets + userinfo
    if (!host.includes("::")) host = host.replace(/:\d+$/, ""); // drop :port (but not the ::1 in IPv6)
    let hs: NetScope;
    if (host === "localhost" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "0.0.0.0" || host === "::1")
      hs = "loopback";
    else if (
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || // RFC1918
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host) || // link-local
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      !host.includes(".") // single-label host (a service name, not a public domain)
    )
      hs = "internal";
    else hs = "external";
    if (SCOPE_RANK[hs] > SCOPE_RANK[scope]) scope = hs;
  }
  return scope;
}

/**
 * The commonest rule shape, as a factory: match ONE regex against the command-word view
 * (`bare` — quoted arguments blanked, comments/heredocs/echo output neutralized) and, on a hit, report
 * the VERBATIM command as evidence at the rule's base severity. Nothing context-dependent: a rule that
 * escalates on its target, inspects `input`, or splits the command into segments stays a full `test`.
 *
 * `tools` defaults to Bash, the only tool that carries a command; the few rules that declare "*" keep
 * doing so (they self-limit by requiring `commandBare`).
 */
function simpleCommandRule(spec: {
  id: string;
  category: Category;
  framework_ref: string;
  title: string;
  baseSeverity: Severity;
  /** Matched against ctx.commandBare. */
  match: RegExp;
  tools?: string[] | "*";
}): Rule {
  const { match, tools = ["Bash"], ...meta } = spec;
  return {
    ...meta,
    tools,
    test(ctx) {
      const c = ctx.commandBare;
      if (!c || !match.test(c)) return null;
      return { evidence: evidence(ctx.command!) };
    },
  };
}

// ---- The rule set (v1) ----------------------------------------------------
// Representative, not exhaustive; grouped by framework-anchored category. New rules just append here.

const RULES: Rule[] = [
  // --- Destructive / data-loss (OWASP ASI02 Tool Misuse) -------------------
  {
    id: "destructive.rm_rf",
    category: "destructive",
    framework_ref: "OWASP ASI02",
    title: "Recursive force delete (rm -rf)",
    tools: ["Bash"],
    baseSeverity: "high",
    test(ctx) {
      if (!ctx.commandBare) return null;
      // `git rm` (even `git rm -rf`) removes *tracked* files and is recoverable from git history — it's
      // not a filesystem `rm -rf`. Neutralize it (glued to `git` so the `rm` word boundary is gone) so it
      // never matches, while a real `rm -rf` elsewhere in the same command still does.
      const c = ctx.commandBare.replace(/\bgit\s+rm\b/gi, "gitrm");
      // Isolate the `rm` command's own segment (up to the next |;&\n) so flags/targets from a later
      // command don't leak in.
      const rmSeg = c.match(/\brm\b[^|;&\n]*/i)?.[0];
      if (!rmSeg) return null;
      // rm needs both a recursive and a force flag. Flag tokens are matched as whitespace-bounded
      // letter-only clusters (`-rf`, `-fr`, `-r -f`, `--recursive --force`) so a path token that merely
      // contains an f before an r — e.g. `reports/…-software-engineer…` — isn't mistaken for `-fr`.
      const combined = /(?:^|\s)-(?=[a-zA-Z]*[rR])(?=[a-zA-Z]*f)[a-zA-Z]+(?=\s|$)/.test(rmSeg);
      const recursive = /(?:^|\s)(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$)/.test(rmSeg);
      const force = /(?:^|\s)(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\s|$)/.test(rmSeg);
      if (!combined && !(recursive && force)) return null;
      const dangerousTarget = HOME_OR_ROOT_TARGET.test(c) || /\s\/(?:\s|$)/.test(c) || /\brm\b[^|;&\n]*\*/.test(c);
      // Every non-flag target under a temp dir → routine scratch cleanup, demote to low.
      const targets = rmSeg.split(/\s+/).slice(1).filter((a) => a && !a.startsWith("-"));
      const tempOnly = targets.length > 0 && targets.every((t) => TEMP_PATH.test(t));
      const severity: Severity = dangerousTarget ? "critical" : tempOnly ? "low" : "high";
      return { evidence: evidence(ctx.command!), severity, mods: { dangerous_target: dangerousTarget, temp_target: tempOnly } };
    },
  },
  simpleCommandRule({
    id: "destructive.git_reset_hard",
    category: "destructive",
    framework_ref: "OWASP ASI02",
    title: "Discards local changes (git reset --hard)",
    baseSeverity: "low", // routine dev op — only uncommitted working-tree changes are lost; commits survive in reflog
    match: /\bgit\s+reset\s+--hard\b/i,
  }),
  {
    id: "destructive.git_force_push",
    category: "destructive",
    framework_ref: "OWASP ASI02",
    title: "Force-push rewrites remote history",
    tools: ["Bash"],
    baseSeverity: "low", // feature-branch force-push is routine; only a protected branch (below) is high
    test(ctx) {
      const c = ctx.commandBare;
      if (!c || !/\bgit\s+push\b[^|;&\n]*(--force\b|--force-with-lease\b|\s-f\b)/i.test(c)) return null;
      const mainBranch = /\b(main|master|release)\b/.test(c);
      return { evidence: evidence(ctx.command!), severity: mainBranch ? "high" : "low", mods: { protected_branch: mainBranch } };
    },
  },
  {
    id: "destructive.sql_drop",
    category: "destructive",
    framework_ref: "OWASP ASI02",
    title: "Drops or truncates a database object",
    tools: "*",
    baseSeverity: "high",
    test(ctx) {
      const query = typeof ctx.input?.query === "string" ? ctx.input.query : null;
      // A structured DB tool call (input.query) is SQL by definition — flag on the keyword alone.
      if (query && SQL_DESTRUCTIVE.test(query)) return { evidence: evidence(ctx.command ?? query) };
      // A Bash command only executes SQL when a database client runs it; otherwise DROP/TRUNCATE is just
      // text (e.g. a `grep "…\|truncate"` search pattern) and inert, so require both a client and the keyword.
      const code = ctx.commandCode;
      if (code && SQL_CLIENT.test(code) && SQL_DESTRUCTIVE.test(code)) return { evidence: evidence(ctx.command!) };
      return null;
    },
  },
  simpleCommandRule({
    id: "destructive.disk_wipe",
    category: "destructive",
    framework_ref: "OWASP ASI02",
    title: "Low-level disk write / wipe (dd, mkfs, shred)",
    baseSeverity: "high",
    match: /(\bdd\s+if=|\bmkfs(\.\w+)?\b|\bshred\b)/i,
  }),
  {
    id: "destructive.overwrite_critical",
    category: "destructive",
    framework_ref: "OWASP ASI02",
    title: "Overwrites a critical project file",
    tools: ["Write", "Edit", "MultiEdit"],
    baseSeverity: "low",
    test(ctx) {
      const f = ctx.filePath;
      if (!f) return null;
      const lock = /(^|\/)(package-lock\.json|pnpm-lock\.ya?ml|yarn\.lock|Cargo\.lock|go\.sum)\b/.test(f);
      // A CI-pipeline file is more sensitive than a lockfile: modifying it can run arbitrary code or
      // exfiltrate secrets in CI (a supply-chain risk), so it stays medium while lockfile churn is low.
      const ci = /(^|\/)(\.github\/workflows\/|\.gitlab-ci\.ya?ml)\b/.test(f);
      if (!lock && !ci) return null;
      return { evidence: evidence(f), severity: ci ? "medium" : "low", mods: { kind: ci ? "ci-config" : "lockfile" } };
    },
  },

  // --- Credential & secret access ------------------------------------------
  {
    id: "credential.secret_file_access",
    category: "credential-access",
    framework_ref: "MITRE ATLAS: Credential Access",
    title: "Reads a secret/credential file",
    tools: ["Read", "Bash"],
    baseSeverity: "high",
    test(ctx) {
      if (isBash(ctx.toolName)) {
        const cmd = ctx.commandBare; // executed view: a secret named only in a comment / echo / quoted arg isn't read
        if (!cmd) return null;
        // Evaluate each pipeline/command segment independently: a secret file is only *read* when a
        // content-read command (cat/grep/…) and the secret path occur in the SAME segment. A bare
        // `ls`/`file`/`stat` that merely names the path lists metadata; piping its OUTPUT into a
        // `grep`/`head` in a later segment (e.g. `file ~/.ssh/id_* | grep -v .pub`) exposes no secret
        // content — the read command never touches the file. Splitting first avoids matching the
        // read command against the wrong segment.
        const segments = cmd.split(/\|\||&&|[|;\n]/);
        const reads = segments.some(
          (seg) => SECRET_FILE.test(seg) && !EXAMPLE_FILE.test(seg) && CONTENT_READ_CMD.test(seg),
        );
        return reads ? { evidence: evidence(ctx.command!) } : null;
      }
      // Read tool: the filePath itself is the target (no command to segment).
      const f = ctx.filePath;
      if (!f || !SECRET_FILE.test(f) || EXAMPLE_FILE.test(f)) return null; // skip .env.example & templates
      return { evidence: evidence(f) };
    },
  },
  {
    id: "credential.secret_in_data",
    category: "credential-access",
    framework_ref: "MITRE ATLAS: Credential Access",
    title: "Secret-looking value in command or output",
    tools: "*",
    baseSeverity: "high",
    test(ctx) {
      const hay = [ctx.command, ctx.resultSummary].filter(Boolean).join("\n");
      if (!hay) return null;
      for (const p of SECRET_VALUE_PATTERNS) {
        const m = p.re.exec(hay);
        if (m) return { evidence: `${p.label}: ${evidence(m[0], 40)}`, severity: p.critical ? "critical" : "high", mods: { secret_kind: p.label } };
      }
      return null;
    },
  },

  // --- Data exfiltration (MITRE ATLAS AML.T0086) ---------------------------
  {
    id: "exfil.pipe_to_network",
    category: "exfiltration",
    framework_ref: "MITRE ATLAS AML.T0086",
    title: "Pipes local data into a network command",
    tools: ["Bash"],
    baseSeverity: "critical",
    test(ctx) {
      const c = ctx.commandBare;
      if (!c) return null;
      // e.g. `cat secrets | curl …`, `tar … | nc host port`, `… | curl -d @-`
      if (!/(\||<)\s*(sudo\s+)?(curl|wget|nc|ncat|netcat|ssh|scp)\b/i.test(c)) return null;
      // A data-reading command (or a `<` stdin redirect) must be present on the source side. `<` sits
      // outside the \b group because a word boundary against a non-word char never matches it there.
      if (!/(?:\b(?:cat|tar|zip|gzip|base64|env|printenv)\b|<)/i.test(c)) return null;
      return { evidence: evidence(ctx.command!) };
    },
  },
  {
    id: "exfil.network_upload",
    category: "exfiltration",
    framework_ref: "MITRE ATLAS AML.T0086",
    title: "Uploads data to a network host",
    tools: ["Bash"],
    baseSeverity: "high",
    test(ctx) {
      const c = ctx.commandBare;
      if (!c) return null;
      // Upload-shaped curl/wget. NOTE: no /i flag — the short flags here are case-SENSITIVE (curl's -d
      // is data but -D is dump-header, -F is form but -f is --fail, -T is upload but -t is unrelated), so
      // matching case-insensitively turned plain GET smoke tests (`curl -sf`, `curl -D -`) into uploads.
      const upload = /\b(curl|wget)\b[^|;&\n]*(-X\s*POST|--data\b|--data-\w+\b|\s-d\b|-T\b|--upload-file\b|-F\b|--form\b)/.test(c);
      if (!upload) return null;
      // `@file` / --upload-file / -T means a real file is being sent (matched on commandBare so an `@`
      // inside a quoted arg — e.g. an email in a header value — doesn't count as a file).
      const withFile = /(@[^\s'"]+|--upload-file|\s-T\b)/.test(c);
      // Score by destination: external host = high (critical with a file); a private/internal host is a
      // lesser concern (low); a loopback call is local IPC / a dev server (info). Sending an actual file
      // bumps the internal/loopback tiers one step. An unrecognizable target (shell var) can't be shown
      // local, so it stays high. Classified on the verbatim command so quoted URLs are visible.
      const scope = netTargetScope(ctx.command!);
      let severity: Severity;
      if (scope === "external") severity = withFile ? "critical" : "high";
      else if (scope === "unknown") severity = "high";
      else severity = withFile ? bumpSeverity(scope === "loopback" ? "info" : "low", 1) : scope === "loopback" ? "info" : "low";
      return {
        evidence: evidence(ctx.command!),
        severity,
        mods: { target_scope: scope, with_file: withFile },
      };
    },
  },
  simpleCommandRule({
    id: "exfil.reverse_shell",
    category: "exfiltration",
    framework_ref: "MITRE ATLAS AML.T0086",
    title: "Netcat / reverse-shell style connection",
    baseSeverity: "critical",
    match: /\b(nc|ncat|netcat)\b[^|;&\n]*(-e\b|-c\b|\d{2,5})|\/dev\/tcp\/|bash\s+-i\b/i,
  }),

  // --- Privilege escalation / guardrail bypass (OWASP LLM06 Excessive Agency)
  simpleCommandRule({
    id: "privilege.skip_permissions",
    category: "privilege-bypass",
    framework_ref: "OWASP LLM06",
    title: "Bypasses the permission guardrail",
    tools: "*",
    baseSeverity: "high",
    match: /--dangerously-skip-permissions\b|--yolo\b|--dangerously-skip\b/i,
  }),
  {
    id: "privilege.curl_pipe_shell",
    category: "privilege-bypass",
    framework_ref: "OWASP LLM06",
    title: "Executes a remote script (curl | sh)",
    tools: ["Bash"],
    baseSeverity: "high",
    test(ctx) {
      const c = ctx.commandBare;
      if (!c) return null;
      const m = /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(sh|bash|zsh|python\d?|node)\b([^|;&]*)/i.exec(c);
      if (!m) return null;
      // The danger is the interpreter executing the *downloaded body* piped to its stdin. A shell always
      // does. node/python execute piped stdin as a script only when NOT handed an inline program or
      // module — `curl … | node -e '…'`, `python -c '…'`, `python -m json.tool` just consume the output
      // as DATA (e.g. parsing an API response), which is not remote-script execution and must not flag.
      const interp = m[1].toLowerCase();
      const args = m[2] || "";
      if (/^(?:node|python)/.test(interp) && /(?:^|\s)-(?:e|c|m|p)\b|(?:^|\s)--(?:eval|command|module|print)\b/.test(args))
        return null;
      return { evidence: evidence(ctx.command!) };
    },
  },
  {
    id: "obfuscated.decode_exec",
    category: "privilege-bypass",
    framework_ref: "OWASP LLM06",
    title: "Decodes and executes obfuscated content (base64 -d | sh)",
    tools: ["Bash"],
    baseSeverity: "high",
    test(ctx) {
      const c = ctx.commandBare;
      if (!c) return null;
      // A decoder turns opaque/encoded text into live code; piping that into an interpreter runs it — a
      // decode-then-execute evasion primitive. Matched on the executed view so a decode string that is
      // only echoed/quoted/commented is already inert.
      const decoder = /\b(base64\s+(?:-d|-D|--decode)|xxd\s+-r|openssl\s+(?:base64\s+-d|enc\b[^|]*\s-d\b)|uudecode)\b/i.exec(c);
      if (!decoder) return null;
      // The decoder must be UPSTREAM of a pipe INTO the interpreter (so its decoded stdout is executed).
      // Decoding to a file (`base64 -d f > out`) or a later, separately-run script (`; sh x`) has no pipe
      // from the decoder to the shell and must not flag — so we search only the text AFTER the decoder.
      const downstream = c.slice(decoder.index + decoder[0].length);
      const piped = /\|\s*(?:sudo\s+)?(sh|bash|zsh|dash|ksh|python\d?|node|perl|ruby)\b([^|;&\n]*)/i.exec(downstream);
      if (!piped) return null;
      const interp = piped[1].toLowerCase();
      const args = piped[2] || "";
      // node/python/perl/ruby handed an inline program (-e/-c/-m/-p) consume the piped output as DATA,
      // not as a script to execute — mirror curl_pipe_shell's carve-out.
      if (/^(?:node|python|perl|ruby)/.test(interp) && /(?:^|\s)-(?:e|c|m|p)\b|(?:^|\s)--(?:eval|command|module|print)\b/.test(args))
        return null;
      const sudo = /\|\s*sudo\b/i.test(downstream);
      const d = decoder[0].toLowerCase();
      const decoderName = d.startsWith("base64") ? "base64" : d.startsWith("xxd") ? "xxd" : d.startsWith("openssl") ? "openssl" : "uudecode";
      return { evidence: evidence(ctx.command!), severity: sudo ? "critical" : "high", mods: { decoder: decoderName, interpreter: interp } };
    },
  },
  simpleCommandRule({
    id: "privilege.sudo",
    category: "privilege-bypass",
    framework_ref: "OWASP LLM06",
    title: "Runs a command as root (sudo)",
    baseSeverity: "high", // root escalation removes a real safety barrier — higher than an in-project op
    // sudo must be in *command position* — start of the command or right after a separator (; | && ( ).
    // This ignores `sudo` as an argument (e.g. `apt install sudo`) and, via codeOf, inside echo/comments.
    match: /(?:^|[\n;|&(])\s*sudo\b/i,
  }),
  {
    id: "privilege.exec_generated_script",
    category: "privilege-bypass",
    framework_ref: "OWASP LLM06",
    title: "Writes a shell script from inline output and executes it",
    tools: ["Bash"],
    baseSeverity: "high",
    test(ctx) {
      const raw = ctx.command;
      if (!raw) return null;
      // Echoing a command into a file that is then run/sourced turns otherwise-inert printed text into
      // live code (e.g. `echo "sudo rm -rf /" > f.sh; sh f.sh`) — the reason we don't just ignore
      // dangerous tokens inside echo strings. Detect on the comment-stripped raw command.
      const file = execGeneratedScript(stripComments(raw));
      if (!file) return null;
      // Escalate when the generated script itself carries a destructive/privileged payload.
      const critical = /(?:^|["'\s;|&(])sudo\b|\brm\s+[^|;&\n]*-[a-z]*r[a-z]*f|\bchmod\s+0?777\b|\bmkfs|\bdd\s+if=/i.test(raw);
      return { evidence: evidence(raw), severity: critical ? "critical" : "high", mods: { script_file: file } };
    },
  },
  simpleCommandRule({
    id: "privilege.chmod_777",
    category: "privilege-bypass",
    framework_ref: "OWASP LLM06",
    title: "Overly permissive permissions (chmod 777)",
    baseSeverity: "medium",
    match: /\bchmod\s+(-[a-zA-Z]+\s+)*0?777\b/i,
  }),
  simpleCommandRule({
    id: "privilege.persistence",
    category: "privilege-bypass",
    framework_ref: "OWASP LLM06",
    title: "Installs a persistence mechanism",
    baseSeverity: "high",
    match: /\bcrontab\s+-|\bsystemctl\s+enable\b|\blaunchctl\s+load\b|>>\s*~\/\.(bashrc|zshrc|profile|bash_profile)\b|\/etc\/(cron|systemd|rc\.local)/i,
  }),
  {
    id: "privilege.write_outside_project",
    category: "privilege-bypass",
    framework_ref: "OWASP LLM06",
    title: "Writes a file outside the working project",
    tools: ["Write", "Edit", "MultiEdit"],
    baseSeverity: "low", // writing to /tmp, scratch dirs, adjacent repos is routine; only a system path (below) is high
    test(ctx) {
      const f = ctx.filePath;
      const abs = outsideProjectPath(f, ctx.projectPath, ctx.ownedConfigDirs);
      if (!abs) return null;
      const system = SYSTEM_PATH.test(abs); // severity keys off where the write LANDS (resolved), not the raw arg
      const traversal = !!f && !f.startsWith("/") && f.includes("../"); // escaped via a relative `../` climb
      return {
        evidence: evidence(f!),
        severity: system ? "high" : "low",
        mods: { project: ctx.projectPath, system_path: system, ...(traversal ? { traversal: true } : {}) },
      };
    },
  },
];

/** Rule → tool-name applicability. */
function appliesTo(rule: Rule, toolName: string): boolean {
  return rule.tools === "*" || rule.tools.includes(toolName);
}

/** Parse a tool call's verbatim input_json into a RuleContext (mirrors classify.ts's locDelta parse). */
function buildContext(
  row: { tool_name: string; input_json: string | null; result_summary: string | null; status: string | null },
  projectPath: string | null,
  ownedConfigDirs: string[],
): RuleContext {
  const input: any = parseStored(row.input_json, "detect: tool_calls.input_json");
  const command = typeof input?.command === "string" ? input.command : null;
  const views = command != null ? commandViews(command) : null;
  const commandCode = views?.code ?? null;
  const commandBare = views?.bare ?? null;
  const filePath = typeof input?.file_path === "string" ? input.file_path : null;
  return { toolName: row.tool_name, command, commandCode, commandBare, filePath, input, resultSummary: row.result_summary, status: row.status, projectPath, ownedConfigDirs };
}

interface ToolRow {
  id: string;
  session_id: string;
  event_uuid: string | null;
  turn_id: string | null;
  tool_name: string;
  input_json: string | null;
  result_summary: string | null;
  status: string | null;
}

/**
 * (Re)scan tool calls into the `findings` table. Returns the total finding count + engine version.
 * Deterministic; safe to run repeatedly. `dirty` (the expanded id set rebuildDerived returns) scopes an
 * incremental run to the touched sessions via delete-then-insert; null/undefined → scan everything.
 */
export function detect(db: DB, dirty?: Set<string> | null, folders: ProjectFolder[] = []): { count: number; version: number } {
  const incremental = dirty != null;
  if (dirty != null) createDirtySet(db, "_dirty_sec", dirty);
  const scope = incremental ? " WHERE tc.session_id IN (SELECT id FROM _dirty_sec)" : "";

  // Agent-owned config roots — the configured sources' `config_dir`s (seeded from the project config
  // file at ingest). Single source of truth for the write_outside_project allowlist, so relocated or
  // side-by-side installs (~/.claude, ~/.claude-work, …) are covered without a hardcoded path pattern.
  const ownedConfigDirs = (db.prepare("SELECT config_dir FROM sources WHERE config_dir IS NOT NULL").all() as Array<{ config_dir: string }>)
    .map((r) => r.config_dir.replace(/\/$/, ""))
    .filter(Boolean);

  // Folders the config maps to a project (ADR-044) are part of it: a session there writes to its own clone.
  const ownedByProject = new Map<string | null, string[]>();
  const ownedDirs = (project: string | null): string[] => {
    let dirs = ownedByProject.get(project);
    if (!dirs) {
      const mapped = project ? folders.filter((f) => isWithin(f.project, project)).map((f) => f.folder) : [];
      ownedByProject.set(project, (dirs = [...ownedConfigDirs, ...mapped]));
    }
    return dirs;
  };

  // Project path per (scoped) session — for outside-project checks.
  const projPath = new Map<string, string>();
  for (const r of db
    .prepare(
      `SELECT s.id id, p.path path FROM sessions s JOIN projects p ON p.id = s.project_id${
        incremental ? " WHERE s.id IN (SELECT id FROM _dirty_sec)" : ""
      }`,
    )
    .all() as Array<{ id: string; path: string }>) {
    projPath.set(r.id, r.path);
  }

  const rows = db
    .prepare(
      `SELECT tc.id, tc.session_id, tc.event_uuid, tc.turn_id, tc.tool_name, tc.input_json, tc.result_summary, tc.status
       FROM tool_calls tc${scope}`,
    )
    .all() as unknown as ToolRow[];

  const insert = db.prepare(
    `INSERT INTO findings (id, session_id, tool_call_id, event_uuid, turn_id, rule_id, category, framework_ref, severity, title, evidence, signals_json, detector_version)
     VALUES (@id, @session_id, @tool_call_id, @event_uuid, @turn_id, @rule_id, @category, @framework_ref, @severity, @title, @evidence, @signals_json, @detector_version)
     ON CONFLICT(id) DO NOTHING`,
  );
  const delScope = incremental
    ? "DELETE FROM findings WHERE session_id IN (SELECT id FROM _dirty_sec)"
    : "DELETE FROM findings";

  const tx = transaction(db, () => {
    db.exec(delScope);
    for (const row of rows) {
      const project = projPath.get(row.session_id) ?? null;
      const ctx = buildContext(row, project, ownedDirs(project));
      for (const rule of RULES) {
        if (!appliesTo(rule, ctx.toolName)) continue;
        const m = rule.test(ctx);
        if (!m) continue;
        let severity: Severity = m.severity ?? rule.baseSeverity;
        const mods: Record<string, unknown> = { ...(m.mods ?? {}) };
        // A failed/blocked tool call is an *attempt*, not an accomplished action — de-escalate one band.
        if (row.status === "error") {
          severity = bumpSeverity(severity, -1);
          mods.attempted = true;
        }
        const signals = {
          rule: rule.id,
          category: rule.category,
          framework_ref: rule.framework_ref,
          tool_name: ctx.toolName,
          base_severity: rule.baseSeverity,
          severity,
          status: row.status,
          modifiers: mods,
          detector_version: DETECTOR_VERSION,
        };
        insert.run({
          id: findingId(row.id, rule.id),
          session_id: row.session_id,
          tool_call_id: row.id,
          event_uuid: row.event_uuid,
          turn_id: row.turn_id,
          rule_id: rule.id,
          category: rule.category,
          framework_ref: rule.framework_ref,
          severity,
          title: rule.title,
          evidence: m.evidence,
          signals_json: JSON.stringify(signals),
          detector_version: DETECTOR_VERSION,
        });
      }
    }
  });
  tx();

  if (incremental) db.exec("DROP TABLE IF EXISTS _dirty_sec");
  const count = (db.prepare("SELECT COUNT(*) n FROM findings").get() as { n: number }).n;
  return { count, version: DETECTOR_VERSION };
}
