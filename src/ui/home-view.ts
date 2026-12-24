/**
 * Start page: one list, most recent first, with the chats and the teams of the
 * workspace, so that nothing opens by itself when the panel does.
 *
 * Self-contained: it only talks to the outside through HomeViewOptions.
 * The list is left alone when nothing changed, and only changed rows are
 * replaced, because replacing a row between mousedown and mouseup would
 * swallow the click.
 */

import { APP_VERSION_LABEL, APP_VERSION_TOOLTIP } from "./app-version";
import { classifyMemberStatus } from "./graph";
import type { NativeHistoryEntry } from "./history-panel";
import type { ChatSessionSummary, TeamMemberBrief, TeamRunSummary } from "./types";

export interface HomeData {
  sessions: ChatSessionSummary[];
  teamRuns: TeamRunSummary[];
  /** Conversations kept by Claude Code itself; null until first loaded. */
  native: NativeHistoryEntry[] | null;
  nativeError: boolean;
}

export interface HomeViewOptions {
  icon: SVGSVGElement;
  isTeamActive: (status: string) => boolean;
  formatTime: (time: number) => string;
  onOpenChat: (sessionId: string) => void;
  onOpenNative: (claudeSessionId: string) => Promise<void>;
  onOpenTeam: (runId: string) => void;
  onNewChat: () => void;
  onNewTeam: () => void;
}

interface HomeItem {
  key: string;
  type: "Chat" | "Team";
  title: string;
  /** Epoch milliseconds, 0 when there is no usable date */
  time: number;
  state: "running" | "error" | "";
  members: TeamMemberBrief[];
  open: () => void | Promise<void>;
}

interface RowView {
  signature: string;
  root: HTMLLIElement;
}

export class HomeView {
  readonly element: HTMLElement;

  private readonly options: HomeViewOptions;
  private readonly searchInput: HTMLInputElement;
  private readonly errorEl: HTMLElement;
  private readonly listEl: HTMLUListElement;
  private readonly emptyEl: HTMLElement;
  private readonly rows = new Map<string, RowView>();
  private data: HomeData = { sessions: [], teamRuns: [], native: null, nativeError: false };
  private signature = "";
  private filter: HomeItem["type"] | null = null;

  constructor(options: HomeViewOptions) {
    this.options = options;
    this.element = make("section", "cc-view cc-home-view");

    const head = make("div", "cc-home-head");
    const icon = make("span", "cc-home-icon");
    icon.appendChild(options.icon);
    head.append(icon, make("h2", "cc-home-title", "Claude Code + Teamwork"), makeVersion());

    const actions = make("div", "cc-home-actions");
    const newChat = makeButton("cc-btn-primary", "New chat");
    newChat.addEventListener("click", () => options.onNewChat());
    const newTeam = makeButton("cc-btn-primary cc-home-secondary", "New team");
    newTeam.addEventListener("click", () => options.onNewTeam());
    actions.append(newChat, newTeam);

    this.searchInput = make("input", "cc-input-sm cc-home-search");
    this.searchInput.type = "text";
    this.searchInput.placeholder = "Search chats and teams…";
    this.searchInput.autocomplete = "off";
    this.searchInput.spellcheck = false;
    this.searchInput.setAttribute("aria-label", "Search chats and teams");
    this.searchInput.addEventListener("input", () => this.render());

    const filters = make("div", "cc-home-filters");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "Show");
    const choices: Array<[string, HomeItem["type"] | null]> = [["All", null], ["Chats", "Chat"], ["Teams", "Team"]];
    for (const [label, type] of choices) {
      const button = makeButton("cc-home-filter", label);
      button.setAttribute("aria-pressed", String(type === null));
      button.addEventListener("click", () => {
        this.filter = type;
        for (const other of filters.children) other.setAttribute("aria-pressed", String(other === button));
        this.render();
      });
      filters.append(button);
    }

    this.errorEl = make(
      "div",
      "cc-home-error",
      "Could not load Claude Code's conversation history."
    );
    this.errorEl.setAttribute("role", "alert");
    this.errorEl.hidden = true;

    this.listEl = make("ul", "cc-home-list");
    this.emptyEl = make("div", "cc-home-empty");
    this.emptyEl.setAttribute("role", "status");
    this.emptyEl.hidden = true;

    const scroll = make("div", "cc-home-scroll");
    scroll.append(this.errorEl, this.listEl, this.emptyEl);

