/**
 * Economy mode: a strong model plans, cheaper ones execute, and agents start
 * without the tools they are not allowed to use anyway.
 */
import type { ContextWindow, EffortSetting, PermissionMode, TaskDifficulty } from "./types";

export interface ModelChoice {
  model: string;
  effort: EffortSetting;
}

export const PLANNER: ModelChoice = { model: "opus", effort: "medium" };
export const VERIFIER: ModelChoice = { model: "sonnet", effort: "medium" };

const WORKER_CHOICE: Record<TaskDifficulty, ModelChoice> = {
  simple: { model: "haiku", effort: "medium" },
  normal: { model: "sonnet", effort: "medium" },
  hard: { model: "opus", effort: "medium" },
};

/** The effort the user chose wins; `default` keeps the economy one. */
export function withEffort(choice: ModelChoice, effort: EffortSetting = "default"): ModelChoice {
  return effort === "default" ? choice : { ...choice, effort };
}

export function chooseForTask(difficulty: TaskDifficulty, effort?: EffortSetting): ModelChoice {
  return withEffort(WORKER_CHOICE[difficulty], effort);
}

/** One step up, for a worker whose result did not pass the audit. */
export function harder(difficulty: TaskDifficulty): TaskDifficulty {
  return difficulty === "simple" ? "normal" : "hard";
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
