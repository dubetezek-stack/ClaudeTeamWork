/**
 * Asks the user before the CLI does something its permission mode does not allow by
 * itself. The CLI sends a `can_use_tool` request on stdout and waits, without spending
 * tokens, until the answer is written to its stdin.
 */
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { describeToolCall } from "./tool-label";
import type { ApprovalDecision, ApprovalRequest, Grants, PermissionMode } from "./types";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const asText = (value: unknown): string => (typeof value === "string" ? value : "");
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "") : [];

/** Tools that need an interface the panel does not have. */
const TERMINAL_ONLY_TOOLS = "AskUserQuestion,EnterPlanMode,ExitPlanMode";

const MAX_DETAIL = 6000;

/** Plan refuses what it does not allow, and Full never asks. */
export function asksUser(mode: PermissionMode | undefined): boolean {
  return mode === "edit" || mode === "auto";
}

/** The prompt goes through stdin too, because the answers do. `denied` tools are never offered. */
export function approvalArgs(grants: Grants | undefined, denied: string[] = []): string[] {
  const args = [
    "--input-format",
    "stream-json",
    "--permission-prompt-tool",
    "stdio",
    "--disallowedTools",
    [TERMINAL_ONLY_TOOLS, ...denied].join(","),
  ];
  if (grants && (grants.allow.length > 0 || grants.directories.length > 0)) {
    args.push(
      "--settings",
      JSON.stringify({
        permissions: { allow: grants.allow, additionalDirectories: grants.directories },
      })
    );
  }
  return args;
}

