/* Panel under the header with what is left of the Claude plan and of the Gemini quota. */
import type { GeminiStatus, PlanLimits, PlanWindow } from "./types";
import { formatWhen, hasReset, percentLeft } from "./usage-view";

export interface QuotaViewOptions {
  /** Opens and closes the panel; it is created and placed by the caller. */
  button: HTMLButtonElement;
  getPlanLimits: () => PlanLimits | undefined;
  loadGemini: (refresh: boolean) => Promise<GeminiStatus>;
  onOpen?: () => void;
}

export class QuotaView {
  public readonly element: HTMLElement;
  private readonly claudeEl: HTMLElement;
  private readonly geminiEl: HTMLElement;
  private readonly refreshBtn: HTMLButtonElement;
  /** Only the latest request is shown. */
  private geminiSeq = 0;

  constructor(private readonly options: QuotaViewOptions) {
    const { button } = options;
    this.element = make("div", "cc-quota-panel");
    this.element.id = "cc-quota-panel";
    this.element.hidden = true;
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-label", "Quota left");

    this.claudeEl = make("div", "cc-quota-section");
    const claudeHead = make("div", "cc-quota-head");
    claudeHead.append(make("h3", "cc-quota-title", "Claude plan"));
    const claude = make("div", "cc-quota-section");
    claude.append(claudeHead, this.claudeEl);

    this.refreshBtn = make("button", "cc-btn-xs", "Refresh") as HTMLButtonElement;
    this.refreshBtn.type = "button";
    this.refreshBtn.addEventListener("click", () => void this.loadGemini(true));
    const geminiHead = make("div", "cc-quota-head");
    geminiHead.append(make("h3", "cc-quota-title", "Gemini (Antigravity)"), this.refreshBtn);
    this.geminiEl = make("div", "cc-quota-section");
    this.geminiEl.setAttribute("aria-live", "polite");
    const gemini = make("div", "cc-quota-section");
    gemini.append(geminiHead, this.geminiEl);
    this.element.append(claude, gemini);

    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", this.element.id);
    button.addEventListener("click", () => (this.isOpen ? this.close(true) : this.open()));

    // In the capture phase, so that handlers which stop the click cannot keep the panel open
    document.addEventListener(
      "click",
      (ev) => {
        const target = ev.target as Node | null;
        if (!this.isOpen || !target) return;
        if (!this.element.contains(target) && !button.contains(target)) this.close(false);
      },
      true
    );
    document.addEventListener(
      "keydown",
      (ev) => {
        if (!this.isOpen || ev.key !== "Escape") return;
        ev.preventDefault();
        ev.stopPropagation();
        this.close(true);
      },
      true
    );
  }

  get isOpen(): boolean {
    return !this.element.hidden;
  }

  open(): void {
    this.options.onOpen?.();
    this.element.hidden = false;
    this.options.button.setAttribute("aria-expanded", "true");
    this.renderPlan();
    this.element.focus();
    void this.loadGemini(false);
  }

  close(refocus: boolean): void {
    const hadFocus = this.element.contains(document.activeElement);
    this.element.hidden = true;
    this.options.button.setAttribute("aria-expanded", "false");
    if (refocus || hadFocus) this.options.button.focus();
  }

  renderPlan(): void {
    if (!this.isOpen) return;
    const limits = this.options.getPlanLimits();
    const windows: Array<[string, PlanWindow | undefined]> = [
      ["5-hour limit", limits?.fiveHour],
      ["Weekly limit", limits?.sevenDay],
    ];
    const rows: HTMLElement[] = [];
    for (const [label, window] of windows) {
      if (!window) continue;
      if (hasReset(window)) {
        rows.push(note(`${label}: has reset since the last message.`));
        continue;
      }
      rows.push(bar(label, percentLeft(window), window.resetsAt));
    }
    if (rows.length === 0) {
      rows.push(note("Appears after the first message to Claude."));
    } else {
      const asOf = formatWhen(limits?.updatedAt);
      if (asOf) rows.push(note(`As of ${asOf}`));
    }
    this.claudeEl.replaceChildren(...rows);
  }

  private async loadGemini(refresh: boolean): Promise<void> {
    const seq = ++this.geminiSeq;
    this.refreshBtn.setAttribute("aria-busy", "true");
    this.refreshBtn.textContent = "Loading…";
    this.geminiEl.replaceChildren(note("Loading…"));
    let rows: HTMLElement[];
    try {
      const status = await this.options.loadGemini(refresh);
      rows = status.quota.map((q) => bar(q.label, Math.round(q.remainingPercent), q.resetsAt));
      const problem =
        status.error ??
        (!status.installed
          ? "The Antigravity CLI (agy) was not found."
          : !status.signedIn
            ? "Sign in to the Antigravity CLI (agy) to see the quota."
            : "");
      if (problem) rows.push(note(problem, true));
      else if (rows.length === 0) rows.push(note("No quota was reported."));
    } catch (err) {
      rows = [note(err instanceof Error ? err.message : "Could not reach Gemini.", true)];
    }
    if (seq !== this.geminiSeq) return;
    this.refreshBtn.removeAttribute("aria-busy");
    this.refreshBtn.textContent = "Refresh";
    this.geminiEl.replaceChildren(...rows);
  }
}

function bar(label: string, left: number, resetsAt: string | undefined): HTMLElement {
  const row = make("div", `cc-quota-row${left <= 20 ? " is-low" : ""}`);
  const line = make("div", "cc-quota-line");
  line.append(make("span", "", label), make("span", "cc-quota-value", `${left}% left`));
  const track = make("div", "cc-quota-bar");
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", label);
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "100");
  track.setAttribute("aria-valuenow", String(left));
  track.setAttribute("aria-valuetext", `${left}% left`);
  const fill = make("div", "cc-quota-fill");
  fill.style.width = `${left}%`;
  track.appendChild(fill);
  row.append(line, track);
  const when = formatWhen(resetsAt);
  if (when) row.appendChild(make("p", "cc-quota-note", `Resets ${when}`));
  return row;
}

function note(text: string, isError = false): HTMLElement {
  return make("p", `cc-quota-note${isError ? " is-error" : ""}`, text);
}

function make(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
