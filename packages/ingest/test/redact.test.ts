/**
 * Redactor (validation Layer 4) — proves the central contract WITHOUT touching real data:
 *   (1) redaction is metric-preserving — ingest the RAW transcripts and the REDACTED transcripts
 *       into two DBs and assert every numeric/structural metric is identical (the "oracle"). The
 *       text-derived classifier *category* is deliberately excluded.
 *   (2) redaction is leak-free — known PII (emails, home paths, URLs) is present in the raw bytes
 *       and absent from the redacted bytes (findLeak proves the scan is meaningful).
 *
 * Imports the BUILT dist so it exercises exactly what ships.
 */
import { describe, it, expect, beforeAll } from "vitest";
import type { SourceFile } from "@agent-lens/core";
import { costForUsage } from "@agent-lens/core";
import { openDb } from "../dist/db.js";
import { prepareStatements, ingestFile, rebuildDerived, newStats } from "../dist/pipeline.js";
import { classify } from "../dist/classify.js";
import { ClaudeCodeAdapter } from "../dist/adapters/claude-code.js";
import { Redactor, findLeak } from "../dist/redact.js";
import { DYNAMIC_PLACEHOLDER } from "../dist/skillslots.js";
import { jsonl } from "./helpers/seed.js";

const SOURCE = "test";
const AGENT = "claude-code";
const T = (n: number) => `2026-01-01T00:0${n}:00.000Z`;

