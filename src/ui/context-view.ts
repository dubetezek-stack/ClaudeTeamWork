/**
 * "Shared context" overlay: what the agents learned about the project, so the
 * next ones do not start from zero.
 *
 * Self-contained: it only talks to the outside through ContextViewOptions.
 * The list is left alone when nothing changed, so that polling does not move
 * the focus or swallow a click. Note text is always set as plain text.
 */

export interface ContextNote {
  /** null for a note about the project as a whole */
  file: string | null;
  text: string;
  from: string;
  updatedAt: string;
  /** The file changed after the note was written */
  outdated: boolean;
}

export interface ContextData {
  notes: ContextNote[];
  mappedFiles: number;
}

export interface ContextViewOptions {
  load: (workspacePath: string) => Promise<unknown>;
  clear: (workspacePath: string) => Promise<unknown>;
  openFile: (file: string, workspacePath: string) => void;
  getWorkspacePath: () => string;
  isTeamActive: () => boolean;
  formatTime: (time: string) => string;
}

const POLL_MS = 5000;
const CONFIRM_TIMEOUT_MS = 3000;
const ICON_CONTEXT = ["M12 3l9 5-9 5-9-5z", "M3 13l9 5 9-5"];
const ICON_CLOSE = ["M6 6l12 12", "M18 6L6 18"];

export class ContextView {
  readonly element: HTMLElement;

  private readonly options: ContextViewOptions;
  private readonly closeBtn: HTMLButtonElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly countsEl: HTMLElement;
  private readonly errorEl: HTMLElement;
  private readonly errorText: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly emptyEl: HTMLElement;

  private opened = false;
  private returnFocusTo: HTMLElement | null = null;

  private data: ContextData | null = null;
  /** Workspace the data belongs to */
  private workspace = "";
  private signature = "";
  private times: Array<{ node: HTMLElement; value: string }> = [];
  private error = "";

  private loading = false;
  private reloadWanted = false;
  /** Changes when a reply still on its way must be dropped */
  private loadSeq = 0;
  private clearing = false;
  private confirming = false;
  private wasActive = false;

  private pollTimer: number | null = null;
  private confirmTimer: number | null = null;

