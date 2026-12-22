/**
 * "Past conversations" overlay: one searchable list with the chats held by this
 * panel and the ones Claude Code keeps for the same project.
 *
 * Self-contained: it only talks to the outside through HistoryPanelOptions.
 * Rows are reconciled in place instead of rebuilt, because a running chat
 * updates the list several times per second and replacing a row between
 * mousedown and mouseup would swallow the click.
 */

export interface PanelSessionEntry {
  id: string;
  title: string;
  model: string;
  status: string;
  updatedAt?: string | number;
  claudeSessionId?: string | null;
}

export interface NativeHistoryEntry {
  claudeSessionId: string;
  title: string;
  firstPrompt: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  gitBranch?: string;
  /** Panel session this conversation is already linked to, when there is one */
  sessionId?: string | null;
}

export interface HistoryPanelOptions {
  loadNative: (query: string) => Promise<NativeHistoryEntry[]>;
  onOpenPanel: (sessionId: string) => void;
  onOpenNative: (claudeSessionId: string) => Promise<void>;
  /** Without it, the rows cannot be removed. */
  onDelete?: (sessionId: string) => void;
  onNew: () => void;
  /** Called after every transition from open to closed, whatever caused it */
  onClose?: () => void;
}

const SEARCH_DEBOUNCE_MS = 200;
const CONFIRM_TIMEOUT_MS = 3000;
const CLOCK_TICK_MS = 30_000;
const MAX_TOOLTIP_CHARS = 600;
const UNDATED_LABEL = "No date";

const ICON_PLUS = ["M12 5v14", "M5 12h14"];
const ICON_CLOSE = ["M6 6l12 12", "M18 6L6 18"];
const ICON_SEARCH = ["M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 0 0 0-13z", "M15.3 15.3L20 20"];
const ICON_TRASH = ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13", "M10 11v5", "M14 11v5"];
const ICON_BRANCH = [
  "M6 4v11",
  "M6 15a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5z",
  "M18 4a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5z",
  "M18 9c0 5-6 4-11 7",
];

/** One line of the list: a panel session, a native conversation, or both */
interface HistoryItem {
  key: string;
  panel: PanelSessionEntry | null;
  native: NativeHistoryEntry | null;
  title: string;
  /** Epoch milliseconds, null when neither source has a usable date */
  time: number | null;
}

interface RowView {
  item: HistoryItem;
  root: HTMLLIElement;
  openBtn: HTMLButtonElement;
  dot: HTMLSpanElement;
  title: HTMLSpanElement;
  time: HTMLSpanElement;
  count: HTMLSpanElement;
  branch: HTMLSpanElement;
  branchText: HTMLSpanElement;
  deleteBtn: HTMLButtonElement;
  deleteIcon: SVGSVGElement;
  deleteText: HTMLSpanElement;
}

interface GroupView {
  root: HTMLElement;
  list: HTMLUListElement;
}

interface FocusSnapshot {
  panelId: string | null;
  claudeId: string | null;
  onDelete: boolean;
  index: number;
}

let instanceCount = 0;

export class HistoryPanel {
  readonly element: HTMLElement;

  private readonly options: HistoryPanelOptions;
  private readonly idPrefix = `cc-hist-${++instanceCount}`;

  private readonly newBtn: HTMLButtonElement;
  private readonly searchInput: HTMLInputElement;
  private readonly progressEl: HTMLElement;
  private readonly openErrorEl: HTMLElement;
  private readonly openErrorText: HTMLElement;
  private readonly loadErrorEl: HTMLElement;
  private readonly loadErrorText: HTMLElement;
  private readonly scrollEl: HTMLElement;
  private readonly groupsEl: HTMLElement;
  private readonly emptyEl: HTMLElement;

  private readonly rows = new Map<string, RowView>();
  private readonly groups = new Map<string, GroupView>();
  /** Rows in display order, for keyboard navigation */
  private visibleRows: RowView[] = [];

  private opened = false;
  private rendering = false;
  private returnFocusTo: HTMLElement | null = null;

  private panelSessions: PanelSessionEntry[] = [];
  private panelSignature = "[]";
  private activeId: string | null = null;

