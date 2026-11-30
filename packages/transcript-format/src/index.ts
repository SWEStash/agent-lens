/**
 * @agent-lens/transcript-format — the markup vocabulary Claude Code embeds inside message text.
 *
 * Claude Code wraps some content in XML-ish tags inside an otherwise ordinary user message: slash
 * commands and their local output (`<command-name>`, `<local-command-stdout>`, …) and async-task
 * completions (`<task-notification>`). Three packages need to recognize that markup — ingest, to tell
 * a command's output from a prompt when grouping turns; the server, to read a workflow's completion;
 * and web, to render commands and notifications as cards rather than raw tags. Before this package
 * each kept its own copy, and the server's and web's tag readers were the same regex character for
 * character.
 *
 * **Scope:** this is *surface vocabulary* — the tag names and how to read one — not transcript
 * parsing. How a transcript record is shaped (where text, reasoning, or a queued prompt live) stays
 * behind the `SourceAdapter` seam in `packages/ingest/src/adapters/`, per ADR-008. The distinction
 * matters: adapters own the record; this owns strings that appear *within* message text and that a
 * browser has to re-recognize at render time.
 *
 * **Constraints:** zero dependencies and no `node:` imports, so the browser bundle can import it.
 * `@agent-lens/contracts` deliberately cannot host this — it is a pure-types leaf whose node-free
 * guarantee is structural precisely because it exports no values.
 *
 * It is named for Claude Code on purpose. A second agent would bring its own vocabulary rather than
 * inherit this one.
 */

/** Tags naming a slash-command invocation the user typed. */
export const COMMAND_NAME_TAG = "command-name";
export const COMMAND_MESSAGE_TAG = "command-message";
export const COMMAND_ARGS_TAG = "command-args";

/** The banner Claude Code prepends to a local slash command's transcript block. */
export const COMMAND_CAVEAT_TAG = "local-command-caveat";

/**
 * Tags carrying a slash command's *output*. These ride on a `user` line but are a result, not
 * something the user typed — treating one as a prompt opens a spurious turn (`/login` writes its
 * command and its stdout with the same timestamp, so they are otherwise hard to tell apart).
 */
export const COMMAND_OUTPUT_TAGS = ["local-command-stdout", "local-command-stderr", "command-output"] as const;

/** Tags inside a `<task-notification>` block, posted when an async Workflow or Agent run finishes. */
export const TASK_NOTIFICATION_TAG = "task-notification";
export const TASK_ID_TAG = "task-id";
export const TASK_TOOL_USE_ID_TAG = "tool-use-id";
export const TASK_STATUS_TAG = "status";
export const TASK_SUMMARY_TAG = "summary";
export const TASK_RESULT_TAG = "result";
export const TASK_FAILURES_TAG = "failures";

const COMMAND_OUTPUT_ALTERNATION = COMMAND_OUTPUT_TAGS.join("|");

/** Matches a message whose body *starts* with a command-output tag — i.e. the whole line is a result. */
const COMMAND_RESULT_CARRIER = new RegExp(`^<(?:${COMMAND_OUTPUT_ALTERNATION})>`);

/**
 * True when this message text is a slash command's output rather than a prompt. Anchored at the
 * start so a message that merely *quotes* a tag isn't mistaken for one; a `<command-name>` line is
 * the genuine prompt and is never matched here.
 */
export function isCommandResultCarrier(text: string): boolean {
  return COMMAND_RESULT_CARRIER.test(text.trimStart());
}

/** Read one tag's inner content, trimmed, or null when the tag is absent. Non-greedy, so the first
 * `</tag>` closes it, and dot-all via `[\s\S]` so multi-line bodies (a command's stdout, a task
 * summary) are captured whole. */
export function xmlTag(text: string, tag: string): string | null {
  return text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1]?.trim() ?? null;
}

/** Read the first of the command-output tags present, or null when none is. */
export function commandOutput(text: string): string | null {
  return text.match(new RegExp(`<(?:${COMMAND_OUTPUT_ALTERNATION})>([\\s\\S]*?)</(?:${COMMAND_OUTPUT_ALTERNATION})>`))?.[1]?.trim() ?? null;
}

/**
 * A message one agent sends another — most often a background subagent handing its final report
 * back to the session that started it. Claude Code queues it like a prompt the user typed mid-turn,
 * as `<agent-message from="<agentId>">…</agent-message>`, so without recognizing the tag a subagent's
 * report reads as the user's own words. The `from` id is the subagent's transcript name
 * (`subagents/agent-<agentId>.jsonl`).
 */
export const AGENT_MESSAGE_TAG = "agent-message";

