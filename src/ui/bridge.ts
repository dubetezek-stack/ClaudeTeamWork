/* ==========================================================================
   Claude Code + Teamwork — MCP App Host Bridge
   Uses @modelcontextprotocol/ext-apps + zod strictly per MCP Apps SEP-1865.
   ========================================================================== */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { VsCodeHost } from "./vscode-host";

/** Put in this page by the server, which refuses the calls without it. Not used in the editor. */
const panelKey = (): string | undefined =>
  document.querySelector<HTMLMetaElement>('meta[name="claude-teamwork-key"]')?.content;

const ToggleAuxPaneResultSchema = z
  .object({
    isError: z.boolean().optional(),
  })
  .passthrough();

export interface BridgeHandlers {
  onToolInput?: (args: Record<string, unknown>) => void;
  onToolResult?: (payload: unknown) => void;
  onToast?: (message: string) => void;
}

class HostBridge {
  public readonly app: App;
  private connected = false;
  private handlers: BridgeHandlers = {};
  /** Null in an MCP App host. */
  public readonly vscode = VsCodeHost.detect();

  constructor() {
    this.app = new App(
      {
        name: "Claude Code + Teamwork",
        version: "1.0.0",
      },
      {}
    );
  }

  /**
   * Registers MCP App lifecycle handlers BEFORE connect() and performs handshake.
   */
  public async init(handlers: BridgeHandlers): Promise<boolean> {
    this.handlers = handlers;

    if (this.vscode) {
      this.vscode.watchTheme((theme) => {
        applyDocumentTheme(theme);
        document.documentElement.setAttribute("data-theme", theme);
      });
      this.connected = true;
      return true;
    }

    // 1. Register all lifecycle handlers BEFORE await app.connect()
    this.app.ontoolinput = (params) => {
      if (params?.arguments && this.handlers.onToolInput) {
        this.handlers.onToolInput(params.arguments as Record<string, unknown>);
      }
    };

    this.app.ontoolresult = (result) => {
      const payload = extractResultPayload(result);
      if (payload !== undefined && this.handlers.onToolResult) {
        this.handlers.onToolResult(payload);
      }
    };

    this.app.onhostcontextchanged = (ctx) => {
      this.applyHostThemeAndStyles(ctx);
    };

    // 2. Establish handshake with Antigravity host
    try {
      await this.app.connect();
      this.connected = true;

      // 3. Apply initial host theme & CSS variables immediately after connect()
      const initialCtx = this.app.getHostContext();
      if (initialCtx) {
        this.applyHostThemeAndStyles(initialCtx);
      } else {
        this.applyFallbackColorScheme();
      }
      return true;
    } catch {
      this.connected = false;
      this.applyFallbackColorScheme();
      return false;
    }
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getCapabilities(): McpUiHostCapabilities | undefined {
    if (!this.connected || this.vscode) return undefined;
    return this.app.getHostCapabilities();
  }

  public canAttachContext(): boolean {
    return Boolean(this.getCapabilities()?.updateModelContext);
  }

  public canOpenExternalLinks(): boolean {
    return Boolean(this.getCapabilities()?.openLinks);
  }

  private applyHostThemeAndStyles(ctx: McpUiHostContext): void {
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute("data-theme", ctx.theme);
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
  }

  private applyFallbackColorScheme(): void {
    const prefersLight =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: light)").matches;
    const theme = prefersLight ? "light" : "dark";
    applyDocumentTheme(theme);
    document.documentElement.setAttribute("data-theme", theme);
  }

