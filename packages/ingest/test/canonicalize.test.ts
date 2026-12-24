/**
 * Canonical project roots (ADR-023) — canonicalizeProjects in canonicalize.ts. Git-root detection
 * runs against REAL temp directories (`.git` dirs/files created per test); the home guard uses the
 * injectable homeDir. Imports the BUILT dist.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalizeProjects, sessionCwd, worktreeOf } from "../dist/canonicalize.js";
import { freshDb } from "./helpers/seed.js";

let root: string; // fake $HOME for every test

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "al-canon-"));
  // $HOME/.git — the dotfiles-repo trap the home guard must ignore
  mkdirSync(join(root, ".git"), { recursive: true });
  // repo (git) with a subdir; nested repo inside a plain workspace; a worktree-style .git FILE
  mkdirSync(join(root, "repo", "packages", "lib"), { recursive: true });
  mkdirSync(join(root, "repo", ".git"), { recursive: true });
  mkdirSync(join(root, "ws", "inner", "src"), { recursive: true });
  mkdirSync(join(root, "ws", "inner", ".git"), { recursive: true });
  mkdirSync(join(root, "ws", ".local"), { recursive: true });
  mkdirSync(join(root, "wt", "sub"), { recursive: true });
  writeFileSync(join(root, "wt", ".git"), "gitdir: elsewhere\n"); // worktree marker file
  mkdirSync(join(root, "plainws", "evals"), { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** Seed a project row + one session in it; returns the project id. */
function addProject(db: DatabaseSync, path: string, opts: { sessions?: number; sidechain?: boolean } = {}): string {
  const pid = `p${n++}`;
  db.prepare("INSERT INTO projects (id, agent_id, path) VALUES (?, 'claude-code', ?)").run(pid, path);
  for (let i = 0; i < (opts.sessions ?? 1); i++) {
    db.prepare("INSERT INTO sessions (id, agent_id, project_id, is_sidechain, started_at) VALUES (?, 'claude-code', ?, ?, ?)").run(
      `s${n}-${i}`,
      pid,
      opts.sidechain ? 1 : 0,
      "2026-07-0" + ((i % 9) + 1) + "T00:00:00Z",
    );
  }
  return pid;
}

const paths = (db: DatabaseSync) =>
  (db.prepare("SELECT p.path FROM projects p ORDER BY p.path").all() as Array<{ path: string }>).map((r) => r.path);

