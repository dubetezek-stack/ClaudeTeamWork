/** Messages between the panel and the editor extension that hosts it. */

export type FromWebview =
  | { type: "callTool"; id: number; name: string; args: Record<string, unknown> }
  | { type: "openFile"; path: string; cwd?: string }
  | { type: "openUrl"; url: string };

export type FromHost =
  | { type: "toolResult"; id: number; result: unknown }
  | { type: "toolError"; id: number; error: string };
