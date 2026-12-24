import { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { appendToLog, logNewTurn, logToolCall, readAnswerJson } from "../shared/agent-log";
import { ApprovalDesk, approvalArgs, asksUser, userMessageLine } from "./approvals";
import {
  buildToolDiffPreview,
  prepareAttachments,
  writeAttachments,
  type AttachmentInput,
  type PreparedAttachment,
  promptArg,
  readOnlyArgs,
  savedPermissionMode,
  latestPrompts,
} from "./chat-runner";
import {
  allowedModels,
  capModel,
  ceilingModel,
  chooseForTask,
  chooseForVerifier,
  contextArgs,
  harder,
  leanArgs,
  modeArgs,
  modelArgs,
  PLANNER,
  readLeadChoice,
  strongerModel,
  VERIFIER,
  withEffort,
  allowedEfforts,
  capEffort,
  type ModelChoice,
} from "./economy";
import {
  AGY_ENV,
  geminiArgs,
  geminiProblem,
  GeminiTurnReader,
  getGeminiInfo,
  locateAgyBinary,
} from "./gemini";
import { keepAwake } from "./keep-awake";
import {
  apiKeyEnv,
  INSTALL_COMMANDS,
  isWindows,
  killProcessTree,
  locateClaudeBinary,
  resolveValidWorkingDirectory,
  spawnClaudeProcess,
  ensurePrivateDir,
  preparePrivateDataDir,
  writePrivateFile,
} from "./platform";
import { extractNotes, SharedContext, type FileRef, type NewNote } from "./shared-context";
import { ReadPool } from "./read-pool";
import { RemoteLink } from "./remote-link";
import { describeToolCall } from "./tool-label";
import { addUsage, latestPlanLimits, limitsSection, lowestGeminiLimit, UsageMeter } from "./usage";
import {
  allowedToolsForMode,
  availableToolsForMode,
  isGeminiModel,
  type AgentTurnOutput,
  type ApprovalDecision,
  type ApprovalRequest,
  type ChatAttachment,
  type ContextWindow,
  type EffortSetting,
  type GeminiQuota,
  type PermissionMode,
  type PlanLimits,
  type TaskDifficulty,
  type TeamBoardKind,
  type TeamBoardPost,
  type TeamMember,
  type TeamRunRecord,
  type TeamRunStatus,
  type TeamRunSummary,
  type TokenUsage,
} from "./types";
import { filesOverlap, isOwned } from "./file-overlap";

export interface PlannedWorkerSpec {
  name: string;
  taskTitle: string;
  ownedFiles: string[];
  instructions: string;
  difficulty: TaskDifficulty;
  /** What the lead chose; used in efficiency mode only. */
  choice: Partial<ModelChoice>;
  agent: "claude" | "gemini";
  /** Names of other workers in the plan, never in a circle. */
  dependsOn: string[];
  /** The code this worker needs, so that it does not search for it. */
  context: FileRef[];
}

/** Simple work the lead does itself instead of planning a team. */
export interface LeadTask {
  taskTitle: string;
  ownedFiles: string[];
  /** False when the lead checks its own work and @verifier does not run. */
  verify: boolean;
  /** Efficiency mode: the model and effort the lead asks for its own work turn. */
  choice: Partial<ModelChoice>;
  /** What that turn needs when it runs on a cheaper model, without the planning conversation. */
  instructions: string;
}

export interface ParsedLeadPlan {
  /** Empty only when there is a `leadTask`. */
  workers: PlannedWorkerSpec[];
  verificationCriteria: string;
  leadNotes?: string;
  /** What the lead learned and the workers should know. */
  sharedNotes: NewNote[];
  verifierChoice: Partial<ModelChoice>;
  leadTask?: LeadTask;
}

/** The lead decides the team's size; this only stops a runaway plan. */
const MAX_TEAM_SIZE = 50;
export const MAX_PARALLEL_WORKERS = 24;

/** How many agents run at once; the others wait in line. 0 means automatic. */
export function parallelLimit(setting: number | undefined): number {
  if (setting && setting > 0) return Math.min(MAX_PARALLEL_WORKERS, Math.round(setting));
  // Each agent is a process of its own, so it depends on the computer
  return Math.max(4, Math.min(16, os.cpus().length));
}

/** Stands for a goal or message that only has files. */
const FILES_ONLY_TEXT = "See the attached files.";
const FILES_HEADER =
  "Files the user attached (open them with the Read tool when they matter to your task):";

function filesSection(files: TeamRunRecord["files"]): string[] {
  if (!files?.length) return [];
  return ["", FILES_HEADER, ...files.map((f) => `- ${f.path} (${f.name})`)];
}

const MAX_WORKER_GOAL_CHARS = 8_000;
const MAX_WORKER_PLAN_CHARS = 600;

const LEAD_TASK_RULES = [
  `First decide whether the request needs a team at all:`,
  `- Use "leadTask" instead of "workers" only for a very simple request that is cheaper to do yourself than to delegate, such as one small, clear edit. You then do the work yourself in your next turn, with the tools to edit; now you still only plan.`,
  `- Never use "leadTask" when the user asks to split the work, for a team, or for a number of agents or workers. Then always plan "workers".`,
  `- "verify" says whether @verifier checks your work after it. Usually keep it true. Set it to false only for trivial, low-risk work that you can fully check yourself.`,
  `- With "workers", @verifier always runs.`,
];

/** Efficiency mode: the lead may do its own simple task on a cheaper model. */
function cheaperLeadRules(models: string[]): string[] {
  return [
    `- With "leadTask" you may set "model" and "effort" for your own work turn. Choose the cheapest model that can surely do the task, or leave "model" out to keep your own.`,
    `- "instructions" is required with a cheaper model: that turn starts a new conversation which does not see this planning, so write there all it needs (paths, exact changes, decisions).`,
    `- If the user asks not to lower or change the model, never lower it: leave "model" out of "leadTask", and set the "model" of every worker to "${models[models.length - 1]}", which is yours.`,
  ];
}

const ANSWER_FORMAT = `output ONLY {"answer": "<your answer, in Markdown>"} and nothing else`;

/** How the lead divides the work; `splitSimple` also gives simple parts to cheaper models. */
function teamSizeRules(splitSimple: boolean): string[] {
  return [
    `You decide how many workers the team has, from 1 to ${MAX_TEAM_SIZE}. If the user asks for a team or says how many agents or workers to use, plan that. Otherwise:`,
    `- Use one worker, unless parts of the work are independent. Never give the same feature or the same piece of code to different workers.`,
    ...(splitSimple
      ? [
          `- Give a simple part (texts, renames, styles, docs, small specified edits) to its own worker when a cheaper model can do it without depending on the rest, and it is large enough to pay for a new conversation. Keep tiny changes with the related work.`,
        ]
      : [`- Split only when independent parts are large enough to gain from running at the same time.`]),
    `- A really large job may still be split into stages that run one after the other with "dependsOn". Give the exact line ranges in "context" so that nobody reads a whole file.`,
  ];
}

/** Without efficiency mode, only the simple tasks may go below the workers' model. */
function splitModelRules(models: string[], workerModel: string): string[] {
  return [
    `- Set "difficulty" for each worker: "simple", "normal" or "hard". Only a "simple" one runs on a cheaper model: you may set its "model" to ${models.map((m) => `"${m}"`).join(" or ")}. The others run on "${workerModel}".`,
    `- If the user asks not to lower or change the model, mark no worker "simple".`,
  ];
}

const DEPENDENCY_RULES = [
  `CRITICAL RULE: Workers that run at the same time must NEVER own the same file. Give the same file to two workers only when one depends on the other, directly or through a chain.`,
  `"dependsOn" is optional: the names of workers that must end before this one starts. It then gets their reports. Use it only when needed, since it makes the run slower.`,
];

const CONTEXT_RULES = [
  `Workers do not see this conversation. They get your instructions, your summary and only the first ${MAX_WORKER_GOAL_CHARS} characters of the request, so put what you learned into the instructions (paths, function names, decisions).`,
  `"context" is optional: the exact line ranges a worker needs, so that it does not search. Ranges of files it does not own are pasted into its prompt. For files it owns it only gets the range, because it must read a file before editing it.`,
];

/** Writing the plan took about half of the planning time, and every worker waits for it. */
const SHORT_PLAN_RULES = [
  `Nobody works until your plan is complete, so be quick: read only what you need to split the work and to decide, and write a short plan.`,
  `- Keep the instructions of each worker under about 1,500 characters. Go over it only for a contract that workers share or a detail that is easy to get wrong.`,
  `- Say what must be true at the end, the decisions, and the names and paths. Leave out code the worker can write, what "context" already shows, and general advice.`,
];

const ATTACHMENT_RULE = `Describe in the instructions what matters in each attached file or image, so that workers rarely have to open it.`;

/** Efficiency mode: only the models and efforts up to the lead's own are offered. */
function economyPlanningRules(models: string[], ceiling: string, effort: EffortSetting): string[] {
  const medium = (model: string) => capEffort("medium", model, ceiling, effort);
  const choice = !models.includes("sonnet")
    ? [`- Use "haiku" for every worker and for the verifier, with "${medium("haiku")}" effort.`]
    : [
        `- Usual choice: "sonnet" for workers and for the verifier, with "${medium("sonnet")}" effort.`,
        models.includes("opus")
          ? `- "haiku" for mechanical, fully specified edits; "opus" for a worker only when its task is really subtle; "opus" for the verifier only when the change is subtle or risky.`
          : `- "haiku" for mechanical, fully specified edits. No model above "sonnet" is available.`,
      ];
  return [
    `Spend as few tokens as possible. You decide the model and effort of each worker and of the verifier:`,
    `- You run on "${ceiling}" with "${effort}" effort, which is the ceiling: on your own model use at most "${effort}" effort; on a weaker model at most "${allowedEfforts(["haiku"], "opus", effort).pop()}". Higher efforts are lowered.`,
    `- Choose first by whether the model is capable of the task, then by cost: a cheaper model with a higher effort is often better than a stronger one.`,
    ...choice,
    `- "difficulty" decides the model of a worker only when you leave its "model" out.`,
  ];
}

const ALL_GEMINI_PLANNING_RULES = [
  `Every worker runs on Gemini, which does not see this conversation. Give each one clear, complete and self-contained instructions, with paths and decisions.`,
];

const GEMINI_PLANNING_RULES = [
  `Each worker runs on Claude or on Gemini, which you set in "agent":`,
  `- Use "gemini" for self-contained tasks with clear, complete instructions, and "claude" for the rest.`,
  `- If the user asks for a certain split between them, follow it.`,
];

/** In a mixed team, Gemini gets no task when it has this much left or less. */
const MIN_GEMINI_PERCENT = 5;

/** How agents write what they learned; read by extractNotes. */
const NOTES_FORMAT = [
  `<context>`,
  `- path/to/file.ts: one short fact, with line numbers`,
  `- general: one short fact about the whole project`,
  `</context>`,
];

/** Keeps the conversation of a worker short, since each step sends all of it again. */
const WORKING_RULES = [
  `Working rules (each step sends your whole conversation again, so take few steps):`,
  `- Start from the files and line ranges given here. Read with offset and limit.`,
  `- Make independent tool calls together in one step.`,
  `- Do not read a file again after editing it.`,
  `- Run only the checks that concern your task; @verifier runs the full ones.`,
  `- Stop when the assignment is done. Keep the final report under 900 characters.`,
  `- Others may be changing this project too. Never run \`git stash\`, \`checkout\`, \`switch\`, \`restore\`, \`reset\` or \`clean\`, or otherwise discard or set aside changes you did not make, unless the user's request asks for it.`,
];

/** The user may be away, and a worker that waits for an answer holds up the team. */
const COMMANDS_ASK_RULE = `- In this run commands may stop until the user approves them, also those of @verifier. Give workers only the commands their task cannot do without, and leave checks, builds and installs to @verifier, so that the user is asked once. So keep "verify" true when the work needs one of them.`;

const MAX_EARLIER_REQUESTS_CHARS = 3_000;

const LEAD_PLANNING_TITLE = "Plan the work";

const RESERVED_NAMES = new Set(["lead", "verifier", "all", "user", "coordinator"]);

function sanitizeWorkerName(raw: string, index: number, used: Set<string>): string {
  let slug = raw
    .replace(/^@+/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 22);

  if (!slug || RESERVED_NAMES.has(slug)) {
    slug = `worker-${index + 1}`;
  }
  let candidate = slug;
  let suffix = 2;
  while (used.has(candidate) || RESERVED_NAMES.has(candidate)) {
    candidate = `${slug.slice(0, 19)}-${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Extracts a JSON object or array from Lead's output, handling raw JSON,
 * ```json ... ``` markdown fences, or surrounding explanatory prose.
 */
function extractJsonSubstring(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Direct parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Markdown code fence ```json ... ``` or ``` ... ```
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(trimmed)) !== null) {
    const body = m[1].trim();
    try {
      return JSON.parse(body);
    } catch {
      // keep trying other fences
    }
  }

  // 3. Balanced brace/bracket scan
  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  if (firstObj !== -1 && lastObj > firstObj) {
    try {
      return JSON.parse(trimmed.slice(firstObj, lastObj + 1));
    } catch {
      // continue
    }
  }

  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");
  if (firstArr !== -1 && lastArr > firstArr) {
    try {
      return JSON.parse(trimmed.slice(firstArr, lastArr + 1));
    } catch {
      // continue
    }
  }

  return null;
}

/**
 * Parses Lead's JSON plan into validated worker assignments,
 * with safe fallback splitting if the model outputs unstructured prose.
 */
export function parseLeadPlan(
  rawText: string,
  goal: string,
  geminiReady = false,
  workspacePath = ""
): ParsedLeadPlan {
  const parsed = extractJsonSubstring(rawText);
  const usedNames = new Set<string>();

  let rawWorkers: unknown[] = [];
  let verificationCriteria =
    "Verify all worker deliverables match their briefs, owned file boundaries are respected, and there are no syntax or runtime errors.";
  let leadNotes: string | undefined;
  let sharedNotes: NewNote[] = [];
  let verifierChoice: Partial<ModelChoice> = {};

  if (Array.isArray(parsed)) {
    rawWorkers = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.workers)) rawWorkers = obj.workers;
    else if (Array.isArray(obj.tasks)) rawWorkers = obj.tasks;
    else if (Array.isArray(obj.subtasks)) rawWorkers = obj.subtasks;
    else if (Array.isArray(obj.members)) rawWorkers = obj.members;

    const vc =
      obj.verificationCriteria ?? obj.verification ?? obj.verify ?? obj.criteria;
    if (typeof vc === "string" && vc.trim()) {
      verificationCriteria = vc.trim();
    } else if (Array.isArray(vc)) {
      verificationCriteria = vc.map(String).join("; ");
    }

    if (typeof obj.summary === "string" && obj.summary.trim()) {
      leadNotes = obj.summary.trim();
    }
    if (Array.isArray(obj.sharedContext)) sharedNotes = obj.sharedContext.flatMap(readLeadNote);
    verifierChoice = readLeadChoice(obj.verifier);
  }

  const workers: PlannedWorkerSpec[] = [];
  /** The names as the lead wrote them; the final ones may differ. */
  const finalNames = new Map<string, string>();
  const wantedDependencies = new Map<string, string[]>();
  for (let i = 0; i < rawWorkers.length && workers.length < MAX_TEAM_SIZE; i++) {
    const item = rawWorkers[i];
    if (!item || typeof item !== "object") continue;
    const w = item as Record<string, unknown>;

    const rawName =
      typeof w.name === "string"
        ? w.name
        : typeof w.id === "string"
          ? w.id
          : `worker-${i + 1}`;
    const name = sanitizeWorkerName(rawName, i, usedNames);
    const nameKey = plainName(rawName);
    if (!finalNames.has(nameKey)) finalNames.set(nameKey, name);
    wantedDependencies.set(name, readNames(w.dependsOn));

    const taskTitle =
      (typeof w.taskTitle === "string" && w.taskTitle.trim()) ||
      (typeof w.title === "string" && w.title.trim()) ||
      (typeof w.task === "string" && w.task.trim()) ||
      `Subtask ${i + 1}`;

    const ownedFiles = readFileNames(w.ownedFiles ?? w.files ?? w.paths);

    const instructions =
      (typeof w.instructions === "string" && w.instructions.trim()) ||
      (typeof w.brief === "string" && w.brief.trim()) ||
      (typeof w.prompt === "string" && w.prompt.trim()) ||
      (typeof w.description === "string" && w.description.trim()) ||
      taskTitle;

    workers.push({
      name,
      taskTitle,
      ownedFiles,
      instructions,
      difficulty: w.difficulty === "simple" || w.difficulty === "hard" ? w.difficulty : "normal",
      choice: readLeadChoice(w),
      agent: geminiReady && w.agent === "gemini" ? "gemini" : "claude",
      dependsOn: [],
      context: Array.isArray(w.context) ? w.context.flatMap(readFileRef) : [],
    });
  }

  const leadTask = workers.length === 0 ? readLeadTask(parsed) : null;
  if (leadTask) {
    return { workers, verificationCriteria, leadNotes, sharedNotes, verifierChoice, leadTask };
  }

  if (workers.length === 0) {
    // Graceful fallback 2-worker split if Lead answered in plain prose without JSON
    workers.push(
      {
        name: sanitizeWorkerName("worker-1", 0, usedNames),
        taskTitle: "Core implementation & logic",
        ownedFiles: [],
        difficulty: "normal",
        choice: {},
        agent: "claude",
        dependsOn: [],
        context: [],
        instructions: `Execute the primary implementation slice for goal: ${goal}\n\nLead context:\n${rawText.slice(0, 1500)}`,
      },
      {
        name: sanitizeWorkerName("worker-2", 1, usedNames),
        taskTitle: "Edge cases, integration & polish",
        ownedFiles: [],
        difficulty: "normal",
        choice: {},
        agent: "claude",
        dependsOn: [],
        context: [],
        instructions: `Inspect and complete supporting integration, edge cases, and documentation/tests for goal: ${goal}\n\nLead context:\n${rawText.slice(0, 1500)}`,
      }
    );
  }

  linkWorkers(workers, (worker) =>
    (wantedDependencies.get(worker) ?? []).flatMap((raw) => {
      const key = plainName(raw);
      return finalNames.get(key) ?? workers.find((w) => w.name === key)?.name ?? [];
    }),
    workspacePath
  );
  return { workers, verificationCriteria, leadNotes, sharedNotes, verifierChoice };
}

function readFileNames(value: unknown): string[] {
  return readNames(value)
    .map((f) => f.trim())
    .filter(Boolean);
}

/** The task the lead keeps for itself, or null when its reply has none. */
function readLeadTask(parsed: unknown): LeadTask | null {
  const task = (parsed as Record<string, unknown> | null)?.leadTask;
  if (!task || typeof task !== "object" || Array.isArray(task)) return null;
  const { taskTitle, ownedFiles, verify, instructions } = task as Record<string, unknown>;
  return {
    taskTitle: (typeof taskTitle === "string" && taskTitle.trim()) || "Do the request",
    ownedFiles: readFileNames(ownedFiles),
    verify: verify !== false,
    choice: readLeadChoice(task),
    instructions: typeof instructions === "string" ? instructions.trim() : "",
  };
}

function plainName(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim().toLowerCase();
}

function readNames(value: unknown): string[] {
  const list = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [];
  return list.filter((v): v is string => typeof v === "string");
}

function readFileRef(value: unknown): FileRef[] {
  const { file, lines, note } = (value ?? {}) as Record<string, unknown>;
  if (typeof file !== "string" || !file.trim()) return [];
  const ref: FileRef = { file: file.trim() };
  const range = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(String(lines ?? ""));
  if (range) {
    const from = Number(range[1]);
    const to = Number(range[2] ?? range[1]);
    if (from > 0 && to >= from) Object.assign(ref, { from, to });
  }
  if (typeof note === "string" && note.trim()) ref.note = note.trim();
  return [ref];
}

/** Everyone a worker waits for, directly or through others. */
function dependencyChain(
  name: string,
  workers: Array<Pick<TeamMember, "name" | "dependsOn">>
): Set<string> {
  const chain = new Set<string>();
  const visit = (current: string) => {
    for (const next of workers.find((w) => w.name === current)?.dependsOn ?? []) {
      if (chain.has(next)) continue;
      chain.add(next);
      visit(next);
    }
  };
  visit(name);
  return chain;
}

/** Fills in dependsOn without circles, and puts workers that may share a file one after the other. */
function linkWorkers(
  workers: PlannedWorkerSpec[],
  wanted: (name: string) => string[],
  root: string
): void {
  const dependsOn = (a: string, b: string) => dependencyChain(a, workers).has(b);
  for (const worker of workers) {
    for (const name of wanted(worker.name)) {
      if (name === worker.name || worker.dependsOn.includes(name)) continue;
      if (!dependsOn(name, worker.name)) worker.dependsOn.push(name);
    }
  }
  workers.forEach((later, i) => {
    workers.slice(0, i).forEach((earlier) => {
      if (!filesOverlap(later.ownedFiles, earlier.ownedFiles, root)) return;
      if (dependsOn(later.name, earlier.name) || dependsOn(earlier.name, later.name)) return;
      later.dependsOn.push(earlier.name);
    });
  });
}

function plainPath(file: string): string {
  return path.posix.normalize(file.replace(/\\/g, "/"));
}

function readLeadNote(value: unknown): NewNote[] {
  const { file, note } = (value ?? {}) as Record<string, unknown>;
  if (typeof note !== "string" || !note.trim()) return [];
  const name = typeof file === "string" ? file.trim() : "";
  return [{ file: /^(?:general|null)?$/i.test(name) ? null : name, text: note }];
}

export interface StartTeamInput {
  goal: string;
  workspacePath?: string;
  leadModel?: string;
  workerModel?: string;
  verifierModel?: string;
  parallelWorkers?: number;
  splitSimple?: boolean;
  permissionMode?: PermissionMode;
  useNativeAgentTeams?: boolean;
  attachments?: AttachmentInput[];
}

/** Settings a run starts from; the input of one run overrides them. */
export interface TeamDefaults {
  workspacePath: string;
  defaultModel: string;
  leadModel: string;
  workerModel: string;
  verifierModel: string;
  /** Lets the lead give some tasks to this Gemini model. With a Gemini `workerModel`, all go there. */
  geminiWorkerModel?: string;
  parallelWorkers: number;
  permissionMode: PermissionMode;
  effort?: EffortSetting;
  economy?: boolean;
  /** Lets the lead give simple, independent parts to cheaper models. On unless turned off. */
  splitSimple?: boolean;
  contextWindow?: ContextWindow;
  useNativeAgentTeams: boolean;
  /** Shows each Claude agent in Remote Control while it works. */
  remoteControl?: boolean;
  anthropicApiKey?: string;
}

function resolveTeamSettings(input: Omit<StartTeamInput, "goal">, defaults: TeamDefaults) {
  const fallbackModel = defaults.defaultModel || "default";
  // The lead and the verifier are always Claude
  const claudeModel = isGeminiModel(fallbackModel) ? "default" : fallbackModel;
  const claudeOnly = (id: string | undefined) => (id && !isGeminiModel(id) ? id : claudeModel);
  const workerModel = input.workerModel?.trim() || defaults.workerModel;
  const economy = defaults.economy ?? false;
  const effort = defaults.effort ?? "default";
  const ceiling = ceilingModel(input.leadModel?.trim() || defaults.leadModel || defaults.defaultModel);
  return {
    run: {
      leadModel: economy
        ? ceiling
        : claudeOnly(input.leadModel?.trim() || defaults.leadModel),
      // Efficiency mode replaces the default model, but not a Gemini chosen for the workers
      workerModel: workerModel || (economy ? claudeModel : fallbackModel),
      verifierModel: economy
        ? capModel(VERIFIER.model, ceiling)
        : claudeOnly(input.verifierModel?.trim() || defaults.verifierModel),
      parallelWorkers: input.parallelWorkers ?? defaults.parallelWorkers ?? 0,
      splitSimple: input.splitSimple ?? defaults.splitSimple ?? true,
      permissionMode: input.permissionMode || defaults.permissionMode || "edit",
      useNativeAgentTeams: input.useNativeAgentTeams ?? defaults.useNativeAgentTeams ?? false,
      economy,
      contextWindow: defaults.contextWindow,
    },
    leadEffort: economy ? withEffort(PLANNER, effort).effort : effort,
    verifierEffort: economy ? chooseForVerifier(effort, {}, ceiling).effort : effort,
  };
}

/** One request on its way through lead, workers and verifier. Deleted when it ends. */
interface Pipeline {
  step: "plan" | "work" | "verify";
  /** Set for a new request on a finished run; without it, the run's goal is planned. */
  followUp?: {
    request: string;
    previous: Pick<TeamRunSummary, "status" | "error"> & { leadLowered: boolean };
  };
  /** What the user says after this many posts belongs to this request. */
  boardStart: number;
  userEffort?: EffortSetting;
  geminiWorkerModel?: string;
  /** What the lead was told about Gemini when it planned. */
  geminiReady?: boolean;
  /** Set when the lead does the work itself. */
  leadWork?: {
    task: LeadTask;
    /** It runs on a cheaper model, in a new conversation. */
    lowered: boolean;
    /** What the user told the team while the lead was planning. */
    messages: string[];
  };
  /** The audit that asked for a fix, so that the next one only checks the fix. */
  firstAudit?: { report: string; reports: string; fixed: string[]; edits: number };
  /** Fixes the verifier asked for that have not ended. */
  fixes?: Array<{ worker: string; feedback: string; started?: boolean }>;
  /** The parts of the run state that Resume needs, filled in when the run is saved. */
  kept?: {
    instructions: Array<[string, string]>;
    context: Array<[string, FileRef[]]>;
    turns: Array<[string, PipelineTurn]>;
    inbox: Array<[string, string[]]>;
    strayEdits: Array<[string, string[]]>;
    userEdits: number;
  };
}

/** The last step a member began in the pipeline. */
interface PipelineTurn {
  step: string;
  /** Its conversation, while that step has not ended well. */
  session?: string;
}

/** `pipeline` stays on the server: neither a poll nor the list returns it. */
type SavedRun = TeamRunRecord & { pipeline?: Pipeline };

interface InternalRunState {
  record: SavedRun;
  turns: Map<string, PipelineTurn>;
  instructionsByMember: Map<string, string>;
  contextByMember: Map<string, FileRef[]>;
  /** What the Claude agents read and changed, for those that start later. Never saved. */
  pool: ReadPool;
  /** Workers whose turn in the pipeline has not started yet. */
  queued: Set<string>;
  activeProcs: Map<string, ChildProcess>;
  /** What each process waits for the user to allow. */
  desks: WeakMap<ChildProcess, ApprovalDesk>;
  /** Where each process can be followed in Remote Control. */
  remotes: WeakMap<ChildProcess, RemoteLink>;
  remoteControl: boolean;
  /** The user was told once that Remote Control does not work. */
  remoteWarned: boolean;
  /** What each running process is writing. */
  writing: WeakMap<ChildProcess, () => { live: string; reply: string }>;
  /** Members whose prompt is being built, just before their process starts. */
  preparing: Set<string>;
  stoppedMembers: Set<string>;
  cancelled: boolean;
  /** True while the lead -> workers -> verifier pipeline is running. */
  orchestrating: boolean;
  /** User messages waiting for a member that is busy or has not started yet. */
  inbox: Map<string, string[]>;
  /** Turns started by a user message, outside the pipeline, and the member of each. */
  followUps: Map<Promise<void>, string>;
  /** Counts worker turns started by user messages, so the audit can be repeated. */
  userEdits: number;
  /** Files each member edited outside its own ones, for @verifier to check. */
  strayEdits: Map<string, Set<string>>;
  /** Why the run cannot count as successful, apart from failed workers. */
  runProblem?: string;
}

interface MemberTurnOptions {
  state: InternalRunState;
  member: TeamMember;
  prompt: string;
  allowedTools: string;
  /** Set for who works, and for a verifier that must ask before its commands. */
  permissionMode?: PermissionMode;
  /** The tools the agent has at all, when they are not those of `permissionMode`. */
  availableTools?: string;
  /** Tools that are refused without asking. */
  deniedTools?: string[];
  binaryPath: string;
  configuredApiKey?: string;
  resumeSession?: boolean;
  /** The lead replies in text like a worker, not with its JSON plan. */
  textReply?: boolean;
  /** A step of the pipeline, whose conversation is kept for Resume. */
  inPipeline?: boolean;
}

type MemberAccess = Pick<
  MemberTurnOptions,
  "allowedTools" | "permissionMode" | "availableTools" | "deniedTools"
>;

const EDIT_TOOLS = ["Edit", "Write", "NotebookEdit"];

/** What the steps of a pipeline have in common. */
type StepAccess = Pick<
  MemberTurnOptions,
  "allowedTools" | "permissionMode" | "binaryPath" | "configuredApiKey"
>;

/** The first prompt of a turn may need the shared context, which takes a moment to read. */
type TurnWithInboxOptions = Omit<MemberTurnOptions, "prompt"> & {
  prompt: string | (() => Promise<string>);
};

interface MemberTurnResult {
  ok: boolean;
  assistantText: string;
  error?: string;
  /** The user stopped this turn, so it is not a failure. */
  stopped?: boolean;
}

/** One process of a CLI and how to read it. */
interface CliTurn {
  name: string;
  binaryPath: string;
  args: string[];
  env: Record<string, string | undefined>;
  stdinData?: string;
  /** The input stays open until the answer, for approvals and Remote Control. */
  keepsInput?: boolean;
  /** The name to show in Remote Control. */
  remoteName?: string;
  onEvent(evt: Record<string, unknown>): void;
  /** Returns true to end the process. */
  onStderr?(text: string): boolean;
  /** Why the turn failed, when the CLI needs more than its exit code to tell. */
  failure?(code: number | null): string | undefined;
}

/** Whether an agent that edits can also run commands; the verifier may do so more often. */
function canRunCommands(mode: PermissionMode): boolean {
  return availableToolsForMode(mode).split(",").includes("Bash");
}

/** What a worker may do in this permission mode. */
function workerAccess(mode: PermissionMode): MemberAccess {
  return { allowedTools: allowedToolsForMode(mode), permissionMode: mode };
}

/** What a member spent stays in the team total, and its own count starts again. */
function moveToPast(run: TeamRunRecord["run"], member: TeamMember): void {
  if (!member.usage && member.costUsd === undefined) return;
  if (member.usage) run.pastUsage = addUsage(run.pastUsage, member.usage);
  run.pastCostUsd = (run.pastCostUsd ?? 0) + (member.costUsd ?? 0);
  member.usage = undefined;
  member.costUsd = undefined;
}

/** Whether this member changes files: the workers, or the lead when it kept the task for itself. */
function doesWork(run: TeamRunRecord["run"], member: TeamMember): boolean {
  return member.role === "worker" || (member.role === "lead" && Boolean(run.leadWorks));
}

function noteStrayEdit(
  state: InternalRunState,
  member: TeamMember,
  tool: string,
  input: Record<string, unknown>
): void {
  const file = input.file_path;
  if (member.role !== "worker" || !["Edit", "MultiEdit", "Write"].includes(tool)) return;
  if (typeof file !== "string" || member.ownedFiles.length === 0) return;
  const root = state.record.run.workspacePath;
  const relative = path.relative(root, path.resolve(root, file));
  // Outside the project, such as a temporary file
  if (relative.startsWith("..") || path.isAbsolute(relative)) return;
  if (isOwned(relative, member.ownedFiles, root)) return;
  const files = state.strayEdits.get(member.name) ?? new Set<string>();
  state.strayEdits.set(member.name, files.add(relative));
}

function strayEditsSection(state: InternalRunState): string[] {
  if (state.strayEdits.size === 0) return [];
  return [
    ``,
    `Edits outside the owned files (check that they did not break or undo another worker's work):`,
    ...[...state.strayEdits].map(([name, files]) => `- @${name}: ${[...files].join(", ")}`),
  ];
}

/** It stays in the team, because a later request may need it. */
function skipVerifier(verifier: TeamMember, reason: string): void {
  verifier.status = "skipped";
  verifier.currentActivity = reason;
  verifier.summary = undefined;
}

/**
 * The verifier runs checks, except in a run that may only read. Its commands need the same
 * approval as those of the workers, and it never edits.
 */
function verifierAccess(mode: PermissionMode): MemberAccess {
  const reads = allowedToolsForMode("plan");
  if (mode === "plan") return { allowedTools: reads };
  const tools = `${reads},Bash`;
  if (!asksUser(mode)) return { allowedTools: tools };
  return { allowedTools: reads, permissionMode: mode, availableTools: tools, deniedTools: EDIT_TOOLS };
}

const ACTIVE_STATUSES: TeamRunStatus[] = ["planning", "executing", "verifying", "fixing"];

/** A message to the team that is only one of these words resumes the run. */
const RESUME_WORD = /^(?:retomar|retome|continuar|continue|continua|resume)\s*[.!?…]?$/i;

/** While an agent works, what it did is saved at most this often. */
const SAVE_INTERVAL_MS = 2_000;

const CONTINUE_RULE = `Your last turn was cut off before it ended. Continue from where you stopped. First check what is already done, in this conversation and in the files, and do not repeat it.`;

/** The CLI ended before it wrote the conversation to disk. */
const LOST_CONVERSATION = /no conversation found/i;

/** Puts back what the last process saved. A run that cannot be read is only shown. */
function restorePipeline(state: InternalRunState): void {
  const { record } = state;
  if (!record.pipeline) return;
  try {
    const { step, kept } = record.pipeline;
    if (!["plan", "work", "verify"].includes(step) || !kept) throw new Error("Unknown pipeline");
    state.instructionsByMember = new Map(kept.instructions);
    state.contextByMember = new Map(kept.context);
    state.turns = new Map(kept.turns);
    state.inbox = new Map(kept.inbox);
    state.strayEdits = new Map(kept.strayEdits.map(([name, files]) => [name, new Set(files)]));
    state.userEdits = kept.userEdits;
  } catch {
    delete record.pipeline;
  }
}

function toSaved({ record, ...state }: InternalRunState): SavedRun {
  if (!record.pipeline) return record;
  return {
    ...record,
    pipeline: {
      ...record.pipeline,
      kept: {
        instructions: [...state.instructionsByMember],
        context: [...state.contextByMember],
        turns: [...state.turns],
        inbox: [...state.inbox],
        strayEdits: [...state.strayEdits].map(([name, files]) => [name, [...files]]),
        userEdits: state.userEdits,
      },
    },
  };
}

/** The request the pipeline works on. */
function pipelineGoal({ run, pipeline }: SavedRun): string {
  return pipeline?.followUp
    ? `${pipeline.followUp.request}\n(Follow-up request. What the team was first asked, for context only: ${run.goal})`
    : run.goal;
}

function isBusy(state: InternalRunState): boolean {
  return state.orchestrating || state.followUps.size > 0 || state.activeProcs.size > 0;
}

function canResume(state: InternalRunState): boolean {
  return Boolean(state.record.pipeline) && !isBusy(state);
}

/** The run as the UI sees it. */
function runSummary(state: InternalRunState): TeamRunSummary {
  return {
    ...state.record.run,
    canResume: canResume(state),
    remoteUrl: remoteUrl(state, "lead"),
  };
}

function remoteUrl(state: InternalRunState, memberName: string): string | undefined {
  const child = state.activeProcs.get(memberName);
  return child && state.remotes.get(child)?.url;
}

/** After a verdict, only a worker that failed still has something to resume. */
function endPipeline({ record }: InternalRunState): void {
  if (record.members.some((m) => m.status === "error" && doesWork(record.run, m))) return;
  delete record.pipeline;
}

function newRunState(record: SavedRun): InternalRunState {
  return {
    record,
    turns: new Map(),
    instructionsByMember: new Map(),
    contextByMember: new Map(),
    pool: new ReadPool(record.run.workspacePath),
    queued: new Set(),
    activeProcs: new Map(),
    desks: new WeakMap(),
    remotes: new WeakMap(),
    remoteControl: false,
    remoteWarned: false,
    writing: new WeakMap(),
    preparing: new Set(),
    stoppedMembers: new Set(),
    cancelled: false,
    orchestrating: false,
    inbox: new Map(),
    followUps: new Map(),
    userEdits: 0,
    strayEdits: new Map(),
  };
}

export class TeamworkEngine {
  private readonly runsFilePath: string;
  private readonly attachmentsDir: string;
  public readonly sharedContext: SharedContext;
  private runs = new Map<string, InternalRunState>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(
    dataDir: string,
    /** Whether a chat is changing this folder now. */
    private readonly chatBusy: (workspacePath: string) => boolean = () => false
  ) {
    preparePrivateDataDir(dataDir);
    this.runsFilePath = path.join(dataDir, "team-runs.json");
    this.attachmentsDir = path.resolve(dataDir, "team-attachments");
    this.sharedContext = new SharedContext(dataDir);
    if (fs.existsSync(this.attachmentsDir)) ensurePrivateDir(this.attachmentsDir);
    this.loadRuns();
    this.removeOldAttachments();
  }

  public recentPrompts(): string[] {
    return latestPrompts(
      [...this.runs.values()].flatMap(({ record }) =>
        record.board
          .filter((p) => p.from === "user" && p.kind === "brief")
          .map((p) => ({
            at: p.timestamp,
            // The engine adds "@name ", and "Goal: " on the first post of a run
            text: withoutFiles(p.text.replace(/^@[\w-]+ (Goal: )?/, "")),
          }))
          .filter((p) => p.text !== FILES_ONLY_TEXT)
      )
    );
  }

  /** Deletes the files of runs that are no longer saved. */
  private removeOldAttachments(): void {
    try {
      for (const name of fs.readdirSync(this.attachmentsDir)) {
        if (this.runs.has(name)) continue;
        fs.rmSync(path.join(this.attachmentsDir, name), { recursive: true, force: true });
      }
    } catch {
      // nothing was attached yet, or a folder is in use
    }
  }

  /** Writes the files where the agents can read them, outside the workspace. */
  private saveFiles(record: TeamRunRecord, prepared: PreparedAttachment[]) {
    if (prepared.length === 0) return [];
    const saved = writeAttachments(path.join(this.attachmentsDir, record.run.id), prepared);
    record.files = [...(record.files ?? []), ...saved];
    return saved;
  }

  private loadRuns(): void {
    try {
      if (!fs.existsSync(this.runsFilePath)) return;
      const raw = fs.readFileSync(this.runsFilePath, "utf8");
      const parsed = JSON.parse(raw) as SavedRun[];
      if (!Array.isArray(parsed)) return;
      for (const rec of parsed) {
        // The ID is also a folder name
        if (!rec || !rec.run || typeof rec.run.id !== "string" || !/^[\w-]+$/.test(rec.run.id)) continue;
        rec.run.permissionMode = savedPermissionMode(rec.run.permissionMode);
        if (ACTIVE_STATUSES.includes(rec.run.status)) {
          rec.run.status = "stopped";
          rec.run.interrupted = true;
        }
        if (Array.isArray(rec.members)) {
          for (const m of rec.members) {
            if (m.status === "working" || m.status === "waiting") {
              m.status = "stopped";
            }
          }
        } else {
          rec.members = [];
        }
        if (!Array.isArray(rec.board)) rec.board = [];
        const state = newRunState(rec);
        restorePipeline(state);
        if (rec.run.status === "error" && !rec.members.some((m) => m.status === "error")) {
          state.runProblem = rec.run.error;
        }
        this.runs.set(rec.run.id, state);
      }
    } catch {
      // ignore corrupted file
    }
  }

  /** Saves now what the agents did since the last time, before the server ends. */
  public flush(): void {
    this.saveRuns();
  }

  private saveSoon(): void {
    this.saveTimer ??= setTimeout(() => this.saveRuns(), SAVE_INTERVAL_MS).unref();
  }

  private saveRuns(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      const list = Array.from(this.runs.values())
        .map(toSaved)
        .sort((a, b) => Date.parse(b.run.updatedAt) - Date.parse(a.run.updatedAt))
        .slice(0, 35);
      writePrivateFile(this.runsFilePath, JSON.stringify(list));
    } catch {
      // ignore write errors
    }
  }

  public listSummaries(): TeamRunSummary[] {
    return Array.from(this.runs.values())
      .map((state) => ({
        ...runSummary(state),
        members: state.record.members.map(({ name, role, status, taskTitle }) => ({
          name,
          role,
          status,
          taskTitle,
        })),
      }))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  private postBoard(
    state: InternalRunState,
    from: string,
    to: string,
    kind: TeamBoardKind,
    text: string,
    attachments?: ChatAttachment[]
  ): TeamBoardPost {
    const board = state.record.board;
    const last = board[board.length - 1];
    const seq = last ? last.seq + 1 : 1;
    const timestamp = new Date().toISOString();
    const post: TeamBoardPost = { seq, timestamp, from, to, kind, text };
    if (attachments?.length) post.attachments = attachments;
    board.push(post);
    state.record.run.updatedAt = timestamp;
    return post;
  }

  public startRun(
    input: StartTeamInput,
    defaults: TeamDefaults
  ): { runId: string; status: TeamRunStatus } {
    const prepared = prepareAttachments(input.attachments ?? []);
    const goal = input.goal.trim() || (prepared.length > 0 ? FILES_ONLY_TEXT : "");
    if (!goal) {
      throw new Error("Teamwork goal cannot be empty.");
    }

    const now = new Date().toISOString();
    const runId = `team_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const workspacePath = resolveValidWorkingDirectory(
      input.workspacePath || defaults.workspacePath
    );
    const settings = resolveTeamSettings(input, defaults);

    const leadMember: TeamMember = {
      name: "lead",
      role: "lead",
      model: settings.run.leadModel,
      effort: settings.leadEffort,
      status: "working",
      taskTitle: LEAD_PLANNING_TITLE,
      ownedFiles: [],
      currentActivity: "Starting @lead workspace inspection...",
      recentTools: [],
      outputText: "",
      claudeSessionId: null,
    };

    const verifierMember: TeamMember = {
      name: "verifier",
      role: "verifier",
      model: settings.run.verifierModel,
      effort: settings.verifierEffort,
      status: "waiting",
      taskTitle: "Check the result",
      ownedFiles: [],
      currentActivity: "Waiting for workers to complete",
      recentTools: [],
      outputText: "",
      claudeSessionId: null,
    };

    const record: TeamRunRecord = {
      run: {
        id: runId,
        goal,
        workspacePath,
        status: "planning",
        ...settings.run,
        fixRound: 0,
        createdAt: now,
        updatedAt: now,
      },
      members: [leadMember, verifierMember],
      board: [],
    };

    this.saveFiles(record, prepared);
    const state = newRunState(record);
    this.runs.set(runId, state);

    const metas = prepared.map((a) => a.meta);
    this.postBoard(state, "user", "lead", "brief", `@lead Goal: ${goal}`, metas);

    const binaryPath = locateClaudeBinary();
    if (!binaryPath) {
      const msg = isWindows()
        ? `Claude CLI is not installed on this Windows PC. Run \`${INSTALL_COMMANDS.windows}\` in PowerShell (or \`${INSTALL_COMMANDS.windowsNpm}\`), then sign in with \`claude\`.`
        : `Claude CLI is not installed on this Mac. Run \`${INSTALL_COMMANDS.mac}\` in Terminal, then sign in with \`claude\`.`;
      record.run.status = "error";
      record.run.error = msg;
      state.runProblem = msg;
      leadMember.status = "error";
      leadMember.currentActivity = "Claude CLI missing";
      verifierMember.status = "stopped";
      this.postBoard(state, "lead", "all", "error", msg);
      this.saveRuns();
      return { runId, status: record.run.status };
    }

    this.warnIfShared(state);
    this.beginPipeline(state, defaults);
    this.saveRuns();
    void this.orchestrateRun(state, binaryPath, defaults);

    return { runId, status: record.run.status };
  }

  /** Two agents writing in one folder can undo each other, so the user is told. */
  private warnIfShared(state: InternalRunState): void {
    const { id, workspacePath } = state.record.run;
    const otherTeam = [...this.runs.values()].some(
      ({ record: { run } }) =>
        run.id !== id &&
        run.workspacePath === workspacePath &&
        ACTIVE_STATUSES.includes(run.status)
    );
    const others = [otherTeam && "another team", this.chatBusy(workspacePath) && "a Code chat"].filter(Boolean);
    if (others.length === 0) return;
    this.postBoard(
      state,
      "lead",
      "user",
      "progress",
      `@user Warning: ${others.join(" and ")} is also working in this folder. Changes to the same files can overwrite each other.`
    );
  }

  private beginPipeline(
    state: InternalRunState,
    { effort, geminiWorkerModel }: TeamDefaults,
    followUp?: Pipeline["followUp"]
  ): void {
    state.turns.clear();
    state.record.pipeline = {
      step: "plan",
      followUp,
      boardStart: state.record.board.length,
      userEffort: effort,
      geminiWorkerModel,
    };
  }

  /** Takes the pipeline from its current step to the end, for a new request and for Resume. */
  private async orchestrateRun(
    state: InternalRunState,
    binaryPath: string,
    { anthropicApiKey: configuredApiKey, remoteControl }: TeamDefaults
  ): Promise<void> {
    const { record } = state;
    const pipeline = record.pipeline!;
    const access: StepAccess = {
      ...workerAccess(record.run.permissionMode),
      binaryPath,
      configuredApiKey,
    };
    state.remoteControl = Boolean(remoteControl);
    state.orchestrating = true;
    const release = keepAwake();

    try {
      if (pipeline.step === "plan" && !(await this.runPlanning(state, access))) return;
      if (state.cancelled) return;
      if (pipeline.step === "work") {
        const verify = pipeline.leadWork
          ? await this.runLeadTask(state, pipeline.leadWork, access)
          : await this.runWorkers(state, access);
        if (!verify) return;
        pipeline.step = "verify";
        this.saveRuns();
      }
      await this.runVerificationLoop(state, pipeline, access);
    } catch (err) {
      if (!state.cancelled) {
        const msg = err instanceof Error ? err.message : String(err);
        record.run.status = "error";
        record.run.error = msg;
        state.runProblem = msg;
        this.postBoard(state, "lead", "all", "error", `Swarm error: ${msg}`);
        this.saveRuns();
      }
    } finally {
      state.orchestrating = false;
      state.queued.clear();
      this.reportUndelivered(state);
      release();
    }
  }

  /**
   * Runs one step of a member. When Resume finds that step cut off, its conversation goes on
   * with `continuePrompt` in place of the whole prompt.
   */
  private async runStep(
    opts: TurnWithInboxOptions & { step: string; continuePrompt: string }
  ): Promise<MemberTurnResult> {
    const { step, continuePrompt, ...turnOptions } = opts;
    const { state, member } = opts;
    const cutOff = state.turns.get(member.name);
    let result: MemberTurnResult | undefined;

    if (cutOff?.step === step && cutOff.session && member.claudeSessionId) {
      const messages = [...(state.inbox.get(member.name) ?? [])];
      result = await this.runTurnWithInbox({
        ...turnOptions,
        prompt: [`[TEAMWORK_ROLE: @${member.name}]`, CONTINUE_RULE, continuePrompt].join("\n"),
        resumeSession: true,
        inPipeline: true,
      });
      if (!result.ok && !result.stopped && LOST_CONVERSATION.test(result.error ?? "")) {
        result = undefined;
        member.claudeSessionId = null;
        if (messages.length > 0) {
          state.inbox.set(member.name, [...messages, ...(state.inbox.get(member.name) ?? [])]);
        }
      }
    }
    if (!result) {
      state.turns.set(member.name, { step });
      result = await this.runTurnWithInbox({ ...turnOptions, inPipeline: true });
    }
    if (result.ok) state.turns.set(member.name, { step });
    return result;
  }

  /** Returns whether there is work to do; otherwise the run has already ended. */
  private async runPlanning(state: InternalRunState, access: StepAccess): Promise<boolean> {
    const { record } = state;
    const pipeline = record.pipeline!;
    const { followUp, userEffort } = pipeline;
    const goal = pipelineGoal(record);
    const lead = record.members.find((m) => m.name === "lead")!;
    const verifier = record.members.find((m) => m.name === "verifier")!;
    const allGemini = isGeminiModel(record.run.workerModel);
    const geminiModel = allGemini ? record.run.workerModel : pipeline.geminiWorkerModel;

    // Resuming sends the whole old conversation again, so efficiency mode starts a new one.
    // After a cheaper work turn, the last conversation is not the planning one.
    const resumeLead = !(followUp && (record.run.economy || followUp.previous.leadLowered));
    let geminiReady = pipeline.geminiReady ?? false;
    const models = allowedModels(record.run.leadModel);
    // The verifier is not offered Haiku unless nothing else is allowed
    const verifierModels = models.length > 1 ? models.slice(1) : models;
    // Outside efficiency mode, the models a simple task may go down to
    const workerCeiling = ceilingModel(record.run.workerModel);
    const cheaperWorkers =
      record.run.splitSimple && !record.run.economy && !allGemini
        ? allowedModels(workerCeiling).filter((m) => capModel(m, workerCeiling) !== workerCeiling)
        : [];
    const efforts = (offered: string[]) =>
      allowedEfforts(offered, record.run.leadModel, userEffort).join(" | ");
    const leadPrompt = async () => {
      let geminiQuota: GeminiQuota[] | null = null;
      if (geminiModel) {
        lead.currentActivity = "Checking the Antigravity CLI...";
        geminiQuota = await this.checkGemini(state, geminiModel, allGemini);
      }
      geminiReady = pipeline.geminiReady = geminiQuota !== null;
      return [
        `[TEAMWORK_ROLE: @lead]`,
        `You are @lead, the Team Lead architect for a parallel Claude Code Teamwork swarm.`,
        `Workspace directory: ${record.run.workspacePath}`,
        `User Goal: ${goal}`,
        ...filesSection(record.files),
        ...(followUp ? followUpContext(record, !resumeLead) : []),
        ...(await this.contextSection(record, lead, followUp?.request ?? goal)),
        ``,
        `Inspect the workspace using Read, Glob, or Grep as needed, then split the goal into worker tasks, or keep a very simple one for yourself.`,
        // A follow-up already has this in its context
        ...(followUp
          ? []
          : [`If the request is only a question that needs no file changes and no team, ${ANSWER_FORMAT}.`]),
        ...LEAD_TASK_RULES,
        ...(record.run.economy && models.length > 1 ? cheaperLeadRules(models) : []),
        ...(record.run.permissionMode === "edit" ? [COMMANDS_ASK_RULE] : []),
        ...(canRunCommands(record.run.permissionMode)
          ? []
          : [
              `- In this run no agent can run commands or change files, not even in "leadTask" or @verifier. Plan only work that can be done by reading.`,
            ]),
        ...teamSizeRules(Boolean(record.run.splitSimple)),
        ...(cheaperWorkers.length > 0 ? splitModelRules(cheaperWorkers, record.run.workerModel) : []),
        ...(record.run.economy ? economyPlanningRules(models, record.run.leadModel, lead.effort!) : []),
        ...(!geminiReady ? [] : allGemini ? ALL_GEMINI_PLANNING_RULES : GEMINI_PLANNING_RULES),
        ...DEPENDENCY_RULES,
        ...CONTEXT_RULES,
        ...SHORT_PLAN_RULES,
        ...(record.files?.length ? [ATTACHMENT_RULE] : []),
        ...limitsSection({
          claude: latestPlanLimits(),
          gemini: geminiQuota,
          allGemini,
          economy: Boolean(record.run.economy),
        }),
        ``,
        `Output ONLY a valid JSON object matching this exact schema (no extra commentary needed):`,
        `{`,
        `  "summary": "Brief architectural overview of the parallel plan",`,
        `  "workers": [`,
        `    {`,
        `      "name": "worker-1",`,
        `      "taskTitle": "Short imperative task title",`,
        `      "ownedFiles": ["relative/path1.ts", "relative/path2.ts"],`,
        ...(record.run.economy && !(geminiReady && allGemini)
          ? [
              `      "difficulty": "simple | normal | hard",`,
              `      "model": "${models.join(" | ")}",`,
              `      "effort": "${efforts(models)}",`,
            ]
          : cheaperWorkers.length > 0
            ? [
                `      "difficulty": "simple | normal | hard",`,
                `      "model": "${cheaperWorkers.join(" | ")}",`,
              ]
            : []),
        ...(geminiReady && !allGemini ? [`      "agent": "claude | gemini",`] : []),
        `      "dependsOn": ["worker-name"],`,
        `      "context": [{"file": "relative/path.ts", "lines": "120-180", "note": "why it matters"}],`,
        `      "instructions": "Short, self-contained instructions for what this worker owns, must implement, and must not touch."`,
        `    }`,
        `  ],`,
        ...(record.run.economy
          ? [`  "verifier": {"model": "${verifierModels.join(" | ")}", "effort": "${efforts(verifierModels)}"},`]
          : []),
        `  "verificationCriteria": "Concrete checks @verifier should run to confirm correctness",`,
        `  "sharedContext": [{"file": "relative/path.ts or null", "note": "Fact useful to other agents, with line numbers"}]`,
        `}`,
        `To do a very simple request yourself, replace "workers" with "leadTask" and keep the other fields:`,
        `  "leadTask": {"taskTitle": "Short imperative task title", "ownedFiles": ["relative/path.ts"], "verify": true${
          record.run.economy && models.length > 1
            ? `, "model": "${models.join(" | ")}", "effort": "${efforts(models)}", "instructions": "All that a cheaper model needs to do the task"`
            : ""
        }},`,
        `"sharedContext" is optional, with at most 8 notes: only facts that took effort to discover and are not already in the instructions.`,
      ].join("\n");
    };

    const leadOut = await this.runStep({
      state,
      member: lead,
      step: "plan",
      prompt: leadPrompt,
      continuePrompt: `Finish the planning, then output ONLY the JSON object you were asked for.`,
      allowedTools: "Read,Glob,Grep",
      binaryPath: access.binaryPath,
      configuredApiKey: access.configuredApiKey,
      resumeSession: resumeLead,
    });

    if (state.cancelled) return false;
    if (leadOut.stopped) {
      // Without a plan there is nothing left to run.
      verifier.status = "stopped";
      record.run.status = "stopped";
      this.saveRuns();
      return false;
    }

    if (!leadOut.ok) {
      lead.status = "error";
      record.run.status = "error";
      record.run.error = leadOut.error || "@lead planning failed";
      state.runProblem = record.run.error;
      verifier.status = "stopped";
      this.postBoard(
        state,
        "lead",
        "all",
        "error",
        `@all Planning failed: ${record.run.error}`
      );
      this.saveRuns();
      return false;
    }

    const answer = followUp
      ? parseLeadAnswer(leadOut.assistantText)
      : parseExplicitAnswer(leadOut.assistantText);
    if (answer !== null) {
      lead.status = "done";
      lead.currentActivity = "Answered the user";
      lead.summary = answer.slice(0, 600);
      this.postBoard(state, "lead", "user", "done", `@user ${answer}`);
      delete record.pipeline;
      if (!followUp) {
        skipVerifier(verifier, "Skipped: nothing to check");
        this.settleRun(state);
        return false;
      }
      // Nothing was changed, so the earlier result still stands.
      record.run.status = followUp.previous.status;
      record.run.error = followUp.previous.error;
      this.saveRuns();
      return false;
    }

    const plan = parseLeadPlan(
      leadOut.assistantText,
      goal,
      geminiReady,
      record.run.workspacePath
    );
    this.sharedContext.saveNotes(record.run.workspacePath, lead.name, plan.sharedNotes);
    record.run.leadWorks = Boolean(plan.leadTask);
    // What the previous request left behind
    state.turns.clear();
    state.instructionsByMember.clear();
    state.contextByMember.clear();
    if (plan.leadTask) {
      this.prepareVerifier(state, plan, userEffort);
      this.prepareLeadTask(state, plan, plan.leadTask);
      return true;
    }

    record.run.verificationCriteria = plan.verificationCriteria;
    lead.status = "done";
    lead.currentActivity = `Planned ${plan.workers.length} parallel worker tasks`;
    lead.summary =
      plan.leadNotes ||
      `Split goal into ${plan.workers.length} parallel tasks (${plan.workers.map((w) => `@${w.name}`).join(", ")}).`;

    this.postBoard(
      state,
      "lead",
      "all",
      "progress",
      `@all Plan ready (${plan.workers.length} workers): ${lead.summary}\nVerification criteria: ${plan.verificationCriteria}`
    );

    const workerMembers: TeamMember[] = plan.workers.map((spec) => {
      state.instructionsByMember.set(spec.name, spec.instructions);
      state.contextByMember.set(spec.name, spec.context);
      return {
        name: spec.name,
        role: "worker",
        ...(geminiReady && geminiModel && (allGemini || spec.agent === "gemini")
          ? { provider: "gemini" as const, model: geminiModel }
          : record.run.economy
            ? {
                ...chooseForTask(spec.difficulty, userEffort, spec.choice, record.run.leadModel),
                difficulty: spec.difficulty,
              }
            : spec.difficulty === "simple" && cheaperWorkers.length > 0
              ? {
                  ...chooseForTask(
                    "simple",
                    userEffort,
                    cheaperWorkers.includes(spec.choice.model ?? "") ? spec.choice : {},
                    workerCeiling
                  ),
                  difficulty: spec.difficulty,
                }
              : { model: allGemini ? "default" : record.run.workerModel, effort: lead.effort }),
        status: "waiting",
        taskTitle: spec.taskTitle,
        ownedFiles: spec.ownedFiles,
        ...(spec.dependsOn.length > 0 ? { dependsOn: spec.dependsOn } : {}),
        currentActivity: "Queued for parallel execution",
        recentTools: [],
        outputText: "",
        claudeSessionId: null,
      };
    });

    this.prepareVerifier(state, plan, userEffort);

    // Insert workers between @lead and @verifier for clean pipeline visualization
    record.members = [lead, ...workerMembers, verifier];

    for (const spec of plan.workers) {
      const filesBadge =
        spec.ownedFiles.length > 0
          ? `Owned files: ${spec.ownedFiles.join(", ")}`
          : "Owned scope: assigned slice";
      const startsAfter =
        spec.dependsOn.length > 0 ? `\nStarts after: ${mentions(spec.dependsOn)}` : "";
      this.postBoard(
        state,
        "lead",
        spec.name,
        "brief",
        `@${spec.name} [${spec.taskTitle}]\n${filesBadge}${startsAfter}\n\n${spec.instructions}`
      );
    }
    pipeline.step = "work";
    this.saveRuns();
    return true;
  }

  /** Runs the workers that have not finished. Returns false when the run was stopped. */
  private async runWorkers(state: InternalRunState, access: StepAccess): Promise<boolean> {
    const { record } = state;
    const lead = record.members.find((m) => m.name === "lead")!;
    const workerMembers = record.members.filter((m) => m.role === "worker");
    record.run.status = "executing";
    this.saveRuns();

    const request = clip(
      withoutFiles(record.pipeline?.followUp?.request ?? record.run.goal),
      MAX_WORKER_GOAL_CHARS
    );

    const runWorker = async (worker: TeamMember): Promise<void> => {
      const instructions = state.instructionsByMember.get(worker.name) || worker.taskTitle;

      // Built when the worker starts, so it has the notes and reports of those that already finished
      const workerPrompt = async () => [
        `[TEAMWORK_ROLE: @${worker.name}]`,
        `You are worker @${worker.name} in a parallel Claude Code Teamwork swarm.`,
        `Overall Goal: ${request}`,
        `Plan: ${clip(lead.summary ?? "", MAX_WORKER_PLAN_CHARS)}`,
        `Your Task: ${worker.taskTitle}`,
        `Your Owned Files: ${worker.ownedFiles.length > 0 ? worker.ownedFiles.join(", ") : "(see instructions — stay strictly inside your assigned scope)"}`,
        ...peerSection(worker, workerMembers),
        ...dependencyReports(worker, workerMembers),
        `\nYour Assignment:\n${instructions}`,
        ...filesSection(record.files),
        ...(await this.contextSection(record, worker, instructions)),
        ...(await this.excerptSection(state, worker, workerMembers, instructions)),
        ``,
        ...WORKING_RULES,
        `\nIf you learned something lasting and not obvious that other agents need (a decision, a contract, a trap), put this block before your final "[done]". Otherwise leave it out. Do not list your changes in it.`,
        ...NOTES_FORMAT,
        `\nExecute your assignment thoroughly. End your final response with "[done] <concise summary of what you implemented or found>".`,
      ].join("\n");

      const res = await this.runStep({
        state,
        member: worker,
        // A fix that failed goes on in the same conversation
        step: state.turns.get(worker.name)?.step ?? "work",
        prompt: workerPrompt,
        continuePrompt: `Finish your assignment, then end your final response with "[done] <concise summary of all you implemented or found>".`,
        ...access,
      });

      if (state.cancelled || res.stopped) {
        // A new user message may already have restarted this worker.
        if (!state.activeProcs.has(worker.name)) {
          worker.status = "stopped";
          worker.currentActivity = "Stopped";
        }
        return;
      }

      if (!res.ok) {
        worker.status = "error";
        worker.currentActivity = "Failed";
        worker.summary = res.error || "Worker execution error";
        this.postBoard(
          state,
          worker.name,
          "verifier",
          "error",
          `@verifier Error in @${worker.name}: ${worker.summary}`
        );
      } else {
        worker.status = "done";
        worker.currentActivity = "Completed";
        const summary = extractConciseDoneSummary(res.assistantText, worker.taskTitle);
        worker.summary = summary;
        const donePost = summary.toLowerCase().startsWith("[done]")
          ? `@verifier ${summary}`
          : `@verifier [done] ${summary}`;
        this.postBoard(state, worker.name, "verifier", "done", donePost);
      }
      this.saveRuns();
    };

    await this.runInOrder(state, workerMembers, runWorker);
    return !state.cancelled;
  }

  /** Clears what the previous request left, now that the new one has work to do. */
  private prepareVerifier(
    state: InternalRunState,
    plan: ParsedLeadPlan,
    userEffort: EffortSetting | undefined
  ): void {
    const { run, members } = state.record;
    const verifier = members.find((m) => m.name === "verifier")!;
    if (run.economy) {
      Object.assign(verifier, chooseForVerifier(userEffort, plan.verifierChoice, run.leadModel));
      run.verifierModel = verifier.model;
    }
    // The new workers replace those of the previous request. A member may have spent while the
    // lead was planning (a verifier answering a message): that stays in the total too.
    for (const old of members.filter((m) => m.role !== "lead")) moveToPast(run, old);
    state.runProblem = undefined;
    // The user may have stopped it while the lead was planning
    if (!state.stoppedMembers.has("verifier")) {
      verifier.status = "waiting";
      verifier.currentActivity = plan.leadTask
        ? "Waiting for the lead to finish"
        : "Waiting for workers to complete";
    }
  }

  /** Gives the lead its own task, on a cheaper model when efficiency mode allows it. */
  private prepareLeadTask(state: InternalRunState, plan: ParsedLeadPlan, task: LeadTask): void {
    const { record } = state;
    const { run } = record;
    const pipeline = record.pipeline!;
    const lead = record.members.find((m) => m.name === "lead")!;
    const verifier = record.members.find((m) => m.name === "verifier")!;
    record.members = [lead, verifier];
    run.status = "executing";
    run.verificationCriteria = task.verify ? plan.verificationCriteria : undefined;
    lead.taskTitle = task.taskTitle;
    lead.ownedFiles = task.ownedFiles;
    lead.status = "working";
    lead.summary = plan.leadNotes || task.taskTitle;
    // A new conversation knows nothing of the planning, so it is not lowered without instructions
    const choice =
      run.economy && task.choice.model && task.instructions
        ? chooseForTask("simple", pipeline.userEffort, task.choice, run.leadModel)
        : null;
    const lowered = choice !== null && choice.model !== run.leadModel;
    if (lowered) {
      const { model, activeModel, effort, usage, costUsd } = lead;
      run.leadPlan = {
        model: model!,
        activeModel,
        effort,
        usage: usage && { ...usage },
        costUsd,
      };
      // Resuming on another model would lose the prompt cache
      Object.assign(lead, choice, { activeModel: undefined, claudeSessionId: null });
    }
    pipeline.leadWork = {
      task,
      lowered,
      messages: record.board
        .slice(pipeline.boardStart)
        .filter((p) => p.from === "user" && p.kind === "brief" && ["lead", "team", "all"].includes(p.to))
        .map((p) => p.text),
    };
    pipeline.step = "work";
    this.postBoard(
      state,
      "lead",
      "all",
      "progress",
      `@all This is simple, so I will do it myself${lowered ? ` on ${lead.model}` : ""}: ${lead.summary}\n${
        task.verify
          ? `Verification criteria: ${plan.verificationCriteria}`
          : "I will check the result myself, without @verifier."
      }`
    );
    this.saveRuns();
  }

  /**
   * The lead does a simple request itself, in the conversation where it planned, or in a new
   * one when efficiency mode moves it to a cheaper model.
   * Returns whether @verifier has to check it; otherwise the run has already ended.
   */
  private async runLeadTask(
    state: InternalRunState,
    { task, lowered, messages }: NonNullable<Pipeline["leadWork"]>,
    access: StepAccess
  ): Promise<boolean> {
    const { record } = state;
    const { run } = record;
    const lead = record.members.find((m) => m.name === "lead")!;
    const verifier = record.members.find((m) => m.name === "verifier")!;
    const request = pipelineGoal(record);
    run.status = "executing";

    const workPrompt = (context: string[]) => [
      `[TEAMWORK_ROLE: @lead]`,
      ...(lowered
        ? [
            `You planned this request in another conversation, which you do not see here. Now you do it yourself, without workers. Use your tools to do the work, and reply in text, not in JSON.`,
            `Workspace directory: ${run.workspacePath}`,
            `User Goal: ${request}`,
            ...(messages.length > 0
              ? [``, `Messages the user sent after it (follow them):`, toBullets(messages)]
              : []),
          ]
        : [
            `Your plan was accepted: you do this request yourself now, without workers. This turn is no longer planning, so use the tools you have now to do the work, and reply in text, not in JSON.`,
          ]),
      `Your Task: ${task.taskTitle}`,
      `Files: ${task.ownedFiles.join(", ") || "(only what the request needs)"}`,
      ...(lowered
        ? [``, `Instructions:`, task.instructions, ...filesSection(record.files), ...context]
        : []),
      ``,
      ...(task.verify
        ? WORKING_RULES
        : WORKING_RULES.filter((rule) => !rule.includes("@verifier"))),
      ``,
      ...(task.verify
        ? [
            `@verifier checks your work after this turn. Leave the final steps that the project's instructions give to @verifier (such as installing) to it.`,
          ]
        : [
            `@verifier does not run, so its part is yours:`,
            ...(canRunCommands(run.permissionMode)
              ? [
                  `- Check the change yourself and run the relevant checks of the project.`,
                  `- Then do the final steps that the project's instructions give to @verifier, such as installing.`,
                ]
              : [
                  `- Check the change yourself by reading it. You cannot run commands in this run, so say which checks and final steps of the project's instructions (such as installing) were NOT done.`,
                ]),
            `- Say in your final summary what you checked and its real result, and anything that failed or was not done, together with whatever the project's instructions require in the final report.`,
          ]),
      ``,
      `If you learned something lasting and not obvious that other agents need (a decision, a contract, a trap), put this block before your final "[done]". Otherwise leave it out. Do not list your changes in it.`,
      ...NOTES_FORMAT,
      ``,
      `End your final response with "[done] <concise summary of what you did>", in the language of the user's request. Only the text from "[done]" on is shown to the user.`,
    ].join("\n");

    const res = await this.runStep({
      ...access,
      state,
      member: lead,
      step: state.turns.get("lead")?.step ?? "work",
      continuePrompt: `Finish the task, then end your final response with "[done] <concise summary of all you did>", in the language of the user's request.`,
      prompt: lowered
        ? async () =>
            workPrompt(
              await this.contextSection(record, lead, `${request}\n${task.instructions}`)
            )
        : workPrompt([]),
      resumeSession: !lowered,
      textReply: true,
    });
    if (state.cancelled) return false;

    if (res.stopped) {
      // A new user message may already have restarted the lead; that turn reports by itself
      while (state.followUps.size > 0) await Promise.all(state.followUps.keys());
      if (state.cancelled) return false;
      // Not "done" means that nothing restarted it. Its work was interrupted, so it is always checked.
      if ((lead.status as TeamMember["status"]) === "done") return true;
      if ((lead.status as TeamMember["status"]) !== "error") {
        lead.status = "stopped";
        lead.currentActivity = "Stopped";
        verifier.status = "stopped";
        verifier.currentActivity = "Stopped";
        run.status = "stopped";
        this.saveRuns();
        return false;
      }
    } else if (!res.ok) {
      lead.status = "error";
      lead.currentActivity = "Failed";
      lead.summary = res.error || "The lead could not do the work";
      this.postBoard(state, "lead", "all", "error", `@all Error in @lead: ${lead.summary}`);
    }
    if (lead.status === "error") {
      verifier.status = "stopped";
      verifier.currentActivity = "Nothing to verify: the lead's work failed";
      this.settleRun(state);
      return false;
    }

    lead.status = "done";
    lead.currentActivity = "Completed";
    lead.summary = extractConciseDoneSummary(res.assistantText, task.taskTitle);
    // A message the user sent to @verifier meanwhile needs it to run
    const verify = task.verify || Boolean(state.inbox.get("verifier")?.length);
    const done = lead.summary.toLowerCase().startsWith("[done]")
      ? lead.summary
      : `[done] ${lead.summary}`;
    this.postBoard(state, "lead", verify ? "verifier" : "all", "done", `@${verify ? "verifier" : "all"} ${done}`);
    if (!verify) {
      skipVerifier(verifier, "Skipped: the lead checked its own work");
      this.settleRun(state);
    }
    this.saveRuns();
    return verify;
  }

  /** Runs each waiting worker once, after those it depends on, with only some at the same time. */
  private async runInOrder(
    state: InternalRunState,
    workers: TeamMember[],
    runWorker: (worker: TeamMember) => Promise<void>
  ): Promise<void> {
    const { queued, followUps } = state;
    const slots = Math.max(1, parallelLimit(state.record.run.parallelWorkers));
    const running = new Map<string, Promise<void>>();
    // The whole chain counts, because a worker may share a file with an indirect dependency
    const chains = new Map(workers.map((w) => [w.name, [...dependencyChain(w.name, workers)]]));
    // The others ended before a Resume
    for (const { name, status } of workers) if (status === "waiting") queued.add(name);

    while (queued.size > 0 && !state.cancelled) {
      let changed = false;
      for (const worker of workers) {
        const { name } = worker;
        if (!queued.has(name)) continue;
        // A user message may have restarted a worker that had already ended
        const restarted = new Set(followUps.values());
        const unfinished = (chains.get(name) ?? []).filter(
          (d) => queued.has(d) || running.has(d) || restarted.has(d)
        );
        const stopped = state.stoppedMembers.has(name);
        if (unfinished.length === 0 && (stopped || running.size < slots)) {
          queued.delete(name);
          changed = true;
          if (stopped) worker.status = "stopped";
          else running.set(name, runWorker(worker).finally(() => running.delete(name)));
        } else if (!stopped) {
          const direct = unfinished.filter((d) => worker.dependsOn?.includes(d));
          worker.currentActivity =
            unfinished.length > 0
              ? `Waiting for ${mentions(direct.length > 0 ? direct : unfinished)}`
              : "Queued for parallel execution";
        }
      }
      // Without circles, a worker that cannot start always waits for one of these
      if (!changed) await Promise.race([...running.values(), ...followUps.keys()]);
    }
    await Promise.all(running.values());
  }

  /** Sets the final status: a run with failed workers or a failed audit is an error. */
  private settleRun(state: InternalRunState): void {
    const { run, members } = state.record;
    const failed = members.filter((m) => m.status === "error" && doesWork(run, m));
    const problems: string[] = [];
    if (failed.length > 0) {
      problems.push(
        `Failed: ${failed
          .map((w) => `@${w.name} (${(w.summary || "unknown error").slice(0, 200)})`)
          .join(", ")}`
      );
    }
    if (state.runProblem) problems.push(state.runProblem);
    run.status = problems.length > 0 ? "error" : "done";
    run.error = problems.length > 0 ? problems.join(" · ") : undefined;
    if (run.status === "done") delete state.record.pipeline;
    this.saveRuns();
  }

  private takeInbox(state: InternalRunState, memberName: string): string[] {
    const messages = state.inbox.get(memberName) ?? [];
    state.inbox.delete(memberName);
    return messages;
  }

  private reportUndelivered(state: InternalRunState): void {
    for (const [name, messages] of state.inbox) {
      if (messages.length === 0) continue;
      this.postBoard(
        state,
        name,
        "user",
        "error",
        // The file paths are for the agents, not for the board
        `@user Not delivered, @${name} is no longer running: ${messages.map(withoutFiles).join(" | ")}`
      );
    }
    if (state.inbox.size > 0) {
      state.inbox.clear();
      this.saveRuns();
    }
  }

  /**
   * Runs a member's turn and then hands over the user messages that arrived
   * meanwhile, resuming the same Claude session until the inbox is empty.
   */
  private async runTurnWithInbox(opts: TurnWithInboxOptions): Promise<MemberTurnResult> {
    const { state, member } = opts;
    let prompt: string;
    if (typeof opts.prompt === "string") {
      prompt = opts.prompt;
    } else {
      state.preparing.add(member.name);
      member.status = "working";
      member.currentActivity = "Reading the shared context...";
      prompt = await opts.prompt();
      state.preparing.delete(member.name);
      if (state.cancelled || state.stoppedMembers.has(member.name)) {
        return { ok: false, stopped: true, assistantText: "", error: "Stopped by user" };
      }
    }

    const early = this.takeInbox(state, member.name);
    let result = await this.runTurnKeepingNotes(
      early.length > 0
        ? { ...opts, prompt: `${prompt}\n\nMessages from the user (follow them):\n${toBullets(early)}` }
        : { ...opts, prompt }
    );

    while (result.ok) {
      const messages = this.takeInbox(state, member.name);
      if (messages.length === 0) break;
      const next = await this.runTurnKeepingNotes({
        ...opts,
        resumeSession: true,
        prompt: [
          `[TEAMWORK_ROLE: @${member.name}]`,
          `The user sent you new messages while you were working:`,
          toBullets(messages),
          ``,
          `Act on them within your role and owned files, then reply again with your complete final answer in the same format as before.`,
        ].join("\n"),
      });
      if (!next.ok) return next;
      // If the lead or verifier only chatted back, keep the earlier plan or verdict.
      const usable =
        member.role === "lead" && !opts.textReply
          ? extractJsonSubstring(next.assistantText) !== null
          : member.role === "verifier"
            ? parseVerdict(next.assistantText) !== null
            : next.assistantText.length > 0;
      if (usable) result = next;
    }
    return result;
  }

  /** Saves the notes of an answer and takes them out of the text that people see. */
  private async runTurnKeepingNotes(opts: MemberTurnOptions): Promise<MemberTurnResult> {
    const result = await this.runMemberTurn(opts);
    // The lead's notes are part of its JSON plan
    if (!result.ok || (opts.member.role === "lead" && !opts.textReply)) return result;
    const { text, notes } = extractNotes(result.assistantText);
    this.sharedContext.saveNotes(opts.state.record.run.workspacePath, opts.member.name, notes);
    return { ...result, assistantText: text };
  }

  private async contextSection(
    record: TeamRunRecord,
    { role, ownedFiles }: Pick<TeamMember, "role" | "ownedFiles">,
    text: string
  ): Promise<string[]> {
    const section = await this.sharedContext.promptSection(record.run.workspacePath, {
      role,
      ownedFiles,
      text,
    });
    return section ? ["", section] : [];
  }

  /**
   * The code the lead pointed to, then what the lead and the workers this one waits for already
   * read or changed, taken from disk when the worker starts.
   */
  private async excerptSection(
    state: InternalRunState,
    worker: TeamMember,
    workers: TeamMember[],
    instructions: string
  ): Promise<string[]> {
    const named = state.contextByMember.get(worker.name) ?? [];
    const seen = state.pool.refsForWorker(
      ["lead", ...dependencyChain(worker.name, workers)],
      instructions,
      worker.ownedFiles,
      named.map((ref) => ref.file)
    );
    const refs = [...named, ...seen];
    if (refs.length === 0) return [];
    const { workspacePath } = state.record.run;
    const section = await this.sharedContext.excerpts(workspacePath, refs, worker.ownedFiles);
    return section ? ["", section] : [];
  }

  private async runVerificationLoop(
    state: InternalRunState,
    pipeline: Pipeline,
    access: StepAccess
  ): Promise<void> {
    const { record } = state;
    const goal = pipelineGoal(record);
    const verifier = record.members.find((m) => m.name === "verifier")!;
    const workerMembers = record.members.filter((m) =>
      record.run.leadWorks ? m.role === "lead" : m.role === "worker"
    );

    while (!state.cancelled) {
      if (pipeline.fixes?.length) await this.runFixes(state, pipeline.fixes, access);

      // Never audit files that a worker is still changing on the user's request.
      while (state.followUps.size > 0) {
        await Promise.all(state.followUps.keys());
      }
      if (state.cancelled) return;

      if (state.stoppedMembers.has("verifier")) {
        verifier.status = "stopped";
        endPipeline(state);
        this.settleRun(state);
        return;
      }

      if (workerMembers.length > 0 && workerMembers.every((w) => w.status === "error")) {
        verifier.status = "stopped";
        verifier.currentActivity = record.run.leadWorks
          ? "Nothing to verify: the lead's work failed"
          : "Nothing to verify: every worker failed";
        this.settleRun(state);
        return;
      }

      record.run.status = "verifying";
      verifier.status = "working";
      verifier.currentActivity =
        record.run.fixRound > 0
          ? "Re-verifying fixes..."
          : "Auditing worker changes & running checks...";
      this.saveRuns();

      const workerReports = workerMembers
        .map(
          (w) =>
            `- @${w.name} (${w.status}) [${w.taskTitle}]\n  Owned files: ${w.ownedFiles.join(", ") || "(assigned slice)"}\n  Report: ${w.summary || "(no summary)"}`
        )
        .join("\n\n");

      // Changes the user asked for since then need a full audit again
      const { firstAudit } = pipeline;
      const deliverables = () =>
        firstAudit && firstAudit.edits === state.userEdits
          ? [
              `You already audited this work and asked for a fix. Your first report:`,
              firstAudit.report,
              ``,
              ...workerMembers.filter((w) => firstAudit.fixed.includes(w.name)).flatMap((fixed) => [
                `@${fixed.name} (${fixed.status}) then replied. Owned files: ${fixed.ownedFiles.join(", ") || "(assigned slice)"}`,
                `Fix summary: ${fixed.summary || "(no summary)"}`,
              ]),
              ``,
              ``,
              `Worker reports from before the fix:`,
              firstAudit.reports,
              ``,
              `Check each fix and what it can affect, rerun the checks it can affect, and run those your first report did not list as passed. Do not audit the rest again, but your final report must still cover every worker.`,
            ]
          : [
              ...(record.run.leadWorks
                ? [`There are no workers: @lead did this work itself, so treat it as the worker below and use "[fix:@lead]" to ask for a fix.`]
                : []),
              `Worker Deliverables:`,
              workerReports,
              ...strayEditsSection(state),
            ];

      const changedCode = () =>
        this.sharedContext.excerpts(record.run.workspacePath, state.pool.refsForVerifier(), []);

      const verifierPrompt = async (changed: string) => [
        `[TEAMWORK_ROLE: @verifier]`,
        `You are @verifier, the quality & integration verifier for this Claude Teamwork run.`,
        `Workspace: ${record.run.workspacePath}`,
        `Goal: ${goal}`,
        `Verification Criteria: ${record.run.verificationCriteria || "Check all modified files and run relevant checks."}`,
        ``,
        ...deliverables(),
        ...userChanges(record),
        ...filesSection(record.files),
        ...(await this.contextSection(
          record,
          { role: "verifier", ownedFiles: workerMembers.flatMap((w) => w.ownedFiles) },
          record.run.verificationCriteria ?? ""
        )),
        ...(changed
          ? [
              ``,
              `This is the current code around the team's changes, so do not open the pasted ranges again, but still use the diff to see what was removed and any change not listed here.`,
              changed,
            ]
          : []),
        ``,
        `Inspect the modified files/diffs and run read-only or test checks as needed (do NOT edit code yourself).`,
        `- In a git repository, start with \`git status\` and \`git diff --stat\`, then diff only the files of this request. Read new files, and the code around each change, not only the changed lines${changed ? ", unless it is pasted above" : ""}.`,
        `- Use Grep to find who uses each changed function, type, setting, message or style, and check that those callers still work.`,
        `- Check that the workers' parts fit together and that every point of the user's request is met.`,
        `- Look for regressions: existing behavior removed or changed by accident, edge cases, and saved data or settings from older versions.`,
        `- Run the project's full typecheck, build and tests when they exist. Tell failures caused by this work from older ones, without discarding or stashing changes.`,
        `- Cut long command output (e.g. \`| tail -n 40\`) but keep the exit status (\`set -o pipefail\`).`,
        ...(asksUser(record.run.permissionMode)
          ? [
              `- A command may wait until the user approves it, so run only those the checks need. If one is refused, do not try it another way: check what you can by reading, and say under **Attention** what was not run.`,
            ]
          : []),
        `- Make independent tool calls together in one step, and run each full check once. Do not build new test tools when existing tests cover the change.`,
        `- If everything satisfies the goal and briefs, start your response with "[verified]" followed by the report described below.`,
        record.run.fixRound < 1
          ? `- If a specific worker introduced a concrete bug or missed a requirement, start your response with "[fix:@<worker-name>]" followed by exact actionable feedback for that worker. When more than one worker must fix something, start with one tag for each, such as "[fix:@a] [fix:@b]", and say what each one must fix. List every problem you found, which checks passed, and what you confirmed each worker changed.`
          : `- This is the final pass. If a problem remains, start your response with "[failed]" followed by what is still wrong.`,
        `- Your response must start with one of these tags. Never report [verified] if a worker's deliverable is missing or broken.`,
        `- A [verified] or [failed] report is concise, in the language of the user's request (the tag stays as it is). Right after the tag come any steps the project's instructions require in the first line, then:`,
        `  1. One or two sentences with the result.`,
        `  2. **What changed**: one bullet per worker (@name: what changed and in which files), confirmed in the code, not copied from the worker's report.`,
        `  3. **Checks**: what you ran and its result.`,
        `  4. **Nothing broken**: the existing behavior you reviewed.`,
        `  5. **Attention**: only if something is pending.`,
        `- Only if you learned something lasting and not obvious that other agents need, add this block at the very end of your response:`,
        ...NOTES_FORMAT,
      ].join("\n");

      const editsBefore = state.userEdits;
      const verRes = await this.runStep({
        state,
        member: verifier,
        // Work that changed after a cut needs a new audit
        step: `audit ${record.run.fixRound} ${editsBefore}`,
        continuePrompt: `Finish the audit, then reply with your complete final report in the format you were asked for, starting with one of its tags.`,
        prompt: async () => verifierPrompt(await changedCode()),
        ...verifierAccess(record.run.permissionMode),
        binaryPath: access.binaryPath,
        configuredApiKey: access.configuredApiKey,
        resumeSession: false,
      });

      if (state.cancelled) return;
      if (verRes.stopped) {
        // If a message restarts it, the audit begins again
        state.turns.delete(verifier.name);
        continue;
      }

      if (!verRes.ok) {
        verifier.status = "error";
        verifier.currentActivity = "Verification error";
        record.run.status = "error";
        record.run.error = verRes.error || "@verifier failed";
        state.runProblem = record.run.error;
        this.postBoard(
          state,
          "verifier",
          "all",
          "error",
          `@all Verification failed: ${record.run.error}`
        );
        this.saveRuns();
        return;
      }

      // The user had a worker change files during the audit, so audit again.
      if (state.userEdits !== editsBefore) continue;

      const fixes =
        record.run.fixRound < 1
          ? parseVerifierFixTargets(verRes.assistantText, workerMembers)
          : [];

      if (fixes.length > 0) {
        pipeline.firstAudit = {
          report: verRes.assistantText.trim(),
          reports: workerReports,
          fixed: fixes.map((f) => f.worker.name),
          edits: editsBefore,
        };
        pipeline.fixes = fixes.map((f) => ({ worker: f.worker.name, feedback: f.feedback }));
        record.run.fixRound += 1;
        // The fixes, then the final verification pass
        continue;
      }

      const report = verRes.assistantText.trim();
      const passed = parseVerdict(report) === "verified";
      verifier.status = "done";
      verifier.currentActivity = passed ? "Verified" : "Problems found";
      verifier.summary = (report || "No report").slice(0, 600);
      state.runProblem = passed ? undefined : describeAuditProblem(report);
      this.postBoard(
        state,
        "verifier",
        "all",
        passed ? "verify" : "error",
        `@all ${report || "The verifier returned no report."}`
      );
      endPipeline(state);
      this.settleRun(state);
      return;
    }
  }

  /** One at a time, so that two fixes never write together. */
  private async runFixes(
    state: InternalRunState,
    fixes: NonNullable<Pipeline["fixes"]>,
    access: StepAccess
  ): Promise<void> {
    const { run, members } = state.record;
    const verifier = members.find((m) => m.name === "verifier")!;
    run.status = "fixing";
    verifier.status = "waiting";
    verifier.currentActivity = `Waiting on fix from ${mentions(fixes.map((f) => f.worker))}`;
    while (fixes.length > 0) {
      const worker = members.find((m) => m.name === fixes[0].worker);
      if (worker) await this.runFix(state, worker, fixes[0], access);
      // Resume goes on with the fix that was cut off
      if (state.cancelled) return;
      fixes.shift();
    }
  }

  private async runFix(
    state: InternalRunState,
    targetWorker: TeamMember,
    fix: NonNullable<Pipeline["fixes"]>[number],
    access: StepAccess
  ): Promise<void> {
    const { record } = state;
    const isNew = !fix.started;
    fix.started = true;
    if (isNew) {
      this.postBoard(
        state,
        "verifier",
        targetWorker.name,
        "verify",
        `@${targetWorker.name} [fix requested] ${fix.feedback}`
      );
    }
    this.saveRuns();
    if (state.stoppedMembers.has(targetWorker.name)) return;
    if (isNew) this.raiseForFix(record, targetWorker);
    const fixPrompt = [
      `[TEAMWORK_ROLE: @${targetWorker.name}]`,
      `@verifier audited your changes and reported an issue to fix:`,
      fix.feedback,
      ``,
      `Fix what concerns your work, within your owned files (${targetWorker.ownedFiles.join(", ") || "your assigned scope"}) and reply starting with "[done] <summary of fix>".`,
    ].join("\n");

    const fixRes = await this.runStep({
      state,
      member: targetWorker,
      step: "fix",
      prompt: fixPrompt,
      continuePrompt: `Finish the fix @verifier asked for, then reply starting with "[done] <summary of fix>".`,
      ...access,
      resumeSession: true,
      textReply: true,
    });

    if (fixRes.stopped) {
      targetWorker.status = "stopped";
    } else if (!state.cancelled) {
      if (fixRes.ok) {
        targetWorker.status = "done";
        targetWorker.currentActivity = "Fix applied";
        targetWorker.summary = extractConciseDoneSummary(
          fixRes.assistantText,
          targetWorker.taskTitle
        );
        this.postBoard(
          state,
          targetWorker.name,
          "verifier",
          "done",
          `@verifier [done] ${targetWorker.summary}`
        );
      } else {
        targetWorker.status = "error";
        targetWorker.summary = fixRes.error || "Fix attempt failed";
        this.postBoard(
          state,
          targetWorker.name,
          "verifier",
          "error",
          `@verifier Fix attempt failed: ${fixRes.error || "unknown error"}`
        );
      }
      this.saveRuns();
    }
  }

  /** A fix runs on a stronger model than the work that failed the audit. */
  private raiseForFix({ run, members }: TeamRunRecord, targetWorker: TeamMember): void {
    // A lead that did the work on a cheaper model fixes it on its own one
    if (targetWorker.role === "lead" && run.leadPlan) {
      const { model, effort } = run.leadPlan;
      Object.assign(targetWorker, { model, effort, activeModel: undefined });
    }
    // Gemini workers have one model, and the lead's is the user's choice
    if (!run.economy && targetWorker.difficulty) {
      // A simple task on a cheaper model is fixed on the workers' own one
      Object.assign(targetWorker, {
        model: run.workerModel,
        effort: members.find((m) => m.name === "lead")!.effort,
        difficulty: undefined,
        activeModel: undefined,
      });
    }
    if (run.economy && targetWorker.provider !== "gemini" && targetWorker.role !== "lead") {
      targetWorker.difficulty = harder(targetWorker.difficulty ?? "normal");
      targetWorker.model = strongerModel(targetWorker.model, run.leadModel);
      // The stronger model may be the lead's own, which allows less effort
      targetWorker.effort = capEffort(
        targetWorker.effort ?? "medium",
        targetWorker.model,
        run.leadModel,
        members.find((m) => m.name === "lead")!.effort
      );
    }
  }

  /** The Gemini quota when Gemini can work now; otherwise null, and the board says why. */
  private async checkGemini(
    state: InternalRunState,
    model: string,
    allGemini: boolean
  ): Promise<GeminiQuota[] | null> {
    const info = await getGeminiInfo();
    let problem = geminiProblem(info, model);
    // The user who chose Gemini for every worker keeps it while anything is left
    const lowest = allGemini ? null : lowestGeminiLimit(info.quota);
    if (!problem && lowest && lowest.left <= MIN_GEMINI_PERCENT) {
      problem = `Gemini has only ${lowest.left}% left (${lowest.label}).`;
    }
    if (problem && !state.cancelled) {
      this.postBoard(
        state,
        "lead",
        "all",
        "progress",
        `@all Gemini workers are not available, so the team uses Claude only. ${problem}`
      );
    }
    return problem ? null : info.quota;
  }

  private runMemberTurn(opts: MemberTurnOptions): Promise<MemberTurnResult> {
    return opts.member.provider === "gemini" ? this.runGeminiTurn(opts) : this.runClaudeTurn(opts);
  }

  private async runGeminiTurn(opts: MemberTurnOptions): Promise<MemberTurnResult> {
    const { state, member, prompt, permissionMode = "plan", resumeSession = true } = opts;
    const { record } = state;
    const binaryPath = locateAgyBinary();
    if (!binaryPath) {
      return {
        ok: false,
        assistantText: "",
        error: "The Antigravity CLI (agy) was not found, so this Gemini worker cannot run.",
      };
    }
    return this.runCliTurn(opts, (out) => {
      const reader = new GeminiTurnReader(out);
      return {
        name: "Antigravity CLI",
        binaryPath,
        args: geminiArgs({
          prompt,
          model: member.model,
          mode: permissionMode,
          conversationId: resumeSession ? member.claudeSessionId : null,
          addDir: record.files?.length ? path.join(this.attachmentsDir, record.run.id) : undefined,
        }),
        env: AGY_ENV,
        onEvent: (evt) => reader.onEvent(evt),
        onStderr: (text) => reader.onStderr(text),
        failure: (code) => reader.failure(code),
      };
    });
  }

  private runClaudeTurn(opts: MemberTurnOptions): Promise<MemberTurnResult> {
    const {
      state,
      member,
      prompt,
      allowedTools,
      permissionMode,
      availableTools = permissionMode ? availableToolsForMode(permissionMode) : allowedTools,
      deniedTools,
      binaryPath,
      configuredApiKey,
      resumeSession = true,
    } = opts;
    const { record } = state;

    const asks = asksUser(permissionMode);
    // Remote Control is asked for through the same input as the approvals
    const keepsInput = asks || state.remoteControl;
    const args: string[] = [
      "-p",
      ...(asks
        ? approvalArgs(record.grants, deniedTools)
        : keepsInput
          ? ["--input-format", "stream-json"]
          : [promptArg(prompt)]),
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];
    // --add-dir takes several values, so a flag must follow it
    if (record.files?.length) {
      args.push("--add-dir", path.join(this.attachmentsDir, record.run.id));
    }
    args.push("--allowedTools", allowedTools, ...readOnlyArgs(availableTools));

    if (resumeSession && member.claudeSessionId) {
      args.push("--resume", member.claudeSessionId);
    }
    args.push(...modelArgs(member), ...modeArgs(permissionMode));
    args.push(...contextArgs(record.run.contextWindow));
    if (record.run.economy) {
      args.push(...leanArgs(availableTools));
    }

    const extraEnv: Record<string, string | undefined> = {};
    if (record.run.useNativeAgentTeams) {
      extraEnv.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = "1";
    }
    Object.assign(extraEnv, apiKeyEnv(configuredApiKey));

    return this.runCliTurn(opts, (out, hasText) => {
      const handleBlock = (blk: Record<string, unknown>) => {
        const bType = typeof blk.type === "string" ? blk.type : "";
        if (bType === "thinking") {
          out.setActivity("Thinking...");
          return;
        }
        if (bType === "tool_use") {
          const name =
            typeof blk.name === "string"
              ? blk.name
              : typeof blk.toolName === "string"
                ? blk.toolName
                : "Tool";
          const input =
            blk.input && typeof blk.input === "object"
              ? (blk.input as Record<string, unknown>)
              : {};
          // Now, while an edit is not on disk yet
          state.pool.observe(member.name, name, input);
          noteStrayEdit(state, member, name, input);
          const { label, command } = describeToolCall(name, input);
          const { diff } = buildToolDiffPreview(name, input, record.run.workspacePath);
          out.addTool(label, command, diff);
          return;
        }
        if (bType === "text" && typeof blk.text === "string" && blk.text) {
          out.live = "";
          out.addText(blk.text);
          out.setActivity("Writing response...");
        }
      };

      const meter = new UsageMeter(args.includes("--resume"));

      const onEvent = (evt: Record<string, unknown>) => {
        meter.observe(evt);
        out.setUsage(meter.tokens, meter.costUsd);
        if (evt.subtype === "init" && typeof evt.model === "string") out.setModel(evt.model);

        if (typeof evt.session_id === "string" && evt.session_id.trim()) {
          out.setConversation(evt.session_id.trim());
        } else if (typeof evt.sessionId === "string" && evt.sessionId.trim()) {
          out.setConversation(evt.sessionId.trim());
        }

        const type = typeof evt.type === "string" ? evt.type : "";
        if (type === "stream_event" || type === "content_block_delta") {
          // A subagent, whose text is not part of the answer
          if (typeof evt.parent_tool_use_id === "string") return;
          const inner =
            evt.event && typeof evt.event === "object"
              ? (evt.event as Record<string, unknown>)
              : evt;
          const delta =
            inner.delta && typeof inner.delta === "object"
              ? (inner.delta as Record<string, unknown>)
              : null;
          if (delta?.type === "text_delta" && typeof delta.text === "string") {
            out.live += delta.text;
            out.setActivity("Writing response...");
          } else if (delta?.type === "thinking_delta") {
            out.setActivity("Thinking...");
          }
          return;
        }

        if (type === "assistant") {
          const msg =
            evt.message && typeof evt.message === "object"
              ? (evt.message as Record<string, unknown>)
              : null;
          const content = Array.isArray(msg?.content)
            ? msg.content
            : Array.isArray(evt.content)
              ? evt.content
              : null;
          if (content) {
            for (const b of content) {
              if (b && typeof b === "object") {
                handleBlock(b as Record<string, unknown>);
              }
            }
          } else if (typeof evt.text === "string" && evt.text) {
            handleBlock({ type: "text", text: evt.text });
          }
          return;
        }

        if (type === "thinking" || type === "tool_use" || type === "text") {
          handleBlock(evt);
          return;
        }

        if (type === "error") {
          out.error =
            typeof evt.error === "string"
              ? evt.error
              : typeof evt.message === "string"
                ? evt.message
                : "Claude stream error";
          return;
        }

        if (type === "result") {
          const isErr = Boolean(
            evt.is_error ||
              (typeof evt.subtype === "string" && evt.subtype.startsWith("error"))
          );
          const resTxt = typeof evt.result === "string" ? evt.result : "";
          if (isErr) {
            out.error =
              resTxt ||
              (typeof evt.error === "string"
                ? evt.error
                : `Claude execution failed (${String(evt.subtype ?? "unknown")})`);
          } else if (resTxt && !hasText()) {
            out.addText(resTxt);
          }
        }
      };

      return {
        name: "Claude CLI",
        binaryPath,
        args,
        env: extraEnv,
        stdinData: keepsInput ? userMessageLine(prompt) : undefined,
        keepsInput,
        remoteName: state.remoteControl
          ? `Team @${member.name}: ${clip(withoutFiles(record.run.goal).replace(/\s+/g, " "), 60)}`
          : undefined,
        onEvent,
      };
    });
  }

  /** Runs one process for a member and collects what it reports. */
  private runCliTurn(
    { state, member, textReply, inPipeline }: MemberTurnOptions,
    /** `hasText` tells whether the member has written any complete text. */
    prepare: (out: AgentTurnOutput, hasText: () => boolean) => CliTurn
  ): Promise<MemberTurnResult> {
    return new Promise((resolve) => {
      const textChunks: string[] = [];
      let stderrBuf = "";
      const plainLines: string[] = [];
      /** What this turn has already added to the member, whose count may be moved meanwhile. */
      let counted: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      let countedCost = 0;
      let child: ChildProcess;
      // A stopped agent may still print a few lines after its next turn began.
      const isCurrent = () => state.activeProcs.get(member.name) === child;

      const appendOutputLog = (snippet: string) => {
        member.outputText = appendToLog(member.outputText || "", snippet);
      };

      const out: AgentTurnOutput = {
        live: "",
        log: appendOutputLog,
        addText: (text, shown = false) => {
          textChunks.push(text);
          appendOutputLog(shown ? "\n" : `${text}\n\n`);
        },
        addTool: (label, command, diff) => {
          member.recentTools = [...member.recentTools.slice(-11), label];
          member.currentActivity = label;
          appendOutputLog(logToolCall(label, command, diff));
        },
        setActivity: (text) => {
          member.currentActivity = text;
        },
        setConversation: (id) => {
          const turn = inPipeline && isCurrent() ? state.turns.get(member.name) : undefined;
          if (member.claudeSessionId === id && (!turn || turn.session === id)) return;
          member.claudeSessionId = id;
          if (turn) turn.session = id;
          // At once, because a crash would lose the conversation
          this.saveRuns();
        },
        setModel: (id) => {
          if (isCurrent()) member.activeModel = id;
        },
        setUsage: (usage, costUsd) => {
          if (!isCurrent()) return;
          member.usage = addUsage(member.usage, {
            input: usage.input - counted.input,
            output: usage.output - counted.output,
            cacheRead: usage.cacheRead - counted.cacheRead,
            cacheWrite: usage.cacheWrite - counted.cacheWrite,
          });
          member.costUsd = (member.costUsd ?? 0) + costUsd - countedCost;
          counted = usage;
          countedCost = costUsd;
        },
      };

      const cli = prepare(out, () => textChunks.length > 0);
      member.status = "working";
      member.currentActivity = `Starting ${cli.name}...`;
      try {
        child = spawnClaudeProcess(cli.args, {
          cwd: state.record.run.workspacePath,
          env: cli.env,
          binaryPath: cli.binaryPath,
          stdinData: cli.stdinData,
          keepStdinOpen: cli.keepsInput,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        resolve({ ok: false, assistantText: "", error: msg });
        return;
      }

      state.activeProcs.set(member.name, child);
      appendOutputLog(logNewTurn(member.outputText || ""));
      state.writing.set(child, () => ({
        live: out.live,
        // Between two texts, the last one stays
        reply: leadReply(out.live || textChunks.at(-1) || "", Boolean(textReply)),
      }));
      const { workspacePath } = state.record.run;
      const desk = cli.keepsInput
        ? new ApprovalDesk(
            child,
            workspacePath,
            (state.record.grants ??= { allow: [], directories: [] }),
            (tool, input) => buildToolDiffPreview(tool, input, workspacePath)
          )
        : undefined;
      if (desk) state.desks.set(child, desk);
      const remote = cli.remoteName
        ? new RemoteLink(child, cli.remoteName, () => {
            if (!remote?.error || state.remoteWarned) return;
            state.remoteWarned = true;
            this.postBoard(
              state,
              member.name,
              "user",
              "progress",
              `@user Remote Control is not available, so the team works without it: ${clip(remote.error, 300)}`
            );
          })
        : undefined;
      if (remote) state.remotes.set(child, remote);

      if (child.stdout) {
        const rl = readline.createInterface({
          input: child.stdout,
          crlfDelay: Infinity,
        });
        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          this.saveSoon();
          if (trimmed.startsWith("{")) {
            try {
              const parsed = JSON.parse(trimmed) as Record<string, unknown>;
              if (remote?.onEvent(parsed)) return;
              if (desk?.onEvent(parsed)) {
                if (isCurrent() && desk.list().length > 0) {
                  member.currentActivity = "Waiting for your approval";
                }
                return;
              }
              cli.onEvent(parsed);
              if (parsed.type === "result") desk?.close();
              return;
            } catch {
              // treat as plain stdout
            }
          }
          plainLines.push(line);
        });
      }

      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = chunk.toString();
        if (stderrBuf.length < 32768) stderrBuf += text;
        if (cli.onStderr?.(text)) killProcessTree(child);
      });

      // stopRun() removes the process from activeProcs before killing it, and a new
      // turn may already have taken the slot, so only release our own entry.
      const releaseSlot = (): boolean => {
        const owned = isCurrent();
        if (owned) state.activeProcs.delete(member.name);
        return owned;
      };

      child.once("error", (err) => {
        releaseSlot();
        resolve({ ok: false, assistantText: "", error: err.message });
      });

      child.once("close", (code) => {
        const stopped = !releaseSlot();
        if (out.live) {
          // The turn ended in the middle of a text
          if (textChunks.length === 0) textChunks.push(out.live);
          appendOutputLog(`${out.live}\n`);
        }
        if (textChunks.length === 0 && plainLines.length > 0) {
          const joined = plainLines.join("\n").trim();
          if (joined) {
            textChunks.push(joined);
            appendOutputLog(`${joined}\n`);
          }
        }

        const fullText = textChunks.join("\n").trim();
        if (stopped) {
          resolve({ ok: false, stopped: true, assistantText: fullText, error: "Stopped by user" });
          return;
        }

        const errMsg = cli.failure
          ? cli.failure(code)
          : out.error ||
            (code !== 0
              ? stderrBuf.trim() || `${cli.name} exited with code ${code ?? "unknown"}`
              : undefined);
        if (errMsg) {
          appendOutputLog(`\n[Error] ${errMsg}\n`);
          resolve({ ok: false, assistantText: fullText, error: errMsg });
          return;
        }

        resolve({ ok: true, assistantText: fullText });
      });
    });
  }

  public pollRun(
    runId: string,
    sinceSeq?: number,
    /** Only this member keeps its output, which is large; without it, all do. */
    outputOf?: string
  ): {
    run: TeamRunSummary;
    members: TeamMember[];
    board: TeamBoardPost[];
    nextSeq: number;
    approvals: Array<ApprovalRequest & { agent: string }>;
    planLimits: PlanLimits | null;
  } {
    const state = this.runs.get(runId);
    if (!state) {
      throw new Error(`Teamwork run not found: ${runId}`);
    }

    const allPosts = state.record.board;
    const minSeq = typeof sinceSeq === "number" && sinceSeq > 0 ? sinceSeq : 0;
    const board =
      minSeq > 0 ? allPosts.filter((p) => p.seq > minSeq) : [...allPosts];
    const lastPost = allPosts[allPosts.length - 1];
    const nextSeq = lastPost ? lastPost.seq : 0;

    return {
      run: runSummary(state),
      members: state.record.members.map((m) => {
        const child = state.activeProcs.get(m.name);
        const writing = child && state.writing.get(child)?.();
        const open = outputOf === undefined || outputOf === m.name;
        return {
          ...m,
          remoteUrl: remoteUrl(state, m.name),
          ownedFiles: [...m.ownedFiles],
          recentTools: [...m.recentTools],
          outputText: open ? m.outputText : undefined,
          liveText: (open && writing?.live) || undefined,
          replyText: (m.role === "lead" && writing?.reply) || undefined,
        };
      }),
      board,
      nextSeq,
      approvals: [...state.activeProcs].flatMap(([agent, child]) =>
        (state.desks.get(child)?.list() ?? []).map((request) => ({ ...request, agent }))
      ),
      planLimits: latestPlanLimits(),
    };
  }

  /** False when the request is no longer open. */
  public replyApproval(runId: string, requestId: string, decision: ApprovalDecision): boolean {
    const state = this.runs.get(runId);
    for (const [name, child] of state?.activeProcs ?? []) {
      const desk = state!.desks.get(child);
      if (!desk?.reply(requestId, decision)) continue;
      const member = state!.record.members.find((m) => m.name === name);
      if (member && desk.list().length === 0) member.currentActivity = "Working...";
      this.saveRuns();
      return true;
    }
    return false;
  }

  public stopRun(
    runId: string,
    memberName?: string
  ): { ok: boolean; status: TeamRunStatus } {
    const state = this.runs.get(runId);
    if (!state) {
      return { ok: false, status: "stopped" };
    }

    const cleanMember = memberName?.replace(/^@+/, "").trim();
    if (cleanMember) {
      state.stoppedMembers.add(cleanMember);
      const proc = state.activeProcs.get(cleanMember);
      if (proc) {
        state.activeProcs.delete(cleanMember);
        killProcessTree(proc);
      }
      const member = state.record.members.find((m) => m.name === cleanMember);
      if (member) {
        member.status = "stopped";
        member.currentActivity = "Stopped by user";
      }
      this.postBoard(
        state,
        "user",
        cleanMember,
        "progress",
        `@${cleanMember} stopped by you.`
      );
      state.inbox.delete(cleanMember);
      this.saveRuns();
      return { ok: true, status: state.record.run.status };
    }

    state.cancelled = true;
    state.inbox.clear();
    for (const [name, proc] of state.activeProcs.entries()) {
      state.stoppedMembers.add(name);
      killProcessTree(proc);
    }
    state.activeProcs.clear();
    state.preparing.clear();

    for (const m of state.record.members) {
      if (m.status === "working" || m.status === "waiting") {
        m.status = "stopped";
        m.currentActivity = "Stopped by user";
      }
    }
    state.record.run.status = "stopped";
    this.postBoard(state, "user", "all", "progress", "@all Stopped by you.");
    this.saveRuns();
    return { ok: true, status: "stopped" };
  }

  public postUserMessage(
    runId: string,
    target: string,
    message: string,
    defaults: TeamDefaults,
    attachments: AttachmentInput[] = []
  ): { ok: boolean } {
    const configuredApiKey = defaults.anthropicApiKey;
    const state = this.runs.get(runId);
    if (!state) {
      throw new Error(`Teamwork run not found: ${runId}`);
    }

    const prepared = prepareAttachments(attachments);
    const trimmedMsg = message.trim() || (prepared.length > 0 ? FILES_ONLY_TEXT : "");
    if (!trimmedMsg) {
      throw new Error("Message cannot be empty.");
    }

    const cleanTarget = target.replace(/^@+/, "").trim().toLowerCase() || "all";
    if (
      cleanTarget === "team" &&
      prepared.length === 0 &&
      RESUME_WORD.test(trimmedMsg) &&
      canResume(state)
    ) {
      return this.resume(state, defaults, trimmedMsg);
    }
    if (cleanTarget === "team" && !state.orchestrating && state.followUps.size === 0) {
      return this.startFollowUpRound(state, trimmedMsg, defaults, prepared);
    }
    if (cleanTarget === "team" && state.cancelled) {
      throw new Error("The team is still stopping. Try again in a moment.");
    }
    if (
      cleanTarget !== "all" &&
      cleanTarget !== "team" &&
      !state.record.members.some((m) => m.name.toLowerCase() === cleanTarget)
    ) {
      throw new Error(`There is no agent named @${cleanTarget} in this run.`);
    }
    const newFiles = this.saveFiles(state.record, prepared);
    const agentText = [trimmedMsg, ...filesSection(newFiles)].join("\n");
    this.postBoard(
      state,
      "user",
      cleanTarget,
      "brief",
      `@${cleanTarget} ${trimmedMsg}`,
      prepared.map((a) => a.meta)
    );
    this.saveRuns();

    const binaryPath = locateClaudeBinary();
    if (!binaryPath) {
      return { ok: true };
    }

    // Determine which member(s) to wake for a follow-up turn with board context
    const everyone = cleanTarget === "all" || cleanTarget === "team";
    // While planning, the workers shown are those of the previous request.
    const planning = cleanTarget === "team" && state.record.run.status === "planning";
    const recipients: TeamMember[] = planning
      ? []
      : everyone
        ? state.record.members.filter((m) => m.role === "worker")
        : state.record.members.filter((m) => m.name.toLowerCase() === cleanTarget);

    if (recipients.length === 0 && everyone) {
      const lead = state.record.members.find((m) => m.name === "lead");
      if (lead) recipients.push(lead);
    }

    const recentBoardContext = state.record.board
      .slice(-10)
      .map((p) => `#${p.seq} [${p.from} -> @${p.to}] (${p.kind}): ${p.text}`)
      .join("\n");

    const run = state.record.run;
    state.remoteControl = Boolean(defaults.remoteControl);
    for (const member of recipients) {
      // Un-stop member if user explicitly messages them
      state.stoppedMembers.delete(member.name);

      // Its turn is still to come, so it goes back in line instead of starting now
      if (state.queued.has(member.name) && !state.cancelled && member.status === "stopped") {
        member.status = "waiting";
        member.currentActivity = "Queued for parallel execution";
      }

      // Also when the message waits in line: the worker will change files because of it
      const works = doesWork(run, member);
      if (works) state.userEdits += 1;

      const busy = state.activeProcs.has(member.name) || state.preparing.has(member.name);
      if (busy || (state.orchestrating && !state.cancelled && member.status === "waiting")) {
        const queued = state.inbox.get(member.name) ?? [];
        queued.push(agentText);
        state.inbox.set(member.name, queued);
        this.postBoard(
          state,
          member.name,
          "user",
          "progress",
          busy
            ? "@user Message queued. I will act on it as soon as I finish my current step."
            : "@user Message queued. I will act on it when I start."
        );
        this.saveRuns();
        continue;
      }

      const access = works
        ? workerAccess(run.permissionMode)
        : member.role === "lead"
          ? { allowedTools: "Read,Glob,Grep" }
          : verifierAccess(run.permissionMode);

      const followUpPrompt = [
        `[TEAMWORK_ROLE: @${member.name}]`,
        `You are @${member.name} (${member.role}) in an active Claude Teamwork workspace.`,
        `Original Goal: ${state.record.run.goal}`,
        `Recent Shared Board Context:\n${recentBoardContext}`,
        ``,
        `New User Guidance for @${cleanTarget}:`,
        agentText,
        ``,
        `Act on this guidance within your role/owned files and respond concisely for the shared team board.`,
      ].join("\n");

      const wasStopped = run.status === "stopped";
      if (!state.orchestrating && ["done", "stopped", "error"].includes(run.status)) {
        run.status = "executing";
      }

      const release = keepAwake();
      const followUp = this.runTurnWithInbox({
        state,
        member,
        prompt: followUpPrompt,
        ...access,
        binaryPath,
        configuredApiKey,
        resumeSession: true,
        textReply: works,
      }).then((res) => {
        if (res.stopped) {
          member.status = "stopped";
        } else if (res.ok) {
          member.status = "done";
          member.currentActivity = "Responded to user guidance";
          const summary = extractConciseDoneSummary(res.assistantText, member.taskTitle);
          member.summary = summary;
          if (member.role === "verifier") {
            const verdict = parseVerdict(res.assistantText);
            if (verdict) {
              state.runProblem =
                verdict === "verified" ? undefined : describeAuditProblem(res.assistantText);
            }
          }
          this.postBoard(
            state,
            member.name,
            "all",
            member.role === "verifier" ? "verify" : "done",
            summary
          );
        } else {
          member.status = "error";
          member.summary = res.error || "failed";
          this.postBoard(
            state,
            member.name,
            "all",
            "error",
            `Error responding to message: ${member.summary}`
          );
        }
        state.followUps.delete(followUp);
        // During the pipeline, the pipeline itself decides the final status.
        if (!state.orchestrating && state.followUps.size === 0 && run.status === "executing") {
          if (wasStopped) run.status = "stopped";
          else this.settleRun(state);
          this.reportUndelivered(state);
        }
        this.saveRuns();
      }).finally(release);
      state.followUps.set(followUp, member.name);
    }

    return { ok: true };
  }

  /** Continues a run that was stopped, cut off or failed, from the step where it was. */
  public resumeRun(runId: string, defaults: TeamDefaults): { ok: boolean } {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`Teamwork run not found: ${runId}`);
    return this.resume(state, defaults);
  }

  private resume(state: InternalRunState, defaults: TeamDefaults, message?: string): { ok: boolean } {
    const { run, members, pipeline } = state.record;
    if (isBusy(state)) {
      throw new Error(
        state.cancelled
          ? "The team is still stopping. Try again in a moment."
          : "The team is already working."
      );
    }
    const lead = members.find((m) => m.name === "lead");
    const verifier = members.find((m) => m.name === "verifier");
    if (!pipeline || !lead || !verifier) throw new Error("There is nothing to resume in this run.");
    const binaryPath = locateClaudeBinary();
    if (!binaryPath) {
      throw new Error("Claude CLI was not found. Open the setup guide to install it.");
    }

    state.cancelled = false;
    state.stoppedMembers.clear();
    state.runProblem = undefined;
    run.error = undefined;
    run.interrupted = undefined;

    if (pipeline.step !== "plan") {
      const fixing = new Set(pipeline.fixes?.map((f) => f.worker));
      const unfinished = members.filter((m) => {
        if (!doesWork(run, m) || fixing.has(m.name)) return false;
        // After the work, only what failed is done again
        if (pipeline.step === "verify") return m.status === "error";
        // One that only answered a message has not done its task
        return m.status !== "done" || !state.turns.has(m.name);
      });
      for (const member of unfinished) {
        member.status = "waiting";
        member.currentActivity = "Queued for parallel execution";
      }
      if (pipeline.step === "verify" && unfinished.length > 0) {
        pipeline.step = "work";
        pipeline.firstAudit = undefined;
        state.turns.delete(verifier.name);
      }
    }
    if (pipeline.step === "plan" || (pipeline.step === "work" && pipeline.leadWork)) {
      lead.status = "working";
      lead.currentActivity = "Continuing...";
    }
    verifier.status = "waiting";
    verifier.currentActivity = "Waiting for its turn";
    run.status = { plan: "planning", work: "executing", verify: "verifying" }[
      pipeline.step
    ] as TeamRunStatus;

    // Not a "brief", which would make it part of the request
    if (message) this.postBoard(state, "user", "team", "progress", `@team ${message}`);
    this.postBoard(state, "lead", "all", "progress", "@all Resumed from where it stopped.");
    this.warnIfShared(state);
    this.saveRuns();
    void this.orchestrateRun(state, binaryPath, defaults);
    return { ok: true };
  }

  /** The whole team takes a new request on a finished run: plan, work and check again. */
  private startFollowUpRound(
    state: InternalRunState,
    request: string,
    defaults: TeamDefaults,
    prepared: PreparedAttachment[]
  ): { ok: boolean } {
    const binaryPath = locateClaudeBinary();
    if (!binaryPath) {
      throw new Error("Claude CLI was not found. Open the setup guide to install it.");
    }

    const { run, members } = state.record;
    const lead = members.find((m) => m.name === "lead");
    const verifier = members.find((m) => m.name === "verifier");
    if (!lead || !verifier) {
      throw new Error("This run cannot be continued. Start a new one.");
    }

    const newFiles = this.saveFiles(state.record, prepared);

    // The settings may have changed since the last request
    const settings = resolveTeamSettings({}, defaults);
    Object.assign(run, settings.run);
    Object.assign(lead, { model: run.leadModel, effort: settings.leadEffort });
    Object.assign(verifier, { model: run.verifierModel, effort: settings.verifierEffort });

    const previous = { status: run.status, error: run.error, leadLowered: Boolean(run.leadPlan) };
    if (run.leadPlan) lead.activeModel = undefined;
    run.leadPlan = undefined;
    state.cancelled = false;
    state.stoppedMembers.clear();
    state.inbox.clear();
    run.status = "planning";
    run.error = undefined;
    run.interrupted = undefined;
    run.fixRound = 0;
    // From here on, what the members hold is the spending of this request only
    for (const member of members) moveToPast(run, member);
    lead.status = "working";
    lead.currentActivity = "Reading the new request...";
    lead.taskTitle = LEAD_PLANNING_TITLE;
    lead.ownedFiles = [];

    const metas = prepared.map((a) => a.meta);
    this.postBoard(state, "user", "team", "brief", `@team ${request}`, metas);
    this.warnIfShared(state);
    this.beginPipeline(state, defaults, {
      request: [request, ...filesSection(newFiles)].join("\n"),
      previous,
    });
    this.saveRuns();
    void this.orchestrateRun(state, binaryPath, defaults);
    return { ok: true };
  }
}

