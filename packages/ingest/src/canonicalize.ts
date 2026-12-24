/**
 * Canonical project roots (ADR-023) — fold cwd-grained project rows into real project roots.
 *
 * Claude Code stamps one project per distinct cwd, so a session (or a spawned subagent) run from a
 * repo SUBDIRECTORY mints a phantom "project" (`repo/packages/x`, `repo/evals`, …) that pollutes
 * every project filter. This re-runnable, global step resolves each project path to its canonical
 * root and merges the rows:
 *
 *   1. Nearest git root wins — walk up from the cwd (inclusive) looking for `.git` (dir OR file, so
 *      worktrees count), never testing $HOME or above (a dotfiles repo in ~ must not swallow every
 *      non-repo path). Nearest match keeps nested repos distinct: `ws/repo/sub` folds to `ws/repo`,
 *      not to `ws`.
 *   2. Fallback: nearest OBSERVED ancestor project — for non-git workspace dirs (`ws/.local` → `ws`
 *      when `ws` was itself a session cwd), resolved to that ancestor's own canonical root. Applies
 *      when the path still exists on disk, OR when the project holds no main session (sidechain
 *      only): for a vanished directory we cannot distinguish a deleted independent repo from a
 *      workspace subdir, so a project a human actually opened (≥1 main session) keeps its identity —
 *      while subagent-only landing spots (spawn cwds, deleted eval/worktree dirs) always fold.
 *   3. Neither → keep the raw cwd (includes $HOME itself and deleted human-opened projects).
 *
 * Ahead of everything, a path at or under a folder the config maps (`projectFolders`, ADR-044) resolves
 * to the mapped project. By path alone, so it holds for separate clones, live or deleted.
 *
 * Ahead of rule 1, a git worktree resolves to the repository it belongs to (ADR-043, `worktreeOf`):
 * by path for Claude Code's `<repo>/.claude/worktrees/<name>`, live or deleted, and by the worktree's
 * `.git` file for one elsewhere that still exists.
 *
 * Merging repoints sessions.project_id (+ file_changes.project_id), refreshes the canonical row's
 * first/last_seen from its merged sessions, and deletes session-less project rows — which also
 * sweeps any true orphans out of the filter dropdowns. Deterministic given the host filesystem;
 * paths that don't exist on this machine simply never match rule 1.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { transaction, type ProjectFolder } from "@agent-lens/core";
import type { DB } from "./db.js";

/** A project's id: a hash of agent + path, so ingest (pipeline.ts) and canonicalization mint the same
 * row for the same cwd. */
export function projectId(agentId: string, path: string): string {
  return createHash("sha1").update(`${agentId}\0${path}`).digest("hex").slice(0, 16);
}

const strip = (p: string) => (p.length > 1 ? p.replace(/\/$/, "") : p);

/** Whether `path` is `dir` or below it. */
export const isWithin = (path: string, dir: string): boolean => path === dir || path.startsWith(dir === "/" ? "/" : dir + "/");

/** Nearest ancestor (inclusive) containing `.git`, walking up to — but never testing — `home`.
 * Null when none is found before hitting home or the filesystem root. */
