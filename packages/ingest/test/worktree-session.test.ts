/**
 * `sessions.worktree` (ADR-043): the worktree a session ran in, from its last cwd, while its project
 * is the repository. Paths are Claude Code's `<repo>/.claude/worktrees/<name>` layout, recognized by
 * path alone, so nothing needs to exist on disk. Imports the BUILT dist.
 */
import { describe, it, expect, beforeAll } from "vitest";
import type { SourceFile } from "@agent-lens/core";
import { openDb } from "../dist/db.js";
import { prepareStatements, ingestFile, rebuildDerived, newStats } from "../dist/pipeline.js";
import { canonicalizeProjects } from "../dist/canonicalize.js";
import { ClaudeCodeAdapter } from "../dist/adapters/claude-code.js";
import { jsonl } from "./helpers/seed.js";

const REPO = "/nonexistent/acme";
const WT = `${REPO}/.claude/worktrees/agent-42`;
const line = (uuid: string, ts: string, cwd: string) => ({ uuid, type: "user", timestamp: ts, cwd, message: { role: "user", content: "go" } });

const SESSIONS: Record<string, string> = {
  "in-worktree": jsonl(line("a1", "2026-03-01T00:00:00Z", WT), line("a2", "2026-03-01T00:01:00Z", `${WT}/src`)),
  "entered-worktree": jsonl(line("b1", "2026-03-01T00:00:00Z", REPO), line("b2", "2026-03-01T00:01:00Z", WT)),
  "plain": jsonl(line("c1", "2026-03-01T00:00:00Z", REPO)),
};

let db: ReturnType<typeof openDb>;
beforeAll(() => {
  db = openDb(":memory:");
  const stmts = prepareStatements(db);
  stmts.insAgent.run("claude-code", "Claude Code CLI");
  stmts.insSource.run({ id: "test", label: "test", agent_id: "claude-code", config_dir: null });
  const adapter = new ClaudeCodeAdapter();
  for (const [id, content] of Object.entries(SESSIONS)) {
    const file: SourceFile = { path: `/fixtures/${id}.jsonl`, sessionId: id, encodedDir: "-fixtures", isVersion: false, sourceId: "test" };
    ingestFile(db, stmts, adapter, file, content.split("\n"), { size: content.length, mtimeMs: 0, hash: id }, "2026-03-01T00:00:00Z", newStats());
  }
  rebuildDerived(db);
  canonicalizeProjects(db, { homeDir: "/nonexistent-home" });
});

const row = (id: string) =>
  db.prepare("SELECT s.worktree, p.path FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?").get(id) as { worktree: string | null; path: string };

describe("sessions.worktree", () => {
  it("records the worktree and files the session under the repository", () => {
    expect(row("in-worktree")).toEqual({ worktree: "agent-42", path: REPO });
  });

  it("records the worktree a session moved into from the repo root", () => {
    expect(row("entered-worktree")).toEqual({ worktree: "agent-42", path: REPO });
  });

  it("is null for a session that never left the main checkout", () => {
    expect(row("plain")).toEqual({ worktree: null, path: REPO });
  });
});
