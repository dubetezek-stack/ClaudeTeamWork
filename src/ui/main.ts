/* ==========================================================================
   Claude Code + Teamwork — Main MCP App Frontend Controller
   Replicates the Claude Code IDE extension experience + Multi-Agent Swarm UI.
   ========================================================================== */

import { bridge, copyTextSafe } from "./bridge";
import { classifyMemberStatus, renderPipelineGraph } from "./graph";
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
  type ChatSessionSummary,
  type ChatStreamItem,
  type ClaudeModelInfo,
  type PermissionMode,
  type SaveConfigPayload,
  type TeamBoardPost,
  type TeamMember,
  type TeamRunSummary,
  type TeamSubTab,
} from "./types";

interface SlashCommandDef {
  cmd: string;
  desc: string;
}

const SLASH_COMMANDS: SlashCommandDef[] = [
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
];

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
  private sessionsDrawerOpen = false;
  private setupModalOpen = false;
  private syncingModels = false;

  // Code session runtime state
  private activeSessionId: string | null = null;
  private activeSession: ChatSessionSummary | null = null;
  private chatItemsBySeq = new Map<number, ChatStreamItem>();
  private chatHighestSeq = 0;
  private chatLiveText = "";
  private chatLiveThinking = "";
  private chatPollTimer: number | null = null;
  private chatPollInFlight = false;
  private expandedThinkingKeys = new Set<string>();
  private expandedToolOutputKeys = new Set<string>();

  // Slash command popup state
  private slashPopupVisible = false;
  private slashFiltered: SlashCommandDef[] = [];
  private slashSelectedIndex = 0;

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

  private modelTriggerBtn!: HTMLButtonElement;
  private modelTriggerLabel!: HTMLElement;
  private modelPopover!: HTMLElement;
  private modelListEl!: HTMLElement;
  private customModelQuickInput!: HTMLInputElement;
  private syncModelsBtnTop!: HTMLButtonElement;
  private syncModelsBtnPop!: HTMLButtonElement;
  private permButtons = new Map<PermissionMode, HTMLButtonElement>();

  // Views
  private viewEls = new Map<ActiveTab, HTMLElement>();

  // Code View refs
  private sessionsToggleBtn!: HTMLButtonElement;
  private sessionTitleEl!: HTMLElement;
  private sessionsDrawerEl!: HTMLElement;
  private chatStreamEl!: HTMLElement;
  private slashPopupEl!: HTMLElement;
  private composerTextarea!: HTMLTextAreaElement;
  private chatStopBtn!: HTMLButtonElement;
  private chatSendBtn!: HTMLButtonElement;
  private composerHintStatus!: HTMLElement;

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
      this.composerTextarea.value = args.prompt;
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

    // Auto-select latest session if none selected and sessions exist
    if (!this.activeSessionId && next.sessions.length > 0) {
      const running = next.sessions.find((s) => s.status === "running");
      const chosen = running || next.sessions[0];
      this.selectChatSession(chosen.id, false);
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
    this.renderSessionsDrawer();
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
    headerSub.append(wsBar, this.wsSaveBtn);
    header.append(headerTop, headerSub);

    // 2. Dynamic Model Picker + Permission Bar
    const controlBar = el("div", "cc-control-bar");
    const modelGroup = el("div", "cc-model-group");
    const pickerWrap = el("div", "cc-model-picker-wrap");

    this.modelTriggerBtn = el("button", "cc-model-trigger") as HTMLButtonElement;
    this.modelTriggerBtn.type = "button";
    this.modelTriggerLabel = el("span", "cc-model-trigger-label", "Model");
    const caret = el("span", "", "▾");
    this.modelTriggerBtn.append(this.modelTriggerLabel, caret);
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

    this.modelPopover.append(popHead, this.modelListEl, customBar);
    pickerWrap.append(this.modelTriggerBtn, this.modelPopover);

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

    modelGroup.append(pickerWrap, this.syncModelsBtnTop);

    // Permission Pills
    const permGroup = el("div", "cc-perm-pills");
    const perms: Array<{ mode: PermissionMode; label: string; tip: string }> = [
      {
        mode: "plan",
        label: "Plan (Read-Only)",
        tip: "Read, Glob, Grep only — never modifies files",
      },
      {
        mode: "edit",
        label: "Edit Files",
        tip: "Read, Edit, Write, Glob, Grep",
      },
      {
        mode: "full",
        label: "Full Agent (Edit + Bash)",
        tip: "Read, Edit, Write, Glob, Grep, and Bash terminal commands",
      },
    ];

    for (const p of perms) {
      const btn = el("button", "cc-perm-pill", p.label) as HTMLButtonElement;
      btn.type = "button";
      btn.dataset.perm = p.mode;
      btn.title = p.tip;
      btn.addEventListener("click", () => void this.setPermissionMode(p.mode));
      this.permButtons.set(p.mode, btn);
      permGroup.appendChild(btn);
    }

    controlBar.append(modelGroup, permGroup);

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
      controlBar,
      main,
      this.modalBackdropEl,
      this.toastStackEl
    );
  }

  private buildCodeView(): HTMLElement {
    const view = el("section", "cc-view");

    // Session Topbar
    const topbar = el("div", "cc-code-topbar");
    const stripLeft = el("div", "cc-session-strip-left");
    this.sessionsToggleBtn = el(
      "button",
      "cc-btn-xs",
      "☰ Sessions (0)"
    ) as HTMLButtonElement;
    this.sessionsToggleBtn.type = "button";
    this.sessionsToggleBtn.addEventListener("click", () => {
      this.sessionsDrawerOpen = !this.sessionsDrawerOpen;
      this.sessionsDrawerEl.classList.toggle("is-hidden", !this.sessionsDrawerOpen);
    });

    this.sessionTitleEl = el(
      "span",
      "cc-session-current-title",
      "New Session"
    );
    stripLeft.append(this.sessionsToggleBtn, this.sessionTitleEl);

    const newSessionBtn = el(
      "button",
      "cc-btn-xs",
      "+ New Session"
    ) as HTMLButtonElement;
    newSessionBtn.type = "button";
    newSessionBtn.addEventListener("click", () => this.startNewChatSession());

    topbar.append(stripLeft, newSessionBtn);

    // Collapsible Sessions Drawer
    this.sessionsDrawerEl = el("div", "cc-sessions-drawer is-hidden");

    // Conversation Stream
    this.chatStreamEl = el("div", "cc-chat-stream");

    // Bottom Claude Code Composer
    const composerWrap = el("div", "cc-composer-wrap");
    this.slashPopupEl = el("div", "cc-slash-popup is-hidden");

    const composerBox = el("div", "cc-composer-box");
    this.composerTextarea = el(
      "textarea",
      "cc-composer-textarea"
    ) as HTMLTextAreaElement;
    this.composerTextarea.rows = 2;
    this.composerTextarea.placeholder =
      "Ask Claude Code to inspect, edit, or test files… (Type / for commands, Enter to send, Shift+Enter newline)";

    this.composerTextarea.addEventListener("input", () => {
      this.autoResizeComposer();
      this.updateSlashPopupFromInput();
    });

    this.composerTextarea.addEventListener("keydown", (ev) => {
      if (this.slashPopupVisible && this.slashFiltered.length > 0) {
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          this.slashSelectedIndex =
            (this.slashSelectedIndex + 1) % this.slashFiltered.length;
          this.renderSlashPopup();
          return;
        }
        if (ev.key === "ArrowUp") {
          ev.preventDefault();
          this.slashSelectedIndex =
            (this.slashSelectedIndex - 1 + this.slashFiltered.length) %
            this.slashFiltered.length;
          this.renderSlashPopup();
          return;
        }
        if (ev.key === "Tab" || (ev.key === "Enter" && !ev.shiftKey)) {
          const exactOrPrefix = this.composerTextarea.value.trim();
          // Trigger slash command if user typed just "/cmd" without trailing message
          if (!exactOrPrefix.includes(" ") || ev.key === "Tab") {
            ev.preventDefault();
            this.applySlashCommand(this.slashFiltered[this.slashSelectedIndex]);
            return;
          }
        }
        if (ev.key === "Escape") {
          ev.preventDefault();
          this.hideSlashPopup();
          return;
        }
      }

      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        void this.handleSendChat();
      }
    });

    const composerFooter = el("div", "cc-composer-footer");
    const hints = el("div", "cc-composer-hints");
    const slashBtn = el("button", "cc-btn-xs", "/") as HTMLButtonElement;
    slashBtn.type = "button";
    slashBtn.title = "Slash commands (/teamwork, /plan, /review, /new)";
    slashBtn.addEventListener("click", () => {
      if (!this.composerTextarea.value.startsWith("/")) {
        this.composerTextarea.value = `/${this.composerTextarea.value}`;
      }
      this.composerTextarea.focus();
      this.updateSlashPopupFromInput();
    });

    this.composerHintStatus = el(
      "span",
      "",
      "Runs on your Claude CLI · Gemini chats stay separate"
    );
    hints.append(slashBtn, this.composerHintStatus);

    const actions = el("div", "cc-composer-actions");
    this.chatStopBtn = el("button", "cc-btn-stop", "■ Stop") as HTMLButtonElement;
    this.chatStopBtn.type = "button";
    this.chatStopBtn.style.display = "none";
    this.chatStopBtn.addEventListener("click", () => void this.stopActiveChat());

    this.chatSendBtn = el(
      "button",
      "cc-btn-primary",
      "Send ↵"
    ) as HTMLButtonElement;
    this.chatSendBtn.type = "button";
    this.chatSendBtn.addEventListener("click", () => void this.handleSendChat());

    actions.append(this.chatStopBtn, this.chatSendBtn);
    composerFooter.append(hints, actions);

    composerBox.append(this.composerTextarea, composerFooter);
    composerWrap.append(this.slashPopupEl, composerBox);

    view.append(topbar, this.sessionsDrawerEl, this.chatStreamEl, composerWrap);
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
    statusStrip.append(
      this.teamGoalSummaryEl,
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
    if (tab === "settings") {
      this.renderSettingsView();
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
    }
  }

  private async saveWorkspacePath(): Promise<void> {
    const nextPath = this.wsInput.value.trim();
    await this.saveConfigPatch({ workspacePath: nextPath });
    this.showToast(
      nextPath ? `Workspace set to ${nextPath}` : "Cleared workspace path override"
    );
  }

  private async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.state.config.permissionMode = mode;
    this.renderPermissionPills();
    await this.saveConfigPatch({ permissionMode: mode });
  }

  private async selectDefaultModel(modelId: string): Promise<void> {
    this.state.config.defaultModel = modelId;
    this.setModelPopoverOpen(false);
    this.renderAllStaticControls();
    await this.saveConfigPatch({ defaultModel: modelId });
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
    try {
      const res = await bridge.callTool<{
        config?: unknown;
        models?: unknown[];
      }>("app_save_config", patch as Record<string, unknown>);
      if (res.config) {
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
    const { cli, config, models } = this.state;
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
    const activeModel =
      models.find((m) => m.id === config.defaultModel) || {
        id: config.defaultModel || "default",
        label: config.defaultModel || "Auto — Latest Claude Default",
        source: "alias",
      };
    this.modelTriggerLabel.textContent = activeModel.label;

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

    this.modelListEl.appendChild(
      el(
        "div",
        "cc-model-section-title",
        `Discovered Claude Models (${discovered.length})`
      )
    );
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
    if (model.id === this.state.config.defaultModel) {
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
  private autoResizeComposer(): void {
    const ta = this.composerTextarea;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(150, Math.max(44, ta.scrollHeight))}px`;
  }

  private updateSlashPopupFromInput(): void {
    const val = this.composerTextarea.value;
    if (!val.startsWith("/")) {
      this.hideSlashPopup();
      return;
    }
    const firstToken = val.split(/\s+/)[0].toLowerCase();
    // Hide if user has moved past command into multiline text that doesn't match
    if (val.includes("\n")) {
      this.hideSlashPopup();
      return;
    }

    this.slashFiltered = SLASH_COMMANDS.filter((c) =>
      c.cmd.startsWith(firstToken)
    );
    if (this.slashFiltered.length === 0) {
      this.hideSlashPopup();
      return;
    }

    this.slashSelectedIndex = Math.min(
      this.slashSelectedIndex,
      this.slashFiltered.length - 1
    );
    this.slashPopupVisible = true;
    this.renderSlashPopup();
  }

  private renderSlashPopup(): void {
    this.slashPopupEl.textContent = "";
    this.slashPopupEl.classList.toggle("is-hidden", !this.slashPopupVisible);
    if (!this.slashPopupVisible) return;

    this.slashFiltered.forEach((item, idx) => {
      const btn = el("button", "cc-slash-item") as HTMLButtonElement;
      btn.type = "button";
      if (idx === this.slashSelectedIndex) {
        btn.classList.add("is-active");
      }
      btn.append(
        el("span", "cc-slash-cmd", item.cmd),
        el("span", "cc-slash-desc", item.desc)
      );
      btn.addEventListener("click", () => this.applySlashCommand(item));
      this.slashPopupEl.appendChild(btn);
    });
  }

  private hideSlashPopup(): void {
    this.slashPopupVisible = false;
    this.slashPopupEl.classList.add("is-hidden");
  }

  private applySlashCommand(def: SlashCommandDef): void {
    const remainder = this.composerTextarea.value
      .replace(/^\/\S*\s*/, "")
      .trim();
    this.hideSlashPopup();

    switch (def.cmd) {
      case "/teamwork": {
        this.composerTextarea.value = "";
        this.autoResizeComposer();
        this.switchTab("teamwork");
        this.setLauncherOpen(true);
        if (remainder) {
          this.launcherGoalInput.value = remainder;
        }
        this.launcherGoalInput.focus();
        return;
      }
      case "/plan": {
        this.composerTextarea.value = remainder;
        this.autoResizeComposer();
        void this.setPermissionMode("plan");
        this.showToast("Switched to Plan (Read-Only) mode");
        this.composerTextarea.focus();
        return;
      }
      case "/review": {
        const reviewPrompt =
          remainder ||
          "Perform a thorough code review of recent changes in this workspace: check correctness, edge cases, security, cross-platform behavior, and suggest concrete fixes.";
        this.composerTextarea.value = reviewPrompt;
        this.autoResizeComposer();
        this.composerTextarea.focus();
        return;
      }
      case "/new": {
        this.composerTextarea.value = remainder;
        this.autoResizeComposer();
        this.startNewChatSession();
        this.composerTextarea.focus();
        return;
      }
    }
  }

  private startNewChatSession(): void {
    this.stopChatPollingTimer();
    this.activeSessionId = null;
    this.activeSession = null;
    this.chatItemsBySeq.clear();
    this.chatHighestSeq = 0;
    this.chatLiveText = "";
    this.chatLiveThinking = "";
    this.sessionsDrawerOpen = false;
    this.sessionsDrawerEl.classList.add("is-hidden");
    this.renderSessionsDrawer();
    this.renderChatStream(true);
    this.renderAllStaticControls();
  }

  private selectChatSession(sessionId: string, closeDrawer = true): void {
    if (this.activeSessionId !== sessionId) {
      this.stopChatPollingTimer();
      this.activeSessionId = sessionId;
      this.activeSession =
        this.state.sessions.find((s) => s.id === sessionId) || null;
      this.chatItemsBySeq.clear();
      this.chatHighestSeq = 0;
      this.chatLiveText = "";
      this.chatLiveThinking = "";
    }
    if (closeDrawer) {
      this.sessionsDrawerOpen = false;
      this.sessionsDrawerEl.classList.add("is-hidden");
    }
    this.renderSessionsDrawer();
    void this.pollChatSession(true);
  }

  private async handleSendChat(): Promise<void> {
    const raw = this.composerTextarea.value.trim();
    if (!raw) return;

    // Handle direct slash commands entered + Enter
    if (raw.startsWith("/")) {
      const first = raw.split(/\s+/)[0].toLowerCase();
      const matched = SLASH_COMMANDS.find((c) => c.cmd === first);
      if (matched) {
        this.applySlashCommand(matched);
        return;
      }
    }

    this.hideSlashPopup();
    this.composerTextarea.value = "";
    this.autoResizeComposer();
    this.chatSendBtn.disabled = true;

    try {
      const res = await bridge.callTool<{
        sessionId?: string;
        id?: string;
        status?: string;
      }>("app_chat_send", {
        sessionId: this.activeSessionId || undefined,
        prompt: raw,
        model: this.state.config.defaultModel,
        permissionMode: this.state.config.permissionMode,
        workspacePath: this.state.config.workspacePath || undefined,
      });

      const sid = res.sessionId || res.id || this.activeSessionId;
      if (sid) {
        if (this.activeSessionId !== sid) {
          this.activeSessionId = sid;
          this.chatItemsBySeq.clear();
          this.chatHighestSeq = 0;
        }
        await this.pollChatSession(true);
        this.ensureChatPolling();
      }
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : "Failed to send prompt to Claude."
      );
    } finally {
      this.chatSendBtn.disabled = false;
    }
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
        this.renderSessionsDrawer();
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

  private async pollChatSession(forceFullScroll: boolean): Promise<void> {
    if (!this.activeSessionId || this.chatPollInFlight) return;
    this.chatPollInFlight = true;
    const requestedSessionId = this.activeSessionId;

    try {
      const args: Record<string, unknown> = { sessionId: requestedSessionId };
      if (this.chatHighestSeq > 0) {
        args.sinceSeq = this.chatHighestSeq;
      }

      const raw = await bridge.callTool<{
        session?: unknown;
        items?: unknown[];
        liveText?: string;
        liveThinking?: string;
        nextSeq?: number;
      }>("app_chat_poll", args);

      if (this.activeSessionId !== requestedSessionId) return;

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

      this.renderSessionsDrawer();
      this.renderChatStream(forceFullScroll);
      this.renderAllStaticControls();
    } catch {
      this.stopChatPollingTimer();
    } finally {
      this.chatPollInFlight = false;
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

  private renderSessionsDrawer(): void {
    const count = this.state.sessions.length;
    this.sessionsToggleBtn.textContent = `☰ Sessions (${count})`;
    this.sessionTitleEl.textContent = this.activeSession
      ? `${this.activeSession.title} · ${this.activeSession.model}`
      : "New Claude Session";

    const isRunning = this.activeSession?.status === "running";
    this.chatStopBtn.style.display = isRunning ? "inline-flex" : "none";
    this.composerHintStatus.textContent = isRunning
      ? "● Claude is working…"
      : "Runs on your Claude CLI · Gemini chats stay separate";

    this.sessionsDrawerEl.textContent = "";
    if (count === 0) {
      const empty = el(
        "div",
        "cc-session-current-title",
        "No saved sessions yet — send a prompt below to start."
      );
      empty.style.padding = "6px 4px";
      this.sessionsDrawerEl.appendChild(empty);
      return;
    }

    for (const s of this.state.sessions) {
      const row = el("div", "cc-session-row");
      if (s.id === this.activeSessionId) {
        row.classList.add("is-active");
      }

      const left = el("div", "cc-session-row-main");
      const dot = el(
        "span",
        `cc-status-dot ${
          s.status === "running"
            ? "working"
            : s.status === "error"
              ? "err"
              : "ok"
        }`
      );
      const title = el("span", "cc-session-row-title", s.title);
      const modelBadge = el("span", "cc-badge", s.model);
      left.append(dot, title, modelBadge);

      const delBtn = el("button", "cc-session-del-btn", "×") as HTMLButtonElement;
      delBtn.type = "button";
      delBtn.title = "Delete session";
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void this.deleteChatSession(s.id);
      });

      row.append(left, delBtn);
      row.addEventListener("click", () => this.selectChatSession(s.id, true));
      this.sessionsDrawerEl.appendChild(row);
    }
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
        const body = el("div", "", item.text || "");
        bubble.append(meta, body);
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
      const left = el("span", "", "● Claude CLI running…");
      const stopInline = el("button", "cc-btn-stop", "■ Stop") as HTMLButtonElement;
      stopInline.type = "button";
      stopInline.addEventListener("click", () => void this.stopActiveChat());
      runFooter.append(left, stopInline);
      stream.appendChild(runFooter);
    } else if (this.activeSession?.costUsd !== undefined) {
      const sessionMeta = el("div", "cc-meta-footer");
      sessionMeta.textContent = `Session total: $${this.activeSession.costUsd.toFixed(4)}`;
      stream.appendChild(sessionMeta);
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
          this.composerTextarea.value =
            "Map out the architecture, key entrypoints, and data flow of this project.";
          this.composerTextarea.focus();
        },
      },
      {
        title: "Review Recent Changes",
        sub: "Audit code quality, types & edge cases",
        action: () => {
          this.composerTextarea.value =
            "Review recent changes for bugs, missing error handling, and cross-platform issues.";
          this.composerTextarea.focus();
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

    card.append(head, starters);
    return card;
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
    if (typeof item.costUsd === "number") {
      parts.push(`$${item.costUsd.toFixed(4)}`);
    }
    if (item.text) {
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
      }>("app_team_poll", args);

      if (this.activeRunId !== requestedRunId) return;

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
    idGroup.appendChild(el("span", "cc-badge", member.model));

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
