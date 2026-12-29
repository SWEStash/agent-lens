/**
 * The effort each reply ran at (ADR-045, #79): the Claude Code adapter reads it off assistant lines
 * and it is stored on the event, its usage row, and its turn. Missing stays NULL, never a guess.
 */
import { describe, it, expect, beforeAll } from "vitest";
import type { SourceFile } from "@agent-lens/core";
import { openDb } from "../dist/db.js";
import { prepareStatements, ingestFile, rebuildDerived, newStats } from "../dist/pipeline.js";
import { ClaudeCodeAdapter } from "../dist/adapters/claude-code.js";
import { Redactor } from "../dist/redact.js";
import { jsonl } from "./helpers/seed.js";

const T = (n: number) => `2026-04-01T00:${String(n).padStart(2, "0")}:00.000Z`;

const prompt = (id: string, n: number, extra = {}) => ({
  uuid: id, type: "user", timestamp: T(n), cwd: "/tmp/proj", message: { role: "user", content: `ask ${id}` }, ...extra,
});
const reply = (id: string, n: number, extra = {}) => ({
  uuid: id, type: "assistant", timestamp: T(n),
  message: { role: "assistant", id: `msg_${id}`, model: "claude-opus-5", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } },
  ...extra,
});

const LINES = jsonl(
  // A setting on a user line is not a reply's setting.
  prompt("p0", 0, { effort: "max" }),
  reply("a-none", 1),
  prompt("p1", 2),
  reply("a-high", 3, { effort: "high", perTurnEffort: "high" }),
  prompt("p2", 4),
  reply("a-fallback", 5, { perTurnEffort: "low" }),
  prompt("p3", 6),
  reply("a-garbage", 7, { effort: { level: "high" } }),
  prompt("p4", 8),
  reply("a-first", 9, { effort: "medium" }),
  reply("a-second", 10, { effort: "xhigh" }),
  reply("a-tail", 11),
);

let db: ReturnType<typeof openDb>;

beforeAll(() => {
  db = openDb(":memory:");
  const stmts = prepareStatements(db);
  stmts.insAgent.run("claude-code", "Claude Code CLI");
  stmts.insSource.run({ id: "test", label: "test", agent_id: "claude-code", config_dir: null });
  const file: SourceFile = { path: "/fixtures/sess-effort.jsonl", sessionId: "sess-effort", encodedDir: "-fixtures", isVersion: false, sourceId: "test" };
  ingestFile(db, stmts, new ClaudeCodeAdapter(), file, LINES.split("\n"), { size: LINES.length, mtimeMs: 0, hash: "h" }, T(0), newStats());
  rebuildDerived(db);
});

const event = (id: string) => (db.prepare("SELECT effort FROM events WHERE uuid = ?").get(id) as { effort: string | null }).effort;
const usage = (id: string) => (db.prepare("SELECT effort FROM token_usage WHERE event_uuid = ?").get(id) as { effort: string | null }).effort;

describe("effort", () => {
  it.each([
    ["a-none", null],
    ["a-high", "high"],
    ["a-fallback", "low"],
    ["a-garbage", null],
  ])("stores %s as %j on the event and its usage row", (id, expected) => {
    expect(event(id)).toBe(expected);
    expect(usage(id)).toBe(expected);
  });

  it("ignores the field on anything but a reply", () => {
    expect(event("p0")).toBeNull();
  });

  it("gives each turn the last effort recorded in it, and NULL when there is none", () => {
    const turns = db.prepare("SELECT effort FROM turns WHERE session_id = 'sess-effort' ORDER BY seq").all() as Array<{ effort: string | null }>;
    expect(turns.map((t) => t.effort)).toEqual([null, "high", "low", null, "xhigh"]);
  });

  it("survives redaction, so the committed corpus keeps it", () => {
    const out = new Redactor("fixed-test-salt").line(reply("r", 1, { effort: "high", perTurnEffort: "high" })) as Record<string, unknown>;
    expect(out).toMatchObject({ effort: "high", perTurnEffort: "high" });
    // Only the scalar is known to be safe.
    expect(new Redactor("fixed-test-salt").line(reply("r", 1, { effort: { note: "secret" } }))).not.toHaveProperty("effort");
  });
});