describe("canonicalizeProjects", () => {
  it("folds a repo subdir into its git root (nearest .git wins, worktree .git file counts)", () => {
    const db = freshDb();
    addProject(db, join(root, "repo"));
    addProject(db, join(root, "repo", "packages", "lib"));
    addProject(db, join(root, "wt", "sub"));
    const r = canonicalizeProjects(db, { homeDir: root });
    expect(r.merged).toBe(2);
    expect(paths(db)).toEqual([join(root, "repo"), join(root, "wt")]);
  });

  it("mints the git-root row when only subdir sessions were ever observed", () => {
    const db = freshDb();
    addProject(db, join(root, "repo", "packages", "lib"));
    canonicalizeProjects(db, { homeDir: root });
    expect(paths(db)).toEqual([join(root, "repo")]);
  });

  it("keeps a nested git repo distinct from its non-git workspace, and folds the workspace's plain subdir into it", () => {
    const db = freshDb();
    addProject(db, join(root, "ws")); // plain workspace, itself observed
    addProject(db, join(root, "ws", "inner", "src")); // inside nested repo → inner
    addProject(db, join(root, "ws", ".local")); // plain subdir → ws (rule 2)
    const r = canonicalizeProjects(db, { homeDir: root });
    expect(r.merged).toBe(2);
    expect(paths(db)).toEqual([join(root, "ws"), join(root, "ws", "inner")]);
  });

  it("never folds into $HOME (dotfiles-repo guard) and keeps $HOME itself as-is", () => {
    const db = freshDb();
    addProject(db, root); // sessions run at $HOME stay there
    addProject(db, join(root, "plainws", "evals")); // no .git anywhere below home, no observed ancestor
    const r = canonicalizeProjects(db, { homeDir: root });
    expect(r.merged).toBe(0);
    expect(paths(db)).toEqual([root, join(root, "plainws", "evals")]);
  });

  it("keeps a DELETED human-opened project's identity — no ancestor folding for its mains", () => {
    const db = freshDb();
    addProject(db, join(root, "ws")); // live workspace, observed
    addProject(db, join(root, "ws", "deleted-repo"), { sessions: 10 }); // dir gone, has mains
    const r = canonicalizeProjects(db, { homeDir: root });
    expect(r.merged).toBe(0);
    expect(paths(db)).toEqual([join(root, "ws"), join(root, "ws", "deleted-repo")]);
  });

  it("folds a DELETED sidechain-only dir into its observed ancestor (spawn cwds, dead worktrees)", () => {
    const db = freshDb();
    addProject(db, join(root, "ws"), { sessions: 2 }); // ancestor itself deleted-or-not is irrelevant
    addProject(db, join(root, "ws", "evals"), { sessions: 5, sidechain: true }); // dir gone, no mains
    const r = canonicalizeProjects(db, { homeDir: root });
    expect(r.merged).toBe(1);
    expect(paths(db)).toEqual([join(root, "ws")]);
  });

  it("folds sidechain-only subdir projects (phantom dropdown entries) and repoints their sessions", () => {
    const db = freshDb();
    addProject(db, join(root, "plainws"), { sessions: 2 });
    addProject(db, join(root, "plainws", "evals"), { sessions: 3, sidechain: true });
    const r = canonicalizeProjects(db, { homeDir: root });
    expect(r.merged).toBe(1);
    expect(paths(db)).toEqual([join(root, "plainws")]);
    const count = (db.prepare("SELECT COUNT(*) c FROM sessions s JOIN projects p ON p.id = s.project_id WHERE p.path = ?").get(join(root, "plainws")) as any).c;
    expect(count).toBe(5);
  });

  it("deletes session-less orphan projects and repoints file_changes; is idempotent", () => {
    const db = freshDb();
    const sub = addProject(db, join(root, "repo", "packages", "lib"));
    addProject(db, join(root, "repo"));
    db.prepare("INSERT INTO projects (id, agent_id, path) VALUES ('orphan', 'claude-code', ?)").run(join(root, "ws"));
    db.prepare(
      "INSERT INTO file_changes (id, tool_call_id, session_id, project_id, file_path, tool_name) VALUES ('fc1', 'tc1', 's1-0', ?, ?, 'Edit')",
    ).run(sub, join(root, "repo", "x.ts"));

    const r1 = canonicalizeProjects(db, { homeDir: root });
    expect(r1.merged).toBe(1);
    expect(r1.removed).toBeGreaterThanOrEqual(2); // the folded source row + the orphan
    expect(paths(db)).toEqual([join(root, "repo")]);
    const fcProj = (db.prepare("SELECT p.path FROM file_changes fc JOIN projects p ON p.id = fc.project_id WHERE fc.id = 'fc1'").get() as any).path;
    expect(fcProj).toBe(join(root, "repo"));

    const before = db.prepare("SELECT * FROM projects ORDER BY id").all();
    const r2 = canonicalizeProjects(db, { homeDir: root });
    expect(r2).toEqual({ merged: 0, removed: 0 });
    expect(db.prepare("SELECT * FROM projects ORDER BY id").all()).toEqual(before);
  });

  it("refreshes the merged root's first/last_seen from its sessions", () => {
    const db = freshDb();
    addProject(db, join(root, "repo"), { sessions: 1 });
    addProject(db, join(root, "repo", "packages", "lib"), { sessions: 2 });
    canonicalizeProjects(db, { homeDir: root });
    const p = db.prepare("SELECT first_seen, last_seen FROM projects").get() as any;
    expect(p.first_seen).toBe("2026-07-01T00:00:00Z");
    expect(p.last_seen).toBe("2026-07-02T00:00:00Z");
  });
});

// A session's project is keyed on the last cwd it used. When that directory has since been deleted,
// nothing on disk can fold it into its repo any more, so the cwd the session was opened in decides,
// provided it is an ancestor: a session opened at a repo root that ended in a subdir it later
// deleted (or whose repo was deleted) stays the repo's.
describe("sessionCwd", () => {
  it("keeps the last cwd while it exists", () => {
    expect(sessionCwd(join(root, "repo"), join(root, "repo", "packages", "lib"))).toBe(join(root, "repo", "packages", "lib"));
  });
  it("falls back to the launch dir when the last cwd is gone and lies under it", () => {
    expect(sessionCwd(join(root, "gone"), join(root, "gone", ".local", "plans"))).toBe(join(root, "gone"));
  });
  it("keeps a vanished last cwd that is not under the launch dir", () => {
    expect(sessionCwd(join(root, "fe"), join(root, "be"))).toBe(join(root, "be"));
    expect(sessionCwd(join(root, "gone"), join(root, "gone-two"))).toBe(join(root, "gone-two"));
  });
  it("is the identity when the session never moved", () => {
    expect(sessionCwd(join(root, "gone"), join(root, "gone"))).toBe(join(root, "gone"));
  });
});

