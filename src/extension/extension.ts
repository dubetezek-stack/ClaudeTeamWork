import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { ApiKeyVault } from "./api-key";
import { ServerClient } from "./server-client";
import { Updater } from "./updater";
import type { FromHost, FromWebview, OpenTarget, SignInProvider } from "../shared/webview-protocol";

const VIEW_ID = "claudeTeamwork.panel";

/** Tools after which the other views must read their lists again. */
const CHANGING_TOOLS = new Set([
  "app_chat_send",
  "app_chat_stop",
  "app_chat_delete",
  "app_chat_resume",
  "app_history_open",
  "app_team_start",
  "app_team_message",
  "app_team_stop",
  "app_team_resume",
  "app_save_config",
  "app_refresh_models",
]);

/** The only tools the panel may call. `app_sign_in` is handled apart, in `isAllowedCall`. */
const PANEL_TOOLS = new Set([
  ...CHANGING_TOOLS,
  "app_get_state",
  "app_update_cli",
  "app_chat_poll",
  "app_approval",
  "app_history_list",
  "app_cloud_list",
  "app_cloud_open",
  "app_list_files",
  "app_team_poll",
  "app_team_context",
  "app_gemini",
  "app_plan_usage",
  "app_voice",
]);

let server: ServerClient | undefined;
let updater: Updater | undefined;
let vault: ApiKeyVault | undefined;
const webviews = new Set<vscode.Webview>();
/** The full panel. There is one, and it moves to whatever is opened. */
let panel: vscode.WebviewPanel | undefined;
let panelReady = false;
let pendingTarget: OpenTarget | undefined;

const SIGN_IN_NAMES: Record<SignInProvider, string> = { claude: "Claude", gemini: "Gemini" };
const signInTerminals = new Map<SignInProvider, vscode.Terminal>();
/** Chats open in Remote Control, by session. The terminal is missing while it is being opened. */
const remoteTerminals = new Map<string, vscode.Terminal | undefined>();

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel("Claude Teamwork");
  const sharedDir = context.globalStorageUri.fsPath;

  const keys = new ApiKeyVault({
    secrets: context.secrets,
    configDir: sharedDir,
    log: (line) => log.appendLine(line),
  });
  vault = keys;
  server = new ServerClient({
    serverPath: context.asAbsolutePath(path.join("dist", "server.cjs")),
    // Sessions and runs belong to the open project; settings are shared by all windows.
    dataDir: context.storageUri?.fsPath ?? path.join(sharedDir, "no-folder"),
    configDir: sharedDir,
    workspacePath: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    readApiKey: () => keys.read(),
    log: (line) => log.appendLine(line),
  });

  const open = (target?: OpenTarget) => openPanel(context.extensionUri, target);
  updater = new Updater({
    context,
    isBusy,
    log: (line) => log.appendLine(line),
    onState: (state) => {
      for (const webview of webviews) {
        void webview.postMessage({ type: "updateState", state } satisfies FromHost);
      }
    },
  });

  context.subscriptions.push(
    log,
    updater,
    // The key may have been changed in another window
    keys.onChange(() => void giveKeyToServer(keys)),
    vscode.window.onDidCloseTerminal((closed) => {
      for (const [sessionId, terminal] of remoteTerminals) {
        if (terminal !== closed) continue;
        remoteTerminals.delete(sessionId);
        void finishRemoteControl(sessionId);
      }
      for (const [provider, terminal] of signInTerminals) {
        if (terminal !== closed) continue;
        signInTerminals.delete(provider);
        for (const webview of webviews) {
          void webview.postMessage({ type: "signInFinished", provider } satisfies FromHost);
        }
      }
    }),
    vscode.window.registerWebviewViewProvider(
      VIEW_ID,
      {
        resolveWebviewView: (view) => {
          const connection = connectWebview(view.webview, context.extensionUri, "list");
          view.onDidDispose(() => connection.dispose());
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } }
    ),
    vscode.commands.registerCommand("claudeTeamwork.open", () =>
      vscode.commands.executeCommand(`${VIEW_ID}.focus`)
    ),
    vscode.commands.registerCommand("claudeTeamwork.openInEditor", () => open()),
    vscode.commands.registerCommand("claudeTeamwork.newSession", () => open({ kind: "new-chat" })),
    vscode.commands.registerCommand("claudeTeamwork.newTeam", () => open({ kind: "new-team" })),
    vscode.commands.registerCommand("claudeTeamwork.checkForUpdates", () => updater?.check(true))
  );
  updater.start();
}

