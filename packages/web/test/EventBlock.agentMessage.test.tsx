/**
 * A subagent's hand-back arrives through the user's prompt queue. The transcript must draw it as a
 * subagent card, never as the user speaking, and link to the subagent when its transcript is stored.
 * Pasted blocks inside a real prompt fold to a one-line summary.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { EventNode, SessionChild } from "../src/api";
import { EventBlock } from "../src/transcript/EventBlock";
import { SubagentMapContext } from "../src/transcript/contexts";

afterEach(cleanup);

const HANDBACK = '<agent-message from="a0123">\n[Subagent hand-back] Frame text. The report follows:\n  Found two call sites.\n</agent-message>';

const ev = (over: Partial<EventNode>): EventNode =>
  ({ uuid: "e1", type: "attachment", role: null, timestamp: null, model: null, is_sidechain: 0, text: null, thinking: null, toolCalls: [], ...over }) as unknown as EventNode;

const child = { id: "agent-a0123", title: null, agent_type: "Explore" } as unknown as SessionChild;

function renderEvent(e: EventNode, children: SessionChild[] = []) {
  return render(
    <MemoryRouter>
      <SubagentMapContext.Provider value={new Map(children.map((c) => [c.id, c]))}>
        <EventBlock e={e} />
      </SubagentMapContext.Provider>
    </MemoryRouter>,
  );
}

describe("agent-message hand-back", () => {
  it("renders as a subagent card with the report and a link to the stored subagent", () => {
    renderEvent(ev({ text: HANDBACK }), [child]);
    expect(screen.getByText("Subagent hand-back")).toBeTruthy();
    expect(screen.getByText("Found two call sites.")).toBeTruthy();
    expect(screen.getByText("Explore")).toBeTruthy();
    expect(screen.getByRole("link", { name: /view subagent/ }).getAttribute("href")).toBe("/session/agent-a0123");
    expect(screen.queryByText(/👤/)).toBeNull();
    expect(screen.queryByText(/Frame text/)).toBeNull();
  });

  it("shows the sender id without a link when the subagent isn't stored", () => {
    renderEvent(ev({ text: HANDBACK }));
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("a0123")).toBeTruthy();
  });

  it("leaves a prompt the user typed alone, even if it starts with the tag", () => {
    renderEvent(ev({ type: "user", role: "user", text: '<agent-message from="x">quoted</agent-message>' }));
    expect(screen.queryByText("Subagent hand-back")).toBeNull();
  });
});

describe("pasted content", () => {
  it("folds a pasted block into a summary and keeps the typed words visible", () => {
    const { container } = renderEvent(ev({ type: "user", role: "user", text: 'why does this fail?\n<pasted_content id="1">\nline a\nline b\n</pasted_content>' }));
    expect(screen.getByText("why does this fail?")).toBeTruthy();
    const details = container.querySelector("details.pasted");
    expect(details).not.toBeNull();
    expect(details!.hasAttribute("open")).toBe(false);
    expect(details!.querySelector("summary")!.textContent).toContain("2 lines");
    expect(container.textContent).not.toContain("<pasted_content");
  });
});