    const top = make("div", "cc-home-top");
    top.append(head, actions, this.searchInput, filters);
    const author = make("div", "cc-home-author", "Created by Eduardo Betezek Monteiro");
    this.element.append(top, scroll, author, makeVersion("cc-home-list-version"));
  }

  update(data: HomeData): void {
    this.data = data;
    this.render();
  }

  private render(): void {
    const query = this.searchInput.value.trim().toLowerCase();
    const all = this.collectItems().filter((item) => !this.filter || item.type === this.filter);
    const items = query
      ? all.filter((item) =>
          [item.title, ...item.members.map((m) => `@${m.name}`)]
            .join("\n")
            .toLowerCase()
            .includes(query)
        )
      : all;

    const signatures = items.map((item) =>
      JSON.stringify([
        item.key,
        item.type,
        item.title,
        item.time ? this.options.formatTime(item.time) : "",
        item.state,
        item.members.map((m) => [m.name, m.status, m.taskTitle]),
      ])
    );
    const loading = this.data.native === null && !this.data.nativeError;
    const signature = JSON.stringify([signatures, query, this.filter, loading, this.data.nativeError]);
    if (signature === this.signature) return;
    this.signature = signature;

    this.errorEl.hidden = !this.data.nativeError;
    this.emptyEl.hidden = items.length > 0;
    this.emptyEl.textContent = query
      ? "Nothing matches your search."
      : loading
        ? "Loading conversations…"
        : this.filter === "Team"
          ? "No teams yet. Start a new team."
          : this.filter === "Chat"
            ? "No chats yet. Start a new chat."
            : "Nothing here yet. Start a new chat or a new team.";

    const focused = document.activeElement;
    const keys = new Set(items.map((item) => item.key));
    for (const [key, row] of this.rows) {
      if (keys.has(key)) continue;
      row.root.remove();
      this.rows.delete(key);
    }
    items.forEach((item, idx) => {
      let row = this.rows.get(item.key);
      if (!row || row.signature !== signatures[idx]) {
        const next = { signature: signatures[idx], root: this.buildRow(item) };
        if (row) {
          const hadFocus = row.root.contains(focused);
          row.root.replaceWith(next.root);
          if (hadFocus) next.root.querySelector("button")?.focus();
        }
        row = next;
        this.rows.set(item.key, row);
      }
      const current = this.listEl.children[idx];
      if (current !== row.root) this.listEl.insertBefore(row.root, current ?? null);
    });
    // Moving a row drops the focus it had
    if (focused instanceof HTMLElement && focused !== document.activeElement) {
      if (this.listEl.contains(focused)) focused.focus();
    }
  }

  private collectItems(): HomeItem[] {
    const { sessions, teamRuns, native } = this.data;
    const items: HomeItem[] = sessions.map((s) => ({
      key: `chat:${s.id}`,
      type: "Chat",
      title: s.title,
      time: toTime(s.updatedAt ?? s.createdAt),
      state: s.status === "running" ? "running" : s.status === "error" ? "error" : "",
      members: [],
      open: () => this.options.onOpenChat(s.id),
    }));

    const ids = new Set(sessions.map((s) => s.id));
    const claudeIds = new Set(sessions.map((s) => s.claudeSessionId).filter(Boolean));
    for (const entry of native ?? []) {
      if ((entry.sessionId && ids.has(entry.sessionId)) || claudeIds.has(entry.claudeSessionId)) {
        continue;
      }
      items.push({
        key: `native:${entry.claudeSessionId}`,
        type: "Chat",
        title: entry.title || entry.firstPrompt || "Claude Session",
        time: toTime(entry.updatedAt),
        state: "",
        members: [],
        open: () => this.options.onOpenNative(entry.claudeSessionId),
      });
    }

    for (const run of teamRuns) {
      items.push({
        key: `team:${run.id}`,
        type: "Team",
        title: run.goal,
        time: toTime(run.updatedAt ?? run.createdAt),
        state: this.options.isTeamActive(run.status)
          ? "running"
          : run.status.toLowerCase() === "error"
            ? "error"
            : "",
        members: (run.members ?? []).filter((m) =>
          ["lead", "worker", "verifier"].includes(m.role)
        ),
        open: () => this.options.onOpenTeam(run.id),
      });
    }

    return items.sort((a, b) => b.time - a.time);
  }

  private buildRow(item: HomeItem): HTMLLIElement {
    const li = make("li");
    const button = makeButton("cc-home-row");
    button.title = item.title;

    const line = make("span", "cc-home-row-line");
    line.append(
      make("span", `cc-badge cc-home-type is-${item.type.toLowerCase()}`, item.type),
      make("span", "cc-home-row-title", item.title)
    );
    if (item.state) {
      const state = make("span", `cc-home-state is-${item.state}`);
      state.append(
        make("span", `cc-status-dot ${item.state === "running" ? "working" : "err"}`),
        document.createTextNode(item.state === "running" ? "Running" : "Error")
      );
      line.appendChild(state);
    }
    if (item.time) {
      line.appendChild(make("span", "cc-home-row-time", this.options.formatTime(item.time)));
    }
    button.appendChild(line);

    if (item.members.length > 0) {
      const chips = make("span", "cc-home-members");
      for (const member of item.members) {
        const chip = make("span", "cc-home-member");
        chip.title = member.taskTitle || member.role;
        chip.append(
          make("span", `cc-status-dot ${memberDotClass(member.status)}`),
          document.createTextNode(`@${member.name.replace(/^@+/, "")}`)
        );
        chips.appendChild(chip);
      }
      button.appendChild(chips);
    }

    button.addEventListener("click", async () => {
      // aria-disabled rather than disabled, which would drop the keyboard focus
      if (button.getAttribute("aria-disabled") === "true") return;
      button.setAttribute("aria-disabled", "true");
      try {
        await item.open();
      } finally {
        button.removeAttribute("aria-disabled");
      }
    });
    li.appendChild(button);
    return li;
  }
}

function makeVersion(className = ""): HTMLElement {
  const version = make("span", `cc-app-version ${className}`.trim(), APP_VERSION_LABEL);
  version.title = APP_VERSION_TOOLTIP;
  return version;
}

function memberDotClass(status: string): string {
  if (status.toLowerCase() === "stopped") return "";
  const state = classifyMemberStatus(status);
  return state === "working" ? "working" : state === "done" ? "ok" : state === "error" ? "err" : "";
}

function toTime(value: string | number | undefined): number {
  const time = value === undefined ? NaN : new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeButton(className: string, text?: string): HTMLButtonElement {
  const button = make("button", className, text);
  button.type = "button";
  return button;
}