/** A server that is not running reads the key when it starts. */
async function giveKeyToServer(keys: ApiKeyVault): Promise<void> {
  if (!server?.isRunning) return;
  try {
    await server.callTool("app_save_config", { anthropicApiKey: (await keys.read()) ?? "" });
    for (const webview of webviews) void webview.postMessage({ type: "changed" } satisfies FromHost);
  } catch {
    // It stopped meanwhile
  }
}

export async function deactivate(): Promise<void> {
  await server?.dispose();
}

/** Whether a reload would interrupt a chat, a team or a terminal opened from the panel. */
async function isBusy(): Promise<boolean> {
  if (remoteTerminals.size > 0 || signInTerminals.size > 0) return true;
  if (!server?.isRunning) return false;
  try {
    const { structuredContent } = (await server.callTool("app_get_state", {})) as {
      structuredContent?: Partial<Record<"sessions" | "teamRuns", Array<{ status: string }>>>;
    };
    const { sessions = [], teamRuns = [] } = structuredContent ?? {};
    return (
      sessions.some((session) => session.status === "running") ||
      teamRuns.some((run) => ["planning", "executing", "verifying", "fixing"].includes(run.status))
    );
  } catch {
    // A server that does not answer may still be working; one that exited is not
    return server.isRunning;
  }
}

/** Shows the full panel, creating it if needed, and opens `target` in it. */
function openPanel(extensionUri: vscode.Uri, target?: OpenTarget): void {
  pendingTarget = target ?? pendingTarget;
  if (panel) {
    panel.reveal();
    if (panelReady) sendPendingTarget();
    return;
  }

  panel = vscode.window.createWebviewPanel(
    "claudeTeamwork.editor",
    "Claude Teamwork",
    vscode.ViewColumn.Active,
    { retainContextWhenHidden: true }
  );
  panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.png");
  const connection = connectWebview(panel.webview, extensionUri, "panel");
  panel.onDidDispose(() => {
    connection.dispose();
    panel = undefined;
    panelReady = false;
    pendingTarget = undefined;
  });
}

function sendPendingTarget(): void {
  if (!pendingTarget) return;
  void panel?.webview.postMessage({ type: "open", target: pendingTarget } satisfies FromHost);
  pendingTarget = undefined;
}

