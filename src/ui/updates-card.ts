import { RELEASES_PAGE, type UpdateState } from "../shared/webview-protocol";
import { APP_VERSION } from "./app-version";
import { bridge } from "./bridge";

/** The Updates card in Settings. It is built once, so an update does not move the focus. */
export class UpdatesCard {
  public readonly element = document.createElement("div");
  private readonly status = document.createElement("p");
  private readonly automaticLabel = document.createElement("label");
  private readonly automatic = document.createElement("input");
  private readonly checkButton = button("cc-btn-xs", "↻ Check for Updates");
  private readonly reloadButton = button("cc-btn-primary", "Reload Window");

  constructor() {
    this.element.className = "cc-card cc-updates-card";
    const title = document.createElement("h3");
    title.textContent = "Updates";
    this.status.setAttribute("role", "status");

    this.automatic.type = "checkbox";
    this.automatic.addEventListener("change", () => bridge.vscode?.setAutomaticUpdates(this.automatic.checked));
    this.automaticLabel.className = "cc-checkbox-label";
    this.automaticLabel.append(this.automatic, "Install new versions automatically");

    this.checkButton.addEventListener("click", () => bridge.vscode?.updates("check"));
    this.reloadButton.addEventListener("click", () => bridge.vscode?.updates("reload"));
    const github = button("cc-btn-xs", "View Releases on GitHub ↗");
    github.addEventListener("click", () => void bridge.openExternalUrl(RELEASES_PAGE));

    const actions = document.createElement("div");
    actions.className = "cc-updates-actions";
    actions.append(this.reloadButton, this.checkButton, github);
    this.element.append(title, this.status, this.automaticLabel, actions);
    this.show(null);
  }

  /** `null` until the extension answers, and always in the Antigravity plugin. */
  public show(state: UpdateState | null): void {
    const canUpdate = Boolean(state?.selfUpdating);
    const working = state?.status === "checking" || state?.status === "installing";
    this.status.textContent = describe(state);
    this.automaticLabel.hidden = !canUpdate;
    this.automatic.checked = Boolean(state?.automatic);
    this.checkButton.hidden = !canUpdate;
    this.checkButton.disabled = working;
    this.reloadButton.hidden = state?.status !== "ready";
  }
}

function describe(state: UpdateState | null): string {
  if (!state) {
    return bridge.vscode ? "Reading the update settings…" : "New versions are published on GitHub.";
  }
  if (!state.selfUpdating) return "The editor updates this copy of Claude Teamwork.";
  switch (state.status) {
    case "checking":
      return "Checking for updates…";
    case "installing":
      return `Installing version ${state.version}…`;
    case "ready":
      return `Version ${state.version} is installed. Reload the window to use it.`;
    case "failed":
      return `The last update attempt failed: ${state.error}`;
    case "latest":
      return `Version ${APP_VERSION} is the latest.${lastCheck(state)}`;
    default:
      return `You have version ${APP_VERSION}.${lastCheck(state)}`;
  }
}

function lastCheck({ lastCheck: time }: UpdateState): string {
  if (!time) return "";
  return ` Last check: ${new Date(time).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}.`;
}

function button(className: string, text: string): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = text;
  return element;
}
