import { describe, it, expect } from "vitest";
import { parseAgentMessage, splitPasted } from "../src/index.js";

describe("parseAgentMessage", () => {
  it("reads a hand-back: sender id, flag, and the report without its frame or indentation", () => {
    const m = parseAgentMessage(
      '<agent-message from="a0123456789abcdef">\n[Subagent hand-back] The text below is a report. The report follows:\n  Found two call sites.\n    - nested\n  Done.\n</agent-message>',
    );
    expect(m).toEqual({ agentId: "a0123456789abcdef", handback: true, body: "Found two call sites.\n  - nested\nDone." });
  });

  it("keeps a non-hand-back message's body as written", () => {
    expect(parseAgentMessage('<agent-message from="abc">\nstill working\n</agent-message>')).toEqual({
      agentId: "abc",
      handback: false,
      body: "still working",
    });
  });

  it("falls back to the text after the marker when the frame has no 'report follows' line", () => {
    expect(parseAgentMessage('<agent-message from="abc">[Subagent hand-back] short</agent-message>')?.body).toBe("short");
  });

  it("is null for a prompt that only quotes the tag", () => {
    expect(parseAgentMessage('what does <agent-message from="x"> mean?')).toBeNull();
    expect(parseAgentMessage("plain prompt")).toBeNull();
  });
});

describe("splitPasted", () => {
  it("separates typed words from pasted blocks, in order", () => {
    expect(splitPasted('look at this\n<pasted_content id="51dd">\nline 1\nline 2\n</pasted_content>\nwhat broke?')).toEqual([
      { kind: "text", text: "look at this" },
      { kind: "pasted", text: "line 1\nline 2" },
      { kind: "text", text: "what broke?" },
    ]);
  });

  it("returns a message without pasted blocks as one untouched text segment", () => {
    expect(splitPasted("  keep  my spacing ")).toEqual([{ kind: "text", text: "  keep  my spacing " }]);
  });

  it("handles a message that is only a paste", () => {
    expect(splitPasted('<pasted_content id="1">x</pasted_content>')).toEqual([{ kind: "pasted", text: "x" }]);
  });
});
