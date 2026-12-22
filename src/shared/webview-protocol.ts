/** Messages between the panel and the editor extension that hosts it. */

/** What the full panel shows when it is opened from the session list. */
export type OpenTarget =
  | { kind: "new-chat" | "new-team" }
  /** `native` is a conversation kept by Claude Code itself. */
  | { kind: "chat" | "native" | "team"; id: string };

export type FromWebview =
  | { type: "callTool"; id: number; name: string; args: Record<string, unknown> }
  | { type: "openFile"; path: string; cwd?: string }
  | { type: "openUrl"; url: string }
  | { type: "openPanel"; target: OpenTarget }
  /** The panel has loaded and can receive `open`. */
  | { type: "ready" };

export type FromHost =
  | { type: "toolResult"; id: number; result: unknown }
  | { type: "toolError"; id: number; error: string }
  | { type: "open"; target: OpenTarget }
  /** Another view started, stopped or removed something. */
  | { type: "changed" };
