/** Messages between the panel and the editor extension that hosts it. */

/** What the full panel shows when it is opened from the session list. */
export type OpenTarget =
  | { kind: "new-chat" | "new-team" | "settings" }
  /** `native` is a conversation kept by Claude Code itself. */
  | { kind: "chat" | "native" | "team"; id: string };

export type SignInProvider = "claude" | "gemini";

export const RELEASES_PAGE = "https://github.com/dubetezek-stack/ClaudeTeamWork/releases";

export interface UpdateState {
  /** `ready` is installed, and waits for a reload. */
  status: "idle" | "checking" | "installing" | "latest" | "ready" | "failed";
  /** The user's choice to install new versions without asking. */
  automatic: boolean;
  /** False when the editor's own marketplace updates this copy. */
  selfUpdating: boolean;
  /** The version being installed, or waiting for a reload. */
  version?: string;
  error?: string;
  /** Time of the last check that worked. */
  lastCheck?: number;
}

export type FromWebview =
  | { type: "callTool"; id: number; name: string; args: Record<string, unknown> }
  | { type: "openFile"; path: string; cwd?: string }
  | { type: "openUrl"; url: string }
  | { type: "openPanel"; target: OpenTarget }
  /** Opens a terminal where the user signs in, or installs the CLI. */
  | { type: "signIn"; provider: SignInProvider; action: "login" | "install" }
  /** Opens a terminal where this chat can also be followed from a phone. */
  | { type: "remoteControl"; sessionId: string }
  /** `get` only asks for the state, which comes back as `updateState`. */
  | { type: "updates"; action: "get" | "check" | "reload" }
  | { type: "setAutomaticUpdates"; enabled: boolean }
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
  | { type: "updateState"; state: UpdateState }
  /** Another view started, stopped or removed something. */
  | { type: "changed" };
