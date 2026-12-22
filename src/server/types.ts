export type PermissionMode = "plan" | "edit" | "full";

export interface InstallCommands {
  mac: string;
  windows: string;
  windowsNpm?: string;
  linux?: string;
}

export interface CliInfo {
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  authenticated: boolean;
  authHint: string;
  platform: NodeJS.Platform;
  installCommands: InstallCommands;
}

export interface StoredConfig {
  workspacePath: string;
  defaultModel: string;
  leadModel: string;
  workerModel: string;
  verifierModel: string;
  permissionMode: PermissionMode;
  maxWorkers: number;
  useNativeAgentTeams: boolean;
  anthropicApiKey?: string;
  customModelIds: string[];
}

export interface PublicConfig {
  workspacePath: string;
  defaultModel: string;
  leadModel: string;
  workerModel: string;
  verifierModel: string;
  permissionMode: PermissionMode;
  maxWorkers: number;
  useNativeAgentTeams: boolean;
  hasApiKey: boolean;
  customModelIds: string[];
}

export type ModelFamily = "alias" | "opus" | "sonnet" | "haiku" | "custom" | "other";
export type ModelSource = "alias" | "cli" | "api" | "catalog" | "baseline" | "custom";

export interface DiscoveredModel {
  id: string;
  label: string;
  family: ModelFamily;
  source: ModelSource;
  description?: string;
  createdAt?: string;
  isNew?: boolean;
}

export type ChatItemKind = "text" | "thinking" | "tool_use" | "tool_result" | "error" | "meta";

/** Describes a file sent with a message. The file content itself is never stored. */
export interface ChatAttachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  kind: "image" | "pdf" | "text";
  previewDataUrl?: string;
}

export interface ChatItem {
  seq: number;
  timestamp: string;
  role: "user" | "assistant" | "tool" | "system";
  kind: ChatItemKind;
  text?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  filePath?: string;
  diff?: string;
  output?: string;
  isError?: boolean;
  costUsd?: number;
  durationMs?: number;
  attachments?: ChatAttachment[];
}

export type ChatSessionStatus = "idle" | "running" | "stopped" | "error";

export interface ChatSessionSummary {
  id: string;
  title: string;
  claudeSessionId?: string | null;
  model: string;
  permissionMode: PermissionMode;
  workspacePath: string;
  status: ChatSessionStatus;
  createdAt: string;
  updatedAt: string;
  totalCostUsd?: number;
  lastError?: string;
  itemCount?: number;
  /** "native" when the conversation was imported from the Claude Code history. */
  origin?: "panel" | "native";
}

export interface ChatSessionRecord extends ChatSessionSummary {
  items: ChatItem[];
  liveText?: string;
  liveThinking?: string;
}

export type TeamRunStatus =
  | "planning"
  | "executing"
  | "verifying"
  | "fixing"
  | "done"
  | "stopped"
  | "error";

export type TeamMemberRole = "lead" | "worker" | "verifier";
export type TeamMemberStatus = "waiting" | "working" | "done" | "stopped" | "error";

export interface TeamMember {
  name: string;
  role: TeamMemberRole;
  model: string;
  status: TeamMemberStatus;
  taskTitle: string;
  ownedFiles: string[];
  currentActivity?: string;
  summary?: string;
  recentTools: string[];
  outputText?: string;
  claudeSessionId?: string | null;
}

export type TeamBoardKind = "brief" | "progress" | "done" | "verify" | "error";

export interface TeamBoardPost {
  seq: number;
  timestamp: string;
  from: string;
  to: string;
  kind: TeamBoardKind;
  text: string;
}

export interface TeamRunSummary {
  id: string;
  goal: string;
  workspacePath: string;
  status: TeamRunStatus;
  leadModel: string;
  workerModel: string;
  verifierModel: string;
  maxWorkers: number;
  permissionMode: PermissionMode;
  useNativeAgentTeams: boolean;
  verificationCriteria?: string;
  fixRound: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface TeamRunRecord {
  run: TeamRunSummary;
  members: TeamMember[];
  board: TeamBoardPost[];
}

export interface AppStatePayload {
  cli: CliInfo;
  config: PublicConfig;
  models: DiscoveredModel[];
  lastModelsSync: string | null;
  sessions: ChatSessionSummary[];
  teamRuns: TeamRunSummary[];
}

export function allowedToolsForMode(mode: PermissionMode): string {
  switch (mode) {
    case "plan":
      return "Read,Glob,Grep";
    case "edit":
      return "Read,Edit,Write,Glob,Grep";
    case "full":
    default:
      return "Read,Edit,Write,Glob,Grep,Bash";
  }
}
