/**
 * An empty `ai_title` falls back to the slug everywhere a session title is shown, and the title sort
 * key and the findings list's `session_title` follow the same rule.
 */
import { describe, it, expect } from "vitest";
import { listSessions, listFindings } from "../dist/db.js";
import { freshDb, addSession } from "./helpers/seed.js";

function seed() {
  const db = freshDb();
  addSession(db, "a", { title: "" });
  addSession(db, "b", { title: "beta" });
  db.exec(`UPDATE sessions SET slug = 'zeta' WHERE id = 'a'; UPDATE sessions SET slug = 'zzz' WHERE id = 'b'`);
  return db;
}

describe("session title fallback", () => {
  it("sorts a session with an empty ai_title by its slug, the title it displays", () => {
    // Sorting on the raw '' would put `a` first; its displayed title "zeta" sorts after "beta".
    const rows = listSessions(seed(), { sort: "title", dir: "asc", limit: 50, offset: 0 }).sessions;
    expect(rows.map((s) => [s.id, s.title])).toEqual([
      ["b", "beta"],
      ["a", "zeta"],
    ]);
  });

  it("labels a finding with the slug when its session's ai_title is empty", () => {
    const db = seed();
    db.exec(`INSERT INTO findings (id, session_id, rule_id, category, severity, title, evidence, detector_version)
             VALUES ('f1','a','R1','exec','low','t','e',1)`);
    const { findings } = listFindings(db, { limit: 50, offset: 0 });
    expect(findings.map((f) => f.session_title)).toEqual(["zeta"]);
  });
});

describe("prompt-derived title", () => {
  function seedPrompt() {
    const db = freshDb();
    addSession(db, "named", { title: "agent wrote this" });
    addSession(db, "slugged");
    addSession(db, "from-prompt");
    addSession(db, "nothing");
    db.exec(`UPDATE sessions SET slug = 'my-slug', prompt_title = 'ignored' WHERE id = 'slugged';
             UPDATE sessions SET prompt_title = '/work 42 background' WHERE id = 'from-prompt';
             UPDATE sessions SET prompt_title = 'ignored too' WHERE id = 'named'`);
    return db;
  }
  const byId = (rows: Array<{ id: string; title: string | null; title_derived?: boolean }>) =>
    Object.fromEntries(rows.map((s) => [s.id, [s.title, s.title_derived]]));

  it("falls back to the prompt title only when there is no ai_title or slug, and says so", () => {
    const rows = listSessions(seedPrompt(), { limit: 50, offset: 0 }).sessions;
    expect(byId(rows)).toEqual({
      named: ["agent wrote this", false],
      slugged: ["my-slug", false],
      "from-prompt": ["/work 42 background", true],
      nothing: [null, false],
    });
  });

  it("sorts by the derived title it displays", () => {
    const rows = listSessions(seedPrompt(), { sort: "title", dir: "asc", limit: 50, offset: 0 }).sessions;
    expect(rows.filter((s) => s.title).map((s) => s.title)).toEqual(["/work 42 background", "agent wrote this", "my-slug"]);
  });

  it("finds a session by its derived title", () => {
    const rows = listSessions(seedPrompt(), { q: "background", limit: 50, offset: 0 }).sessions;
    expect(rows.map((s) => s.id)).toEqual(["from-prompt"]);
  });

  it("serves a pre-v19 store, where unnamed sessions keep showing no title", () => {
    const db = seedPrompt();
    db.exec("ALTER TABLE sessions DROP COLUMN prompt_title");
    const rows = listSessions(db, { sort: "title", q: "", limit: 50, offset: 0 }).sessions;
    expect(byId(rows)["from-prompt"]).toEqual([null, false]);
  });
});
