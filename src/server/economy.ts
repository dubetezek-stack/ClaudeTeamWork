/**
 * Efficiency mode (`economy` in code and settings): the selected model plans and,
 * with its effort, is the ceiling, cheaper ones execute, and agents start without the tools they
 * are not allowed to use anyway.
 */
import {
  EFFORT_SETTINGS,
  type ContextWindow,
  type EffortSetting,
  type ModelPick,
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
/** Every Claude family, weakest first. */
const FAMILIES = [...LEAD_MODELS, "fable"];

/** Used for what the lead leaves open. */
const WORKER_CHOICE: Record<TaskDifficulty, ModelChoice> = {
  simple: { model: "haiku", effort: "medium" },
  normal: { model: "sonnet", effort: "medium" },
  hard: { model: "opus", effort: "medium" },
};

/** The effort the user chose wins; `default` keeps the efficiency one. */
export function withEffort(choice: ModelChoice, effort: EffortSetting = "default"): ModelChoice {
  return effort === "default" ? choice : { ...choice, effort };
}

/** The family's place in FAMILIES, also inside full IDs; -1 when unknown. */
function rank(model: string): number {
  const id = model.toLowerCase();
  return FAMILIES.findIndex((family) => id.includes(family));
}

/** The strongest model the team may use: the selected one, or Opus if it is no known Claude. */
export function ceilingModel(selected: string | undefined): string {
  const model = selected?.trim() ?? "";
  return rank(model) < 0 ? "opus" : model;
}

/** At or above the ceiling's family it becomes the exact ceiling; a weaker one stays. */
export function capModel(model: string, ceiling: string): string {
  return rank(model) >= rank(ceiling) ? ceiling : model;
}

/** The aliases the lead may choose from under this ceiling, weakest first. */
export function allowedModels(ceiling: string): string[] {
  return LEAD_MODELS.slice(0, rank(ceiling) + 1);
}

/** Reads the model and effort the lead wrote in its plan; anything unknown is left out. */
export function readLeadChoice(value: unknown): Partial<ModelChoice> {
  const raw = (value ?? {}) as Record<string, unknown>;
  const clean = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
  const model = LEAD_MODELS.find((m) => m === clean(raw.model));
  const effort = EFFORT_SETTINGS.find((e) => e !== "default" && e === clean(raw.effort));
  return { ...(model && { model }), ...(effort && { effort }) };
}

/** Efforts, weakest first. */
const EFFORTS: EffortSetting[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The highest effort a model may run with: the lead's on the ceiling model, and
 * on a weaker one the higher of `high` and the lead's.
 */
function maxEffort(model: string, ceiling: string, leadEffort: EffortSetting = "default"): EffortSetting {
  const lead = withEffort(PLANNER, leadEffort).effort;
  const weaker = rank(model) < rank(ceiling);
  return weaker && EFFORTS.indexOf(lead) < EFFORTS.indexOf("high") ? "high" : lead;
}

/** Lowers an effort that is above what the lead's model and effort allow. */
export function capEffort(
  effort: EffortSetting,
  model: string,
  ceiling: string,
  leadEffort?: EffortSetting
): EffortSetting {
  const max = maxEffort(model, ceiling, leadEffort);
  return EFFORTS.indexOf(effort) > EFFORTS.indexOf(max) ? max : effort;
}

/** The efforts that at least one of these models may run with. */
export function allowedEfforts(
  models: string[],
  ceiling: string,
  leadEffort?: EffortSetting
): EffortSetting[] {
  const top = Math.max(...models.map((m) => EFFORTS.indexOf(maxEffort(m, ceiling, leadEffort))));
  return EFFORTS.slice(0, top + 1);
}

function capChoice(choice: ModelChoice, ceiling: string, leadEffort?: EffortSetting): ModelChoice {
  const model = capModel(choice.model, ceiling);
  return { model, effort: capEffort(choice.effort, model, ceiling, leadEffort) };
}

/** `leadEffort` is the user's own setting; it is the lead's effort and limits the others. */
export function chooseForTask(
  difficulty: TaskDifficulty,
  leadEffort?: EffortSetting,
  lead: Partial<ModelChoice> = {},
  ceiling = PLANNER.model
): ModelChoice {
  return capChoice({ ...WORKER_CHOICE[difficulty], ...lead }, ceiling, leadEffort);
}

export function chooseForVerifier(
  leadEffort?: EffortSetting,
  lead: Partial<ModelChoice> = {},
  ceiling = PLANNER.model
): ModelChoice {
  return capChoice({ ...VERIFIER, ...lead }, ceiling, leadEffort);
}

/** One step up, for a worker whose result did not pass the audit. */
export function harder(difficulty: TaskDifficulty): TaskDifficulty {
  return difficulty === "simple" ? "normal" : "hard";
}

export function strongerModel(model: string, ceiling = PLANNER.model): string {
  const index = LEAD_MODELS.indexOf(model);
  const next = index < 0 ? model : LEAD_MODELS[Math.min(index + 1, LEAD_MODELS.length - 1)];
  return capModel(next, ceiling);
}

/** The selected model and effort: the most a chat may use, and what it uses until that model picks less. */
export function chatCeiling(selected?: string, effort?: EffortSetting): ModelChoice {
  return withEffort({ ...PLANNER, model: ceilingModel(selected) }, effort);
}

/** What the selected model may pick for a message; `keep` is itself. */
export function chatOptions(ceiling: ModelChoice): { models: string[]; efforts: EffortSetting[] } {
  return {
    models: [...FAMILIES.slice(0, Math.max(0, rank(ceiling.model))), "keep"],
    efforts: EFFORTS.slice(0, EFFORTS.indexOf(ceiling.effort) + 1),
  };
}

/** Above this, writing the conversation into the cache of another model costs more than it saves. */
const CHEAP_SWITCH_TOKENS = 30_000;
/** The cheapest model has a smaller window than the others. */
const MAX_SWITCH_TOKENS = 150_000;
const CACHE_MS = 60 * 60_000;

/** The weakest model a chat may go down to now, or undefined when any will do. */
export function chatFloor(
  chat: { model: string; contextTokens: number; idleMs: number },
  selected?: string
): string | undefined {
  const { contextTokens, idleMs } = chat;
  const stays =
    contextTokens > MAX_SWITCH_TOKENS || (contextTokens > CHEAP_SWITCH_TOKENS && idleMs < CACHE_MS);
  if (!stays) return undefined;
  const ceiling = ceilingModel(selected);
  return rank(chat.model) < 0 ? ceiling : capModel(chat.model, ceiling);
}

/** Whether there is a weaker model to pick for the message. */
export function canChoose(ceiling: ModelChoice, floor: string | undefined): boolean {
  return rank(ceiling.model) > 0 && floor !== ceiling.model;
}

/** The pick of the selected model, never above the ceiling nor on a model below the floor. */
export function choiceForMessage(
  pick: Partial<ModelChoice>,
  ceiling: ModelChoice,
  floor?: string
): ModelChoice {
  let model = pick.model && pick.model !== "keep" ? capModel(pick.model, ceiling.model) : ceiling.model;
  if (floor && rank(model) < rank(floor)) model = floor;
  const effort = pick.effort ?? ceiling.effort;
  return {
    model,
    effort: EFFORTS.indexOf(effort) > EFFORTS.indexOf(ceiling.effort) ? ceiling.effort : effort,
  };
}

/** What to tell the user when a message runs below the selected model or effort. */
export function loweredFrom(choice: ModelChoice, ceiling: ModelChoice): ModelPick | undefined {
  const { model, effort } = choice;
  if (model === ceiling.model && effort === ceiling.effort) return undefined;
  return { model, effort, from: ceiling.model, fromEffort: ceiling.effort };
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

/** The CLI refuses to skip the permissions as root, where Full stays with its list of tools. */
const isRoot = () => process.getuid?.() === 0;

/** Auto mode lets the CLI decide which commands are safe, and Full never asks. */
export function modeArgs(mode: PermissionMode | undefined): string[] {
  if (mode === "auto") return ["--permission-mode", "auto"];
  return mode === "full" && !isRoot() ? ["--permission-mode", "bypassPermissions"] : [];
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
