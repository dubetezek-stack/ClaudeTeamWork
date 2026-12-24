import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ChatSessionManager } from "./chat-runner";
import { listNativeSessions, loadNativeSession } from "./claude-history";
import { bringCloudSession } from "./cloud-copy";
import { isCloudSessionId, listCloudSessions, type CloudSession } from "./cloud-sessions";
import { getGeminiInfo, locateAgyBinary } from "./gemini";
import { ModelDiscoveryEngine, resolveModelAlias } from "./models";
import { addPanelKey, loadPanelKey } from "./panel-key";
import {
  buildEnrichedEnv,
  buildInstallCommand,
  buildTerminalCommand,
  detectClaudeCli,
  invalidateCliCache,
  isFirstTerminalUse,
  locateClaudeBinary,
  preparePrivateDataDir,
  resolveValidWorkingDirectory,
  runClaudeQuickCommand,
  writePrivateFile,
} from "./platform";
import { readPlanUsage } from "./plan-usage";
import { MAX_PARALLEL_WORKERS, TeamworkEngine } from "./teamwork-engine";
import { initPlanLimits, latestPlanLimits } from "./usage";
import { VoiceInput } from "./voice";
import { listWorkspaceFiles } from "./workspace-files";
import { APPROVAL_DECISIONS, CONTEXT_WINDOWS, EFFORT_SETTINGS, isGeminiModel } from "./types";
import type {
  AppStatePayload,
  ContextWindow,
  EffortSetting,
  PermissionMode,
  PublicConfig,
  StoredConfig,
} from "./types";

const APP_RESOURCE_URI = "ui://claude-teamwork/app.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";

/**
 * The SDK closes the connection when a message exceeds its 10 MB default. Attachments
 * may add up to 25 MB (about 35 MB in base64); the rest leaves room to answer slightly
 * larger messages with a readable error.
 */
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

const APP_ONLY_META = {
  ui: {
    visibility: ["app"],
  },
} as const;

const OPEN_PANEL_META = {
  ui: {
    resourceUri: APP_RESOURCE_URI,
  },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Claude Code" },
      { type: "global", title: "Claude Code" },
    ],
  },
} as const;

function parseConfigDirArg(argv: string[]): string | null {
  const index = argv.indexOf("--config-dir");
  return index >= 0 && argv[index + 1] ? path.resolve(argv[index + 1]) : null;
}

function parseDataDirArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--data-dir" || arg === "--data_dir") && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
    if (arg.startsWith("--data-dir=")) {
      return path.resolve(arg.slice("--data-dir=".length));
    }
    if (arg.startsWith("--data_dir=")) {
      return path.resolve(arg.slice("--data_dir=".length));
    }
  }
  if (process.env.CLAUDE_TEAMWORK_DATA_DIR?.trim()) {
    return path.resolve(process.env.CLAUDE_TEAMWORK_DATA_DIR.trim());
  }
  return path.join(os.homedir(), ".gemini", "claude-teamwork-data");
}

function resolveDefaultWorkspace(): string {
  if (process.env.CLAUDE_TEAMWORK_WORKSPACE?.trim()) {
    return resolveValidWorkingDirectory(process.env.CLAUDE_TEAMWORK_WORKSPACE);
  }
  const cwd = resolveValidWorkingDirectory();
  const normalized = cwd.replace(/\\/g, "/");
  // Avoid defaulting to the installed plugin folder itself when launched by the host
  if (
    normalized === "/" ||
    normalized.includes("/.gemini/config/plugins/") ||
    normalized.toLowerCase().endsWith("/windows/system32")
  ) {
    return os.homedir();
  }
  return cwd;
}

/**
 * Resolves `dist/app.html` reliably whether bundled inside `dist/server.cjs`
 * (`path.resolve(__dirname, "..")`), run standalone from a temporary folder,
 * or overridden via `CLAUDE_TEAMWORK_APP_HTML` on both macOS and Windows.
 */
function readAppHtml(): string {
  const candidates: string[] = [];
  if (process.env.CLAUDE_TEAMWORK_APP_HTML?.trim()) {
    candidates.push(path.resolve(process.env.CLAUDE_TEAMWORK_APP_HTML.trim()));
  }
  // When bundled at `<pluginRoot>/dist/server.cjs`:
  // 1) `<pluginRoot>/dist/app.html` via `path.resolve(__dirname, "..", "dist", "app.html")`
  const pluginRoot = path.resolve(__dirname, "..");
  candidates.push(path.join(pluginRoot, "dist", "app.html"));
  // 2) Sibling `app.html` inside `__dirname` (`dist/app.html` or standalone directory)
  candidates.push(path.join(__dirname, "app.html"));
  // 3) Unbundled `src/server` fallback (`../../dist/app.html`)
  candidates.push(path.join(path.resolve(__dirname, "..", ".."), "dist", "app.html"));

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        return fs.readFileSync(filePath, "utf8");
      }
    } catch {
      // try next candidate
    }
  }

  throw new McpError(
    ErrorCode.InternalError,
    `Claude Teamwork UI bundle (dist/app.html) not found. Checked: ${candidates.join(", ")}`
  );
}

/** 0 means automatic. */
function clampParallel(value: number): number {
  return Math.max(0, Math.min(MAX_PARALLEL_WORKERS, Math.round(value)));
}

class ConfigStore {
  private readonly configPath: string;
  private config: StoredConfig;
  /** With `keyInMemory`: given by the editor extension, which keeps it encrypted. */
  private memoryKey: string | undefined;

