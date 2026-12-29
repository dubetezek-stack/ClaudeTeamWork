/* ==========================================================================
   Claude Code + Teamwork — Main MCP App Frontend Controller
   Replicates the Claude Code IDE extension experience + Multi-Agent Swarm UI.
   ========================================================================== */

import { formatBytes, type OutgoingAttachment } from "./attachments";
import { ApprovalCard } from "./approval-card";
import { bridge, copyTextSafe } from "./bridge";
import { Composer, type VoiceAction, type VoiceStatus } from "./composer";
import { classifyMemberStatus, renderPipelineGraph, updateGraphUsage } from "./graph";
import { APP_VERSION, APP_VERSION_LABEL, APP_VERSION_TOOLTIP } from "./app-version";
import { ContextView, createContextIcon } from "./context-view";
import { HistoryPanel, type NativeHistoryEntry } from "./history-panel";
import type { OpenTarget, SignInProvider } from "../shared/webview-protocol";
import { cloudSessionUrl, HomeView, type CloudList } from "./home-view";
import { UpdatesCard } from "./updates-card";
import {
  buildFallbackDiffFromInput,
  createFileLinkButton,
  renderChangeBlock,
  renderMarkdown,
} from "./markdown";
import {
  EVERGREEN_ALIAS_IDS,
  normalizeAppState,
  normalizeBoardPost,
  normalizeChatItem,
  normalizeCli,
  normalizeConfig,
  normalizeGeminiStatus,
  normalizeModel,
  normalizeApprovals,
  normalizePermissionMode,
  normalizeSessionSummary,
  normalizeTeamMember,
  normalizeTeamRunSummary,
  type ActiveTab,
  type BackendAppState,
  type ChatItemAttachment,
  type ChatSessionSummary,
  type ChatStreamItem,
  type ClaudeModelInfo,
  type GeminiStatus,
  type ApprovalDecision,
  type ApprovalRequest,
  type ModelPick,
  type TurnModel,
  type PermissionMode,
  type SaveConfigPayload,
  type TeamBoardPost,
  type TeamMember,
  type TeamRunSummary,
  normalizePlanLimits,
} from "./types";
import { createAiIcon, createClaudeSparkSvg, type AiIcon } from "./ai-icons";
import {
  agentModelName,
  effortName,
  claudeFamily,
  geminiLevel,
  groupGeminiModels,
  isGeminiModel,
  isOrchestrator,
  shortModelName,
  splitGeminiName,
  type GeminiModelGroup,
} from "./model-name";
import { QuotaView, createGaugeIcon } from "./quota-view";
import {
  compareCurrentPrompt,
  compareWithSingleModel,
  comparisonSummary,
  describeDifference,
  formatPrice,
  hasUsage,
  leadModelName,
  leadOnlySummary,
  selectedLead,
  usesGemini,
  type TeamComparison,
} from "./team-comparison";
import { AgentPanel, TeamConversation, teamSpending, userPromptText } from "./team-view";
import { describePlan, describeUsage, formatTokens, totalTokens, usageTooltip } from "./usage-view";

const SLASH_COMMANDS: Array<{ cmd: string; desc: string }> = [
  {
    cmd: "/teamwork",
    desc: "Switch to Teamwork Swarm mode with current prompt as goal",
  },
  {
    cmd: "/plan",
    desc: "Set Plan (Read-Only) permission mode for safe exploration",
  },
  {
    cmd: "/review",
    desc: "Insert thorough code-review & bug-audit prompt",
  },
  {
    cmd: "/new",
    desc: "Start a fresh Claude Code session",
  },
  {
    cmd: "/resume",
    desc: "Open a past conversation",
  },
  {
    cmd: "/history",
    desc: "Same as /resume",
  },
  {
    cmd: "/continue",
    desc: "Resume what was stopped or interrupted",
  },
  {
    cmd: "/remote-control",
    desc: "Follow and answer this chat from your phone",
  },
  {
    cmd: "/rc",
    desc: "Same as /remote-control",
  },
];

/** Those that also make sense for a team; the others belong to a chat. */
const CHAT_ONLY_COMMANDS = ["/teamwork"];
const TEAM_COMMAND_DESCS: Record<string, string> = {
  "/new": "Start with a new team",
  "/remote-control": "Show chats and teams in Remote Control",
};
const TEAM_SLASH_COMMANDS = SLASH_COMMANDS.filter((c) => !CHAT_ONLY_COMMANDS.includes(c.cmd)).map((c) =>
  TEAM_COMMAND_DESCS[c.cmd] ? { ...c, desc: TEAM_COMMAND_DESCS[c.cmd] } : c
);

const REVIEW_PROMPT =
  "Perform a thorough code review of recent changes in this workspace: check correctness, edge cases, security, cross-platform behavior, and suggest concrete fixes.";
const PICK_HINT =
  "The model you selected chose this one for the message, to save tokens. To keep yours, say so in the message or turn Efficiency mode off.";
const TEAM_GOAL_PLACEHOLDER = "Describe a goal for the team…";
const GRAPH_COMPACT_BELOW = 560;

