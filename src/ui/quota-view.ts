/* The Usage panel of the model menu: what is left of the Claude plan and of the Gemini quota. */
import type { GeminiStatus, PlanLimits, PlanWindow } from "./types";
import { LOW_PERCENT, formatResetIn, formatWhen, hasReset, percentLeft } from "./usage-view";

export interface QuotaViewOptions {
  /** Opens and closes the panel; it is created and placed by the caller. */
  button: HTMLButtonElement;
  getPlanLimits: () => PlanLimits | undefined;
  loadGemini: (refresh: boolean) => Promise<GeminiStatus>;
  /** Absent where a terminal cannot be opened. */
  onSignInGemini?: () => void;
  /** Called after the panel opens or closes, so the caller can place it. */
  onToggle: (open: boolean) => void;
}

export class QuotaView {
  /** The caller puts it next to the menu, which clips what is inside it. */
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
    this.element.setAttribute("aria-label", "Usage");

    // Shown only when the panel covers the menu
    const back = make("button", "cc-btn-xs cc-quota-back", "‹ Back") as HTMLButtonElement;
    back.type = "button";
    back.addEventListener("click", () => this.close(true));
    this.refreshBtn = make("button", "cc-btn-xs", "Refresh") as HTMLButtonElement;
    this.refreshBtn.type = "button";
    this.refreshBtn.addEventListener("click", () => void this.loadGemini(true));
    const head = make("div", "cc-quota-head");
    head.append(back, make("h2", "cc-quota-heading", "Usage"), this.refreshBtn);

    this.claudeEl = make("div", "cc-quota-rows");
    const claude = make("section", "cc-quota-section");
    claude.append(make("h3", "cc-quota-title", "Claude plan"), this.claudeEl);

    this.geminiEl = make("div", "cc-quota-rows");
    this.geminiEl.setAttribute("aria-live", "polite");
    const gemini = make("section", "cc-quota-section");
    gemini.append(make("h3", "cc-quota-title", "Gemini Models"), this.geminiEl);
    this.element.append(head, claude, gemini);

    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", this.element.id);
    button.addEventListener("click", () => (this.isOpen ? this.close(true) : this.open()));
  }

  get isOpen(): boolean {
    return !this.element.hidden;
  }

  open(): void {
    this.element.hidden = false;
    this.options.button.setAttribute("aria-expanded", "true");
    this.renderPlan();
    void this.loadGemini(false);
    this.options.onToggle(true);
    this.element.focus();
  }

  close(refocus: boolean): void {
    if (!this.isOpen) return;
    this.element.hidden = true;
    this.options.button.setAttribute("aria-expanded", "false");
    this.options.onToggle(false);
    if (refocus) this.options.button.focus();
  }

  renderPlan(): void {
    if (!this.isOpen) return;
    const limits = this.options.getPlanLimits();
    const windows: Array<[string, PlanWindow | undefined]> = [
      ["Weekly limit", limits?.sevenDay],
      ["5-hour limit", limits?.fiveHour],
    ];
    const rows: HTMLElement[] = [];
    for (const [label, window] of windows) {
      if (!window) continue;
      if (hasReset(window)) {
        rows.push(note(`${label}: has reset since the last message.`));
        continue;
      }
      rows.push(limitRow(label, percentLeft(window), window.resetsAt));
    }
    if (rows.length === 0) {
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

  private async loadGemini(refresh: boolean): Promise<void> {
    const seq = ++this.geminiSeq;
    this.refreshBtn.setAttribute("aria-busy", "true");
    this.refreshBtn.textContent = "Loading…";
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
      const { onSignInGemini } = this.options;
      if (onSignInGemini && status.installed && !status.signedIn) {
        const signIn = make("button", "cc-btn-xs cc-sign-in-btn", "Sign in to Gemini") as HTMLButtonElement;
        signIn.type = "button";
        signIn.addEventListener("click", onSignInGemini);
        rows.push(signIn);
      }
    } catch (err) {
      rows = [note(err instanceof Error ? err.message : "Could not reach Gemini.", true)];
    }
    if (seq !== this.geminiSeq) return;
    this.refreshBtn.removeAttribute("aria-busy");
    this.refreshBtn.textContent = "Refresh";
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