  /**
   * `shared` is set when several editor windows use the same settings file. Each
   * window then keeps its own folder and picks up what the others saved.
   */
  constructor(
    dataDir: string,
    private readonly shared: boolean,
    private readonly keyInMemory: boolean
  ) {
    preparePrivateDataDir(dataDir);
    this.configPath = path.join(dataDir, "config.json");
    this.config = this.load();
    if (shared) this.config.workspacePath = resolveDefaultWorkspace();
  }

  private load(): StoredConfig {
    const defaults: StoredConfig = {
      workspacePath: resolveDefaultWorkspace(),
      defaultModel: "default",
      // Empty means the role follows defaultModel
      leadModel: "",
      workerModel: "",
      verifierModel: "",
      geminiWorkerModel: "",
      // For a new installation. The CLI asks, as in Edit, where Auto is not available
      permissionMode: "auto",
      effort: "default",
      contextWindow: "auto",
      economy: false,
      teamEconomy: true,
      splitSimple: true,
      parallelWorkers: 0,
      useNativeAgentTeams: false,
      remoteControl: false,
      customModelIds: [],
    };

    try {
      if (!fs.existsSync(this.configPath)) {
        return defaults;
      }
      const raw = fs.readFileSync(this.configPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredConfig>;
      return {
        workspacePath:
          typeof parsed.workspacePath === "string" && parsed.workspacePath.trim()
            ? parsed.workspacePath.trim()
            : defaults.workspacePath,
        defaultModel:
          typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()
            ? parsed.defaultModel.trim()
            : defaults.defaultModel,
        leadModel:
          typeof parsed.leadModel === "string" && parsed.leadModel.trim()
            ? parsed.leadModel.trim()
            : defaults.leadModel,
        workerModel:
          typeof parsed.workerModel === "string" && parsed.workerModel.trim()
            ? parsed.workerModel.trim()
            : defaults.workerModel,
        verifierModel:
          typeof parsed.verifierModel === "string" && parsed.verifierModel.trim()
            ? parsed.verifierModel.trim()
            : defaults.verifierModel,
        geminiWorkerModel:
          typeof parsed.geminiWorkerModel === "string" ? parsed.geminiWorkerModel.trim() : "",
        permissionMode: isPermissionMode(parsed.permissionMode)
          ? parsed.permissionMode
          : "edit",
        effort: EFFORT_SETTINGS.find((e) => e === parsed.effort) ?? defaults.effort,
        contextWindow:
          CONTEXT_WINDOWS.find((c) => c === parsed.contextWindow) ?? defaults.contextWindow,
        economy: parsed.economy === true,
        // Settings saved before teams had their own: a Gemini chosen for the workers stays
        teamEconomy:
          typeof parsed.teamEconomy === "boolean"
            ? parsed.teamEconomy
            : !isGeminiModel(parsed.defaultModel),
        splitSimple: parsed.splitSimple !== false,
        parallelWorkers:
          typeof parsed.parallelWorkers === "number"
            ? clampParallel(parsed.parallelWorkers)
            : defaults.parallelWorkers,
        useNativeAgentTeams:
          typeof parsed.useNativeAgentTeams === "boolean"
            ? parsed.useNativeAgentTeams
            : defaults.useNativeAgentTeams,
        remoteControl: parsed.remoteControl === true,
        anthropicApiKey: this.keyInMemory
          ? this.memoryKey
          : typeof parsed.anthropicApiKey === "string" && parsed.anthropicApiKey.trim()
            ? parsed.anthropicApiKey.trim()
            : undefined,
        customModelIds: Array.isArray(parsed.customModelIds)
          ? Array.from(
              new Set(
                parsed.customModelIds
                  .filter((x): x is string => typeof x === "string")
                  .map((x) => x.trim())
                  .filter(Boolean)
              )
            )
          : [],
      };
    } catch {
      return defaults;
    }
  }

  private save(): void {
    try {
      const { anthropicApiKey, ...settings } = this.config;
      const saved = this.keyInMemory ? settings : { ...settings, anthropicApiKey };
      writePrivateFile(this.configPath, JSON.stringify(saved, null, 2));
    } catch {
      // ignore disk errors
    }
  }

  public getRaw(): StoredConfig {
    return this.config;
  }

  public getPublic(config: StoredConfig = this.config): PublicConfig {
    return {
      workspacePath: config.workspacePath,
      defaultModel: config.defaultModel,
      leadModel: config.leadModel,
      workerModel: config.workerModel,
      verifierModel: config.verifierModel,
      geminiWorkerModel: config.geminiWorkerModel,
      permissionMode: config.permissionMode,
      effort: config.effort,
      contextWindow: config.contextWindow,
      economy: config.economy,
      teamEconomy: config.teamEconomy,
      splitSimple: config.splitSimple,
      parallelWorkers: config.parallelWorkers,
      useNativeAgentTeams: config.useNativeAgentTeams,
      remoteControl: config.remoteControl,
      hasApiKey: Boolean(
        (config.anthropicApiKey && config.anthropicApiKey.trim()) ||
          (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim())
      ),
      customModelIds: [...config.customModelIds],
    };
  }

  public update(patch: {
    workspacePath?: string;
    defaultModel?: string;
    leadModel?: string;
    workerModel?: string;
    verifierModel?: string;
    geminiWorkerModel?: string;
    permissionMode?: PermissionMode;
    effort?: EffortSetting;
    contextWindow?: ContextWindow;
    economy?: boolean;
    teamEconomy?: boolean;
    splitSimple?: boolean;
    parallelWorkers?: number;
    useNativeAgentTeams?: boolean;
    remoteControl?: boolean;
    anthropicApiKey?: string;
    customModelId?: string;
    removeCustomModelId?: string;
  }): PublicConfig {
    if (this.shared) {
      this.config = { ...this.load(), workspacePath: this.config.workspacePath };
    }
    if (typeof patch.workspacePath === "string" && patch.workspacePath.trim()) {
      this.config.workspacePath = patch.workspacePath.trim();
    }
    if (typeof patch.defaultModel === "string" && patch.defaultModel.trim()) {
      this.config.defaultModel = patch.defaultModel.trim();
    }
    if (typeof patch.leadModel === "string") {
      this.config.leadModel = patch.leadModel.trim();
    }
    if (typeof patch.workerModel === "string") {
      this.config.workerModel = patch.workerModel.trim();
    }
    if (typeof patch.verifierModel === "string") {
      this.config.verifierModel = patch.verifierModel.trim();
    }
    if (typeof patch.geminiWorkerModel === "string") {
      this.config.geminiWorkerModel = patch.geminiWorkerModel.trim();
    }
    if (isPermissionMode(patch.permissionMode)) {
      this.config.permissionMode = patch.permissionMode;
    }
    if (patch.effort) this.config.effort = patch.effort;
    if (patch.contextWindow) this.config.contextWindow = patch.contextWindow;
    if (patch.economy !== undefined) this.config.economy = patch.economy;
    if (patch.teamEconomy !== undefined) this.config.teamEconomy = patch.teamEconomy;
    if (patch.splitSimple !== undefined) this.config.splitSimple = patch.splitSimple;
    if (typeof patch.parallelWorkers === "number" && !Number.isNaN(patch.parallelWorkers)) {
      this.config.parallelWorkers = clampParallel(patch.parallelWorkers);
    }
    if (typeof patch.useNativeAgentTeams === "boolean") {
      this.config.useNativeAgentTeams = patch.useNativeAgentTeams;
    }
    if (patch.remoteControl !== undefined) this.config.remoteControl = patch.remoteControl;
    if (patch.anthropicApiKey !== undefined) {
      const key = patch.anthropicApiKey.trim();
      if (key) {
        this.config.anthropicApiKey = key;
      } else {
        delete this.config.anthropicApiKey;
      }
      this.memoryKey = this.config.anthropicApiKey;
      invalidateCliCache();
      // Nothing for the file, which other windows may be writing now
      if (this.keyInMemory && Object.values(patch).filter((v) => v !== undefined).length === 1) {
        return this.getPublic();
      }
    }
    if (typeof patch.customModelId === "string" && patch.customModelId.trim()) {
      const addId = patch.customModelId.trim();
      if (!this.config.customModelIds.includes(addId)) {
        this.config.customModelIds.push(addId);
      }
    }
    if (
      typeof patch.removeCustomModelId === "string" &&
      patch.removeCustomModelId.trim()
    ) {
      const remLower = patch.removeCustomModelId.trim().toLowerCase();
      this.config.customModelIds = this.config.customModelIds.filter(
        (id) => id.toLowerCase() !== remLower
      );
    }

    this.save();
    return this.getPublic();
  }
}

function isPermissionMode(val: unknown): val is PermissionMode {
  return val === "plan" || val === "edit" || val === "auto" || val === "full";
}

// Zod validation schemas for all tool inputs
const PermissionModeSchema = z.enum(["plan", "edit", "auto", "full"]);

const SaveConfigInputSchema = z.object({
  workspacePath: z.string().optional(),
  defaultModel: z.string().optional(),
  leadModel: z.string().optional(),
  workerModel: z.string().optional(),
  verifierModel: z.string().optional(),
  geminiWorkerModel: z.string().optional(),
  effort: z.enum(EFFORT_SETTINGS).optional(),
  contextWindow: z.enum(CONTEXT_WINDOWS).optional(),
  economy: z.boolean().optional(),
  teamEconomy: z.boolean().optional(),
  splitSimple: z.boolean().optional(),
  permissionMode: PermissionModeSchema.optional(),
  parallelWorkers: z.number().min(0).max(MAX_PARALLEL_WORKERS).optional(),
  useNativeAgentTeams: z.boolean().optional(),
  remoteControl: z.boolean().optional(),
  anthropicApiKey: z.string().optional(),
  customModelId: z.string().optional(),
  removeCustomModelId: z.string().optional(),
});

const AttachmentsSchema = z
  .array(
    z.object({
      name: z.string(),
      mediaType: z.string(),
      data: z.string(),
      size: z.number().optional(),
      previewDataUrl: z.string().optional(),
    })
  )
  .optional();

const ATTACHMENTS_JSON_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      name: { type: "string" },
      mediaType: { type: "string" },
      data: { type: "string", description: "Base64 file content" },
      size: { type: "number" },
      previewDataUrl: { type: "string" },
    },
    required: ["name", "mediaType", "data"],
  },
};