  /** Every native entry seen since opening, including those outside the search */
  private native = new Map<string, NativeHistoryEntry>();
  /** What the server returned for resultQuery; it may match text we do not have */
  private resultIds = new Set<string>();
  private resultQuery: string | null = null;

  private loadSeq = 0;
  private loading = false;
  private loadError: string | null = null;
  private openError: string | null = null;
  /** claudeSessionId being opened */
  private openingId: string | null = null;
  private openSeq = 0;
  /** Panel session whose delete button currently asks "Remove?" */
  private confirmId: string | null = null;

  private searchTimer: number | null = null;
  private confirmTimer: number | null = null;
  private clockTimer: number | null = null;

  constructor(options: HistoryPanelOptions) {
    this.options = options;

    const titleId = `${this.idPrefix}-title`;
    this.element = make("section", "cc-hist-panel");
    this.element.hidden = true;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-labelledby", titleId);

    // Header
    const header = make("div", "cc-hist-header");
    const heading = make("h2", "cc-hist-heading", "Past conversations");
    heading.id = titleId;
    this.newBtn = makeButton("cc-hist-new", "Start a new conversation");
    this.newBtn.append(makeIcon(ICON_PLUS, 13), make("span", "", "New"));
    this.newBtn.addEventListener("click", () => {
      if (this.openingId) return;
      this.close();
      this.options.onNew();
    });
    const closeBtn = makeButton("cc-hist-close", "Close past conversations");
    closeBtn.appendChild(makeIcon(ICON_CLOSE, 14));
    closeBtn.addEventListener("click", () => this.close());
    header.append(heading, this.newBtn, closeBtn);

    // Search
    const listId = `${this.idPrefix}-list`;
    const search = make("div", "cc-hist-search");
    search.setAttribute("role", "search");
    this.searchInput = make("input", "cc-hist-search-input");
    // Not type="search": Chromium would use Escape to clear it instead of closing
    this.searchInput.type = "text";
    this.searchInput.placeholder = "Search conversations…";
    this.searchInput.autocomplete = "off";
    this.searchInput.spellcheck = false;
    this.searchInput.setAttribute("aria-label", "Search past conversations");
    this.searchInput.setAttribute("aria-controls", listId);
    this.searchInput.addEventListener("input", () => this.handleSearchInput());
    search.append(makeIcon(ICON_SEARCH, 14), this.searchInput);

    this.progressEl = make("div", "cc-hist-progress");
    this.progressEl.setAttribute("aria-hidden", "true");
    this.progressEl.hidden = true;

    // Inline errors
    this.openErrorEl = make("div", "cc-hist-error");
    this.openErrorEl.setAttribute("role", "alert");
    this.openErrorEl.hidden = true;
    this.openErrorText = make("span", "cc-hist-error-text");
    this.openErrorEl.append(this.openErrorText);

    this.loadErrorEl = make("div", "cc-hist-error");
    this.loadErrorEl.setAttribute("role", "alert");
    this.loadErrorEl.hidden = true;
    this.loadErrorText = make("span", "cc-hist-error-text");
    const retryBtn = make("button", "cc-hist-retry", "Try again");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      // The button disappears with the message, so keep the keyboard in the panel
      this.searchInput.focus();
      void this.load(false);
    });
    this.loadErrorEl.append(this.loadErrorText, retryBtn);

    // List
    this.scrollEl = make("div", "cc-hist-scroll");
    this.groupsEl = make("div", "cc-hist-groups");
    this.groupsEl.id = listId;
    this.emptyEl = make("div", "cc-hist-empty");
    this.emptyEl.setAttribute("role", "status");
    this.scrollEl.append(this.groupsEl, this.emptyEl);

    this.element.append(
      header,
      search,
      this.progressEl,
      this.openErrorEl,
      this.loadErrorEl,
      this.scrollEl
    );
    this.element.addEventListener("keydown", (ev) => this.handleKeydown(ev));
  }

  get isOpen(): boolean {
    return this.opened;
  }

  setPanelSessions(sessions: PanelSessionEntry[]): void {
    const next = sessions.map((s) => ({
      id: s.id,
      title: s.title,
      model: s.model,
      status: s.status,
      updatedAt: s.updatedAt,
      claudeSessionId: s.claudeSessionId ?? null,
    }));
    const signature = JSON.stringify(next);
    if (signature === this.panelSignature) return;
    this.panelSignature = signature;
    this.panelSessions = next;
    if (this.confirmId && !next.some((s) => s.id === this.confirmId)) {
      this.clearConfirm();
    }
    this.render();
  }

  setActive(sessionId: string | null): void {
    if (sessionId === this.activeId) return;
    this.activeId = sessionId;
    this.render();
  }

  open(): void {
    if (this.opened) {
      this.searchInput.focus();
      return;
    }
    const focused = document.activeElement;
    this.returnFocusTo = focused instanceof HTMLElement ? focused : null;
    this.opened = true;
    this.element.hidden = false;

    // Start clean: the project may have changed since the panel was last open
    this.searchInput.value = "";
    this.native.clear();
    this.resultIds.clear();
    this.resultQuery = null;
    this.openError = null;
    this.clearConfirm();

    this.clockTimer = window.setInterval(() => this.render(), CLOCK_TICK_MS);
    void this.refresh();
    this.scrollEl.scrollTop = 0;
    this.searchInput.focus();
  }

  close(): void {
    if (!this.opened) return;
    const hadFocus = this.element.contains(document.activeElement);
    this.opened = false;
    this.openingId = null;
    this.openSeq++;
    this.clearSearchTimer();
    this.clearConfirm();
    if (this.clockTimer !== null) window.clearInterval(this.clockTimer);
    this.clockTimer = null;
    this.element.hidden = true;
    if (hadFocus && this.returnFocusTo?.isConnected) this.returnFocusTo.focus();
    this.returnFocusTo = null;
    this.options.onClose?.();
  }

  toggle(): void {
    if (this.opened) this.close();
    else this.open();
  }

  /** Reloads the native entries for the current search, dropping the known ones */
  refresh(): Promise<void> {
    return this.load(true);
  }

  // ---------------------------------------------------------------- loading

  private async load(replaceKnown: boolean): Promise<void> {
    this.clearSearchTimer();
    const seq = ++this.loadSeq;
    const query = this.query;
    this.loading = true;
    this.loadError = null;
    this.render();

    try {
      const entries = await this.options.loadNative(query);
      if (seq !== this.loadSeq) return;
      if (replaceKnown || query === "") this.native.clear();
      for (const entry of entries) this.native.set(entry.claudeSessionId, entry);
      this.resultIds = new Set(entries.map((e) => e.claudeSessionId));
      this.resultQuery = query;
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.loadError = errorMessage(err, "unknown error");
    }
    this.loading = false;
    this.render();
  }

  private get query(): string {
    return this.searchInput.value.trim();
  }

  private handleSearchInput(): void {
    this.openError = null;
    this.clearSearchTimer();
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = null;
      void this.load(false);
    }, SEARCH_DEBOUNCE_MS);
    this.render();
    this.scrollEl.scrollTop = 0;
  }

  private clearSearchTimer(): void {
    if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
    this.searchTimer = null;
  }

  // ---------------------------------------------------------------- actions

  private async openItem(item: HistoryItem): Promise<void> {
    if (this.openingId) return;
    this.clearConfirm();
    this.openError = null;

    if (item.panel && (!item.native || isRunning(item.panel))) {
      this.close();
      this.options.onOpenPanel(item.panel.id);
      return;
    }
    if (!item.native) return;

    this.openingId = item.native.claudeSessionId;
    // Closing the panel detaches it from this request, so a late answer cannot
    // close or report an error in a panel that was opened again meanwhile
    const seq = ++this.openSeq;
    this.render();
    try {
      await this.options.onOpenNative(item.native.claudeSessionId);
      if (seq === this.openSeq) this.close();
    } catch (err) {
      if (seq !== this.openSeq) return;
      this.openingId = null;
      this.openError = errorMessage(err, "Could not open this conversation");
      this.render();
    }
  }

  private handleDeleteClick(view: RowView, ev: MouseEvent): void {
    const panel = view.item.panel;
    if (!panel || this.openingId) return;

    if (this.confirmId === panel.id) {
      // The second half of a double click is not a confirmation
      if (ev.detail === 2) return;
      this.clearConfirm();
      this.render();
      this.options.onDelete?.(panel.id);
      return;
    }

    this.clearConfirm();
    this.confirmId = panel.id;
    this.confirmTimer = window.setTimeout(() => this.cancelConfirm(), CONFIRM_TIMEOUT_MS);
    this.render();
    // Some engines do not focus a clicked button, and blur is what cancels
    view.deleteBtn.focus();
  }

  private clearConfirm(): void {
    if (this.confirmTimer !== null) window.clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
    this.confirmId = null;
  }

  private cancelConfirm(): void {
    this.clearConfirm();
    this.render();
  }

  // --------------------------------------------------------------- keyboard

  private handleKeydown(ev: KeyboardEvent): void {
    if (ev.isComposing) return;

    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      this.close();
      return;
    }

    const target = ev.target as Node;
    const inSearch = target === this.searchInput;
    const index = this.visibleRows.findIndex((r) => r.root.contains(target));
    if (!inSearch && index < 0) return;

    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      this.moveFocus(index, ev.key === "ArrowDown" ? 1 : -1);
      return;
    }

    if (ev.key === "Enter") {
      // On the delete button Enter keeps its native meaning
      const row = inSearch ? (this.query ? this.visibleRows[0] : undefined) : this.visibleRows[index];
      if (!row || (!inSearch && target !== row.openBtn)) return;
      ev.preventDefault();
      if (!ev.repeat) void this.openItem(row.item);
      return;
    }

    // Typing while a row has focus continues the search
    const printable = ev.key.length === 1 && ev.key !== " ";
    if (!inSearch && printable && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      this.searchInput.focus();
    }
  }

  /** The search box and the rows form a ring; index -1 is the search box */
  private moveFocus(from: number, step: number): void {
    const size = this.visibleRows.length + 1;
    const next = ((from + 1 + step + size) % size) - 1;
    if (next < 0) this.searchInput.focus();
    else this.visibleRows[next].openBtn.focus();
  }

  // -------------------------------------------------------------- rendering

  private render(): void {
    if (!this.opened || this.rendering) return;
    // Moving nodes can fire blur, which must not cancel a pending confirmation
    this.rendering = true;
    try {
      const focus = this.captureFocus();
      const scrollTop = this.scrollEl.scrollTop;
      this.renderList();
      this.renderMessages();
      if (this.scrollEl.scrollTop !== scrollTop) this.scrollEl.scrollTop = scrollTop;
      if (focus) this.restoreFocus(focus);
    } finally {
      this.rendering = false;
    }
  }

  private renderMessages(): void {
    const busy = this.loading || this.searchTimer !== null;
    this.progressEl.hidden = !busy;
    this.newBtn.setAttribute("aria-disabled", String(this.openingId !== null));

    this.openErrorEl.hidden = this.openError === null;
    setText(this.openErrorText, this.openError ?? "");
    this.loadErrorEl.hidden = this.loadError === null;
    setText(
      this.loadErrorText,
      this.loadError === null ? "" : `Could not load Claude Code history: ${this.loadError}`
    );

    let empty = "";
    if (this.visibleRows.length === 0) {
      if (busy) empty = "Loading conversations…";
      else if (this.query) empty = `Nothing found for "${this.query}"`;
      // After a failed load we cannot claim that the project has no history
      else if (this.loadError === null) empty = "No conversations in this project yet";
    }
    setText(this.emptyEl, empty);
    this.emptyEl.hidden = empty === "";
  }

  private renderList(): void {
    const now = new Date();
    const items = this.buildItems();

    const usedRows = new Set<string>();
    const byGroup = new Map<string, RowView[]>();
    this.visibleRows = [];
    for (const item of items) {
      let view = this.rows.get(item.key);
      if (!view) {
        view = this.createRow(item);
        this.rows.set(item.key, view);
      }
      this.updateRow(view, item, now);
      usedRows.add(item.key);
      this.visibleRows.push(view);

      const label = groupLabel(item.time, now);
      const bucket = byGroup.get(label);
      if (bucket) bucket.push(view);
      else byGroup.set(label, [view]);
    }

    const groupEls: HTMLElement[] = [];
    for (const [label, views] of byGroup) {
      let group = this.groups.get(label);
      if (!group) {
        group = createGroup(label);
        this.groups.set(label, group);
      }
      syncChildren(group.list, views.map((v) => v.root));
      groupEls.push(group.root);
    }
    syncChildren(this.groupsEl, groupEls);

    for (const key of [...this.rows.keys()]) {
      if (!usedRows.has(key)) this.rows.delete(key);
    }
    for (const label of [...this.groups.keys()]) {
      if (!byGroup.has(label)) this.groups.delete(label);
    }
  }

  /** Merges both sources, applies the search and sorts newest first */
  private buildItems(): HistoryItem[] {
    const panelById = new Map(this.panelSessions.map((s) => [s.id, s]));
    const panelByClaudeId = new Map<string, PanelSessionEntry>();
    for (const s of this.panelSessions) {
      if (s.claudeSessionId && !panelByClaudeId.has(s.claudeSessionId)) {
        panelByClaudeId.set(s.claudeSessionId, s);
      }
    }

    const items: HistoryItem[] = [];
    const nativeByPanelId = new Map<string, NativeHistoryEntry>();
    const matchedPanelIds = new Map<string, string>();
    for (const entry of this.native.values()) {
      const panel =
        (entry.sessionId ? panelById.get(entry.sessionId) : undefined) ??
        panelByClaudeId.get(entry.claudeSessionId);
      if (!panel) {
        items.push(createItem(null, entry));
        continue;
      }
      matchedPanelIds.set(entry.claudeSessionId, panel.id);
      const current = nativeByPanelId.get(panel.id);
      if (!current || isBetterMatch(entry, current, panel)) {
        nativeByPanelId.set(panel.id, entry);
      }
    }

    for (const panel of this.panelSessions) {
      const native = nativeByPanelId.get(panel.id) ?? null;
      if (!native && panel.claudeSessionId) {
        // A second panel session on a conversation that already has its row
        const owner = matchedPanelIds.get(panel.claudeSessionId);
        if (owner && !isRunning(panel) && panel.id !== this.activeId) continue;
      }
      items.push(createItem(panel, native));
    }

    const query = this.query;
    const words = normalize(query).split(/\s+/).filter(Boolean);
    const serverMatches = this.resultQuery === query ? this.resultIds : null;
    return items
      .filter(
        (item) =>
          words.length === 0 ||
          (item.native !== null && serverMatches?.has(item.native.claudeSessionId)) ||
          matchesWords(item, words)
      )
      .sort((a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity) || 0);
  }

  private createRow(item: HistoryItem): RowView {
    const root = make("li", "cc-hist-row");

    const openBtn = make("button", "cc-hist-open");
    openBtn.type = "button";
    const titleLine = make("span", "cc-hist-title-line");
    const dot = make("span", "cc-hist-dot");
    dot.setAttribute("role", "img");
    const title = make("span", "cc-hist-title");
    titleLine.append(dot, title);

    const meta = make("span", "cc-hist-meta");
    const time = make("span", "cc-hist-time");
    const count = make("span", "cc-hist-count");
    const branch = make("span", "cc-hist-branch");
    const branchText = make("span", "cc-hist-branch-name");
    branch.append(makeIcon(ICON_BRANCH, 11), branchText);
    meta.append(time, count, branch);
    openBtn.append(titleLine, meta);

    const deleteBtn = makeButton("cc-hist-delete", "Remove from this panel");
    const deleteIcon = makeIcon(ICON_TRASH, 14);
    const deleteText = make("span", "", "Remove?");
    deleteBtn.append(deleteIcon, deleteText);
    root.append(openBtn, deleteBtn);

    const view: RowView = {
      item,
      root,
      openBtn,
      dot,
      title,
      time,
      count,
      branch,
      branchText,
      deleteBtn,
      deleteIcon,
      deleteText,
    };
    openBtn.addEventListener("click", () => void this.openItem(view.item));
    deleteBtn.addEventListener("click", (ev) => this.handleDeleteClick(view, ev));
    deleteBtn.addEventListener("blur", () => {
      if (this.rendering || !this.confirmId) return;
      if (this.confirmId === view.item.panel?.id) this.cancelConfirm();
    });
    return view;
  }

  private updateRow(view: RowView, item: HistoryItem, now: Date): void {
    view.item = item;
    const { panel, native } = item;

    const active = panel !== null && panel.id === this.activeId;
    const opening = native !== null && native.claudeSessionId === this.openingId;
    view.root.classList.toggle("is-active", active);
    view.root.classList.toggle("is-busy", opening);
    setAttr(view.root, "aria-busy", opening ? "true" : null);
    setAttr(view.openBtn, "aria-current", active ? "true" : null);
    setAttr(view.openBtn, "aria-disabled", this.openingId ? "true" : null);

    const state = panel && isRunning(panel) ? "running" : panel?.status === "error" ? "error" : null;
    view.dot.hidden = state === null;
    view.dot.classList.toggle("is-running", state === "running");
    view.dot.classList.toggle("is-error", state === "error");
    setAttr(view.dot, "aria-label", state === "running" ? "Running" : state ? "Error" : null);

    setText(view.title, item.title);
    setAttr(view.openBtn, "title", tooltipFor(item));

    const time = opening ? "Opening…" : item.time === null ? "" : relativeTime(item.time, now);
    setText(view.time, time);
    view.time.hidden = time === "";
    const count = native?.messageCount ?? 0;
    setText(view.count, count > 0 ? `${count} ${count === 1 ? "message" : "messages"}` : "");
    view.count.hidden = count <= 0;
    setText(view.branchText, native?.gitBranch ?? "");
    view.branch.hidden = !native?.gitBranch;

    const removable = panel !== null && this.options.onDelete !== undefined;
    const confirming = panel !== null && panel.id === this.confirmId;
    view.root.classList.toggle("is-removable", removable);
    view.root.classList.toggle("is-confirming", confirming);
    view.deleteBtn.hidden = !removable;
    view.deleteIcon.style.display = confirming ? "none" : "";
    view.deleteText.hidden = !confirming;
    setAttr(
      view.deleteBtn,
      "aria-label",
      confirming ? `Confirm removing "${item.title}"` : `Remove "${item.title}" from this panel`
    );
  }

  private captureFocus(): FocusSnapshot | null {
    const focused = document.activeElement;
    if (!focused || !this.groupsEl.contains(focused)) return null;
    const index = this.visibleRows.findIndex((r) => r.root.contains(focused));
    if (index < 0) return null;
    const { item, deleteBtn } = this.visibleRows[index];
    return {
      panelId: item.panel?.id ?? null,
      claudeId: item.native?.claudeSessionId ?? item.panel?.claudeSessionId ?? null,
      onDelete: focused === deleteBtn,
      index,
    };
  }

  private restoreFocus(focus: FocusSnapshot): void {
    const same =
      this.visibleRows.find((r) => focus.panelId !== null && r.item.panel?.id === focus.panelId) ??
      this.visibleRows.find(
        (r) => focus.claudeId !== null && r.item.native?.claudeSessionId === focus.claudeId
      );
    // The row is gone (removed or filtered out): stay close to where it was
    const row = same ?? this.visibleRows[Math.min(focus.index, this.visibleRows.length - 1)];
    const target = !row
      ? this.searchInput
      : same && focus.onDelete && !row.deleteBtn.hidden
        ? row.deleteBtn
        : row.openBtn;
    if (document.activeElement !== target) target.focus({ preventScroll: true });
  }
}