const AGENT_MESSAGE_OPEN = new RegExp(`^<${AGENT_MESSAGE_TAG}\\s+from="([^"]*)"\\s*>`);
const AGENT_MESSAGE_CLOSE = new RegExp(`</${AGENT_MESSAGE_TAG}>\\s*$`);
/** The frame Claude Code puts before a hand-back report; the report itself follows, indented. */
const HANDBACK_MARKER = "[Subagent hand-back]";
const HANDBACK_FRAME_END = "The report follows:";

export interface AgentMessage {
  /** The sending agent's id; its transcript is `agent-<agentId>`. */
  agentId: string;
  /** True for a subagent's final report, as opposed to a message sent mid-run. */
  handback: boolean;
  /** The message itself: for a hand-back, the report without Claude Code's frame and indentation. */
  body: string;
}

/** Read an agent message, or null when the text isn't one. Anchored at the start, like
 * isCommandResultCarrier, so a prompt that merely quotes the tag isn't mistaken for one. */
export function parseAgentMessage(text: string): AgentMessage | null {
  const trimmed = text.trimStart();
  const open = trimmed.match(AGENT_MESSAGE_OPEN);
  if (!open) return null;
  let body = trimmed.slice(open[0].length).replace(AGENT_MESSAGE_CLOSE, "").trim();
  const handback = body.startsWith(HANDBACK_MARKER);
  if (handback) {
    const end = body.indexOf(HANDBACK_FRAME_END);
    body = end >= 0 ? dedent(body.slice(end + HANDBACK_FRAME_END.length)) : body.slice(HANDBACK_MARKER.length).trim();
  }
  return { agentId: open[1], handback, body };
}

/** Strip the indentation every line shares (Claude Code indents a hand-back report two spaces). */
function dedent(text: string): string {
  const lines = text.replace(/^\n+/, "").replace(/\s+$/, "").split("\n");
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^ */)![0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(cut)).join("\n");
}

/** Text the user pasted into a prompt: `<pasted_content id="…">…</pasted_content>`. */
export const PASTED_CONTENT_TAG = "pasted_content";

export type PromptSegment = { kind: "text" | "pasted"; text: string };

const PASTED_BLOCK = new RegExp(`<${PASTED_CONTENT_TAG}(?:\\s[^>]*)?>([\\s\\S]*?)</${PASTED_CONTENT_TAG}>`, "g");

/** Split a prompt into the words the user typed and the blocks they pasted, in order. A prompt with
 * no pasted block comes back as one text segment; empty text between blocks is dropped. */
export function splitPasted(text: string): PromptSegment[] {
  const out: PromptSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(PASTED_BLOCK)) {
    const before = text.slice(last, m.index).trim();
    if (before) out.push({ kind: "text", text: before });
    out.push({ kind: "pasted", text: m[1].replace(/^\n+/, "").replace(/\s+$/, "") });
    last = m.index! + m[0].length;
  }
  const rest = text.slice(last).trim();
  if (rest || out.length === 0) out.push({ kind: "text", text: last === 0 ? text : rest });
  return out;
}

/** The longest title derived from a prompt. A first prompt can be pages long; the session list needs
 * a line. */
export const PROMPT_TITLE_MAX = 80;

export interface PromptTitle {
  title: string;
  /** True for a slash command with no arguments (`/model`, `/clear`): housekeeping that says little
   *  about the session, so a later prompt names it better. */
  bare: boolean;
}

/**
 * A readable one-line name for a session whose agent wrote no title, taken from a prompt: a slash
 * command as `/name args`, otherwise the prompt's words with markup dropped and each pasted block
 * shown as `[pasted]`. Capped at `max` characters, cut at a word boundary when one is near, with `…`.
 * Null when nothing readable is left (a task notification, command output, an empty paste).
 */
export function promptTitle(text: string, max = PROMPT_TITLE_MAX): PromptTitle | null {
  const name = xmlTag(text, COMMAND_NAME_TAG);
  if (name) {
    const args = xmlTag(text, COMMAND_ARGS_TAG);
    return { title: capTitle(args ? `${name} ${args}` : name, max), bare: !args };
  }
  if (isCommandResultCarrier(text) || text.includes(`<${TASK_NOTIFICATION_TAG}>`) || parseAgentMessage(text)) return null;
  const words = splitPasted(text)
    .map((s) => (s.kind === "pasted" ? "[pasted]" : s.text.replace(/<[^>\n]*>/g, " ")))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!words || words === "[pasted]") return null;
  return { title: capTitle(words, max), bare: false };
}

/** Cap a single-line string at `max` characters including the ellipsis, preferring a word boundary
 * in the last third so a word isn't cut mid-way; a very long single word is cut hard. */
function capTitle(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const room = line.slice(0, max - 1);
  const space = room.lastIndexOf(" ");
  return (space >= Math.floor((max * 2) / 3) ? room.slice(0, space) : room).trimEnd() + "…";
}
