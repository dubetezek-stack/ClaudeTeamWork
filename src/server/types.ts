export type PermissionMode = "plan" | "edit" | "auto" | "full";

/** `always` lasts for this chat or team only. */
export const APPROVAL_DECISIONS = ["allow", "always", "deny"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/** Something the CLI waits for the user to allow. */
export interface ApprovalRequest {
  id: string;
  toolName: string;
  /** What the call does, in one line. */
  title: string;
  /** The command, path or address in full. */
  details: string;
  isCommand: boolean;
  filePath?: string;
  diff?: string;
  /** Why the CLI asks, when it says so. */
  reason?: string;
  /** What `always` would allow; empty when that is not offered. */
  remembers: string[];
}

/** What the user allowed for the rest of a chat or team. */
export interface Grants {
  /** Permission rules, as in the settings of Claude Code. */
  allow: string[];
  /** Folders outside the workspace. */
  directories: string[];
}

export const EFFORT_SETTINGS = ["default", "low", "medium", "high", "xhigh", "max"] as const;
/** `default` leaves the choice to Claude Code. */
export type EffortSetting = (typeof EFFORT_SETTINGS)[number];

export const CONTEXT_WINDOWS = ["auto", "200k", "400k", "600k", "1m"] as const;
/** The size at which Claude Code compacts a conversation; `auto` leaves it to Claude Code. */
export type ContextWindow = (typeof CONTEXT_WINDOWS)[number];

/** Gemini models run on the Antigravity CLI, the others on the Claude one. */
export function isGeminiModel(id: string | undefined): boolean {
  return /^gemini-/i.test(id ?? "");
}

export type TaskDifficulty = "simple" | "normal" | "hard";

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface PlanWindow {
  usedPercent: number;
  resetsAt?: string;
}

export interface PlanLimits {
  fiveHour?: PlanWindow;
  sevenDay?: PlanWindow;
  /** Subscription as the CLI names it, for example "pro" or "max". */
  plan?: string;
  /** When Claude last reported them. */
  updatedAt?: string;
}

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
  /** Lets the lead give some tasks to this Gemini model; empty when it may not. */
  geminiWorkerModel: string;
  permissionMode: PermissionMode;
  effort: EffortSetting;
  contextWindow: ContextWindow;
  /** Efficiency mode of the chats. */
  economy: boolean;
  /** Efficiency mode of the teams, on by default. */
  teamEconomy: boolean;
  /** Lets a team give simple, independent parts to cheaper models. */
  splitSimple: boolean;
  parallelWorkers: number;
  useNativeAgentTeams: boolean;
  /** Shows running chats and agents in Claude Code Remote Control. */
  remoteControl: boolean;
  anthropicApiKey?: string;
  customModelIds: string[];
}

export interface PublicConfig {
  workspacePath: string;
  defaultModel: string;
  leadModel: string;
  workerModel: string;
  verifierModel: string;
  geminiWorkerModel: string;
  permissionMode: PermissionMode;
  effort: EffortSetting;
  contextWindow: ContextWindow;
  economy: boolean;
  teamEconomy: boolean;
  /** Lets a team give simple, independent parts to cheaper models. */
  splitSimple: boolean;
  parallelWorkers: number;
  useNativeAgentTeams: boolean;
  remoteControl: boolean;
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
  usage?: TokenUsage;
  durationMs?: number;
  attachments?: ChatAttachment[];
  /** Set on what Gemini wrote; absent means Claude. */
  provider?: "gemini";
  /** On the last item of a turn that ran on a cheaper model. */
  pick?: ModelPick;
  /** On the last item of a turn. */
  ran?: TurnModel;
}

/** What a turn runs on. The effort is "default" when the user did not choose one. */
export interface TurnModel {
  model: string;
  effort: string;
}

/** Efficiency mode ran a message below the selected model (`from`) or effort. */
export interface ModelPick {
  model: string;
  effort: string;
  from: string;
  fromEffort: string;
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
  /** Set while the running or last turn is on a cheaper model than the selected one. */
  pick?: ModelPick;
  /** What the running or last turn is on. */
  ran?: TurnModel;
  /** Efficiency mode is choosing the model for the message. */
  choosing?: boolean;
  usage?: TokenUsage;
  lastError?: string;
  itemCount?: number;
  /** "native" when the conversation was imported from the Claude Code history. */
  origin?: "panel" | "native";
  /** The last answer did not end, and Resume can continue it. */
  canResume?: boolean;
  /** It was cut off, such as by a sleeping computer or a closed server. */
  interrupted?: boolean;
  /** Where Remote Control shows the running conversation. */
  remoteUrl?: string;
}

