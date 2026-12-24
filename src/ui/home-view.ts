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
  /** The sessions on claude.ai. */
  cloud: {
    list: () => Promise<CloudList>;
    open: (id: string) => void | Promise<void>;
    openUrl: (url: string) => void;
  };
}

export interface CloudEntry {
  id: string;
  title: string;
  updatedAt: string;
  status: "running" | "waiting" | "archived" | "";
  remoteControl: boolean;
  repository: string;
  branch: string;
  /** It belongs to the repository of this project. */
  here: boolean;
}

export interface CloudList {
  sessions: CloudEntry[];
  repository: string;
  truncated: boolean;
}

const CLOUD_PAGE = "https://claude.ai/code";

export function cloudSessionUrl(id: string): string {
  return `${CLOUD_PAGE}/${encodeURIComponent(id)}`;
}

const STATE_LABELS = { running: "Running", waiting: "Needs you", error: "Error" };
const STATE_DOTS = { running: "working", waiting: "warn", error: "err" };

interface HomeItem {
  key: string;
  type: "Chat" | "Team" | "Cloud" | "Remote";
  title: string;
  /** Epoch milliseconds, 0 when there is no usable date */
  time: number;
  state: "running" | "waiting" | "error" | "";
  /** Shown when the mouse is over it, instead of the title */
  hint?: string;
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
  private readonly cloudEl = make("div", "cc-home-cloud-lists");
  private cloudList: CloudList | null = null;
  private cloudError = "";
  private cloudLoading = false;
  private cloudQuery = "";
  /** The collapsed groups the user opened. */
  private readonly openGroups = new Set<string>();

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
    const cloud = this.buildCloud();
    top.insertBefore(this.buildPlaces([this.searchInput, filters, scroll], cloud), this.searchInput);
    this.element.append(top, scroll, cloud, author, makeVersion("cc-home-list-version"));
  }

  update(data: HomeData): void {
    this.data = data;
    this.render();
  }

  /** Local and Cloud, as in the Claude Code extension. */
  private buildPlaces(local: HTMLElement[], cloud: HTMLElement): HTMLElement {
    const places = make("div", "cc-home-places");
    places.setAttribute("role", "group");
    places.setAttribute("aria-label", "Where the sessions are");
    const show = (isCloud: boolean) => {
      for (const part of local) part.hidden = isCloud;
      cloud.hidden = !isCloud;
      localBtn.setAttribute("aria-pressed", String(!isCloud));
      cloudBtn.setAttribute("aria-pressed", String(isCloud));
    };
    const localBtn = makeButton("cc-home-place", "Local");
    const cloudBtn = makeButton("cc-home-place", "Cloud");
    localBtn.addEventListener("click", () => show(false));
    cloudBtn.addEventListener("click", () => {
      show(true);
      void this.loadCloud();
    });
    places.append(localBtn, cloudBtn);
    show(false);
    return places;
  }

  private buildCloud(): HTMLElement {
    const pane = make("div", "cc-home-scroll cc-home-cloud");
    const search = make("input", "cc-input-sm");
    search.type = "text";
    search.placeholder = "Search cloud sessions…";
    search.autocomplete = "off";
    search.spellcheck = false;
    search.setAttribute("aria-label", "Search cloud sessions");
    search.addEventListener("input", () => {
      this.cloudQuery = search.value.trim().toLowerCase();
      this.renderCloud();
    });
    const refresh = makeButton("cc-btn-xs", "Refresh");
    refresh.addEventListener("click", () => void this.loadCloud());
    const bar = make("div", "cc-home-cloud-bar");
    bar.append(search, refresh);

    const web = makeButton("cc-btn-xs", "Open claude.ai/code");
    web.addEventListener("click", () => this.options.cloud.openUrl(CLOUD_PAGE));
    pane.append(
      bar,
      this.cloudEl,
      make(
        "p",
        "cc-home-cloud-note",
        "Opening a session copies its conversation to this computer. What you write next stays here and is not sent to the cloud session. Remote sessions of other computers open on claude.ai."
      ),
      web
    );
    return pane;
  }

  private async loadCloud(): Promise<void> {
    if (this.cloudLoading) return;
    this.cloudLoading = true;
    this.cloudError = "";
    this.renderCloud();
    try {
      this.cloudList = await this.options.cloud.list();
    } catch (err) {
      this.cloudError = err instanceof Error ? err.message : "Could not load the cloud sessions.";
    }
    this.cloudLoading = false;
    this.renderCloud();
  }

  private renderCloud(): void {
    const parts: HTMLElement[] = [];
    if (this.cloudError) {
      const error = make("div", "cc-home-error", this.cloudError);
      error.setAttribute("role", "alert");
      const retry = makeButton("cc-btn-xs", "Try again");
      retry.addEventListener("click", () => void this.loadCloud());
      parts.push(error, retry);
    }
    const list = this.cloudList;
    if (this.cloudLoading) parts.push(this.cloudStatus(list ? "Updating…" : "Loading cloud sessions…"));
    if (list) {
      const found = list.sessions.filter((s) =>
        [s.title, s.repository, s.branch].join("\n").toLowerCase().includes(this.cloudQuery)
      );
      const here = found.filter((s) => s.here && s.status !== "archived");
      const others = found.filter((s) => !s.here && s.status !== "archived");
      const archived = found.filter((s) => s.status === "archived");
      if (here.length > 0) {
        parts.push(this.cloudRows(here));
      } else if (!this.cloudLoading && !this.cloudError) {
        parts.push(
          this.cloudStatus(
            this.cloudQuery
              ? "Nothing matches your search."
              : list.repository
                ? `No cloud sessions of ${list.repository}.`
                : "No cloud sessions yet."
          )
        );
      }
      if (others.length > 0) parts.push(this.cloudGroup("Other projects", others));
      if (archived.length > 0) parts.push(this.cloudGroup("Archived", archived));
      if (list.truncated) parts.push(this.cloudStatus("Older sessions are only on claude.ai."));
    }
    this.cloudEl.replaceChildren(...parts);
  }

  private cloudStatus(text: string): HTMLElement {
    const status = make("div", "cc-home-empty", text);
    status.setAttribute("role", "status");
    return status;
  }

  private cloudGroup(name: string, sessions: CloudEntry[]): HTMLElement {
    const group = make("details", "cc-home-cloud-group");
    group.open = this.openGroups.has(name) || this.cloudQuery !== "";
    const summary = make("summary", "", `${name} (${sessions.length})`);
    summary.addEventListener("click", () => {
      // Before the change, so what is open now is being closed
      if (group.open) this.openGroups.delete(name);
      else this.openGroups.add(name);
    });
    group.append(summary, this.cloudRows(sessions));
    return group;
  }

  private cloudRows(sessions: CloudEntry[]): HTMLElement {
    const { cloud } = this.options;
    const rows = make("ul", "cc-home-list");
    for (const s of sessions) {
      const details = [s.repository, s.branch && `branch ${s.branch}`].filter(Boolean).join(", ");
      const lines = [s.title, details, s.here ? "" : "Opens on claude.ai, because it is from another project"];
      rows.append(
        this.buildRow({
          key: `cloud:${s.id}`,
          type: s.remoteControl ? "Remote" : "Cloud",
          title: s.title,
          hint: lines.filter(Boolean).join("\n"),
          time: toTime(s.updatedAt),
          state: s.status === "archived" ? "" : s.status,
          members: [],
          // The code of another project is not in this folder
          open: () => (s.here ? cloud.open(s.id) : cloud.openUrl(cloudSessionUrl(s.id))),
        })
      );
    }
    return rows;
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
    button.title = item.hint ?? item.title;

    const line = make("span", "cc-home-row-line");
    line.append(
      make("span", `cc-badge cc-home-type is-${item.type.toLowerCase()}`, item.type),
      make("span", "cc-home-row-title", item.title)
    );
    if (item.state) {
      const state = make("span", `cc-home-state is-${item.state}`);
      state.append(
        make("span", `cc-status-dot ${STATE_DOTS[item.state]}`),
        document.createTextNode(STATE_LABELS[item.state])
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