const EFFORTS = [
  { id: "default", label: "Default" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

const CONTEXT_SIZES = [
  { id: "auto", label: "Automatic" },
  { id: "200k", label: "200k tokens" },
  { id: "400k", label: "400k tokens" },
  { id: "600k", label: "600k tokens" },
  { id: "1m", label: "1M tokens" },
];

const PERMISSION_MODES: Array<{
  mode: PermissionMode;
  label: string;
  shortLabel: string;
  tip: string;
  /** Paths of its icon, on a 16 × 16 grid. */
  icon: string[];
}> = [
  {
    mode: "edit",
    label: "Edit Files",
    shortLabel: "Edit",
    tip: "Changes project files. Asks before running commands.",
    icon: ["M5 4.5 1.75 8 5 11.5", "M11 4.5 14.25 8 11 11.5", "M9.25 3 6.75 13"],
  },
  {
    mode: "plan",
    label: "Plan (Read-Only)",
    shortLabel: "Plan",
    tip: "Explores and proposes a plan. Changes nothing.",
    icon: ["M3.5 2.25h9v11.5h-9z", "M6 5.5h4", "M6 8h4", "M6 10.5h2"],
  },
  {
    mode: "auto",
    label: "Auto",
    shortLabel: "Auto",
    tip: "Runs what it judges low-risk. Asks or blocks the rest.",
    icon: ["M8 1.75a6.25 6.25 0 1 0 0 12.5 6.25 6.25 0 0 0 0-12.5Z", "M5.75 11 8 5l2.25 6", "M6.5 9.25h3"],
  },
  {
    mode: "full",
    label: "Full Access",
    shortLabel: "Full",
    tip: "Does everything without asking, also outside the project.",
    icon: ["M9 1.75 3.5 9H8l-1 5.25L12.5 7H8Z"],
  },
];

/** An error that signing in again may solve. */
const SIGN_IN_ERROR =
  /\b(log ?in|logged (in|out)|sign(ed)?[ -]?in|(un)?authenticat\w*|unauthori[sz]ed|oauth|401|invalid api key)\b/i;

const MAX_WELCOME_RECENTS = 3;
const USAGE_PANEL_WIDTH = 280;
/** Fast enough for the text to flow. An MCP App host passes each call on, so it gets fewer. */
const CHAT_POLL_MS = bridge.vscode ? 120 : 400;
const TEAM_POLL_MS = bridge.vscode ? 400 : 750;
/** An idle chat in Remote Control: the phone may write in it. */
const REMOTE_POLL_MS = 3_000;
/** The longest wait between two polls that fail. */
const POLL_RETRY_MAX_MS = 10_000;
const HOME_REFRESH_MS = 5_000;
const CLI_REFRESH_MS = 5 * 60_000;
const CLI_REFRESH_MIN_GAP_MS = 30_000;
const CLI_UPDATE_TIMEOUT_MS = 200_000;

/** The bar above an input that offers to go on with what stopped. */
interface ResumeBar {
  element: HTMLElement;
  text: HTMLElement;
  button: HTMLButtonElement;
}

/** The wait between polls that fail. */
interface PollRetry {
  delay: number;
  at: number;
}

/** A slider with a dot on each level. */
interface EffortSlider {
  row: HTMLElement;
  label: HTMLElement;
  input: HTMLInputElement;
  dots: HTMLElement;
}

const CLI_NEEDED =
  "Claude Teamwork runs the terminal version of Claude Code (the CLI). It is separate from the Claude Code extension of the editor, so you may have that one and still need this.";

class ClaudeTeamworkUI {
  private state: BackendAppState = {
    cli: {
      installed: false,
      binaryPath: null,
      version: null,
      authenticated: false,
      authHint: "Run `claude` in your terminal to sign in.",
      platform: "darwin",
      installCommands: {
        mac: "curl -fsSL https://claude.ai/install.sh | bash",
        windows: "irm https://claude.ai/install.ps1 | iex",
        windowsNpm: "npm install -g @anthropic-ai/claude-code",
      },
    },
    config: {
      workspacePath: "",
      defaultModel: "default",
      leadModel: "",
      workerModel: "",
      verifierModel: "",
      geminiWorkerModel: "",
      permissionMode: "edit",
      effort: "default",
      economy: false,
      teamEconomy: true,
      remoteControl: false,
      splitSimple: true,
      contextWindow: "auto",
      parallelWorkers: 0,
      useNativeAgentTeams: false,
      hasApiKey: false,
      customModelIds: [],
    },
    models: [],
    lastModelsSync: null,
    sessions: [],
    teamRuns: [],
    recentPrompts: { chat: [], team: [] },
  };

  private activeTab: ActiveTab = "home";
  private modelPopoverOpen = false;
  private setupModalOpen = false;
  private syncingModels = false;
  private configSaveSeq = 0;
  private configSavesPending = 0;
  /** Another view may have changed the settings since they were read. */
  private configStale = false;
  private updatingCli = false;
  private stateRefresh: Promise<void> | null = null;
  /** Until the first state arrives, nothing is known about the CLI. */
  private stateLoaded = false;
  /** What had the focus before the setup guide opened. */
  private setupReturnFocus: HTMLElement | null = null;
  private lastStateRead = 0;

  // Home runtime state
  private homeView!: HomeView;
  private homeTimer: number | null = null;
  private nativeHistory: NativeHistoryEntry[] | null = null;
  private nativeHistoryError = false;
  private nativeHistorySeq = 0;

  // Code session runtime state
  private activeSessionId: string | null = null;
  private activeSession: ChatSessionSummary | null = null;
  private chatItemsBySeq = new Map<number, ChatStreamItem>();
  private chatHighestSeq = 0;
  private chatLiveText = "";
  private chatLiveThinking = "";
  private chatLiveTool = "";
  private chatApprovals: ApprovalRequest[] = [];
  /** The messages on screen, by item. */
  private chatNodes = new Map<string, { signature: string; node: HTMLElement }>();
  private chatNodesWorkspace: string | undefined;
  /** What the controls outside the conversation show of it. */
  private controlsSignature = "";
  private chatPollTimer: number | null = null;
  private chatPollInterval = 0;
  private chatPollRetry: PollRetry = { delay: 0, at: 0 };
  /** Chats and teams whose Resume was asked and not yet answered. */
  private resuming = new Set<string>();
  /** Changes whenever another chat is shown, so late replies for the previous one are dropped. */
  private chatViewId = 0;
  /** Changes on every request to go to another chat, so only the latest one wins. */
  private chatNavigation = 0;
  private chatPoll: { viewId: number; promise: Promise<void> } | null = null;
  private welcomeRecentsViewId: number | null = null;
  private expandedThinkingKeys = new Set<string>();
  /** Tool calls the user opened or closed; the others follow their default. */
  private expandedToolOutputKeys = new Map<string, boolean>();

  // Teamwork runtime state
  private activeRunId: string | null = null;
  private activeRun: TeamRunSummary | null = null;
  private teamMembers: TeamMember[] = [];
  private teamBoardBySeq = new Map<number, TeamBoardPost>();
  private teamHighestSeq = 0;
  private teamPollTimer: number | null = null;
  private teamPollInFlight = false;
  private teamPollRetry: PollRetry = { delay: 0, at: 0 };
  /** Agent whose details are open. */
  private openAgent: string | null = null;
  /** Who gets the next message: the whole team, or one agent. */
  private teamTarget = "team";
  private graphHidden = false;
  private graphSignature = "";
  private lastSourcesChecked: string[] = [];

  // Persistent DOM references
  private root!: HTMLElement;
  private tabButtons = new Map<ActiveTab, HTMLButtonElement>();
  private tabCodeDot!: HTMLElement;
  private tabTeamDot!: HTMLElement;
  private cliPillBtn!: HTMLButtonElement;
  private wsInput!: HTMLInputElement;
  private wsSaveBtn!: HTMLButtonElement;

  private controlBarEl!: HTMLElement;
  private modelGroupEl!: HTMLElement;
  private modelPickerWrapEl!: HTMLElement;
  private modeCycleBtn!: HTMLButtonElement;
  private modeMenu!: HTMLElement;
  private modeMenuItems: HTMLButtonElement[] = [];
  private modeMenuNote!: HTMLElement;
  private modeMenuMore!: HTMLElement;
  private modelTriggerBtn!: HTMLButtonElement;
  private modelTriggerLabel!: HTMLElement;
  private modelPopover!: HTMLElement;
  private modelTriggerEffort!: HTMLElement;
  private modelTriggerIcon!: HTMLElement;
  /** For the selected model, of either AI. */
  private effortSlider!: EffortSlider;
  /** For the agents that stay on Claude when a team's model is Gemini. */
  private claudeEffortSlider!: EffortSlider;
  private geminiHintEl!: HTMLElement;
  private economyCheckbox!: HTMLInputElement;
  private modelTriggerWarning!: HTMLElement;
  private quotaView!: QuotaView;
  private geminiSelect!: HTMLSelectElement;
  private geminiErrorEl!: HTMLElement;
  private geminiSignInBtn!: HTMLButtonElement;
  private geminiStatus: GeminiStatus | null = null;
  /** Why the last app_gemini call failed. */
  private geminiFailure = "";
  private geminiRequest: Promise<GeminiStatus> | null = null;
  private modelListEl!: HTMLElement;
  private modelRowsEl!: HTMLElement;
  private moreModelsBtn!: HTMLButtonElement;
  private moreModelsEl!: HTMLElement;
  private olderModelRowsEl!: HTMLElement;
  /** What the model list shows now, so that it is only redrawn when that changes. */
  private modelListSignature = "";
  private orchestratorOpen = false;
  private contextSelect!: HTMLSelectElement;
  private customModelQuickInput!: HTMLInputElement;
  private syncModelsBtnTop!: HTMLButtonElement;
  private syncModelsBtnPop!: HTMLButtonElement;
  private permButtons = new Map<PermissionMode, HTMLButtonElement>();

  // Views
  private viewEls = new Map<ActiveTab, HTMLElement>();

  // Code View refs
  private sessionTitleEl!: HTMLElement;
  private chatStreamEl!: HTMLElement;
  private composerDockEl!: HTMLElement;
  private composer!: Composer;
  private approvalCard!: ApprovalCard;
  private teamApprovalCard!: ApprovalCard;
  private historyPanel!: HistoryPanel;
  private chatResumeBar!: ResumeBar;
  private teamResumeBar!: ResumeBar;
  private chatRemoteLink!: HTMLButtonElement;
  private teamRemoteLink!: HTMLButtonElement;
  private agentRemoteLink!: HTMLButtonElement;
  private welcomeRecentsEl: HTMLElement | null = null;

  // Teamwork View refs
  private leadModelSelect!: HTMLSelectElement;
  private workerModelSelect!: HTMLSelectElement;
  private verifierModelSelect!: HTMLSelectElement;
  private parallelSelect!: HTMLSelectElement;
  private nativeTeamsCheckbox!: HTMLInputElement;
  private splitSimpleCheckbox!: HTMLInputElement;

  private teamTitleEl!: HTMLElement;
  private teamHeadEl!: HTMLElement;
  private teamStatusEl!: HTMLElement;
  private teamUsageEl!: HTMLElement;
  private comparisonEl!: HTMLDetailsElement;
  private comparisonSignature = "";
  private graphEl!: HTMLElement;
  private teamConversation!: TeamConversation;
  private agentPanel!: AgentPanel;
  private teamHistory!: HistoryPanel;
  private contextView!: ContextView;
  private teamDockEl!: HTMLElement;
  private teamTargetEl!: HTMLElement;
  private teamComposer!: Composer;
  private teamOptionsEl!: HTMLElement;
  private economyLabelEl!: HTMLElement;
  private economyTextEl!: HTMLElement;

  // Settings View refs
  private settingsScrollEl!: HTMLElement;
  private readonly updatesCard = new UpdatesCard();

  // Modal & Toasts refs
  private modalBackdropEl!: HTMLElement;
  private modalBodyEl!: HTMLElement;
  private toastStackEl!: HTMLElement;

  public async mount(mountEl: HTMLElement): Promise<void> {
    this.root = mountEl;
    this.buildShell();

    // Global click-outside handler for popovers
    document.addEventListener("click", (ev) => {
      // The path still has what the click itself removed from the page
      const path = ev.composedPath();
      const inside = (...parts: HTMLElement[]) => parts.some((part) => path.includes(part));
      if (
        this.modelPopoverOpen &&
        !inside(this.modelPopover, this.modelTriggerBtn, this.quotaView.element)
      ) {
        this.setModelPopoverOpen(false);
      }
      if (!inside(this.modeMenu, this.modeCycleBtn)) this.setModeMenuOpen(false);
    });
    // In the capture phase, so that Escape closes one thing at a time, from the top
    document.addEventListener(
      "keydown",
      (ev) => {
        if (ev.key !== "Escape") return;
        if (this.setupModalOpen) this.closeSetupModal();
        else if (this.quotaView.isOpen) this.quotaView.close(true);
        else if (this.modelPopoverOpen) {
          this.setModelPopoverOpen(false);
          this.modelTriggerBtn.focus();
        } else return;
        ev.preventDefault();
        ev.stopPropagation();
      },
      true
    );
    window.addEventListener("resize", () => {
      this.placeModelPopover();
      this.placeModeMenu();
    });

    this.renderAllStaticControls();
    this.renderChatStream(true);
    this.renderTeam(true);
    this.renderSettingsView();

    // Connect MCP App bridge (registers handlers BEFORE connect)
    const connected = await bridge.init({
      onToolInput: (args) => this.handleInitialToolInput(args),
      onToolResult: (payload) => this.handleInitialToolResult(payload),
      onToast: (msg) => this.showToast(msg),
    });

    if (connected) {
      window.addEventListener("focus", () => this.refreshCli());
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) this.refreshCli();
      });
      window.setInterval(() => void this.refreshState(), CLI_REFRESH_MS);
      // After sleep or a lost connection, what is on screen may be far behind
      window.addEventListener("focus", () => this.pollNow());
      window.addEventListener("online", () => this.pollNow());
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) this.pollNow();
      });
      const host = bridge.vscode;
      if (host) {
        host.onOpen = (target) => this.openTarget(target);
        host.onSignInFinished = (provider) => void this.checkSignIn(provider);
        host.onRemoteControlFinished = (sessionId) => this.reloadAfterRemoteControl(sessionId);
        host.onUpdateState = (state) => this.updatesCard.show(state);
        host.updates("get");
        host.onChanged = () => {
          void this.refreshAfterChange();
          if (this.activeTab === "home") void this.loadHomeHistory();
        };
        // The sessions are in the side bar, so the full panel has no Home of its own
        if (host.view === "panel") this.switchTab("code");
      }
      await this.fetchFullState();
      // The host may have asked for another tab meanwhile
      if (this.activeTab === "home") this.startHome();
      host?.ready();
    }
  }

  private handleInitialToolInput(args: Record<string, unknown>): void {
    const tabs: ActiveTab[] = ["teamwork", "settings", "code", "home"];
    const tab = tabs.find((t) => args.mode === t || args.tab === t);
    if (tab) this.switchTab(tab);

    if (typeof args.prompt === "string" && args.prompt.trim()) {
      // Show the input that receives the text
      if (!tab) this.switchTab("code");
      this.composer.setText(args.prompt);
    }
    if (typeof args.goal === "string" && args.goal.trim()) {
      this.openTeamGoal(args.goal);
    }
  }

  private handleInitialToolResult(payload: unknown): void {
    const hydrated = normalizeAppState(payload);
    if (hydrated) {
      this.applyBackendState(hydrated);
    }
  }

  private async fetchFullState(): Promise<void> {
    try {
      const raw = await bridge.callTool("app_get_state", {});
      const parsed = normalizeAppState(raw);
      if (parsed) {
        this.lastStateRead = Date.now();
        this.applyBackendState(parsed);
      }
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Could not load initial state."
      );
    }
  }

  private applyBackendState(next: BackendAppState): void {
    this.state = next;
    this.stateLoaded = true;

    this.renderAllStaticControls();
    this.renderChatChrome();
    if (!this.activeSessionId) {
      this.renderChatStream(false);
    }
    this.renderTeam(false);
    this.feedChatHistory();
    this.feedTeamHistory();
    this.renderSettingsView();
    if (this.setupModalOpen) {
      this.renderSetupModalContent();
    }
  }

  /* ========================================================================
     Home, and state that changes outside the panel
     ======================================================================== */
  /** Reads the lists and the CLI again, without touching the open chat or team. */
  private refreshState(): Promise<void> {
    if (!bridge.isConnected()) return Promise.resolve();
    this.stateRefresh ??= this.readState().finally(() => {
      this.stateRefresh = null;
    });
    return this.stateRefresh;
  }

  /** Another view changed something, which may be the settings. */
  private async refreshAfterChange(): Promise<void> {
    // A read that already started may have the values from before the change
    await this.stateRefresh;
    this.configStale = true;
    await this.refreshState();
  }

  private async readState(): Promise<void> {
    this.lastStateRead = Date.now();
    const readConfig = this.configStale;
    const configSeq = this.configSaveSeq;
    this.configStale = false;
    let next: BackendAppState | null;
    try {
      next = normalizeAppState(await bridge.callTool("app_get_state", {}));
    } catch {
      next = null;
    }
    if (!next) {
      // What is on screen stays; the next refresh tries again
      this.configStale ||= readConfig;
      return;
    }
    // A change made here meanwhile is newer, and its reply has all the settings
    if (readConfig && this.configSavesPending === 0 && configSeq === this.configSaveSeq) {
      this.applyConfig(next);
    }
    const cliChanged = JSON.stringify(next.cli) !== JSON.stringify(this.state.cli);
    this.state.sessions = next.sessions;
    this.state.teamRuns = next.teamRuns;
    this.state.cli = next.cli;
    this.state.planLimits = next.planLimits ?? this.state.planLimits;
    if (JSON.stringify(next.recentPrompts) !== JSON.stringify(this.state.recentPrompts)) {
      this.state.recentPrompts = next.recentPrompts;
      this.feedChatHistory();
      this.feedTeamHistory();
    }
    this.renderAllStaticControls();
    this.renderChatChrome();
    this.renderTeam(false);
    if (cliChanged) this.renderCliDetails();
  }

  private applyConfig({ config, models, lastModelsSync }: BackendAppState): void {
    const before = JSON.stringify([this.state.config, this.state.models, this.state.lastModelsSync]);
    if (JSON.stringify([config, models, lastModelsSync]) === before) return;
    Object.assign(this.state, { config, models, lastModelsSync });
    if (this.activeTab === "settings") this.renderSettingsView();
  }

  private refreshCli(): void {
    if (Date.now() - this.lastStateRead >= CLI_REFRESH_MIN_GAP_MS) void this.refreshState();
  }

  private renderCliDetails(): void {
    if (this.activeTab === "settings") this.renderSettingsView();
    if (this.setupModalOpen) this.renderSetupModalContent();
    // The welcome screens ask to sign in
    if (!this.activeSessionId) this.renderChatStream(false);
    this.renderTeam(false);
  }

  private startHome(): void {
    this.stopHome();
    void this.loadHomeHistory();
    this.homeTimer = window.setInterval(() => {
      // Keeps the relative times current even when nothing is fetched
      this.renderHome();
      const running =
        this.state.sessions.some((s) => s.status === "running") ||
        this.state.teamRuns.some((r) => isTeamStatusActive(r.status));
      if (running && !document.hidden) void this.refreshState();
    }, HOME_REFRESH_MS);
    this.renderHome();
  }

  private stopHome(): void {
    if (this.homeTimer === null) return;
    window.clearInterval(this.homeTimer);
    this.homeTimer = null;
  }

  private async loadHomeHistory(): Promise<void> {
    if (!bridge.isConnected()) return;
    const seq = ++this.nativeHistorySeq;
    try {
      const entries = await this.loadNativeHistory("");
      if (seq !== this.nativeHistorySeq) return;
      this.nativeHistory = entries;
      this.nativeHistoryError = false;
    } catch {
      if (seq !== this.nativeHistorySeq) return;
      this.nativeHistoryError = true;
    }
    this.renderHome();
  }

  private renderHome(): void {
    if (this.activeTab !== "home") return;
    this.homeView.update({
      sessions: this.state.sessions,
      teamRuns: this.state.teamRuns,
      native: this.nativeHistory,
      nativeError: this.nativeHistoryError,
    });
  }

  private buildHomeView(): HTMLElement {
    this.homeView = new HomeView({
      icon: createClaudeSparkSvg(20),
      isTeamActive: isTeamStatusActive,
      formatTime: formatRelativeTime,
      onOpenChat: (id) => this.openTarget({ kind: "chat", id }),
      onOpenNative: async (claudeSessionId) => {
        if (this.isSessionList()) return this.openTarget({ kind: "native", id: claudeSessionId });
        // Opening counts as one navigation; any other one means the user moved on
        const navigation = this.chatNavigation + 1;
        try {
          await this.openNativeConversation(claudeSessionId);
        } catch (err) {
          this.showToast(
            err instanceof Error ? err.message : "Could not open this conversation."
          );
          return;
        }
        if (this.chatNavigation !== navigation || this.activeTab !== "home") return;
        this.switchTab("code");
        this.composer.focus();
      },
      onOpenTeam: (id) => this.openTarget({ kind: "team", id }),
      onNewChat: () => this.openTarget({ kind: "new-chat" }),
      onNewTeam: () => this.openTarget({ kind: "new-team" }),
      cloud: {
        list: async () => {
          const res = await bridge.callTool<Partial<CloudList>>("app_cloud_list", {});
          return {
            sessions: Array.isArray(res.sessions) ? res.sessions : [],
            repository: res.repository ?? "",
            truncated: res.truncated === true,
          };
        },
        open: (id) => this.openCloudConversation(id),
        openUrl: (url) => void bridge.openExternalUrl(url),
      },
    });
    return this.homeView.element;
  }

  /** The menu of the side bar. It stays in place while the view below it changes. */
  private buildSideMenu(): HTMLElement {
    const tabs = el("nav", "cc-side-tabs");
    tabs.setAttribute("aria-label", "Side bar");
    const addTab = (tab: ActiveTab, label: string, icon: SVGSVGElement) => {
      const button = el("button", "cc-side-tab") as HTMLButtonElement;
      button.type = "button";
      button.append(icon, el("span", "", label));
      button.addEventListener("click", () => this.switchTab(tab));
      this.tabButtons.set(tab, button);
      tabs.append(button);
    };
    addTab("home", "History", createClockSvg(14));
    addTab("settings", "Settings", createSlidersSvg(14));

    const actions = el("div", "cc-side-actions");
    const addAction = (label: string, className: string, kind: "new-chat" | "new-team") => {
      const button = el("button", className, label) as HTMLButtonElement;
      button.type = "button";
      button.addEventListener("click", () => this.openTarget({ kind }));
      actions.append(button);
    };
    addAction("+ New chat", "cc-btn-primary", "new-chat");
    addAction("+ New team", "cc-btn-primary cc-home-secondary", "new-team");

    const menu = el("div", "cc-side-menu");
    menu.append(tabs, actions);
    return menu;
  }

  /** The side bar of the editor lists sessions, which open in the full panel, and has Settings. */
  private isSessionList(): boolean {
    return bridge.vscode?.view === "list";
  }

  private openTarget(target: OpenTarget): void {
    if (this.isSessionList()) {
      bridge.vscode!.openPanel(target);
      return;
    }
    switch (target.kind) {
      case "chat":
        this.switchTab("code");
        this.selectChatSession(target.id);
        this.composer.focus();
        return;
      case "native":
        this.switchTab("code");
        this.openNativeConversation(target.id)
          .then(() => this.composer.focus())
          .catch((err) =>
            this.showToast(err instanceof Error ? err.message : "Could not open this conversation.")
          );
        return;
      case "team":
        this.switchTab("teamwork");
        this.selectTeamRun(target.id);
        this.teamComposer.focus();
        return;
      case "new-chat":
        this.switchTab("code");
        this.startNewChatSession();
        this.composer.focus();
        return;
      case "new-team":
        this.openTeamGoal("");
        return;
    }
  }

  /* ========================================================================
     Persistent DOM Construction
     ======================================================================== */
  private buildShell(): void {
    this.root.textContent = "";

    // 1. Header
    const header = el("header", "cc-header");
    const headerTop = el("div", "cc-header-top");

    const brand = el("div", "cc-brand");
    const brandLogo = el("span", "cc-brand-logo");
    brandLogo.appendChild(createClaudeSparkSvg(15));
    const brandTitle = el("span", "cc-brand-title", "Claude Code");
    const brandSub = el("span", "cc-brand-sub", "+ Teamwork");
    brand.append(brandLogo, brandTitle, brandSub);

    const modeTabs = el("nav", "cc-mode-tabs");
    modeTabs.setAttribute("role", "tablist");

    const homeTabBtn = el("button", "cc-mode-tab", "Home") as HTMLButtonElement;
    homeTabBtn.type = "button";
    homeTabBtn.addEventListener("click", () => this.switchTab("home"));

    const codeTabBtn = el("button", "cc-mode-tab") as HTMLButtonElement;
    codeTabBtn.type = "button";
    codeTabBtn.append(document.createTextNode("Code"));
    this.tabCodeDot = el("span", "cc-tab-dot");
    this.tabCodeDot.style.display = "none";
    codeTabBtn.appendChild(this.tabCodeDot);
    codeTabBtn.addEventListener("click", () => this.switchTab("code"));

    const teamTabBtn = el("button", "cc-mode-tab") as HTMLButtonElement;
    teamTabBtn.type = "button";
    teamTabBtn.append(document.createTextNode("Teamwork"));
    this.tabTeamDot = el("span", "cc-tab-dot");
    this.tabTeamDot.style.display = "none";
    teamTabBtn.appendChild(this.tabTeamDot);
    teamTabBtn.addEventListener("click", () => this.switchTab("teamwork"));

    const settingsTabBtn = el(
      "button",
      "cc-mode-tab",
      "Settings / Models"
    ) as HTMLButtonElement;
    settingsTabBtn.type = "button";
    settingsTabBtn.addEventListener("click", () => this.switchTab("settings"));

    this.tabButtons.set("home", homeTabBtn);
    this.tabButtons.set("code", codeTabBtn);
    this.tabButtons.set("teamwork", teamTabBtn);
    this.tabButtons.set("settings", settingsTabBtn);
    modeTabs.append(codeTabBtn, teamTabBtn);
    // In the editor, the side bar has Home and Settings
    if (!bridge.vscode) {
      modeTabs.prepend(homeTabBtn);
      modeTabs.append(settingsTabBtn);
    }

    this.cliPillBtn = el("button", "cc-cli-pill") as HTMLButtonElement;
    this.cliPillBtn.type = "button";
    this.cliPillBtn.addEventListener("click", () => this.openSetupModal());

    headerTop.append(brand, modeTabs, this.cliPillBtn);

    // Sub-header Workspace Path Bar
    const headerSub = el("div", "cc-header-sub");
    const wsBar = el("div", "cc-ws-bar");
    const wsLabel = el("span", "cc-ws-label", "cwd:");
    this.wsInput = el("input", "cc-ws-input") as HTMLInputElement;
    this.wsInput.type = "text";
    this.wsInput.placeholder =
      "Workspace path (e.g. /Users/you/project or C:\\Users\\you\\project)";
    this.wsInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void this.saveWorkspacePath();
      }
    });

    this.wsSaveBtn = el("button", "cc-btn-xs", "Set Path") as HTMLButtonElement;
    this.wsSaveBtn.type = "button";
    this.wsSaveBtn.addEventListener("click", () => void this.saveWorkspacePath());

    wsBar.append(wsLabel, this.wsInput);
    headerSub.append(wsBar, this.wsSaveBtn);
    header.append(headerTop, headerSub);

    // 2. Dynamic Model Picker + Permission Bar
    this.controlBarEl = el("div", "cc-control-bar");
    this.modelGroupEl = el("div", "cc-model-group");
    this.modelPickerWrapEl = el("div", "cc-model-picker-wrap");

    this.modelTriggerBtn = el("button", "cc-model-trigger") as HTMLButtonElement;
    this.modelTriggerBtn.type = "button";
    this.modelTriggerIcon = el("span", "cc-ai-icon");
    this.modelTriggerLabel = el("span", "cc-model-trigger-label", "Model");
    const caret = el("span", "", "▾");
    this.modelTriggerEffort = el("span", "cc-model-trigger-effort");
    this.modelTriggerWarning = el("span", "cc-model-trigger-warning");
    this.modelTriggerWarning.setAttribute("role", "img");
    this.modelTriggerWarning.setAttribute("aria-label", "Little is left in your Claude plan");
    this.modelTriggerWarning.appendChild(createGaugeIcon(14));
    this.modelTriggerWarning.hidden = true;
    this.modelTriggerBtn.append(
      this.modelTriggerIcon,
      this.modelTriggerLabel,
      this.modelTriggerEffort,
      this.modelTriggerWarning,
      caret
    );
    this.modelTriggerBtn.setAttribute("aria-haspopup", "dialog");
    this.modelTriggerBtn.setAttribute("aria-expanded", "false");
    this.modelTriggerBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.setModeMenuOpen(false);
      this.setModelPopoverOpen(!this.modelPopoverOpen);
    });

    // Rich Model Popover
    this.modelPopover = el("div", "cc-model-popover is-hidden");
    const popHead = el("div", "cc-model-popover-head");
    this.syncModelsBtnPop = el("button", "cc-btn-xs", "↻") as HTMLButtonElement;
    this.syncModelsBtnPop.type = "button";
    this.syncModelsBtnPop.title = "Refresh the Claude and Gemini models";
    this.syncModelsBtnPop.setAttribute("aria-label", this.syncModelsBtnPop.title);
    this.syncModelsBtnPop.addEventListener("click", () => {
      void this.refreshModels();
      void this.loadGemini(true).catch(() => {});
    });
    popHead.append(el("span", "", "Model"), this.syncModelsBtnPop);
    this.buildModelList();

    // Scrolls as a whole on a short panel, so View Usage below it is never cut
    const popBody = el("div", "cc-model-popover-body");
    popBody.append(
      this.modelListEl,
      this.buildSpendingControls(),
      this.buildTeamOptions()
    );
    const usageBtn = el("button", "cc-usage-row") as HTMLButtonElement;
    usageBtn.type = "button";
    const usageArrow = el("span", "cc-usage-row-arrow", "›");
    usageArrow.setAttribute("aria-hidden", "true");
    usageBtn.append(createGaugeIcon(16), el("span", "", "View Usage"), usageArrow);
    this.quotaView = new QuotaView({
      button: usageBtn,
      getPlanLimits: () => this.state.planLimits,
      loadGemini: (refresh) => this.loadGemini(refresh),
      createGeminiButton: bridge.vscode ? () => this.createSignInButton("gemini") : undefined,
      loadPlan: (refresh) => this.loadPlanUsage(refresh),
      openUrl: (url) => void bridge.openExternalUrl(url),
      claudeProblem: () => {
        const { installed, authenticated } = this.state.cli;
        if (!this.stateLoaded || (installed && authenticated)) return null;
        return installed ? "signed-out" : "missing";
      },
      createClaudeButton: bridge.vscode ? () => this.createSignInButton("claude") : undefined,
      onToggle: () => this.placeUsagePanel(),
    });
    this.modelPopover.append(popHead, popBody, usageBtn);
    this.modelPickerWrapEl.append(this.modelTriggerBtn, this.modelPopover, this.quotaView.element);

    this.syncModelsBtnTop = el(
      "button",
      "cc-btn-xs",
      "↻ Sync New Models"
    ) as HTMLButtonElement;
    this.syncModelsBtnTop.type = "button";
    this.syncModelsBtnTop.title =
      "Discover newly released Claude models from CLI, Anthropic API & Live Catalog";
    this.syncModelsBtnTop.addEventListener("click", () => {
      void this.refreshModels();
    });

    this.modelGroupEl.append(this.modelPickerWrapEl, this.syncModelsBtnTop);

    // Permission Pills
    const permGroup = el("div", "cc-perm-pills");
    for (const p of PERMISSION_MODES) {
      const btn = el("button", "cc-perm-pill", p.label) as HTMLButtonElement;
      btn.type = "button";
      btn.dataset.perm = p.mode;
      btn.title = p.tip;
      btn.addEventListener("click", () => void this.setPermissionMode(p.mode));
      this.permButtons.set(p.mode, btn);
      permGroup.appendChild(btn);
    }

    this.controlBarEl.append(this.modelGroupEl, permGroup);

    // The same setting as one compact button, for the inputs
    this.modeCycleBtn = el("button", "cc-mode-cycle") as HTMLButtonElement;
    this.modeCycleBtn.type = "button";
    this.modeCycleBtn.setAttribute("aria-haspopup", "menu");
    this.modeCycleBtn.setAttribute("aria-expanded", "false");
    this.modeCycleBtn.addEventListener("click", () => {
      this.setModelPopoverOpen(false);
      this.setModeMenuOpen(this.modeMenu.classList.contains("is-hidden"));
    });
    this.modeCycleBtn.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
      ev.preventDefault();
      this.setModeMenuOpen(true);
    });
    this.buildModeMenu();

    // 3. Main Views Container
    const main = el("main", "cc-main");
    const homeView = this.buildHomeView();
    const codeView = this.buildCodeView();
    const teamView = this.buildTeamworkView();
    const settingsView = this.buildSettingsView();

    this.viewEls.set("home", homeView);
    this.viewEls.set("code", codeView);
    this.viewEls.set("teamwork", teamView);
    this.viewEls.set("settings", settingsView);

    main.append(homeView, codeView, teamView, settingsView);

    // 4. Setup Modal & Toast Stack
    this.modalBackdropEl = el("div", "cc-modal-backdrop is-hidden");
    this.modalBackdropEl.addEventListener("click", (ev) => {
      if (ev.target === this.modalBackdropEl) {
        this.closeSetupModal();
      }
    });
    this.modalBodyEl = el("div", "cc-modal");
    this.modalBodyEl.tabIndex = -1;
    this.modalBodyEl.setAttribute("role", "dialog");
    this.modalBodyEl.setAttribute("aria-modal", "true");
    this.modalBodyEl.setAttribute("aria-label", "Claude Code setup");
    this.modalBackdropEl.appendChild(this.modalBodyEl);

    this.toastStackEl = el("div", "cc-toast-stack");

    this.root.append(
      header,
      ...(this.isSessionList() ? [this.buildSideMenu()] : []),
      this.controlBarEl,
      main,
      this.modalBackdropEl,
      this.toastStackEl
    );
    this.showActiveTab();
  }

  private buildCodeView(): HTMLElement {
    const view = el("section", "cc-view cc-code-view");

    // Session Topbar
    const topbar = el("div", "cc-code-topbar");
    const historyBtn = el("button", "cc-btn-xs cc-history-btn") as HTMLButtonElement;
    historyBtn.type = "button";
    historyBtn.title = "Past conversations";
    historyBtn.setAttribute("aria-label", "Past conversations");
    historyBtn.append(
      createClockSvg(13),
      el("span", "cc-history-btn-label", "Past conversations")
    );
    historyBtn.addEventListener("click", () => this.openHistory());

    this.sessionTitleEl = el("span", "cc-session-current-title", "New chat");

    const newSessionBtn = el("button", "cc-btn-xs", "+ New") as HTMLButtonElement;
    newSessionBtn.type = "button";
    newSessionBtn.title = "Start a new chat";
    newSessionBtn.addEventListener("click", () => {
      this.startNewChatSession();
      this.composer.focus();
    });

    this.chatRemoteLink = this.createRemoteLink();
    topbar.append(historyBtn, this.sessionTitleEl, this.chatRemoteLink, newSessionBtn);

    // Past Conversations
    this.historyPanel = new HistoryPanel({
      loadNative: (query) => this.loadNativeHistory(query),
      onOpenPanel: (sessionId) => {
        this.selectChatSession(sessionId);
        this.composer.focus();
      },
      onOpenNative: (claudeSessionId) => this.openNativeConversation(claudeSessionId),
      onDelete: (sessionId) => void this.deleteChatSession(sessionId),
      onNew: () => {
        this.startNewChatSession();
        this.composer.focus();
      },
    });

    // Conversation Stream
    this.chatStreamEl = el("div", "cc-chat-stream");

    // Input
    this.composer = new Composer({
      placeholder: "Ask Claude to inspect, edit, or test files…",
      slashCommands: SLASH_COMMANDS,
      onSend: (payload) => this.sendChat(payload.text, payload.attachments),
      onStop: () => void this.stopActiveChat(),
      onSlashCommand: (cmd, remainder) => this.runSlashCommand(cmd, remainder),
      onCycleMode: () => this.cyclePermissionMode(),
      searchFiles: (query) =>
        // A continued chat may belong to another folder than the current workspace
        this.searchWorkspaceFiles(query, this.activeSession?.workspacePath),
      getWorkspacePath: () => this.chatWorkspacePath(),
      onToast: (message) => this.showToast(message),
      voice: (action) => this.callVoice(action),
    });
    this.composerDockEl = el("div", "cc-composer-dock");
    this.approvalCard = new ApprovalCard({
      scope: "chat",
      onReply: (id, decision) =>
        this.replyApproval({ sessionId: this.activeSessionId ?? undefined }, id, decision),
      onOpenFile: (p) => void bridge.openFileInSidePane(p, this.chatWorkspacePath()),
    });
    this.chatResumeBar = this.createResumeBar(() => void this.resumeChat());
    this.composerDockEl.append(this.approvalCard.element, this.chatResumeBar.element, this.composer.element);

    view.append(
      topbar,
      this.chatStreamEl,
      this.composerDockEl,
      this.historyPanel.element
    );
    return view;
  }

  /** Same layout as the Code tab, with the agents above the conversation and their details beside it. */
  private buildTeamworkView(): HTMLElement {
    const view = el("section", "cc-view cc-team-view is-hidden");

    const topbar = el("div", "cc-code-topbar");
    const historyBtn = el("button", "cc-btn-xs cc-history-btn") as HTMLButtonElement;
    historyBtn.type = "button";
    historyBtn.title = "Past teams";
    historyBtn.setAttribute("aria-label", "Past teams");
    historyBtn.append(createClockSvg(13), el("span", "cc-history-btn-label", "Past teams"));
    historyBtn.addEventListener("click", () => this.openTeamHistory());
    this.teamTitleEl = el("span", "cc-session-current-title", "New team");
    const newBtn = el("button", "cc-btn-xs", "+ New") as HTMLButtonElement;
    newBtn.type = "button";
    newBtn.title = "Start with a new team";
    newBtn.addEventListener("click", () => this.startNewTeam());
    const contextBtn = el("button", "cc-btn-xs cc-context-btn") as HTMLButtonElement;
    contextBtn.type = "button";
    contextBtn.title = "Shared context";
    contextBtn.setAttribute("aria-label", "Shared context");
    contextBtn.append(createContextIcon(13), el("span", "cc-context-btn-label", "Shared context"));
    contextBtn.addEventListener("click", () => this.contextView.open(contextBtn));
    topbar.append(historyBtn, this.teamTitleEl, contextBtn, newBtn);

    this.contextView = new ContextView({
      load: (workspacePath) => this.callTeamContext("get", workspacePath),
      clear: (workspacePath) => this.callTeamContext("clear", workspacePath),
      openFile: (file, workspacePath) => void bridge.openFileInSidePane(file, workspacePath),
      getWorkspacePath: () => this.teamWorkspacePath(),
      isTeamActive: () => this.activeRun !== null && isTeamStatusActive(this.activeRun.status),
      formatTime: formatRelativeTime,
    });

    this.teamHistory = new HistoryPanel({
      loadNative: async () => [],
      onOpenPanel: (runId) => {
        this.selectTeamRun(runId);
        this.teamComposer.focus();
      },
      onOpenNative: async () => {},
      onNew: () => this.startNewTeam(),
    });

    // Agents
    this.teamHeadEl = el("div", "cc-team-head is-hidden");
    const bar = el("div", "cc-team-bar");
    this.teamStatusEl = el("span", "cc-status-pill");
    this.teamUsageEl = el("span", "cc-usage-text");
    const graphBtn = el("button", "cc-btn-xs", "Hide agents") as HTMLButtonElement;
    graphBtn.type = "button";
    graphBtn.addEventListener("click", () => {
      this.graphHidden = !this.graphHidden;
      this.graphEl.classList.toggle("is-hidden", this.graphHidden);
      graphBtn.textContent = this.graphHidden ? "Show agents" : "Hide agents";
    });
    this.teamRemoteLink = this.createRemoteLink();
    bar.append(this.teamStatusEl, this.teamUsageEl, this.teamRemoteLink, graphBtn);
    this.graphEl = el("div", "cc-team-graph");
    this.comparisonEl = el("details", "cc-team-comparison is-hidden") as HTMLDetailsElement;
    this.teamHeadEl.append(bar, this.comparisonEl, this.graphEl);
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => this.renderTeamGraph()).observe(this.teamHeadEl);
    }

    this.teamConversation = new TeamConversation({
      markdown: () => this.chatMarkdown(this.teamWorkspacePath()),
      onOpenAgent: (name) => this.showAgent(name),
      onCopy: async (text) => {
        if (await copyTextSafe(text)) this.showToast("Copied response");
      },
      buildErrorCard: (text, title) => this.buildErrorCard(text, undefined, title),
      buildAttachments: buildMessageAttachments,
    });

    this.agentPanel = new AgentPanel({
      onMessage: (name) => {
        // On a narrow panel the details cover the input
        if (view.clientWidth < 820) this.showAgent(null);
        this.setTeamTarget(stripAt(name));
        this.teamComposer.focus();
      },
      onStop: (name) => void this.stopTeamRun(name),
      onOpenFile: (p) => void bridge.openFileInSidePane(p, this.teamWorkspacePath()),
      markdown: () => this.chatMarkdown(this.teamWorkspacePath()),
      onClose: () => this.showAgent(null),
      getModels: () => this.state.models,
    });
    this.agentRemoteLink = this.createRemoteLink();
    this.agentRemoteLink.classList.add("cc-agent-remote");
    // Under the name and the buttons
    this.agentPanel.element.insertBefore(this.agentRemoteLink, this.agentPanel.element.children[2] ?? null);

    this.teamComposer = new Composer({
      placeholder: TEAM_GOAL_PLACEHOLDER,
      slashCommands: TEAM_SLASH_COMMANDS,
      onSend: (payload) => this.sendToTeam(payload.text, payload.attachments),
      onStop: () => void this.stopTeamRun(),
      onSlashCommand: (cmd, remainder) => this.runTeamSlashCommand(cmd, remainder),
      onCycleMode: () => this.cyclePermissionMode(),
      searchFiles: (query) => this.searchWorkspaceFiles(query, this.teamWorkspacePath()),
      getWorkspacePath: () => this.teamWorkspacePath(),
      onToast: (message) => this.showToast(message),
      voice: (action) => this.callVoice(action),
    });
    this.teamTargetEl = el("div", "cc-team-target is-hidden");
    this.teamDockEl = el("div", "cc-composer-dock");
    this.teamApprovalCard = new ApprovalCard({
      scope: "team",
      onReply: (id, decision) =>
        this.replyApproval({ runId: this.activeRunId ?? undefined }, id, decision),
      onOpenFile: (p) => void bridge.openFileInSidePane(p, this.teamWorkspacePath()),
    });
    this.teamResumeBar = this.createResumeBar(() => void this.resumeTeam());
    this.teamDockEl.append(
      this.teamApprovalCard.element,
      this.teamResumeBar.element,
      this.teamTargetEl,
      this.teamComposer.element
    );

    const main = el("div", "cc-team-main");
    main.append(this.teamHeadEl, this.teamConversation.element, this.teamDockEl);
    const body = el("div", "cc-team-body");
    body.append(main, this.agentPanel.element);
    view.append(topbar, body, this.teamHistory.element, this.contextView.element);
    return view;
  }

  /** Models by role and number of workers: rarely changed, so folded in the model menu. */
  private buildTeamOptions(): HTMLElement {
    const field = (label: string, control: HTMLElement) => {
      const wrap = el("label", "cc-field");
      wrap.append(el("span", "", label), control);
      return wrap;
    };
    const modelSelect = (key: "leadModel" | "workerModel" | "verifierModel") => {
      const select = el("select", "cc-select") as HTMLSelectElement;
      select.addEventListener("change", () => {
        // In Efficiency mode the lead's model is in the trigger label and in the menu
        this.state.config[key] = select.value;
        if (key === "leadModel") this.renderAllStaticControls();
        void this.saveConfigPatch({ [key]: select.value });
      });
      return select;
    };
    this.leadModelSelect = modelSelect("leadModel");
    this.workerModelSelect = modelSelect("workerModel");
    this.verifierModelSelect = modelSelect("verifierModel");

    this.parallelSelect = el("select", "cc-select") as HTMLSelectElement;
    for (const n of [0, 2, 4, 6, 8, 12, 16, 24]) {
      const opt = document.createElement("option");
      opt.value = String(n);
      opt.textContent = n === 0 ? "Automatic" : `Up to ${n}`;
      this.parallelSelect.appendChild(opt);
    }
    this.parallelSelect.addEventListener("change", () => {
      void this.saveConfigPatch({ parallelWorkers: Number(this.parallelSelect.value) });
    });

    const grid = el("div", "cc-team-options-grid");
    grid.append(
      field("Lead", this.leadModelSelect),
      field("Workers", this.workerModelSelect),
      field("Verifier", this.verifierModelSelect),
      field("Workers at the same time", this.parallelSelect)
    );

    this.geminiSelect = el("select", "cc-select") as HTMLSelectElement;
    this.geminiSelect.addEventListener("change", () => {
      this.state.config.geminiWorkerModel = this.geminiSelect.value;
      void this.saveConfigPatch({ geminiWorkerModel: this.geminiSelect.value });
    });
    const gemini = el("div", "cc-field cc-gemini-field");
    this.geminiErrorEl = el("p", "cc-team-options-hint cc-gemini-error");
    this.geminiErrorEl.setAttribute("role", "status");
    this.geminiErrorEl.hidden = true;
    this.geminiSignInBtn = this.createSignInButton("gemini");
    this.geminiSignInBtn.hidden = true;
    gemini.append(
      field("Mix in Gemini workers", this.geminiSelect),
      el(
        "p",
        "cc-team-options-hint",
        "The lead gives some tasks to this model. To put every worker on Gemini, choose it in Workers. Uses your Google account through the Antigravity CLI (agy)."
      ),
      this.geminiErrorEl,
      this.geminiSignInBtn
    );

    const splitLabel = el("label", "cc-checkbox-label");
    splitLabel.title =
      "The lead gives simple, independent parts to their own workers on cheaper models, also with Efficiency mode off. Parts of the same feature stay together.";
    this.splitSimpleCheckbox = document.createElement("input");
    this.splitSimpleCheckbox.type = "checkbox";
    this.splitSimpleCheckbox.addEventListener("change", () => {
      this.state.config.splitSimple = this.splitSimpleCheckbox.checked;
      void this.saveConfigPatch({ splitSimple: this.splitSimpleCheckbox.checked });
    });
    splitLabel.append(
      this.splitSimpleCheckbox,
      document.createTextNode("Split simple tasks to cheaper models")
    );

    const nativeLabel = el("label", "cc-checkbox-label");
    this.nativeTeamsCheckbox = document.createElement("input");
    this.nativeTeamsCheckbox.type = "checkbox";
    this.nativeTeamsCheckbox.addEventListener("change", () => {
      void this.saveConfigPatch({ useNativeAgentTeams: this.nativeTeamsCheckbox.checked });
    });
    nativeLabel.append(
      this.nativeTeamsCheckbox,
      document.createTextNode("Claude's own agent teams inside each agent (experimental)")
    );

    const details = document.createElement("details");
    details.className = "cc-team-options";
    details.append(
      el("summary", "", "Team options"),
      el(
        "p",
        "cc-team-options-hint",
        "The lead decides how many workers the goal needs. To choose it yourself, write the number in the goal."
      ),
      grid,
      gemini,
      splitLabel,
      nativeLabel
    );
    details.addEventListener("toggle", () => {
      // The menu is short: the options take the place of the model list
      this.modelPopover.classList.toggle("shows-team-options", details.open);
      // Asked only when first needed; a failed request is tried again on the next opening
      if (details.open && !this.geminiStatus) void this.loadGemini(false).catch(() => {});
    });
    this.teamOptionsEl = details;
    return details;
  }

  /** Models and quota of the Antigravity CLI, shared by Team options and the quota panel. */
  private loadGemini(refresh: boolean): Promise<GeminiStatus> {
    if (!refresh && this.geminiRequest) return this.geminiRequest;
    this.geminiFailure = "";
    const request = bridge.callTool("app_gemini", refresh ? { refresh: true } : {}).then((raw) => {
      const status = normalizeGeminiStatus(raw);
      if (this.geminiRequest === request) {
        this.geminiStatus = status;
        this.geminiRequest = null;
        this.renderGeminiModels();
      }
      return status;
    });
    this.geminiRequest = request;
    request.catch((err) => {
      if (this.geminiRequest !== request) return;
      this.geminiRequest = null;
      this.geminiFailure = err instanceof Error ? err.message : "Could not reach Gemini.";
      this.renderGeminiModels();
    });
    this.renderGeminiModels();
    return request;
  }

  /** Everything that lists Gemini models. */
  private renderGeminiModels(): void {
    this.renderGeminiSelect();
    this.populateRoleModelSelects();
    this.renderSpendingControls();
    this.renderModelPopoverList();
    this.updateSignInButtons();
    if (this.setupModalOpen) this.renderSetupModalContent();
  }

  /** Why Gemini cannot be used now; empty when it can, or when nobody asked yet. */
  private geminiProblem(): string {
    const status = this.geminiStatus;
    if (this.geminiFailure) return this.geminiFailure;
    if (!status) return "";
    if (status.error) return status.error;
    if (!status.installed) return "The Antigravity CLI (agy) was not found.";
    return status.signedIn ? "" : "Sign in to the Antigravity CLI (agy) to use Gemini.";
  }

  /** Gemini needs an install or a sign-in, and a terminal of the editor can do it. */
  private canSetUpGemini(): boolean {
    const status = this.geminiStatus;
    return Boolean(bridge.vscode && status && !(status.installed && status.signedIn));
  }

  /** Every worker is on Gemini, so there is nothing left to mix. */
  private allWorkersGemini(): boolean {
    const { workerModel, defaultModel, teamEconomy } = this.state.config;
    return isGeminiModel(workerModel || (teamEconomy ? "" : defaultModel));
  }

  private renderGeminiSelect(): void {
    const select = this.geminiSelect;
    const value = this.state.config.geminiWorkerModel;
    const status = this.geminiStatus;
    const problem = this.geminiProblem();
    const all = this.allWorkersGemini();
    select.disabled = all;
    select.title = all ? "Every worker already runs on Gemini" : "";
    this.geminiErrorEl.textContent = problem;
    this.geminiErrorEl.hidden = !problem;
    this.geminiSignInBtn.hidden = !this.canSetUpGemini();
    if (document.activeElement === select) return;

    const options: Array<[string, string]> = [["", "Off"]];
    for (const m of status?.models ?? []) options.push([m.id, m.label]);
    // A saved model stays, even when the list does not have it
    if (value && !options.some(([id]) => id === value)) {
      options.push([value, shortModelName(value) || value]);
    }
    select.replaceChildren(
      ...options.map(([id, label]) => {
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = label;
        return opt;
      })
    );
    select.value = value;
  }

  private buildSettingsView(): HTMLElement {
    const view = el("section", "cc-view is-hidden");
    this.settingsScrollEl = el("div", "cc-settings-scroll");
    view.appendChild(this.settingsScrollEl);
    return view;
  }

  /* ========================================================================
     Tab & Control Bar Actions
     ======================================================================== */
  private switchTab(tab: ActiveTab): void {
    const previous = this.activeTab;
    this.activeTab = tab;
    if (tab !== previous) {
      this.composer.endDictation();
      this.teamComposer.endDictation();
    }
    this.showActiveTab();
    if (tab === "settings") {
      this.renderSettingsView();
    }
    if (tab !== "home") {
      this.stopHome();
    } else if (previous !== "home") {
      this.startHome();
      void this.refreshState();
    }
  }

  private showActiveTab(): void {
    const tab = this.activeTab;
    for (const [k, btn] of this.tabButtons.entries()) {
      btn.classList.toggle("is-active", k === tab);
      if (k === tab) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    }
    for (const [k, section] of this.viewEls.entries()) {
      section.classList.toggle("is-hidden", k !== tab);
    }
    this.placeModelControls(tab);
  }

  /** The model picker sits inside the input on the Code tab and in the control bar elsewhere. */
  private placeModelControls(tab: ActiveTab): void {
    const composer =
      tab === "code" ? this.composer : tab === "teamwork" ? this.teamComposer : null;
    this.setModelPopoverOpen(false);
    this.setModeMenuOpen(false);
    this.controlBarEl.classList.toggle("is-hidden", composer !== null || tab === "home");
    this.modelPopover.classList.toggle("is-upward", composer !== null);
    this.teamOptionsEl.classList.toggle("is-hidden", tab !== "teamwork");
    this.modelPopover.classList.toggle(
      "shows-team-options",
      tab === "teamwork" && (this.teamOptionsEl as HTMLDetailsElement).open
    );
    if (composer) {
      composer.controlsSlot.append(this.modelPickerWrapEl, this.modeCycleBtn);
      // Anchored to the whole input, so it can use the panel's width
      this.modelDockEl(tab).append(this.modelPopover, this.quotaView.element);
    } else {
      this.modelGroupEl.prepend(this.modelPickerWrapEl);
      this.modelPickerWrapEl.append(this.modelPopover, this.quotaView.element);
    }
    this.renderSpendingControls();
    this.populateRoleModelSelects();
  }

  private modelDockEl(tab: ActiveTab): HTMLElement {
    return tab === "teamwork" ? this.teamDockEl : this.composerDockEl;
  }

  private setModelPopoverOpen(open: boolean): void {
    this.modelPopoverOpen = open;
    this.quotaView.close(false);
    this.modelPopover.classList.toggle("is-hidden", !open);
    this.modelTriggerBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      this.setMoreModelsOpen(false);
      this.orchestratorOpen = false;
      this.renderModelPopoverList();
      this.placeModelPopover();
      // Starts the Antigravity CLI, so only now. A failed load is tried again on each opening.
      if (!this.geminiStatus || this.geminiStatus.error) {
        void this.loadGemini(false).catch(() => {});
      }
    }
  }

  /** It must fit between the input and the top of the view, or below the button in Settings. */
  private placeModelPopover(): void {
    if (!this.modelPopoverOpen) return;
    const upward = this.modelPopover.classList.contains("is-upward");
    const dock = this.modelDockEl(this.activeTab);
    const room = upward
      ? dock.getBoundingClientRect().top - dock.parentElement!.getBoundingClientRect().top
      : window.innerHeight - this.modelTriggerBtn.getBoundingClientRect().bottom;
    const height = `${Math.max(120, Math.min(460, room - 12))}px`;
    this.modelPopover.style.maxHeight = height;
    this.quotaView.element.style.maxHeight = height;
    this.placeUsagePanel();
  }

  /** Beside the menu when there is room, and otherwise over it, with a way back. */
  private placeUsagePanel(): void {
    const panel = this.quotaView.element;
    const upward = this.modelPopover.classList.contains("is-upward");
    const menu = this.modelPopover.getBoundingClientRect();
    const limit = (upward ? this.modelDockEl(this.activeTab) : this.root).getBoundingClientRect();
    const covers = limit.right - menu.right < USAGE_PANEL_WIDTH + 16;
    // What is covered must not take the focus
    this.modelPopover.inert = this.quotaView.isOpen && covers;
    if (!this.quotaView.isOpen) return;

    const parent = panel.parentElement!.getBoundingClientRect();
    panel.classList.toggle("is-over", covers);
    panel.style.left = `${(covers ? menu.left : menu.right + 6) - parent.left}px`;
    panel.style.width = `${covers ? menu.width : USAGE_PANEL_WIDTH}px`;
    panel.style.minHeight = covers ? `${menu.height}px` : "";
    panel.style.top = upward ? "" : `${menu.top - parent.top}px`;
    panel.style.bottom = upward ? `${parent.bottom - menu.bottom}px` : "";
  }

  private async saveWorkspacePath(): Promise<void> {
    const nextPath = this.wsInput.value.trim();
    await this.saveConfigPatch({ workspacePath: nextPath });
    // Past conversations belong to the workspace
    if (this.historyPanel.isOpen) {
      void this.historyPanel.refresh();
    }
    if (!this.activeSessionId) {
      this.welcomeRecentsViewId = null;
      this.renderChatStream(false);
    }
    if (this.activeTab === "home") void this.loadHomeHistory();
    this.contextView.refresh();
    this.showToast(
      nextPath ? `Workspace set to ${nextPath}` : "Cleared workspace path override"
    );
  }

  private async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.state.config.permissionMode = mode;
    this.renderPermissionPills();
    await this.saveConfigPatch({ permissionMode: mode });
  }

  private cyclePermissionMode(): void {
    const current = PERMISSION_MODES.findIndex(
      (p) => p.mode === this.state.config.permissionMode
    );
    const next = PERMISSION_MODES[(current + 1) % PERMISSION_MODES.length];
    void this.setPermissionMode(next.mode);
    this.showToast(`${next.label}: ${next.tip}`);
  }

  private async callVoice(action: VoiceAction): Promise<VoiceStatus> {
    const res = await bridge.callTool<Partial<VoiceStatus>>("app_voice", { action });
    const states: VoiceStatus["state"][] = ["idle", "starting", "listening", "done", "error"];
    const state = states.find((s) => s === res?.state) ?? "error";
    return {
      state,
      text: typeof res?.text === "string" ? res.text : "",
      error: typeof res?.error === "string" ? res.error : undefined,
    };
  }

  /** The permission modes with what each may do, opened from the button in the inputs. */
  private buildModeMenu(): void {
    const menu = el("div", "cc-mode-menu is-hidden");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Permission mode");
    const head = el("div", "cc-mode-menu-head");
    head.setAttribute("role", "presentation");
    const keys = el("span", "cc-mode-menu-keys");
    keys.append(el("kbd", "", "Shift"), el("kbd", "", "Tab"), "to switch");
    head.append(el("span", "", "Mode"), keys);
    menu.appendChild(head);
    this.modeMenuItems = PERMISSION_MODES.map((p) => {
      const item = el("button", "cc-mode-item") as HTMLButtonElement;
      item.type = "button";
      item.tabIndex = -1;
      item.dataset.perm = p.mode;
      item.setAttribute("role", "menuitemradio");
      const mark = el("span", "cc-mode-item-mark", "✓");
      mark.setAttribute("aria-hidden", "true");
      const text = el("span", "cc-mode-item-text");
      text.append(el("span", "cc-mode-item-name", p.label), el("span", "cc-mode-item-tip", p.tip));
      item.append(createModeIcon(p.icon), text, mark);
      item.addEventListener("click", () => {
        this.setModeMenuOpen(false, true);
        void this.setPermissionMode(p.mode);
      });
      menu.appendChild(item);
      return item;
    });
    this.modeMenuNote = el("div", "cc-mode-menu-note", "The verifier follows this mode too: in Edit, it asks before running a command.");
    this.modeMenuNote.setAttribute("role", "note");
    menu.appendChild(this.modeMenuNote);
    // Stays at the bottom while part of the menu is hidden below it
    this.modeMenuMore = el("div", "cc-mode-menu-more", "▾ Scroll for more");
    this.modeMenuMore.setAttribute("aria-hidden", "true");
    menu.appendChild(this.modeMenuMore);
    menu.addEventListener("scroll", () => this.updateModeMenuMore());

    menu.addEventListener("keydown", (ev) => {
      const items = this.modeMenuItems;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next: Record<string, number> = {
        ArrowDown: current + 1,
        ArrowUp: current - 1,
        Home: 0,
        End: items.length - 1,
      };
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        this.setModeMenuOpen(false, true);
      } else if (ev.key === "Tab") {
        this.setModeMenuOpen(false, true);
      } else if (ev.key in next) {
        ev.preventDefault();
        items[(next[ev.key] + items.length) % items.length].focus();
      }
    });
    this.modeMenu = menu;
  }

  private setModeMenuOpen(open: boolean, refocus = false): void {
    if (!this.modeMenu) return;
    const wasOpen = !this.modeMenu.classList.contains("is-hidden");
    this.modeMenu.classList.toggle("is-hidden", !open);
    this.modeCycleBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      // Inside the input of the open tab; its place on the window comes from the button
      this.modelDockEl(this.activeTab).appendChild(this.modeMenu);
      this.modeMenuNote.classList.toggle("is-hidden", this.activeTab !== "teamwork");
      this.placeModeMenu();
      this.modeMenuItems
        .find((item) => item.dataset.perm === this.state.config.permissionMode)
        ?.focus();
    } else if (wasOpen && refocus) {
      this.modeCycleBtn.focus();
    }
  }

  /**
   * Just above its button and aligned to its right side, but always inside the window.
   * Fixed, because the view would cut it: over the header there is room for every mode,
   * even on a short panel.
   */
  private placeModeMenu(): void {
    if (this.modeMenu.classList.contains("is-hidden")) return;
    const button = this.modeCycleBtn.getBoundingClientRect();
    const room = document.documentElement.clientWidth;
    const width = Math.min(370, room - 20);
    const left = Math.min(Math.max(10, button.right - width), room - width - 10);
    const { style } = this.modeMenu;
    style.left = `${left}px`;
    style.width = `${width}px`;
    style.bottom = `${window.innerHeight - button.top + 6}px`;
    style.maxHeight = `${Math.max(0, button.top - 16)}px`;
    this.updateModeMenuMore();
  }

  private updateModeMenuMore(): void {
    const menu = this.modeMenu;
    this.modeMenuMore.hidden = true;
    this.modeMenuMore.hidden = menu.scrollHeight - menu.scrollTop - menu.clientHeight < 4;
  }

  private async selectDefaultModel(modelId: string): Promise<void> {
    const patch = this.modelPickPatch(modelId);
    // In a team, Gemini can only do the workers' part, so an older choice for them must not win
    if (this.activeTab === "teamwork" && isGeminiModel(modelId)) patch.workerModel = "";
    Object.assign(this.state.config, patch);
    this.renderAllStaticControls();
    await this.saveConfigPatch(patch);
  }

  /** Chats and teams have an Efficiency mode each; this is the one of the open tab. */
  private get economy(): boolean {
    const { economy, teamEconomy } = this.state.config;
    return this.activeTab === "teamwork" ? teamEconomy : economy;
  }

  private economyPatch(on: boolean): SaveConfigPayload {
    return this.activeTab === "teamwork" ? { teamEconomy: on } : { economy: on };
  }

  /** Efficiency mode stays on with a Claude model, its new ceiling. Gemini turns it off. */
  private modelPickPatch(modelId: string): SaveConfigPayload {
    const patch: SaveConfigPayload = { defaultModel: modelId };
    if (isGeminiModel(modelId)) Object.assign(patch, this.economyPatch(false));
    // The team's ceiling is the lead's model, which must not win over this pick
    else if (this.economy && this.activeTab === "teamwork") patch.leadModel = "";
    return patch;
  }

  /** The strongest model of Efficiency mode. Its ID is empty while the list is not loaded. */
  private efficiencyCeiling(): { id: string; label: string; family: string } {
    const { leadModel, defaultModel } = this.state.config;
    const chosen = (this.activeTab === "teamwork" && leadModel) || defaultModel;
    const model = !chosen || chosen === "default" || isGeminiModel(chosen) ? "opus" : chosen;
    const alias = EVERGREEN_ALIAS_IDS.has(model);
    const family = alias ? /^[a-z]*/i.exec(model)![0].toLowerCase() : claudeFamily(model);
    const versions = this.modelVersions();
    return {
      id: alias ? (versions.find((m) => claudeFamily(m.id) === family)?.id ?? "") : model,
      label: alias ? agentModelName({ model: family }, versions) : this.modelLabel(model),
      family,
    };
  }

  /** The Claude models the lead can pick: the newest of each family up to the ceiling. */
  private efficiencyModels(): ClaudeModelInfo[] {
    const ceiling = this.efficiencyCeiling();
    const versions = this.modelVersions();
    const families = ["haiku", "sonnet", "opus"];
    const top = families.indexOf(ceiling.family);
    const models = families
      .slice(0, top < 0 ? families.length : top + 1)
      .flatMap((family) => versions.find((m) => claudeFamily(m.id) === family) ?? []);
    const exact = versions.find((m) => m.id === ceiling.id);
    if (exact && !models.includes(exact)) models.push(exact);
    return models;
  }

  /** Effort slider and Efficiency mode, at the bottom of the model menu. */
  private buildSpendingControls(): HTMLElement {
    const box = el("div", "cc-spending");

    this.effortSlider = this.createEffortSlider((index) => {
      const variants = this.selectedGeminiGroup()?.variants;
      return variants ? { defaultModel: variants[index].id } : { effort: EFFORTS[index].id };
    });
    this.claudeEffortSlider = this.createEffortSlider((index) => ({ effort: EFFORTS[index].id }));
    this.geminiHintEl = el("p", "cc-team-options-hint");

    const contextRow = el("label", "cc-effort-row");
    contextRow.title =
      "Claude summarizes the conversation when it gets near this size. A smaller size spends fewer tokens. It is never more than the model allows.";
    this.contextSelect = el("select", "cc-select") as HTMLSelectElement;
    for (const { id, label } of CONTEXT_SIZES) this.contextSelect.append(new Option(label, id));
    this.contextSelect.addEventListener("change", () => {
      this.state.config.contextWindow = this.contextSelect.value;
      void this.saveConfigPatch({ contextWindow: this.contextSelect.value });
    });
    contextRow.append(el("span", "", "Context window"), this.contextSelect);

    box.append(
      this.effortSlider.row,
      this.claudeEffortSlider.row,
      this.geminiHintEl,
      contextRow,
      this.buildEconomyToggle()
    );
    return box;
  }

  /** `patchFor` gives the setting of a level. It is shown while dragging and saved at the end. */
  private createEffortSlider(patchFor: (index: number) => SaveConfigPayload): EffortSlider {
    const row = el("label", "cc-effort-row");
    const label = el("span", "cc-effort-label");
    const input = document.createElement("input");
    input.type = "range";
    input.className = "cc-effort-slider";
    input.min = "0";
    input.step = "1";
    input.addEventListener("input", () => {
      Object.assign(this.state.config, patchFor(Number(input.value)));
      this.renderSpendingControls();
      this.renderModelPopoverList();
    });
    input.addEventListener("change", () => {
      void this.saveConfigPatch(patchFor(Number(input.value)));
    });
    const dots = el("span", "cc-effort-dots");
    dots.setAttribute("aria-hidden", "true");
    const track = el("span", "cc-effort-track");
    track.append(dots, input);
    row.append(label, track);
    return { row, label, input, dots };
  }

  private setEffortSlider(
    { label, input, dots }: EffortSlider,
    view: { label: string; levels: string[]; index: number; title: string; disabled?: boolean }
  ): void {
    const last = view.levels.length - 1;
    label.textContent = view.label;
    // Before the value, which the browser keeps within the limits
    input.max = String(last);
    input.value = String(view.index);
    input.disabled = Boolean(view.disabled);
    input.title = view.title;
    input.setAttribute("aria-valuetext", view.levels[view.index]);
    if (dots.childElementCount === view.levels.length) return;
    dots.replaceChildren(
      ...view.levels.map((_, i) => {
        const dot = el("span");
        dot.style.left = `${last > 0 ? (i / last) * 100 : 0}%`;
        return dot;
      })
    );
  }

  /** The group of the selected Gemini model, when Gemini is in use and its list has the model. */
  private selectedGeminiGroup(): GeminiModelGroup | undefined {
    const { defaultModel } = this.state.config;
    if (this.economy || !isGeminiModel(defaultModel)) return undefined;
    return groupGeminiModels(this.geminiStatus?.models ?? []).find((group) =>
      group.variants.some((v) => v.id === defaultModel)
    );
  }

  /** "Gemini Neon", or empty while the list, which has the name, is not loaded. */
  private orchestratorLead(): string {
    const { defaultModel } = this.state.config;
    const variant = this.selectedGeminiGroup()?.variants.find((v) => v.id === defaultModel);
    return variant?.name ? `Gemini ${variant.name}` : "";
  }

  /** The levels are those of the selected Gemini model, which has the effort in its ID. */
  private renderGeminiEffort(): void {
    const { defaultModel } = this.state.config;
    const variants = this.selectedGeminiGroup()?.variants ?? [];
    const effort = splitGeminiName(defaultModel).effort;
    if (variants.length > 1) {
      const index = variants.findIndex((v) => v.id === defaultModel);
      const levels = variants.map((v) => v.name || "Default");
      this.setEffortSlider(this.effortSlider, {
        label: `Effort (${levels[index]})`,
        levels,
        index,
        title: "Higher effort thinks more and uses more of the Gemini quota",
      });
      return;
    }
    const problem = this.geminiProblem();
    let label = effort ? `Effort (${effort})` : "Effort (set by the model)";
    let title = problem || "Loading the Gemini models…";
    if (variants.length === 1) {
      label = effort ? `Effort (${effort} only)` : label;
      title = "This model has only one effort level";
    } else if (this.geminiStatus && !problem) {
      label = "Effort (model not in the list)";
      title = "Gemini no longer lists this model. Choose another one to set the effort.";
    }
    this.setEffortSlider(this.effortSlider, {
      label,
      levels: [effort || "Set by the model"],
      index: 0,
      title,
      disabled: true,
    });
  }

  private buildEconomyToggle(): HTMLElement {
    const label = el("label", "cc-checkbox-label");
    label.title =
      "Also starts Claude without connectors (MCP) and skills, which cuts most of the fixed tokens of each call.";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.addEventListener("change", () => {
      const patch = this.economyPatch(checkbox.checked);
      Object.assign(this.state.config, patch);
      this.renderAllStaticControls();
      void this.saveConfigPatch(patch);
    });
    this.economyCheckbox = checkbox;
    this.economyTextEl = el("span");
    label.append(checkbox, this.economyTextEl);
    this.economyLabelEl = label;
    return label;
  }

  private renderSpendingControls(): void {
    const { effort } = this.state.config;
    const { economy } = this;
    const index = Math.max(0, EFFORTS.findIndex((e) => e.id === effort));
    const name = economy && index === 0 ? "Automatic" : EFFORTS[index].label;
    const gemini = !economy && isGeminiModel(this.state.config.defaultModel);
    const orchestrator = gemini && isOrchestrator(this.state.config.defaultModel);
    const lead = orchestrator ? this.orchestratorLead() : "";
    const team = this.activeTab === "teamwork";
    const claudeEffort = {
      levels: EFFORTS.map((e, i) => (i === index ? name : e.label)),
      index,
      title: "Higher effort thinks more and spends more tokens",
    };
    if (orchestrator) {
      // agy refuses `--effort` for it, so the row only says why there is nothing to choose
      this.setEffortSlider(this.effortSlider, {
        label: "Orchestrator effort (set by Google)",
        levels: ["Set by Google"],
        index: 0,
        title: "The Antigravity CLI does not let you choose the effort of the Orchestrator",
        disabled: true,
      });
    } else if (gemini) this.renderGeminiEffort();
    else if (economy && team) {
      // In a team with Efficiency mode this is the lead's effort, which also limits the others
      this.setEffortSlider(this.effortSlider, {
        ...claudeEffort,
        label: `Lead effort (${name})`,
        title:
          "The effort of the lead (Automatic means Medium). Agents on the lead's model use this effort or lower; cheaper models can go up to High, or the lead's effort if higher.",
      });
    } else this.setEffortSlider(this.effortSlider, { label: `Effort (${name})`, ...claudeEffort });
    // In a team, Gemini only does the workers' part
    this.claudeEffortSlider.row.hidden = !gemini || !team;
    this.setEffortSlider(this.claudeEffortSlider, {
      label: `Claude lead and verifier effort (${name})`,
      ...claudeEffort,
    });
    this.geminiHintEl.hidden = !gemini;
    this.geminiHintEl.textContent = team
      ? "Gemini does the work of every worker. The lead and the verifier stay on Claude."
      : `${
          orchestrator
            ? `${lead || "The main AI"} leads and decides which AI does each part. `
            : ""
        }Uses your Google account and its Gemini quota, not your Claude plan.`;
    this.contextSelect.value = this.state.config.contextWindow;
    // In a team it still counts for the Claude agents
    this.contextSelect.disabled = gemini && !team;
    this.economyCheckbox.checked = economy;
    // It only chooses between Claude models, so it says nothing to a chat with Gemini
    this.economyLabelEl.hidden = gemini && !team;
    const ceiling = this.efficiencyCeiling();
    const economyText = !team
      ? ceiling.family === "haiku"
        ? `Efficiency mode: ${ceiling.label} answers everything, with fewer tools loaded.`
        : `Efficiency mode: ${ceiling.label} reads each message first and chooses the model and effort for it. Yours are the highest it can use. You see it when they are lowered.`
      : ceiling.family === "haiku"
        ? `Efficiency mode: every agent of the team uses ${ceiling.label}, at the lead's effort or lower.`
        : `Efficiency mode: ${ceiling.label} leads the team and is the strongest model it uses. The lead gives simpler tasks to cheaper models, and can also use one itself for a very simple request. Its model runs at its effort or lower; cheaper ones up to High, or its effort if higher.`;
    this.economyTextEl.textContent = economyText;
    // The workers can still go to Gemini
    const { teamEconomy } = this.state.config;
    this.verifierModelSelect.disabled = teamEconomy;
    this.verifierModelSelect.title = teamEconomy ? "Chosen by Efficiency mode" : "";

    const claudeSuffix = index > 0 ? ` · ${EFFORTS[index].label}` : "";
    const split = splitGeminiName(this.state.config.defaultModel);
    const model = orchestrator
      ? "Orchestrator"
      : gemini
        ? split.name
        : this.modelLabel(this.state.config.defaultModel) || "Model";
    const geminiDetail = orchestrator ? lead : split.effort;
    const effortSuffix = !gemini ? claudeSuffix : geminiDetail ? ` · ${geminiDetail}` : "";
    const provider: AiIcon = orchestrator ? "orchestrator" : gemini ? "gemini" : "claude";
    if (this.modelTriggerIcon.dataset.provider !== provider) {
      this.modelTriggerIcon.dataset.provider = provider;
      this.modelTriggerIcon.replaceChildren(createAiIcon(provider, 13));
    }
    const ceilingEffort = index > 0 ? ` - ${EFFORTS[index].label}` : "";
    const triggerLabel = economy ? `Efficiency (${ceiling.label}${ceilingEffort})` : model;
    this.modelTriggerLabel.textContent = triggerLabel;
    this.modelTriggerBtn.classList.toggle("is-efficiency", economy);
    // Efficiency mode has the effort inside the parentheses
    this.modelTriggerEffort.textContent = economy ? "" : effortSuffix;
    const plan = describePlan(this.state.planLimits);
    this.modelTriggerWarning.hidden = !plan.low;
    const title = economy
      ? `${triggerLabel}\n${economyText}`
      : gemini && team
        ? `Workers: ${model}${effortSuffix}. The lead and the verifier use Claude${claudeSuffix}`
        : `Model: ${model}${effortSuffix}`;
    this.modelTriggerBtn.title = plan.low ? `${title}\n\n${plan.tooltip}` : title;
  }

  /** The models offered to the user: real versions, without the aliases. */
  private modelVersions(): ClaudeModelInfo[] {
    return this.state.models.filter(
      (m) => m.source !== "alias" && !EVERGREEN_ALIAS_IDS.has(m.id)
    );
  }

  /** Empty for an alias, which is never shown. */
  private modelLabel(id: string): string {
    const version = this.modelVersions().find((m) => m.id === id);
    if (isGeminiModel(id)) return shortModelName(id);
    return version?.label ?? (EVERGREEN_ALIAS_IDS.has(id) ? "" : id);
  }

  private async addCustomModelFromQuickInput(): Promise<void> {
    const customId = this.customModelQuickInput.value.trim();
    if (!customId) return;
    this.customModelQuickInput.value = "";
    await this.saveConfigPatch({ customModelId: customId, ...this.modelPickPatch(customId) });
    this.showToast(`Added custom model: ${customId}`);
  }

  private async saveConfigPatch(patch: SaveConfigPayload): Promise<void> {
    const seq = ++this.configSaveSeq;
    this.configSavesPending++;
    try {
      const res = await bridge.callTool<{
        config?: unknown;
        models?: unknown[];
      }>("app_save_config", patch as Record<string, unknown>);
      // A newer change is on its way: its reply has the final values
      if (res.config && seq === this.configSaveSeq) {
        this.state.config = normalizeConfig(res.config);
      }
      if (Array.isArray(res.models)) {
        const nextModels: ClaudeModelInfo[] = [];
        for (const m of res.models) {
          const nm = normalizeModel(m);
          if (nm) nextModels.push(nm);
        }
        if (nextModels.length > 0) {
          this.state.models = nextModels;
        }
      }
      this.renderAllStaticControls();
      if (this.activeTab === "settings") {
        this.renderSettingsView();
      }
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Failed to save configuration."
      );
    } finally {
      this.configSavesPending--;
    }
  }

  private async refreshModels(): Promise<void> {
    if (this.syncingModels) return;
    this.syncingModels = true;
    this.syncModelsBtnTop.disabled = true;
    this.syncModelsBtnPop.disabled = true;
    this.syncModelsBtnTop.textContent = "↻ Syncing…";

    try {
      const res = await bridge.callTool<{
        models?: unknown[];
        lastModelsSync?: string | number | null;
        sourcesChecked?: string[];
      }>("app_refresh_models", {});

      if (Array.isArray(res.models)) {
        const list: ClaudeModelInfo[] = [];
        for (const m of res.models) {
          const nm = normalizeModel(m);
          if (nm) list.push(nm);
        }
        if (list.length > 0) {
          this.state.models = list;
        }
      }
      if (res.lastModelsSync !== undefined) {
        this.state.lastModelsSync = res.lastModelsSync;
      }
      if (Array.isArray(res.sourcesChecked)) {
        this.lastSourcesChecked = res.sourcesChecked.filter(
          (s): s is string => typeof s === "string"
        );
      }

      const versions = this.modelVersions();
      const newCount = versions.filter((m) => m.isNew).length;
      this.showToast(
        newCount > 0
          ? `Synced ${versions.length} Claude models (${newCount} NEW!)`
          : `Synced ${versions.length} Claude models`
      );
      this.renderAllStaticControls();
      if (this.activeTab === "settings") {
        this.renderSettingsView();
      }
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Model sync failed."
      );
    } finally {
      this.syncingModels = false;
      this.syncModelsBtnTop.disabled = false;
      this.syncModelsBtnPop.disabled = false;
      this.syncModelsBtnTop.textContent = "↻ Sync New Models";
    }
  }

  /* ========================================================================
     Rendering Static Header / Model Picker / Permission Controls
     ======================================================================== */
  /** The polls run several times a second, and most change nothing outside the conversation. */
  private renderControlsIfChanged(): void {
    const signature = JSON.stringify([
      this.state.planLimits,
      this.activeSession?.id,
      this.activeSession?.status,
      this.activeRun?.id,
      this.activeRun?.status,
    ]);
    if (signature === this.controlsSignature) return;
    this.controlsSignature = signature;
    this.renderAllStaticControls();
  }

  private renderAllStaticControls(): void {
    // CLI Pill
    const { cli, config } = this.state;
    this.cliPillBtn.textContent = "";
    const dot = el("span", "cc-status-dot");

    let labelText: string;
    if (cli.installed && cli.authenticated) {
      this.cliPillBtn.className = "cc-cli-pill is-ok";
      dot.classList.add("ok");
      const ver = cli.version ? ` ${formatVersionShort(cli.version)}` : " connected";
      labelText = `Claude CLI${ver}`;
    } else if (cli.installed) {
      this.cliPillBtn.className = "cc-cli-pill is-warn";
      dot.classList.add("warn");
      labelText = "Claude CLI Login Needed";
    } else {
      this.cliPillBtn.className = "cc-cli-pill is-warn";
      dot.classList.add("warn");
      labelText = "⚠ Setup Claude CLI";
    }
    this.cliPillBtn.append(dot, document.createTextNode(labelText));
    this.cliPillBtn.title = !cli.installed
      ? "The terminal version of Claude Code (CLI) was not detected. It is separate from the editor extension. Click to install it."
      : cli.authenticated
        ? "Version of the installed Claude CLI. Click to open setup and update."
        : "Claude is not signed in. Click to sign in.";

    this.updateSignInButtons();

    // Workspace input (avoid overwriting while user is actively typing)
    if (document.activeElement !== this.wsInput) {
      this.wsInput.value = config.workspacePath || "";
    }

    // Active Model Trigger
    this.renderSpendingControls();
    this.renderModelPopoverList();
    this.quotaView.renderPlan();

    this.renderPermissionPills();
    this.populateRoleModelSelects();
    this.renderGeminiSelect();
    this.parallelSelect.value = String(config.parallelWorkers);
    this.nativeTeamsCheckbox.checked = Boolean(config.useNativeAgentTeams);
    this.splitSimpleCheckbox.checked = config.splitSimple;

    // Tab running dots
    const isChatRunning = this.activeSession?.status === "running";
    this.tabCodeDot.style.display = isChatRunning ? "inline-block" : "none";

    const isTeamRunning = this.activeRun
      ? isTeamStatusActive(this.activeRun.status)
      : false;
    this.tabTeamDot.style.display = isTeamRunning ? "inline-block" : "none";

    this.renderHome();
  }

  private renderPermissionPills(): void {
    const active = this.state.config.permissionMode;
    for (const [mode, btn] of this.permButtons.entries()) {
      btn.classList.toggle("is-active", mode === active);
    }

    const info =
      PERMISSION_MODES.find((p) => p.mode === active) ??
      PERMISSION_MODES.find((p) => p.mode === "edit")!;
    this.modeCycleBtn.dataset.perm = info.mode;
    this.modeCycleBtn.replaceChildren(createModeIcon(info.icon), info.shortLabel);
    this.modeCycleBtn.title = `${info.label}: ${info.tip} Click to choose, or press Shift+Tab.`;
    this.modeCycleBtn.setAttribute("aria-label", `Permission mode: ${info.label}`);
    for (const item of this.modeMenuItems) {
      item.setAttribute("aria-checked", String(item.dataset.perm === info.mode));
    }
  }

  private buildModelList(): void {
    this.modelRowsEl = el("div");
    this.olderModelRowsEl = el("div");

    const customBar = el("div", "cc-model-custom-bar");
    this.customModelQuickInput = el("input", "cc-input-sm") as HTMLInputElement;
    this.customModelQuickInput.type = "text";
    this.customModelQuickInput.placeholder = "Custom model ID (e.g. claude-sonnet-5-0)";
    this.customModelQuickInput.setAttribute("aria-label", "Custom model ID");
    this.customModelQuickInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void this.addCustomModelFromQuickInput();
      }
    });
    const customAddBtn = el("button", "cc-btn-xs", "+ Add") as HTMLButtonElement;
    customAddBtn.type = "button";
    customAddBtn.addEventListener("click", () => {
      void this.addCustomModelFromQuickInput();
    });
    customBar.append(this.customModelQuickInput, customAddBtn);

    this.moreModelsEl = el("div");
    this.moreModelsEl.append(this.olderModelRowsEl, customBar);
    const arrow = el("span", "cc-model-more-arrow", "›");
    arrow.setAttribute("aria-hidden", "true");
    this.moreModelsBtn = el("button", "cc-model-option cc-model-more") as HTMLButtonElement;
    this.moreModelsBtn.type = "button";
    this.moreModelsBtn.append(el("span", "", "More models"), arrow);
    this.moreModelsBtn.addEventListener("click", () =>
      this.setMoreModelsOpen(this.moreModelsEl.hidden)
    );
    this.setMoreModelsOpen(false);

    this.modelListEl = el("div", "cc-model-list");
    this.modelListEl.append(this.modelRowsEl, this.moreModelsBtn, this.moreModelsEl);
  }

  private setMoreModelsOpen(open: boolean): void {
    this.moreModelsEl.hidden = !open;
    this.moreModelsBtn.setAttribute("aria-expanded", String(open));
  }

  private renderModelPopoverList(): void {
    if (!this.modelPopoverOpen) return;
    const { defaultModel, effort } = this.state.config;
    const { economy } = this;
    const selected = economy ? this.efficiencyCeiling().id : defaultModel;
    const versions = this.modelVersions();
    const problem = this.geminiProblem();
    const canSetUp = this.canSetUpGemini();
    const signature = JSON.stringify([
      versions,
      this.geminiStatus?.models,
      Boolean(this.geminiStatus),
      problem,
      canSetUp,
      this.geminiStatus?.installed,
      selected,
      effort,
      this.orchestratorOpen,
    ]);
    if (signature === this.modelListSignature) return;
    this.modelListSignature = signature;

    const families = new Set<string>();
    const rows: HTMLElement[] = [];
    const olderRows: HTMLElement[] = [];
    const claudeEffort = EFFORTS.findIndex((e) => e.id === effort);
    const addClaude = (model: ClaudeModelInfo) => {
      const family = model.source === "custom" ? "" : claudeFamily(model.id);
      // Sorted newest first
      const newest = family !== "" && !families.has(family);
      if (newest) families.add(family);
      const isSelected = model.id === selected;
      const row = this.createModelOptionEl({
        key: model.id,
        provider: isGeminiModel(model.id) ? "gemini" : "claude",
        name: model.label,
        effort: claudeEffort > 0 ? EFFORTS[claudeEffort].label : "",
        title: `${model.id} · ${formatSourceLabel(model.source)}`,
        isNew: model.isNew,
        selected: isSelected,
        modelId: model.id,
      });
      (newest || isSelected ? rows : olderRows).push(row);
    };
    versions.filter((m) => !isGeminiModel(m.id)).forEach(addClaude);
    if (versions.length === 0) {
      rows.push(el("p", "cc-team-options-hint cc-model-list-note", "Click ↻ to load the Claude models."));
    }
    if (
      selected &&
      !isGeminiModel(selected) &&
      !EVERGREEN_ALIAS_IDS.has(selected) &&
      !versions.some((m) => m.id === selected)
    ) {
      addClaude({ id: selected, label: selected, source: "custom" });
    }

    const groups = groupGeminiModels(this.geminiStatus?.models ?? []);
    const level = isGeminiModel(selected) ? geminiLevel(selected) : effort;
    for (const { name, variants } of groups) {
      const current = variants.find((v) => v.id === selected);
      const target =
        current ??
        variants.find((v) => v.level === level) ??
        variants.find((v) => v.level === "medium") ??
        variants[0];
      if (isOrchestrator(target.id)) {
        rows.push(...this.createOrchestratorRows(name, variants, target.id, Boolean(current)));
        continue;
      }
      rows.push(
        this.createModelOptionEl({
          key: `group:${name}`,
          provider: "gemini",
          name,
          effort: target.name,
          title: target.id,
          selected: Boolean(current),
          modelId: target.id,
        })
      );
    }
    // Still loading, or no longer in the list
    if (
      isGeminiModel(selected) &&
      !groups.some((group) => group.variants.some((v) => v.id === selected))
    ) {
      rows.push(
        this.createModelOptionEl({
          key: selected,
          provider: isOrchestrator(selected) ? "orchestrator" : "gemini",
          ...splitGeminiName(selected),
          title: selected,
          selected: true,
          modelId: selected,
        })
      );
    }
    if (problem) {
      rows.push(el("p", "cc-team-options-hint cc-model-list-note", problem));
    } else if (!this.geminiStatus) {
      rows.push(el("p", "cc-team-options-hint cc-model-list-note", "Loading the Gemini models…"));
    }
    if (canSetUp) rows.push(this.createSignInButton("gemini"));

    // The redraw must not move what the user is looking at, nor take the keyboard focus away
    const scrollers = [this.modelListEl, this.modelListEl.parentElement!];
    const scrolled = scrollers.map((scroller) => scroller.scrollTop);
    const active = document.activeElement;
    const focusKey =
      active instanceof HTMLElement && this.modelListEl.contains(active)
        ? active.dataset.key
        : undefined;
    this.modelRowsEl.replaceChildren(...rows);
    this.olderModelRowsEl.replaceChildren(...olderRows);
    if (focusKey) {
      const options = [...rows, ...olderRows];
      const next =
        options.find((row) => row.dataset.key === focusKey) ??
        options.find((row) => row.classList.contains("is-selected"));
      next?.focus({ preventScroll: true });
    }
    scrollers.forEach((scroller, i) => {
      scroller.scrollTop = scrolled[i];
    });
  }

  /** The Orchestrator, which opens the list of the AIs that can lead it. */
  private createOrchestratorRows(
    name: string,
    variants: GeminiModelGroup["variants"],
    leadId: string,
    selected: boolean
  ): HTMLElement[] {
    const leadName = (v: { name: string }) => (v.name ? `Gemini ${v.name}` : "Default");
    const open = this.orchestratorOpen;
    const row = el("button", "cc-model-option") as HTMLButtonElement;
    row.type = "button";
    row.dataset.key = `group:${name}`;
    row.title = "One AI leads and decides which AI does each part. Click to choose the one that leads.";
    row.classList.toggle("is-selected", selected);
    row.setAttribute("aria-expanded", String(open));
    const icon = el("span", "cc-ai-icon");
    icon.appendChild(createAiIcon("orchestrator", 15));
    const arrow = el("span", "cc-model-more-arrow", "›");
    arrow.setAttribute("aria-hidden", "true");
    const lead = variants.find((v) => v.id === leadId)!;
    row.append(
      icon,
      el("span", "cc-model-option-name", name),
      el("span", "cc-model-option-effort", leadName(lead)),
      arrow
    );
    row.addEventListener("click", () => {
      this.orchestratorOpen = !this.orchestratorOpen;
      this.renderModelPopoverList();
      const leads = this.modelRowsEl.querySelectorAll(".cc-model-option.is-lead");
      leads[leads.length - 1]?.scrollIntoView({ block: "nearest" });
    });
    if (!open) return [row];
    return [
      row,
      ...variants.map((v) => {
        const option = this.createModelOptionEl({
          key: v.id,
          provider: "gemini",
          name: leadName(v),
          effort: "",
          title: v.id,
          selected: selected && v.id === leadId,
          modelId: v.id,
        });
        option.classList.add("is-lead");
        return option;
      }),
    ];
  }

  private createModelOptionEl(option: {
    /** Finds the same row again after a redraw. */
    key: string;
    provider: AiIcon;
    name: string;
    effort: string;
    title: string;
    isNew?: boolean;
    selected: boolean;
    modelId: string;
  }): HTMLButtonElement {
    const btn = el("button", "cc-model-option") as HTMLButtonElement;
    btn.type = "button";
    btn.dataset.key = option.key;
    btn.title = option.title;
    btn.classList.toggle("is-selected", option.selected);
    btn.setAttribute("aria-pressed", String(option.selected));
    const icon = el("span", "cc-ai-icon");
    icon.appendChild(createAiIcon(option.provider, 15));
    btn.append(icon, el("span", "cc-model-option-name", option.name));
    if (option.selected && option.effort) {
      btn.appendChild(el("span", "cc-model-option-effort", option.effort));
    }
    if (option.isNew) btn.appendChild(el("span", "cc-badge new", "NEW"));
    if (option.selected) {
      const check = el("span", "cc-model-option-check", "✓");
      check.setAttribute("aria-hidden", "true");
      btn.appendChild(check);
    }
    btn.addEventListener("click", () => void this.selectDefaultModel(option.modelId));
    return btn;
  }

  private populateRoleModelSelects(): void {
    const { defaultModel, teamEconomy: economy } = this.state.config;
    const activeLabel = this.modelLabel(defaultModel);
    const defaultLabel = activeLabel ? `Active Default (${activeLabel})` : "Active Default";
    const versions = this.modelVersions();
    const pairs: Array<{
      sel: HTMLSelectElement;
      val: string;
    }> = [
      { sel: this.leadModelSelect, val: this.state.config.leadModel },
      { sel: this.workerModelSelect, val: this.state.config.workerModel },
      { sel: this.verifierModelSelect, val: this.state.config.verifierModel },
    ];

    for (const { sel, val } of pairs) {
      if (document.activeElement === sel) continue;
      sel.textContent = "";
      const inheritOpt = document.createElement("option");
      inheritOpt.value = "";
      const isWorker = sel === this.workerModelSelect;
      inheritOpt.textContent =
        isWorker && economy
          ? `Chosen by the lead (up to ${this.efficiencyCeiling().label})`
          : !isWorker && isGeminiModel(defaultModel)
            ? "Claude's default model"
            : defaultLabel;
      sel.appendChild(inheritOpt);

      // The workers' menu also has Gemini, so each AI gets a heading
      const claude: HTMLElement = isWorker ? document.createElement("optgroup") : sel;
      if (claude instanceof HTMLOptGroupElement) {
        claude.label = economy ? "Claude, chosen by the lead for each task" : "Claude";
        sel.appendChild(claude);
      }
      for (const m of isWorker && economy ? this.efficiencyModels() : versions) {
        const opt = document.createElement("option");
        opt.value = m.id;
        const newTag = m.isNew ? " [NEW]" : "";
        opt.textContent = `${m.label}${newTag} (${formatSourceLabel(m.source)})`;
        // With Efficiency mode on they only inform: the lead picks
        opt.disabled = isWorker && economy;
        claude.appendChild(opt);
      }
      if (isWorker) {
        const models = [...(this.geminiStatus?.models ?? [])];
        if (isGeminiModel(val) && !models.some((m) => m.id === val)) {
          models.push({ id: val, label: shortModelName(val) });
        }
        if (models.length > 0) {
          const group = document.createElement("optgroup");
          group.label = "Gemini, for every worker";
          group.append(...models.map((m) => new Option(m.label, m.id)));
          sel.appendChild(group);
        }
        if (economy && !isGeminiModel(val)) {
          sel.value = "";
          continue;
        }
      }
      if (val && !isGeminiModel(val) && !versions.some((m) => m.id === val)) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = val;
        claude.appendChild(opt);
      }
      sel.value = val || "";
    }
  }

  /* ========================================================================
     CODE TAB — Chat Sessions, Slash Commands & Live Streaming Poll
     ======================================================================== */
  private runSlashCommand(cmd: string, remainder: string): void {
    switch (cmd) {
      case "/teamwork": {
        // Only the text moves over: pending attachments stay in the input
        this.composer.setText("");
        this.openTeamGoal(remainder.trim());
        return;
      }
      case "/plan": {
        void this.setPermissionMode("plan");
        this.showToast("Switched to Plan (Read-Only) mode");
        this.composer.focus();
        return;
      }
      case "/review": {
        if (!remainder.trim()) {
          this.composer.setText(REVIEW_PROMPT);
        }
        this.composer.focus();
        return;
      }
      case "/new": {
        this.startNewChatSession();
        this.composer.focus();
        return;
      }
      case "/resume":
      case "/history": {
        this.openHistory();
        return;
      }
      case "/continue": {
        this.composer.setText(remainder.trim());
        void this.resumeChat();
        return;
      }
      case "/remote-control":
      case "/rc": {
        this.composer.setText(remainder.trim());
        if (this.activeSession?.remoteUrl) void bridge.openExternalUrl(this.activeSession.remoteUrl);
        else this.startRemoteControl();
        return;
      }
    }
  }

  private async resumeChat(): Promise<void> {
    const sessionId = this.activeSessionId;
    if (!sessionId || !this.activeSession?.canResume || this.activeSession.status === "running") {
      this.showToast("There is nothing to resume in this chat.");
      return;
    }
    if (this.resuming.has(sessionId)) return;
    const viewId = this.chatViewId;
    this.resuming.add(sessionId);
    this.renderResumeBar(this.chatResumeBar, this.activeSession, sessionId, false);
    try {
      await bridge.callTool("app_chat_resume", { sessionId });
      if (this.chatViewId === viewId) {
        await this.pollChatSession(true);
      } else {
        void this.refreshSessionSummary(sessionId);
      }
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "Could not resume this chat.");
    } finally {
      this.resuming.delete(sessionId);
      this.renderChatChrome();
    }
  }

  private async resumeTeam(): Promise<void> {
    const runId = this.activeRunId;
    const run = this.activeRun;
    if (!runId || !run?.canResume || isTeamStatusActive(run.status)) {
      this.showToast("There is nothing to resume in this team.");
      return;
    }
    if (this.resuming.has(runId)) return;
    this.resuming.add(runId);
    this.renderResumeBar(this.teamResumeBar, run, runId, false);
    try {
      await bridge.callTool("app_team_resume", { runId });
      if (this.activeRunId === runId) {
        await this.pollTeamRun(true);
        this.ensureTeamPolling();
      }
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "Could not resume this team.");
    } finally {
      this.resuming.delete(runId);
      this.renderTeam(false);
    }
  }

  private createResumeBar(onResume: () => void): ResumeBar {
    const element = el("div", "cc-resume-bar is-hidden");
    element.setAttribute("role", "status");
    const text = el("span", "cc-resume-text");
    const button = el("button", "cc-btn-xs", "Resume") as HTMLButtonElement;
    button.type = "button";
    button.addEventListener("click", onResume);
    element.append(text, button);
    return { element, text, button };
  }

  private renderResumeBar(
    bar: ResumeBar,
    item: { canResume?: boolean; interrupted?: boolean } | null,
    id: string | null,
    running: boolean
  ): void {
    const shown = Boolean(item?.canResume) && !running;
    bar.element.classList.toggle("is-hidden", !shown);
    if (!shown) return;
    const text = item!.interrupted ? "Interrupted. Nothing is lost." : "Stopped.";
    // Rewritten on every poll, it would be read out each time
    if (bar.text.textContent !== text) bar.text.textContent = text;
    bar.button.disabled = id !== null && this.resuming.has(id);
  }

  /** "Open remote", hidden until there is a link. */
  private createRemoteLink(): HTMLButtonElement {
    const link = el("button", "cc-btn-xs cc-remote-link is-hidden", "Open remote ↗") as HTMLButtonElement;
    link.type = "button";
    link.addEventListener("click", () => {
      if (link.dataset.url) void bridge.openExternalUrl(link.dataset.url);
    });
    return link;
  }

  private renderRemoteLink(link: HTMLButtonElement, url: string | undefined): void {
    link.classList.toggle("is-hidden", !url);
    link.dataset.url = url ?? "";
    link.title = url ?? "";
  }

  private startRemoteControl(): void {
    const host = bridge.vscode;
    const sessionId = this.activeSessionId;
    if (!host) {
      this.showToast("Remote Control is only available inside the editor.");
    } else if (this.activeSession?.status === "running") {
      this.showToast("Wait for the answer to finish, or stop it, before using Remote Control.");
    } else if (
      !sessionId ||
      !this.activeSession?.claudeSessionId ||
      !Array.from(this.chatItemsBySeq.values()).some((item) => item.role === "assistant")
    ) {
      this.showToast("Remote Control needs a chat that Claude has already answered.");
    } else {
      host.remoteControl(sessionId);
      this.showToast("The link for your phone appears in the terminal.");
    }
  }

  private reloadAfterRemoteControl(sessionId: string): void {
    if (this.activeSessionId !== sessionId) {
      void this.refreshSessionSummary(sessionId);
      return;
    }
    this.resetChatView(sessionId);
    this.renderChatChrome();
    void this.pollChatSession(true);
  }

  /** Shows another chat (or none), dropping everything loaded for the current one. */
  private resetChatView(sessionId: string | null): void {
    this.stopChatPollingTimer();
    this.chatPollRetry = { delay: 0, at: 0 };
    this.chatViewId++;
    this.activeSessionId = sessionId;
    this.activeSession =
      this.state.sessions.find((s) => s.id === sessionId) || null;
    this.chatItemsBySeq.clear();
    this.chatHighestSeq = 0;
    this.chatLiveText = "";
    this.chatLiveThinking = "";
    this.chatLiveTool = "";
    this.chatApprovals = [];
    this.approvalCard.update([]);
    this.chatNodes.clear();
    this.expandedThinkingKeys.clear();
    this.expandedToolOutputKeys.clear();
    this.feedChatHistory();
  }

  /** What ↑ brings back: recent prompts, then those of the open chat. */
  private feedChatHistory(): void {
    const own = Array.from(this.chatItemsBySeq.values())
      .filter((item) => item.role === "user")
      .sort((a, b) => a.seq - b.seq)
      .map((item) => item.text ?? "");
    this.composer.setHistory([...this.state.recentPrompts.chat, ...own]);
  }

  private feedTeamHistory(): void {
    const own = Array.from(this.teamBoardBySeq.values())
      .filter((post) => stripAt(post.from) === "user" && post.kind === "brief")
      .sort((a, b) => a.seq - b.seq)
      .map(userPromptText)
      // Written by the server when only files were sent
      .filter((text) => text !== "See the attached files.");
    this.teamComposer.setHistory([...this.state.recentPrompts.team, ...own]);
  }

  private startNewChatSession(): void {
    this.chatNavigation++;
    this.resetChatView(null);
    this.historyPanel.close();
    this.renderChatChrome();
    this.renderChatStream(true);
    this.renderAllStaticControls();
  }

  private selectChatSession(sessionId: string): void {
    this.chatNavigation++;
    if (this.activeSessionId !== sessionId) {
      this.resetChatView(sessionId);
    }
    this.historyPanel.close();
    this.renderChatChrome();
    void this.pollChatSession(true);
  }

  private openHistory(): void {
    this.historyPanel.open();
    // Only the open chat is polled, so others may have finished since
    for (const s of this.state.sessions) {
      if (s.status === "running" && s.id !== this.activeSessionId) {
        void this.refreshSessionSummary(s.id);
      }
    }
  }

  private async loadNativeHistory(query: string): Promise<NativeHistoryEntry[]> {
    const res = await bridge.callTool<{ sessions?: NativeHistoryEntry[] }>(
      "app_history_list",
      { query: query.trim() || undefined }
    );
    return Array.isArray(res.sessions) ? res.sessions : [];
  }

  /** Continues a conversation from Claude Code's own history. Throws if it cannot be opened. */
  /** Opens the conversation from this computer, copying it first, or on claude.ai when it is only there. */
  private async openCloudConversation(cloudSessionId: string): Promise<void> {
    this.showToast("Getting the conversation from the cloud…");
    try {
      const { claudeSessionId, copied, branch } = await bridge.callTool<{
        claudeSessionId?: string;
        copied?: boolean;
        branch?: string;
      }>("app_cloud_open", { cloudSessionId });
      if (!claudeSessionId) {
        this.showToast(
          "The history of this Remote Control session is only on the computer where it started. Continue it on claude.ai."
        );
        await bridge.openExternalUrl(cloudSessionUrl(cloudSessionId));
        return;
      }
      this.openTarget({ kind: "native", id: claudeSessionId });
      if (copied) {
        this.showToast(
          `Copied from the cloud. New messages stay on this computer.${branch ? ` Its code is in the branch ${branch}.` : ""}`
        );
      }
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "Could not open this cloud session.");
    }
  }

  private async openNativeConversation(claudeSessionId: string): Promise<void> {
    const navigation = ++this.chatNavigation;
    const res = await bridge.callTool<{ sessionId?: string; session?: unknown }>(
      "app_history_open",
      { claudeSessionId }
    );
    if (!res.sessionId) {
      throw new Error("Could not open this conversation.");
    }
    if (res.session) {
      this.upsertSessionSummary(normalizeSessionSummary(res.session));
    }
    if (navigation !== this.chatNavigation) {
      this.renderChatChrome();
      return;
    }

    // The server may have replaced the items, so reload even if it was already open
    this.resetChatView(res.sessionId);
    this.historyPanel.close();
    this.renderChatChrome();
    void this.pollChatSession(true);
    this.composer.focus();
  }

  private async searchWorkspaceFiles(query: string, workspacePath?: string): Promise<string[]> {
    const res = await bridge.callTool<{ files?: unknown[] }>("app_list_files", {
      query: query || undefined,
      workspacePath: workspacePath || undefined,
    });
    return (res.files || []).filter((f): f is string => typeof f === "string");
  }

  private chatWorkspacePath(): string {
    return this.activeSession?.workspacePath || this.state.config.workspacePath;
  }

  /** Returns false when nothing was sent, so the input keeps its content. */
  private async sendChat(
    text: string,
    attachments: OutgoingAttachment[]
  ): Promise<boolean> {
    const viewId = this.chatViewId;
    const sessionId = this.activeSessionId;

    let sentTo: string | null;
    try {
      const res = await bridge.callTool<{ sessionId?: string; id?: string }>(
        "app_chat_send",
        {
          sessionId: sessionId || undefined,
          prompt: text,
          model: this.state.config.defaultModel,
          permissionMode: this.state.config.permissionMode,
          // An existing session stays in its own folder: --resume only works from there
          workspacePath: sessionId
            ? undefined
            : this.state.config.workspacePath || undefined,
          attachments: attachmentArgs(attachments),
        }
      );
      sentTo = res.sessionId || res.id || sessionId;
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Failed to send prompt to Claude."
      );
      return false;
    }
    if (!sentTo) return true;

    if (this.chatViewId !== viewId) {
      // The user moved to another chat meanwhile: only list this one
      void this.refreshSessionSummary(sentTo);
      return true;
    }
    if (this.activeSessionId !== sentTo) {
      this.resetChatView(sentTo);
    }
    const sentViewId = this.chatViewId;
    await this.pollChatSession(true);
    if (this.chatViewId === sentViewId) {
      this.ensureChatPolling();
    }
    return true;
  }

  private async stopActiveChat(): Promise<void> {
    if (!this.activeSessionId) return;
    try {
      await bridge.callTool("app_chat_stop", {
        sessionId: this.activeSessionId,
      });
      await this.pollChatSession(false);
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Could not stop session."
      );
    }
  }

  private async deleteChatSession(sessionId: string): Promise<void> {
    try {
      const res = await bridge.callTool<{ sessions?: unknown[] }>(
        "app_chat_delete",
        { sessionId }
      );
      if (Array.isArray(res.sessions)) {
        this.state.sessions = res.sessions.map(normalizeSessionSummary);
      } else {
        this.state.sessions = this.state.sessions.filter(
          (s) => s.id !== sessionId
        );
      }
      if (this.activeSessionId === sessionId) {
        this.startNewChatSession();
      } else {
        this.renderChatChrome();
      }
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Failed to delete session."
      );
    }
  }

  private ensureChatPolling(interval = CHAT_POLL_MS): void {
    if (this.chatPollTimer !== null && this.chatPollInterval === interval) return;
    this.stopChatPollingTimer();
    this.chatPollInterval = interval;
    this.chatPollTimer = window.setInterval(() => {
      if (Date.now() >= this.chatPollRetry.at) void this.pollChatSession(false);
    }, interval);
  }

  /** Reads the open chat and team at once, without waiting for the next turn of their timers. */
  private pollNow(): void {
    this.chatPollRetry.at = 0;
    this.teamPollRetry.at = 0;
    void this.pollChatSession(false);
    void this.pollTeamRun(false);
  }

  private stopChatPollingTimer(): void {
    if (this.chatPollTimer !== null) {
      window.clearInterval(this.chatPollTimer);
      this.chatPollTimer = null;
    }
  }

  private pollChatSession(forceFullScroll: boolean): Promise<void> {
    if (!this.activeSessionId) return Promise.resolve();
    const viewId = this.chatViewId;
    const current = this.chatPoll;

    if (current?.viewId === viewId) {
      if (!forceFullScroll) return current.promise;
      // The poll in flight may be older than the change that asked for this one
      return current.promise.then(() =>
        this.chatViewId === viewId ? this.pollChatSession(true) : undefined
      );
    }

    const promise = this.runChatPoll(
      this.activeSessionId,
      viewId,
      forceFullScroll
    ).finally(() => {
      if (this.chatPoll?.viewId === viewId) this.chatPoll = null;
    });
    this.chatPoll = { viewId, promise };
    return promise;
  }

  private async runChatPoll(
    sessionId: string,
    viewId: number,
    forceFullScroll: boolean
  ): Promise<void> {
    try {
      const args: Record<string, unknown> = { sessionId };
      if (this.chatHighestSeq > 0) {
        args.sinceSeq = this.chatHighestSeq;
      }

      const raw = await bridge.callTool<{
        session?: unknown;
        items?: unknown[];
        liveText?: string;
        liveThinking?: string;
        liveTool?: string;
        approvals?: unknown;
        nextSeq?: number;
        planLimits?: unknown;
      }>("app_chat_poll", args);

      if (this.chatViewId !== viewId) return;

      this.chatPollRetry = { delay: 0, at: 0 };
      this.state.planLimits = normalizePlanLimits(raw.planLimits) ?? this.state.planLimits;
      if (raw.session) {
        const normSession = normalizeSessionSummary(raw.session);
        this.activeSession = normSession;
        this.upsertSessionSummary(normSession);
      }

      if (Array.isArray(raw.items)) {
        let newPrompts = false;
        raw.items.forEach((it, idx) => {
          const norm = normalizeChatItem(it, this.chatHighestSeq + idx + 1);
          if (norm.role === "user" && !this.chatItemsBySeq.has(norm.seq)) newPrompts = true;
          this.chatItemsBySeq.set(norm.seq, norm);
          if (norm.seq > this.chatHighestSeq) {
            this.chatHighestSeq = norm.seq;
          }
        });
        if (newPrompts) this.feedChatHistory();
      }

      this.chatLiveText = typeof raw.liveText === "string" ? raw.liveText : "";
      this.chatLiveThinking =
        typeof raw.liveThinking === "string" ? raw.liveThinking : "";
      this.chatLiveTool = typeof raw.liveTool === "string" ? raw.liveTool : "";
      this.chatApprovals = normalizeApprovals(raw.approvals);
      // Measured first, because the card takes room from the conversation
      const follow = forceFullScroll || isNearBottom(this.chatStreamEl);
      this.approvalCard.update(this.chatApprovals);

      const running = this.activeSession?.status === "running";
      if (running) {
        this.ensureChatPolling();
      } else if (this.activeSession?.remoteUrl) {
        this.ensureChatPolling(REMOTE_POLL_MS);
      } else {
        this.stopChatPollingTimer();
      }

      this.renderChatChrome();
      this.renderChatStream(follow);
      this.renderControlsIfChanged();
    } catch (err) {
      if (this.chatViewId !== viewId) return;
      // The computer may just have woken up, with the agent still working
      const last = this.activeSession;
      // A chat that was never read may be working too
      const active = !last || last.status === "running" || Boolean(last.remoteUrl);
      const retry = active && !isNotFound(err);
      const first = this.chatPollRetry.delay === 0;
      if (retry) {
        this.chatPollRetry = nextRetry(this.chatPollRetry);
        this.ensureChatPolling(this.chatPollTimer === null ? CHAT_POLL_MS : this.chatPollInterval);
      } else {
        this.stopChatPollingTimer();
      }
      // Said once, not at every new try
      if (this.chatItemsBySeq.size === 0 && (first || !retry)) {
        this.showToast(
          err instanceof Error ? err.message : "Could not load this chat."
        );
        // Do not leave the previous chat's messages under this one's title
        this.renderChatStream(true);
      }
    }
  }

  /** Updates the list entry of a chat that is not on screen. */
  private async refreshSessionSummary(sessionId: string): Promise<void> {
    try {
      const raw = await bridge.callTool<{ session?: unknown }>("app_chat_poll", {
        sessionId,
        sinceSeq: Number.MAX_SAFE_INTEGER,
      });
      if (!raw.session) return;
      this.upsertSessionSummary(normalizeSessionSummary(raw.session));
      this.renderChatChrome();
    } catch {
      // The list keeps what it already shows
    }
  }

  private upsertSessionSummary(session: ChatSessionSummary): void {
    const idx = this.state.sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      this.state.sessions[idx] = session;
    } else {
      this.state.sessions.unshift(session);
    }
  }

  /** Title, input state and past conversations: everything around the messages. */
  private renderChatChrome(): void {
    const session = this.activeSession;
    this.sessionTitleEl.textContent =
      session?.title || (this.activeSessionId ? "Loading…" : "New chat");
    this.sessionTitleEl.title = session
      ? [session.title, session.model, session.workspacePath]
          .filter(Boolean)
          .join(" · ")
      : "";

    const isRunning = session?.status === "running";
    this.composer.setRunning(isRunning);
    this.composer.setStatus(isRunning && this.chatApprovals.length > 0 ? "Waiting for your approval" : "");
    this.renderResumeBar(this.chatResumeBar, session, this.activeSessionId, isRunning);
    this.renderRemoteLink(this.chatRemoteLink, session?.remoteUrl);

    this.historyPanel.setPanelSessions(
      this.state.sessions.map((s) => ({
        id: s.id,
        title: s.title,
        model: s.model,
        status: s.status,
        updatedAt: s.updatedAt,
        claudeSessionId: s.claudeSessionId,
      }))
    );
    this.historyPanel.setActive(this.activeSessionId);
  }

  /**
   * Draws only what is new. What is already on screen keeps its selected text, its
   * focus and its place, and a long chat does not get slower while Claude writes.
   */
  private renderChatStream(forceScrollBottom: boolean): void {
    const stream = this.chatStreamEl;
    const wasNearBottom =
      forceScrollBottom || isNearBottom(stream);

    const ordered = Array.from(this.chatItemsBySeq.values()).sort(
      (a, b) => a.seq - b.seq
    );
    const isRunning = this.activeSession?.status === "running";

    if (
      ordered.length === 0 &&
      !this.chatLiveText &&
      !this.chatLiveThinking
    ) {
      this.chatNodes.clear();
      stream.replaceChildren(this.buildWelcomeCard());
      return;
    }

    const ws =
      this.activeSession?.workspacePath || this.state.config.workspacePath;
    if (ws !== this.chatNodesWorkspace) {
      // The file links open in this folder
      this.chatNodes.clear();
      this.chatNodesWorkspace = ws;
    }

    const { resultOf, paired } = pairToolResults(ordered);
    const nodes: HTMLElement[] = [];
    const used = new Set<string>();
    const show = (key: string, signature: string, build: () => HTMLElement) => {
      const known = this.chatNodes.get(key);
      const node = known?.signature === signature ? known.node : build();
      if (node !== known?.node) this.chatNodes.set(key, { signature, node });
      used.add(key);
      nodes.push(node);
    };

    for (const item of ordered) {
      if (paired.has(item.seq)) continue;
      if (item.role === "assistant" && item.kind === "text" && !item.text) continue;
      const result = resultOf.get(item.seq);
      const waiting = isRunning && item.kind === "tool_use" && !result && item.output === undefined;
      show(`seq-${item.seq}`, `${result?.seq ?? ""}${waiting ? "waiting" : ""}`, () => {
        const node = this.buildChatItem(item, result, ws);
        node.classList.toggle("is-waiting", waiting);
        return node;
      });
    }

    if (this.chatLiveThinking) {
      show("live-thinking", this.chatLiveThinking, () =>
        this.buildThinkingCard("live-thinking", this.chatLiveThinking, true)
      );
    }
    if (this.chatLiveText) {
      show("live-text", this.chatLiveText, () => {
        const card = el("div", "cc-msg-assistant is-live");
        card.appendChild(renderMarkdown(this.chatLiveText, this.chatMarkdown(ws)));
        return card;
      });
    }

    if (isRunning) {
      show("working", "", () => {
        const line = el("div", "cc-working");
        const mark = el("span", "cc-working-mark", "✻");
        mark.setAttribute("aria-hidden", "true");
        // It changes every second, which a screen reader must not read out
        line.setAttribute("aria-live", "off");
        line.append(mark, el("span", "cc-working-text"), el("span", "cc-working-detail"));
        return line;
      });
      this.updateWorkingLine(nodes[nodes.length - 1], ordered);
    } else {
      const total = describeUsage(this.activeSession?.usage, this.activeSession?.costUsd);
      // After a single prompt, the line of the answer already says it
      if (total && ordered.filter((item) => item.role === "user").length > 1) {
        show("total", total, () => {
          const sessionMeta = el("div", "cc-meta-footer", `Chat total: ${total}`);
          sessionMeta.title = usageTooltip(this.activeSession?.usage);
          return sessionMeta;
        });
      }
    }

    for (const key of this.chatNodes.keys()) {
      if (!used.has(key)) this.chatNodes.delete(key);
    }

    // A tool row is drawn again when its result arrives, and must keep the focus
    const focused = stream.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : null;
    const focusKey = focused?.dataset.toolKey;
    const wanted = new Set<Node>(nodes);
    for (const child of [...stream.childNodes]) if (!wanted.has(child)) child.remove();
    nodes.forEach((node, i) => {
      if (stream.childNodes[i] !== node) stream.insertBefore(node, stream.childNodes[i] ?? null);
    });
    if (focusKey && !focused!.isConnected) {
      stream
        .querySelector<HTMLElement>(`[data-tool-key="${focusKey}"]`)
        ?.focus({ preventScroll: true });
    }

    const thinking = this.chatNodes.get("live-thinking")?.node.querySelector(".cc-thinking-body");
    if (thinking) thinking.scrollTop = thinking.scrollHeight;
    if (wasNearBottom) {
      stream.scrollTop = stream.scrollHeight;
    }
  }

  /** Says what is happening now, since a long file or command may show nothing for a while. */
  private updateWorkingLine(line: HTMLElement, ordered: ChatStreamItem[]): void {
    const last = ordered[ordered.length - 1];
    const text =
      this.chatApprovals.length > 0
        ? "Waiting for your approval"
        : this.activeSession?.choosing
        ? "Choosing the model…"
        : this.chatLiveThinking
          ? "Thinking…"
          : this.chatLiveTool
            ? `Preparing ${this.chatLiveTool}…`
            : this.chatLiveText
              ? "Writing…"
              : last?.kind === "tool_use"
                ? `Running ${last.toolName || "a tool"}…`
                : "Working…";
    const prompt = ordered.filter((item) => item.role === "user").pop();
    const startedAt = new Date(prompt?.timestamp ?? NaN).getTime();
    const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const elapsed = Number.isNaN(startedAt)
      ? ""
      : seconds < 60
        ? `${seconds}s`
        : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const pick = this.activeSession?.choosing ? undefined : this.activeSession?.pick;
    const ran = this.activeSession?.choosing ? "" : this.ranLabel(this.activeSession?.ran, pick);
    const model = pick ? `${ran} instead of ${this.pickedFrom(pick)}` : ran;
    const detail = [model, elapsed, describeUsage(this.activeSession?.usage)].filter(Boolean).join(" · ");
    line.title = pick ? PICK_HINT : "";
    line.children[1].textContent = text;
    line.children[2].textContent = detail;
  }

  private pickName(model: string, effort: string): string {
    const name = agentModelName({ model }, this.modelVersions());
    // An effort that nobody chose says nothing
    return name && effort && effort !== "default" ? `${name} ${effortName(effort)}` : name;
  }

  /** What a turn runs on, with an arrow when Efficiency mode lowered it. */
  private ranLabel(ran: TurnModel | undefined, pick: ModelPick | undefined): string {
    const used = ran ?? pick;
    if (!used) return "";
    return `${pick ? "↓ " : ""}${this.pickName(used.model, used.effort)}`;
  }

  /** The model is named only when it changed too. */
  private pickedFrom(pick: ModelPick): string {
    return pick.model === pick.from
      ? effortName(pick.fromEffort)
      : this.pickName(pick.from, pick.fromEffort);
  }

  private chatMarkdown(ws?: string) {
    return {
      onOpenFile: (p: string) => void bridge.openFileInSidePane(p, ws),
      onOpenUrl: (u: string) => void bridge.openExternalUrl(u),
    };
  }

  private buildChatItem(
    item: ChatStreamItem,
    result: ChatStreamItem | undefined,
    ws?: string
  ): HTMLElement {
    if (item.role === "user") {
      const bubble = el("div", "cc-msg-user");
      bubble.title = formatTimeShort(item.timestamp);
      if (item.attachments?.length) {
        bubble.appendChild(buildMessageAttachments(item.attachments));
      }
      if (item.text) {
        const copy = el("button", "cc-btn-xs cc-msg-copy", "Copy") as HTMLButtonElement;
        copy.type = "button";
        copy.title = "Copy this prompt";
        copy.setAttribute("aria-label", "Copy this prompt");
        copy.addEventListener("click", async () => {
          if (await copyTextSafe(item.text || "")) this.showToast("Copied prompt");
        });
        bubble.append(el("div", "cc-msg-user-text", item.text), copy);
      }
      return bubble;
    }

    if (item.kind === "thinking") {
      return this.buildThinkingCard(`seq-${item.seq}`, item.text || "", false);
    }
    if (item.kind === "tool_use") {
      return this.buildToolRow(
        item,
        item.output ?? (result && (result.output || result.text || "")),
        Boolean(item.isError || result?.isError),
        ws
      );
    }
    if (item.kind === "tool_result") {
      return this.buildToolRow(
        { ...item, toolName: item.toolName || "Result", text: undefined },
        item.output || item.text || "",
        Boolean(item.isError),
        ws
      );
    }
    if (item.kind === "error") {
      return this.buildErrorCard(item.text || item.output || "Error", item.provider);
    }
    if (item.kind === "meta") return this.buildMetaFooter(item);

    // Assistant text response
    const card = el("div", "cc-msg-assistant");
    if (item.provider) card.appendChild(el("div", "cc-msg-provider", "Gemini"));
    card.appendChild(renderMarkdown(item.text || "", this.chatMarkdown(ws)));
    const actions = el("div", "cc-msg-copy");
    if (bridge.canAttachContext()) {
      const attachBtn = el("button", "cc-btn-xs", "Attach to Gemini") as HTMLButtonElement;
      attachBtn.type = "button";
      attachBtn.title =
        "Attach this Claude output as a context pill on your next Gemini chat message";
      attachBtn.addEventListener("click", () => {
        void bridge.attachToConversation("Claude Code Output", item.text || "");
      });
      actions.appendChild(attachBtn);
    }
    const copyBtn = el("button", "cc-btn-xs", "Copy") as HTMLButtonElement;
    copyBtn.type = "button";
    copyBtn.title = "Copy this answer";
    copyBtn.addEventListener("click", async () => {
      if (await copyTextSafe(item.text || "")) this.showToast("Copied response");
    });
    actions.appendChild(copyBtn);
    card.appendChild(actions);
    if (item.costUsd !== undefined || item.durationMs !== undefined) {
      card.appendChild(this.buildMetaFooter(item));
    }
    return card;
  }

  private async replyApproval(
    where: { sessionId?: string; runId?: string },
    requestId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    try {
      const { ok } = await bridge.callTool<{ ok?: boolean }>("app_approval", {
        ...where,
        requestId,
        decision,
      });
      if (!ok) this.showToast("This request is no longer open.");
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "Could not send the answer.");
      throw err;
    }
    if (where.runId) await this.pollTeamRun(false);
    else await this.pollChatSession(false);
  }

  private buildWelcomeCard(): HTMLElement {
    const card = el("div", "cc-welcome");
    const head = el("div", "cc-welcome-head");
    const icon = el("div", "cc-welcome-icon");
    icon.appendChild(createClaudeSparkSvg(20));

    const titles = el("div", "");
    const h2 = el("h2", "", "Claude Code + Teamwork");
    const p = el(
      "p",
      "",
      "Chats and teams run on your local Claude CLI account. Gemini is optional and uses your Google account."
    );
    titles.append(h2, p);
    head.append(icon, titles);

    const starters = el("div", "cc-starter-grid");
    const items: Array<{ title: string; sub: string; action: () => void }> = [
      {
        title: "Explore Architecture",
        sub: "Summarize modules & entrypoints (Plan mode)",
        action: () => {
          void this.setPermissionMode("plan");
          this.composer.setText(
            "Map out the architecture, key entrypoints, and data flow of this project."
          );
          this.composer.focus();
        },
      },
      {
        title: "Review Recent Changes",
        sub: "Audit code quality, types & edge cases",
        action: () => {
          this.composer.setText(
            "Review recent changes for bugs, missing error handling, and cross-platform issues."
          );
          this.composer.focus();
        },
      },
      {
        title: "Launch Parallel Teamwork",
        sub: "@lead + parallel @workers + @verifier",
        action: () => this.openTeamGoal(""),
      },
      {
        title: "CLI & Models Setup",
        sub: "macOS & Windows install + sync new Claude models",
        action: () => {
          this.openSetupModal();
        },
      },
    ];

    for (const st of items) {
      const btn = el("button", "cc-starter-chip") as HTMLButtonElement;
      btn.type = "button";
      btn.append(el("strong", "", st.title), el("span", "", st.sub));
      btn.addEventListener("click", st.action);
      starters.appendChild(btn);
    }

    card.appendChild(head);
    const signInCard = this.buildSignInCard();
    if (signInCard) card.appendChild(signInCard);
    if (!this.activeSessionId) {
      card.appendChild(this.buildWelcomeRecents());
    }
    card.appendChild(starters);
    return card;
  }

  /** Recent conversations, loaded once each time the welcome screen is shown. */
  private buildWelcomeRecents(): HTMLElement {
    if (this.welcomeRecentsEl && this.welcomeRecentsViewId === this.chatViewId) {
      return this.welcomeRecentsEl;
    }
    const section = el("div", "cc-recents is-hidden");
    this.welcomeRecentsEl = section;
    if (bridge.isConnected()) {
      this.welcomeRecentsViewId = this.chatViewId;
      void this.fillWelcomeRecents(section);
    }
    return section;
  }

  private async fillWelcomeRecents(section: HTMLElement): Promise<void> {
    let entries: NativeHistoryEntry[];
    try {
      entries = (await this.loadNativeHistory("")).slice(0, MAX_WELCOME_RECENTS);
    } catch {
      return;
    }
    if (entries.length === 0) return;

    const head = el("div", "cc-recents-head");
    const seeAll = el("button", "cc-link-btn", "See all") as HTMLButtonElement;
    seeAll.type = "button";
    seeAll.addEventListener("click", () => this.openHistory());
    head.append(el("span", "", "Recent conversations"), seeAll);
    section.appendChild(head);

    for (const entry of entries) {
      const row = el("button", "cc-recent-row") as HTMLButtonElement;
      row.type = "button";
      row.title = entry.title;
      row.append(
        el("span", "cc-recent-title", entry.title),
        el("span", "cc-recent-time", formatRelativeTime(entry.updatedAt))
      );
      row.addEventListener("click", async () => {
        row.disabled = true;
        try {
          await this.openNativeConversation(entry.claudeSessionId);
        } catch (err) {
          this.showToast(
            err instanceof Error ? err.message : "Could not open this conversation."
          );
        } finally {
          row.disabled = false;
        }
      });
      section.appendChild(row);
    }
    section.classList.remove("is-hidden");
  }

  private buildThinkingCard(
    key: string,
    text: string,
    isLive: boolean
  ): HTMLElement {
    const card = el("div", `cc-thinking-card${isLive ? " is-live" : ""}`);
    const body = el("div", "cc-thinking-body", text);
    if (isLive) {
      card.append(body);
      return card;
    }

    const header = el("button", "cc-thinking-header") as HTMLButtonElement;
    header.type = "button";
    const arrow = el("span", "cc-tool-arrow", "›");
    arrow.setAttribute("aria-hidden", "true");
    header.append(el("span", "", "Thinking"), arrow);
    const update = () => {
      const open = this.expandedThinkingKeys.has(key);
      card.classList.toggle("is-open", open);
      header.setAttribute("aria-expanded", String(open));
      body.classList.toggle("is-hidden", !open);
    };
    header.addEventListener("click", () => {
      if (!this.expandedThinkingKeys.delete(key)) this.expandedThinkingKeys.add(key);
      update();
    });
    update();
    card.append(header, body);
    return card;
  }

  /**
   * One line per call: its state, the tool, what it does and the size of the
   * result. The button covers the whole line; a file link sits above it.
   */
  private buildToolRow(
    item: ChatStreamItem,
    /** Undefined while the call has no result. */
    output: string | undefined,
    isError: boolean,
    workspacePath?: string
  ): HTMLElement {
    const toolName = item.toolName || "Tool";
    const state = output === undefined ? "" : isError ? " is-error" : " is-ok";
    const row = el("div", `cc-tool-row${state}`);
    const line = el("div", "cc-tool-line");
    row.appendChild(line);

    const command = extractBashCommand(item.toolInput);
    const filePath = extractToolFilePath(item);
    const title = describeToolItem(item, command, filePath);
    const diff = item.diff || buildFallbackDiffFromInput(toolName, item.toolInput);
    const result = output?.trim() ? output : "";
    const lines = result ? countLines(result.trimEnd()) : 0;
    const size = lines > 0 ? `${lines} ${lines === 1 ? "line" : "lines"}` : "";
    // Without a command, the full text may still be longer than the line
    const details = command ?? (title.includes("\n") || title.length > 80 ? title : "");
    const canOpen = Boolean(details || result);

    const main = el(canOpen ? "button" : "span", "cc-tool-main");
    const status = output === undefined ? "No result yet" : isError ? "Failed" : "Done";
    const dot = el("span", "cc-tool-dot");
    dot.title = status;
    main.appendChild(dot);
    // The lines that were read come after the file
    const isRange = Boolean(filePath) && toolName.toLowerCase() === "read";
    const shownTitle = isRange ? "" : title || (filePath ? "" : toolName);
    // With nothing else to say, the name itself is the title
    const shownName = shownTitle === toolName ? "" : toolName;
    if (shownName) main.append(el("span", "cc-tool-name", shownName), " ");
    if (shownTitle) main.append(el("strong", "cc-tool-title", firstLineOf(shownTitle)));
    line.appendChild(main);
    if (filePath) {
      line.appendChild(
        createFileLinkButton(filePath, (p) => void bridge.openFileInSidePane(p, workspacePath))
      );
      if (isRange && title) line.appendChild(el("span", "cc-tool-range", title));
    }
    if (canOpen) {
      const meta = el("span", "cc-tool-meta", size);
      const arrow = el("span", "cc-tool-arrow", "›");
      arrow.setAttribute("aria-hidden", "true");
      meta.appendChild(arrow);
      line.appendChild(meta);
    }

    // The change itself is worth seeing without a click
    if (diff) row.appendChild(renderChangeBlock(diff));
    if (!canOpen) return row;

    const key = `tool-${item.seq}`;
    const openByDefault = isError && result.length > 0 && result.length < 500;
    const isOpen = () => this.expandedToolOutputKeys.get(key) ?? openByDefault;
    let body: HTMLElement | null = null;
    const button = main as HTMLButtonElement;
    button.type = "button";
    button.dataset.toolKey = key;
    button.setAttribute(
      "aria-label",
      [shownName, firstLineOf(shownTitle), filePath, status, size].filter(Boolean).join(", ")
    );

    const update = () => {
      const open = isOpen();
      button.setAttribute("aria-expanded", String(open));
      row.classList.toggle("is-open", open);
      if (!open) {
        body?.remove();
        body = null;
      } else if (!body) {
        // Built only when open, as a long chat has many long outputs
        body = el("div", "cc-tool-body");
        if (details) body.appendChild(el("div", command ? "cc-bash-cmd" : "cc-tool-output", details));
        if (result) {
          const box = el("div", `cc-tool-output${isError ? " is-error" : ""}`, result);
          box.tabIndex = 0;
          body.appendChild(box);
        }
        line.after(body);
      }
    };
    button.addEventListener("click", () => {
      this.expandedToolOutputKeys.set(key, !isOpen());
      update();
    });
    update();
    return row;
  }

  private buildErrorCard(errText: string, provider?: "gemini", title?: string): HTMLElement {
    const card = el("div", "cc-error-card");
    const isGemini = provider === "gemini" || /\bagy\b|antigravity cli/i.test(errText);
    card.append(
      el("div", "cc-error-card-title", title ?? (isGemini ? "⚠ Gemini Notice" : "⚠ Claude CLI Notice")),
      el("div", "cc-error-card-text", errText)
    );

    const agyMissing = isGemini && /\(agy\) was not found|agy\)? is not installed/i.test(errText);
    const claudeMissing = !isGemini && this.stateLoaded && !this.state.cli.installed;
    if (bridge.vscode && (agyMissing || (!claudeMissing && SIGN_IN_ERROR.test(errText)))) {
      card.appendChild(this.createSignInButton(isGemini ? "gemini" : "claude", false, agyMissing));
    } else if (!isGemini && /claude|install|not found|enoent|login|auth/i.test(errText)) {
      const btn = el("button", "cc-btn-xs cc-sign-in-btn", "Open Claude CLI Setup Guide") as HTMLButtonElement;
      btn.type = "button";
      btn.addEventListener("click", () => this.openSetupModal());
      card.appendChild(btn);
    }
    return card;
  }

  /* ========================================================================
     Sign-in, in a terminal of the editor
     ======================================================================== */
  private signIn(provider: SignInProvider, action: "login" | "install" = "login"): void {
    bridge.vscode?.signIn(provider, action);
  }

  /** `missing` is what an error said, used until the Gemini status is known. */
  private createSignInButton(
    provider: SignInProvider,
    primary = false,
    missing = false
  ): HTMLButtonElement {
    const btn = el(
      "button",
      `${primary ? "cc-btn-primary" : "cc-btn-xs"} cc-sign-in-btn`
    ) as HTMLButtonElement;
    btn.type = "button";
    btn.dataset.signIn = provider;
    if (missing) btn.dataset.missing = "true";
    this.labelSignInButton(btn);
    btn.addEventListener("click", () => this.signIn(provider, this.signInAction(btn)));
    return btn;
  }

  private signInAction(btn: HTMLButtonElement): "login" | "install" {
    const installed =
      btn.dataset.signIn === "claude"
        ? this.state.cli.installed
        : (this.geminiStatus?.installed ?? !btn.dataset.missing);
    return installed ? "login" : "install";
  }

  private labelSignInButton(btn: HTMLButtonElement): void {
    const claude = btn.dataset.signIn === "claude";
    const install = this.signInAction(btn) === "install";
    btn.textContent = install
      ? claude
        ? "Install Claude Code CLI"
        : "Install Antigravity CLI"
      : claude
        ? "Sign in to Claude"
        : "Sign in to Gemini";
  }

  /** Buttons already on screen follow the current status. */
  private updateSignInButtons(): void {
    document.querySelectorAll<HTMLButtonElement>("button[data-sign-in]").forEach((btn) => {
      this.labelSignInButton(btn);
    });
  }

  private planUsageSeq = 0;

  /** Plan limits for the Usage panel. It spends no tokens. */
  private async loadPlanUsage(refresh: boolean): Promise<void> {
    const seq = ++this.planUsageSeq;
    const res = await bridge.callTool<{ planLimits?: unknown; error?: string }>("app_plan_usage", {
      refresh,
    });
    if (seq !== this.planUsageSeq) return;
    const limits = normalizePlanLimits(res.planLimits);
    if (limits) {
      this.state.planLimits = limits;
      this.renderSpendingControls();
    }
    if (res.error || res.planLimits === undefined) {
      throw new Error(res.error || "Could not read the Claude usage.");
    }
  }

  /** The terminal was closed. Only the CLI knows whether the sign-in worked. */
  private async checkSignIn(provider: SignInProvider): Promise<void> {
    try {
      if (provider === "gemini") {
        const status = await this.loadGemini(true);
        this.quotaView.reloadGemini();
        this.showToast(
          status.installed && status.signedIn
            ? "Signed in to Gemini"
            : status.installed
              ? "Antigravity CLI is installed, but not signed in to Gemini yet."
              : status.error || "The Antigravity CLI (agy) was not found yet."
        );
        return;
      }
      const res = await bridge.callTool<{ cli?: unknown }>("app_sign_in", {
        provider: "claude",
        action: "check",
      });
      if (!res.cli) throw new Error("Could not check the Claude sign-in.");
      this.state.cli = normalizeCli(res.cli);
      this.renderAllStaticControls();
      this.renderCliDetails();
      const { installed, authenticated } = this.state.cli;
      if (installed && authenticated) this.quotaView.reloadPlan();
      this.showToast(
        !installed
          ? "The terminal version of Claude Code (CLI) was not found yet."
          : authenticated
            ? "Signed in to Claude"
            : "Claude Code is installed, but not signed in yet."
      );
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "Could not check the sign-in.");
    }
  }

  /** For the welcome screens; null when Claude is ready, or not checked yet. */
  private buildSignInCard(): HTMLElement | null {
    const { installed, authenticated } = this.state.cli;
    if (!this.stateLoaded || (installed && authenticated)) return null;
    const card = el("div", "cc-sign-in-card");
    const text = el("div", "cc-sign-in-text");
    text.append(
      el("strong", "", installed ? "Sign in to Claude" : "Claude Code for the terminal is needed")
    );
    if (!installed) text.append(el("span", "", CLI_NEEDED));
    text.append(
      el(
        "span",
        "",
        !bridge.vscode
          ? "Open the setup guide for the commands."
          : installed
            ? "A terminal opens, and your browser completes the sign-in."
            : "Click Install: a terminal opens and runs the official installer. When it finishes, close the terminal and sign in."
      )
    );
    if (!installed) text.append(el("span", "", "Gemini chats can be used without Claude."));
    if (bridge.vscode) {
      card.append(text, this.createSignInButton("claude", true));
    } else {
      const guide = el("button", "cc-btn-primary cc-sign-in-btn", "Open setup") as HTMLButtonElement;
      guide.type = "button";
      guide.addEventListener("click", () => this.openSetupModal());
      card.append(text, guide);
    }
    return card;
  }

  private buildMetaFooter(item: ChatStreamItem): HTMLElement {
    const footer = el("div", "cc-meta-footer");
    const parts = [this.ranLabel(item.ran, item.pick)].filter(Boolean);
    if (typeof item.durationMs === "number") {
      parts.push(`${(item.durationMs / 1000).toFixed(1)}s`);
    }
    const usageText = describeUsage(item.usage, item.costUsd);
    if (usageText) {
      parts.push(usageText);
      footer.title = usageTooltip(item.usage);
    }
    if (item.pick) {
      const instead = `Instead of ${this.pickedFrom(item.pick)}. ${PICK_HINT}`;
      footer.title = [instead, footer.title].filter(Boolean).join("\n\n");
    }
    // Older chats saved the time and cost again as text.
    if (item.text && !item.text.startsWith("Completed in ")) {
      parts.push(item.text);
    }
    footer.textContent = parts.join(" · ");
    return footer;
  }

  /* ========================================================================
     TEAMWORK TAB — Parallel Claude Swarm Launcher, Graph, Roster & Board
     ======================================================================== */
  /** Goes to an empty Teamwork tab, with a goal ready to be sent. */
  private openTeamGoal(goal: string): void {
    this.switchTab("teamwork");
    this.startNewTeam();
    if (goal) this.teamComposer.setText(goal);
  }

  private teamWorkspacePath(): string {
    return this.activeRun?.workspacePath || this.state.config.workspacePath;
  }

  private showTeamRun(runId: string | null): void {
    this.stopTeamPollingTimer();
    this.teamPollRetry = { delay: 0, at: 0 };
    this.activeRunId = runId;
    this.activeRun = this.state.teamRuns.find((r) => r.id === runId) || null;
    this.teamMembers = [];
    this.teamBoardBySeq.clear();
    this.teamHighestSeq = 0;
    this.openAgent = null;
    this.graphSignature = "";
    this.comparisonEl.open = false;
    this.teamApprovalCard.update([]);
    this.teamConversation.clear();
    this.feedTeamHistory();
    this.setTeamTarget("team");
    this.renderTeam(true);
  }

  private startNewTeam(): void {
    this.showTeamRun(null);
    this.renderAllStaticControls();
    this.teamComposer.focus();
  }

  private selectTeamRun(runId: string): void {
    if (this.activeRunId !== runId) this.showTeamRun(runId);
    void this.pollTeamRun(true);
  }

  private callTeamContext(action: "get" | "clear", workspacePath: string): Promise<unknown> {
    return bridge.callTool("app_team_context", {
      action,
      ...(workspacePath ? { workspacePath } : {}),
    });
  }

  private openTeamHistory(): void {
    this.teamHistory.open();
    // Teams that kept working while another was shown
    void bridge
      .callTool("app_get_state", {})
      .then((raw) => {
        const next = normalizeAppState(raw);
        if (!next) return;
        this.state.teamRuns = next.teamRuns;
        this.renderTeam(false);
      })
      .catch(() => {});
  }

  private runTeamSlashCommand(cmd: string, remainder: string): void {
    switch (cmd) {
      case "/plan":
        void this.setPermissionMode("plan");
        this.showToast("Switched to Plan (Read-Only) mode");
        break;
      case "/review":
        if (!remainder.trim()) this.teamComposer.setText(REVIEW_PROMPT);
        break;
      case "/continue":
        this.teamComposer.setText(remainder.trim());
        void this.resumeTeam();
        break;
      case "/remote-control":
      case "/rc":
        this.teamComposer.setText(remainder.trim());
        void this.turnOnRemoteControl();
        break;
      case "/new":
        this.startNewTeam();
        return;
      case "/resume":
      case "/history":
        this.openTeamHistory();
        return;
    }
    this.teamComposer.focus();
  }

  private async turnOnRemoteControl(): Promise<void> {
    await this.saveConfigPatch({ remoteControl: true });
    // A failed save has already said why
    if (this.state.config.remoteControl) {
      this.showToast("Remote Control is on. It applies from the next turn.");
    }
  }

  /** The first message starts a team; the next ones go to it, or to the chosen agent. */
  private async sendToTeam(text: string, files: OutgoingAttachment[]): Promise<boolean> {
    const attachments = attachmentArgs(files);
    if (this.activeRunId) {
      const runId = this.activeRunId;
      await bridge.callTool("app_team_message", {
        runId,
        target: this.teamTarget,
        message: text,
        attachments,
      });
      if (this.activeRunId === runId) {
        this.setTeamTarget("team");
        await this.pollTeamRun(true);
        this.ensureTeamPolling();
      }
      return true;
    }

    const res = await bridge.callTool<{ runId?: string }>("app_team_start", {
      goal: text,
      attachments,
      workspacePath: this.state.config.workspacePath || undefined,
      permissionMode: this.state.config.permissionMode,
    });
    if (!res.runId) return false;
    // Another team may have been opened meanwhile
    if (!this.activeRunId) this.selectTeamRun(res.runId);
    return true;
  }

  private ensureTeamPolling(): void {
    if (this.teamPollTimer !== null) return;
    this.teamPollTimer = window.setInterval(() => {
      if (Date.now() >= this.teamPollRetry.at) void this.pollTeamRun(false);
    }, TEAM_POLL_MS);
  }

  private stopTeamPollingTimer(): void {
    if (this.teamPollTimer !== null) {
      window.clearInterval(this.teamPollTimer);
      this.teamPollTimer = null;
    }
  }

  private async pollTeamRun(forceScroll: boolean): Promise<void> {
    if (!this.activeRunId || this.teamPollInFlight) return;
    this.teamPollInFlight = true;
    const requestedRunId = this.activeRunId;
    const requestedAgent = this.openAgent;

    try {
      // The output of an agent is long, so only the one on screen is asked for
      const args: Record<string, unknown> = { runId: requestedRunId, outputOf: requestedAgent ?? "" };
      if (this.teamHighestSeq > 0) {
        args.sinceSeq = this.teamHighestSeq;
      }

      const raw = await bridge.callTool<{
        run?: unknown;
        members?: unknown[];
        board?: unknown[];
        approvals?: unknown;
        nextSeq?: number;
        planLimits?: unknown;
      }>("app_team_poll", args);

      if (this.activeRunId !== requestedRunId) return;

      this.teamPollRetry = { delay: 0, at: 0 };
      this.state.planLimits = normalizePlanLimits(raw.planLimits) ?? this.state.planLimits;
      // Before the summary, which keeps a copy of who is in the team
      if (Array.isArray(raw.members)) {
        this.teamMembers = raw.members.map(normalizeTeamMember);
      }

      if (raw.run) {
        const normRun = normalizeTeamRunSummary(raw.run);
        this.activeRun = normRun;
        this.upsertTeamRunSummary(normRun);
      }

      if (Array.isArray(raw.board)) {
        let newPrompts = false;
        raw.board.forEach((post, idx) => {
          const normPost = normalizeBoardPost(post, this.teamHighestSeq + idx + 1);
          if (normPost.from === "user" && !this.teamBoardBySeq.has(normPost.seq)) newPrompts = true;
          this.teamBoardBySeq.set(normPost.seq, normPost);
          if (normPost.seq > this.teamHighestSeq) {
            this.teamHighestSeq = normPost.seq;
          }
        });
        if (newPrompts) this.feedTeamHistory();
      }

      const active = this.activeRun
        ? isTeamStatusActive(this.activeRun.status)
        : false;
      if (active) {
        this.ensureTeamPolling();
      } else {
        this.stopTeamPollingTimer();
      }

      const follow = forceScroll || isNearBottom(this.teamConversation.element);
      this.teamApprovalCard.update(normalizeApprovals(raw.approvals));
      this.renderTeam(follow);
      this.renderControlsIfChanged();
    } catch (err) {
      if (this.activeRunId !== requestedRunId) return;
      // A team that was never read may be working too
      if ((!this.activeRun || isTeamStatusActive(this.activeRun.status)) && !isNotFound(err)) {
        this.teamPollRetry = nextRetry(this.teamPollRetry);
        this.ensureTeamPolling();
      } else {
        this.stopTeamPollingTimer();
      }
    } finally {
      this.teamPollInFlight = false;
      // Another team or agent was opened while this answer was on its way
      if (this.activeRunId && this.activeRunId !== requestedRunId) void this.pollTeamRun(true);
      else if (this.openAgent && this.openAgent !== requestedAgent) void this.pollTeamRun(false);
    }
  }

  private upsertTeamRunSummary(run: TeamRunSummary): void {
    const idx = this.state.teamRuns.findIndex((r) => r.id === run.id);
    // The poll sends the members apart from the run
    const members =
      run.id === this.activeRunId && this.teamMembers.length > 0
        ? this.teamMembers.map(({ name, role, status, taskTitle }) => ({
            name,
            role,
            status,
            taskTitle,
          }))
        : (this.state.teamRuns[idx]?.members ?? run.members);
    const entry = { ...run, members };
    if (idx >= 0) {
      this.state.teamRuns[idx] = entry;
    } else {
      this.state.teamRuns.unshift(entry);
    }
  }

  private async stopTeamRun(memberName?: string): Promise<void> {
    if (!this.activeRunId) return;
    try {
      const payload: Record<string, unknown> = { runId: this.activeRunId };
      if (memberName) {
        payload.memberName = memberName;
      }
      await bridge.callTool("app_team_stop", payload);
      this.showToast(
        memberName ? `Stopped @${stripAt(memberName)}` : "Stopped the team"
      );
      await this.pollTeamRun(false);
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Failed to stop Teamwork agent."
      );
    }
  }

  private setTeamTarget(target: string): void {
    this.teamTarget = target;
    this.teamTargetEl.classList.toggle("is-hidden", target === "team");
    this.teamTargetEl.textContent = "";
    if (target !== "team") {
      const clear = el("button", "cc-btn-xs", "✕") as HTMLButtonElement;
      clear.type = "button";
      clear.title = "Write to the whole team";
      clear.setAttribute("aria-label", clear.title);
      clear.addEventListener("click", () => {
        this.setTeamTarget("team");
        this.teamComposer.focus();
      });
      this.teamTargetEl.append(el("span", "", `To ${formatHandle(target)}`), clear);
    }
  }

  private showAgent(name: string | null): void {
    this.openAgent = name === null ? null : stripAt(name);
    this.renderTeamGraph();
    this.renderAgentPanel();
    if (this.openAgent) void this.pollTeamRun(false);
  }

  private renderAgentPanel(): void {
    const member = this.teamMembers.find((m) => stripAt(m.name) === this.openAgent);
    this.agentPanel.show(member);
    this.renderRemoteLink(this.agentRemoteLink, member?.remoteUrl);
  }

  private renderTeam(forceScroll: boolean): void {
    const run = this.activeRun;
    const active = run !== null && isTeamStatusActive(run.status);

    this.teamTitleEl.textContent = run?.goal ?? (this.activeRunId ? "Loading…" : "New team");
    this.teamTitleEl.title = run ? [run.goal, run.workspacePath].filter(Boolean).join(" · ") : "";
    this.teamHistory.setPanelSessions(
      this.state.teamRuns.map((r) => ({
        id: r.id,
        title: r.goal,
        model: "",
        status: isTeamStatusActive(r.status) ? "running" : r.status,
        updatedAt: r.updatedAt,
      }))
    );
    this.teamHistory.setActive(this.activeRunId);

    this.teamComposer.setRunning(active);
    this.teamComposer.setPlaceholder(
      !this.activeRunId
        ? TEAM_GOAL_PLACEHOLDER
        : active
          ? "Tell the team something while it works…"
          : "Ask the team for a change or a next step…"
    );
    this.teamHeadEl.classList.toggle("is-hidden", !run);
    this.renderAgentPanel();
    this.renderResumeBar(this.teamResumeBar, run, this.activeRunId, active);
    this.renderRemoteLink(this.teamRemoteLink, run?.remoteUrl);

    if (!run) {
      if (!this.activeRunId) this.teamConversation.showEmpty(this.buildTeamWelcome());
      return;
    }

    const phase = describePhase(run, this.teamMembers);
    this.teamStatusEl.className = `cc-status-pill status-${classifyMemberStatus(run.status)}`;
    this.teamStatusEl.textContent = phase;
    this.teamStatusEl.title = run.error || "";
    const { usage, costUsd } = teamSpending(run, this.teamMembers);
    this.teamUsageEl.textContent = describeUsage(usage, costUsd);
    const earlier = run.pastUsage ? totalTokens(run.pastUsage) : 0;
    this.teamUsageEl.title = [
      usageTooltip(usage),
      ...(earlier > 0 ? [`Earlier requests: ${formatTokens(earlier)} tokens`] : []),
    ].join("\n");

    this.renderComparison(run, active);
    this.renderTeamGraph();
    this.teamConversation.update(
      this.teamMembers,
      this.teamBoardBySeq.values(),
      active,
      run.status === "error" ? run.error : undefined,
      forceScroll
    );
  }

  /** The finished run against one model alone. Redrawn only when it changes, so it stays as it is. */
  private renderComparison(run: TeamRunSummary, active: boolean): void {
    const lead = this.teamMembers.find((m) => m.role === "lead" && hasUsage(m));
    const model = lead ? leadModelName(selectedLead(run, lead), this.state.models) : "";
    const doneBy = lead && run.leadPlan ? leadModelName(lead, this.state.models) : undefined;
    const prompt = active || !lead ? null : compareCurrentPrompt(run, this.teamMembers);
    const line = active || !lead ? null : leadOnlySummary(this.teamMembers, model, doneBy);
    this.comparisonEl.classList.toggle("is-hidden", !prompt && !line);
    if (!prompt && !line) return;

    const hasEarlier = run.pastUsage !== undefined && totalTokens(run.pastUsage) > 0;
    const whole = prompt && hasEarlier ? compareWithSingleModel(run, this.teamMembers) : null;
    const hasGemini = this.teamMembers.some((m) => hasUsage(m) && usesGemini(m));
    const signature = JSON.stringify([line, prompt, whole, model, hasGemini]);
    if (signature === this.comparisonSignature) return;
    this.comparisonSignature = signature;

    // A lead-only prompt has nothing to open
    this.comparisonEl.classList.toggle("is-line", !prompt);
    const summary = el("summary", "", prompt ? comparisonSummary(prompt, model) : line!);
    if (!prompt) {
      summary.tabIndex = -1;
      this.comparisonEl.replaceChildren(summary);
      return;
    }

    let hasPrice = false;
    const buildTable = ({ team, single }: TeamComparison, title?: string) => {
      const priced = team.costUsd !== undefined && single.costUsd !== undefined;
      hasPrice ||= priced;
      const row = (cellTag: "th" | "td", name: string, tokens: string, cost: string) => {
        const tr = el("tr");
        const head = el("th", "", name) as HTMLTableCellElement;
        head.scope = cellTag === "th" ? "col" : "row";
        tr.append(head, el(cellTag, "", tokens));
        if (priced) tr.append(el(cellTag, "", cost));
        return tr;
      };
      const table = el("table");
      if (title) table.append(el("caption", "", title));
      const head = el("thead");
      head.append(row("th", "", "Tokens", "API price"));
      const body = el("tbody");
      body.append(
        row("td", "Team", formatTokens(team.tokens), formatPrice(team.costUsd)),
        row("td", `${model} alone`, formatTokens(single.tokens), formatPrice(single.costUsd)),
        row(
          "td",
          "Difference",
          describeDifference(team.tokens, single.tokens, "fewer"),
          describeDifference(team.costUsd ?? 0, single.costUsd ?? 0, "less")
        )
      );
      table.append(head, body);
      return table;
    };
    const tables = whole
      ? [buildTable(prompt, "This prompt"), buildTable(whole, "Whole conversation")]
      : [buildTable(prompt)];

    const notes = [
      "Estimate, not a measurement: assumes the same steps in one conversation. Most tokens are cache reads, which cost much less.",
    ];
    if (whole) {
      notes.push(
        "Earlier prompts count the same on both sides, so the difference for the whole conversation is understated."
      );
    }
    if (hasGemini && hasPrice) notes.push("The cost of Gemini agents is not in the team price.");
    this.comparisonEl.replaceChildren(summary, ...tables, ...notes.map((note) => el("p", "", note)));
  }

  /** Redrawn only when it changes, so a click is never lost to an update. */
  private renderTeamGraph(): void {
    const width = this.graphEl.clientWidth;
    if (!this.activeRun || width === 0) return;
    const compact = width < GRAPH_COMPACT_BELOW;
    const signature = JSON.stringify([
      compact,
      this.openAgent,
      this.activeRun.status,
      // Tokens are left out: they are updated in place below
      this.teamMembers.map((m) => [
        m.name,
        m.status,
        m.taskTitle,
        agentModelName(m, this.state.models),
        m.effort,
      ]),
    ]);
    if (signature === this.graphSignature) {
      updateGraphUsage(this.graphEl, this.teamMembers, this.state.models);
      return;
    }
    this.graphSignature = signature;
    this.graphEl.replaceChildren(
      renderPipelineGraph(this.teamMembers, this.activeRun.status, {
        compact,
        selected: this.openAgent,
        models: this.state.models,
        onSelectMember: (name) =>
          this.showAgent(stripAt(name) === this.openAgent ? null : name),
      })
    );
  }

  private buildTeamWelcome(): HTMLElement {
    const card = el("div", "cc-welcome");
    const head = el("div", "cc-welcome-head");
    const icon = el("div", "cc-welcome-icon");
    icon.appendChild(createClaudeSparkSvg(20));
    const titles = el("div");
    titles.append(
      el("h2", "", "Teamwork"),
      el(
        "p",
        "",
        "Write a goal below. One agent plans it, several work at the same time, and another checks the result. For small changes, the Code tab spends less."
      )
    );
    head.append(icon, titles);
    card.appendChild(head);
    const signInCard = this.buildSignInCard();
    if (signInCard) card.appendChild(signInCard);
    return card;
  }

  /* ========================================================================
     SETTINGS / MODELS TAB
     ======================================================================== */
  private renderSettingsView(): void {
    const wrap = this.settingsScrollEl;
    wrap.textContent = "";
    const { cli, config, lastModelsSync } = this.state;
    const models = this.modelVersions();

    // Author and version, first so it shows without scrolling
    const authorCard = el("div", "cc-card cc-author-card");
    const authorHead = el("h3", "");
    authorHead.appendChild(el("span", "", "Claude Code + Teamwork"));
    if (APP_VERSION !== "dev") {
      const version = el("span", "cc-app-version", APP_VERSION_LABEL);
      version.title = APP_VERSION_TOOLTIP;
      authorHead.appendChild(version);
    }
    authorCard.append(authorHead, el("p", "", "Created by Eduardo Betezek Monteiro"));
    wrap.append(authorCard, this.updatesCard.element, this.buildRemoteControlCard());

    // 1. Gemini / Claude Separation Reminder Card
    const geminiCard = el("div", "cc-card cc-gemini-callout");
    geminiCard.append(
      el("h3", "", "Claude Here · Gemini in Regular Antigravity Chat"),
      el(
        "p",
        "",
        "The team lead and the verifier use your Claude CLI account, and so do chats and workers, unless you choose a Gemini model for them. Gemini uses your Google account. Your normal Antigravity chat stays Gemini: switch back anytime by typing in the standard Antigravity chat pane."
      )
    );
    wrap.appendChild(geminiCard);

    // 2. Default Models & Custom Model IDs Card
    const modelsCard = el("div", "cc-card");
    const mHead = el("h3", "");
    mHead.append(
      el("span", "", `Dynamic Claude Models (${models.length})`),
      (() => {
        const syncBtn = el(
          "button",
          "cc-btn-xs",
          this.syncingModels ? "↻ Syncing…" : "↻ Sync New Models"
        ) as HTMLButtonElement;
        syncBtn.type = "button";
        syncBtn.disabled = this.syncingModels;
        syncBtn.addEventListener("click", () => void this.refreshModels());
        return syncBtn;
      })()
    );

    const syncNote = el(
      "p",
      "",
      `Automatically discovers newly released Claude models from your local CLI, Anthropic API, and live catalog. Last sync: ${
        lastModelsSync ? formatTimeShort(lastModelsSync) : "Auto on startup"
      }${
        this.lastSourcesChecked.length > 0
          ? ` (${this.lastSourcesChecked.join(", ")})`
          : ""
      }`
    );

    const defaultSelectRow = el("div", "cc-field");
    defaultSelectRow.appendChild(el("label", "", "Default model"));
    const defSelect = el("select", "cc-select") as HTMLSelectElement;
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = `${m.label}${m.isNew ? " [NEW]" : ""} — ${m.id} (${formatSourceLabel(m.source)})`;
      defSelect.appendChild(opt);
    }
    if (!models.some((m) => m.id === config.defaultModel)) {
      const opt = document.createElement("option");
      opt.value = config.defaultModel;
      opt.textContent = this.modelLabel(config.defaultModel) || "Choose a model";
      defSelect.appendChild(opt);
    }
    defSelect.value = config.defaultModel;
    defSelect.addEventListener("change", () => {
      void this.selectDefaultModel(defSelect.value);
    });
    defaultSelectRow.appendChild(defSelect);

    // Add Custom Model Form
    const addCustomRow = el("div", "cc-cmd-copy-row");
    const customInput = el("input", "cc-input-sm") as HTMLInputElement;
    customInput.type = "text";
    customInput.placeholder =
      "Add any brand-new or preview Claude model ID (e.g. claude-sonnet-6-0-20270501)";
    const addBtn = el(
      "button",
      "cc-btn-primary",
      "+ Add Custom Model"
    ) as HTMLButtonElement;
    addBtn.type = "button";
    const submitCustom = async (): Promise<void> => {
      const id = customInput.value.trim();
      if (!id) return;
      customInput.value = "";
      await this.saveConfigPatch({ customModelId: id });
      this.showToast(`Saved custom model ID: ${id}`);
    };
    customInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void submitCustom();
      }
    });
    addBtn.addEventListener("click", () => void submitCustom());
    addCustomRow.append(customInput, addBtn);

    // Custom Model Chips (from config.customModelIds or models with source === "custom")
    const customIds = new Set<string>(config.customModelIds || []);
    for (const m of models) {
      if (m.source === "custom") customIds.add(m.id);
    }

    const chipsWrap = el("div", "cc-custom-models-chips");
    for (const cid of customIds) {
      const chip = el("span", "cc-chip");
      chip.appendChild(document.createTextNode(cid));
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.title = `Remove ${cid}`;
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", () => {
        void this.saveConfigPatch({ removeCustomModelId: cid });
      });
      chip.appendChild(rmBtn);
      chipsWrap.appendChild(chip);
    }

    modelsCard.append(mHead, syncNote, defaultSelectRow, addCustomRow);
    if (customIds.size > 0) {
      modelsCard.appendChild(chipsWrap);
    }
    wrap.appendChild(modelsCard);

    // 3. Optional Anthropic API Key Card
    const apiCard = el("div", "cc-card");
    const apiHead = el("h3", "");
    apiHead.append(
      el("span", "", "Optional Anthropic API Key (Direct /v1/models Query)"),
      el(
        "span",
        `cc-badge ${config.hasApiKey ? "source-api" : ""}`,
        config.hasApiKey ? "● API Key Configured" : "Optional — Not Required"
      )
    );
    const apiDesc = el(
      "p",
      "",
      "Completely optional: Claude Pro, Max, and Team subscriptions work via `claude` CLI login without any API key. Providing an API key enables direct authenticated queries to Anthropic's `/v1/models` endpoint."
    );
    const apiRow = el("div", "cc-cmd-copy-row");
    const apiInput = el("input", "cc-input-sm") as HTMLInputElement;
    apiInput.type = "password";
    apiInput.placeholder = config.hasApiKey
      ? "•••••••••••••••• (Enter new key to replace)"
      : "sk-ant-... (optional)";
    const saveKeyBtn = el("button", "cc-btn-xs", "Save Key") as HTMLButtonElement;
    saveKeyBtn.type = "button";
    saveKeyBtn.addEventListener("click", async () => {
      const k = apiInput.value.trim();
      if (!k) return;
      apiInput.value = "";
      await this.saveConfigPatch({ anthropicApiKey: k });
      this.showToast("Anthropic API key saved.");
    });
    apiRow.append(apiInput, saveKeyBtn);

    if (config.hasApiKey) {
      const clearKeyBtn = el(
        "button",
        "cc-btn-xs",
        "Clear Key"
      ) as HTMLButtonElement;
      clearKeyBtn.type = "button";
      clearKeyBtn.addEventListener("click", async () => {
        await this.saveConfigPatch({ anthropicApiKey: "" });
        this.showToast("Cleared stored Anthropic API key.");
      });
      apiRow.appendChild(clearKeyBtn);
    }

    apiCard.append(apiHead, apiDesc, apiRow);
    wrap.appendChild(apiCard);

    // 4. Cross-Platform CLI Diagnostics Card
    const diagCard = el("div", "cc-card");
    const diagHead = el("h3", "");
    diagHead.append(
      el("span", "", "Cross-Platform Claude CLI Diagnostics (macOS & Windows)"),
      (() => {
        const btns = el("span", "cc-composer-actions");
        const guideBtn = el(
          "button",
          "cc-btn-xs",
          "Setup Guide"
        ) as HTMLButtonElement;
        guideBtn.type = "button";
        guideBtn.addEventListener("click", () => this.openSetupModal());

        const recheckBtn = el(
          "button",
          "cc-btn-xs",
          "↻ Re-check CLI"
        ) as HTMLButtonElement;
        recheckBtn.type = "button";
        recheckBtn.addEventListener("click", () => void this.fetchFullState());
        btns.append(guideBtn, recheckBtn);
        return btns;
      })()
    );

    const kv = el("div", "cc-kv-grid");
    const rows: Array<[string, string]> = [
      ["Platform", formatPlatformName(cli.platform)],
      ["CLI Installed", cli.installed ? "Yes ✓" : "Not detected"],
      ["Extension Version", APP_VERSION],
      ["CLI Version", cli.version || "—"],
      ["Binary Path", cli.binaryPath || "Not found on PATH"],
      [
        "Auth Status",
        cli.authenticated ? "Authenticated ✓" : cli.authHint || "Login needed",
      ],
      [
        "Last Model Sync",
        lastModelsSync ? String(lastModelsSync) : "Startup cache",
      ],
    ];
    for (const [k, v] of rows) {
      kv.append(el("div", "cc-kv-key", k), el("div", "cc-kv-val", v));
    }

    diagCard.append(diagHead, kv);
    wrap.appendChild(diagCard);
  }

  private buildRemoteControlCard(): HTMLElement {
    const card = el("div", "cc-card cc-remote-card");
    const label = el("label", "cc-checkbox-label");
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.className = "cc-switch";
    toggle.setAttribute("role", "switch");
    toggle.checked = this.state.config.remoteControl;
    toggle.addEventListener("change", () => {
      // A save that fails leaves the switch showing what is really set
      void this.saveConfigPatch({ remoteControl: toggle.checked }).then(() => {
        toggle.checked = this.state.config.remoteControl;
      });
    });
    label.append(toggle, el("span", "", "Show chats and teams in Remote Control"));
    card.append(
      el("h3", "", "Remote Control"),
      label,
      el(
        "p",
        "",
        "Follow and answer them in the Claude app or at claude.ai/code. Needs a Claude account sign-in, not an API key. Anyone signed in to your account can control them."
      )
    );
    return card;
  }

  /* ========================================================================
     macOS + Windows Claude CLI Setup Guide Modal & Toasts
     ======================================================================== */
  private openSetupModal(): void {
    this.setModelPopoverOpen(false);
    this.setupReturnFocus = document.activeElement as HTMLElement | null;
    this.setupModalOpen = true;
    this.renderSetupModalContent();
    this.modalBackdropEl.classList.remove("is-hidden");
    // Starts the Antigravity CLI, so only when this window opens
    if (!this.geminiStatus || this.geminiStatus.error) {
      void this.loadGemini(false).catch(() => {});
    }
    this.modalBodyEl.focus();
  }

  private closeSetupModal(): void {
    this.setupModalOpen = false;
    this.modalBackdropEl.classList.add("is-hidden");
    this.setupReturnFocus?.focus();
    this.setupReturnFocus = null;
  }

  /** State of one account, with its install or sign-in button while it is not ready. */
  private buildAccountRow(provider: SignInProvider): HTMLElement {
    const claude = provider === "claude";
    const status = claude
      ? this.stateLoaded
        ? { installed: this.state.cli.installed, signedIn: this.state.cli.authenticated }
        : null
      : this.geminiStatus;
    const ready = Boolean(status?.installed && status.signedIn);
    let text = !status
      ? "Checking…"
      : !status.installed
        ? claude
          ? "Terminal version (CLI) not installed"
          : "Not installed"
        : status.signedIn
          ? "Ready ✓"
          : "Not signed in";
    // "Not installed" already says it all
    const failure =
      claude || status?.installed === false ? "" : this.geminiFailure || this.geminiStatus?.error;
    if (failure) text = status ? `${text} · ${failure}` : failure;

    const row = el("div", "cc-card");
    row.append(el("h3", "", claude ? "Claude" : "Gemini"), el("p", "", text));
    if (claude && status && !status.installed) row.append(el("p", "", CLI_NEEDED));
    if (bridge.vscode && status && !ready) {
      row.append(
        this.createSignInButton(provider, true),
        el(
          "p",
          "",
          status.installed
            ? "A terminal opens, and your browser completes the sign-in. Close the terminal when it is done."
            : "A terminal opens and runs the install command. Close it when it is done, then sign in."
        )
      );
    }
    return row;
  }

  private renderSetupModalContent(): void {
    const hadFocus = this.modalBodyEl.contains(document.activeElement);
    this.modalBodyEl.textContent = "";
    if (hadFocus) this.modalBodyEl.focus();
    const { cli } = this.state;

    const head = el("div", "cc-modal-head");
    head.appendChild(el("h2", "", "Accounts & CLI Setup — Claude and Gemini"));
    const closeBtn = el("button", "cc-btn-xs", "✕ Close") as HTMLButtonElement;
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => this.closeSetupModal());
    head.appendChild(closeBtn);

    // Live Detection Banner
    const statusBanner = el("div", "cc-card");
    const statusText = cli.installed
      ? `● Detected Claude CLI ${cli.version || ""} at ${cli.binaryPath || "PATH"} (${
          cli.authenticated ? "Signed in ✓" : "Not signed in"
        })`
      : "⚠ The terminal version of Claude Code (CLI) was not detected yet. It is separate from the editor extension. Install it below on macOS or Windows:";
    const recheckBtn = el(
      "button",
      "cc-btn-xs",
      "↻ Re-detect CLI"
    ) as HTMLButtonElement;
    recheckBtn.type = "button";
    recheckBtn.addEventListener("click", () => {
      void this.fetchFullState();
      void this.loadGemini(true).catch(() => {});
    });
    const actions = el("div", "cc-composer-actions");
    actions.style.alignSelf = "flex-start";
    actions.appendChild(recheckBtn);
    if (cli.installed) {
      const updateBtn = el(
        "button",
        "cc-btn-xs",
        this.updatingCli ? "Updating…" : "Update Claude CLI"
      ) as HTMLButtonElement;
      updateBtn.type = "button";
      updateBtn.disabled = this.updatingCli;
      updateBtn.addEventListener("click", () => void this.updateCli());
      actions.appendChild(updateBtn);
    }
    statusBanner.append(el("div", "", statusText));
    statusBanner.append(actions);

    // Step 1A: macOS / Linux
    const macSection = el("div", "cc-field");
    macSection.appendChild(el("label", "", "1A. Install on macOS / Linux (Terminal)"));
    macSection.appendChild(
      createCopyCommandRow(
        cli.installCommands.mac || "curl -fsSL https://claude.ai/install.sh | bash"
      )
    );

    // Step 1B: Windows PowerShell + npm alternative
    const winSection = el("div", "cc-field");
    winSection.appendChild(
      el("label", "", "1B. Install on Windows (PowerShell)")
    );
    winSection.appendChild(
      createCopyCommandRow(
        cli.installCommands.windows || "irm https://claude.ai/install.ps1 | iex"
      )
    );
    if (cli.installCommands.windowsNpm) {
      const npmLabel = el(
        "label",
        "",
        "Alternative (Cross-Platform Node / npm):"
      );
      npmLabel.style.marginTop = "4px";
      winSection.append(npmLabel, createCopyCommandRow(cli.installCommands.windowsNpm));
    }

    // Step 2: Login
    const loginSection = el("div", "cc-field");
    loginSection.appendChild(
      el(
        "label",
        "",
        "2. Sign in with your Claude Account (Pro, Max, Team, or Console)"
      )
    );
    loginSection.appendChild(createCopyCommandRow("claude auth login"));
    loginSection.appendChild(
      el(
        "p",
        "cc-ws-label",
        "Run it in your terminal and finish in the browser, then click Re-detect CLI above."
      )
    );

    // Account isolation note
    const noteCard = el("div", "cc-card cc-gemini-callout");
    noteCard.appendChild(
      el(
        "p",
        "",
        "The team lead and the verifier use your own Claude account, and so do chats and workers, unless you choose a Gemini model for them. Gemini uses your Google account. Normal Antigravity chat windows stay Gemini, with no interference."
      )
    );

    this.modalBodyEl.append(
      head,
      this.buildAccountRow("claude"),
      this.buildAccountRow("gemini"),
      statusBanner,
      macSection,
      winSection,
      loginSection,
      noteCard
    );
  }

  private async updateCli(): Promise<void> {
    if (this.updatingCli) return;
    this.updatingCli = true;
    this.renderSetupModalContent();
    try {
      const res = await bridge.callTool<{ cli?: unknown; updated?: boolean }>(
        "app_update_cli",
        {},
        CLI_UPDATE_TIMEOUT_MS
      );
      if (res.cli) this.state.cli = normalizeCli(res.cli);
      const version = this.state.cli.version
        ? formatVersionShort(this.state.cli.version)
        : "the latest version";
      this.showToast(
        res.updated
          ? `Claude CLI updated to ${version}`
          : `Claude CLI is already up to date (${version})`
      );
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : "Could not update the Claude CLI.");
    } finally {
      this.updatingCli = false;
      this.renderAllStaticControls();
      this.renderCliDetails();
    }
  }

  private showToast(message: string): void {
    const t = el("div", "cc-toast", message);
    this.toastStackEl.appendChild(t);
    window.setTimeout(() => {
      if (t.parentNode) {
        t.parentNode.removeChild(t);
      }
    }, Math.max(3400, message.length * 60)); // enough to read it
  }
}

