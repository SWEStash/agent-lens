/**
 * A session the agent left untitled gets a name from its prompts (`sessions.prompt_title`): the first
 * prompt with words, else the first slash command. Imports the BUILT output (dist), like the other
 * ingest tests; the root `test` script builds first.
 */
import { describe, it, expect, beforeAll } from "vitest";
import type { SourceFile } from "@agent-lens/core";
import { openDb } from "../dist/db.js";
import { prepareStatements, ingestFile, rebuildDerived, newStats } from "../dist/pipeline.js";
import { ClaudeCodeAdapter } from "../dist/adapters/claude-code.js";
import { jsonl } from "./helpers/seed.js";

const SOURCE = "test";
const AGENT = "claude-code";
const user = (uuid: string, ts: string, content: string) => ({ uuid, type: "user", timestamp: ts, cwd: "/tmp/proj", message: { role: "user", content } });

const SESSIONS: Record<string, string> = {
  "command-then-reply": jsonl(
    user("c1", "2026-03-01T00:00:00Z", "<command-message>work</command-message> <command-name>/work</command-name> <command-args>42 background</command-args>"),
    user("c2", "2026-03-01T00:30:00Z", "Issue #42 has an answer; read it on the issue."),
  ),
  "only-bare": jsonl(user("b1", "2026-03-01T00:00:00Z", "<command-name>/clear</command-name>")),
  "command-then-words": jsonl(
    user("w1", "2026-03-01T00:00:00Z", "<command-name>/model</command-name>"),
    user("w2", "2026-03-01T00:01:00Z", "why does the login redirect loop?"),
  ),
  "long-prompt": jsonl(user("l1", "2026-03-01T00:00:00Z", "refactor the session list so that ".repeat(20))),
  titled: jsonl(
    { type: "ai-title", aiTitle: "Agent's own title" },
    user("t1", "2026-03-01T00:00:00Z", "something"),
  ),
};

let db: ReturnType<typeof openDb>;
beforeAll(() => {
  db = openDb(":memory:");
  const stmts = prepareStatements(db);
  stmts.insAgent.run(AGENT, "Claude Code CLI");
  stmts.insSource.run({ id: SOURCE, label: SOURCE, agent_id: AGENT, config_dir: null });
  const adapter = new ClaudeCodeAdapter();
  for (const [id, content] of Object.entries(SESSIONS)) {
    const file: SourceFile = { path: `/fixtures/${id}.jsonl`, sessionId: id, encodedDir: "-fixtures", isVersion: false, sourceId: SOURCE };
    ingestFile(db, stmts, adapter, file, content.split("\n"), { size: content.length, mtimeMs: 0, hash: id }, "2026-03-01T00:00:00Z", newStats());
  }
  rebuildDerived(db);
});

const title = (id: string) => (db.prepare("SELECT prompt_title FROM sessions WHERE id = ?").get(id) as { prompt_title: string | null }).prompt_title;

describe("sessions.prompt_title", () => {
  it("names a session started by a slash command with args by that command, not a later reply", () => {
    expect(title("command-then-reply")).toBe("/work 42 background");
  });

  it("falls back to a bare command when that is all there is", () => {
    expect(title("only-bare")).toBe("/clear");
  });

  it("skips an opening bare command for the prompt after it", () => {
    expect(title("command-then-words")).toBe("why does the login redirect loop?");
  });

  it("caps a long first prompt", () => {
    const t = title("long-prompt")!;
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t.endsWith("…")).toBe(true);
  });

  it("is still derived for a titled session (the server decides which name wins)", () => {
    expect(title("titled")).toBe("something");
  });
});