// ------------------------------------------------------------------- data

function createItem(
  panel: PanelSessionEntry | null,
  native: NativeHistoryEntry | null
): HistoryItem {
  const times = [toTime(panel?.updatedAt), toTime(native?.updatedAt)].filter(
    (t): t is number => t !== null
  );
  return {
    key: panel ? `panel:${panel.id}` : `native:${native?.claudeSessionId ?? ""}`,
    panel,
    native,
    title: native?.title?.trim() || panel?.title?.trim() || "Untitled conversation",
    time: times.length > 0 ? Math.max(...times) : null,
  };
}

/** Several native entries can belong to one panel session (resumed or forked) */
function isBetterMatch(
  candidate: NativeHistoryEntry,
  current: NativeHistoryEntry,
  panel: PanelSessionEntry
): boolean {
  if (current.claudeSessionId === panel.claudeSessionId) return false;
  if (candidate.claudeSessionId === panel.claudeSessionId) return true;
  return (toTime(candidate.updatedAt) ?? 0) > (toTime(current.updatedAt) ?? 0);
}

function isRunning(panel: PanelSessionEntry): boolean {
  return panel.status === "running";
}

function matchesWords(item: HistoryItem, words: string[]): boolean {
  const text = normalize(
    [item.title, item.panel?.title, item.native?.firstPrompt, item.native?.gitBranch]
      .filter(Boolean)
      .join("\n")
  );
  return words.every((w) => text.includes(w));
}

