/* The Usage panel of the model menu: what is left of the Claude plan and of the Gemini quota. */
import type { GeminiStatus, PlanLimits, PlanWindow } from "./types";
import {
  LOW_PERCENT,
  formatResetIn,
  formatWhen,
  hasReset,
  percentLeft,
  planManageUrl,
  planName,
} from "./usage-view";

/** How long the mouse rests on the button before the panel opens. */
const HOVER_OPEN_MS = 120;
/** Time to cross from the button to the panel, or back. */
const HOVER_CLOSE_MS = 300;
/** A close can uncover the button under a still mouse, which must not reopen the panel. */
const HOVER_IGNORE_MS = 300;

export interface QuotaViewOptions {
  /** Opens and closes the panel; it is created and placed by the caller. */
  button: HTMLButtonElement;
  getPlanLimits: () => PlanLimits | undefined;
  loadGemini: (refresh: boolean) => Promise<GeminiStatus>;
  /** Reads the plan limits into the state, without sending a message. Rejects when it cannot. */
  loadPlan: (refresh: boolean) => Promise<void>;
  /** Opens a page in the browser. */
  openUrl: (url: string) => void;
  /** Why the limits cannot be asked for; null when Claude is ready or not checked yet. */
  claudeProblem: () => "missing" | "signed-out" | null;
  /** Like createGeminiButton, for Claude. */
  createClaudeButton?: () => HTMLButtonElement;
  /** Install or sign-in button; absent where a terminal cannot be opened. */
  createGeminiButton?: () => HTMLButtonElement;
  /** Called after the panel opens or closes, so the caller can place it. */
  onToggle: (open: boolean) => void;
}

export class QuotaView {
  /** The caller puts it next to the menu, which clips what is inside it. */
  public readonly element: HTMLElement;
  private readonly claudeEl: HTMLElement;
  /** Names the plan and opens the page where it is changed. */
  private readonly planBtn: HTMLButtonElement;
  private readonly geminiEl: HTMLElement;
  private readonly refreshBtn: HTMLButtonElement;
  /** Only the latest request is shown. */
  private geminiSeq = 0;
  private planSeq = 0;
  private geminiBusy = false;
  private planBusy = false;
  private planError = "";
  /** Opened or kept by a click or the keyboard: the mouse leaving does not close it. */
  private pinned = false;
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private ignoreHoverUntil = 0;

  constructor(private readonly options: QuotaViewOptions) {
    const { button } = options;
    this.element = make("div", "cc-quota-panel");
    this.element.id = "cc-quota-panel";
    this.element.hidden = true;
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-label", "Usage");

    // Shown only when the panel covers the menu
    const back = make("button", "cc-btn-xs cc-quota-back", "‹ Back") as HTMLButtonElement;
    back.type = "button";
    back.addEventListener("click", () => this.close(true));
    this.refreshBtn = make("button", "cc-btn-xs", "Refresh") as HTMLButtonElement;
    this.refreshBtn.type = "button";
    this.refreshBtn.addEventListener("click", () => this.load(true));
    const head = make("div", "cc-quota-head");
    head.append(back, make("h2", "cc-quota-heading", "Usage"), this.refreshBtn);

    this.claudeEl = make("div", "cc-quota-rows");
    this.claudeEl.setAttribute("aria-live", "polite");
    const claude = make("section", "cc-quota-section");
    this.planBtn = make("button", "cc-quota-plan") as HTMLButtonElement;
    this.planBtn.type = "button";
    this.planBtn.title = "Upgrade, downgrade or cancel your plan on claude.ai";
    this.planBtn.addEventListener("click", () =>
      options.openUrl(planManageUrl(options.getPlanLimits()?.plan))
    );
    const claudeHead = make("div", "cc-quota-line");
    claudeHead.append(make("h3", "cc-quota-title", "Claude plan"), this.planBtn);
    claude.append(claudeHead, this.claudeEl);

    this.geminiEl = make("div", "cc-quota-rows");
    this.geminiEl.setAttribute("aria-live", "polite");
    const gemini = make("section", "cc-quota-section");
    gemini.append(make("h3", "cc-quota-title", "Gemini Models"), this.geminiEl);
    this.element.append(head, claude, gemini);

    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", this.element.id);
    button.addEventListener("click", () => (this.isOpen && this.pinned ? this.close(true) : this.open()));

    // Mouse only: a touch must not open on its way to a click
    for (const target of [button, this.element]) {
      target.addEventListener("pointerenter", (event) => {
        if ((event as PointerEvent).pointerType === "mouse") this.hoverIn(target === button);
      });
      target.addEventListener("pointerleave", (event) => {
        if ((event as PointerEvent).pointerType === "mouse") this.hoverOut();
      });
    }
    // Using the panel keeps it. "Back" has already closed it when its click gets here.
    const pin = () => {
      if (this.isOpen) this.pin();
    };
    this.element.addEventListener("click", pin);
    this.element.addEventListener("focusin", pin);
  }

