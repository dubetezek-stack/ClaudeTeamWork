/**
 * The two pieces of the Teamwork tab next to its input: the conversation, which
 * turns the team's board into messages like those of the Code tab, and the
 * panel with the details of one agent.
 */
import { readAnswerJson, splitAgentLog, type AgentLogBlock } from "../shared/agent-log";
import { classifyMemberStatus } from "./graph";
import { createFileLinkButton, renderDiffBlock, renderMarkdown, type MarkdownRenderCallbacks } from "./markdown";
import { agentModelName, memberEffortName } from "./model-name";
import type {
  ChatItemAttachment,
  ClaudeModelInfo,
  TeamBoardPost,
  TeamMember,
  TeamRunSummary,
} from "./types";
import { describeUsage, sumUsage, usageTooltip } from "./usage-view";

export interface TeamConversationOptions {
  markdown: () => MarkdownRenderCallbacks;
  onOpenAgent: (name: string) => void;
  onCopy: (text: string) => void;
  buildErrorCard: (text: string, title?: string) => HTMLElement;
  buildAttachments: (attachments: ChatItemAttachment[]) => HTMLElement;
}

/** The graph shows everyone; a large team would push the conversation away. */
const MAX_LIVE_LINES = 8;
const PLAN_POST = /^@all Plan ready \(\d+ workers\): ([^]*)\nVerification criteria: ([^]*)$/;
const BRIEF_POST = /^@\S+ \[(.*)\]\n(.*)\n\n([^]*)$/;
const QUEUED_POST = /^@user Message queued\./;

export class TeamConversation {
  public readonly element = make("div", "cc-chat-stream");

  /** Posts never change, so each is drawn once: open sections and selected text survive updates. */
  private readonly postsEl = make("div", "cc-team-posts");
  /** What the lead is writing to the user, until its message is on the board. */
  private readonly replyEl = make("div", "cc-msg-assistant is-live");
  private readonly liveEl = make("div", "cc-team-live");
  private lastSeq = 0;
  private lastKind = "";
  private liveSignature = "";
  private replyText = "";
  /** Task list of the latest plan; the briefs that follow it go inside. */
  private tasksEl: HTMLElement | null = null;
  private queued: { el: HTMLElement; names: string[] } | null = null;

  constructor(private readonly options: TeamConversationOptions) {
    this.replyEl.hidden = true;
    this.element.append(this.postsEl, this.replyEl, this.liveEl);
  }

  public clear(): void {
    this.postsEl.textContent = "";
    this.renderReply("");
    this.liveEl.textContent = "";
    this.lastSeq = 0;
    this.liveSignature = "";
    this.tasksEl = null;
    this.queued = null;
  }

  /** Shows something other than a run, such as the welcome text. */
  public showEmpty(content: HTMLElement): void {
    this.clear();
    this.postsEl.appendChild(content);
  }

  public update(
    members: TeamMember[],
    posts: Iterable<TeamBoardPost>,
    active: boolean,
    /** Why the finished run is not a success. */
    problem: string | undefined,
    forceScroll: boolean
  ): void {
    const box = this.element;
    const follow = forceScroll || box.scrollHeight - box.scrollTop - box.clientHeight < 90;

    const fresh = [...posts].filter((p) => p.seq > this.lastSeq).sort((a, b) => a.seq - b.seq);
    for (const post of fresh) {
      this.lastKind = post.kind;
      if (this.lastSeq === 0) this.postsEl.textContent = "";
      this.lastSeq = post.seq;
      this.addPost(post);
    }
    this.renderReply((active && members.find((m) => m.role === "lead")?.replyText) || "");
    this.renderLive(members, active, this.lastKind === "error" ? undefined : problem);

    if (follow) box.scrollTop = box.scrollHeight;
  }

  private renderReply(text: string): void {
    if (text === this.replyText) return;
    this.replyText = text;
    this.replyEl.hidden = !text;
    this.replyEl.textContent = "";
    if (!text) return;
    const head = make("div", "cc-msg-assistant-head");
    const role = button("cc-team-role", "@lead", () => this.options.onOpenAgent("lead"));
    role.title = "Show this agent";
    head.append(role);
    this.replyEl.append(head, renderMarkdown(text, this.options.markdown()));
  }

