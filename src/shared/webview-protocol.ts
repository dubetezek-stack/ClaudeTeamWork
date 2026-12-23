/** Messages between the panel and the editor extension that hosts it. */

/** What the full panel shows when it is opened from the session list. */
export type OpenTarget =
  | { kind: "new-chat" | "new-team" }
  /** `native` is a conversation kept by Claude Code itself. */
  | { kind: "chat" | "native" | "team"; id: string };

export type SignInProvider = "claude" | "gemini";

export type FromWebview =
  | { type: "callTool"; id: number; name: string; args: Record<string, unknown> }
  | { type: "openFile"; path: string; cwd?: string }
  | { type: "openUrl"; url: string }
  | { type: "openPanel"; target: OpenTarget }
  /** Opens a terminal where the user signs in, or installs the CLI. */
  | { type: "signIn"; provider: SignInProvider; action: "login" | "install" }
  /** Opens a terminal where this chat can also be followed from a phone. */
  | { type: "remoteControl"; sessionId: string }
  /** The panel has loaded and can receive `open`. */
  | { type: "ready" };

export type FromHost =
  | { type: "toolResult"; id: number; result: unknown }
  | { type: "toolError"; id: number; error: string }
  | { type: "open"; target: OpenTarget }
  /** That terminal was closed, so the sign-in may have changed. */
  | { type: "signInFinished"; provider: SignInProvider }
  /** That terminal was closed; what was said on the phone is now in the chat, if it synced. */
  | { type: "remoteControlFinished"; sessionId: string }
  /** Another view started, stopped or removed something. */
  | { type: "changed" };