function connectWebview(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  view: "list" | "panel"
): vscode.Disposable {
  const dist = vscode.Uri.joinPath(extensionUri, "dist");
  webview.options = { enableScripts: true, localResourceRoots: [dist] };

  const subscription = webview.onDidReceiveMessage(async (message: FromWebview) => {
    switch (message.type) {
      case "callTool": {
        let reply: FromHost;
        try {
          if (!isAllowedCall(message.name, message.args)) {
            throw new Error(`The panel cannot call ${message.name}.`);
          }
          // Two processes writing to one conversation would break it
          if (message.name === "app_chat_send" && remoteTerminals.has(message.args?.sessionId as string)) {
            throw new Error("This chat is open in Remote Control. Close its terminal to continue here.");
          }
          const newKey = message.name === "app_save_config" ? message.args?.anthropicApiKey : undefined;
          if (typeof newKey === "string") await vault!.save(newKey);
          const result = await server!.callTool(message.name, message.args);
          reply = { type: "toolResult", id: message.id, result };
        } catch (err) {
          reply = { type: "toolError", id: message.id, error: errorText(err) };
        }
        void webview.postMessage(reply);
        if (CHANGING_TOOLS.has(message.name)) {
          for (const other of webviews) {
            if (other !== webview) void other.postMessage({ type: "changed" } satisfies FromHost);
          }
        }
        return;
      }
      case "openPanel":
        return openPanel(extensionUri, message.target);
      case "ready":
        if (view === "panel") {
          panelReady = true;
          sendPendingTarget();
        }
        return;
      case "openFile":
        return openFile(message.path, message.cwd);
      case "signIn":
        return signIn(message.provider, message.action);
      case "remoteControl":
        return remoteControl(message.sessionId);
      case "updates":
        if (message.action === "check") return updater?.check(true);
        if (message.action === "reload") return updater?.reload();
        if (updater) void webview.postMessage({ type: "updateState", state: updater.state } satisfies FromHost);
        return;
      case "setAutomaticUpdates":
        if (typeof message.enabled === "boolean") await updater?.setAutomatic(message.enabled);
        return;
      case "openUrl":
        if (/^https?:\/\//i.test(message.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(message.url));
        }
        return;
    }
  });

  webviews.add(webview);
  webview.html = renderHtml(webview, dist, view);
  return new vscode.Disposable(() => {
    webviews.delete(webview);
    subscription.dispose();
  });
}

/** The panel may check a sign-in; only `signIn` below may ask for a command to run. */
function isAllowedCall(name: string, args: Record<string, unknown> | undefined): boolean {
  return PANEL_TOOLS.has(name) || (name === "app_sign_in" && args?.action === "check");
}

/** Opens a terminal where the user signs in. The command comes from the server, never from the webview. */
async function signIn(provider: SignInProvider, action: "login" | "install"): Promise<void> {
  if (!Object.hasOwn(SIGN_IN_NAMES, provider) || !["login", "install"].includes(action)) return;
  const label = SIGN_IN_NAMES[provider];
  try {
    if (!signInTerminals.has(provider)) {
      const reply = await server!.callTool("app_sign_in", { provider, action });
      const { command, args, env } = readTerminalCommand(reply);
      // A second click may have opened it in the meantime
      if (!signInTerminals.has(provider)) {
        signInTerminals.set(
          provider,
          vscode.window.createTerminal({
            name: action === "install" ? `Install ${label}` : `Sign in to ${label}`,
            shellPath: command,
            shellArgs: args,
            env,
            isTransient: true,
          })
        );
      }
    }
    signInTerminals.get(provider)?.show();
  } catch (err) {
    const what = action === "install" ? `install ${label}` : `sign in to ${label}`;
    void vscode.window.showErrorMessage(`Could not ${what}: ${errorText(err)}`);
  }
}

/** Opens the chat in a terminal with Claude Code's Remote Control. The server gives the command. */
async function remoteControl(sessionId: string): Promise<void> {
  if (typeof sessionId !== "string" || !sessionId) return;
  // Already open, or being opened by an earlier request
  if (remoteTerminals.has(sessionId)) return remoteTerminals.get(sessionId)?.show();
  remoteTerminals.set(sessionId, undefined);
  try {
    const reply = await server!.callTool("app_remote_control", { sessionId, action: "start" });
    const { command, args, env, cwd } = readTerminalCommand(reply);
    const terminal = vscode.window.createTerminal({
      name: "Remote Control",
      shellPath: command,
      shellArgs: args,
      env,
      cwd,
      isTransient: true,
    });
    remoteTerminals.set(sessionId, terminal);
    terminal.show();
    if ((reply as { structuredContent: { firstUse?: boolean } }).structuredContent.firstUse) explainFirstUse();
  } catch (err) {
    remoteTerminals.delete(sessionId);
    void vscode.window.showErrorMessage(`Could not start Remote Control: ${errorText(err)}`);
  }
}

function explainFirstUse(): void {
  void vscode.window.showInformationMessage(
    "Claude Code has never been set up in a terminal here, so it first asks for a theme and a few other things. Answer them in the terminal; it asks only once, and then goes on with what you opened."
  );
}