  private addPost(post: TeamBoardPost): void {
    const from = bare(post.from);
    const to = bare(post.to);

    if (QUEUED_POST.test(post.text)) {
      this.addQueued(from);
      return;
    }
    this.queued = null;

    if (from === "user") {
      if (post.kind === "brief") this.addUserMessage(post, to);
      else this.add(make("div", "cc-meta-footer", withoutHandle(post.text)));
      return;
    }

    const plan = from === "lead" ? PLAN_POST.exec(post.text) : null;
    if (plan) {
      this.addPlan(post, plan[1], plan[2]);
      return;
    }
    const brief = from === "lead" && post.kind === "brief" ? BRIEF_POST.exec(post.text) : null;
    if (brief && this.tasksEl) {
      this.addTask(to, brief[1], brief[2], brief[3]);
      return;
    }

    const text = withoutHandle(post.text);
    if (from === "lead") {
      if (post.kind === "error") this.add(this.options.buildErrorCard(text));
      else this.addMessage(post, "@lead", text);
    } else if (from === "verifier" && (to === "all" || to === "user")) {
      const passed = /^\s*\[verified\]/i.test(text);
      const label = passed ? "@verifier · Checked ✓" : post.kind === "error" ? "@verifier · Problems found" : "@verifier";
      this.addMessage(post, label, withoutTag(text), post.kind === "error" ? "is-error" : passed ? "is-ok" : "");
    } else if (from === "verifier") {
      this.addEvent("verifier", "is-fix", `asked @${to} for a fix`, withoutTag(text));
    } else {
      const state = post.kind === "error" ? "is-error" : post.kind === "done" ? "is-done" : "";
      const body = withoutTag(text);
      // Replies to the user and failures are worth reading without a click
      this.addEvent(from, state, firstLine(body), body, to !== "verifier" || post.kind === "error");
    }
  }

  private add(node: HTMLElement): void {
    this.postsEl.appendChild(node);
  }

  private addUserMessage(post: TeamBoardPost, to: string): void {
    const bubble = make("div", "cc-msg-user");
    const text = userPromptText(post);
    const showTo = to !== "team" && post.seq > 1;
    if (showTo) {
      bubble.appendChild(
        make("div", "cc-msg-user-meta", to === "all" ? "To all workers" : `To @${to}`)
      );
    }
    if (post.attachments) bubble.appendChild(this.options.buildAttachments(post.attachments));
    // Files may be sent without any text
    if (text) {
      const copy = button("cc-btn-xs cc-msg-copy", "Copy", () => this.options.onCopy(text));
      copy.title = "Copy this prompt";
      copy.setAttribute("aria-label", "Copy this prompt");
      bubble.append(make("div", "cc-msg-user-text", text), copy);
    }
    this.add(bubble);
  }

  private addMessage(post: TeamBoardPost, label: string, text: string, state = ""): HTMLElement {
    const card = make("div", `cc-msg-assistant ${state}`.trim());
    const head = make("div", "cc-msg-assistant-head");
    const role = button("cc-team-role", label, () => this.options.onOpenAgent(bare(post.from)));
    role.title = "Show this agent";
    head.append(role);
    card.append(
      head,
      renderMarkdown(text, this.options.markdown()),
      button("cc-btn-xs cc-msg-copy", "Copy", () => this.options.onCopy(text))
    );
    this.add(card);
    return card;
  }

  private addPlan(post: TeamBoardPost, summary: string, criteria: string): void {
    const card = this.addMessage(post, "@lead · Plan", summary);
    this.tasksEl = make("div", "cc-team-tasks");
    const check = this.section("How it will be checked", criteria);
    check.classList.add("cc-team-check");
    card.append(this.tasksEl, check);
  }

  private addTask(name: string, title: string, files: string, instructions: string): void {
    const task = this.section("", `${files}\n\n${instructions}`);
    task.querySelector("summary")!.append(this.agentLink(name), make("span", "cc-team-line", title));
    this.tasksEl!.appendChild(task);
  }

  private addEvent(name: string, state: string, line: string, body: string, open = false): void {
    const event = this.section("", body);
    event.classList.add("cc-team-event");
    if (state) event.classList.add(state);
    event.open = open;
    event
      .querySelector("summary")!
      .append(make("span", "cc-team-dot"), this.agentLink(name), make("span", "cc-team-line", line));
    this.add(event);
  }

  /** Several agents usually queue the same message, so they share one line. */
  private addQueued(name: string): void {
    if (!this.queued) {
      this.queued = { el: make("div", "cc-meta-footer"), names: [] };
      this.add(this.queued.el);
    }
    this.queued.names.push(`@${name}`);
    this.queued.el.textContent = `${this.queued.names.join(", ")} will read it after the current step`;
  }

  private section(title: string, body: string): HTMLDetailsElement {
    const details = document.createElement("details");
    details.className = "cc-team-section";
    const summary = document.createElement("summary");
    summary.textContent = title;
    details.append(summary, renderMarkdown(body, this.options.markdown()));
    return details;
  }

  private agentLink(name: string): HTMLElement {
    const link = button("cc-team-agent", `@${name}`, () => this.options.onOpenAgent(name));
    link.title = "Show this agent";
    return link;
  }