const GeminiInputSchema = z.object({
  refresh: z.boolean().optional(),
});

const PlanUsageInputSchema = z.object({
  refresh: z.boolean().optional(),
});

const SignInInputSchema = z.object({
  provider: z.enum(["claude", "gemini"]),
  action: z.enum(["login", "install", "check"]),
});

const RemoteControlInputSchema = z.object({
  sessionId: z.string().min(1),
  action: z.enum(["start", "sync"]),
});

const CloudOpenInputSchema = z.object({
  cloudSessionId: z.string().refine(isCloudSessionId, "This is not a cloud session."),
});

const TeamResumeInputSchema = z.object({
  runId: z.string().min(1),
});

const VoiceInputSchema = z.object({
  action: z.enum(["start", "poll", "stop", "cancel"]),
});

const ChatSendInputSchema = z.object({
  sessionId: z.string().optional(),
  // May be empty when there are attachments; ChatSessionManager checks it.
  prompt: z.string(),
  model: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  workspacePath: z.string().optional(),
  attachments: AttachmentsSchema,
});

const WorkspaceSearchInputSchema = z.object({
  query: z.string().optional(),
  limit: z.number().int().positive().optional(),
  workspacePath: z.string().optional(),
});

const HistoryOpenInputSchema = z.object({
  claudeSessionId: z.string().min(1),
  workspacePath: z.string().optional(),
});