export interface ChatSessionRecord extends ChatSessionSummary {
  /** Tokens of the conversation in the last call to the model. */
  contextTokens?: number;
  /** The agy conversation, next to the Claude one in `claudeSessionId`. */
  geminiConversationId?: string;
  /** The last item each CLI knows. Only set when the chat has used both. */
  seen?: { claude?: number; gemini?: number };
  /** Set while the chat is open in a Remote Control terminal and not yet synced back. */
  remoteControlStartedAt?: string;
  items: ChatItem[];
  grants?: Grants;
  liveText?: string;
  liveThinking?: string;
  /** The tool whose input Claude is still writing. */
  liveTool?: string;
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
/** "skipped" is for a verifier that the lead did not need. */
export type TeamMemberStatus = "waiting" | "working" | "done" | "stopped" | "error" | "skipped";

export interface TeamMember {
  name: string;
  role: TeamMemberRole;
  /** Which CLI runs it; absent means Claude. Only workers can be Gemini. */
  provider?: "claude" | "gemini";
  model: string;
  /** The version the CLI really started, such as "claude-opus-5-6". */
  activeModel?: string;
  status: TeamMemberStatus;
  taskTitle: string;
  ownedFiles: string[];
  currentActivity?: string;
  summary?: string;
  recentTools: string[];
  outputText?: string;
  /** What it is writing now and is not in `outputText` yet. Only in what a poll returns. */
  liveText?: string;
  /** What the lead is telling the user in this turn. Only in what a poll returns. */
  replyText?: string;
  /** What resumes its conversation; for a Gemini worker, the agy conversation id. */
  claudeSessionId?: string | null;
  /** Where Remote Control shows this agent while it works. */
  remoteUrl?: string;
  effort?: EffortSetting;
  /** Set by the lead in economy mode; decides the worker's model when the lead names none. */
  difficulty?: TaskDifficulty;
  /** Workers that must end before this one starts. */
  dependsOn?: string[];
  usage?: TokenUsage;
  costUsd?: number;
}

export type TeamBoardKind = "brief" | "progress" | "done" | "verify" | "error";

export interface TeamBoardPost {
  seq: number;
  timestamp: string;
  from: string;
  to: string;
  kind: TeamBoardKind;
  text: string;
  attachments?: ChatAttachment[];
}

export interface TeamRunSummary {
  id: string;
  goal: string;
  workspacePath: string;
  status: TeamRunStatus;
  leadModel: string;
  workerModel: string;
  verifierModel: string;
  parallelWorkers: number;
  permissionMode: PermissionMode;
  useNativeAgentTeams: boolean;
  economy?: boolean;
  splitSimple?: boolean;
  contextWindow?: ContextWindow;
  verificationCriteria?: string;
  fixRound: number;
  /** The lead did the last request itself, without workers. */
  leadWorks?: boolean;
  /** The lead right after planning, kept when its own task runs on a cheaper model. */
  leadPlan?: {
    model: string;
    activeModel?: string;
    effort?: EffortSetting;
    usage?: TokenUsage;
    costUsd?: number;
  };
  createdAt: string;
  updatedAt: string;
  error?: string;
  /** Spent by the workers of earlier requests, who are no longer in the team. */
  pastUsage?: TokenUsage;
  pastCostUsd?: number;
  /** The run did not end, and Resume can continue it. */
  canResume?: boolean;
  /** It was cut off, such as by a sleeping computer or a closed server. */
  interrupted?: boolean;
  /** Where Remote Control shows the running team. */
  remoteUrl?: string;
  /** Filled in listSummaries only; the saved members live in TeamRunRecord. */
  members?: Array<Pick<TeamMember, "name" | "role" | "status" | "taskTitle">>;
}

export interface TeamRunRecord {
  run: TeamRunSummary;
  members: TeamMember[];
  board: TeamBoardPost[];
  /** Copies of the files the user attached, for the agents to read. */
  files?: Array<{ name: string; path: string }>;
  grants?: Grants;
}

/** Something an agent learned that is useful to the others. */
export interface SharedNote {
  /** Relative to the workspace; null for the whole project. */
  file: string | null;
  text: string;
  from: string;
  updatedAt: string;
  /** The file changed after the note was written. */
  outdated: boolean;
}

export interface TeamContextPayload {
  notes: SharedNote[];
  mappedFiles: number;
}

export interface GeminiModel {
  id: string;
  label: string;
}

export interface GeminiQuota {
  label: string;
  remainingPercent: number;
  resetsAt?: string;
}

/** Reply of app_gemini. */
export interface GeminiInfo {
  installed: boolean;
  signedIn: boolean;
  models: GeminiModel[];
  quota: GeminiQuota[];
  /** What the user can do about it, in a full sentence. */
  error?: string;
}

/** What one turn of a team member produces, whichever CLI runs it. */
export interface AgentTurnOutput {
  /** Text streamed so far, used when no complete text arrives. */
  live: string;
  error?: string;
  /** `shown` is true when the text is already in the output log. */
  addText(text: string, shown?: boolean): void;
  /** Adds to the output log only. */
  log(text: string): void;
  /** `command` is given only when the label shows a description in its place, `diff` for edits. */
  addTool(label: string, command?: string, diff?: string): void;
  setActivity(text: string): void;
  setConversation(id: string): void;
  setModel(id: string): void;
  /** Spent by this turn alone. */
  setUsage(usage: TokenUsage, costUsd: number): void;
}

/** What the user typed before, oldest first. */
export interface RecentPrompts {
  chat: string[];
  team: string[];
}

export interface AppStatePayload {
  recentPrompts?: RecentPrompts;
  cli: CliInfo;
  config: PublicConfig;
  models: DiscoveredModel[];
  lastModelsSync: string | null;
  planLimits: PlanLimits | null;
  sessions: ChatSessionSummary[];
  teamRuns: TeamRunSummary[];
}

export function allowedToolsForMode(mode: PermissionMode): string {
  switch (mode) {
    case "plan":
      return "Read,Glob,Grep";
    case "edit":
    case "auto":
      // Without Bash: allowing it here would skip the question to the user or the check of auto mode
      // Only in the project, also for Write: the CLI checks every file change against Edit rules
      return "Read,Edit(./**),Glob,Grep";
    case "full":
    default:
      return "Read,Edit,Write,Glob,Grep,Bash";
  }
}

/** The tools the agent has at all, including those that need an approval at each use. */
export function availableToolsForMode(mode: PermissionMode): string {
  return allowedToolsForMode(mode === "plan" ? "plan" : "full");
}