  /** What each agent is doing now, or a problem that the last message does not tell. */
  private renderLive(members: TeamMember[], active: boolean, problem?: string): void {
    const working = active ? members.filter((m) => classifyMemberStatus(m.status) === "working") : [];
    const signature = JSON.stringify([active, problem, working.map((m) => [m.name, m.currentActivity, isToolActivity(m)])]);
    if (signature === this.liveSignature) return;
    this.liveSignature = signature;

    this.liveEl.textContent = "";
    for (const m of working.slice(0, MAX_LIVE_LINES)) {
      const row = make("div", "cc-team-now");
      row.append(
        make("span", "cc-status-dot working"),
        this.agentLink(bare(m.name)),
        activityLine(m)
      );
      this.liveEl.appendChild(row);
    }
    if (working.length > MAX_LIVE_LINES) {
      const more = working.length - MAX_LIVE_LINES;
      this.liveEl.appendChild(make("div", "cc-meta-footer", `and ${more} more working`));
    }
    if (!active && problem) {
      this.liveEl.appendChild(this.options.buildErrorCard(problem, "Not everything worked"));
    }
    if (active && working.length === 0) {
      this.liveEl.appendChild(make("div", "cc-meta-footer", "Starting the next agent…"));
    }
  }
}

export interface AgentPanelOptions {
  onMessage: (name: string) => void;
  onStop: (name: string) => void;
  onOpenFile: (path: string) => void;
  markdown: () => MarkdownRenderCallbacks;
  onClose: () => void;
  getModels: () => ClaudeModelInfo[];
}

export class AgentPanel {
  public readonly element = make("aside", "cc-agent-panel");

  private readonly nameEl = make("span", "cc-member-name");
  private readonly statusEl = make("span", "cc-status-pill");
  private readonly infoEl = make("div", "cc-agent-info");
  private readonly outputEl = make("div", "cc-agent-output");
  private readonly stopBtn: HTMLButtonElement;
  private current: string | null = null;
  private signature = "";
  /** The blocks on screen, so that only those that changed are drawn again. */
  private outputBlocks: string[] = [];

  constructor(private readonly options: AgentPanelOptions) {
    this.element.hidden = true;
    this.element.setAttribute("aria-label", "Agent details");

    const close = button("cc-btn-xs", "✕", () => this.options.onClose());
    close.setAttribute("aria-label", "Close agent details");
    const head = make("div", "cc-agent-head");
    head.append(this.nameEl, this.statusEl, close);

    const act = (run: (name: string) => void) => () => {
      if (this.current) run(this.current);
    };
    this.stopBtn = button("cc-btn-stop", "■ Stop", act(this.options.onStop));
    const actions = make("div", "cc-agent-actions");
    actions.append(button("cc-btn-xs", "Message this agent", act(this.options.onMessage)), this.stopBtn);

    this.element.append(head, actions, this.infoEl, make("div", "cc-agent-label", "Live output"), this.outputEl);
    this.element.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") this.options.onClose();
    });
  }

  /** Shows the agent, or hides the panel when it is not in the team. */
  public show(member: TeamMember | undefined): void {
    this.element.hidden = !member;
    const changed = this.current !== (member?.name ?? null);
    this.current = member?.name ?? null;
    if (!member) return;

    const model = agentModelName(member, this.options.getModels());
    const { outputText, liveText, replyText: _, ...about } = member;
    const signature = JSON.stringify([about, model]);
    // The text grows several times a second, and the rest must not be drawn again with it
    if (changed || signature !== this.signature) {
      this.signature = signature;
      this.renderAbout(member, model);
    }

    const out = this.outputEl;
    const follow = changed || out.scrollHeight - out.scrollTop - out.clientHeight < 40;
    const log = (outputText || (liveText ? "" : member.summary) || "").trim();
    this.renderOutput(log || (liveText ? "" : "Nothing yet."), liveText?.trim() ?? "");
    if (follow) out.scrollTop = out.scrollHeight;
  }

  private renderAbout(member: TeamMember, model: string): void {
    const state = classifyMemberStatus(member.status);
    this.nameEl.textContent = `@${bare(member.name)}`;
    this.nameEl.title = this.nameEl.textContent;
    this.statusEl.className = `cc-status-pill status-${state}`;
    this.statusEl.textContent = state === "skipped" ? "Skipped" : member.status;
    this.stopBtn.hidden = state !== "working";

    this.infoEl.textContent = "";
    if (member.taskTitle) this.infoEl.appendChild(make("div", "cc-member-task", member.taskTitle));
    const effort = memberEffortName(member);
    const effortText = !effort || effort === "Default effort" ? effort : `${effort} effort`;
    const modelText = [model || "Default", effortText].filter(Boolean).join(" · ");
    this.addInfo("Model", make("span", "", modelText));
    if (member.ownedFiles.length > 0) {
      const files = make("div", "cc-owned-files");
      files.append(...member.ownedFiles.map((f) => createFileLinkButton(f, this.options.onOpenFile)));
      this.addInfo("Files", files);
    }
    if (member.currentActivity) this.addInfo("Now", activityLine(member));
    const spent = describeUsage(member.usage, member.costUsd);
    if (spent) {
      const value = make("span", "", spent);
      value.title = usageTooltip(member.usage);
      this.addInfo("Spent", value);
    }
  }

  /** The log mostly grows at its end, so what is above keeps its place and its selected text. */
  private renderOutput(log: string, live: string): void {
    const parts: PanelBlock[] = splitAgentLog(log);
    if (live) parts.push({ kind: "live", text: live });
    const blocks = parts.map((part) => JSON.stringify(part));
    let same = 0;
    while (same < blocks.length && blocks[same] === this.outputBlocks[same]) same++;
    const out = this.outputEl;
    if (same === blocks.length && same === this.outputBlocks.length) return;
    const { scrollTop } = out;
    while (out.childNodes.length > same) out.lastChild!.remove();
    const markdown = this.options.markdown();
    out.append(...parts.slice(same).map((part) => renderPanelBlock(part, markdown)));
    this.outputBlocks = blocks;
    out.scrollTop = scrollTop;
  }

  private addInfo(label: string, value: HTMLElement): void {
    const row = make("div", "cc-agent-row");
    row.append(make("span", "cc-agent-label", label), value);
    this.infoEl.appendChild(row);
  }
}