  get isOpen(): boolean {
    return !this.element.hidden;
  }

  /** Opens pinned and takes the focus; a panel already open by hover is only pinned. */
  open(): void {
    this.pin();
    if (!this.isOpen) this.show();
    this.element.focus();
  }

  close(refocus: boolean): void {
    // Before the check: a hover still waiting must not open after the menu is gone
    this.clearTimers();
    this.pinned = false;
    if (!this.isOpen) return;
    this.ignoreHoverUntil = Date.now() + HOVER_IGNORE_MS;
    this.element.hidden = true;
    this.options.button.setAttribute("aria-expanded", "false");
    this.options.onToggle(false);
    if (refocus) this.options.button.focus();
  }

  renderPlan(): void {
    if (!this.isOpen) return;
    const problem = this.options.claudeProblem();
    this.planBtn.hidden = problem !== null;
    const plan = planName(this.options.getPlanLimits()?.plan);
    this.planBtn.textContent = plan || "Manage";
    this.planBtn.setAttribute("aria-label", plan ? `${plan}: manage your plan` : "Manage your plan");
    if (problem) {
      // Kept while nothing changes, so a focused button is not replaced
      if (this.claudeEl.dataset.problem === problem) return;
      this.claudeEl.dataset.problem = problem;
      const text =
        problem === "missing"
          ? "The terminal version of Claude Code (CLI) is not installed."
          : "Sign in to Claude to see the plan limits.";
      const button = this.options.createClaudeButton?.();
      this.claudeEl.replaceChildren(note(text), ...(button ? [button] : []));
      return;
    }
    delete this.claudeEl.dataset.problem;
    const limits = this.options.getPlanLimits();
    const windows: Array<[string, PlanWindow | undefined]> = [
      ["Weekly limit", limits?.sevenDay],
      ["5-hour limit", limits?.fiveHour],
    ];
    const rows: HTMLElement[] = [];
    for (const [label, window] of windows) {
      if (!window) continue;
      if (hasReset(window)) {
        rows.push(note(`${label}: has reset since it was last read.`));
        continue;
      }
      rows.push(limitRow(label, percentLeft(window), window.resetsAt));
    }
    if (rows.length === 0 && this.planBusy) {
      rows.push(note("Loading…"));
    } else if (rows.length === 0) {
      if (this.planError) rows.push(note(this.planError, true));
      rows.push(note("Appears after the first message to Claude."));
    } else {
      const asOf = formatWhen(limits?.updatedAt);
      if (asOf) rows.push(note(`As of ${asOf}`));
    }
    this.claudeEl.replaceChildren(...rows);
  }

  /** Asks again, for example after a sign-in. Does nothing while the panel is closed. */
  reloadGemini(): void {
    if (this.isOpen) void this.loadGemini(false);
  }

  /** Asks again after a sign-in. Does nothing while the panel is closed. */
  reloadPlan(): void {
    if (!this.isOpen) return;
    void this.loadPlan(true);
  }

  private show(): void {
    this.element.hidden = false;
    this.options.button.setAttribute("aria-expanded", "true");
    this.load(false);
    this.options.onToggle(true);
  }

  private pin(): void {
    this.clearTimers();
    this.pinned = true;
  }

  private hoverIn(onButton: boolean): void {
    this.clearTimers();
    if (this.isOpen || !onButton || Date.now() < this.ignoreHoverUntil) return;
    this.openTimer = setTimeout(() => this.show(), HOVER_OPEN_MS);
  }

  private hoverOut(): void {
    this.clearTimers();
    if (!this.isOpen || this.pinned) return;
    this.closeTimer = setTimeout(() => this.close(false), HOVER_CLOSE_MS);
  }

