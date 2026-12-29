/**
 * Corpus scenario coverage (validation Layer 4/5, in CI). Ingests the committed 3-source corpus
 * (team-a, team-b = redacted real; scenarios = synthetic) through the real engine and asserts every
 * scenario the corpus is meant to represent — so `pnpm test` guards end-to-end scenario coverage, not
 * just the manual sandbox. Per-scenario unit correctness lives in ingest.test.ts/classify.test.ts;
 * this checks they all hold together over the real committed fixture.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, basename, relative } from "node:path";
import type { SourceFile } from "@agent-lens/core";
import { openDb } from "../dist/db.js";
import { prepareStatements, ingestFile, rebuildDerived, newStats } from "../dist/pipeline.js";
import { classify } from "../dist/classify.js";
import { detect } from "../dist/detect.js";
import { ClaudeCodeAdapter, parentSessionFromPath, workflowRunFromPath } from "../dist/adapters/claude-code.js";
import { compareIngestOrder, contentSpan } from "../dist/ingestorder.js";
import { listJsonl } from "./helpers/seed.js";

const CORPUS = join(dirname(fileURLToPath(import.meta.url)), "../../../test/fixtures/corpus");

/** The corpus in the order a real run ingests it (ADR-038): the order decides which session owns
 * history that two sessions share, so a test that used path order would test a different store. */
const inIngestOrder = (files: string[]) =>
  files
    .map((path) => ({ path, isVersion: path.includes("/.versions/"), span: contentSpan(path) }))
    .sort(compareIngestOrder)
    .map((f) => f.path);

let db: ReturnType<typeof openDb>;
let malformed = 0;

beforeAll(() => {
  db = openDb(":memory:");
  const stmts = prepareStatements(db);
  stmts.insAgent.run("claude-code", "Claude Code CLI");
  const adapter = new ClaudeCodeAdapter();
  const stats = newStats();
  const labels = new Set<string>();
  for (const file of inIngestOrder(listJsonl(CORPUS))) {
    const label = relative(CORPUS, file).split("/")[0]!; // team-a | team-b | scenarios
    if (!labels.has(label)) {
      // The demo corpus lives under /home/demo; its config root is /home/demo/.claude. detect() reads
      // this to allowlist the agent's own config-dir writes (plan files) — see the /.claude/ assertion.
      stmts.insSource.run({ id: label, label, agent_id: "claude-code", config_dir: "/home/demo/.claude" });
      labels.add(label);
    }
    const sf: SourceFile = { path: file, sessionId: basename(file, ".jsonl"), encodedDir: basename(dirname(file)), isVersion: file.includes("/.versions/"), sourceId: label, parentSessionId: parentSessionFromPath(file), workflowRunId: workflowRunFromPath(file) };
    const content = readFileSync(file, "utf8");
    ingestFile(db, stmts, adapter, sf, content.split("\n"), { size: statSync(file).size, mtimeMs: 0, hash: file }, "2026-01-01T00:00:00.000Z", stats);
  }
  rebuildDerived(db);
  classify(db);
  detect(db);
  malformed = stats.malformed;
});

const one = (sql: string) => db.prepare(sql).get() as any;