/** Brings the messages from the phone into the chat, then tells the views to reload it. */
async function finishRemoteControl(sessionId: string): Promise<void> {
  try {
    const reply = await server!.callTool("app_remote_control", { sessionId, action: "sync" });
    const { isError, structuredContent } = reply as {
      isError?: boolean;
      structuredContent?: { error?: string };
    };
    if (isError) throw new Error(structuredContent?.error || "The server could not read them.");
  } catch (err) {
    void vscode.window.showErrorMessage(`Could not bring back the Remote Control messages: ${errorText(err)}`);
  }
  for (const webview of webviews) {
    void webview.postMessage({ type: "remoteControlFinished", sessionId } satisfies FromHost);
  }
}

function readTerminalCommand(reply: unknown): {
  cwd?: string;
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  const { isError, structuredContent } = reply as {
    isError?: boolean;
    structuredContent?: {
      error?: string;
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
    };
  };
  const { error, command, args, env, cwd } = structuredContent ?? {};
  if (isError || !command) throw new Error(error || "The server gave no command to run.");
  return { command, args: args ?? [], env: env ?? {}, cwd };
}

function isInside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Windows signs in to `\\server\share` by itself, so only touching such a path can leak the
 * user's credentials. They are allowed only inside an open folder that is on the network too.
 */
function isBlockedNetworkPath(filePath: string, absolute: string, folders: string[]): boolean {
  const paths = [filePath, absolute];
  if (!paths.some((p) => /^[\\/]{2}/.test(p))) return false;
  if (paths.some((p) => /^[\\/]{2}[?.]([\\/]|$)/.test(p))) return true;
  return !folders.some((folder) => /^[\\/]{2}/.test(folder) && isInside(folder, absolute));
}

/** Follows symlinks, so a link inside the project cannot hide a file outside it. */
function isInsideAny(folders: string[], file: string): boolean {
  try {
    const real = fs.realpathSync.native(file);
    return folders.some((folder) => {
      try {
        return isInside(fs.realpathSync.native(folder), real);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Opens `path`, `path:line` or `path:line:col`, relative to the panel's folder. */
async function openFile(rawPath: string, cwd: string | undefined): Promise<void> {
  const match = /^(.{2,}?):(\d+)(?::(\d+))?$/.exec(rawPath);
  const filePath = match ? match[1] : rawPath;
  const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  const base = cwd || folders[0] || "";
  const absolute = path.resolve(base, filePath);

  // The path may come from a model's text. This check must come before any file access.
  if (isBlockedNetworkPath(filePath, absolute, folders)) {
    void vscode.window.showWarningMessage(`Network paths are not opened from here: ${filePath}`);
    return;
  }

  if (!fs.existsSync(absolute)) {
    void vscode.window.showWarningMessage(`File not found: ${absolute}`);
    return;
  }

  if (!isInsideAny(cwd ? [...folders, cwd] : folders, absolute)) {
    const answer = await vscode.window.showWarningMessage(
      "Open a file outside this project?",
      { modal: true, detail: absolute },
      "Open"
    );
    if (answer !== "Open") return;
  }

  const options: vscode.TextDocumentShowOptions = { preview: true };
  if (match) {
    const position = new vscode.Position(
      Math.max(0, Number(match[2]) - 1),
      Math.max(0, Number(match[3] ?? 1) - 1)
    );
    options.selection = new vscode.Range(position, position);
  }
  await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(absolute), options);
}

function renderHtml(webview: vscode.Webview, dist: vscode.Uri, view: string): string {
  const nonce = randomBytes(16).toString("base64");
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, "app.js"));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, "app.css"));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="en" data-host="vscode" data-view="${view}" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Claude Teamwork</title>
  <link rel="stylesheet" href="${style}" />
</head>
<body>
  <div id="app" class="cc-root" aria-live="polite"></div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
