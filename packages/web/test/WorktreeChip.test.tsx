/** The worktree a session ran in shows as a chip on the session header (ADR-043), and not at all when
 * there is none or the server predates the field. */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionDetail } from "../src/api";
import { SessionHeader } from "../src/transcript/SessionHeader";

afterEach(cleanup);

const detail = (worktree?: string | null): SessionDetail =>
  ({
    session: {
      id: "s1", title: "t", worktree, source_id: "src", project_path: "/work/acme", is_sidechain: 0, event_count: 1, tokens: 0,
      token_split: { input: 0, output: 0, cache_creation: 0, cache_read: 0 }, cost: 0, unpriced_models: [],
      tool_call_count: 0, tool_error_count: 0, tool_rejection_count: 0, tool_failure_count: 0, duration_ms: null, started_at: null,
    },
    turns: [], events: [], classification: null, parent: null, continued_from: null, continued_in: [], children: [],
    workflow_runs: [], findings: [], file_changes: [],
  }) as unknown as SessionDetail;

const renderHeader = (d: SessionDetail) =>
  render(
    <MemoryRouter>
      <SessionHeader d={d} />
    </MemoryRouter>,
  );

describe("worktree chip", () => {
  it("shows the worktree beside the project", () => {
    renderHeader(detail("agent-42"));
    expect(screen.getByText(/agent-42/).className).toContain("worktree");
  });

  it("shows nothing without a worktree, or from an older server", () => {
    const { container } = renderHeader(detail(null));
    expect(container.querySelector(".worktree")).toBeNull();
    cleanup();
    expect(renderHeader(detail()).container.querySelector(".worktree")).toBeNull();
  });
});
