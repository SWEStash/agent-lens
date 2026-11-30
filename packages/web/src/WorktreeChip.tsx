/** The git worktree a session ran in (ADR-043). Its project is the repository, so the chip is where
 * the worktree stays visible. */
export function WorktreeChip({ name }: { name: string }) {
  return (
    <span className="tag worktree" data-tip="Ran in this git worktree of the project">
      ⎇ {name}
    </span>
  );
}