/** What the lead needs to plan a new request on work the team already delivered. */
function followUpContext(record: TeamRunRecord, newConversation: boolean): string[] {
  const delivered = record.members
    .filter((m) => m.role !== "lead" && m.summary)
    .map((m) => `- @${m.name} (${m.status}) ${m.taskTitle}: ${m.summary}`);
  return [
    ...(newConversation ? earlierConversation(record) : []),
    ...(delivered.length > 0 ? [``, `What the team last delivered:`, ...delivered] : []),
    ``,
    `If the request only needs an answer and no file changes, ${ANSWER_FORMAT}. Otherwise plan only what is still missing, as follows.`,
  ];
}

/** What a lead that does not resume its conversation has to know about it. */
function earlierConversation(record: TeamRunRecord): string[] {
  // Without the goal and the new request, which the prompt already has
  const requests = record.board
    .filter((p) => p.from === "user" && p.kind === "brief")
    .slice(1, -1)
    .map((p) => (p.text.length > 600 ? `${p.text.slice(0, 600)}...` : p.text));
  const kept: string[] = [];
  let room = MAX_EARLIER_REQUESTS_CHARS;
  for (const text of requests.reverse()) {
    room -= text.length + 3;
    if (room < 0) break;
    kept.unshift(text);
  }
  const lead = record.members.find((m) => m.name === "lead");
  return [
    ...(kept.length > 0 ? [``, `Earlier requests of the user, oldest first:`, toBullets(kept)] : []),
    ...(lead?.summary ? [``, `Your last plan or answer: ${lead.summary}`] : []),
  ];
}