// A main session (PII-laden) that spawns an Explore subagent, plus the subagent transcript.
const RAW: Array<{ id: string; content: string }> = [
  {
    id: "sess-A",
    content: jsonl(
      { uuid: "u1", type: "user", timestamp: T(1), cwd: "/home/alice/projects/secret-app", gitBranch: "feature/acme-launch", version: "1.2.3", message: { role: "user", content: "Fix the login bug; ping alice@acme.com or see https://acme.com/internal" } },
      { uuid: "u2", type: "assistant", timestamp: T(2), message: { role: "assistant", model: "claude-opus-4-8", content: [{ type: "text", text: "On it, alice." }, { type: "tool_use", id: "tu_skill", name: "Skill", input: { skill: "tdd-workflow" } }], usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 10, cache_read_input_tokens: 500 } } },
      { uuid: "u3", type: "user", timestamp: T(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_skill", content: "loaded /home/alice/.claude" }] } },
      { uuid: "u4", type: "assistant", timestamp: T(4), message: { role: "assistant", model: "claude-opus-4-8", content: [{ type: "tool_use", id: "tu_w", name: "Write", input: { file_path: "/home/alice/projects/secret-app/src/main.ts", content: "const a=1\nconst b=2\nconst c=3" } }], usage: { input_tokens: 80, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 100 } } },
      { uuid: "u5", type: "assistant", timestamp: T(5), message: { role: "assistant", model: "claude-opus-4-8", content: [{ type: "tool_use", id: "tu_e", name: "Edit", input: { file_path: "/home/alice/projects/secret-app/src/main.ts", old_string: "old\nlines", new_string: "new\nfresh\nlines" } }], usage: { input_tokens: 50, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
      { uuid: "u6", type: "assistant", timestamp: T(6), message: { role: "assistant", model: "claude-opus-4-8", content: [{ type: "tool_use", id: "tu_a", name: "Agent", input: { subagent_type: "Explore", prompt: "look around alice's repo" } }], usage: { input_tokens: 40, output_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
      { uuid: "u7", type: "user", timestamp: T(7), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_a", content: "done" }] }, toolUseResult: { status: "completed", agentId: "beef01", agentType: "Explore", totalTokens: 1234, totalDurationMs: 5000, totalToolUseCount: 3 } },
      { uuid: "u8", type: "assistant", timestamp: T(8), message: { role: "assistant", model: "claude-opus-4-8", content: [{ type: "text", text: "Done." }], usage: { input_tokens: 30, output_tokens: 15, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
    ),
  },
  {
    id: "agent-beef01",
    content: jsonl(
      { uuid: "s1", type: "user", timestamp: T(4), isSidechain: true, agentId: "beef01", message: { role: "user", content: "look around alice's repo at /home/alice" } },
      { uuid: "s2", type: "assistant", timestamp: T(5), isSidechain: true, agentId: "beef01", message: { role: "assistant", model: "claude-haiku-4-5-20251001", content: [{ type: "text", text: "found modules" }], usage: { input_tokens: 200, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
    ),
  },
];

function sf(id: string): SourceFile {
  return { path: `/fixtures/${id}.jsonl`, sessionId: id, encodedDir: "-fixtures", isVersion: false, sourceId: SOURCE };
}

/** Ingest a set of {id, content} transcripts into a fresh in-memory DB and derive everything. */
function ingestAll(set: Array<{ id: string; content: string }>) {
  const db = openDb(":memory:");
  const stmts = prepareStatements(db);
  stmts.insAgent.run(AGENT, "Claude Code CLI");
  stmts.insSource.run({ id: SOURCE, label: SOURCE, agent_id: AGENT, config_dir: null });
  const adapter = new ClaudeCodeAdapter();
  const stats = newStats();
  for (const f of set) ingestFile(db, stmts, adapter, sf(f.id), f.content.split("\n"), { size: f.content.length, mtimeMs: 0, hash: f.id }, "2026-01-01T00:00:00.000Z", stats);
  rebuildDerived(db);
  classify(db);
  return db;
}

/** The metric fingerprint that MUST match between raw and redacted ingests. */
function metrics(db: ReturnType<typeof openDb>) {
  const one = (sql: string) => db.prepare(sql).get() as any;
  const tok = one("SELECT COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(cache_creation_input_tokens),0) cw, COALESCE(SUM(cache_read_input_tokens),0) cr FROM token_usage");
  let cost = 0;
  for (const r of db.prepare("SELECT model, input_tokens i, output_tokens o, cache_creation_input_tokens cw, cache_read_input_tokens cr FROM token_usage").all() as any[])
    cost += costForUsage(r.model, { input_tokens: r.i, output_tokens: r.o, cache_creation_input_tokens: r.cw, cache_read_input_tokens: r.cr });
  return {
    sessions: one("SELECT COUNT(*) n FROM sessions").n,
    turns: one("SELECT COUNT(*) n FROM turns").n,
    events: one("SELECT COUNT(*) n FROM events").n,
    tool_calls: one("SELECT COUNT(*) n FROM tool_calls").n,
    tokens: tok,
    cost: Number(cost.toFixed(6)),
    linkage: db.prepare("SELECT id, is_sidechain, parent_session_id, parent_turn_id FROM sessions ORDER BY id").all(),
    complexity: db.prepare("SELECT target_id, complexity_score, complexity_band FROM classifications ORDER BY target_id").all(),
  };
}

describe("redactor — metric-preserving oracle (raw vs redacted)", () => {
  let rawM: any, redM: any;
  beforeAll(() => {
    const red = new Redactor("fixed-test-salt");
    const REDACTED = RAW.map((f) => ({ id: f.id, content: red.transcript(f.content) }));
    rawM = metrics(ingestAll(RAW));
    redM = metrics(ingestAll(REDACTED));
  });

  it("token totals and derived cost are identical", () => {
    expect(redM.tokens).toEqual(rawM.tokens);
    expect(redM.cost).toBe(rawM.cost);
  });

  it("session/turn/event/tool_call counts are identical", () => {
    expect(redM.sessions).toBe(rawM.sessions);
    expect(redM.turns).toBe(rawM.turns);
    expect(redM.events).toBe(rawM.events);
    expect(redM.tool_calls).toBe(rawM.tool_calls);
  });

  it("subagent linkage is identical (agentId preserved → spawned_session_id resolves)", () => {
    expect(redM.linkage).toEqual(rawM.linkage);
    const sub = redM.linkage.find((s: any) => s.id === "agent-beef01");
    expect(sub.is_sidechain).toBe(1);
    expect(sub.parent_session_id).toBe("sess-A");
  });

  it("complexity scores are identical (LoC line-counts + file distinctness preserved)", () => {
    expect(redM.complexity).toEqual(rawM.complexity);
  });
});

describe("redactor — leak-free output", () => {
  it("the raw bytes DO leak (so the scan is meaningful), the redacted bytes do NOT", () => {
    const red = new Redactor("fixed-test-salt");
    const redacted = RAW.map((f) => red.transcript(f.content)).join("\n");
    const raw = RAW.map((f) => f.content).join("\n");
    expect(findLeak(raw)).not.toBeNull(); // email + home path + url present in raw
    expect(findLeak(redacted)).toBeNull(); // nothing survives redaction
  });

  it("preserves file extensions while pseudonymizing the path + stripping the username", () => {
    const red = new Redactor("fixed-test-salt");
    const out = red.transcript(RAW[0]!.content);
    expect(out).toContain(".ts"); // extension kept (feeds doc/ops structural signals)
    expect(out).not.toContain("alice"); // username gone
    expect(out).not.toContain("secret-app"); // project name gone
  });

  it("findLeak flags each entity class", () => {
    expect(findLeak("reach me at bob@example.org")!.name).toBe("email");
    expect(findLeak("/home/bob/x")!.name).toBe("home-path-with-user");
    expect(findLeak("/home/user/x")).toBeNull(); // the pseudonym is allowed
  });
});

describe("redactor — preserves skill bodies (the real skill content)", () => {
  const body = "# Demo Skill\n\nDo the thing. No secrets here.";
  const out = new Redactor("fixed-test-salt").transcript(
    jsonl({
      uuid: "x1", type: "user", isMeta: true, timestamp: T(1),
      message: { role: "user", content: `Base directory for this skill: /home/alice/.claude/skills/demo-skill\n\n${body}\n\nARGUMENTS: alice@acme.com secret task` },
    }),
  );

  it("keeps the body but strips the home-path base-dir line + per-call ARGUMENTS, and is leak-free", () => {
    expect(out).toContain("Demo Skill"); // body preserved (drives version tracking)
    expect(out).toContain("Base directory for this skill: /skills/demo-skill"); // name tail kept for linkage
    expect(out).not.toContain("alice"); // home/user scrubbed
    expect(out).not.toContain("ARGUMENTS"); // per-call args dropped
    expect(out).not.toContain("acme.com"); // arg-borne PII dropped
    expect(findLeak(out)).toBeNull();
  });

  it("falls back to full redaction when the body itself would leak", () => {
    const leaky = jsonl({
      uuid: "x2", type: "user", isMeta: true, timestamp: T(1),
      message: { role: "user", content: "Base directory for this skill: /home/x/.claude/skills/leaky\n\n# Leaky\n\nSee https://internal.example.com/x\n\nARGUMENTS: y" },
    });
    const o = new Redactor("s").transcript(leaky);
    expect(o).toContain("[redacted]"); // URL in body → not preserved
    expect(findLeak(o)).toBeNull();
  });
});

describe("redactor — drops dynamic-injection output from skill bodies", () => {
  const EMPTY = "(Bash completed with no output)";
  const firing = (uuid: string, output: string) =>
    jsonl({
      uuid, type: "user", isMeta: true, timestamp: T(1),
      message: { role: "user", content: `Base directory for this skill: /home/alice/.claude/skills/git-workflow\n\n# Git Workflow\n\nCurrently staged:\n\n${output}\n\nIf empty, run git diff.\n\nARGUMENTS: go` },
    });

  it("masks the empty-output marker to the placeholder", () => {
    const o = new Redactor("s").transcript(firing("d1", EMPTY));
    expect(o).not.toContain(EMPTY);
    expect(o).toContain(DYNAMIC_PLACEHOLDER);
  });

  it("masks real command output once the slot has been seen in an earlier firing", () => {
    const red = new Redactor("s");
    red.transcript(firing("d1", EMPTY));
    const o = red.transcript(firing("d2", " evals/secret-plan.mjs | 57 +++++++--"));
    expect(o).not.toContain("secret-plan");
    expect(o).toContain(DYNAMIC_PLACEHOLDER);
  });
});

describe("redactor — drops the user's arguments from skill bodies", () => {
  it("drops a ## User Request section", () => {
    const o = new Redactor("s").transcript(
      jsonl({
        uuid: "r1", type: "user", isMeta: true, timestamp: T(1),
        message: { role: "user", content: "Base directory for this skill: /home/alice/.claude/skills/dataviz\n\n# Dataviz\n\nBody.\n\n\n## User Request\n\nchart the quarterly churn numbers" },
      }),
    );
    expect(o).toContain("Dataviz");
    expect(o).not.toContain("churn");
  });

  it("masks args the harness substituted inline, using the preceding Skill call", () => {
    const o = new Redactor("s").transcript(
      jsonl(
        { uuid: "r1", type: "assistant", timestamp: T(1), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Skill", input: { skill: "demo", args: "chart the quarterly churn numbers" } }] } },
        { uuid: "r2", type: "user", isMeta: true, timestamp: T(2), message: { role: "user", content: "Base directory for this skill: /home/alice/.claude/skills/demo\n\n# Demo\n\nTask: chart the quarterly churn numbers" } },
      ),
    );
    expect(o).toContain("Task: $ARGUMENTS");
    expect(o).not.toContain("churn");
  });
});

describe("redactor — permission decisions (ADR-040)", () => {
  const line = (pd: unknown) => new Redactor("fixed-test-salt").line({ uuid: "u1", type: "user", permissionDecision: pd }) as any;

  it("keeps the known keys when every value is a closed code", () => {
    const pd = { decision: "accept", source: "user_temporary", reasonType: "rule", ruleSource: "userSettings", grantScope: "once", reasonCode: "subcommands:bashMiss:no-rule-match+rule:userSettings" };
    expect(line(pd).permissionDecision).toEqual(pd);
  });

  it("drops unknown keys and any value that is not a short code", () => {
    const out = line({ decision: "reject", source: "hook", reasonCode: "blocked: rm -rf /home/alice/secret", note: "free text", grantScope: 3 });
    expect(out.permissionDecision).toEqual({ decision: "reject", source: "hook" });
  });

  it("emits nothing for a missing or malformed object", () => {
    expect(line(undefined)).not.toHaveProperty("permissionDecision");
    expect(line("accept")).not.toHaveProperty("permissionDecision");
  });
});

describe("redactor — PR and branch links (ADR-041)", () => {
  const r = () => new Redactor("fixed-test-salt");
  const URL = "https://github.com/acme-corp/secret-repo/pull/42";

  it("keeps a pr-link's number, pseudonymizes the repository and drops the URL", () => {
    const out = r().line({ type: "pr-link", sessionId: "s", timestamp: "t", prNumber: 42, prUrl: URL, prRepository: "acme-corp/secret-repo" }) as any;
    expect(out.prNumber).toBe(42);
    expect(out.prRepository).toBe(r().ident("repo", "acme-corp/secret-repo"));
    expect(out).not.toHaveProperty("prUrl");
    expect(findLeak(JSON.stringify(out))).toBeNull();
  });

  it("keeps a gitOperation's PR number and action and a pushed branch's pseudonym, nothing else", () => {
    const out = r().line({
      uuid: "u",
      type: "user",
      toolUseResult: {
        stdout: "pushed",
        gitOperation: { pr: { number: 42, url: URL, action: "created" }, push: { branch: "alice/secret-feature" }, commit: { sha: "abc123", kind: "committed" } },
      },
    }) as any;
    expect(out.toolUseResult.gitOperation).toEqual({ pr: { number: 42, action: "created" }, push: { branch: r().ident("branch", "alice/secret-feature") } });
    expect(findLeak(JSON.stringify(out))).toBeNull();
  });

  it("emits no gitOperation when there is nothing to keep", () => {
    const out = r().line({ uuid: "u", type: "user", toolUseResult: { gitOperation: { commit: { sha: "abc" } } } }) as any;
    expect(out.toolUseResult).not.toHaveProperty("gitOperation");
  });
});

describe("session names", () => {
  it("replaces the name a session was given, keeping the record", () => {
    const out = new Redactor().line({ type: "custom-title", customTitle: "Fix Acme's billing", sessionId: "s1" }) as Record<string, unknown>;
    expect(out).toMatchObject({ type: "custom-title", customTitle: "Redacted name" });
    expect(JSON.stringify(out)).not.toContain("Acme");
  });
});
