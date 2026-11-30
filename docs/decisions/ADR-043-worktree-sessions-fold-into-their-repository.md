# ADR-043 — Worktree sessions fold into their repository

- Status: Accepted
- Date: 2026-11-30
- Deciders: project owner
- Extends: [ADR-023](ADR-023-canonical-project-roots.md) (rule 1). ADR-023 is otherwise unchanged.

## Context

Claude Code runs some sessions in a git worktree under the repository:
`<repo>/.claude/worktrees/<name>`. `claude --worktree` creates them, and so do background `/work`
style runs and subagents spawned with worktree isolation. ADR-023 rule 1 stops at the nearest
`.git`, and a worktree has a `.git` *file* of its own, so each worktree became a project of its
own, named after its folder (`agent-42`).

In the real store, 7 of 51 projects were worktrees of a single repository. They held 7 main sessions
and 29 subagent sessions. The Project column, the project filter, and per-project cost all split
one piece of work across throwaway names. Sessions that started at the repo root and only then
entered a worktree stayed under the repo, so the same kind of work landed in two places depending
on where it started.

ADR-023 rule 2 can't rescue these either. A worktree removed after its run is a vanished directory
with a main session, which rule 2 deliberately keeps as its own project.

## Decision

**A worktree resolves to the repository it belongs to, ahead of ADR-023 rule 1**
(`canonicalizeProjects` in `packages/ingest/src/canonicalize.ts`):

1. **By path:** a cwd at or under `<X>/.claude/worktrees/<name>` resolves to the canonical root of
   `<X>`, whether or not the worktree still exists. The layout is Claude Code's own, so the path
   alone is enough evidence, and deleted worktrees fold the same way as live ones.
2. **By `.git` file:** for any other directory on disk, if the nearest `.git` is a file reading
   `gitdir: <main>/.git/worktrees/<name>`, it resolves to the canonical root of `<main>`. This
   covers worktrees created outside the repository with `git worktree add`, but only while they
   exist. A deleted worktree outside `.claude/worktrees` can't be told apart from any other deleted
   directory, so it falls through to ADR-023 as before.

**The worktree is kept as session metadata:** `sessions.worktree` (schema v20) holds its name.
Ingest takes the name from the session's last cwd, using the same two rules. The session list and
the session view show it as a `worktree` chip beside the model.

Like the rest of ADR-023, the fold is global and re-runs on every ingest, so an existing store
folds its worktree projects on its next incremental run. The `worktree` column needs
`ingest --full`.

## Consequences

**Good**

- A repository's sessions sit under one project, whichever directory each one ran in. On the real
  store that is 51 → 44 projects.
- Per-project counts, cost, and the `write_outside_project` rule see the repository as the project.
  A worktree session editing the main checkout is no longer an outside write.
- The worktree name stays visible where it helps, on the session itself.

**Bad / accepted**

- A repository that really lives at `…/.claude/worktrees/<name>` without being a worktree would
  fold into its parent. That would be a strange place for one, and it is only rule 1 that assumes so.
- The `.git`-file rule depends on the disk, as ADR-023 does. A worktree outside the repo that has
  since been deleted stays its own project.
- Findings can move on re-derive where the project root changed, as with ADR-023.

## Alternatives considered

- **Keep worktrees as projects and group them in the UI**: every filter and roll-up would have to
  learn the grouping, which is the query-time folding ADR-023 already rejected.
- **Fold by branch name** (`worktree-<name>`): the branch is a naming habit of one launcher, not a
  property of the directory. It would miss worktrees on other branches and fold anything that
  borrows the prefix.
- **Rule 2 for main sessions too**: removing the main-session gate would also fold deleted
  independent repositories into their parent folders, the failure ADR-023 gates against.