function nearestGitRoot(path: string, home: string): string | null {
  let cur = strip(path);
  while (cur !== home && cur !== "/" && cur.length > 0) {
    if (existsSync(join(cur, ".git"))) return cur;
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return null;
}

/** Where Claude Code puts the worktrees it creates for a repository. */
const WORKTREES_DIR = "/.claude/worktrees/";
/** Where git keeps a linked worktree's admin dir, as a worktree's `.git` file points to it. */
const GIT_WORKTREES_DIR = "/.git/worktrees/";

export interface Worktree {
  /** The repository's main checkout. */
  repo: string;
  /** The worktree's directory name. */
  name: string;
}

/**
 * The repository a path inside a git worktree belongs to, and the worktree's name (ADR-043). Null
 * when the path is not in a worktree, or is in one that can't be recognized:
 *
 *   - `<repo>/.claude/worktrees/<name>[/…]` is recognized by path alone, so it works after the
 *     worktree is removed.
 *   - Anywhere else, the nearest `.git` (walking up to, never testing, `home`) must be a file
 *     reading `gitdir: <repo>/.git/worktrees/<name>`, which needs the worktree to still exist.
 */
export function worktreeOf(path: string, home: string = strip(homedir())): Worktree | null {
  const p = strip(path);
  const at = p.indexOf(WORKTREES_DIR);
  if (at > 0) {
    const name = p.slice(at + WORKTREES_DIR.length).split("/")[0];
    if (name) return { repo: p.slice(0, at), name };
  }
  for (let cur = p; cur !== home && cur !== "/" && cur.length > 0; cur = dirname(cur)) {
    const dotGit = join(cur, ".git");
    if (!existsSync(dotGit)) continue;
    try {
      if (!statSync(dotGit).isFile()) return null; // a real repository, not a worktree
      const gitdir = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
      if (!gitdir) return null;
      const abs = resolve(cur, gitdir);
      const k = abs.lastIndexOf(GIT_WORKTREES_DIR);
      return k > 0 ? { repo: abs.slice(0, k), name: basename(cur) } : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The cwd a session's project is keyed on: the last one it used, unless that directory no longer
 * exists and the session was opened in one of its ancestors. Then the launch dir decides. A vanished
 * subdirectory can't be folded into its repo once the repo is gone too (rule 2 keeps a deleted dir
 * with a main session as its own project), so a rebuild would otherwise split a session off a project
 * the live store had folded it into while the repo existed. Only the ancestor case changes: a session
 * that moved between sibling repos keeps the one it ended in.
 */
export function sessionCwd(first: string, last: string): string {
  const f = strip(first);
  const l = strip(last);
  if (f === l || existsSync(l)) return last;
  return isWithin(l, f) ? first : last;
}

export interface CanonicalizeResult {
  merged: number; // project rows folded into another
  removed: number; // session-less project rows deleted
}

/**
 * Fold every project row into its canonical root (see module doc). Global and re-runnable on every
 * ingest — the whole table is a few dozen rows — so an already-ingested DB heals on its next run,
 * no --full needed.
 */
export function canonicalizeProjects(db: DB, opts: { homeDir?: string; folders?: ProjectFolder[] } = {}): CanonicalizeResult {
  const home = strip(opts.homeDir ?? homedir());
  // Longest folder first, so a mapping inside another mapped folder wins.
  const folders = [...(opts.folders ?? [])].sort((a, b) => b.folder.length - a.folder.length);
  const rows = db.prepare("SELECT id, agent_id, path FROM projects").all() as Array<{
    id: string;
    agent_id: string;
    path: string;
  }>;
  const byPath = new Map<string, { id: string; agent_id: string }>();
  for (const r of rows) byPath.set(strip(r.path), { id: r.id, agent_id: r.agent_id });

  // Projects with at least one MAIN session — a human opened a session there, so a deleted dir
  // keeps its identity (see rule 2 in the module doc). Sidechain-only projects never block folding.
  const withMains = new Set<string>(
    (db.prepare("SELECT DISTINCT project_id FROM sessions WHERE is_sidechain = 0 AND project_id IS NOT NULL").all() as Array<{ project_id: string }>).map(
      (r) => r.project_id,
    ),
  );

  // Resolve a path to its canonical root. Memoized; the ancestor fallback recurses on a strictly
  // shorter path, so it terminates.
  const memo = new Map<string, string>();
  function canon(path: string): string {
    const p = strip(path);
    const hit = memo.get(p);
    if (hit) return hit;
    memo.set(p, p); // provisional (self) — guards pathological cycles
    let out = p;
    const mapped = folders.find((f) => isWithin(p, f.folder))?.project;
    const wt = p !== home ? worktreeOf(p, home) : null;
    if (mapped && mapped !== p) {
      out = canon(mapped); // ADR-044: the config says whose folder this is
    } else if (wt && strip(wt.repo) !== p) {
      out = canon(wt.repo); // ADR-043: a worktree is its repository's
    } else if (p !== home) {
      const git = nearestGitRoot(p, home);
      if (git) {
        out = git;
      } else if (existsSync(p) || !withMains.has(byPath.get(p)?.id ?? "")) {
        // Rule 2: nearest observed ancestor project, resolved to ITS canonical root. Gated so a
        // DELETED dir folds only when no human ever opened a session there (sidechain-only) —
        // a deleted real repo must keep its identity, not fold into its parent.
        for (let cur = dirname(p); cur !== "/" && cur !== home && cur.length > 0; cur = dirname(cur)) {
          if (byPath.has(cur)) {
            out = canon(cur);
            break;
          }
          if (dirname(cur) === cur) break;
        }
      }
    }
    memo.set(p, out);
    return out;
  }

  let merged = 0;
  const upsertProject = db.prepare(
    `INSERT INTO projects (id, agent_id, path, encoded_dir, first_seen, last_seen)
     VALUES (?, ?, ?, NULL, NULL, NULL) ON CONFLICT(agent_id, path) DO NOTHING`,
  );
  const repointSessions = db.prepare("UPDATE sessions SET project_id = ? WHERE project_id = ?");
  const repointFileChanges = db.prepare("UPDATE file_changes SET project_id = ? WHERE project_id = ?");
  const touched = new Set<string>();

  transaction(db, () => {
    for (const r of rows) {
      const target = canon(r.path);
      if (target === strip(r.path)) continue;
      const targetId = byPath.get(target)?.id ?? projectId(r.agent_id, target);
      if (targetId === r.id) continue;
      // The canonical root may never have been a cwd itself (sessions only ever ran in subdirs) —
      // mint its row exactly as ingest would have.
      if (!byPath.has(target)) {
        upsertProject.run(targetId, r.agent_id, target);
        byPath.set(target, { id: targetId, agent_id: r.agent_id });
      }
      repointSessions.run(targetId, r.id);
      repointFileChanges.run(targetId, r.id);
      touched.add(targetId);
      merged++;
    }
    // Refresh merged roots' seen-range from their (now larger) session set.
    const refresh = db.prepare(
      `UPDATE projects SET
         first_seen = (SELECT MIN(started_at) FROM sessions WHERE project_id = projects.id),
         last_seen  = (SELECT MAX(COALESCE(ended_at, started_at)) FROM sessions WHERE project_id = projects.id)
       WHERE id = ?`,
    );
    for (const id of touched) refresh.run(id);
  })();

  // Session-less rows — both the just-merged sources and any pre-existing orphans — leave the
  // filter dropdowns for good.
  const removed = Number(
    db
      .prepare("DELETE FROM projects WHERE id NOT IN (SELECT DISTINCT project_id FROM sessions WHERE project_id IS NOT NULL)")
      .run().changes,
  );

  return { merged, removed };
}