  private clearTimers(): void {
    clearTimeout(this.openTimer);
    clearTimeout(this.closeTimer);
  }

  /** Both at once: a slow or failed one does not hold back the other. */
  private load(refresh: boolean): void {
    void this.loadPlan(refresh);
    void this.loadGemini(refresh);
  }

  private async loadPlan(refresh: boolean): Promise<void> {
    const seq = ++this.planSeq;
    this.planError = "";
    this.planBusy = !this.options.claudeProblem();
    this.showBusy();
    this.renderPlan();
    if (!this.planBusy) return;
    let error = "";
    try {
      await this.options.loadPlan(refresh);
    } catch (err) {
      error = err instanceof Error ? err.message : "Could not read the Claude usage.";
    }
    if (seq !== this.planSeq) return;
    this.planError = error;
    this.planBusy = false;
    this.showBusy();
    this.renderPlan();
  }

  private showBusy(): void {
    const busy = this.geminiBusy || this.planBusy;
    if (busy) this.refreshBtn.setAttribute("aria-busy", "true");
    else this.refreshBtn.removeAttribute("aria-busy");
    this.refreshBtn.textContent = busy ? "Loading…" : "Refresh";
  }

  private async loadGemini(refresh: boolean): Promise<void> {
    const seq = ++this.geminiSeq;
    this.geminiBusy = true;
    this.showBusy();
    this.geminiEl.replaceChildren(note("Loading…"));
    let rows: HTMLElement[];
    try {
      const status = await this.options.loadGemini(refresh);
      rows = status.quota.map((q) => limitRow(q.label, Math.round(q.remainingPercent), q.resetsAt));
      const problem =
        status.error ??
        (!status.installed
          ? "The Antigravity CLI (agy) was not found."
          : !status.signedIn
            ? "Sign in to the Antigravity CLI (agy) to see the quota."
            : "");
      if (problem) rows.push(note(problem, true));
      else if (rows.length === 0) rows.push(note("No quota was reported."));
      const { createGeminiButton } = this.options;
      if (createGeminiButton && !(status.installed && status.signedIn)) {
        rows.push(createGeminiButton());
      }
    } catch (err) {
      rows = [note(err instanceof Error ? err.message : "Could not reach Gemini.", true)];
    }
    if (seq !== this.geminiSeq) return;
    this.geminiBusy = false;
    this.showBusy();
    this.geminiEl.replaceChildren(...rows);
  }
}

/** A small gauge, drawn with the color of the text around it. */
export function createGaugeIcon(size: number): SVGSVGElement {
  const svg = svgNode("svg", {
    class: "cc-gauge",
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 1.4,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }) as SVGSVGElement;
  svg.append(
    svgNode("path", { d: "M3.9 13a6.25 6.25 0 1 1 8.2 0Z" }),
    svgNode("path", { d: "M8 8.75 10.75 6" })
  );
  return svg;
}

function limitRow(label: string, left: number, resetsAt: string | undefined): HTMLElement {
  const row = make("div", `cc-quota-row${left <= LOW_PERCENT ? " is-low" : ""}`);
  const value = make("span", "cc-quota-value", `${left}% left`);
  value.appendChild(ring(left));
  const line = make("div", "cc-quota-line");
  line.append(make("span", "", label), value);
  row.appendChild(line);
  const resetIn = formatResetIn(resetsAt);
  if (resetIn) {
    const when = note(`Resets in ${resetIn}`);
    when.title = formatWhen(resetsAt);
    row.appendChild(when);
  }
  return row;
}

/** The text next to it says the same, so it is hidden from screen readers. */
function ring(left: number): SVGElement {
  const svg = svgNode("svg", {
    class: "cc-quota-ring",
    width: 16,
    height: 16,
    viewBox: "0 0 16 16",
    fill: "none",
    "stroke-width": 2,
    "aria-hidden": "true",
  });
  const circle = { cx: 8, cy: 8, r: 6, pathLength: 100 };
  svg.appendChild(svgNode("circle", { ...circle, class: "cc-quota-ring-track" }));
  if (left > 0) {
    svg.appendChild(
      svgNode("circle", {
        ...circle,
        class: "cc-quota-ring-left",
        "stroke-dasharray": `${left} 100`,
        transform: "rotate(-90 8 8)",
      })
    );
  }
  return svg;
}

function svgNode(tag: string, attributes: Record<string, string | number>): SVGElement {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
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