describe("worktrees fold into their repository (ADR-043)", () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "al-wt-"));
    // main checkout, a live Claude Code worktree inside it, and a live `git worktree add` outside it
    mkdirSync(join(home, "app", ".git", "worktrees", "agent-7"), { recursive: true });
    mkdirSync(join(home, "app", ".git", "worktrees", "side"), { recursive: true });
    mkdirSync(join(home, "app", ".claude", "worktrees", "agent-7", "src"), { recursive: true });
    writeFileSync(join(home, "app", ".claude", "worktrees", "agent-7", ".git"), `gitdir: ${join(home, "app", ".git", "worktrees", "agent-7")}\n`);
    mkdirSync(join(home, "side-checkout", "lib"), { recursive: true });
    writeFileSync(join(home, "side-checkout", ".git"), "gitdir: ../app/.git/worktrees/side\n");
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it("recognizes a Claude Code worktree by path, live or deleted, at any depth inside it", () => {
    expect(worktreeOf(join(home, "app", ".claude", "worktrees", "agent-7", "src"), home)).toEqual({ repo: join(home, "app"), name: "agent-7" });
    expect(worktreeOf(join(home, "gone", ".claude", "worktrees", "agent-9"), home)).toEqual({ repo: join(home, "gone"), name: "agent-9" });
  });

  it("recognizes a live worktree elsewhere by its .git file, relative gitdir included", () => {
    expect(worktreeOf(join(home, "side-checkout", "lib"), home)).toEqual({ repo: join(home, "app"), name: "side-checkout" });
  });

  it("is null for a main checkout and for a plain directory", () => {
    expect(worktreeOf(join(home, "app"), home)).toBeNull();
    expect(worktreeOf(join(home, "elsewhere"), home)).toBeNull();
  });

  it("folds live, deleted, and outside worktrees into the repository, main sessions included", () => {
    const db = freshDb();
    addProject(db, join(home, "app"));
    addProject(db, join(home, "app", ".claude", "worktrees", "agent-7"));
    addProject(db, join(home, "app", ".claude", "worktrees", "agent-8")); // removed after its run
    addProject(db, join(home, "side-checkout"));
    const r = canonicalizeProjects(db, { homeDir: home });
    expect(r.merged).toBe(3);
    expect(paths(db)).toEqual([join(home, "app")]);
  });

  it("mints the repository's row when only its worktrees were ever observed", () => {
    const db = freshDb();
    addProject(db, join(home, "app", ".claude", "worktrees", "agent-7", "src"));
    canonicalizeProjects(db, { homeDir: home });
    expect(paths(db)).toEqual([join(home, "app")]);
  });
});

describe("projectFolders mapping (ADR-044)", () => {
  const map = (folder: string, project: string) => [{ folder: join(root, folder), project: join(root, project) }];

  it("folds a clone under a mapped folder into the project, though it has its own .git directory", () => {
    mkdirSync(join(root, "repo-items", "item-1", ".git"), { recursive: true });
    const db = freshDb();
    addProject(db, join(root, "repo-items", "item-1"));
    canonicalizeProjects(db, { homeDir: root, folders: map("repo-items", "repo") });
    expect(paths(db)).toEqual([join(root, "repo")]);
  });

  it("folds a deleted clone, and a session in a subdirectory of one", () => {
    const db = freshDb();
    addProject(db, join(root, "repo-items", "gone"));
    addProject(db, join(root, "repo-items", "gone", "src"));
    canonicalizeProjects(db, { homeDir: root, folders: map("repo-items", "repo") });
    expect(paths(db)).toEqual([join(root, "repo")]);
  });

  it("leaves a sibling folder that only shares the name's prefix alone", () => {
    const db = freshDb();
    addProject(db, join(root, "repo-items-old", "item-1"));
    canonicalizeProjects(db, { homeDir: root, folders: map("repo-items", "repo") });
    expect(paths(db)).toEqual([join(root, "repo-items-old", "item-1")]);
  });

  it("resolves the mapped project to its own root, and prefers the longest folder", () => {
    const db = freshDb();
    addProject(db, join(root, "tasks", "a"));
    addProject(db, join(root, "tasks", "inner", "b"));
    canonicalizeProjects(db, {
      homeDir: root,
      folders: [...map("tasks", "repo/packages/lib"), ...map("tasks/inner", "ws/inner")],
    });
    expect(paths(db)).toEqual([join(root, "repo"), join(root, "ws", "inner")]);
  });

  it("keeps a project that sits inside the folder mapped to it", () => {
    const db = freshDb();
    addProject(db, join(root, "ws", "inner"));
    addProject(db, join(root, "ws", "task-1"));
    canonicalizeProjects(db, { homeDir: root, folders: map("ws", "ws/inner") });
    expect(paths(db)).toEqual([join(root, "ws", "inner")]);
  });
});
