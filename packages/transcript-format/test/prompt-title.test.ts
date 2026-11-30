import { describe, it, expect } from "vitest";
import { PROMPT_TITLE_MAX, promptTitle } from "../src/index.js";

describe("promptTitle", () => {
  it("names a slash command by the command and its args", () => {
    expect(promptTitle("<command-message>work</command-message> <command-name>/work</command-name> <command-args>42 background</command-args>")).toEqual({
      title: "/work 42 background",
      bare: false,
    });
    expect(promptTitle("<command-name>/clear</command-name>")).toEqual({ title: "/clear", bare: true });
  });

  it("uses a plain prompt's words, whitespace collapsed", () => {
    expect(promptTitle("  fix the\n\nlogin   redirect ")).toEqual({ title: "fix the login redirect", bare: false });
  });

  it("shows a pasted block as [pasted] and drops other markup", () => {
    expect(promptTitle('why does this fail?\n<pasted_content id="1">\nstack\ntrace\n</pasted_content>')?.title).toBe("why does this fail? [pasted]");
    expect(promptTitle("look at <b>this</b> file")?.title).toBe("look at this file");
  });

  it("caps a long prompt at a word boundary, ellipsis included in the limit", () => {
    const long = "please review ".repeat(40);
    const t = promptTitle(long)!.title;
    expect(t.length).toBeLessThanOrEqual(PROMPT_TITLE_MAX);
    expect(t.endsWith("…")).toBe(true);
    expect(t.slice(0, -1).endsWith("please") || t.slice(0, -1).endsWith("review")).toBe(true);
  });

  it("hard-cuts a single word longer than the cap", () => {
    const t = promptTitle("x".repeat(500))!.title;
    expect(t).toHaveLength(PROMPT_TITLE_MAX);
    expect(t.endsWith("…")).toBe(true);
  });

  it("caps a slash command with huge args too", () => {
    expect(promptTitle(`<command-name>/loop</command-name><command-args>${"a ".repeat(200)}</command-args>`)!.title.length).toBeLessThanOrEqual(PROMPT_TITLE_MAX);
  });

  it("is null when nothing readable is left", () => {
    expect(promptTitle("")).toBeNull();
    expect(promptTitle("<local-command-stdout>ok</local-command-stdout>")).toBeNull();
    expect(promptTitle("<task-notification><status>completed</status></task-notification>")).toBeNull();
    expect(promptTitle('<agent-message from="a1">done</agent-message>')).toBeNull();
    expect(promptTitle('<pasted_content id="1">only a paste</pasted_content>')).toBeNull();
  });
});
