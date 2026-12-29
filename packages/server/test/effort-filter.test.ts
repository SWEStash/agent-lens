/**
 * The dashboard's effort filter (ADR-045). Same rules as the model filter (ADR-035): each aggregate
 * narrows at its own grain, and no selection means no predicate. The difference is that rows with no
 * recorded effort are a choice ("unknown") instead of being dropped, because older history has none.
 */
import { describe, it, expect } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { dashboardAudit, dashboardBreakdowns, dashboardOverview, dashboardTime, dashboardTimeseries, type DashFilters } from "../dist/dashboard.js";
import { addEvent, addSession, addTokens, addTool, addTurn, appFor, freshDb } from "./helpers/seed.js";

const OPUS = "claude-opus-5";
const HAIKU = "claude-haiku-4-5";

/** `mix`: opus at high, then haiku at low. `old`: opus with no effort recorded. */
function seed(): DatabaseSync {
  const db = freshDb();
  const turn = (sid: string, seq: number, model: string, effort: string | null, tokens: number, tool: string) => {
    const at = `2026-04-01T10:0${seq}:00Z`;
    const id = addTurn(db, sid, seq, { model, effort, startedAt: at, endedAt: at, durationMs: 1000 });
    const ev = `${sid}-e${seq}`;
    addEvent(db, sid, ev, { turn: id, seq, model, effort, timestamp: at });
    addTokens(db, ev, sid, model, { input: tokens, turn: id, effort });
    addTool(db, sid, ev, `${ev}-t`, tool, { turn: id });
  };
  addSession(db, "mix", { startedAt: "2026-04-01T10:00:00Z", turns: 2 });
  turn("mix", 0, OPUS, "high", 100, "Edit");
  turn("mix", 1, HAIKU, "low", 7, "Bash");
  addSession(db, "old", { startedAt: "2026-04-01T10:00:00Z", turns: 1 });
  turn("old", 0, OPUS, null, 50, "Read");
  return db;
}

const all = (f: DashFilters, db = seed()) => ({
  overview: dashboardOverview(db, f),
  timeseries: dashboardTimeseries(db, f),
  breakdowns: dashboardBreakdowns(db, f),
  time: dashboardTime(db, f),
  audit: dashboardAudit(db, f),
});

describe("effort filter", () => {
  it("changes nothing when no effort is selected", () => {
    expect(all({ efforts: [] })).toEqual(all({}));
  });

  it("narrows spend, turns, tool calls and sessions, each at its own grain", () => {
    const { overview, timeseries, breakdowns, time, audit } = all({ efforts: ["high"] });
    expect(overview).toMatchObject({ total_tokens: 100, turns: 1, tool_calls: 1, sessions: 1 });
    expect(overview.range.efforts).toEqual(["high"]);
    expect(timeseries.series.map((p) => [p.input, p.turns])).toEqual([[100, 1]]);
    expect(breakdowns.tools.map((t) => t.name)).toEqual(["Edit"]);
    expect(breakdowns.by_source.map((r) => [r.sessions, r.turns])).toEqual([[1, 1]]);
    expect(time.turn_hours.reduce((n, r) => n + r.turns, 0)).toBe(1);
    expect(audit.edit_reliability.map((r) => r.calls)).toEqual([1]);
  });

  it("finds the rows with no recorded effort under 'unknown'", () => {
    expect(all({ efforts: ["unknown"] }).overview).toMatchObject({ total_tokens: 50, turns: 1, tool_calls: 1, sessions: 1 });
    expect(all({ efforts: ["unknown", "low"] }).overview).toMatchObject({ total_tokens: 57, turns: 2, sessions: 2 });
  });

  it("combines with the model filter on the same request, not on the session as a whole", () => {
    // `mix` used opus and used low effort, but never opus AT low effort.
    expect(all({ models: [OPUS], efforts: ["low"] }).overview).toMatchObject({ sessions: 0, total_tokens: 0, turns: 0, tool_calls: 0 });
    expect(all({ models: [OPUS], efforts: ["high"] }).overview).toMatchObject({ sessions: 1, total_tokens: 100, turns: 1 });
    expect(all({ models: [OPUS], efforts: ["high"] }).breakdowns.by_source[0].turns).toBe(1);
  });
});

describe("over HTTP", () => {
  const get = async (db: DatabaseSync, url: string) => {
    const app = await appFor(db);
    const res = await app.inject({ method: "GET", url });
    await app.close();
    return { status: res.statusCode, body: res.json() };
  };

  it("lists the recorded efforts from lowest to highest, unknown last", async () => {
    const db = seed();
    addSession(db, "s2");
    for (const e of ["max", "medium", "xhigh", "future"]) {
      addEvent(db, "s2", e);
      addTokens(db, e, "s2", OPUS, { effort: e });
    }
    expect((await get(db, "/api/efforts")).body).toEqual(["low", "medium", "high", "xhigh", "max", "future", "unknown"]);
  });

  it("reads ?efforts= as a comma-separated list", async () => {
    expect((await get(seed(), "/api/dashboard/overview?efforts=low,unknown")).body.total_tokens).toBe(57);
    expect((await get(seed(), "/api/dashboard/overview")).body.range.efforts).toBeNull();
  });

  it("still serves a store that predates the column, with every row unknown", async () => {
    const db = seed();
    db.exec("DROP INDEX idx_events_uuid_attrs");
    for (const t of ["events", "turns", "token_usage"]) db.exec(`ALTER TABLE ${t} DROP COLUMN effort`);
    expect((await get(db, "/api/efforts")).body).toEqual([]);
    expect(all({ efforts: ["high"] }, db).overview.sessions).toBe(0);
    expect(all({ efforts: ["unknown"] }, db).overview.total_tokens).toBe(157);
  });
});
