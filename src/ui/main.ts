/* ==========================================================================
   Claude Code + Teamwork — Main MCP App Frontend Controller
   Replicates the Claude Code IDE extension experience + Multi-Agent Swarm UI.
   ========================================================================== */

import { formatBytes, type OutgoingAttachment } from "./attachments";
import { bridge, copyTextSafe } from "./bridge";
import { Composer } from "./composer";
import { classifyMemberStatus, renderPipelineGraph } from "./graph";
import { HistoryPanel, type NativeHistoryEntry } from "./history-panel";
import {
  buildFallbackDiffFromInput,
  createFileLinkButton,
  renderDiffBlock,
  renderMarkdown,
} from "./markdown";
import {
  EVERGREEN_ALIAS_IDS,
  normalizeAppState,
  normalizeBoardPost,
  normalizeChatItem,
  normalizeConfig,
  normalizeModel,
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
  type PermissionMode,
  type SaveConfigPayload,
  type TeamBoardPost,
  type TeamMember,
  type TeamRunSummary,
  type TeamSubTab,
  normalizePlanLimits,
} from "./types";
import { describePlan, describeUsage, sumUsage, usageTooltip } from "./usage-view";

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
];

const EFFORTS = [
  { id: "default", label: "Default" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

const PERMISSION_MODES: Array<{
  mode: PermissionMode;
  label: string;
  shortLabel: string;
  tip: string;
}> = [
  {
    mode: "plan",
    label: "Plan (Read-Only)",
    shortLabel: "Plan",
    tip: "Read, Glob, Grep only — never modifies files",
  },
  {
    mode: "edit",
    label: "Edit Files",
    shortLabel: "Edit",
    tip: "Read, Edit, Write, Glob, Grep",
  },
  {
    mode: "full",
    label: "Full Agent (Edit + Bash)",
    shortLabel: "Full",
    tip: "Read, Edit, Write, Glob, Grep, and Bash terminal commands",
  },
];

const MAX_WELCOME_RECENTS = 3;
const CHAT_POLL_MS = 650;
const TEAM_POLL_MS = 750;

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
      permissionMode: "edit",
      effort: "default",
      economy: false,
      maxWorkers: 3,
      useNativeAgentTeams: false,
      hasApiKey: false,
      customModelIds: [],
    },
    models: [
      { id: "default", label: "Auto — Latest Claude Default", source: "alias" },
      { id: "sonnet", label: "Claude Sonnet — Latest", source: "alias" },
      { id: "opus", label: "Claude Opus — Latest", source: "alias" },
      { id: "haiku", label: "Claude Haiku — Latest", source: "alias" },
      { id: "opusplan", label: "Opus Plan + Sonnet Execute", source: "alias" },
    ],
    lastModelsSync: null,
    sessions: [],
    teamRuns: [],
  };

  private activeTab: ActiveTab = "code";
  private teamSubTab: TeamSubTab = "roster";
  private modelPopoverOpen = false;
  private setupModalOpen = false;
  private syncingModels = false;
  private configSaveSeq = 0;

  // Code session runtime state
  private activeSessionId: string | null = null;
  private activeSession: ChatSessionSummary | null = null;
  private chatItemsBySeq = new Map<number, ChatStreamItem>();
  private chatHighestSeq = 0;
  private chatLiveText = "";
  private chatLiveThinking = "";
  private chatPollTimer: number | null = null;
  /** Changes whenever another chat is shown, so late replies for the previous one are dropped. */
  private chatViewId = 0;
  /** Changes on every request to go to another chat, so only the latest one wins. */
  private chatNavigation = 0;
  private chatPoll: { viewId: number; promise: Promise<void> } | null = null;
  private startupChatChosen = false;
  private welcomeRecentsViewId: number | null = null;
  private expandedThinkingKeys = new Set<string>();
  private expandedToolOutputKeys = new Set<string>();

  // Teamwork runtime state
  private launcherOpen = true;
  private activeRunId: string | null = null;
  private activeRun: TeamRunSummary | null = null;
  private teamMembers: TeamMember[] = [];
  private teamBoardBySeq = new Map<number, TeamBoardPost>();
  private teamHighestSeq = 0;
  private teamPollTimer: number | null = null;
  private teamPollInFlight = false;
  private expandedMemberNames = new Set<string>();
  private selectedBoardTarget = "@lead";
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
  private modelTriggerBtn!: HTMLButtonElement;
  private modelTriggerLabel!: HTMLElement;
  private modelPopover!: HTMLElement;
  private modelTriggerEffort!: HTMLElement;
  private effortLabelEl!: HTMLElement;
  private effortSlider!: HTMLInputElement;
  private economyCheckboxes: HTMLInputElement[] = [];
  private showMoreModels = false;
  private planPillEl!: HTMLElement;
  private teamUsageEl!: HTMLElement;
  private modelListEl!: HTMLElement;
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
  private historyPanel!: HistoryPanel;
  private welcomeRecentsEl: HTMLElement | null = null;

  // Teamwork View refs
  private teamRunsSelect!: HTMLSelectElement;
  private toggleLauncherBtn!: HTMLButtonElement;
  private launcherCardEl!: HTMLElement;
  private launcherGoalInput!: HTMLTextAreaElement;
  private leadModelSelect!: HTMLSelectElement;
  private workerModelSelect!: HTMLSelectElement;
  private verifierModelSelect!: HTMLSelectElement;
  private maxWorkersSelect!: HTMLSelectElement;
  private nativeTeamsCheckbox!: HTMLInputElement;
  private launchTeamBtn!: HTMLButtonElement;

  private teamWorkspaceEl!: HTMLElement;
  private teamGoalSummaryEl!: HTMLElement;
  private teamStatusBadgeEl!: HTMLElement;
  private teamStopGlobalBtn!: HTMLButtonElement;
  private pipelineWrapEl!: HTMLElement;
  private subtabRosterBtn!: HTMLButtonElement;
  private subtabBoardBtn!: HTMLButtonElement;
  private teamPanesEl!: HTMLElement;
  private rosterPaneEl!: HTMLElement;
  private boardFeedEl!: HTMLElement;
  private boardTargetSelect!: HTMLSelectElement;
  private boardMsgInput!: HTMLInputElement;
  private boardSendBtn!: HTMLButtonElement;
  private boardStopBtn!: HTMLButtonElement;

  // Settings View refs
  private settingsScrollEl!: HTMLElement;

  // Modal & Toasts refs
  private modalBackdropEl!: HTMLElement;
  private modalBodyEl!: HTMLElement;
  private toastStackEl!: HTMLElement;

  public async mount(mountEl: HTMLElement): Promise<void> {
    this.root = mountEl;
    this.buildShell();

    // Global click-outside handler for popovers
    document.addEventListener("click", (ev) => {
      const target = ev.target as Node | null;
      if (
        this.modelPopoverOpen &&
        target &&
        !this.modelPopover.contains(target) &&
        !this.modelTriggerBtn.contains(target)
      ) {
        this.setModelPopoverOpen(false);
      }
    });

    this.renderAllStaticControls();
    this.renderChatStream(true);
    this.renderTeamWorkspace(true);
    this.renderSettingsView();

    // Connect MCP App bridge (registers handlers BEFORE connect)
    const connected = await bridge.init({
      onToolInput: (args) => this.handleInitialToolInput(args),
      onToolResult: (payload) => this.handleInitialToolResult(payload),
      onToast: (msg) => this.showToast(msg),
    });

    if (connected) {
      await this.fetchFullState();
    }
  }

  private handleInitialToolInput(args: Record<string, unknown>): void {
    if (args.mode === "teamwork" || args.tab === "teamwork") {
      this.switchTab("teamwork");
    } else if (args.mode === "settings" || args.tab === "settings") {
      this.switchTab("settings");
    } else if (args.mode === "code" || args.tab === "code") {
      this.switchTab("code");
    }

    if (typeof args.prompt === "string" && args.prompt.trim()) {
      this.composer.setText(args.prompt);
    }
    if (typeof args.goal === "string" && args.goal.trim()) {
      this.launcherGoalInput.value = args.goal;
      this.switchTab("teamwork");
      this.setLauncherOpen(true);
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

    // On startup, reopen the latest chat
    if (!this.startupChatChosen && next.sessions.length > 0) {
      const running = next.sessions.find((s) => s.status === "running");
      const chosen = running || next.sessions[0];
      this.selectChatSession(chosen.id);
    }

    // Auto-select active teamwork run if one exists
    if (!this.activeRunId && next.teamRuns.length > 0) {
      const active = next.teamRuns.find((r) => isTeamStatusActive(r.status));
      const chosen = active || next.teamRuns[0];
      this.activeRunId = chosen.id;
      this.activeRun = chosen;
      this.launcherOpen = false;
      void this.pollTeamRun(true);
    }

    this.renderAllStaticControls();
    this.renderChatChrome();
    if (!this.activeSessionId) {
      this.renderChatStream(false);
    }
    this.renderTeamRunsSelector();
    this.renderSettingsView();
    if (this.setupModalOpen) {
      this.renderSetupModalContent();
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

    const codeTabBtn = el("button", "cc-mode-tab is-active") as HTMLButtonElement;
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

    this.tabButtons.set("code", codeTabBtn);
    this.tabButtons.set("teamwork", teamTabBtn);
    this.tabButtons.set("settings", settingsTabBtn);
    modeTabs.append(codeTabBtn, teamTabBtn, settingsTabBtn);

    this.cliPillBtn = el("button", "cc-cli-pill") as HTMLButtonElement;
    this.cliPillBtn.type = "button";
    this.cliPillBtn.title = "Open Claude CLI macOS & Windows Setup Guide";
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
    this.planPillEl = el("span", "cc-plan-pill is-hidden");
    headerSub.append(wsBar, this.wsSaveBtn, this.planPillEl);
    header.append(headerTop, headerSub);

    // 2. Dynamic Model Picker + Permission Bar
    this.controlBarEl = el("div", "cc-control-bar");
    this.modelGroupEl = el("div", "cc-model-group");
    this.modelPickerWrapEl = el("div", "cc-model-picker-wrap");

    this.modelTriggerBtn = el("button", "cc-model-trigger") as HTMLButtonElement;
    this.modelTriggerBtn.type = "button";
    this.modelTriggerLabel = el("span", "cc-model-trigger-label", "Model");
    const caret = el("span", "", "▾");
    this.modelTriggerEffort = el("span", "cc-model-trigger-effort");
    this.modelTriggerBtn.append(this.modelTriggerLabel, this.modelTriggerEffort, caret);
    this.modelTriggerBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.setModelPopoverOpen(!this.modelPopoverOpen);
    });

    // Rich Model Popover
    this.modelPopover = el("div", "cc-model-popover is-hidden");
    const popHead = el("div", "cc-model-popover-head");
    popHead.appendChild(el("span", "", "Claude Model Catalog"));
    this.syncModelsBtnPop = el(
      "button",
      "cc-btn-xs",
      "↻ Sync New Models"
    ) as HTMLButtonElement;
    this.syncModelsBtnPop.type = "button";
    this.syncModelsBtnPop.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.refreshModels();
    });
    popHead.appendChild(this.syncModelsBtnPop);

    this.modelListEl = el("div", "cc-model-list");

    const customBar = el("div", "cc-model-custom-bar");
    this.customModelQuickInput = el("input", "cc-input-sm") as HTMLInputElement;
    this.customModelQuickInput.type = "text";
    this.customModelQuickInput.placeholder =
      "+ Add Custom Model ID (e.g. claude-sonnet-5-0)";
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

    this.modelPopover.append(
      popHead,
      this.modelListEl,
      this.buildSpendingControls(),
      customBar
    );
    this.modelPickerWrapEl.append(this.modelTriggerBtn, this.modelPopover);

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

    // The same setting as one compact button, for the input on the Code tab
    this.modeCycleBtn = el("button", "cc-mode-cycle") as HTMLButtonElement;
    this.modeCycleBtn.type = "button";
    this.modeCycleBtn.addEventListener("click", () => this.cyclePermissionMode());

    // 3. Main Views Container
    const main = el("main", "cc-main");
    const codeView = this.buildCodeView();
    const teamView = this.buildTeamworkView();
    const settingsView = this.buildSettingsView();

    this.viewEls.set("code", codeView);
    this.viewEls.set("teamwork", teamView);
    this.viewEls.set("settings", settingsView);

    main.append(codeView, teamView, settingsView);

    // 4. Setup Modal & Toast Stack
    this.modalBackdropEl = el("div", "cc-modal-backdrop is-hidden");
    this.modalBackdropEl.addEventListener("click", (ev) => {
      if (ev.target === this.modalBackdropEl) {
        this.closeSetupModal();
      }
    });
    this.modalBodyEl = el("div", "cc-modal");
    this.modalBackdropEl.appendChild(this.modalBodyEl);

    this.toastStackEl = el("div", "cc-toast-stack");

    this.root.append(
      header,
      this.controlBarEl,
      main,
      this.modalBackdropEl,
      this.toastStackEl
    );
    this.placeModelControls(this.activeTab);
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

    topbar.append(historyBtn, this.sessionTitleEl, newSessionBtn);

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
      searchFiles: (query) => this.searchWorkspaceFiles(query),
      getWorkspacePath: () => this.chatWorkspacePath(),
      onToast: (message) => this.showToast(message),
    });
    this.composer.controlsSlot.appendChild(this.modeCycleBtn);
    this.composerDockEl = el("div", "cc-composer-dock");
    this.composerDockEl.appendChild(this.composer.element);

    view.append(
      topbar,
      this.chatStreamEl,
      this.composerDockEl,
      this.historyPanel.element
    );
    return view;
  }

  private buildTeamworkView(): HTMLElement {
    const view = el("section", "cc-view is-hidden");
    const container = el("div", "cc-team-container");

    // Top Runs Switcher Bar
    const runsBar = el("div", "cc-team-runs-bar");
    this.teamRunsSelect = el("select", "cc-team-runs-select") as HTMLSelectElement;
    this.teamRunsSelect.addEventListener("change", () => {
      const val = this.teamRunsSelect.value;
      if (!val) {
        this.setLauncherOpen(true);
      } else {
        this.selectTeamRun(val);
      }
    });

    this.toggleLauncherBtn = el(
      "button",
      "cc-btn-xs",
      "+ New Swarm Run"
    ) as HTMLButtonElement;
    this.toggleLauncherBtn.type = "button";
    this.toggleLauncherBtn.addEventListener("click", () => {
      this.setLauncherOpen(!this.launcherOpen);
    });
    runsBar.append(this.teamRunsSelect, this.toggleLauncherBtn);

    // Launcher Card
    this.launcherCardEl = el("div", "cc-launcher-card");
    const launcherHead = el("div", "cc-launcher-title");
    launcherHead.appendChild(
      el("span", "", "Launch Parallel Claude Teamwork Swarm")
    );
    const closeLauncherBtn = el("button", "cc-btn-xs", "Hide") as HTMLButtonElement;
    closeLauncherBtn.type = "button";
    closeLauncherBtn.addEventListener("click", () => {
      if (this.activeRunId) this.setLauncherOpen(false);
    });
    launcherHead.appendChild(closeLauncherBtn);

    this.launcherGoalInput = el(
      "textarea",
      "cc-launcher-textarea"
    ) as HTMLTextAreaElement;
    this.launcherGoalInput.placeholder =
      "Describe the goal for @lead to decompose into non-overlapping files/tasks across parallel @worker-* Claude agents + @verifier audit…";

    const roleGrid = el("div", "cc-launcher-grid");

    const leadField = el("div", "cc-field");
    leadField.appendChild(el("label", "", "Lead Model (@lead)"));
    this.leadModelSelect = el("select", "cc-select") as HTMLSelectElement;
    this.leadModelSelect.addEventListener("change", () => {
      void this.saveConfigPatch({ leadModel: this.leadModelSelect.value });
    });
    leadField.appendChild(this.leadModelSelect);

    const workerField = el("div", "cc-field");
    workerField.appendChild(el("label", "", "Worker Model (@worker-*)"));
    this.workerModelSelect = el("select", "cc-select") as HTMLSelectElement;
    this.workerModelSelect.addEventListener("change", () => {
      void this.saveConfigPatch({ workerModel: this.workerModelSelect.value });
    });
    workerField.appendChild(this.workerModelSelect);

    const verifierField = el("div", "cc-field");
    verifierField.appendChild(el("label", "", "Verifier Model (@verifier)"));
    this.verifierModelSelect = el("select", "cc-select") as HTMLSelectElement;
    this.verifierModelSelect.addEventListener("change", () => {
      void this.saveConfigPatch({ verifierModel: this.verifierModelSelect.value });
    });
    verifierField.appendChild(this.verifierModelSelect);

    const maxWField = el("div", "cc-field");
    maxWField.appendChild(el("label", "", "Max Parallel Workers"));
    this.maxWorkersSelect = el("select", "cc-select") as HTMLSelectElement;
    for (let n = 2; n <= 6; n++) {
      const opt = document.createElement("option");
      opt.value = String(n);
      opt.textContent = `${n} parallel workers`;
      this.maxWorkersSelect.appendChild(opt);
    }
    this.maxWorkersSelect.addEventListener("change", () => {
      const n = Number(this.maxWorkersSelect.value) || 3;
      void this.saveConfigPatch({ maxWorkers: n });
    });
    maxWField.appendChild(this.maxWorkersSelect);

    roleGrid.append(leadField, workerField, verifierField, maxWField);

    const launcherFooter = el("div", "cc-launcher-footer");
    const nativeLabel = el("label", "cc-checkbox-label");
    this.nativeTeamsCheckbox = document.createElement("input");
    this.nativeTeamsCheckbox.type = "checkbox";
    this.nativeTeamsCheckbox.addEventListener("change", () => {
      void this.saveConfigPatch({
        useNativeAgentTeams: this.nativeTeamsCheckbox.checked,
      });
    });
    nativeLabel.append(
      this.nativeTeamsCheckbox,
      document.createTextNode("Enable Native Agent Teams flag (EXPERIMENTAL)")
    );

    this.launchTeamBtn = el(
      "button",
      "cc-btn-primary",
      "Launch Teamwork ▸"
    ) as HTMLButtonElement;
    this.launchTeamBtn.type = "button";
    this.launchTeamBtn.addEventListener("click", () => void this.handleStartTeamwork());

    launcherFooter.append(nativeLabel, this.launchTeamBtn);
    this.launcherCardEl.append(
      launcherHead,
      this.launcherGoalInput,
      this.buildEconomyToggle(
        "Economy mode: Opus plans, and each task gets the cheapest model that can do it"
      ),
      roleGrid,
      launcherFooter
    );

    // Live Teamwork Workspace
    this.teamWorkspaceEl = el("div", "cc-team-workspace is-hidden");

    const statusStrip = el("div", "cc-team-status-strip");
    this.teamGoalSummaryEl = el("span", "cc-team-goal-summary", "");
    this.teamStatusBadgeEl = el("span", "cc-status-pill", "IDLE");
    this.teamStopGlobalBtn = el(
      "button",
      "cc-btn-stop",
      "■ Stop Swarm"
    ) as HTMLButtonElement;
    this.teamStopGlobalBtn.type = "button";
    this.teamStopGlobalBtn.addEventListener("click", () => {
      void this.stopTeamRun();
    });
    this.teamUsageEl = el("span", "cc-usage-text");
    statusStrip.append(
      this.teamGoalSummaryEl,
      this.teamUsageEl,
      this.teamStatusBadgeEl,
      this.teamStopGlobalBtn
    );

    this.pipelineWrapEl = el("div", "cc-pipeline-wrap");

    // Narrow-view Sub-tabs
    const subtabs = el("div", "cc-team-subtabs");
    this.subtabRosterBtn = el(
      "button",
      "cc-subtab-btn is-active",
      "Roster (0)"
    ) as HTMLButtonElement;
    this.subtabRosterBtn.type = "button";
    this.subtabRosterBtn.addEventListener("click", () =>
      this.setTeamSubTab("roster")
    );

    this.subtabBoardBtn = el(
      "button",
      "cc-subtab-btn",
      "Shared Board (0)"
    ) as HTMLButtonElement;
    this.subtabBoardBtn.type = "button";
    this.subtabBoardBtn.addEventListener("click", () =>
      this.setTeamSubTab("board")
    );
    subtabs.append(this.subtabRosterBtn, this.subtabBoardBtn);

    // 2-Pane Split Container
    this.teamPanesEl = el("div", "cc-team-panes");
    this.teamPanesEl.dataset.subtab = "roster";

    this.rosterPaneEl = el("div", "cc-roster-pane");

    const boardPane = el("div", "cc-board-pane");
    this.boardFeedEl = el("div", "cc-board-feed");

    const boardComposer = el("div", "cc-board-composer");
    this.boardTargetSelect = el("select", "cc-select") as HTMLSelectElement;
    this.boardTargetSelect.addEventListener("change", () => {
      this.selectedBoardTarget = this.boardTargetSelect.value;
    });

    this.boardMsgInput = el("input", "cc-input-sm") as HTMLInputElement;
    this.boardMsgInput.type = "text";
    this.boardMsgInput.placeholder =
      "Post live steering instruction or wake an agent…";
    this.boardMsgInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void this.sendBoardSteeringMessage();
      }
    });

    this.boardSendBtn = el(
      "button",
      "cc-btn-primary",
      "Post"
    ) as HTMLButtonElement;
    this.boardSendBtn.type = "button";
    this.boardSendBtn.addEventListener("click", () => {
      void this.sendBoardSteeringMessage();
    });

    this.boardStopBtn = el("button", "cc-btn-stop", "■ Stop") as HTMLButtonElement;
    this.boardStopBtn.type = "button";
    this.boardStopBtn.title = "Stop entire Teamwork Swarm";
    this.boardStopBtn.addEventListener("click", () => void this.stopTeamRun());

    boardComposer.append(
      this.boardTargetSelect,
      this.boardMsgInput,
      this.boardSendBtn,
      this.boardStopBtn
    );

    boardPane.append(this.boardFeedEl, boardComposer);
    this.teamPanesEl.append(this.rosterPaneEl, boardPane);

    this.teamWorkspaceEl.append(
      statusStrip,
      this.pipelineWrapEl,
      subtabs,
      this.teamPanesEl
    );

    container.append(runsBar, this.launcherCardEl, this.teamWorkspaceEl);
    view.appendChild(container);
    return view;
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
    this.activeTab = tab;
    bridge.rememberTab(tab);
    for (const [k, btn] of this.tabButtons.entries()) {
      btn.classList.toggle("is-active", k === tab);
    }
    for (const [k, section] of this.viewEls.entries()) {
      section.classList.toggle("is-hidden", k !== tab);
    }
    this.placeModelControls(tab);
    if (tab === "settings") {
      this.renderSettingsView();
    }
  }

  /** The model picker sits inside the input on the Code tab and in the control bar elsewhere. */
  private placeModelControls(tab: ActiveTab): void {
    const inComposer = tab === "code";
    this.setModelPopoverOpen(false);
    this.controlBarEl.classList.toggle("is-hidden", inComposer);
    this.modelPopover.classList.toggle("is-upward", inComposer);
    if (inComposer) {
      this.composer.controlsSlot.prepend(this.modelPickerWrapEl);
      // Anchored to the whole input, so it can use the panel's width
      this.composerDockEl.appendChild(this.modelPopover);
    } else {
      this.modelGroupEl.prepend(this.modelPickerWrapEl);
      this.modelPickerWrapEl.appendChild(this.modelPopover);
    }
  }

  private setTeamSubTab(sub: TeamSubTab): void {
    this.teamSubTab = sub;
    this.teamPanesEl.dataset.subtab = sub;
    this.subtabRosterBtn.classList.toggle("is-active", sub === "roster");
    this.subtabBoardBtn.classList.toggle("is-active", sub === "board");
  }

  private setLauncherOpen(open: boolean): void {
    this.launcherOpen = open;
    this.launcherCardEl.classList.toggle("is-hidden", !open);
    this.toggleLauncherBtn.textContent = open
      ? this.activeRunId
        ? "Hide Launcher"
        : "+ New Swarm Run"
      : "+ New Swarm Run";
    this.updateTeamWorkspaceVisibility();
  }

  private updateTeamWorkspaceVisibility(): void {
    const showWorkspace = Boolean(this.activeRunId);
    this.teamWorkspaceEl.classList.toggle("is-hidden", !showWorkspace);
  }

  private setModelPopoverOpen(open: boolean): void {
    this.modelPopoverOpen = open;
    this.modelPopover.classList.toggle("is-hidden", !open);
    if (open) {
      this.renderModelPopoverList();
      // Opening upward, it must fit between the top of the view and the input
      this.modelPopover.style.maxHeight =
        this.activeTab === "code"
          ? `${Math.max(140, Math.min(410, this.composerDockEl.offsetTop - 8))}px`
          : "";
    }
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
  }

  /** Picking a model by hand turns economy mode off, which would override it. */
  private async selectDefaultModel(modelId: string): Promise<void> {
    this.state.config.defaultModel = modelId;
    this.state.config.economy = false;
    this.setModelPopoverOpen(false);
    this.renderAllStaticControls();
    await this.saveConfigPatch({ defaultModel: modelId, economy: false });
  }

  /** Effort slider and economy mode, at the bottom of the model menu. */
  private buildSpendingControls(): HTMLElement {
    const box = el("div", "cc-spending");

    const row = el("label", "cc-effort-row");
    this.effortLabelEl = el("span", "cc-effort-label");
    this.effortSlider = document.createElement("input");
    this.effortSlider.type = "range";
    this.effortSlider.className = "cc-effort-slider";
    this.effortSlider.min = "0";
    this.effortSlider.max = String(EFFORTS.length - 1);
    this.effortSlider.step = "1";
    this.effortSlider.addEventListener("input", () => {
      this.state.config.effort = EFFORTS[Number(this.effortSlider.value)].id;
      this.renderSpendingControls();
    });
    this.effortSlider.addEventListener("change", () => {
      void this.saveConfigPatch({ effort: this.state.config.effort });
    });
    row.append(this.effortLabelEl, this.effortSlider);

    box.append(
      row,
      this.buildEconomyToggle("Economy mode: Opus in Plan, Sonnet in Edit and Full")
    );
    return box;
  }

  private buildEconomyToggle(text: string): HTMLElement {
    const label = el("label", "cc-checkbox-label");
    label.title =
      "Also starts Claude without connectors (MCP) and skills, which cuts most of the fixed tokens of each call.";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.addEventListener("change", () => {
      this.state.config.economy = checkbox.checked;
      this.renderAllStaticControls();
      void this.saveConfigPatch({ economy: checkbox.checked });
    });
    this.economyCheckboxes.push(checkbox);
    label.append(checkbox, document.createTextNode(text));
    return label;
  }

  private renderSpendingControls(): void {
    const { economy, effort } = this.state.config;
    const index = Math.max(0, EFFORTS.findIndex((e) => e.id === effort));
    const name = economy ? "Automatic" : EFFORTS[index].label;
    this.effortLabelEl.textContent = `Effort (${name})`;
    this.effortSlider.value = String(index);
    this.effortSlider.disabled = economy;
    this.effortSlider.setAttribute("aria-valuetext", name);
    this.effortSlider.title = "Higher effort thinks more and spends more tokens";
    for (const checkbox of this.economyCheckboxes) checkbox.checked = economy;
    for (const select of [
      this.leadModelSelect,
      this.workerModelSelect,
      this.verifierModelSelect,
    ]) {
      select.disabled = economy;
      select.title = economy ? "Chosen by economy mode" : "";
    }

    const model =
      this.state.models.find((m) => m.id === this.state.config.defaultModel)?.label ||
      this.state.config.defaultModel ||
      "Auto — Latest Claude Default";
    const effortSuffix = !economy && index > 0 ? ` · ${EFFORTS[index].label}` : "";
    this.modelTriggerLabel.textContent = economy ? "Economy" : model;
    this.modelTriggerEffort.textContent = effortSuffix;
    this.modelTriggerBtn.title = economy
      ? "Economy mode: Opus in Plan, Sonnet in Edit and Full"
      : `Model: ${model}${effortSuffix}`;
  }

  private renderPlanLimits(): void {
    const plan = describePlan(this.state.planLimits);
    this.planPillEl.classList.toggle("is-hidden", !plan);
    if (!plan) return;
    this.planPillEl.textContent = plan.text;
    this.planPillEl.title = plan.tooltip;
    this.planPillEl.classList.toggle("is-high", plan.high);
  }

  private async addCustomModelFromQuickInput(): Promise<void> {
    const customId = this.customModelQuickInput.value.trim();
    if (!customId) return;
    this.customModelQuickInput.value = "";
    await this.saveConfigPatch({
      customModelId: customId,
      defaultModel: customId,
    });
    this.showToast(`Added custom model: ${customId}`);
    this.renderModelPopoverList();
  }

  private async saveConfigPatch(patch: SaveConfigPayload): Promise<void> {
    const seq = ++this.configSaveSeq;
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
    }
  }

  private async refreshModels(): Promise<void> {
    if (this.syncingModels) return;
    this.syncingModels = true;
    this.syncModelsBtnTop.disabled = true;
    this.syncModelsBtnPop.disabled = true;
    this.syncModelsBtnTop.textContent = "↻ Syncing…";
    this.syncModelsBtnPop.textContent = "↻ Syncing…";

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

      const newCount = this.state.models.filter((m) => m.isNew).length;
      this.showToast(
        newCount > 0
          ? `Synced ${this.state.models.length} Claude models (${newCount} NEW!)`
          : `Synced ${this.state.models.length} Claude models`
      );
      this.renderAllStaticControls();
      if (this.modelPopoverOpen) {
        this.renderModelPopoverList();
      }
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
      this.syncModelsBtnPop.textContent = "↻ Sync New Models";
    }
  }

  /* ========================================================================
     Rendering Static Header / Model Picker / Permission Controls
     ======================================================================== */
  private renderAllStaticControls(): void {
    // CLI Pill
    const { cli, config } = this.state;
    this.cliPillBtn.textContent = "";
    const dot = el("span", "cc-status-dot");

    let labelText: string;
    if (cli.installed && cli.authenticated) {
      this.cliPillBtn.className = "cc-cli-pill is-ok";
      dot.classList.add("ok");
      const ver = cli.version ? ` (${formatVersionShort(cli.version)})` : "";
      labelText = `Claude Connected${ver}`;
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

    // Workspace input (avoid overwriting while user is actively typing)
    if (document.activeElement !== this.wsInput) {
      this.wsInput.value = config.workspacePath || "";
    }

    // Active Model Trigger
    this.renderSpendingControls();
    this.renderPlanLimits();

    this.renderPermissionPills();
    this.populateRoleModelSelects();
    this.maxWorkersSelect.value = String(config.maxWorkers || 3);
    this.nativeTeamsCheckbox.checked = Boolean(config.useNativeAgentTeams);

    // Tab running dots
    const isChatRunning = this.activeSession?.status === "running";
    this.tabCodeDot.style.display = isChatRunning ? "inline-block" : "none";

    const isTeamRunning = this.activeRun
      ? isTeamStatusActive(this.activeRun.status)
      : false;
    this.tabTeamDot.style.display = isTeamRunning ? "inline-block" : "none";
  }

  private renderPermissionPills(): void {
    const active = this.state.config.permissionMode;
    for (const [mode, btn] of this.permButtons.entries()) {
      btn.classList.toggle("is-active", mode === active);
    }

    const info = PERMISSION_MODES.find((p) => p.mode === active) || PERMISSION_MODES[1];
    this.modeCycleBtn.dataset.perm = info.mode;
    this.modeCycleBtn.textContent = info.shortLabel;
    this.modeCycleBtn.title = `${info.label}: ${info.tip}. Click or press Shift+Tab to change.`;
    this.modeCycleBtn.setAttribute("aria-label", `Permission mode: ${info.label}`);
  }

  private renderModelPopoverList(): void {
    this.modelListEl.textContent = "";
    const aliases: ClaudeModelInfo[] = [];
    const discovered: ClaudeModelInfo[] = [];

    for (const m of this.state.models) {
      if (m.source === "alias" || EVERGREEN_ALIAS_IDS.has(m.id)) {
        aliases.push(m);
      } else {
        discovered.push(m);
      }
    }

    if (aliases.length > 0) {
      this.modelListEl.appendChild(
        el("div", "cc-model-section-title", "Auto & Latest Aliases")
      );
      for (const m of aliases) {
        this.modelListEl.appendChild(this.createModelOptionEl(m));
      }
    }

    const more = el(
      "button",
      "cc-model-more",
      `${this.showMoreModels ? "▾" : "▸"} More models (${discovered.length})`
    ) as HTMLButtonElement;
    more.type = "button";
    more.setAttribute("aria-expanded", String(this.showMoreModels));
    more.addEventListener("click", (ev) => {
      ev.stopPropagation(); // the list is rebuilt, which would look like a click outside
      this.showMoreModels = !this.showMoreModels;
      this.renderModelPopoverList();
    });
    this.modelListEl.appendChild(more);
    if (!this.showMoreModels) return;
    if (discovered.length === 0) {
      const empty = el(
        "div",
        "cc-model-option-id",
        "Click ↻ Sync New Models to query live Claude catalog."
      );
      empty.style.padding = "6px 8px";
      this.modelListEl.appendChild(empty);
    } else {
      for (const m of discovered) {
        this.modelListEl.appendChild(this.createModelOptionEl(m));
      }
    }
  }

  private createModelOptionEl(model: ClaudeModelInfo): HTMLButtonElement {
    const btn = el("button", "cc-model-option") as HTMLButtonElement;
    btn.type = "button";
    if (model.id === this.state.config.defaultModel && !this.state.config.economy) {
      btn.classList.add("is-selected");
    }

    const topRow = el("div", "cc-model-option-row");
    const nameSpan = el("span", "cc-model-option-name", model.label);
    const badges = el("span", "cc-model-badges");

    if (model.isNew) {
      badges.appendChild(el("span", "cc-badge new", "NEW"));
    }
    badges.appendChild(createSourceBadge(model.source));
    topRow.append(nameSpan, badges);

    const subRow = el("div", "cc-model-option-id", model.id);
    btn.append(topRow, subRow);

    btn.addEventListener("click", () => {
      void this.selectDefaultModel(model.id);
    });
    return btn;
  }

  private populateRoleModelSelects(): void {
    const defaultLabel = `Active Default (${this.state.config.defaultModel})`;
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
      inheritOpt.textContent = defaultLabel;
      sel.appendChild(inheritOpt);

      for (const m of this.state.models) {
        const opt = document.createElement("option");
        opt.value = m.id;
        const newTag = m.isNew ? " [NEW]" : "";
        opt.textContent = `${m.label}${newTag} (${formatSourceLabel(m.source)})`;
        sel.appendChild(opt);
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
        this.switchTab("teamwork");
        this.setLauncherOpen(true);
        if (remainder.trim()) {
          this.launcherGoalInput.value = remainder.trim();
        }
        this.launcherGoalInput.focus();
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
          this.composer.setText(
            "Perform a thorough code review of recent changes in this workspace: check correctness, edge cases, security, cross-platform behavior, and suggest concrete fixes."
          );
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
    }
  }

  /** Shows another chat (or none), dropping everything loaded for the current one. */
  private resetChatView(sessionId: string | null): void {
    this.stopChatPollingTimer();
    this.chatViewId++;
    this.startupChatChosen = true;
    this.activeSessionId = sessionId;
    this.activeSession =
      this.state.sessions.find((s) => s.id === sessionId) || null;
    this.chatItemsBySeq.clear();
    this.chatHighestSeq = 0;
    this.chatLiveText = "";
    this.chatLiveThinking = "";
    this.expandedThinkingKeys.clear();
    this.expandedToolOutputKeys.clear();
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

  private async searchWorkspaceFiles(query: string): Promise<string[]> {
    const res = await bridge.callTool<{ files?: unknown[] }>("app_list_files", {
      query: query || undefined,
      // A continued chat may belong to another folder than the current workspace
      workspacePath: this.activeSession?.workspacePath,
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
    this.startupChatChosen = true;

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
          attachments:
            attachments.length > 0
              ? attachments.map((a) => ({
                  name: a.name,
                  mediaType: a.mediaType,
                  data: a.data,
                  size: a.size,
                  previewDataUrl: a.previewDataUrl,
                }))
              : undefined,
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

  private ensureChatPolling(): void {
    if (this.chatPollTimer !== null) return;
    this.chatPollTimer = window.setInterval(() => {
      void this.pollChatSession(false);
    }, CHAT_POLL_MS);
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
        nextSeq?: number;
        planLimits?: unknown;
      }>("app_chat_poll", args);

      if (this.chatViewId !== viewId) return;

      this.state.planLimits = normalizePlanLimits(raw.planLimits) ?? this.state.planLimits;
      if (raw.session) {
        const normSession = normalizeSessionSummary(raw.session);
        this.activeSession = normSession;
        this.upsertSessionSummary(normSession);
      }

      if (Array.isArray(raw.items)) {
        raw.items.forEach((it, idx) => {
          const norm = normalizeChatItem(it, this.chatHighestSeq + idx + 1);
          this.chatItemsBySeq.set(norm.seq, norm);
          if (norm.seq > this.chatHighestSeq) {
            this.chatHighestSeq = norm.seq;
          }
        });
      }

      this.chatLiveText = typeof raw.liveText === "string" ? raw.liveText : "";
      this.chatLiveThinking =
        typeof raw.liveThinking === "string" ? raw.liveThinking : "";

      const running = this.activeSession?.status === "running";
      if (running) {
        this.ensureChatPolling();
      } else {
        this.stopChatPollingTimer();
      }

      this.renderChatChrome();
      this.renderChatStream(forceFullScroll);
      this.renderAllStaticControls();
    } catch (err) {
      if (this.chatViewId !== viewId) return;
      this.stopChatPollingTimer();
      if (this.chatItemsBySeq.size === 0) {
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
    this.composer.setStatus(isRunning ? "Claude is working…" : "");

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

  private renderChatStream(forceScrollBottom: boolean): void {
    const stream = this.chatStreamEl;
    const wasNearBottom =
      forceScrollBottom ||
      stream.scrollHeight - stream.scrollTop - stream.clientHeight < 75;

    stream.textContent = "";

    const ordered = Array.from(this.chatItemsBySeq.values()).sort(
      (a, b) => a.seq - b.seq
    );

    if (
      ordered.length === 0 &&
      !this.chatLiveText &&
      !this.chatLiveThinking
    ) {
      stream.appendChild(this.buildWelcomeCard());
      return;
    }

    const ws =
      this.activeSession?.workspacePath || this.state.config.workspacePath;
    const mdCallbacks = {
      onOpenFile: (p: string) => void bridge.openFileInSidePane(p, ws),
      onOpenUrl: (u: string) => void bridge.openExternalUrl(u),
    };

    // Merge adjacent tool_result into preceding tool_use card when unpaired
    const consumedSeqs = new Set<number>();

    for (let i = 0; i < ordered.length; i++) {
      const item = ordered[i];
      if (consumedSeqs.has(item.seq)) continue;

      if (item.role === "user") {
        const bubble = el("div", "cc-msg-user");
        const meta = el("div", "cc-msg-user-meta");
        meta.append(
          el("span", "", "You"),
          el("span", "", formatTimeShort(item.timestamp))
        );
        bubble.appendChild(meta);
        if (item.attachments?.length) {
          bubble.appendChild(buildMessageAttachments(item.attachments));
        }
        if (item.text) {
          bubble.appendChild(el("div", "cc-msg-user-text", item.text));
        }
        stream.appendChild(bubble);
        continue;
      }

      if (item.kind === "thinking") {
        stream.appendChild(
          this.buildThinkingCard(`seq-${item.seq}`, item.text || "", false)
        );
        continue;
      }

      if (item.kind === "tool_use") {
        let attachedOutput = item.output;
        let attachedError = item.isError;
        const nextItem = ordered[i + 1];
        if (
          nextItem &&
          nextItem.kind === "tool_result" &&
          attachedOutput === undefined
        ) {
          attachedOutput = nextItem.output || nextItem.text;
          attachedError = Boolean(item.isError || nextItem.isError);
          consumedSeqs.add(nextItem.seq);
        }
        stream.appendChild(
          this.buildToolCard(item, attachedOutput, attachedError, ws)
        );
        continue;
      }

      if (item.kind === "tool_result") {
        stream.appendChild(
          this.buildToolCard(
            {
              ...item,
              toolName: item.toolName || "Result",
            },
            item.output || item.text,
            item.isError,
            ws
          )
        );
        continue;
      }

      if (item.kind === "error") {
        stream.appendChild(this.buildErrorCard(item.text || item.output || "Error"));
        continue;
      }

      if (item.kind === "meta") {
        stream.appendChild(this.buildMetaFooter(item));
        continue;
      }

      // Assistant text response
      if (item.text) {
        const card = el("div", "cc-msg-assistant");
        const head = el("div", "cc-msg-assistant-head");
        const roleTag = el("span", "cc-msg-assistant-role", "Claude");

        const rightActions = el("div", "cc-composer-actions");
        if (bridge.canAttachContext()) {
          const attachBtn = el(
            "button",
            "cc-btn-xs",
            "Attach to Gemini"
          ) as HTMLButtonElement;
          attachBtn.type = "button";
          attachBtn.title =
            "Attach this Claude output as a context pill on your next Gemini chat message";
          attachBtn.addEventListener("click", () => {
            void bridge.attachToConversation("Claude Code Output", item.text || "");
          });
          rightActions.appendChild(attachBtn);
        }

        const copyBtn = el("button", "cc-btn-xs", "Copy") as HTMLButtonElement;
        copyBtn.type = "button";
        copyBtn.addEventListener("click", async () => {
          const ok = await copyTextSafe(item.text || "");
          if (ok) this.showToast("Copied response");
        });
        rightActions.appendChild(copyBtn);

        head.append(roleTag, rightActions);
        card.append(head, renderMarkdown(item.text, mdCallbacks));

        if (item.costUsd !== undefined || item.durationMs !== undefined) {
          card.appendChild(this.buildMetaFooter(item));
        }
        stream.appendChild(card);
      }
    }

    // Live Streaming Thinking
    if (this.chatLiveThinking) {
      stream.appendChild(
        this.buildThinkingCard("live-thinking", this.chatLiveThinking, true)
      );
    }

    // Live Streaming Assistant Text
    if (this.chatLiveText) {
      const liveCard = el("div", "cc-msg-assistant");
      const head = el("div", "cc-msg-assistant-head");
      const role = el("span", "cc-msg-assistant-role");
      role.append(
        el("span", "cc-status-dot working"),
        document.createTextNode("Claude (streaming…)")
      );
      head.appendChild(role);
      liveCard.append(head, renderMarkdown(this.chatLiveText, mdCallbacks));
      stream.appendChild(liveCard);
    }

    // Running Status Bar inside stream bottom
    if (this.activeSession?.status === "running") {
      const runFooter = el("div", "cc-meta-footer");
      const soFar = describeUsage(this.activeSession.usage);
      const left = el("span", "", `● Claude CLI running…${soFar ? ` ${soFar} in this chat` : ""}`);
      const stopInline = el("button", "cc-btn-stop", "■ Stop") as HTMLButtonElement;
      stopInline.type = "button";
      stopInline.addEventListener("click", () => void this.stopActiveChat());
      runFooter.append(left, stopInline);
      stream.appendChild(runFooter);
    } else {
      const total = describeUsage(this.activeSession?.usage, this.activeSession?.costUsd);
      if (total) {
        const sessionMeta = el("div", "cc-meta-footer", `Chat total: ${total}`);
        sessionMeta.title = usageTooltip(this.activeSession?.usage);
        stream.appendChild(sessionMeta);
      }
    }

    if (wasNearBottom) {
      stream.scrollTop = stream.scrollHeight;
    }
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
      "Powered 100% by your local Claude CLI account. Your normal Antigravity chat stays 100% Gemini."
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
        action: () => {
          this.switchTab("teamwork");
          this.setLauncherOpen(true);
          this.launcherGoalInput.focus();
        },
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
    const card = el("div", "cc-thinking-card");
    const expanded = isLive || this.expandedThinkingKeys.has(key);

    const header = el("button", "cc-thinking-header") as HTMLButtonElement;
    header.type = "button";

    const left = el("span", "cc-thinking-title");
    if (isLive) {
      left.appendChild(el("span", "cc-status-dot working"));
      left.appendChild(document.createTextNode("Thinking live…"));
    } else {
      left.appendChild(document.createTextNode("✦ Thinking"));
    }

    const toggleLabel = el("span", "", expanded ? "Hide ▴" : "Show ▾");
    header.append(left, toggleLabel);

    const body = el(
      "div",
      `cc-thinking-body${expanded ? "" : " is-hidden"}`,
      text
    );

    header.addEventListener("click", () => {
      if (this.expandedThinkingKeys.has(key)) {
        this.expandedThinkingKeys.delete(key);
      } else {
        this.expandedThinkingKeys.add(key);
      }
      const nowOpen = this.expandedThinkingKeys.has(key);
      body.classList.toggle("is-hidden", !nowOpen);
      toggleLabel.textContent = nowOpen ? "Hide ▴" : "Show ▾";
    });

    card.append(header, body);
    return card;
  }

  private buildToolCard(
    item: ChatStreamItem,
    outputText: string | undefined,
    isError: boolean | undefined,
    workspacePath?: string
  ): HTMLElement {
    const toolName = item.toolName || "Tool";
    const lower = toolName.toLowerCase();
    const card = el("div", `cc-tool-card${isError ? " is-error" : ""}`);

    const head = el("div", "cc-tool-head");
    const headLeft = el("div", "cc-tool-head-left");

    const badgeClass =
      lower === "read" || lower === "glob" || lower === "grep"
        ? `tool-${lower}`
        : lower === "write"
          ? "tool-write"
          : lower === "bash"
            ? "tool-bash"
            : "tool-edit";
    headLeft.appendChild(el("span", `cc-tool-badge ${badgeClass}`, toolName));

    const extractedPath = extractToolFilePath(item);
    if (extractedPath) {
      headLeft.appendChild(
        createFileLinkButton(extractedPath, (p) => {
          void bridge.openFileInSidePane(p, workspacePath);
        })
      );
    }

    const summary = summarizeToolInput(toolName, item.toolInput, extractedPath);
    if (summary) {
      headLeft.appendChild(el("span", "cc-tool-summary", summary));
    }

    head.appendChild(headLeft);
    card.appendChild(head);

    const body = el("div", "cc-tool-body");
    let hasBodyChildren = false;

    // Bash command block
    if (lower === "bash") {
      const cmd = extractBashCommand(item.toolInput) || item.text || "";
      if (cmd) {
        body.appendChild(el("div", "cc-bash-cmd", cmd));
        hasBodyChildren = true;
      }
    }

    // Unified Diff block for Edit / MultiEdit / Write
    const diffStr =
      item.diff || buildFallbackDiffFromInput(toolName, item.toolInput);
    if (diffStr) {
      body.appendChild(renderDiffBlock(diffStr));
      hasBodyChildren = true;
    }

    // Collapsible Tool Output
    if (outputText && outputText.trim()) {
      const key = `tool-out-${item.seq}`;
      const isShortError = Boolean(isError && outputText.length < 500);
      const isOpen = isShortError || this.expandedToolOutputKeys.has(key);

      const toggleBtn = el(
        "button",
        "cc-tool-output-toggle",
        isOpen
          ? "▾ Hide output"
          : `▸ Show output (${countLines(outputText)} lines)`
      ) as HTMLButtonElement;
      toggleBtn.type = "button";

      const outBox = el(
        "div",
        `cc-tool-output${isOpen ? "" : " is-hidden"}${isError ? " is-error" : ""}`,
        outputText
      );

      toggleBtn.addEventListener("click", () => {
        if (this.expandedToolOutputKeys.has(key)) {
          this.expandedToolOutputKeys.delete(key);
        } else {
          this.expandedToolOutputKeys.add(key);
        }
        const openNow = this.expandedToolOutputKeys.has(key);
        outBox.classList.toggle("is-hidden", !openNow);
        toggleBtn.textContent = openNow
          ? "▾ Hide output"
          : `▸ Show output (${countLines(outputText)} lines)`;
      });

      body.append(toggleBtn, outBox);
      hasBodyChildren = true;
    }

    if (hasBodyChildren) {
      card.appendChild(body);
    }

    return card;
  }

  private buildErrorCard(errText: string): HTMLElement {
    const card = el("div", "cc-error-card");
    card.appendChild(el("div", "cc-error-card-title", "⚠ Claude CLI Notice"));
    card.appendChild(el("div", "", errText));

    if (/claude|install|not found|enoent|login|auth/i.test(errText)) {
      const btn = el(
        "button",
        "cc-btn-xs",
        "Open Claude CLI Setup Guide"
      ) as HTMLButtonElement;
      btn.type = "button";
      btn.style.alignSelf = "flex-start";
      btn.addEventListener("click", () => this.openSetupModal());
      card.appendChild(btn);
    }
    return card;
  }

  private buildMetaFooter(item: ChatStreamItem): HTMLElement {
    const footer = el("div", "cc-meta-footer");
    const parts: string[] = [];
    if (typeof item.durationMs === "number") {
      parts.push(`${(item.durationMs / 1000).toFixed(1)}s`);
    }
    const usageText = describeUsage(item.usage, item.costUsd);
    if (usageText) {
      parts.push(usageText);
      footer.title = usageTooltip(item.usage);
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
  private renderTeamRunsSelector(): void {
    this.teamRunsSelect.textContent = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent =
      this.state.teamRuns.length === 0
        ? "No Teamwork runs yet — launch one below"
        : "Select Teamwork Run…";
    this.teamRunsSelect.appendChild(placeholder);

    for (const run of this.state.teamRuns) {
      const opt = document.createElement("option");
      opt.value = run.id;
      const shortGoal =
        run.goal.length > 48 ? `${run.goal.slice(0, 47)}…` : run.goal;
      opt.textContent = `[${run.status.toUpperCase()}] ${shortGoal}`;
      this.teamRunsSelect.appendChild(opt);
    }

    if (this.activeRunId) {
      this.teamRunsSelect.value = this.activeRunId;
    }
  }

  private selectTeamRun(runId: string): void {
    if (this.activeRunId !== runId) {
      this.stopTeamPollingTimer();
      this.activeRunId = runId;
      this.activeRun =
        this.state.teamRuns.find((r) => r.id === runId) || null;
      this.teamMembers = [];
      this.teamBoardBySeq.clear();
      this.teamHighestSeq = 0;
    }
    this.setLauncherOpen(false);
    this.updateTeamWorkspaceVisibility();
    void this.pollTeamRun(true);
  }

  private async handleStartTeamwork(): Promise<void> {
    const goal = this.launcherGoalInput.value.trim();
    if (!goal) {
      this.showToast("Enter a goal for the Teamwork Swarm first.");
      this.launcherGoalInput.focus();
      return;
    }

    this.launchTeamBtn.disabled = true;
    this.launchTeamBtn.textContent = "Launching Swarm…";

    try {
      const res = await bridge.callTool<{
        runId?: string;
        id?: string;
        status?: string;
      }>("app_team_start", {
        goal,
        workspacePath: this.state.config.workspacePath || undefined,
        leadModel: this.leadModelSelect.value || undefined,
        workerModel: this.workerModelSelect.value || undefined,
        verifierModel: this.verifierModelSelect.value || undefined,
        maxWorkers: Number(this.maxWorkersSelect.value) || 3,
        permissionMode: this.state.config.permissionMode,
        useNativeAgentTeams: this.nativeTeamsCheckbox.checked,
      });

      const rid = res.runId || res.id;
      if (rid) {
        this.launcherGoalInput.value = "";
        this.stopTeamPollingTimer();
        this.activeRunId = rid;
        this.teamMembers = [];
        this.teamBoardBySeq.clear();
        this.teamHighestSeq = 0;
        this.setLauncherOpen(false);
        this.updateTeamWorkspaceVisibility();
        await this.pollTeamRun(true);
        this.ensureTeamPolling();
      }
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Failed to launch Teamwork run."
      );
    } finally {
      this.launchTeamBtn.disabled = false;
      this.launchTeamBtn.textContent = "Launch Teamwork ▸";
    }
  }

  private ensureTeamPolling(): void {
    if (this.teamPollTimer !== null) return;
    this.teamPollTimer = window.setInterval(() => {
      void this.pollTeamRun(false);
    }, TEAM_POLL_MS);
  }

  private stopTeamPollingTimer(): void {
    if (this.teamPollTimer !== null) {
      window.clearInterval(this.teamPollTimer);
      this.teamPollTimer = null;
    }
  }

  private async pollTeamRun(forceScrollBoard: boolean): Promise<void> {
    if (!this.activeRunId || this.teamPollInFlight) return;
    this.teamPollInFlight = true;
    const requestedRunId = this.activeRunId;

    try {
      const args: Record<string, unknown> = { runId: requestedRunId };
      if (this.teamHighestSeq > 0) {
        args.sinceSeq = this.teamHighestSeq;
      }

      const raw = await bridge.callTool<{
        run?: unknown;
        members?: unknown[];
        board?: unknown[];
        nextSeq?: number;
        planLimits?: unknown;
      }>("app_team_poll", args);

      if (this.activeRunId !== requestedRunId) return;

      this.state.planLimits = normalizePlanLimits(raw.planLimits) ?? this.state.planLimits;
      if (raw.run) {
        const normRun = normalizeTeamRunSummary(raw.run);
        this.activeRun = normRun;
        this.upsertTeamRunSummary(normRun);
      }

      if (Array.isArray(raw.members)) {
        this.teamMembers = raw.members.map(normalizeTeamMember);
      }

      if (Array.isArray(raw.board)) {
        raw.board.forEach((post, idx) => {
          const normPost = normalizeBoardPost(post, this.teamHighestSeq + idx + 1);
          this.teamBoardBySeq.set(normPost.seq, normPost);
          if (normPost.seq > this.teamHighestSeq) {
            this.teamHighestSeq = normPost.seq;
          }
        });
      }

      const active = this.activeRun
        ? isTeamStatusActive(this.activeRun.status)
        : false;
      if (active) {
        this.ensureTeamPolling();
      } else {
        this.stopTeamPollingTimer();
      }

      this.renderTeamRunsSelector();
      this.renderTeamWorkspace(forceScrollBoard);
      this.renderAllStaticControls();
    } catch {
      this.stopTeamPollingTimer();
    } finally {
      this.teamPollInFlight = false;
    }
  }

  private upsertTeamRunSummary(run: TeamRunSummary): void {
    const idx = this.state.teamRuns.findIndex((r) => r.id === run.id);
    if (idx >= 0) {
      this.state.teamRuns[idx] = run;
    } else {
      this.state.teamRuns.unshift(run);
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
        memberName ? `Stopped @${stripAt(memberName)}` : "Stopped Teamwork Swarm"
      );
      await this.pollTeamRun(false);
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Failed to stop Teamwork agent."
      );
    }
  }

  private async sendBoardSteeringMessage(): Promise<void> {
    if (!this.activeRunId) return;
    const msg = this.boardMsgInput.value.trim();
    if (!msg) return;

    const target = this.boardTargetSelect.value || "@lead";
    this.boardMsgInput.value = "";
    this.boardSendBtn.disabled = true;

    try {
      await bridge.callTool("app_team_message", {
        runId: this.activeRunId,
        target,
        message: msg,
      });
      await this.pollTeamRun(true);
      this.ensureTeamPolling();
    } catch (err) {
      if (!this.boardMsgInput.value) this.boardMsgInput.value = msg;
      this.showToast(
        err instanceof Error ? err.message : "Failed to post board message."
      );
    } finally {
      this.boardSendBtn.disabled = false;
    }
  }

  private renderTeamWorkspace(forceScrollBoard: boolean): void {
    this.updateTeamWorkspaceVisibility();
    if (!this.activeRunId || !this.activeRun) return;

    const run = this.activeRun;
    const active = isTeamStatusActive(run.status);

    const fixSuffix =
      run.fixRound && run.fixRound > 0 ? ` · Fix Round ${run.fixRound}` : "";
    this.teamGoalSummaryEl.textContent = run.goal;
    this.teamGoalSummaryEl.title = run.goal;
    const runUsage = sumUsage(this.teamMembers.map((m) => m.usage));
    this.teamUsageEl.textContent = describeUsage(
      runUsage,
      this.teamMembers.reduce((sum, m) => sum + (m.costUsd ?? 0), 0)
    );
    this.teamUsageEl.title = usageTooltip(runUsage);

    const statusState = classifyMemberStatus(run.status);
    this.teamStatusBadgeEl.className = `cc-status-pill status-${statusState}`;
    const verifierDone = this.teamMembers.some(
      (m) => m.role === "verifier" && m.status === "done"
    );
    const phaseLabel =
      run.status === "done" && !verifierDone
        ? "Complete · Not verified"
        : formatPhaseLabel(run.status);
    this.teamStatusBadgeEl.textContent = `${phaseLabel}${fixSuffix}`;

    this.teamStopGlobalBtn.style.display = active ? "inline-flex" : "none";
    this.boardStopBtn.style.display = active ? "inline-flex" : "none";

    // 1. Failure reason + Visual Pipeline SVG Graph
    this.pipelineWrapEl.textContent = "";
    if (run.status === "error" && run.error) {
      const errorCard = el("div", "cc-error-card");
      errorCard.append(
        el("div", "cc-error-card-title", "This run did not finish successfully"),
        el("div", "", run.error)
      );
      this.pipelineWrapEl.appendChild(errorCard);
    }
    this.pipelineWrapEl.appendChild(
      renderPipelineGraph(this.teamMembers, run.status, (memberName) => {
        this.focusMemberCard(memberName);
      })
    );

    // Sub-tab counters
    const posts = Array.from(this.teamBoardBySeq.values()).sort(
      (a, b) => a.seq - b.seq
    );
    this.subtabRosterBtn.textContent = `Roster (${this.teamMembers.length})`;
    this.subtabBoardBtn.textContent = `Shared Board (${posts.length})`;

    // 2. Roster Cards
    const ws = run.workspacePath || this.state.config.workspacePath;
    this.rosterPaneEl.textContent = "";

    if (this.teamMembers.length === 0) {
      this.rosterPaneEl.appendChild(
        el(
          "div",
          "cc-member-card",
          "@lead is inspecting workspace and decomposing tasks…"
        )
      );
    } else {
      for (const m of this.teamMembers) {
        this.rosterPaneEl.appendChild(this.buildMemberCard(m, ws));
      }
    }

    // 3. Shared Team Board
    const boardWasNearBottom =
      forceScrollBoard ||
      this.boardFeedEl.scrollHeight -
        this.boardFeedEl.scrollTop -
        this.boardFeedEl.clientHeight <
        70;

    this.boardFeedEl.textContent = "";
    const mdCallbacks = {
      onOpenFile: (p: string) => void bridge.openFileInSidePane(p, ws),
      onOpenUrl: (u: string) => void bridge.openExternalUrl(u),
    };

    if (posts.length === 0) {
      this.boardFeedEl.appendChild(
        el(
          "div",
          "cc-board-post",
          "Waiting for @lead's initial task briefs on the shared board…"
        )
      );
    } else {
      for (const post of posts) {
        const card = el("div", "cc-board-post");
        const head = el("div", "cc-board-post-head");

        const route = el("span", "cc-board-route");
        route.append(
          el("span", "cc-seq-tag", `#${post.seq}`),
          document.createTextNode(
            `${formatHandle(post.from)} → ${formatHandle(post.to)}`
          )
        );

        const rightMeta = el("span", "cc-model-badges");
        const kindLower = (post.kind || "progress").toLowerCase();
        rightMeta.appendChild(
          el("span", `cc-kind-badge kind-${kindLower}`, post.kind || "post")
        );
        if (post.timestamp) {
          rightMeta.appendChild(
            el("span", "cc-ws-label", formatTimeShort(post.timestamp))
          );
        }

        head.append(route, rightMeta);
        card.append(head, renderMarkdown(post.text, mdCallbacks));
        this.boardFeedEl.appendChild(card);
      }
    }

    if (boardWasNearBottom) {
      this.boardFeedEl.scrollTop = this.boardFeedEl.scrollHeight;
    }

    // 4. Populate Board Target Dropdown without losing focus/selection
    if (document.activeElement !== this.boardTargetSelect) {
      const targets = ["@lead", "@all"];
      for (const m of this.teamMembers) {
        const h = formatHandle(m.name);
        if (!targets.includes(h)) targets.push(h);
      }
      this.boardTargetSelect.textContent = "";
      for (const t of targets) {
        const opt = document.createElement("option");
        opt.value = t;
        opt.textContent = t;
        this.boardTargetSelect.appendChild(opt);
      }
      if (targets.includes(this.selectedBoardTarget)) {
        this.boardTargetSelect.value = this.selectedBoardTarget;
      } else {
        this.selectedBoardTarget = "@lead";
        this.boardTargetSelect.value = "@lead";
      }
    }
  }

  private buildMemberCard(member: TeamMember, workspacePath?: string): HTMLElement {
    const state = classifyMemberStatus(member.status);
    const key = stripAt(member.name);
    const isExpanded = this.expandedMemberNames.has(key);

    const card = el("div", `cc-member-card is-${state}`);
    card.dataset.member = key;

    const head = el("div", "cc-member-head");
    const idGroup = el("div", "cc-member-id-group");
    idGroup.appendChild(el("span", "cc-member-name", formatHandle(member.name)));

    const roleLower = member.role.toLowerCase();
    idGroup.appendChild(
      el("span", `cc-role-badge role-${roleLower}`, member.role)
    );
    const effort = member.effort && member.effort !== "default" ? ` · ${member.effort}` : "";
    idGroup.appendChild(el("span", "cc-badge", `${member.model}${effort}`));

    const statusPill = el("span", `cc-status-pill status-${state}`);
    if (state === "working") {
      statusPill.appendChild(el("span", "cc-status-dot working"));
    }
    statusPill.appendChild(document.createTextNode(member.status));
    head.append(idGroup, statusPill);
    card.appendChild(head);

    if (member.taskTitle) {
      card.appendChild(el("div", "cc-member-task", member.taskTitle));
    }

    if (member.ownedFiles.length > 0) {
      const filesWrap = el("div", "cc-owned-files");
      filesWrap.appendChild(el("span", "cc-ws-label", "files:"));
      for (const f of member.ownedFiles) {
        filesWrap.appendChild(
          createFileLinkButton(f, (p) => {
            void bridge.openFileInSidePane(p, workspacePath);
          })
        );
      }
      card.appendChild(filesWrap);
    }

    if (member.currentActivity || member.recentTools.length > 0) {
      const actText = [
        member.currentActivity,
        member.recentTools.length > 0
          ? `tools: ${member.recentTools.slice(-4).join(" → ")}`
          : "",
      ]
        .filter(Boolean)
        .join(" · ");
      card.appendChild(el("div", "cc-member-activity", actText));
    }

    const usageText = describeUsage(member.usage, member.costUsd);
    if (usageText) {
      const usageEl = el("div", "cc-usage-text", usageText);
      usageEl.title = usageTooltip(member.usage);
      card.appendChild(usageEl);
    }

    const actions = el("div", "cc-member-actions");
    const streamContent = member.outputText || member.summary || "";
    const expandBtn = el(
      "button",
      "cc-btn-xs",
      isExpanded
        ? "▾ Hide Live Output"
        : streamContent
          ? "▸ Live Output Stream"
          : "▸ Output (empty)"
    ) as HTMLButtonElement;
    expandBtn.type = "button";

    const rightBtns = el("div", "cc-composer-actions");
    const msgBtn = el(
      "button",
      "cc-btn-xs",
      `Steer ${formatHandle(member.name)}`
    ) as HTMLButtonElement;
    msgBtn.type = "button";
    msgBtn.addEventListener("click", () => {
      const handle = formatHandle(member.name);
      this.selectedBoardTarget = handle;
      this.boardTargetSelect.value = handle;
      this.setTeamSubTab("board");
      this.boardMsgInput.focus();
    });
    rightBtns.appendChild(msgBtn);

    if (state === "working") {
      const stopWorkerBtn = el("button", "cc-btn-stop", "■ Stop") as HTMLButtonElement;
      stopWorkerBtn.type = "button";
      stopWorkerBtn.style.padding = "2px 7px";
      stopWorkerBtn.style.fontSize = "11px";
      stopWorkerBtn.addEventListener("click", () => {
        void this.stopTeamRun(member.name);
      });
      rightBtns.appendChild(stopWorkerBtn);
    }

    actions.append(expandBtn, rightBtns);
    card.appendChild(actions);

    const streamBox = el(
      "div",
      `cc-member-stream${isExpanded ? "" : " is-hidden"}`,
      streamContent || "No output captured yet."
    );

    expandBtn.addEventListener("click", () => {
      if (this.expandedMemberNames.has(key)) {
        this.expandedMemberNames.delete(key);
      } else {
        this.expandedMemberNames.add(key);
      }
      const openNow = this.expandedMemberNames.has(key);
      streamBox.classList.toggle("is-hidden", !openNow);
      expandBtn.textContent = openNow
        ? "▾ Hide Live Output"
        : "▸ Live Output Stream";
    });

    card.appendChild(streamBox);
    return card;
  }

  private focusMemberCard(memberName: string): void {
    const key = stripAt(memberName);
    this.expandedMemberNames.add(key);
    this.setTeamSubTab("roster");
    this.renderTeamWorkspace(false);
    const card = this.rosterPaneEl.querySelector(`[data-member="${key}"]`);
    if (card instanceof HTMLElement) {
      card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  /* ========================================================================
     SETTINGS / MODELS TAB
     ======================================================================== */
  private renderSettingsView(): void {
    const wrap = this.settingsScrollEl;
    wrap.textContent = "";
    const { cli, config, models, lastModelsSync } = this.state;

    // 1. Gemini / Claude Separation Reminder Card
    const geminiCard = el("div", "cc-card cc-gemini-callout");
    geminiCard.append(
      el("h3", "", "100% Claude Here · 100% Gemini in Regular Antigravity Chat"),
      el(
        "p",
        "",
        "Every session and Teamwork Swarm inside this panel runs exclusively on your local Claude CLI account. Your normal Antigravity chat conversation stays 100% Gemini — switch back anytime simply by typing in the standard Antigravity chat pane!"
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
    defaultSelectRow.appendChild(el("label", "", "Default Claude Model"));
    const defSelect = el("select", "cc-select") as HTMLSelectElement;
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = `${m.label}${m.isNew ? " [NEW]" : ""} — ${m.id} (${formatSourceLabel(m.source)})`;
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
      this.showToast("Anthropic API key saved securely on server.");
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

  /* ========================================================================
     macOS + Windows Claude CLI Setup Guide Modal & Toasts
     ======================================================================== */
  private openSetupModal(): void {
    this.setupModalOpen = true;
    this.renderSetupModalContent();
    this.modalBackdropEl.classList.remove("is-hidden");
  }

  private closeSetupModal(): void {
    this.setupModalOpen = false;
    this.modalBackdropEl.classList.add("is-hidden");
  }

  private renderSetupModalContent(): void {
    this.modalBodyEl.textContent = "";
    const { cli } = this.state;

    const head = el("div", "cc-modal-head");
    head.appendChild(el("h2", "", "Claude Code CLI — macOS & Windows Setup"));
    const closeBtn = el("button", "cc-btn-xs", "✕ Close") as HTMLButtonElement;
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => this.closeSetupModal());
    head.appendChild(closeBtn);

    // Live Detection Banner
    const statusBanner = el("div", "cc-card");
    const statusText = cli.installed
      ? `● Detected Claude CLI ${cli.version || ""} at ${cli.binaryPath || "PATH"} (${
          cli.authenticated ? "Signed in ✓" : "Run `claude` once in terminal to sign in"
        })`
      : "⚠ Claude Code CLI was not detected yet. Install it below on macOS or Windows:";
    const recheckBtn = el(
      "button",
      "cc-btn-xs",
      "↻ Re-detect CLI"
    ) as HTMLButtonElement;
    recheckBtn.type = "button";
    recheckBtn.style.alignSelf = "flex-start";
    recheckBtn.addEventListener("click", () => void this.fetchFullState());
    statusBanner.append(el("div", "", statusText), recheckBtn);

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
    loginSection.appendChild(createCopyCommandRow("claude"));
    loginSection.appendChild(
      el(
        "p",
        "cc-ws-label",
        "Run `claude` once in your terminal to complete browser sign-in, then click Re-detect CLI above."
      )
    );

    // Account isolation note
    const noteCard = el("div", "cc-card cc-gemini-callout");
    noteCard.appendChild(
      el(
        "p",
        "",
        "100% of Claude Code & Teamwork usage runs directly on your own Claude account. Normal Antigravity chat windows remain 100% Gemini with zero interference!"
      )
    );

    this.modalBodyEl.append(
      head,
      statusBanner,
      macSection,
      winSection,
      loginSection,
      noteCard
    );
  }

  private showToast(message: string): void {
    const t = el("div", "cc-toast", message);
    this.toastStackEl.appendChild(t);
    window.setTimeout(() => {
      if (t.parentNode) {
        t.parentNode.removeChild(t);
      }
    }, 3400);
  }
}

/* ==========================================================================
   Pure DOM Helpers & Formatting Utilities
   ========================================================================== */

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

function createClaudeSparkSvg(size: number): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.1");
  svg.setAttribute("stroke-linecap", "round");

  const paths = [
    "M12 2v20",
    "M2 12h20",
    "M4.9 4.9l14.2 14.2",
    "M19.1 4.9L4.9 19.1",
  ];
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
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

function createSourceBadge(source: string): HTMLElement {
  const s = (source || "").toLowerCase();
  let cls = "cc-badge";
  if (s === "api") cls += " source-api";
  else if (s === "cli") cls += " source-cli";
  else if (s === "catalog" || s === "live") cls += " source-catalog";
  else if (s === "custom") cls += " source-custom";
  return el("span", cls, formatSourceLabel(source));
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

function formatPhaseLabel(status: string): string {
  switch ((status || "").toLowerCase()) {
    case "planning":
      return "Phase 1 · @lead Planning";
    case "executing":
    case "working":
    case "running":
      return "Phase 2 · Parallel Workers";
    case "verifying":
      return "Phase 3 · @verifier Audit";
    case "fixing":
      return "Phase 3 · Auto-Fix Loop";
    case "done":
      return "Verified & Complete ✓";
    case "stopped":
      return "Stopped";
    case "error":
      return "Error";
    default:
      return status.toUpperCase();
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

function summarizeToolInput(
  toolName: string,
  toolInput: Record<string, unknown> | string | undefined,
  alreadyShownPath?: string
): string {
  if (!toolInput) return "";
  if (typeof toolInput === "string") return toolInput;

  const lower = toolName.toLowerCase();
  if (lower === "bash") {
    return typeof toolInput.description === "string" ? toolInput.description : "";
  }
  if (lower === "glob" || lower === "grep") {
    const pat =
      typeof toolInput.pattern === "string"
        ? toolInput.pattern
        : typeof toolInput.query === "string"
          ? toolInput.query
          : "";
    const dir =
      typeof toolInput.path === "string" && toolInput.path !== alreadyShownPath
        ? ` in ${toolInput.path}`
        : "";
    return pat ? `"${pat}"${dir}` : "";
  }
  if (lower === "read") {
    const parts: string[] = [];
    if (typeof toolInput.offset === "number") parts.push(`L${toolInput.offset}`);
    if (typeof toolInput.limit === "number") parts.push(`+${toolInput.limit}`);
    return parts.join(" ");
  }
  return "";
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
