/**
 * The question above the input when an agent needs the user's permission. It stays
 * there, outside the conversation, so that it cannot scroll out of view.
 */
import { createFileLinkButton, renderChangeBlock } from "./markdown";
import type { ApprovalDecision, ApprovalRequest } from "./types";

export interface ApprovalCardOptions {
  /** "chat" or "team", for the option that lasts. */
  scope: string;
  onReply: (id: string, decision: ApprovalDecision) => Promise<void>;
  onOpenFile: (path: string) => void;
}

/** The next question takes the place of this one: a double click must not answer both. */
const GUARD_MS = 450;

const FILE_TOOLS = ["edit", "multiedit", "write", "notebookedit"];

export class ApprovalCard {
  public readonly element = make("div", "cc-approval");
  private shownId = "";
  private countEl = make("span", "cc-approval-count");

  constructor(private readonly options: ApprovalCardOptions) {
    this.element.hidden = true;
    this.element.setAttribute("role", "group");
    this.element.setAttribute("aria-live", "polite");
  }

  public update(requests: ApprovalRequest[]): void {
    const request = requests[0];
    this.countEl.textContent = requests.length > 1 ? `1 of ${requests.length}` : "";
    if ((request?.id ?? "") === this.shownId) return;
    this.shownId = request?.id ?? "";
    this.element.hidden = !request;
    this.element.replaceChildren(...(request ? this.build(request) : []));
  }

  private build(request: ApprovalRequest): HTMLElement[] {
    const { toolName, title, details, isCommand, filePath, diff, reason, remembers } = request;
    const who = request.agent ? `@${request.agent}` : "Claude";
    const isFile = Boolean(filePath) && FILE_TOOLS.includes(toolName.toLowerCase());
    const question = isCommand
      ? `Allow ${who} to run this command?`
      : isFile
        ? `Allow ${who} to change this file?`
        : `Allow ${who} to use ${toolName}?`;
    this.element.setAttribute("aria-label", question);

    const head = make("div", "cc-approval-head");
    head.append(make("strong", "", question), this.countEl);
    const parts = [head];
    if (isCommand && title && title !== details) parts.push(make("div", "cc-approval-note", title));
    if (isFile) parts.push(createFileLinkButton(filePath!, this.options.onOpenFile));
    if (isFile && diff) parts.push(renderChangeBlock(diff));
    else if (!isFile) parts.push(make("div", "cc-approval-details", details));
    if (reason) parts.push(make("div", "cc-approval-note", reason));

    const actions = make("div", "cc-approval-actions");
    const add = (decision: ApprovalDecision, label: string, extra = "") => {
      const btn = make("button", `cc-approval-btn is-${decision}`) as HTMLButtonElement;
      btn.type = "button";
      btn.disabled = true;
      btn.append(make("span", "", label));
      if (extra) btn.append(make("code", "", extra));
      btn.addEventListener("click", () => {
        setDisabled(true);
        // Still open if the answer did not arrive, so it can be tried again
        void this.options.onReply(request.id, decision).catch(() => setDisabled(false));
      });
      actions.appendChild(btn);
    };
    const setDisabled = (disabled: boolean) => {
      for (const btn of actions.querySelectorAll("button")) btn.disabled = disabled;
    };
    add("allow", "Allow once");
    if (remembers.length > 0) {
      add("always", `Allow in this ${this.options.scope}:`, remembers.join(", "));
    }
    add("deny", "Deny");
    window.setTimeout(() => setDisabled(false), GUARD_MS);
    parts.push(actions);
    return parts;
  }
}

function make(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
