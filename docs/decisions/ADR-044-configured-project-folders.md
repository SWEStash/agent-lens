# ADR-044 — A config key maps a folder to its project

- Status: Accepted
- Date: 2026-12-24
- Deciders: project owner
- Extends: [ADR-023](ADR-023-canonical-project-roots.md) and
  [ADR-043](ADR-043-worktree-sessions-fold-into-their-repository.md). Both are otherwise unchanged.

## Context

Some tools give each task its own full clone, in a folder beside the repository:
`<parent>/acme-items/item-42` for `<parent>/acme`. A clone keeps its branches apart from the main
checkout, which a worktree does not, so an orchestrator that doesn't trust its sessions with the
main checkout's refs has a reason to prefer one.

ADR-023 rule 1 makes each clone a project named after its folder. ADR-043 can't help, because a clone
has a complete `.git` directory and no pointer to another repository. It may also have no remote,
and it is deleted once the task is closed. Neither the disk nor the transcript records whose clone it is.

## Decision

**`projectFolders` in the config file maps a folder to a project.** A cwd at or under the folder
resolves to the canonical root of the mapped project, ahead of ADR-043 and ADR-023
(`canonicalizeProjects` in `packages/ingest/src/canonicalize.ts`).

- It works by path alone, so live and deleted clones, incremental ingest and a rebuild all agree.
- The longest matching folder wins. A project that sits inside the folder mapped to it stays itself.
- The mapped folder counts as part of the project for `write_outside_project`. Without that, every
  file a session writes in its own clone would be a finding.
- A malformed entry stops the run with an error, because ignoring it would file sessions wrongly.

## Consequences

**Good**

- Per-project sessions, counts and cost include the work done in clones, for any tool that makes them.
- An existing store folds on its next ingest, as with ADR-023.

**Bad / accepted**

- It needs a config entry per project, and an update when the tool moves its folders.
- Changing or removing a mapping needs `ingest --full`: a folded session no longer records the
  project it was folded from.
- A session in one clone that writes to a sibling clone under the same folder is not flagged.
- `exclude` still matches the real path, so excluding a project doesn't exclude its mapped folders.

## Alternatives considered

- **Read the tool's own config** (such as the folder setting in an orchestrator's project file): no
  setup, but it ties ingest to another project's format, and breaks when that setting is left at a
  default.
- **A marker in the clone** naming its repository: gone with the clone, so a rebuild would split the
  sessions off again, and a session can edit it.
- **Match clones by shared commits**: needs both repositories on disk, and files a fork or a second
  checkout someone keeps on purpose under the wrong project.