const ChatPollInputSchema = z.object({
  sessionId: z.string().min(1),
  sinceSeq: z.number().optional(),
});

const ChatSessionIdSchema = z.object({
  sessionId: z.string().min(1),
});

const ApprovalInputSchema = z.object({
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  requestId: z.string().min(1),
  decision: z.enum(APPROVAL_DECISIONS),
});

const TeamStartInputSchema = z.object({
  // May be empty when there are attachments; TeamworkEngine checks it.
  goal: z.string().default(""),
  workspacePath: z.string().optional(),
  leadModel: z.string().optional(),
  workerModel: z.string().optional(),
  verifierModel: z.string().optional(),
  parallelWorkers: z.number().min(0).max(MAX_PARALLEL_WORKERS).optional(),
  permissionMode: PermissionModeSchema.optional(),
  useNativeAgentTeams: z.boolean().optional(),
  attachments: AttachmentsSchema,
});

const TeamPollInputSchema = z.object({
  runId: z.string().min(1),
  sinceSeq: z.number().optional(),
  outputOf: z.string().optional(),
});

const TeamStopInputSchema = z.object({
  runId: z.string().min(1),
  memberName: z.string().optional(),
});

const TeamContextInputSchema = z.object({
  action: z.enum(["get", "clear"]),
  workspacePath: z.string().optional(),
});

const TeamMessageInputSchema = z.object({
  runId: z.string().min(1),
  target: z.string().min(1),
  message: z.string().default(""),
  attachments: AttachmentsSchema,
});

function formatAppToolResponse<T extends Record<string, unknown>>(res: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(res) }],
    structuredContent: res,
  };
}

