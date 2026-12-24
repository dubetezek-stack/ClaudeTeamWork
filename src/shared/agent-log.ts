/**
 * The log of a Teamwork agent: the engine writes it as plain text, and the panel
 * of the agent reads it back to show each tool call and the text between them.
 *
 *   ▶ [Bash: Run the tests]
 *     $ npm test
 *     | -old line
 *     | +new line
 *
 * The command is there only when the label does not show it, and the change only for edits.
 */
const LOG_TOOL = /^▶ \[(.*)\]$/;
const LOG_COMMAND = /^ {2}\$ (.*)$/;
const LOG_CHANGE = /^ {2}\| (.*)$/;
/** Between two turns, so that a plan does not run into the text of the next one. */
const LOG_TURN = "▶ next turn";
const LOG_ERROR = /^\[Error\] /;

const MAX_LOG_CHARS = 40_000;
/** What is left after a cut, so that the log is not cut again at every new line. */
const KEPT_LOG_CHARS = 32_000;
/** Lines removed or added one after the other that a change shows. */
const MAX_SIDE_LINES = 12;
const MAX_CHANGE_LINES = 60;
const MAX_CHANGE_WIDTH = 240;

export type AgentLogBlock =
  | { kind: "text" | "error"; text: string }
  | { kind: "tool"; label: string; command?: string; change?: string };

export function logToolCall(label: string, command?: string, diff?: string): string {
  const change = diff ? shortChange(diff).map((line) => `  | ${line}\n`) : [];
  return `\n▶ [${label}]\n${command ? `  $ ${command}\n` : ""}${change.join("")}`;
}

export function logNewTurn(log: string): string {
  return log ? `\n${LOG_TURN}\n` : "";
}

/** Adds to a log and drops its oldest part when it gets too long. */
export function appendToLog(log: string, text: string): string {
  const all = log + text;
  if (all.length <= MAX_LOG_CHARS) return all;
  const kept = all.slice(-KEPT_LOG_CHARS);
  const lines = kept.split("\n");
  if (lines.length === 1) return kept;
  // The first line is cut, and what follows may belong to a call that is gone
  let from = 1;
  while (from < lines.length - 1 && LOG_CHANGE.test(lines[from])) from++;
  return lines.slice(from).join("\n");
}

export function splitAgentLog(log: string): AgentLogBlock[] {
  const blocks: AgentLogBlock[] = [];
  let kind: "text" | "error" = "text";
  let plain: string[] = [];
  const endPlain = () => {
    const text = plain.join("\n").replace(/^(?:[ \t]*\n)+|\s+$/g, "");
    if (text) blocks.push({ kind, text });
    kind = "text";
    plain = [];
  };
  const lines = log.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === LOG_TURN) {
      endPlain();
      continue;
    }
    const tool = LOG_TOOL.exec(lines[i]);
    if (!tool) {
      if (LOG_ERROR.test(lines[i])) {
        endPlain();
        kind = "error";
      }
      plain.push(lines[i]);
      continue;
    }
    endPlain();
    const command = LOG_COMMAND.exec(lines[i + 1] ?? "")?.[1];
    if (command !== undefined) i++;
    const change: string[] = [];
    for (let line; (line = LOG_CHANGE.exec(lines[i + 1] ?? "")); i++) change.push(line[1]);
    blocks.push({
      kind: "tool",
      label: tool[1],
      ...(command !== undefined ? { command } : {}),
      ...(change.length > 0 ? { change: change.join("\n") } : {}),
    });
  }
  endPlain();
  return blocks;
}

/** The lines of a unified diff without its headers, with long runs cut. */
function shortChange(diff: string): string[] {
  const out: string[] = [];
  let side = "";
  let run = 0;
  let hidden = 0;
  const endRun = () => {
    if (hidden > 0) out.push(` … ${hidden} more ${hidden === 1 ? "line" : "lines"}`);
    run = 0;
    hidden = 0;
  };
  const lines = diff.split(/\r?\n/);
  if (lines[0]?.startsWith("--- ") && lines[1]?.startsWith("+++ ")) lines.splice(0, 2);
  for (const line of lines) {
    const sign = line.charAt(0);
    if (sign !== side) endRun();
    side = sign;
    if (line.startsWith("@@")) {
      // The line numbers are not those of the file, so they only separate the parts
      if (out.length > 0) out.push(" ⋯");
      continue;
    }
    if (++run > MAX_SIDE_LINES) {
      hidden++;
      continue;
    }
    if (out.length >= MAX_CHANGE_LINES) {
      out.push(" … more changes");
      return out;
    }
    out.push(line.length > MAX_CHANGE_WIDTH ? `${line.slice(0, MAX_CHANGE_WIDTH)}…` : line);
  }
  endRun();
  return out;
}

/**
 * The answer inside the lead's {"answer": "..."}, also while it is still being
 * written. Null when the text is something else.
 */
export function readAnswerJson(text: string): string | null {
  const start = /^\s*(?:```(?:json)?\s*)?\{\s*"answer"\s*:\s*"/.exec(text);
  if (!start) return null;
  const rest = text.slice(start[0].length);
  // Whole characters and escapes only: the end may be half an escape
  const body = /^(?:[^"\\]|\\(?:u[0-9a-fA-F]{4}|[^u]))*/.exec(rest)![0];
  try {
    // A raw line break is not valid JSON, but the lead may write one
    const valid = body.replace(/[\u0000-\u001f]/g, (c) => JSON.stringify(c).slice(1, -1));
    return JSON.parse(`"${valid}"`) as string;
  } catch {
    return null;
  }
}
