/* ==========================================================================
   Claude Code + Teamwork — Shared Frontend Types & Normalizers
   Matches @backend's exact 11 app_* tool schemas with defensive fallbacks.
   ========================================================================== */

export type PermissionMode = "plan" | "edit" | "auto" | "full";
export type ActiveTab = "home" | "code" | "teamwork" | "settings";

export interface CliInstallCommands {
  mac: string;
  windows: string;
  windowsNpm?: string;
}

export interface CliStatus {
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  authenticated: boolean;
  authHint: string;
  platform: string;
  installCommands: CliInstallCommands;
}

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

export interface AppConfig {
  workspacePath: string;
  defaultModel: string;
  leadModel: string;
  workerModel: string;
  verifierModel: string;
  /** Lets the lead give some tasks to this Gemini model; empty when it may not. */
  geminiWorkerModel: string;
  permissionMode: PermissionMode;
  effort: string;
  contextWindow: string;
  /** Efficiency mode of the chats. */
  economy: boolean;
  /** Efficiency mode of the teams. */
  teamEconomy: boolean;
  /** Shows chats and teams in Claude Code's Remote Control. */
  remoteControl: boolean;
  splitSimple: boolean;
  parallelWorkers: number;
  useNativeAgentTeams: boolean;
  hasApiKey: boolean;
  customModelIds?: string[];
}

export interface ClaudeModelInfo {
  id: string;
  label: string;
  family?: string;
  source: string;
  description?: string;
  createdAt?: string | number;
  isNew?: boolean;
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  model: string;
  permissionMode: PermissionMode;
  workspacePath?: string;
  status: string;
  createdAt?: string | number;
  updatedAt?: string | number;
  costUsd?: number;
  usage?: TokenUsage;
  durationMs?: number;
  lastError?: string;
  /** Claude Code's own id for the conversation, shared with the CLI history. */
  claudeSessionId?: string;
  /** It ended before its work did, and can go on from there. */
  canResume?: boolean;
  interrupted?: boolean;
  /** Its page in Remote Control; https only. */
  remoteUrl?: string;
  /** The running turn is on a cheaper model than the selected one. */
  pick?: ModelPick;
  /** What the running or last turn is on. */
  ran?: TurnModel;
  /** Efficiency mode is choosing the model for the message. */
  choosing?: boolean;
}

export interface ChatItemAttachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  kind: "image" | "pdf" | "text";
  previewDataUrl?: string;
}

export type ChatItemKind =
  | "text"
  | "thinking"
  | "tool_use"
  | "tool_result"
  | "error"
  | "meta";