/** One line of the stream-json input. A command such as /compact only works as plain text. */
export function userMessageLine(content: string | Json[]): string {
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
  })}\n`;
}

/** `Bash(npm test:*)`, written as in the settings of Claude Code. */
function ruleText(rule: Json): string {
  const tool = asText(rule.toolName);
  const content = asText(rule.ruleContent);
  if (!tool || !content) return tool;
  return `${tool}(${content.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")})`;
}

const EDIT_TOOLS = ["Edit", "MultiEdit", "Write", "NotebookEdit"];

/**
 * Allows changes to the files of a folder outside the project. Adding the folder alone only
 * lets the agent read it. Undefined when its name would work as a pattern.
 */
export function folderEditRule(dir: string): Json | undefined {
  const posix = dir.replace(/^([A-Za-z]):[\\/]/, (_, drive: string) => `/${drive.toLowerCase()}/`);
  const folder = (posix === dir ? dir : posix.replace(/\\/g, "/")).replace(/\/+$/, "");
  if (!/^\/[^/]/.test(folder) || /[*?[\]!\\]/.test(folder)) return undefined;
  return { toolName: "Edit", ruleContent: `/${folder}/**` };
}

interface Pending {
  shown: ApprovalRequest;
  input: Json;
  /** What "allow in this chat" adds: rules and folders, never another permission mode. */
  updates: Json[];
  granted: Grants;
}

/** The open requests of one CLI process. */
export class ApprovalDesk {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly child: ChildProcess,
    private readonly workspacePath: string,
    /** Kept by the caller, so that the next process starts with what was allowed. */
    private readonly grants: Grants,
    private readonly describeChange: (tool: string, input: Json) => { filePath?: string; diff?: string }
  ) {}

  public list(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.shown);
  }

  /** Returns whether the event was about permissions. */
  public onEvent(evt: Json): boolean {
    if (evt.type === "control_cancel_request") {
      this.pending.delete(asText(evt.request_id));
      return true;
    }
    if (evt.type !== "control_request") return false;
    const id = asText(evt.request_id);
    const request = isObject(evt.request) ? evt.request : {};
    if (request.subtype !== "can_use_tool" || !isObject(request.input)) {
      // Without an answer the CLI would wait forever
      this.write({ subtype: "error", request_id: id, error: "Not supported by this panel" });
      return true;
    }
    this.pending.set(id, this.read(id, request, request.input));
    return true;
  }

  /** False when the request is no longer open. */
  public reply(id: string, decision: ApprovalDecision): boolean {
    const request = this.pending.get(id);
    if (!request) return false;
    this.pending.delete(id);
    if (decision === "deny") {
      this.answer(id, {
        behavior: "deny",
        message:
          "The user did not allow this. Do not try to get the same result in another way. Go on with what you can do without it, or say what you need.",
      });
      return true;
    }
    const always = decision === "always" && request.updates.length > 0;
    if (always) {
      const add = (list: string[], items: string[]) =>
        list.push(...items.filter((item) => !list.includes(item)));
      add(this.grants.allow, request.granted.allow);
      add(this.grants.directories, request.granted.directories);
    }
    this.answer(id, {
      behavior: "allow",
      updatedInput: request.input,
      ...(always ? { updatedPermissions: request.updates } : {}),
    });
    return true;
  }

  /** Lets the CLI end after its answer, since it waits for more input until then. */
  public close(): void {
    this.pending.clear();
    this.child.stdin?.end();
  }

  private read(id: string, request: Json, input: Json): Pending {
    const toolName = asText(request.tool_name) || "Tool";
    const updates: Json[] = [];
    const granted: Grants = { allow: [], directories: [] };
    /** Shown as "Files in", with their folder. */
    const folderRules: string[] = [];
    for (const s of Array.isArray(request.permission_suggestions) ? request.permission_suggestions : []) {
      if (!isObject(s)) continue;
      if (s.type === "addRules" && s.behavior === "allow" && Array.isArray(s.rules)) {
        const rules = s.rules.filter(isObject).filter((r) => asText(r.toolName));
        if (rules.length === 0) continue;
        granted.allow.push(...rules.map(ruleText));
        updates.push({ type: "addRules", behavior: "allow", rules, destination: "session" });
      } else if (s.type === "addDirectories") {
        const directories = strings(s.directories).filter((dir) => !this.isInWorkspace(dir));
        if (directories.length === 0) continue;
        granted.directories.push(...directories);
        updates.push({ type: "addDirectories", directories, destination: "session" });
        const rules = EDIT_TOOLS.includes(toolName)
          ? directories.map(folderEditRule).filter((rule) => rule !== undefined)
          : [];
        if (rules.length === 0) continue;
        folderRules.push(...rules.map(ruleText));
        updates.push({ type: "addRules", behavior: "allow", rules, destination: "session" });
      }
    }
    const command = asText(input.command);
    const { filePath, diff } = this.describeChange(toolName, input);
    const details = command || filePath || asText(input.url) || JSON.stringify(input, null, 2);
    return {
      input,
      updates,
      granted: { ...granted, allow: [...granted.allow, ...folderRules] },
      shown: {
        id,
        toolName: asText(request.display_name) || toolName,
        title: describeToolCall(toolName, input).label.slice(toolName.length + 2),
        // Cutting it without saying so would hide what is being allowed
        details:
          details.length > MAX_DETAIL
            ? `${details.slice(0, MAX_DETAIL)}\n[... ${details.length - MAX_DETAIL} more characters]`
            : details,
        isCommand: command !== "",
        filePath,
        diff,
        reason: asText(request.decision_reason) || undefined,
        remembers: [
          ...granted.allow,
          ...granted.directories.map((dir) => `Files in ${dir}`),
        ],
      },
    };
  }

  private isInWorkspace(dir: string): boolean {
    // macOS reports its temporary folders with /private in front
    const plain = (p: string) => path.resolve(p).replace(/^\/private(?=\/)/, "");
    const relative = path.relative(plain(this.workspacePath), plain(dir));
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  }

  private answer(id: string, response: Json): void {
    this.write({ subtype: "success", request_id: id, response });
  }

  private write(response: Json): void {
    if (this.child.stdin?.writable) {
      this.child.stdin.write(`${JSON.stringify({ type: "control_response", response })}\n`);
    }
  }
}
