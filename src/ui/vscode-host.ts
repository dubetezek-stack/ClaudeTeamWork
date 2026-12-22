import type { FromHost, FromWebview } from "../shared/webview-protocol";

interface VsCodeApi {
  postMessage(message: FromWebview): void;
  getState(): { tab?: string } | undefined;
  setState(state: { tab?: string }): void;
}

declare const acquireVsCodeApi: undefined | (() => VsCodeApi);

/** Connects the panel to the editor extension, in place of an MCP App host. */
export class VsCodeHost {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();

  private constructor(private readonly api: VsCodeApi) {
    window.addEventListener("message", (ev: MessageEvent<FromHost>) => {
      const message = ev.data;
      const call = this.pending.get(message?.id);
      if (!call) return;
      this.pending.delete(message.id);
      if (message.type === "toolResult") call.resolve(message.result);
      else call.reject(new Error(message.error));
    });
  }

  /** Returns null when the panel is not running inside the editor extension. */
  public static detect(): VsCodeHost | null {
    return typeof acquireVsCodeApi === "function" ? new VsCodeHost(acquireVsCodeApi()) : null;
  }

  public callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.api.postMessage({ type: "callTool", id, name, args });
    });
  }

  public openFile(path: string, cwd?: string): void {
    this.api.postMessage({ type: "openFile", path, cwd });
  }

  public openUrl(url: string): void {
    this.api.postMessage({ type: "openUrl", url });
  }

  public get tab(): string {
    return this.api.getState()?.tab ?? "teamwork";
  }

  public set tab(tab: string) {
    this.api.setState({ tab });
  }

  /** Reports the editor theme now and whenever the user changes it. */
  public watchTheme(apply: (theme: "light" | "dark") => void): void {
    const update = () =>
      apply(/vscode-(high-contrast-)?light/.test(document.body.className) ? "light" : "dark");
    update();
    new MutationObserver(update).observe(document.body, { attributeFilter: ["class"] });
  }
}
