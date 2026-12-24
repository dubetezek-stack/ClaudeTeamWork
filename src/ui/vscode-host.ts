import type { FromHost, FromWebview, OpenTarget, SignInProvider, UpdateState } from "../shared/webview-protocol";

interface VsCodeApi {
  postMessage(message: FromWebview): void;
}

declare const acquireVsCodeApi: undefined | (() => VsCodeApi);

/** Connects the panel to the editor extension, in place of an MCP App host. */
export class VsCodeHost {
  /** `list` is the side bar, with the sessions and Settings; `panel` is the full interface. */
  public readonly view = document.documentElement.dataset.view === "list" ? "list" : "panel";
  public onOpen?: (target: OpenTarget) => void;
  public onChanged?: () => void;
  /** The sign-in terminal was closed, which does not mean that the sign-in worked. */
  public onSignInFinished?: (provider: SignInProvider) => void;

  public onRemoteControlFinished?: (sessionId: string) => void;
  public onUpdateState?: (state: UpdateState) => void;

  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();

  private constructor(private readonly api: VsCodeApi) {
    window.addEventListener("message", (ev: MessageEvent<FromHost>) => {
      const message = ev.data;
      if (message?.type === "open") return this.onOpen?.(message.target);
      if (message?.type === "changed") return this.onChanged?.();
      if (message?.type === "signInFinished") return this.onSignInFinished?.(message.provider);
      if (message?.type === "remoteControlFinished") return this.onRemoteControlFinished?.(message.sessionId);
      if (message?.type === "updateState") return this.onUpdateState?.(message.state);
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

  public openPanel(target: OpenTarget): void {
    this.api.postMessage({ type: "openPanel", target });
  }

  /** Opens a terminal where the user signs in, or installs the CLI. */
  public signIn(provider: SignInProvider, action: "login" | "install"): void {
    this.api.postMessage({ type: "signIn", provider, action });
  }

  /** Opens a terminal where this chat can also be followed from a phone. */
  public remoteControl(sessionId: string): void {
    this.api.postMessage({ type: "remoteControl", sessionId });
  }

  /** The answer arrives in `onUpdateState`. */
  public updates(action: "get" | "check" | "reload"): void {
    this.api.postMessage({ type: "updates", action });
  }

  public setAutomaticUpdates(enabled: boolean): void {
    this.api.postMessage({ type: "setAutomaticUpdates", enabled });
  }

  /** Tells the extension that `onOpen` can be called. */
  public ready(): void {
    this.api.postMessage({ type: "ready" });
  }

  public openUrl(url: string): void {
    this.api.postMessage({ type: "openUrl", url });
  }

  /** Reports the editor theme now and whenever the user changes it. */
  public watchTheme(apply: (theme: "light" | "dark") => void): void {
    const update = () =>
      apply(/vscode-(high-contrast-)?light/.test(document.body.className) ? "light" : "dark");
    update();
    new MutationObserver(update).observe(document.body, { attributeFilter: ["class"] });
  }
}
