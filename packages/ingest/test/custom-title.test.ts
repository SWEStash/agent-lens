/**
 * `sessions.custom_title`: the name a session was given with `claude --name` or `/rename`, from its
 * `custom-title` records. Imports the BUILT output (dist), like the other ingest tests.
 */
import { describe, it, expect } from "vitest";
import type { SourceFile } from "@agent-lens/core";
import { openDb } from "../dist/db.js";
import { prepareStatements, ingestFile, newStats } from "../dist/pipeline.js";
import { ClaudeCodeAdapter } from "../dist/adapters/claude-code.js";
import { jsonl } from "./helpers/seed.js";

const named = (customTitle: string) => ({ type: "custom-title", customTitle, sessionId: "s1" });
const user = { uuid: "u1", type: "user", timestamp: "2026-03-01T00:00:00Z", cwd: "/tmp/proj", message: { role: "user", content: "go" } };

/** Ingest copies of one session's transcript, in order, and return its stored titles. */
function titles(...copies: Array<{ content: string; isVersion?: boolean }>) {
  const db = openDb(":memory:");
  const stmts = prepareStatements(db);
  stmts.insAgent.run("claude-code", "Claude Code CLI");
  stmts.insSource.run({ id: "test", label: "test", agent_id: "claude-code", config_dir: null });
  const adapter = new ClaudeCodeAdapter();
  copies.forEach(({ content, isVersion = false }, i) => {
    const file: SourceFile = { path: `/fixtures/${i}/s1.jsonl`, sessionId: "s1", encodedDir: "-fixtures", isVersion, sourceId: "test" };
    ingestFile(db, stmts, adapter, file, content.split("\n"), { size: content.length, mtimeMs: 0, hash: String(i) }, "2026-03-01T00:00:00Z", newStats());
  });
  return db.prepare("SELECT custom_title, ai_title FROM sessions WHERE id = 's1'").get();
}

describe("sessions.custom_title", () => {
  it("records the name beside the agent's own title", () => {
    expect(titles({ content: jsonl(named("#42 plan"), user, { type: "ai-title", aiTitle: "Agent's title" }) })).toEqual({
      custom_title: "#42 plan",
      ai_title: "Agent's title",
    });
  });

  it("keeps the last name when the session was renamed", () => {
    expect(titles({ content: jsonl(named("first"), user, named("second")) })).toMatchObject({ custom_title: "second" });
  });

  it("is null for a session nobody named", () => {
    expect(titles({ content: jsonl(user) })).toMatchObject({ custom_title: null });
  });

  it("is not reverted by an older .versions/ copy, which is ingested after the mirror", () => {
    expect(titles({ content: jsonl(named("new"), user) }, { content: jsonl(named("old"), user), isVersion: true })).toMatchObject({ custom_title: "new" });
  });

  it("is taken from a .versions/ copy when the mirror has none", () => {
    expect(titles({ content: jsonl(user) }, { content: jsonl(named("old"), user), isVersion: true })).toMatchObject({ custom_title: "old" });
  });
});