  /**
   * Calls one of @backend's 11 app_* tools via app.callServerTool.
   * Reads result.structuredContent first, falling back to JSON.parse(text).
   */
  public async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
    /** For slow tools; the MCP default is 60 s. The editor extension has its own. */
    timeoutMs?: number
  ): Promise<T> {
    if (!this.connected) {
      throw new Error("MCP App host bridge is not connected yet.");
    }
    const result = this.vscode
      ? await this.vscode.callTool(name, args)
      : await this.app.callServerTool(
          { name, arguments: { ...args, panelKey: panelKey() } },
          timeoutMs ? { timeout: timeoutMs } : undefined
        );

    if ((result as { isError?: boolean }).isError) {
      const errMsg = extractErrorText(result) || `Server tool ${name} failed.`;
      throw new Error(errMsg);
    }

    const payload = extractResultPayload(result);
    if (payload === undefined) {
      return {} as T;
    }
    return payload as T;
  }

  /**
   * Opens a workspace file in Antigravity's side pane using toggle-aux-pane.
   * Handles both macOS (/Users/...) and Windows (C:\...) paths and catches
   * -32601 / isError cleanly when viewed from a global full-page surface.
   */
  public async openFileInSidePane(
    rawPath: string,
    workspacePath?: string
  ): Promise<void> {
    if (this.vscode) {
      const target = rawPath.trim().replace(/^[`"']+|[`"']+$/g, "");
      if (target) this.vscode.openFile(target, workspacePath);
      return;
    }

    const cleaned = cleanFilePathDisplay(rawPath);
    if (!cleaned) return;

    if (isForeignNetworkPath(cleaned, workspacePath)) {
      this.toast(`Network paths are not opened from here: ${cleaned}`);
      return;
    }

    const uri = toFileUri(cleaned, workspacePath);
    if (!this.connected) {
      await copyTextSafe(cleaned);
      this.toast(`Copied path: ${cleaned}`);
      return;
    }

    try {
      const requester = this.app as unknown as {
        request: (
          request: { method: string; params: Record<string, unknown> },
          resultSchema: typeof ToggleAuxPaneResultSchema
        ) => Promise<{ isError?: boolean }>;
      };

      const res = await requester.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: {
            tabType: "fileView",
            uri,
          },
        },
        ToggleAuxPaneResultSchema
      );

      if (res?.isError) {
        const copied = await copyTextSafe(cleaned);
        this.toast(
          copied
            ? `Side pane unavailable in full-page view — copied path: ${cleaned}`
            : `Side pane unavailable in this view (${cleaned})`
        );
      }
    } catch {
      // Other hosts or global surface without side pane may return -32601
      const copied = await copyTextSafe(cleaned);
      this.toast(
        copied
          ? `Could not open side pane here — copied path: ${cleaned}`
          : `File: ${cleaned}`
      );
    }
  }

  /**
   * Opens external http/https URL if host advertises openLinks capability.
   */
  public async openExternalUrl(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) return;
    if (this.vscode) {
      this.vscode.openUrl(url);
      return;
    }
    if (this.connected && this.canOpenExternalLinks()) {
      try {
        const res = await this.app.openLink({ url });
        if (!res?.isError) return;
      } catch {
        // Fall back to copying URL below
      }
    }
    const copied = await copyTextSafe(url);
    this.toast(copied ? `Copied link: ${url}` : url);
  }

  /**
   * Attaches selected Claude output as a named pill on the user's next Gemini turn.
   * Only available when hostCapabilities.updateModelContext is advertised.
   */
  public async attachToConversation(label: string, text: string): Promise<void> {
    if (!this.connected || !this.canAttachContext()) return;
    try {
      await this.app.updateModelContext({
        content: [
          {
            type: "text",
            text,
            _meta: {
              "com.google.antigravity/ui": {
                label,
              },
            },
          },
        ],
      });
      this.toast(`Attached "${label}" to Antigravity chat context`);
    } catch {
      this.toast("Could not attach context on this view.");
    }
  }

  private toast(msg: string): void {
    if (this.handlers.onToast) {
      this.handlers.onToast(msg);
    }
  }
}

export const bridge = new HostBridge();

function extractResultPayload(result: unknown): unknown {
  if (!result || typeof result !== "object") return undefined;
  const r = result as {
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };

  if (r.structuredContent !== undefined && r.structuredContent !== null) {
    return r.structuredContent;
  }

  if (Array.isArray(r.content)) {
    for (const block of r.content) {
      if (block && block.type === "text" && typeof block.text === "string") {
        const trimmed = block.text.trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
          try {
            return JSON.parse(trimmed);
          } catch {
            // Continue searching blocks
          }
        }
      }
    }
  }
  return undefined;
}