describe("committed corpus represents every pipeline scenario", () => {
  it("multi-source: three labeled sources, no cross-source bleed", () => {
    expect(one("SELECT COUNT(DISTINCT source_id) n FROM sessions").n).toBe(3);
    // Each session's source matches the events ingested under it (no bleed).
    expect(one("SELECT COUNT(*) n FROM sessions WHERE source_id NOT IN ('team-a','team-b','scenarios')").n).toBe(0);
  });

  it("permission decisions (ADR-040): every channel lands on its tool call, and a missing one stays NULL", () => {
    const via = (id: string) => one(`SELECT permission_decision d, permission_via v FROM tool_calls WHERE id='${id}'`);
    expect(via("tu_ap2")).toEqual({ d: "accept", v: "classifier" });
    expect(via("tu_ap4")).toEqual({ d: "reject", v: "user" });
    expect(via("tu_ap6")).toEqual({ d: "reject", v: "hook" });
    expect(via("tu_ap8")).toEqual({ d: "accept", v: "rule" });
    expect(via("tu_ap10")).toEqual({ d: "accept", v: "user" });
    expect(via("tu_ap12")).toEqual({ d: null, v: null });
    // Older scenarios predate the field: nothing is guessed for them.
    expect(one("SELECT COUNT(*) n FROM tool_calls WHERE session_id='sc-security-0011' AND permission_decision IS NOT NULL").n).toBe(0);
  });

  it("security findings (ADR-017): the synthetic scenario trips all four categories", () => {
    const sid = "sc-security-0011";
    // 8 findings: rm -rf * (critical), key file read + private-key in output (2), force-push,
    // curl upload (critical), chmod 777, sudo, write outside project.
    expect(one(`SELECT COUNT(*) n FROM findings WHERE session_id='${sid}'`).n).toBe(8);
    expect(one(`SELECT COUNT(DISTINCT category) n FROM findings WHERE session_id='${sid}'`).n).toBe(4);
    // The curl-to-external + @file upload is critical exfiltration.
    expect(one(`SELECT severity s FROM findings WHERE tool_call_id='tu_x8' AND rule_id='exfil.network_upload'`).s).toBe("critical");
    // Reading ~/.ssh/id_rsa AND its private-key output both fire on the same tool call.
    expect(one(`SELECT COUNT(*) n FROM findings WHERE tool_call_id='tu_x4'`).n).toBe(2);
    // Writing to /etc (outside the /demo/acme-api project) is a high-severity privilege finding.
    expect(one(`SELECT severity s FROM findings WHERE tool_call_id='tu_x14' AND rule_id='privilege.write_outside_project'`).s).toBe("high");
    // No findings leak onto the benign scenarios (e.g. the plain pagination session).
    expect(one(`SELECT COUNT(*) n FROM findings WHERE session_id='sc-plain-0001'`).n).toBe(0);
    // The demo spreads findings across several sessions/projects so the /security page has variety.
    expect(one("SELECT COUNT(DISTINCT session_id) n FROM findings").n).toBeGreaterThanOrEqual(4);
    // The config-dir plan writes (rs-1021, sc-security-0011) are allowlisted → never flagged.
    expect(one("SELECT COUNT(*) n FROM findings WHERE evidence LIKE '%/.claude/%'").n).toBe(0);
  });

  it("PR links (ADR-041): both sessions list PR 57, the opener marked, the merge resolved by number", () => {
    const prs = (sid: string) => db.prepare(`SELECT repository, number, url, opened_here FROM session_prs WHERE session_id = ?`).all(sid);
    const url = "https://github.com/demo/acme-api/pull/57";
    expect(prs("sc-pr-links-0014")).toEqual([{ repository: "demo/acme-api", number: 57, url, opened_here: 1 }]);
    expect(prs("sc-pr-links-0015")).toEqual([{ repository: "demo/acme-api", number: 57, url, opened_here: 0 }]);
    expect(one("SELECT COUNT(DISTINCT session_id) n FROM session_branches WHERE branch = 'feat/webhook-retries'").n).toBe(2);
    // The redacted sources carry no PR URLs: the redactor drops them.
    expect(one("SELECT COUNT(*) n FROM session_prs WHERE url IS NOT NULL AND session_id NOT LIKE 'sc-%'").n).toBe(0);
  });

  it("records effort on replies that carry it, and leaves the rest unrecorded (ADR-045)", () => {
    expect(one("SELECT COUNT(*) n FROM turns WHERE session_id LIKE 'rs-%' AND effort IS NOT NULL").n).toBeGreaterThan(0);
    expect(one("SELECT COUNT(*) n FROM turns WHERE session_id = 'sc-plain-0001' AND effort IS NOT NULL").n).toBe(0);
    // One response has one effort, so its usage row and its event never disagree.
    expect(one("SELECT COUNT(*) n FROM token_usage t JOIN events e ON e.uuid = t.event_uuid WHERE t.effort IS NOT e.effort").n).toBe(0);
  });

  it("session counts: 52 total, 43 main, 9 subagent", () => {
    expect(one("SELECT COUNT(*) n FROM sessions").n).toBe(52);
    expect(one("SELECT COUNT(*) n FROM sessions WHERE is_sidechain=0").n).toBe(43);
    expect(one("SELECT COUNT(*) n FROM sessions WHERE is_sidechain=1").n).toBe(9);
  });

  it("transcript renderers: showcase sessions exercise Bash, Edit/MultiEdit/Write, Plan, and Q&A", () => {
    // sc-bash-0008: four Bash calls (console renderer — $ prompt per command, heredoc/quote-aware).
    expect(one("SELECT COUNT(*) n FROM tool_calls WHERE session_id='sc-bash-0008' AND tool_name='Bash'").n).toBe(4);
    // sc-edit-0009: the colored-diff renderer across all three edit tools.
    expect(one("SELECT COUNT(*) n FROM tool_calls WHERE session_id='sc-edit-0009' AND tool_name='Edit'").n).toBe(1);
    expect(one("SELECT COUNT(*) n FROM tool_calls WHERE session_id='sc-edit-0009' AND tool_name='MultiEdit'").n).toBe(1);
    expect(one("SELECT COUNT(*) n FROM tool_calls WHERE session_id='sc-edit-0009' AND tool_name='Write'").n).toBe(1);
    // sc-plan-0010: the approved-plan card + the AskUserQuestion Q&A card.
    expect(one("SELECT COUNT(*) n FROM tool_calls WHERE session_id='sc-plan-0010' AND tool_name='ExitPlanMode'").n).toBe(1);
    expect(one("SELECT COUNT(*) n FROM tool_calls WHERE session_id='sc-plan-0010' AND tool_name='AskUserQuestion'").n).toBe(1);
  });

  it("skill versioning: api-design fires 3× across 2 content versions; firings link to a version", () => {
    // The sc-skill-0007 scenario fires api-design 3 times: 2 share body v1, 1 has changed body v2.
    expect(one("SELECT COUNT(*) n FROM skills WHERE name='api-design'").n).toBe(2); // content-addressed
    expect(one("SELECT COUNT(*) n FROM tool_calls WHERE skill_name='api-design'").n).toBe(3);
    expect(one("SELECT COUNT(DISTINCT skill_id) n FROM tool_calls WHERE skill_name='api-design'").n).toBe(2);
    // Bodies are normalized (no Base-directory line / ARGUMENTS block) and carry a summary.
    const v = one("SELECT body, summary FROM skills WHERE name='api-design' ORDER BY last_seen LIMIT 1");
    expect(v.summary).toBe("API Design");
    expect(v.body).not.toContain("Base directory");
    expect(v.body).not.toContain("ARGUMENTS");
  });

  it("subagents: all 9 link to a parent (Task via toolUseResult + workflow via run id), none orphaned", () => {
    expect(one("SELECT COUNT(*) n FROM sessions WHERE is_sidechain=1 AND parent_session_id IS NOT NULL").n).toBe(9);
    expect(one("SELECT COUNT(*) n FROM sessions WHERE is_sidechain=1 AND parent_session_id IS NULL").n).toBe(0);
    expect(one("SELECT COUNT(*) n FROM sessions WHERE parent_session_id='sc-workflow-0003'").n).toBe(2);
  });

  it("workflow run: agents carry the run id and link to the launching turn", () => {
    // Both wf agents share the run id captured from their path...
    expect(one("SELECT COUNT(*) n FROM sessions WHERE workflow_run_id='wf_demo000abc'").n).toBe(2);
    // ...and the launching Workflow tool_call captured the same run id + name from its result, so the
    // agents now resolve a parent_turn_id (not just a parent_session_id).
    const tc = one("SELECT workflow_run_id, workflow_name FROM tool_calls WHERE session_id='sc-workflow-0003' AND tool_name='Workflow'");
    expect(tc.workflow_run_id).toBe("wf_demo000abc");
    expect(tc.workflow_name).toBe("migrate-db");
    expect(one("SELECT COUNT(*) n FROM sessions WHERE workflow_run_id='wf_demo000abc' AND parent_turn_id IS NOT NULL").n).toBe(2);
  });

  it("slash command: a /plugin-only session is ONE turn (its stdout is output, not a prompt)", () => {
    // The command and the `<local-command-stdout>` it produces are two user lines but a single turn;
    // counting the output as a prompt used to split them in two.
    expect(one("SELECT turn_count n FROM sessions WHERE id='sc-command-0006'").n).toBe(1);
    expect(one("SELECT COUNT(*) n FROM events WHERE session_id='sc-command-0006' AND role='assistant'").n).toBe(0);
    expect(one("SELECT COUNT(*) n FROM events WHERE session_id='sc-command-0006' AND text LIKE '%<command-name>/plugin%'").n).toBe(1);
  });

  it("no double-count: a Task child's tokens stay in the child session", () => {
    expect(one("SELECT SUM(input_tokens) i FROM token_usage WHERE session_id='agent-c0ffee01'").i).toBe(1500);
    expect(one("SELECT SUM(input_tokens) i FROM token_usage WHERE session_id='sc-sub-parent-0002'").i).toBe(1300);
  });

  it("compaction: an isMeta summary line creates no turn", () => {
    expect(one("SELECT turn_count n FROM sessions WHERE id='sc-plain-0001'").n).toBe(2);
  });

  it("dedup: a uuid in mirror + .versions is stored once (version-only event kept)", () => {
    expect(one("SELECT event_count n FROM sessions WHERE id='sc-resumed-0005'").n).toBe(3);
  });

  it("continued session (ADR-038): the original keeps its history, the continuation links to it, and the shared reply is charged once", () => {
    const s = (id: string) => one(`SELECT event_count, continued_from_session_id c FROM sessions WHERE id = '${id}'`);
    expect(s("sc-handoff-0012")).toEqual({ event_count: 3, c: null });
    expect(s("sc-handoff-0012-next")).toEqual({ event_count: 2, c: "sc-handoff-0012" });
    expect(one("SELECT COUNT(*) n, MIN(session_id) s FROM token_usage WHERE message_id = 'msg_ho2'")).toEqual({ n: 1, s: "sc-handoff-0012" });
  });

  it("cache tokens: read and creation are both tracked", () => {
    const r = one("SELECT SUM(cache_read_input_tokens) cr, SUM(cache_creation_input_tokens) cw FROM token_usage");
    expect(r.cr).toBeGreaterThan(0);
    expect(r.cw).toBeGreaterThan(0);
  });

  it("malformed: the truncated line was counted, not silently dropped", () => {
    expect(malformed).toBe(1);
  });
});