/* ==========================================================================
   Pure DOM Helpers & Formatting Utilities
   ========================================================================== */

/** The chat or team is gone, so asking again is useless. */
function isNotFound(err: unknown): boolean {
  return /(session|run) not found/i.test(err instanceof Error ? err.message : String(err));
}

/** Twice as long after each failure, up to the limit. */
function nextRetry({ delay }: PollRetry): PollRetry {
  const next = Math.min(POLL_RETRY_MAX_MS, delay * 2 || 500);
  return { delay: next, at: Date.now() + next };
}

function isNearBottom(box: HTMLElement): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 75;
}

function el(tag: string, className = "", text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createCopyCommandRow(command: string): HTMLElement {
  const row = el("div", "cc-cmd-copy-row");
  const code = document.createElement("code");
  code.textContent = command;

  const btn = el("button", "cc-btn-xs", "Copy") as HTMLButtonElement;
  btn.type = "button";
  btn.addEventListener("click", async () => {
    const ok = await copyTextSafe(command);
    btn.textContent = ok ? "Copied ✓" : "Copy";
    window.setTimeout(() => {
      btn.textContent = "Copy";
    }, 1500);
  });

  row.append(code, btn);
  return row;
}

function createModeIcon(paths: string[]): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "cc-mode-icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

function createSlidersSvg(size: number): SVGSVGElement {
  const svg = createModeIcon(["M2 5h6.5M12.5 5H14M2 11h1.5M7.5 11H14", "M12.5 5a2 2 0 1 1-4 0a2 2 0 1 1 4 0", "M7.5 11a2 2 0 1 1-4 0a2 2 0 1 1 4 0"]);
  svg.setAttribute("class", "cc-side-icon");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  return svg;
}

function createClockSvg(size: number): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18", "M12 7v5l3 2"]) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

function attachmentArgs(attachments: OutgoingAttachment[]) {
  if (attachments.length === 0) return undefined;
  return attachments.map(({ name, mediaType, data, size, previewDataUrl }) => ({
    name,
    mediaType,
    data,
    size,
    previewDataUrl,
  }));
}

function buildMessageAttachments(attachments: ChatItemAttachment[]): HTMLElement {
  const wrap = el("div", "cc-msg-attachments");
  for (const a of attachments) {
    if (a.previewDataUrl) {
      const img = document.createElement("img");
      img.className = "cc-msg-thumb";
      // The stream is rebuilt on every poll: decode in step with it to avoid flicker
      img.decoding = "sync";
      img.src = a.previewDataUrl;
      img.alt = a.name;
      img.title = a.name;
      wrap.appendChild(img);
    } else {
      const chip = el("span", "cc-msg-file");
      chip.title = a.name;
      chip.append(
        el("span", "cc-msg-file-name", a.name),
        el("span", "cc-msg-file-size", formatBytes(a.size))
      );
      wrap.appendChild(chip);
    }
  }
  return wrap;
}

function formatSourceLabel(source: string): string {
  switch ((source || "").toLowerCase()) {
    case "alias":
      return "Alias";
    case "cli":
      return "CLI";
    case "api":
      return "API";
    case "catalog":
    case "live":
      return "Live Catalog";
    case "custom":
      return "Custom";
    case "baseline":
      return "Built-in";
    default:
      return source || "Catalog";
  }
}

function formatVersionShort(ver: string): string {
  const m = ver.match(/v?\d+\.\d+(?:\.\d+)?/);
  return m ? (m[0].startsWith("v") ? m[0] : `v${m[0]}`) : ver;
}

function formatPlatformName(platform: string): string {
  switch (platform) {
    case "darwin":
      return "macOS (darwin)";
    case "win32":
      return "Windows (win32)";
    case "linux":
      return "Linux";
    default:
      return platform || "Unknown";
  }
}

function formatTimeShort(ts?: string | number | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatRelativeTime(ts?: string | number | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const minutes = Math.floor((Date.now() - d.getTime()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 60 * 24 * 7) return `${Math.floor(minutes / (60 * 24))}d`;
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function isTeamStatusActive(status: string): boolean {
  const s = (status || "").toLowerCase();
  return (
    s !== "done" &&
    s !== "stopped" &&
    s !== "error" &&
    s !== "completed" &&
    s !== "cancelled" &&
    s !== "idle"
  );
}

function describePhase(run: TeamRunSummary, members: TeamMember[]): string {
  const workers = members.filter((m) => m.role === "worker");
  const finished = workers.filter((m) => m.status === "done").length;
  switch (run.status.toLowerCase()) {
    case "planning":
      return "Planning…";
    case "executing":
      return workers.length > 0 ? `Working… ${finished}/${workers.length}` : "Working…";
    case "verifying":
      return "Checking…";
    case "fixing":
      return "Fixing…";
    case "done": {
      const verifier = members.find((m) => m.role === "verifier");
      if (verifier?.status === "done") return "Done and checked";
      return verifier?.status === "skipped" ? "Done by the lead" : "Done, not checked";
    }
    case "stopped":
      return "Stopped";
    case "error":
      return "Finished with problems";
    default:
      return run.status;
  }
}

function stripAt(name: string): string {
  return (name || "").replace(/^@+/, "");
}

function formatHandle(name: string): string {
  const clean = stripAt(name);
  return clean ? `@${clean}` : "@agent";
}

function extractToolFilePath(item: ChatStreamItem): string | undefined {
  if (item.filePath) return item.filePath;
  if (item.toolInput && typeof item.toolInput === "object") {
    const inp = item.toolInput;
    for (const key of ["file_path", "filePath", "path", "notebook_path"]) {
      if (typeof inp[key] === "string" && inp[key].trim()) {
        return inp[key] as string;
      }
    }
  }
  return undefined;
}

function extractBashCommand(
  toolInput?: Record<string, unknown> | string
): string | null {
  if (!toolInput) return null;
  if (typeof toolInput === "string") return toolInput;
  if (typeof toolInput.command === "string") return toolInput.command;
  if (typeof toolInput.cmd === "string") return toolInput.cmd;
  return null;
}

/** What a call does, in full. Empty when the tool name and the file already say it all. */
function describeToolItem(item: ChatStreamItem, command: string | null, filePath?: string): string {
  const input = item.toolInput;
  if (typeof input === "string" && input.trim()) return input.trim();
  // Tools without an input here come with a ready line, such as "run_command: ls"
  const text = item.text?.trim() ?? "";
  const prefix = `${item.toolName}:`;
  const readyLine = text.startsWith(prefix)
    ? text.slice(prefix.length).trim()
    : text === item.toolName
      ? ""
      : text;
  if (!input || typeof input === "string") return readyLine;

  const field = (...names: string[]) => {
    for (const name of names) {
      const value = input[name];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  };
  if (command !== null) return field("description") || command.trim() || readyLine;
  const pattern = field("pattern");
  if (pattern) return `"${pattern}"`;
  if (filePath) {
    const parts: string[] = [];
    if (typeof input.offset === "number") parts.push(`from line ${input.offset}`);
    if (typeof input.limit === "number") parts.push(`${input.limit} lines`);
    return parts.join(", ");
  }
  return field("description", "query", "url", "skill", "prompt") || readyLine;
}

function firstLineOf(text: string): string {
  return text.trim().split("\n", 1)[0];
}

/**
 * Finds the result of each call. Results carry no id, and those of calls made
 * together come after all of them, so each goes to the oldest call of its tool
 * still without one.
 */
function pairToolResults(items: ChatStreamItem[]): {
  resultOf: Map<number, ChatStreamItem>;
  paired: Set<number>;
} {
  const resultOf = new Map<number, ChatStreamItem>();
  const paired = new Set<number>();
  let waiting: ChatStreamItem[] = [];
  for (const item of items) {
    // A new message means that what was still open never finished
    if (item.role === "user") waiting = [];
    else if (item.kind === "tool_use" && item.output === undefined) waiting.push(item);
    else if (item.kind === "tool_result") {
      const at = waiting.findIndex(
        (use) => !item.toolName || !use.toolName || use.toolName === item.toolName
      );
      if (at < 0) continue;
      resultOf.set(waiting[at].seq, item);
      paired.add(item.seq);
      waiting.splice(at, 1);
    }
  }
  return { resultOf, paired };
}

function countLines(text: string): number {
  return text.split("\n").length;
}

// Bootstrap MCP App UI
const mountNode = document.getElementById("app");
if (mountNode) {
  const ui = new ClaudeTeamworkUI();
  void ui.mount(mountNode);
}