function extractErrorText(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const r = result as {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: { error?: unknown };
  };
  // The text has the same error, but as JSON
  if (typeof r.structuredContent?.error === "string") return r.structuredContent.error;
  if (Array.isArray(r.content)) {
    const texts = r.content
      .map((b) => (b && typeof b.text === "string" ? b.text : ""))
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  return null;
}

/**
 * Strips quotes, backticks, and trailing :line[:col] markers from a path.
 */
export function cleanFilePathDisplay(rawPath: string): string {
  let p = rawPath.trim().replace(/^[`"']+|[`"']+$/g, "");
  // Strip trailing :123 or :123:45 (preserving Windows drive letter C:\...)
  p = p.replace(/^(.{2,}?):\d+(?::\d+)?$/, "$1");
  return p.trim();
}

/**
 * True for `\\server\share`, also as a `file:` link, unless it is inside a workspace on the
 * network. On Windows, only opening such a path can leak the user's credentials.
 */
export function isForeignNetworkPath(cleaned: string, workspacePath = ""): boolean {
  let target = cleaned;
  if (/^file:/i.test(cleaned)) {
    try {
      target = decodeURIComponent(cleaned.slice("file:".length));
    } catch {
      return true;
    }
    // `file:///path` is local; a host name or more slashes is not
    target = target.replace(/^\/\/(?=\/)/, "");
  }
  const slashes = (p: string) => p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const file = slashes(target);
  if (!file.startsWith("//")) return false;
  const workspace = slashes(workspacePath);
  return (
    !/^\/\/[^/?.]/.test(workspace) ||
    !file.startsWith(`${workspace}/`) ||
    file.split("/").includes("..")
  );
}

/**
 * Converts macOS (/Users/...), Linux (/home/...), Windows (C:\... or \\server\...),
 * or workspace-relative paths into a valid RFC 8089 file:/// URI.
 */
export function toFileUri(rawPath: string, workspacePath?: string): string {
  const cleaned = cleanFilePathDisplay(rawPath);
  if (/^file:\/\//i.test(cleaned)) {
    return cleaned;
  }

  let resolved = cleaned;
  const isPosixAbs = resolved.startsWith("/");
  const isWinDriveAbs = /^[a-zA-Z]:[\\/]/.test(resolved);
  const isWinUnc = resolved.startsWith("\\\\");

  if (!isPosixAbs && !isWinDriveAbs && !isWinUnc && workspacePath?.trim()) {
    const ws = workspacePath.trim().replace(/[\\/]+$/, "");
    const rel = resolved.replace(/^\.[\\/]/, "");
    const sep = /^[a-zA-Z]:/.test(ws) || ws.includes("\\") ? "\\" : "/";
    resolved = `${ws}${sep}${rel}`;
  }

  // Windows UNC path \\server\share\path
  if (resolved.startsWith("\\\\")) {
    const uncParts = resolved
      .slice(2)
      .split(/[\\/]/)
      .filter(Boolean)
      .map((seg, idx) => (idx === 0 ? seg : encodeURIComponent(seg)));
    return `file://${uncParts.join("/")}`;
  }

  // Normalize slashes and resolve "." / ".." segments
  const slashNorm = resolved.replace(/\\/g, "/");
  const winDriveMatch = slashNorm.match(/^([a-zA-Z]):\/(.*)$/);
  if (winDriveMatch) {
    const drive = winDriveMatch[1].toUpperCase();
    const rest = normalizeRelativeSegments(winDriveMatch[2]);
    const encodedRest = rest
      .split("/")
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    return encodedRest ? `file:///${drive}:/${encodedRest}` : `file:///${drive}:/`;
  }

  const posixNorm = normalizeRelativeSegments(
    slashNorm.startsWith("/") ? slashNorm.slice(1) : slashNorm
  );
  const encodedPosix = posixNorm
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `file:///${encodedPosix}`;
}

function normalizeRelativeSegments(pathPart: string): string {
  const out: string[] = [];
  for (const seg of pathPart.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join("/");
}

export async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for iframe clipboard policies
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