export interface ChatStreamItem {
  seq: number;
  timestamp?: string | number;
  role: string;
  kind: ChatItemKind;
  text?: string;
  toolName?: string;
  toolInput?: Record<string, unknown> | string;
  filePath?: string;
  diff?: string;
  output?: string;
  isError?: boolean;
  costUsd?: number;
  usage?: TokenUsage;
  durationMs?: number;
  lastError?: string;
  attachments?: ChatItemAttachment[];
  /** Set on what Gemini wrote; absent means Claude. */
  provider?: "gemini";
  pick?: ModelPick;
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

function normalizeTurnModel(raw: unknown): TurnModel | undefined {
  const r = asRecord(raw);
  const model = asString(r.model);
  return model ? { model, effort: asString(r.effort) } : undefined;
}

function normalizePick(raw: unknown): ModelPick | undefined {
  const r = asRecord(raw);
  const pick = {
    model: asString(r.model),
    effort: asString(r.effort),
    from: asString(r.from),
    fromEffort: asString(r.fromEffort),
  };
  return pick.model && pick.from ? pick : undefined;
}

export interface ChatPollResponse {
  session: ChatSessionSummary;
  items: ChatStreamItem[];
  liveText?: string;
  liveThinking?: string;
  nextSeq: number;
}

export type ApprovalDecision = "allow" | "always" | "deny";

/** Something an agent waits for the user to allow. */
export interface ApprovalRequest {
  id: string;
  toolName: string;
  title: string;
  details: string;
  isCommand: boolean;
  filePath?: string;
  diff?: string;
  reason?: string;
  /** What "allow in this chat" covers; empty when that is not offered. */
  remembers: string[];
  /** Set in a team. */
  agent?: string;
}

export function normalizeApprovals(raw: unknown): ApprovalRequest[] {
  if (!Array.isArray(raw)) return [];
  const optional = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  return raw.map(asRecord).flatMap((r) => {
    const id = asString(r.id);
    if (!id) return [];
    return {
      id,
      toolName: asString(r.toolName, "Tool"),
      title: asString(r.title),
      details: asString(r.details),
      isCommand: r.isCommand === true,
      filePath: optional(r.filePath),
      diff: optional(r.diff),
      reason: optional(r.reason),
      remembers: Array.isArray(r.remembers)
        ? r.remembers.filter((v): v is string => typeof v === "string")
        : [],
      agent: optional(r.agent),
    };
  });
}

export interface TeamRunSummary {
  id: string;
  goal: string;
  workspacePath?: string;
  status: string;
  leadModel?: string;
  workerModel?: string;
  verifierModel?: string;
  parallelWorkers?: number;
  useNativeAgentTeams?: boolean;
  verificationCriteria?: string;
  fixRound?: number;
  error?: string;
  createdAt?: string | number;
  updatedAt?: string | number;
  pastUsage?: TokenUsage;
  pastCostUsd?: number;
  /** The lead right after planning; present only when its model was lowered for a simple task. */
  leadPlan?: LeadPlan;
  canResume?: boolean;
  interrupted?: boolean;
  remoteUrl?: string;
  /** Sent with the app state, not with the team poll. */
  members?: TeamMemberBrief[];
}

export type LeadPlan = Pick<TeamMember, "model" | "activeModel" | "effort" | "usage" | "costUsd">;

export type TeamMemberBrief = Pick<TeamMember, "name" | "role" | "status" | "taskTitle">;

export interface TeamMember {
  name: string;
  role: string;
  model: string;
  provider?: "claude" | "gemini";
  /** The version really in use, known once the agent starts. */
  activeModel?: string;
  status: string;
  taskTitle: string;
  ownedFiles: string[];
  currentActivity?: string;
  summary?: string;
  recentTools: string[];
  outputText?: string;
  /** What it is writing now, after `outputText`. */
  liveText?: string;
  /** What the lead is telling the user while it works. */
  replyText?: string;
  effort?: string;
  usage?: TokenUsage;
  costUsd?: number;
  remoteUrl?: string;
}

export interface TeamBoardPost {
  seq: number;
  timestamp?: string | number;
  from: string;
  to: string;
  kind: string;
  text: string;
  attachments?: ChatItemAttachment[];
}

export interface TeamPollResponse {
  run: TeamRunSummary;
  members: TeamMember[];
  board: TeamBoardPost[];
  nextSeq: number;
}

export interface BackendAppState {
  cli: CliStatus;
  config: AppConfig;
  models: ClaudeModelInfo[];
  lastModelsSync: string | number | null;
  sessions: ChatSessionSummary[];
  teamRuns: TeamRunSummary[];
  planLimits?: PlanLimits;
  /** Prompts of earlier conversations, oldest first. */
  recentPrompts: { chat: string[]; team: string[] };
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
export interface GeminiStatus {
  installed: boolean;
  signedIn: boolean;
  models: GeminiModel[];
  quota: GeminiQuota[];
  error?: string;
}

export interface SaveConfigPayload {
  workspacePath?: string;
  defaultModel?: string;
  leadModel?: string;
  workerModel?: string;
  verifierModel?: string;
  geminiWorkerModel?: string;
  permissionMode?: PermissionMode;
  effort?: string;
  contextWindow?: string;
  economy?: boolean;
  teamEconomy?: boolean;
  remoteControl?: boolean;
  splitSimple?: boolean;
  parallelWorkers?: number;
  useNativeAgentTeams?: boolean;
  anthropicApiKey?: string;
  customModelId?: string;
  removeCustomModelId?: string;
}

const DEFAULT_MAC_INSTALL = "curl -fsSL https://claude.ai/install.sh | bash";
const DEFAULT_WIN_INSTALL = "irm https://claude.ai/install.ps1 | iex";
const DEFAULT_WIN_NPM = "npm install -g @anthropic-ai/claude-code";

export const EVERGREEN_ALIAS_IDS = new Set([
  "default",
  "sonnet",
  "opus",
  "haiku",
  "opusplan",
]);

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" ? (val as Record<string, unknown>) : {};
}

function asString(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

function asBool(val: unknown, fallback = false): boolean {
  return typeof val === "boolean" ? val : fallback;
}

function asNumber(val: unknown, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

/** A link from the server is only offered when it is a secure web page. */
function asHttpsUrl(val: unknown): string | undefined {
  return typeof val === "string" && /^https:\/\/\S+$/i.test(val) ? val : undefined;
}

function normalizeUsage(raw: unknown): TokenUsage | undefined {
  if (!raw) return undefined;
  const r = asRecord(raw);
  return {
    input: asNumber(r.input),
    output: asNumber(r.output),
    cacheRead: asNumber(r.cacheRead),
    cacheWrite: asNumber(r.cacheWrite),
  };
}

export function normalizePlanLimits(raw: unknown): PlanLimits | undefined {
  const read = (value: unknown): PlanWindow | undefined => {
    const w = asRecord(value);
    if (typeof w.usedPercent !== "number") return undefined;
    return {
      usedPercent: w.usedPercent,
      resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : undefined,
    };
  };
  const fiveHour = read(asRecord(raw).fiveHour);
  const sevenDay = read(asRecord(raw).sevenDay);
  const updatedAt = asString(asRecord(raw).updatedAt) || undefined;
  const plan = asString(asRecord(raw).plan) || undefined;
  return fiveHour || sevenDay ? { fiveHour, sevenDay, plan, updatedAt } : undefined;
}

export function normalizePermissionMode(val: unknown): PermissionMode {
  if (val === "plan" || val === "edit" || val === "auto" || val === "full") {
    return val;
  }
  return "edit";
}

export function normalizeSessionSummary(raw: unknown): ChatSessionSummary {
  const r = asRecord(raw);
  const id = asString(r.id) || asString(r.sessionId) || "session";
  return {
    id,
    title: asString(r.title) || asString(r.preview) || "Claude Session",
    model: asString(r.model, "default"),
    permissionMode: normalizePermissionMode(r.permissionMode),
    workspacePath: typeof r.workspacePath === "string" ? r.workspacePath : undefined,
    status: asString(r.status, "idle"),
    createdAt:
      typeof r.createdAt === "string" || typeof r.createdAt === "number"
        ? r.createdAt
        : undefined,
    updatedAt:
      typeof r.updatedAt === "string" || typeof r.updatedAt === "number"
        ? r.updatedAt
        : undefined,
    costUsd:
      typeof r.costUsd === "number"
        ? r.costUsd
        : typeof r.totalCostUsd === "number"
          ? r.totalCostUsd
          : undefined,
    durationMs: typeof r.durationMs === "number" ? r.durationMs : undefined,
    usage: normalizeUsage(r.usage),
    lastError: typeof r.lastError === "string" ? r.lastError : undefined,
    claudeSessionId:
      typeof r.claudeSessionId === "string" ? r.claudeSessionId : undefined,
    canResume: r.canResume === true,
    interrupted: r.interrupted === true,
    remoteUrl: asHttpsUrl(r.remoteUrl),
    pick: normalizePick(r.pick),
    ran: normalizeTurnModel(r.ran),
    choosing: r.choosing === true,
  };
}

function normalizeLeadPlan(raw: unknown): LeadPlan | undefined {
  const r = asRecord(raw);
  const model = asString(r.model);
  if (!model) return undefined;
  return {
    model,
    activeModel: typeof r.activeModel === "string" ? r.activeModel : undefined,
    effort: typeof r.effort === "string" ? r.effort : undefined,
    usage: normalizeUsage(r.usage),
    costUsd: typeof r.costUsd === "number" ? r.costUsd : undefined,
  };
}

export function normalizeTeamRunSummary(raw: unknown): TeamRunSummary {
  const r = asRecord(raw);
  const id = asString(r.id) || asString(r.runId) || "run";
  return {
    id,
    goal: asString(r.goal, "Teamwork Run"),
    workspacePath: typeof r.workspacePath === "string" ? r.workspacePath : undefined,
    status: asString(r.status, "planning"),
    leadModel: typeof r.leadModel === "string" ? r.leadModel : undefined,
    workerModel: typeof r.workerModel === "string" ? r.workerModel : undefined,
    verifierModel: typeof r.verifierModel === "string" ? r.verifierModel : undefined,
    parallelWorkers: typeof r.parallelWorkers === "number" ? r.parallelWorkers : undefined,
    useNativeAgentTeams:
      typeof r.useNativeAgentTeams === "boolean" ? r.useNativeAgentTeams : undefined,
    verificationCriteria:
      typeof r.verificationCriteria === "string" ? r.verificationCriteria : undefined,
    fixRound: typeof r.fixRound === "number" ? r.fixRound : undefined,
    error: typeof r.error === "string" ? r.error : undefined,
    pastUsage: normalizeUsage(r.pastUsage),
    pastCostUsd: typeof r.pastCostUsd === "number" ? r.pastCostUsd : undefined,
    leadPlan: normalizeLeadPlan(r.leadPlan),
    canResume: r.canResume === true,
    interrupted: r.interrupted === true,
    remoteUrl: asHttpsUrl(r.remoteUrl),
    createdAt:
      typeof r.createdAt === "string" || typeof r.createdAt === "number"
        ? r.createdAt
        : undefined,
    updatedAt:
      typeof r.updatedAt === "string" || typeof r.updatedAt === "number"
        ? r.updatedAt
        : undefined,
    members: Array.isArray(r.members)
      ? r.members.map((raw) => {
          const m = asRecord(raw);
          return {
            name: asString(m.name, "worker"),
            role: asString(m.role, "worker"),
            status: asString(m.status, "waiting"),
            taskTitle: asString(m.taskTitle),
          };
        })
      : undefined,
  };
}

export function normalizeModel(raw: unknown): ClaudeModelInfo | null {
  const r = asRecord(raw);
  const id = asString(r.id).trim();
  if (!id) return null;
  return {
    id,
    label: asString(r.label) || id,
    family: typeof r.family === "string" ? r.family : undefined,
    source: asString(r.source, EVERGREEN_ALIAS_IDS.has(id) ? "alias" : "catalog"),
    description: typeof r.description === "string" ? r.description : undefined,
    createdAt:
      typeof r.createdAt === "string" || typeof r.createdAt === "number"
        ? r.createdAt
        : undefined,
    isNew: asBool(r.isNew, false),
  };
}

export function normalizeConfig(raw: unknown): AppConfig {
  const r = asRecord(raw);
  const customArr = Array.isArray(r.customModelIds)
    ? r.customModelIds.filter((x): x is string => typeof x === "string")
    : Array.isArray(r.customModels)
      ? r.customModels.filter((x): x is string => typeof x === "string")
      : undefined;

  return {
    workspacePath: asString(r.workspacePath, ""),
    defaultModel: asString(r.defaultModel, "default"),
    leadModel: asString(r.leadModel, ""),
    workerModel: asString(r.workerModel, ""),
    verifierModel: asString(r.verifierModel, ""),
    geminiWorkerModel: asString(r.geminiWorkerModel, ""),
    permissionMode: normalizePermissionMode(r.permissionMode),
    effort: asString(r.effort, "default"),
    contextWindow: asString(r.contextWindow, "auto"),
    economy: asBool(r.economy, false),
    teamEconomy: asBool(r.teamEconomy, true),
    remoteControl: asBool(r.remoteControl, false),
    splitSimple: asBool(r.splitSimple, true),
    parallelWorkers: asNumber(r.parallelWorkers, 0),
    useNativeAgentTeams: asBool(r.useNativeAgentTeams, false),
    hasApiKey: asBool(r.hasApiKey, false),
    customModelIds: customArr,
  };
}

export function normalizeCli(raw: unknown): CliStatus {
  const cli = asRecord(raw);
  const cmds = asRecord(cli.installCommands);
  return {
    installed: asBool(cli.installed, false),
    binaryPath: typeof cli.binaryPath === "string" ? cli.binaryPath : null,
    version: typeof cli.version === "string" ? cli.version : null,
    authenticated: asBool(cli.authenticated, asBool(cli.installed, false)),
    authHint: asString(
      cli.authHint,
      "Run `claude` once in your terminal to complete browser sign-in."
    ),
    platform: asString(cli.platform, "unknown"),
    installCommands: {
      mac: asString(cmds.mac, DEFAULT_MAC_INSTALL),
      windows: asString(cmds.windows, DEFAULT_WIN_INSTALL),
      windowsNpm: asString(cmds.windowsNpm || cmds.npm, DEFAULT_WIN_NPM),
    },
  };
}

export function normalizeAppState(raw: unknown): BackendAppState | null {
  const r = asRecord(raw);
  if (!r.cli && !r.config && !r.models) {
    return null;
  }
  const modelsRaw = Array.isArray(r.models) ? r.models : [];
  const models: ClaudeModelInfo[] = [];
  for (const m of modelsRaw) {
    const nm = normalizeModel(m);
    if (nm) models.push(nm);
  }
  const sessions = Array.isArray(r.sessions)
    ? r.sessions.map(normalizeSessionSummary)
    : [];
  const teamRuns = Array.isArray(r.teamRuns)
    ? r.teamRuns.map(normalizeTeamRunSummary)
    : [];

  return {
    cli: normalizeCli(r.cli),
    config: normalizeConfig(r.config),
    models,
    lastModelsSync:
      typeof r.lastModelsSync === "string" || typeof r.lastModelsSync === "number"
        ? r.lastModelsSync
        : null,
    sessions,
    teamRuns,
    planLimits: normalizePlanLimits(r.planLimits),
    recentPrompts: {
      chat: asTexts(asRecord(r.recentPrompts).chat),
      team: asTexts(asRecord(r.recentPrompts).team),
    },
  };
}

function asTexts(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === "string") : [];
}

export function normalizeChatItem(raw: unknown, fallbackSeq: number): ChatStreamItem {
  const r = asRecord(raw);
  const rawKind = asString(r.kind, "text");
  const validKinds: Set<string> = new Set([
    "text",
    "thinking",
    "tool_use",
    "tool_result",
    "error",
    "meta",
  ]);
  const kind = (validKinds.has(rawKind) ? rawKind : "text") as ChatItemKind;

  return {
    seq: asNumber(r.seq, fallbackSeq),
    timestamp:
      typeof r.timestamp === "string" || typeof r.timestamp === "number"
        ? r.timestamp
        : undefined,
    role: asString(r.role, "assistant"),
    kind,
    text: typeof r.text === "string" ? r.text : undefined,
    toolName: typeof r.toolName === "string" ? r.toolName : undefined,
    toolInput:
      r.toolInput && typeof r.toolInput === "object"
        ? (r.toolInput as Record<string, unknown>)
        : typeof r.toolInput === "string"
          ? r.toolInput
          : undefined,
    filePath: typeof r.filePath === "string" ? r.filePath : undefined,
    diff: typeof r.diff === "string" ? r.diff : undefined,
    output: typeof r.output === "string" ? r.output : undefined,
    isError: asBool(r.isError, false),
    pick: normalizePick(r.pick),
    ran: normalizeTurnModel(r.ran),
    costUsd:
      typeof r.costUsd === "number"
        ? r.costUsd
        : typeof r.totalCostUsd === "number"
          ? r.totalCostUsd
          : undefined,
    durationMs: typeof r.durationMs === "number" ? r.durationMs : undefined,
    usage: normalizeUsage(r.usage),
    lastError: typeof r.lastError === "string" ? r.lastError : undefined,
    attachments: normalizeAttachments(r.attachments),
    provider: r.provider === "gemini" ? "gemini" : undefined,
  };
}

function normalizeAttachments(raw: unknown): ChatItemAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list: ChatItemAttachment[] = [];
  raw.forEach((entry, idx) => {
    const a = asRecord(entry);
    const name = asString(a.name).trim();
    if (!name) return;
    const mediaType = asString(a.mediaType);
    const preview = asString(a.previewDataUrl);
    list.push({
      id: asString(a.id) || `attachment-${idx}`,
      name,
      mediaType,
      size: Math.max(0, asNumber(a.size)),
      kind:
        a.kind === "image" || a.kind === "pdf" || a.kind === "text"
          ? a.kind
          : mediaType.startsWith("image/")
            ? "image"
            : mediaType === "application/pdf"
              ? "pdf"
              : "text",
      previewDataUrl: preview.startsWith("data:image/") ? preview : undefined,
    });
  });
  return list.length > 0 ? list : undefined;
}

export function normalizeTeamMember(raw: unknown): TeamMember {
  const r = asRecord(raw);
  return {
    name: asString(r.name, "worker"),
    role: asString(r.role, "worker"),
    model: asString(r.model, "default"),
    provider: r.provider === "gemini" || r.provider === "claude" ? r.provider : undefined,
    activeModel: typeof r.activeModel === "string" ? r.activeModel : undefined,
    status: asString(r.status, "waiting"),
    taskTitle: asString(r.taskTitle, "Assigned task"),
    ownedFiles: Array.isArray(r.ownedFiles)
      ? r.ownedFiles.filter((f): f is string => typeof f === "string")
      : [],
    currentActivity:
      typeof r.currentActivity === "string" ? r.currentActivity : undefined,
    summary: typeof r.summary === "string" ? r.summary : undefined,
    recentTools: Array.isArray(r.recentTools)
      ? r.recentTools.filter((t): t is string => typeof t === "string")
      : [],
    outputText: typeof r.outputText === "string" ? r.outputText : undefined,
    liveText: typeof r.liveText === "string" ? r.liveText : undefined,
    replyText: typeof r.replyText === "string" ? r.replyText : undefined,
    effort: typeof r.effort === "string" ? r.effort : undefined,
    usage: normalizeUsage(r.usage),
    costUsd: typeof r.costUsd === "number" ? r.costUsd : undefined,
    remoteUrl: asHttpsUrl(r.remoteUrl),
  };
}

export function normalizeBoardPost(raw: unknown, fallbackSeq: number): TeamBoardPost {
  const r = asRecord(raw);
  return {
    seq: asNumber(r.seq, fallbackSeq),
    timestamp:
      typeof r.timestamp === "string" || typeof r.timestamp === "number"
        ? r.timestamp
        : undefined,
    from: asString(r.from, "system"),
    to: asString(r.to, "all"),
    kind: asString(r.kind, "progress"),
    text: asString(r.text, ""),
    attachments: normalizeAttachments(r.attachments),
  };
}

export function normalizeGeminiStatus(raw: unknown): GeminiStatus {
  const r = asRecord(raw);
  const models: GeminiModel[] = [];
  for (const entry of Array.isArray(r.models) ? r.models : []) {
    const m = asRecord(entry);
    const id = asString(m.id).trim();
    if (id) models.push({ id, label: asString(m.label) || id });
  }
  const quota: GeminiQuota[] = [];
  for (const entry of Array.isArray(r.quota) ? r.quota : []) {
    const q = asRecord(entry);
    if (typeof q.remainingPercent !== "number" || !Number.isFinite(q.remainingPercent)) continue;
    quota.push({
      label: asString(q.label) || "Gemini",
      remainingPercent: Math.min(100, Math.max(0, q.remainingPercent)),
      resetsAt: typeof q.resetsAt === "string" ? q.resetsAt : undefined,
    });
  }
  return {
    installed: asBool(r.installed, false),
    signedIn: asBool(r.signedIn, false),
    models,
    quota,
    error: asString(r.error) || undefined,
  };
}
