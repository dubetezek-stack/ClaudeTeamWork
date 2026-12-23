/**
 * Economy mode: a strong model plans, cheaper ones execute, and agents start
 * without the tools they are not allowed to use anyway.
 */
import {
  EFFORT_SETTINGS,
  type ContextWindow,
  type EffortSetting,
  type PermissionMode,
  type TaskDifficulty,
} from "./types";

export interface ModelChoice {
  model: string;
  effort: EffortSetting;
}

export const PLANNER: ModelChoice = { model: "opus", effort: "medium" };
export const VERIFIER: ModelChoice = { model: "sonnet", effort: "medium" };

/** The models the lead can choose from, weakest first. */
const LEAD_MODELS = ["haiku", "sonnet", "opus"];

/** Used for what the lead leaves open. */
const WORKER_CHOICE: Record<TaskDifficulty, ModelChoice> = {
  simple: { model: "haiku", effort: "medium" },
  normal: { model: "sonnet", effort: "medium" },
  hard: { model: "opus", effort: "medium" },
};

/** The effort the user chose wins; `default` keeps the economy one. */
export function withEffort(choice: ModelChoice, effort: EffortSetting = "default"): ModelChoice {
  return effort === "default" ? choice : { ...choice, effort };
}

/** Reads the model and effort the lead wrote in its plan; anything unknown is left out. */
export function readLeadChoice(value: unknown): Partial<ModelChoice> {
  const raw = (value ?? {}) as Record<string, unknown>;
  const clean = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
  const model = LEAD_MODELS.find((m) => m === clean(raw.model));
  const effort = EFFORT_SETTINGS.find((e) => e !== "default" && e === clean(raw.effort));
  return { ...(model && { model }), ...(effort && { effort }) };
}

/** `userEffort` is the user's own setting, not one already filled in by economy mode. */
export function chooseForTask(
  difficulty: TaskDifficulty,
  userEffort?: EffortSetting,
  lead: Partial<ModelChoice> = {}
): ModelChoice {
  return withEffort({ ...WORKER_CHOICE[difficulty], ...lead }, userEffort);
}

export function chooseForVerifier(
  userEffort?: EffortSetting,
  lead: Partial<ModelChoice> = {}
): ModelChoice {
  return withEffort({ ...VERIFIER, ...lead }, userEffort);
}

/** One step up, for a worker whose result did not pass the audit. */
export function harder(difficulty: TaskDifficulty): TaskDifficulty {
  return difficulty === "simple" ? "normal" : "hard";
}

export function strongerModel(model: string): string {
  const index = LEAD_MODELS.indexOf(model);
  return index < 0 ? model : LEAD_MODELS[Math.min(index + 1, LEAD_MODELS.length - 1)];
}

export function chooseForChat(mode: PermissionMode, effort?: EffortSetting): ModelChoice {
  return withEffort(mode === "plan" ? PLANNER : WORKER_CHOICE.normal, effort);
}

/**
 * Leaves out MCP servers, skills and unused built-in tools: about 7k tokens of
 * fixed context per call instead of 40k or more. `--tools` must never be used
 * without `--strict-mcp-config`: it removes the tool search, so the CLI would
 * load every MCP tool definition up front (over 400k tokens in one measurement).
 * `tools` are the available ones, which in auto mode are more than the allowed ones.
 */
export function leanArgs(tools: string): string[] {
  return ["--tools", tools, "--strict-mcp-config", "--disable-slash-commands"];
}

/** Auto mode lets the CLI decide which commands are safe; the others are set by the tools. */
export function modeArgs(mode: PermissionMode | undefined): string[] {
  return mode === "auto" ? ["--permission-mode", "auto"] : [];
}

/** Left out on `auto`, so that a size saved in Claude Code itself still counts. */
export function contextArgs(size: ContextWindow | undefined): string[] {
  return size && size !== "auto" ? ["--autocompact", size] : [];
}

export function modelArgs(choice: { model?: string; effort?: EffortSetting }): string[] {
  const args: string[] = [];
  if (choice.model && choice.model !== "default") args.push("--model", choice.model);
  if (choice.effort && choice.effort !== "default") args.push("--effort", choice.effort);
  return args;
}
