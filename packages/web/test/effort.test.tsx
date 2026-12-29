/** The effort a turn and a session ran at (ADR-045), with "unknown" where none was recorded. */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionDetail, TurnRow } from "../src/api";
import { SessionHeader } from "../src/transcript/SessionHeader";
import { TurnSection } from "../src/transcript/TurnSection";

afterEach(cleanup);

const turn = (seq: number, extra: Partial<TurnRow>): TurnRow => ({
  id: `s:${seq}`, session_id: "s", seq, user_event_uuid: null, prompt_preview: "hi", model: "claude-opus-5",
  started_at: null, ended_at: null, duration_ms: null, ...extra,
});

const turnText = (t: TurnRow) => {
  render(<TurnSection turn={t} events={[]} open={false} onToggle={() => {}} />);
  return screen.getByRole("button").textContent;
};

const headerText = (turns: TurnRow[]) => {
  const d = {
    session: {
      id: "s", title: "t", source_id: "src", project_path: "/work/demo", is_sidechain: 0, event_count: 1, tokens: 0,
      token_split: { input: 0, output: 0, cache_creation: 0, cache_read: 0 }, cost: 0, unpriced_models: [],
      tool_call_count: 0, tool_error_count: 0, tool_rejection_count: 0, tool_failure_count: 0, duration_ms: null, started_at: null,
    },
    turns, events: [], classification: null, parent: null, continued_from: null, continued_in: [], children: [],
    workflow_runs: [], findings: [], file_changes: [],
  } as unknown as SessionDetail;
  return render(<MemoryRouter><SessionHeader d={d} /></MemoryRouter>).container.textContent;
};

describe("turn effort", () => {
  it("shows the recorded effort, and unknown when there is none", () => {
    expect(turnText(turn(0, { effort: "high" }))).toContain("high effort");
    cleanup();
    expect(turnText(turn(0, { effort: null }))).toContain("unknown effort");
  });

  it("shows nothing for a turn no model answered, or from an older server", () => {
    expect(turnText(turn(0, { model: null, effort: null }))).not.toContain("effort");
    cleanup();
    expect(turnText(turn(0, { model: "<synthetic>", effort: null }))).not.toContain("effort");
    cleanup();
    expect(turnText(turn(0, {}))).not.toContain("effort");
  });
});

describe("session effort", () => {
  it("lists each distinct effort once, in the order used", () => {
    expect(headerText([turn(0, { effort: "high" }), turn(1, { effort: "low" }), turn(2, { effort: "high" })])).toContain("high, low effort");
  });

  it("shows unknown when no turn recorded one, and nothing from an older server", () => {
    expect(headerText([turn(0, { effort: null })])).toContain("unknown effort");
    cleanup();
    expect(headerText([turn(0, {})])).not.toContain("effort");
  });
});
