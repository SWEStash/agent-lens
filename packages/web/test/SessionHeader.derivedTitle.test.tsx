/**
 * A title derived from the first prompt (the agent recorded none) is styled as derived and explains
 * itself on hover; the agent's own title is not.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionDetail } from "../src/api";
import { SessionHeader } from "../src/transcript/SessionHeader";

afterEach(cleanup);

const detail = (title: string, title_derived?: boolean): SessionDetail =>
  ({
    session: {
      id: "s1", title, title_derived, source_id: "src", project_path: "/work/demo", is_sidechain: 0, event_count: 1, tokens: 0,
      token_split: { input: 0, output: 0, cache_creation: 0, cache_read: 0 }, cost: 0, unpriced_models: [],
      tool_call_count: 0, tool_error_count: 0, tool_rejection_count: 0, tool_failure_count: 0, duration_ms: null, started_at: null,
    },
    turns: [], events: [], classification: null, parent: null, continued_from: null, continued_in: [], children: [],
    workflow_runs: [], findings: [], file_changes: [],
  }) as unknown as SessionDetail;

const heading = (d: SessionDetail) => {
  render(
    <MemoryRouter>
      <SessionHeader d={d} />
    </MemoryRouter>,
  );
  return screen.getByRole("heading", { level: 1 });
};

describe("session header: derived title", () => {
  it("marks a prompt-derived title", () => {
    const h = heading(detail("/work 42 background", true));
    expect(h.textContent).toBe("/work 42 background");
    expect(h.className).toContain("title-derived");
    expect(h.getAttribute("data-tip")).toMatch(/first prompt/);
  });

  it("leaves the agent's own title unmarked, including from an older server", () => {
    expect(heading(detail("Agent title", false)).className).not.toContain("title-derived");
    cleanup();
    expect(heading(detail("Agent title")).getAttribute("data-tip")).toBeNull();
  });
});