async function main(): Promise<void> {
  // Set by the editor extension for this process only; the Claude CLI must not inherit it.
  delete process.env.ELECTRON_RUN_AS_NODE;

  const dataDir = parseDataDirArg(process.argv.slice(2));
  const sharedConfigDir = parseConfigDirArg(process.argv.slice(2));
  const configDir = sharedConfigDir ?? dataDir;
  preparePrivateDataDir(dataDir);

  // Only the editor extension passes this. It alone can write to this process, it has its own
  // list of tools for the panel, and it keeps the API key.
  const editorHost = process.argv.includes("--editor-host");
  const panelKey = editorHost ? null : loadPanelKey(dataDir);

  const configStore = new ConfigStore(configDir, sharedConfigDir !== null, editorHost);
  initPlanLimits(configDir);
  const modelEngine = new ModelDiscoveryEngine(configDir);
  const chatManager = new ChatSessionManager(dataDir);
  const teamworkEngine = new TeamworkEngine(dataDir, (folder) => chatManager.isWorkingIn(folder));
  const voice = new VoiceInput();

  // Trigger non-blocking background refresh on startup if cache > 6 hours old
  modelEngine.ensureFreshInBackground(
    () => configStore.getRaw().customModelIds,
    () => configStore.getRaw().anthropicApiKey
  );

  const selectedModels = (cfg: StoredConfig): string[] => 
    // The Claude list must not take in a Gemini model
    [
      cfg.defaultModel,
      cfg.leadModel,
      cfg.workerModel,
      cfg.verifierModel,
    ].filter((id) => !isGeminiModel(id));

  /**
   * The settings as they are used and shown: aliases become the newest concrete version.
   * Nothing is saved, so who never picked a model keeps following new versions.
   */
  const effectiveConfig = () => {
    const raw = configStore.getRaw();
    const models = modelEngine.getModels(raw.customModelIds, selectedModels(raw));
    const resolve = (id: string): string => resolveModelAlias(id, models);
    // A role left on "default" follows defaultModel
    const resolveRole = (id?: string): string => (!id || id === "default" ? "" : resolve(id));
    const config: StoredConfig = {
      ...raw,
      defaultModel: resolve(raw.defaultModel),
      leadModel: resolveRole(raw.leadModel),
      workerModel: resolveRole(raw.workerModel),
      verifierModel: resolveRole(raw.verifierModel),
    };
    return { config, models, resolve, resolveRole };
  };

  // Shared, so that two clicks do not start two updates
  let cliUpdate: Promise<Record<string, unknown>> | null = null;

  const updateCli = async () => {
    const apiKey = configStore.getRaw().anthropicApiKey;
    const binaryPath = locateClaudeBinary();
    if (!binaryPath) {
      throw new Error("Claude CLI was not found. Open the setup guide to install it.");
    }
    const before = await detectClaudeCli(apiKey, true);
    const res = await runClaudeQuickCommand(["update"], binaryPath, 180000);
    const output = `${res.stdout}\n${res.stderr}`.trim().slice(-2000);
    invalidateCliCache();
    if (res.timedOut) {
      throw new Error("`claude update` did not finish within 3 minutes. Try it in a terminal.");
    }
    if (res.code !== 0) {
      throw new Error(`\`claude update\` failed: ${output || `exit code ${res.code}`}`);
    }
    const cli = await detectClaudeCli(apiKey, true);
    return { cli, updated: cli.version !== before.version, output };
  };

  /** Only what a terminal needs to find the CLIs; never the API key. */
  const terminalEnv = () => {
    const { PATH = "", NoDefaultCurrentDirectoryInExePath: noCwd } = buildEnrichedEnv();
    return { PATH, ...(noCwd ? { NoDefaultCurrentDirectoryInExePath: noCwd } : {}) };
  };

  const remoteControl = async ({ sessionId, action }: z.infer<typeof RemoteControlInputSchema>) => {
    if (action === "sync") return chatManager.syncRemoteControl(sessionId);
    const { claudeSessionId, model, workspacePath } = chatManager.remoteControlTarget(sessionId);
    const claude = locateClaudeBinary();
    if (!claude) throw new Error("Claude Code was not found. Install it first.");
    const ownModel = model !== "default" && !isGeminiModel(model);
    const command = buildTerminalCommand(claude, [
      "--resume",
      claudeSessionId,
      ...(ownModel ? ["--model", model] : []),
      // Last: it takes an optional name
      "--remote-control",
    ]);
    chatManager.markRemoteControlStarted(sessionId);
    return { ...command, env: terminalEnv(), cwd: workspacePath, firstUse: isFirstTerminalUse() };
  };

  /** The last list, by ID, so that opening a session needs only its ID. */
  let cloudSessions = new Map<string, CloudSession>();
  const cloudList = async () => {
    const list = await listCloudSessions(configStore.getRaw().workspacePath);
    cloudSessions = new Map(list.sessions.map((session) => [session.id, session]));
    return list;
  };

  /** Teams have their own Efficiency mode, which the engine reads as `economy`. */
  const teamConfig = (): StoredConfig => {
    const { config } = effectiveConfig();
    return { ...config, economy: config.teamEconomy };
  };

  const signIn = async ({ provider, action }: z.infer<typeof SignInInputSchema>) => {
    if (action === "check") {
      if (provider === "gemini") return { ...(await getGeminiInfo(true)) };
      invalidateCliCache();
      return { cli: await detectClaudeCli(configStore.getRaw().anthropicApiKey, true) };
    }
    // The editor runs these in a terminal, where the user can see and answer them
    const env = terminalEnv();
    if (action === "install") {
      return { ...buildInstallCommand(process.platform, provider), env };
    }
    if (provider === "gemini") {
      const agy = locateAgyBinary();
      if (!agy) {
        throw new Error("The Antigravity CLI (agy) was not found. Click Install first, then sign in.");
      }
      return { ...buildTerminalCommand(agy, ["login"]), env };
    }
    const claude = locateClaudeBinary();
    if (!claude) throw new Error("Claude Code was not found. Install it first, then sign in.");
    return { ...buildTerminalCommand(claude, ["auth", "login"]), env };
  };

  /** What a chat takes from the settings, unless the request says otherwise. */
  const chatDefaults = (config: StoredConfig) => ({
    model: config.defaultModel,
    permissionMode: config.permissionMode,
    effort: config.effort,
    contextWindow: config.contextWindow,
    economy: config.economy,
    remoteControl: config.remoteControl,
    workspacePath: config.workspacePath,
    anthropicApiKey: config.anthropicApiKey,
  });

  const workspaceOrDefault = (requested?: string): string =>
    requested?.trim() || configStore.getRaw().workspacePath;

  const buildAppState = async (): Promise<AppStatePayload> => {
    const rawCfg = configStore.getRaw();
    const cli = await detectClaudeCli(rawCfg.anthropicApiKey);
    const { config, models } = effectiveConfig();
    return {
      cli,
      config: configStore.getPublic(config),
      models,
      lastModelsSync: modelEngine.getLastSync(),
      planLimits: latestPlanLimits(),
      sessions: chatManager.listSummaries(),
      teamRuns: teamworkEngine.listSummaries(),
    };
  };

  const server = new Server(
    {
      name: "claude-teamwork",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: APP_RESOURCE_URI,
          name: "Claude Code + Teamwork",
          description:
            "Interactive Claude Code single-agent session panel and multi-agent Teamwork workspace",
          mimeType: APP_MIME_TYPE,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (uri !== APP_RESOURCE_URI) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Unknown resource URI: ${uri}`
      );
    }

    const html = panelKey ? addPanelKey(readAppHtml(), panelKey) : readAppHtml();
    return {
      contents: [
        {
          uri: APP_RESOURCE_URI,
          mimeType: APP_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "open_claude_teamwork",
          title: "Claude Code",
          description:
            "Open the Claude Code IDE workspace & Multi-Agent Teamwork panel powered by your local Claude CLI. Use only when the user explicitly asks to open Claude Code or /claude-teamwork.",
          inputSchema: {
            type: "object",
            properties: {
              mode: {
                type: "string",
                enum: ["code", "teamwork", "settings"],
                description: "Optional initial tab to open",
              },
              prompt: {
                type: "string",
                description: "Optional initial prompt or Teamwork goal to prefill",
              },
            },
          },
          _meta: OPEN_PANEL_META,
        },
        {
          name: "app_get_state",
          description:
            "Get full Claude CLI status, user config, discovered Claude models, sessions, and Teamwork runs.",
          inputSchema: {
            type: "object",
            properties: {},
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_save_config",
          description:
            "Save workspace path, model defaults, permission mode, API key, or add/remove custom Claude model IDs.",
          inputSchema: {
            type: "object",
            properties: {
              workspacePath: { type: "string" },
              defaultModel: { type: "string" },
              leadModel: { type: "string" },
              workerModel: { type: "string" },
              verifierModel: { type: "string" },
              geminiWorkerModel: { type: "string" },
              effort: { type: "string", enum: [...EFFORT_SETTINGS] },
              contextWindow: { type: "string", enum: [...CONTEXT_WINDOWS] },
              economy: { type: "boolean" },
              teamEconomy: { type: "boolean" },
              splitSimple: { type: "boolean" },
              permissionMode: { type: "string", enum: ["plan", "edit", "auto", "full"] },
              parallelWorkers: { type: "number" },
              useNativeAgentTeams: { type: "boolean" },
              remoteControl: { type: "boolean" },
              anthropicApiKey: { type: "string" },
              customModelId: { type: "string" },
              removeCustomModelId: { type: "string" },
            },
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_refresh_models",
          description:
            "Dynamically sync all available and newly released Claude models from local CLI, Anthropic API, and live public catalog.",
          inputSchema: {
            type: "object",
            properties: {},
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_update_cli",
          description: "Update the local Claude CLI with `claude update`, when the user asks.",
          inputSchema: {
            type: "object",
            properties: {},
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_sign_in",
          description:
            "Give the terminal command that signs in to Claude or Gemini, or installs Claude Code or the Antigravity CLI (agy), or check the sign-in again. Starts no sign-in itself.",
          inputSchema: {
            type: "object",
            properties: {
              provider: { type: "string", enum: ["claude", "gemini"] },
              action: { type: "string", enum: ["login", "install", "check"] },
            },
            required: ["provider", "action"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_remote_control",
          description:
            "start: give the terminal command that opens a chat with Claude Code Remote Control. Starts nothing itself. sync: after that terminal closes, add its messages to the chat.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              action: { type: "string", enum: ["start", "sync"] },
            },
            required: ["sessionId", "action"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_cloud_list",
          description: "List the Claude Code sessions that run on claude.ai.",
          inputSchema: { type: "object", properties: {} },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_cloud_open",
          description:
            "Copy the conversation of a claude.ai session to this computer. Gives no ID when it can only be continued on claude.ai.",
          inputSchema: {
            type: "object",
            properties: { cloudSessionId: { type: "string" } },
            required: ["cloudSessionId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_chat_send",
          description:
            "Send a prompt, optionally with images, PDFs or text files, to a single-agent session on Claude Code or, with a Gemini model, on the Antigravity CLI.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              prompt: {
                type: "string",
                description: "May be empty when there is at least one attachment",
              },
              model: { type: "string" },
              permissionMode: { type: "string", enum: ["plan", "edit", "auto", "full"] },
              workspacePath: { type: "string" },
              attachments: ATTACHMENTS_JSON_SCHEMA,
            },
            required: ["prompt"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_chat_resume",
          description:
            "Continue a chat whose last answer was cut off or stopped, in the same conversation, when the user asks.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
            },
            required: ["sessionId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_chat_poll",
          description:
            "Poll incremental sequence-numbered items and live streaming text/thinking for a Claude Code session.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              sinceSeq: { type: "number" },
            },
            required: ["sessionId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_approval",
          description:
            "Answer a permission request of a chat (sessionId) or a team (runId), when the user clicks: allow it once, always in this chat or team, or deny it.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              runId: { type: "string" },
              requestId: { type: "string" },
              decision: { type: "string", enum: [...APPROVAL_DECISIONS] },
            },
            required: ["requestId", "decision"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_chat_stop",
          description: "Stop an active single-agent Claude Code session process tree.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
            },
            required: ["sessionId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_chat_delete",
          description: "Delete a single-agent Claude Code session from history.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
            },
            required: ["sessionId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_history_list",
          description:
            "List past Claude Code conversations of a workspace, including the ones started in the terminal.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
              limit: { type: "number" },
              workspacePath: { type: "string" },
            },
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_history_open",
          description:
            "Open a past Claude Code conversation in the panel so that it can be continued.",
          inputSchema: {
            type: "object",
            properties: {
              claudeSessionId: { type: "string" },
              workspacePath: { type: "string" },
            },
            required: ["claudeSessionId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_list_files",
          description: "Search the files of a workspace to mention them in a prompt.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
              limit: { type: "number" },
              workspacePath: { type: "string" },
            },
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_team_start",
          description:
            "Start a multi-agent Claude Teamwork swarm run (@lead planning -> parallel @workers -> @verifier audit).",
          inputSchema: {
            type: "object",
            properties: {
              goal: { type: "string" },
              workspacePath: { type: "string" },
              leadModel: { type: "string" },
              workerModel: { type: "string" },
              verifierModel: { type: "string" },
              parallelWorkers: { type: "number" },
              permissionMode: { type: "string", enum: ["plan", "edit", "auto", "full"] },
              useNativeAgentTeams: { type: "boolean" },
              attachments: ATTACHMENTS_JSON_SCHEMA,
            },
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_team_resume",
          description:
            "Continue a Teamwork run that was cut off or stopped, from the step it was in, when the user asks.",
          inputSchema: {
            type: "object",
            properties: {
              runId: { type: "string" },
            },
            required: ["runId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_team_poll",
          description:
            "Poll live member statuses, tool activity, and shared team board messages for a Teamwork run.",
          inputSchema: {
            type: "object",
            properties: {
              runId: { type: "string" },
              sinceSeq: { type: "number" },
              outputOf: { type: "string" },
            },
            required: ["runId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_team_stop",
          description:
            "Stop a specific member or the entire multi-agent Claude Teamwork run.",
          inputSchema: {
            type: "object",
            properties: {
              runId: { type: "string" },
              memberName: { type: "string" },
            },
            required: ["runId"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_team_message",
          description:
            "Send a user message to the whole team (@team, which also continues a finished run), or to @lead, @verifier, @all workers, or one @<worker>.",
          inputSchema: {
            type: "object",
            properties: {
              runId: { type: "string" },
              target: { type: "string" },
              message: {
                type: "string",
                description: "May be empty when there is at least one attachment",
              },
              attachments: ATTACHMENTS_JSON_SCHEMA,
            },
            required: ["runId", "target"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_team_context",
          description:
            "Show or clear what the agents share about a workspace: their notes and the map of its files.",
          inputSchema: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["get", "clear"] },
              workspacePath: { type: "string" },
            },
            required: ["action"],
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_gemini",
          description:
            "Show whether the Antigravity CLI (agy) is ready for Gemini workers, its Gemini models and the quota left.",
          inputSchema: {
            type: "object",
            properties: {
              refresh: { type: "boolean" },
            },
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_plan_usage",
          description:
            "Read how much of the Claude plan limits is used, without sending a message or spending tokens.",
          inputSchema: {
            type: "object",
            properties: {
              refresh: { type: "boolean" },
            },
          },
          _meta: APP_ONLY_META,
        },
        {
          name: "app_voice",
          description: "Dictate a message with the microphone (macOS): start, poll, stop or cancel.",
          inputSchema: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["start", "poll", "stop", "cancel"] },
            },
            required: ["action"],
          },
          _meta: APP_ONLY_META,
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const { panelKey: givenKey, ...args } = (rawArgs ?? {}) as Record<string, unknown>;

    try {
      if (panelKey && name !== "open_claude_teamwork" && givenKey !== panelKey) {
        throw new Error(
          "Only the Claude Teamwork panel can use this tool. If you see this in the panel, close it and open it again."
        );
      }
      switch (name) {
        case "open_claude_teamwork": {
          const state = await buildAppState();
          const structured = {
            ...state,
            launchArgs: args,
          };
          const statusLabel = state.cli.installed
            ? `Claude CLI v${state.cli.version || "detected"} ready`
            : "Claude CLI setup required";
          return {
            content: [
              {
                type: "text" as const,
                text: `Claude Code + Teamwork workspace opened (${statusLabel}, ${state.models.length} Claude models available).`,
              },
            ],
            structuredContent: structured,
          };
        }

        case "app_get_state": {
          const state = await buildAppState();
          const recentPrompts = {
            chat: chatManager.recentPrompts(),
            team: teamworkEngine.recentPrompts(),
          };
          return formatAppToolResponse({ ...state, recentPrompts });
        }

        case "app_save_config": {
          const parsed = SaveConfigInputSchema.parse(args);
          configStore.update(parsed);
          // Idle chats stay open for the phone until this is turned off
          if (parsed.remoteControl === false) chatManager.endRemoteControl();
          const { config, models } = effectiveConfig();
          return formatAppToolResponse({
            config: configStore.getPublic(config),
            models,
          });
        }

        case "app_refresh_models": {
          invalidateCliCache();
          const rawCfg = configStore.getRaw();
          const refreshed = await modelEngine.refreshModels(
            rawCfg.customModelIds,
            rawCfg.anthropicApiKey,
            selectedModels(rawCfg)
          );
          return formatAppToolResponse({
            models: refreshed.models,
            lastModelsSync: refreshed.lastModelsSync,
            sourcesChecked: refreshed.sourcesChecked,
          });
        }

        case "app_update_cli": {
          // Runs only when the user asks for it
          cliUpdate ??= updateCli().finally(() => {
            cliUpdate = null;
          });
          return formatAppToolResponse(await cliUpdate);
        }

        case "app_sign_in": {
          return formatAppToolResponse(await signIn(SignInInputSchema.parse(args)));
        }

        case "app_remote_control": {
          return formatAppToolResponse(await remoteControl(RemoteControlInputSchema.parse(args)));
        }

        case "app_cloud_list": {
          return formatAppToolResponse({ ...(await cloudList()) });
        }

        case "app_cloud_open": {
          const { cloudSessionId } = CloudOpenInputSchema.parse(args);
          if (!cloudSessions.has(cloudSessionId)) await cloudList();
          const cloud = cloudSessions.get(cloudSessionId);
          if (!cloud) throw new Error("This session is no longer in the cloud.");
          const copy = await bringCloudSession(configStore.getRaw().workspacePath, cloud);
          return formatAppToolResponse({ ...copy, branch: cloud.branch });
        }

        case "app_chat_send": {
          const parsed = ChatSendInputSchema.parse(args);
          const { config: rawCfg, resolve } = effectiveConfig();
          if (parsed.model) parsed.model = resolve(parsed.model.trim());
          const res = chatManager.sendMessage(parsed, chatDefaults(rawCfg));
          return formatAppToolResponse(res);
        }

        case "app_chat_resume": {
          const { sessionId } = ChatSessionIdSchema.parse(args);
          const res = await chatManager.resumeSession(sessionId, chatDefaults(effectiveConfig().config));
          return formatAppToolResponse(res);
        }

        case "app_chat_poll": {
          const parsed = ChatPollInputSchema.parse(args);
          const res = chatManager.pollSession(parsed.sessionId, parsed.sinceSeq);
          return formatAppToolResponse(res);
        }

        case "app_approval": {
          const { sessionId, runId, requestId, decision } = ApprovalInputSchema.parse(args);
          const ok = sessionId
            ? chatManager.replyApproval(sessionId, requestId, decision)
            : teamworkEngine.replyApproval(runId ?? "", requestId, decision);
          return formatAppToolResponse({ ok });
        }

        case "app_chat_stop": {
          const parsed = ChatSessionIdSchema.parse(args);
          const res = chatManager.stopSession(parsed.sessionId);
          return formatAppToolResponse(res);
        }

        case "app_chat_delete": {
          const parsed = ChatSessionIdSchema.parse(args);
          const res = chatManager.deleteSession(parsed.sessionId);
          return formatAppToolResponse(res);
        }

        case "app_history_list": {
          const parsed = WorkspaceSearchInputSchema.parse(args);
          const found = await listNativeSessions(workspaceOrDefault(parsed.workspacePath), {
            query: parsed.query,
            limit: parsed.limit,
          });
          return formatAppToolResponse({
            sessions: found.map((s) => ({
              ...s,
              sessionId: chatManager.findByClaudeSessionId(s.claudeSessionId),
            })),
          });
        }

        case "app_history_open": {
          const parsed = HistoryOpenInputSchema.parse(args);
          const data = await loadNativeSession(
            workspaceOrDefault(parsed.workspacePath),
            parsed.claudeSessionId
          );
          if (!data) {
            throw new Error(
              "This conversation was not found in the Claude Code history. It may have been deleted, or it belongs to another workspace."
            );
          }
          const { config: rawCfg } = effectiveConfig();
          const session = chatManager.importNativeSession(data, {
            model: rawCfg.defaultModel,
            permissionMode: rawCfg.permissionMode,
          });
          return formatAppToolResponse({ sessionId: session.id, session });
        }

        case "app_list_files": {
          const parsed = WorkspaceSearchInputSchema.parse(args);
          const files = await listWorkspaceFiles(
            workspaceOrDefault(parsed.workspacePath),
            parsed.query,
            parsed.limit
          );
          return formatAppToolResponse({ files });
        }

        case "app_team_start": {
          const parsed = TeamStartInputSchema.parse(args);
          const { resolveRole } = effectiveConfig();
          parsed.leadModel = resolveRole(parsed.leadModel?.trim());
          parsed.workerModel = resolveRole(parsed.workerModel?.trim());
          parsed.verifierModel = resolveRole(parsed.verifierModel?.trim());
          const res = teamworkEngine.startRun(parsed, teamConfig());
          return formatAppToolResponse(res);
        }

        case "app_team_resume": {
          const { runId } = TeamResumeInputSchema.parse(args);
          const res = await teamworkEngine.resumeRun(runId, teamConfig());
          return formatAppToolResponse(res);
        }

        case "app_team_poll": {
          const parsed = TeamPollInputSchema.parse(args);
          const res = teamworkEngine.pollRun(parsed.runId, parsed.sinceSeq, parsed.outputOf);
          return formatAppToolResponse(res);
        }

        case "app_team_stop": {
          const parsed = TeamStopInputSchema.parse(args);
          const res = teamworkEngine.stopRun(parsed.runId, parsed.memberName);
          return formatAppToolResponse(res);
        }

        case "app_team_message": {
          const parsed = TeamMessageInputSchema.parse(args);
          const res = teamworkEngine.postUserMessage(
            parsed.runId,
            parsed.target,
            parsed.message,
            teamConfig(),
            parsed.attachments
          );
          return formatAppToolResponse(res);
        }

        case "app_team_context": {
          const { action, workspacePath } = TeamContextInputSchema.parse(args);
          const res = await teamworkEngine.sharedContext[action](workspaceOrDefault(workspacePath));
          return formatAppToolResponse({ ...res });
        }

        case "app_gemini": {
          const { refresh } = GeminiInputSchema.parse(args);
          return formatAppToolResponse({ ...(await getGeminiInfo(refresh)) });
        }

        case "app_plan_usage": {
          const { refresh } = PlanUsageInputSchema.parse(args);
          const apiKey = configStore.getRaw().anthropicApiKey;
          return formatAppToolResponse({ ...(await readPlanUsage({ refresh, apiKey })) });
        }

        case "app_voice": {
          const { action } = VoiceInputSchema.parse(args);
          return formatAppToolResponse({ ...(await voice[action]()) });
        }

        default:
          throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
      }
    } catch (err) {
      if (err instanceof McpError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
        structuredContent: { error: message },
        isError: true,
      };
    }
  });

  // What the agents did so far goes to disk before they are killed, so it can be resumed
  let flushed = false;
  const flush = () => {
    if (flushed) return;
    flushed = true;
    for (const owner of [chatManager, teamworkEngine]) {
      try {
        owner.flush();
      } catch {
        // the other one must still be saved
      }
    }
  };
  // Ahead of the handlers of platform.ts, which kill the agents and exit
  process.prependOnceListener("SIGINT", flush);
  process.prependOnceListener("SIGTERM", flush);
  process.prependOnceListener("exit", flush);

  // The host closes stdin when it goes away; exiting also stops every running agent.
  const exit = () => {
    flush();
    voice.dispose();
    process.exit(0);
  };
  process.stdin.once("end", exit);
  process.stdin.once("close", exit);

  const transport = new StdioServerTransport(process.stdin, process.stdout, {
    maxBufferSize: MAX_MESSAGE_BYTES,
  });
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[claude-teamwork] Fatal server error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`
  );
  process.exit(1);
});