  constructor(options: ContextViewOptions) {
    this.options = options;

    this.element = make("section", "cc-ctx-panel");
    this.element.hidden = true;
    // Clicking on plain text keeps the focus inside, so Escape still works
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-label", "Shared context");

    const header = make("div", "cc-ctx-header");
    this.clearBtn = make("button", "cc-btn-xs cc-ctx-clear", "Clear");
    this.clearBtn.type = "button";
    this.clearBtn.title = "Clear the notes and the file map. Chats, teams and project files are kept.";
    this.clearBtn.addEventListener("click", (ev) => void this.handleClear(ev));
    this.clearBtn.addEventListener("blur", () => this.cancelConfirm());
    this.closeBtn = make("button", "cc-btn-xs cc-ctx-close");
    this.closeBtn.type = "button";
    this.closeBtn.title = "Close shared context";
    this.closeBtn.setAttribute("aria-label", "Close shared context");
    this.closeBtn.appendChild(makeIcon(ICON_CLOSE, 13));
    this.closeBtn.addEventListener("click", () => this.close());
    header.append(make("h2", "cc-ctx-heading", "Shared context"), this.clearBtn, this.closeBtn);

    const intro = make(
      "p",
      "cc-ctx-intro",
      "What agents already know about this project. New agents start from here instead of exploring again."
    );
    this.countsEl = make("div", "cc-ctx-counts");

    this.errorEl = make("div", "cc-ctx-error");
    this.errorEl.setAttribute("role", "alert");
    this.errorText = make("span", "cc-ctx-error-text");
    const retryBtn = make("button", "cc-btn-xs", "Try again");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      // The button disappears with the message
      this.element.focus();
      this.error = "";
      this.render();
      void this.load();
    });
    this.errorEl.append(this.errorText, retryBtn);

    this.listEl = make("div", "cc-ctx-list");
    this.emptyEl = make("div", "cc-ctx-empty");
    this.emptyEl.setAttribute("role", "status");
    const scroll = make("div", "cc-ctx-scroll");
    scroll.append(this.listEl, this.emptyEl);

    this.element.append(header, intro, this.countsEl, this.errorEl, scroll);
    this.element.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || ev.isComposing) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.close();
    });
  }

  get isOpen(): boolean {
    return this.opened;
  }

  open(returnFocusTo: HTMLElement | null = null): void {
    if (this.opened) {
      this.closeBtn.focus();
      return;
    }
    this.opened = true;
    this.returnFocusTo = returnFocusTo;
    this.element.hidden = false;
    this.error = "";
    this.wasActive = this.options.isTeamActive();
    this.render();
    void this.load();
    this.pollTimer = window.setInterval(() => this.tick(), POLL_MS);
    this.closeBtn.focus();
  }

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    this.cancelConfirm();
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.element.hidden = true;
    if (this.returnFocusTo?.isConnected) this.returnFocusTo.focus();
    this.returnFocusTo = null;
  }

  /** Reads again, for when the workspace changed. Does nothing while closed. */
  refresh(): void {
    if (this.opened) void this.load();
  }

  private tick(): void {
    // Another tab is shown
    if (this.element.getClientRects().length === 0) return;
    for (const { node, value } of this.times) {
      const text = this.options.formatTime(value);
      if (node.textContent !== text) node.textContent = text;
    }
    const active = this.options.isTeamActive();
    // Once more after the team stops, for its last notes
    const due = active || this.wasActive || this.options.getWorkspacePath() !== this.workspace;
    this.wasActive = active;
    if (due && !this.loading && !this.clearing) void this.load();
  }

  private async load(): Promise<void> {
    const workspace = this.options.getWorkspacePath();
    if (workspace !== this.workspace) {
      // What is on screen belongs to another project
      this.workspace = workspace;
      this.data = null;
      this.error = "";
      this.loadSeq++;
      this.cancelConfirm();
      this.render();
    }
    if (this.loading) {
      this.reloadWanted = true;
      return;
    }
    this.loading = true;
    const seq = this.loadSeq;
    try {
      const data = parseContext(await this.options.load(workspace));
      if (seq === this.loadSeq) {
        this.data = data;
        this.error = "";
      }
    } catch (err) {
      if (seq === this.loadSeq) {
        this.error = `Could not load the shared context: ${errorMessage(err)}`;
      }
    }
    this.loading = false;
    this.render();
    if (this.reloadWanted) {
      this.reloadWanted = false;
      if (this.opened) void this.load();
    }
  }

  private async handleClear(ev: MouseEvent): Promise<void> {
    if (this.clearing) return;
    if (!this.confirming) {
      this.confirming = true;
      this.confirmTimer = window.setTimeout(() => this.cancelConfirm(), CONFIRM_TIMEOUT_MS);
      this.renderClearButton();
      // Some engines do not focus a clicked button, and blur is what cancels
      this.clearBtn.focus();
      return;
    }
    // The second half of a double click is not a confirmation
    if (ev.detail === 2) return;
    this.cancelConfirm();
    const workspace = this.workspace;
    this.clearing = true;
    this.loadSeq++;
    // The button gets disabled, which would drop the keyboard focus
    this.closeBtn.focus();
    this.renderClearButton();
    let failure = "";
    try {
      await this.options.clear(workspace);
      if (workspace === this.workspace) this.data = { notes: [], mappedFiles: 0 };
    } catch (err) {
      failure = `Could not clear the shared context: ${errorMessage(err)}`;
    }
    this.clearing = false;
    this.loadSeq++;
    if (workspace === this.workspace) this.error = failure;
    this.render();
    if (!failure) this.refresh();
  }

  private cancelConfirm(): void {
    if (this.confirmTimer !== null) window.clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
    if (!this.confirming) return;
    this.confirming = false;
    this.renderClearButton();
  }

  private renderClearButton(): void {
    const empty = !this.data || (this.data.notes.length === 0 && this.data.mappedFiles === 0);
    this.clearBtn.disabled = this.clearing || empty;
    this.clearBtn.classList.toggle("is-confirming", this.confirming);
    this.clearBtn.textContent = this.clearing
      ? "Clearing…"
      : this.confirming
        ? "Clear all?"
        : "Clear";
  }

  private render(): void {
    const data = this.data;
    this.renderClearButton();
    this.errorEl.hidden = this.error === "";
    if (this.errorText.textContent !== this.error) this.errorText.textContent = this.error;

    const counts = data
      ? `${plural(data.mappedFiles, "mapped file")} · ${plural(data.notes.length, "note")}`
      : "";
    if (this.countsEl.textContent !== counts) this.countsEl.textContent = counts;

    const empty = data
      ? data.notes.length === 0
        ? "No notes yet. They appear as agents work."
        : ""
      : this.error
        ? ""
        : "Loading shared context…";
    this.emptyEl.hidden = empty === "";
    if (this.emptyEl.textContent !== empty) this.emptyEl.textContent = empty;

    const signature = JSON.stringify([this.workspace, data?.notes ?? []]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.renderNotes(data?.notes ?? []);
  }

  private renderNotes(notes: ContextNote[]): void {
    const focused = document.activeElement;
    const focusedFile =
      focused instanceof HTMLElement && this.listEl.contains(focused) ? focused.textContent : null;

    const groups = new Map<string | null, ContextNote[]>();
    for (const note of notes) {
      const group = groups.get(note.file);
      if (group) group.push(note);
      else groups.set(note.file, [note]);
    }
    // General first, then the files by name
    const files = [...groups.keys()].sort((a, b) =>
      a === null ? -1 : b === null ? 1 : a.localeCompare(b)
    );

    this.times = [];
    this.listEl.textContent = "";
    let refocus: HTMLElement | null = null;
    for (const file of files) {
      const section = make("section", "cc-ctx-group");
      const title = make("h3", "cc-ctx-group-title");
      if (file === null) {
        title.textContent = "General";
      } else {
        const link = make("button", "cc-ctx-file", file);
        link.type = "button";
        link.title = `Open ${file}`;
        const workspace = this.workspace;
        link.addEventListener("click", () => this.options.openFile(file, workspace));
        title.appendChild(link);
        if (file === focusedFile) refocus = link;
      }
      section.appendChild(title);
      const sorted = [...(groups.get(file) ?? [])].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt)
      );
      for (const note of sorted) section.appendChild(this.buildNote(note));
      this.listEl.appendChild(section);
    }
    if (focusedFile !== null) (refocus ?? this.element).focus({ preventScroll: true });
  }

  private buildNote(note: ContextNote): HTMLElement {
    const item = make("article", "cc-ctx-note");
    const meta = make("div", "cc-ctx-note-meta");
    if (note.from) {
      meta.appendChild(make("span", "cc-ctx-note-from", `@${note.from.replace(/^@+/, "")}`));
    }
    const time = this.options.formatTime(note.updatedAt);
    if (time) {
      const node = make("span", "cc-ctx-note-time", time);
      this.times.push({ node, value: note.updatedAt });
      meta.appendChild(node);
    }
    if (note.outdated) {
      const badge = make("span", "cc-badge cc-ctx-outdated", "Outdated");
      badge.title = "The file changed after this note";
      meta.appendChild(badge);
    }
    item.append(make("div", "cc-ctx-note-text", note.text), meta);
    return item;
  }
}

export function createContextIcon(size: number): SVGSVGElement {
  return makeIcon(ICON_CONTEXT, size);
}

function parseContext(raw: unknown): ContextData {
  const value = raw as { notes?: unknown; mappedFiles?: unknown } | null;
  if (!value || !Array.isArray(value.notes)) throw new Error("unexpected answer from the server");
  const notes: ContextNote[] = [];
  for (const entry of value.notes as Array<Partial<ContextNote> | null>) {
    if (!entry || typeof entry.text !== "string") continue;
    notes.push({
      file: typeof entry.file === "string" && entry.file ? entry.file : null,
      text: entry.text,
      from: typeof entry.from === "string" ? entry.from : "",
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : "",
      outdated: entry.outdated === true,
    });
  }
  const mapped = Number(value.mappedFiles);
  return { notes, mappedFiles: Number.isFinite(mapped) ? mapped : 0 };
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message.trim() || "unknown error";
}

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

function makeIcon(paths: string[], size: number): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const attrs: Record<string, string> = {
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