type PanelBlock = AgentLogBlock | { kind: "live"; text: string };

function renderPanelBlock(block: PanelBlock, markdown: MarkdownRenderCallbacks): HTMLElement {
  if (block.kind === "tool") {
    const row = make("div", "cc-log-tool");
    const line = make("div", "cc-log-line");
    line.append(make("span", "cc-tool-dot"), toolLabel(block.label));
    row.appendChild(line);
    if (block.command) row.appendChild(make("div", "cc-log-command", block.command));
    if (block.change) row.appendChild(renderDiffBlock(block.change));
    return row;
  }
  if (block.kind === "error") return make("div", "cc-log-error", block.text);
  const card = make("div", `cc-msg-assistant${block.kind === "live" ? " is-live" : ""}`);
  const text = readAnswerJson(block.text) ?? block.text;
  // The lead's plan for the team, which is JSON
  card.appendChild(
    /^\s*\{/.test(text) ? make("pre", "cc-log-data", text) : renderMarkdown(text, markdown)
  );
  return card;
}

/** "Bash: Run the tests", with the name of the tool muted and what it does in bold. */
function toolLabel(label: string): HTMLElement {
  const at = label.indexOf(": ");
  const node = make("span", "cc-tool-label");
  if (at > 0) node.append(make("span", "cc-tool-name", label.slice(0, at)), " ");
  node.append(make("strong", "cc-tool-title", at > 0 ? label.slice(at + 2) : label));
  return node;
}

/** The activity may also be a sentence, which can have a colon too. */
function isToolActivity(member: TeamMember): boolean {
  return Boolean(member.currentActivity) && member.recentTools.at(-1) === member.currentActivity;
}

function activityLine(member: TeamMember): HTMLElement {
  const text = member.currentActivity || "Working…";
  const line = make("span", "cc-team-line");
  line.title = text;
  line.append(isToolActivity(member) ? toolLabel(text) : text);
  return line;
}

/** Everything the run spent, with the workers of earlier requests. */
export function teamSpending(run: TeamRunSummary, members: TeamMember[]) {
  return {
    usage: sumUsage([run.pastUsage, ...members.map((m) => m.usage)]),
    costUsd: members.reduce((sum, m) => sum + (m.costUsd ?? 0), run.pastCostUsd ?? 0),
  };
}

function make(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const node = make("button", className, text) as HTMLButtonElement;
  node.type = "button";
  node.addEventListener("click", (ev) => {
    // Inside a <summary>, the click must not also open the section
    ev.preventDefault();
    onClick();
  });
  return node;
}

function bare(name: string): string {
  return name.replace(/^@+/, "");
}

/** What the user wrote in a "brief" board post of theirs. */
export function userPromptText(post: TeamBoardPost): string {
  return post.seq === 1 ? post.text.replace(/^@lead Goal:\s*/, "") : withoutHandle(post.text);
}

/** Board texts start with the handle of whom they are for. */
function withoutHandle(text: string): string {
  return text.replace(/^@[\w-]+(?:\s+|$)/, "");
}

function withoutTag(text: string): string {
  return text.replace(/^(?:\s*\[(?:done|verified|failed|fix requested|(?:fix|issues?)\s*:[^\]]*)\])+\s*/i, "");
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "Finished";
  return line.replace(/[`*#]/g, "").trim();
}