/** The lead's reply when a follow-up needs no work from the team, or null when it is a plan. */
function parseLeadAnswer(text: string): string | null {
  const parsed = extractJsonSubstring(text);
  if (parsed && typeof parsed === "object") {
    if (readLeadTask(parsed)) return null;
    const { answer } = parsed as Record<string, unknown>;
    if (typeof answer === "string" && answer.trim()) return answer.trim();
    const isTaskList = (value: unknown) =>
      Array.isArray(value) && value.some((item) => item && typeof item === "object");
    if ([parsed, ...Object.values(parsed)].some(isTaskList)) return null;
  }
  // Plain text, which may hold something that merely looks like JSON
  return text.trim() || null;
}

/** What the lead is telling the user: its answer or its report, but not a plan for the team. */
function leadReply(text: string, textReply: boolean): string {
  const answer = readAnswerJson(text);
  if (answer !== null) return answer.trim();
  if (textReply) return extractNotes(text).text;
  return text.split(/^[ \t]*(?:\{|```json)/m, 1)[0].trim();
}

/** An answer to a first request, where anything but explicit JSON is still planned as work. */
function parseExplicitAnswer(text: string): string | null {
  const parsed = extractJsonSubstring(text);
  if (!parsed || typeof parsed !== "object" || readLeadTask(parsed)) return null;
  const { answer, workers } = parsed as Record<string, unknown>;
  if (Array.isArray(workers) && workers.length > 0) return null;
  return typeof answer === "string" && answer.trim() ? answer.trim() : null;
}

/** What the user asked for after the goal. The audit must not undo it. */
function userChanges(record: TeamRunRecord): string[] {
  const messages = record.board.filter((p) => p.from === "user" && p.kind === "brief").slice(1);
  if (messages.length === 0) return [];
  return [
    ``,
    `Messages the user sent during this run. They override the goal, the criteria and the briefs wherever they differ:`,
    toBullets(messages.map((p) => p.text)),
  ];
}

function mentions(names: string[]): string {
  return names.map((n) => `@${n}`).join(", ");
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** Takes out what filesSection added to a message. */
function withoutFiles(text: string): string {
  return text.split(`\n\n${FILES_HEADER}`)[0];
}

/** Workers close to this one in full, and only the files of the others. */
function peerSection(worker: TeamMember, workers: TeamMember[]): string[] {
  const linksOf = (w: TeamMember) => [w.name, ...(w.dependsOn ?? [])];
  const foldersOf = (w: TeamMember) => w.ownedFiles.map((f) => path.posix.dirname(plainPath(f)));
  const links = new Set(linksOf(worker));
  const folders = new Set(foldersOf(worker));
  const peers = workers.filter((w) => w.name !== worker.name);
  if (peers.length === 0) return [];
  const isClose = (w: TeamMember) =>
    linksOf(w).some((n) => links.has(n)) || foldersOf(w).some((f) => folders.has(f));
  const owns = (w: TeamMember) => w.ownedFiles.join(", ") || "separate slice";
  const others = peers.filter((w) => !isClose(w));
  return [
    ``,
    `Peer Workers (DO NOT touch their files, unless you own them too):`,
    ...peers.filter(isClose).map((w) => `- @${w.name}: ${w.taskTitle} (owns: ${owns(w)})`),
    ...(others.length > 0
      ? [`- Others: ${others.map((w) => `@${w.name} (${owns(w)})`).join("; ")}`]
      : []),
  ];
}

function dependencyReports(worker: TeamMember, workers: TeamMember[]): string[] {
  const reports = workers
    .filter((w) => worker.dependsOn?.includes(w.name))
    .map((w) => {
      const warning =
        w.status === "done" ? "" : " It did not finish, so check its files before you rely on them.";
      return `- @${w.name} (${w.status}) [${w.taskTitle}]: ${w.summary || "(no report)"}${warning}`;
    });
  return reports.length > 0 ? [``, `Results of the workers you depend on:`, ...reports] : [];
}

function toBullets(messages: string[]): string {
  return messages.map((m) => `- ${m}`).join("\n");
}

/** Reads the verifier's verdict from the first tag in its report. */
function parseVerdict(text: string): "verified" | "failed" | "fix" | null {
  const tag = text.match(/\[(verified\]|failed\]|(?:fix|issues?)\s*:)/i)?.[1].toLowerCase();
  if (!tag) return null;
  if (tag.startsWith("verified")) return "verified";
  return tag.startsWith("failed") ? "failed" : "fix";
}

function describeAuditProblem(report: string): string {
  if (parseVerdict(report) === null) {
    return "@verifier did not confirm the result.";
  }
  return `@verifier found problems: ${report.replace(/^\s*\[[^\]]*\]\s*/, "").slice(0, 300)}`;
}

function extractConciseDoneSummary(text: string, fallbackTitle: string): string {
  const trimmed = text.trim();
  if (!trimmed) return `[done] Completed ${fallbackTitle}`;
  const doneIdx = trimmed.toLowerCase().lastIndexOf("[done]");
  if (doneIdx !== -1) {
    return trimmed.slice(doneIdx).trim().slice(0, 900);
  }
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const tail = paragraphs[paragraphs.length - 1] || trimmed;
  return tail.slice(0, 900);
}

/** Every worker the report asks to fix, each with the whole report. */
function parseVerifierFixTargets(
  text: string,
  workers: TeamMember[]
): Array<{ worker: TeamMember; feedback: string }> {
  const first = parseVerifierFixTarget(text, workers);
  if (!first) return [];
  // Only the tags at the start count: later ones may only quote the format
  const tags = text.trim().match(/^(?:\[(?:fix|issues?)\s*:\s*@?[a-z0-9_-]+\][\s,]*)+/i)?.[0] ?? "";
  const named = [...tags.matchAll(/:\s*@?([a-z0-9_-]+)\]/gi)].map((m) => m[1].toLowerCase());
  const found = workers.filter((w) => named.includes(w.name.toLowerCase()));
  return (found.length > 0 ? found : [first.worker]).map((worker) => ({ worker, feedback: first.feedback }));
}

function parseVerifierFixTarget(
  text: string,
  workers: TeamMember[]
): { worker: TeamMember; feedback: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (parseVerdict(trimmed) === "verified" || parseVerdict(trimmed) === "failed") {
    return null;
  }

  // Match explicit tag `[fix:@worker-1]` or `[issues:@worker-1]`
  const tagMatch = trimmed.match(/\[(?:fix|issue|issues)\s*:\s*@?([a-z0-9_-]+)\]/i);
  if (tagMatch) {
    const targetName = tagMatch[1].toLowerCase();
    const found = workers.find((w) => w.name.toLowerCase() === targetName);
    if (found) {
      return { worker: found, feedback: trimmed };
    }
  }

  // Match JSON verdict `{"verdict": "fix", "target": "worker-1", "feedback": "..."}`
  const maybeJson = extractJsonSubstring(trimmed);
  if (maybeJson && typeof maybeJson === "object" && !Array.isArray(maybeJson)) {
    const obj = maybeJson as Record<string, unknown>;
    if (
      typeof obj.verdict === "string" &&
      obj.verdict.toLowerCase() === "fix" &&
      typeof obj.target === "string"
    ) {
      const targetName = obj.target.replace(/^@+/, "").toLowerCase();
      const found = workers.find((w) => w.name.toLowerCase() === targetName);
      if (found) {
        const fb =
          typeof obj.feedback === "string" ? obj.feedback : JSON.stringify(obj);
        return { worker: found, feedback: fb };
      }
    }
  }

  return null;
}