function normalize(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Accepts ISO strings and epoch numbers, in seconds or milliseconds */
function toTime(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const numeric = typeof value === "number" ? value : /^\d{9,}$/.test(value) ? Number(value) : null;
  const time =
    numeric === null ? Date.parse(String(value)) : numeric < 1e11 ? numeric * 1000 : numeric;
  return Number.isFinite(time) && time > 0 ? time : null;
}

function groupLabel(time: number | null, now: Date): string {
  if (time === null) return UNDATED_LABEL;
  // Calendar arithmetic rather than fixed 24 h steps, so DST changes do not shift days
  const daysAgo = (days: number): number =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).getTime();
  if (time >= daysAgo(0)) return "Today";
  if (time >= daysAgo(1)) return "Yesterday";
  if (time >= daysAgo(7)) return "Previous 7 days";
  if (time >= daysAgo(30)) return "Previous 30 days";
  return new Date(time).toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

function relativeTime(time: number, now: Date): string {
  const minutes = Math.floor((now.getTime() - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days <= 30) return `${days} d ago`;
  const date = new Date(time);
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

/** The first prompt when it adds something, otherwise the title cut by the ellipsis */
function tooltipFor(item: HistoryItem): string {
  const prompt = item.native?.firstPrompt?.trim() ?? "";
  const text = prompt || item.title;
  return text.length > MAX_TOOLTIP_CHARS ? `${text.slice(0, MAX_TOOLTIP_CHARS)}…` : text;
}

function errorMessage(err: unknown, fallback: string): string {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message.trim() || fallback;
}

// -------------------------------------------------------------------- DOM

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeButton(className: string, label: string): HTMLButtonElement {
  const button = make("button", className);
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  return button;
}

function makeIcon(paths: string[], size: number): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const attrs: Record<string, string> = {
    class: "cc-hist-icon",
    width: String(size),
    height: String(size),
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  };
  for (const [name, value] of Object.entries(attrs)) svg.setAttribute(name, value);
  for (const d of paths) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

function createGroup(label: string): GroupView {
  const root = make("section", "cc-hist-group");
  root.setAttribute("aria-label", label);
  const list = make("ul", "cc-hist-list");
  // Safari drops list semantics when list-style is none
  list.setAttribute("role", "list");
  root.append(make("h3", "cc-hist-group-label", label), list);
  return { root, list };
}

/** Makes `nodes` the children of `parent`, touching only what is out of place */
function syncChildren(parent: HTMLElement, nodes: HTMLElement[]): void {
  const wanted = new Set<Element>(nodes);
  for (const child of Array.from(parent.children)) {
    if (!wanted.has(child)) child.remove();
  }
  let cursor = parent.firstElementChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextElementSibling;
    else parent.insertBefore(node, cursor);
  }
}

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function setAttr(node: HTMLElement, name: string, value: string | null): void {
  if (value === null) node.removeAttribute(name);
  else if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}
