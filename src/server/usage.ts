/** Token counts and plan limits, read from the CLI's stream-json events, and what the lead is told about limits. */
import fs from "node:fs";
import path from "node:path";
import { writePrivateFile } from "./platform";
import type { GeminiQuota, PlanLimits, PlanWindow, TokenUsage } from "./types";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" ? (value as JsonObject) : {};
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  return {
    input: (a?.input ?? 0) + b.input,
    output: (a?.output ?? 0) + b.output,
    cacheRead: (a?.cacheRead ?? 0) + b.cacheRead,
    cacheWrite: (a?.cacheWrite ?? 0) + b.cacheWrite,
  };
}

const NO_USAGE: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function sum(parts: Iterable<TokenUsage>): TokenUsage {
  let total = NO_USAGE;
  for (const part of parts) total = addUsage(total, part);
  return total;
}

function fromApiUsage(raw: unknown): TokenUsage {
  const u = asObject(raw);
  return {
    input: count(u.input_tokens),
    output: count(u.output_tokens),
    cacheRead: count(u.cache_read_input_tokens),
    cacheWrite: count(u.cache_creation_input_tokens),
  };
}

let planLimits: PlanLimits | null = null;
/** Null keeps the limits in memory only. */
let planLimitsFile: string | null = null;

function readSavedWindow(raw: unknown): PlanWindow | undefined {
  const { usedPercent, resetsAt } = asObject(raw);
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return undefined;
  return { usedPercent, resetsAt: typeof resetsAt === "string" ? resetsAt : undefined };
}

function readPlanName(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** Loads the limits of the last session and keeps them up to date in `dir`. */
export function initPlanLimits(dir: string): void {
  planLimitsFile = path.join(dir, "plan-limits.json");
  try {
    const saved = asObject(JSON.parse(fs.readFileSync(planLimitsFile, "utf8")));
    const fiveHour = readSavedWindow(saved.fiveHour);
    const sevenDay = readSavedWindow(saved.sevenDay);
    if (!fiveHour && !sevenDay) return;
    const updatedAt = typeof saved.updatedAt === "string" ? saved.updatedAt : undefined;
    const plan = readPlanName(saved.plan);
    planLimits = { fiveHour, sevenDay, ...(plan && { plan }), updatedAt };
  } catch {
    // nothing saved yet, or not readable
  }
}

function updatePlanLimits(
  fiveHour?: PlanWindow,
  sevenDay?: PlanWindow,
  plan: string | undefined = planLimits?.plan
): void {
  if (!fiveHour && !sevenDay) return;
  planLimits = {
    fiveHour: fiveHour ?? planLimits?.fiveHour,
    sevenDay: sevenDay ?? planLimits?.sevenDay,
    ...(plan && { plan }),
    updatedAt: new Date().toISOString(),
  };
  if (!planLimitsFile) return;
  try {
    writePrivateFile(planLimitsFile, JSON.stringify(planLimits));
  } catch {
    // ignore disk errors
  }
}

/** The latest limits any agent reported, or null when none ever did. */
export function latestPlanLimits(): PlanLimits | null {
  return planLimits;
}

function readWindow(raw: unknown): PlanWindow | undefined {
  const w = asObject(raw);
  if (typeof w.utilization !== "number") return undefined;
  return {
    usedPercent: Math.round(w.utilization * 100),
    resetsAt:
      typeof w.resetsAt === "number" ? new Date(w.resetsAt * 1000).toISOString() : undefined,
  };
}

/** Saves the `rate_limits` of a `get_usage` answer, in 0-100, and the plan. False when it has no limits. */
export function savePlanUsage(raw: unknown, plan?: unknown): boolean {
  const read = (value: unknown): PlanWindow | undefined => {
    const { utilization, resets_at } = asObject(value);
    if (typeof utilization !== "number" || !Number.isFinite(utilization)) return undefined;
    const reset = typeof resets_at === "string" ? Date.parse(resets_at) : NaN;
    return {
      usedPercent: Math.round(utilization),
      resetsAt: Number.isNaN(reset) ? undefined : new Date(reset).toISOString(),
    };
  };
  const { five_hour, seven_day } = asObject(raw);
  const fiveHour = read(five_hour);
  const sevenDay = read(seven_day);
  updatePlanLimits(fiveHour, sevenDay, readPlanName(plan));
  return Boolean(fiveHour || sevenDay);
}

interface LimitWindow {
  label: string;
  left: number;
  resetsAt?: string;
}

/** Limits that are still running; one that was reset says nothing about what is left. */
function openWindows(windows: LimitWindow[], now: number): LimitWindow[] {
  return windows
    .filter((w) => !(w.resetsAt && Date.parse(w.resetsAt) <= now))
    .map((w) => ({ ...w, left: Math.round(Math.min(100, Math.max(0, w.left)) * 10) / 10 }));
}

function claudeWindows(limits: PlanLimits | null, now: number): LimitWindow[] {
  const window = (label: string, w?: PlanWindow) =>
    w ? [{ label, left: 100 - w.usedPercent, resetsAt: w.resetsAt }] : [];
  return openWindows(
    [...window("5-hour limit", limits?.fiveHour), ...window("Weekly limit", limits?.sevenDay)],
    now
  );
}

function geminiWindows(quota: GeminiQuota[], now: number): LimitWindow[] {
  return openWindows(
    quota.map((q) => ({ label: q.label, left: q.remainingPercent, resetsAt: q.resetsAt })),
    now
  );
}

function lowest(windows: LimitWindow[]): LimitWindow | null {
  return windows.reduce<LimitWindow | null>((min, w) => (min && min.left <= w.left ? min : w), null);
}

/** The Gemini limit with the least left, or null when nothing is known. */
export function lowestGeminiLimit(
  quota: GeminiQuota[],
  now = Date.now()
): { label: string; left: number } | null {
  return lowest(geminiWindows(quota, now));
}

/** For example "40m", "2h 10m" or "3d". */
function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const parts = days > 0 ? [`${days}d`, hours && `${hours}h`] : [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`];
  return parts.filter(Boolean).join(" ");
}

function describeWindows(windows: LimitWindow[], now: number): string {
  if (windows.length === 0) return "unknown";
  return windows
    .map(({ label, left, resetsAt }) => {
      const wait = resetsAt ? Date.parse(resetsAt) - now : NaN;
      return `${label} ${left}% left${wait > 0 ? ` (resets in ${duration(wait)})` : ""}`;
    })
    .join(", ");
}

const LOW_PERCENT = 30;
const VERY_LOW_PERCENT = 10;
const OLD_LIMITS_MS = 60 * 60_000;

/** What the lead must know about the limits of each AI, with rules only when one is low. */
export function limitsSection(opts: {
  claude: PlanLimits | null;
  /** Null when no worker can run on Gemini. */
  gemini: GeminiQuota[] | null;
  allGemini: boolean;
  economy: boolean;
  now?: number;
}): string[] {
  const now = opts.now ?? Date.now();
  const claude = claudeWindows(opts.claude, now);
  const gemini = opts.gemini && geminiWindows(opts.gemini, now);
  const age = opts.claude?.updatedAt ? now - Date.parse(opts.claude.updatedAt) : 0;
  const measured = claude.length > 0 && age > OLD_LIMITS_MS ? ` (measured ${duration(age)} ago)` : "";
  return [
    ``,
    `Limits left now:`,
    `- Claude: ${describeWindows(claude, now)}${measured}`,
    ...(gemini ? [`- Gemini: ${describeWindows(gemini, now)}`] : []),
    ...limitRules(
      lowest(claude)?.left ?? 100,
      gemini && (lowest(gemini)?.left ?? 100),
      opts.allGemini,
      opts.economy
    ),
  ];
}

/** An unknown limit counts as 100 here, so it never causes a rule. */
function limitRules(
  claude: number,
  gemini: number | null,
  allGemini: boolean,
  economy: boolean
): string[] {
  const claudeLow = claude < LOW_PERCENT;
  const geminiLow = gemini !== null && gemini < LOW_PERCENT;
  if (!claudeLow && !geminiLow) return [];

  const rules: string[] = [];
  if (gemini === null) {
    rules.push(
      `Claude is low: use fewer workers with small, simple tasks${economy ? ", and cheaper models" : ""}.`
    );
  } else if (allGemini) {
    if (gemini < VERY_LOW_PERCENT) {
      rules.push(`Gemini is almost used up: plan as few and as small tasks as possible.`);
    } else if (geminiLow) {
      rules.push(`Gemini is low: plan only small, simple tasks.`);
    }
  } else if (claude < VERY_LOW_PERCENT && gemini < VERY_LOW_PERCENT) {
    rules.push(
      `Both are almost used up: plan as few and as small tasks as possible, for the one with more left.`
    );
  } else {
    for (const [name, left] of [["Claude", claude], ["Gemini", gemini]] as const) {
      if (left < VERY_LOW_PERCENT) {
        rules.push(`${name} is almost used up: give it no task that the other AI can do.`);
      } else if (left < LOW_PERCENT) {
        rules.push(`${name} is low: give it only small, simple tasks.`);
      }
    }
    if (claude < gemini) rules.push(`Prefer Gemini for the workers.`);
  }
  if (claudeLow) {
    rules.push(`You and @verifier always run on Claude, so leave some of its limit for the verification.`);
  }
  rules.push(
    `What the user asked about the split or the team still wins, but mention the low limit in your summary.`
  );
  return [`The lowest limit of an AI decides how much work it gets:`, ...rules.map((r) => `- ${r}`)];
}

/** Counts what one CLI process spends. `resumed` is true when it continues a conversation. */
/** How many tokens the conversation had in this call to the model; 0 when the event does not say. */
export function contextTokensOf(evt: JsonObject): number {
  const { usage } = asObject(evt.message);
  if (evt.type !== "assistant" || !usage) return 0;
  const { input, output, cacheRead, cacheWrite } = fromApiUsage(usage);
  return input + output + cacheRead + cacheWrite;
}

export class UsageMeter {
  private readonly byMessage = new Map<string, TokenUsage>();
  private settled = NO_USAGE;
  private settledCost = 0;

  constructor(private readonly resumed: boolean) {}

  public observe(evt: JsonObject): void {
    if (evt.type === "rate_limit_event") {
      const windows = asObject(asObject(evt.rate_limit_info).unifiedWindows);
      updatePlanLimits(readWindow(windows.five_hour), readWindow(windows.seven_day));
    } else if (evt.type === "assistant") {
      // One line per content block, all repeating the usage of the same message.
      const message = asObject(evt.message);
      if (message.usage && typeof message.id === "string") {
        this.byMessage.set(message.id, fromApiUsage(message.usage));
      }
    } else if (evt.type === "result") {
      this.settle(evt);
    }
  }

  /**
   * `modelUsage` and `total_cost_usd` cover the whole conversation, including the
   * turns before a `--resume`, so adding them up would count those turns again.
   */
  private settle(evt: JsonObject): void {
    const models = Object.values(asObject(evt.model_usage_since_last_result)).map(asObject);
    if (models.length > 0) {
      for (const m of models) {
        this.settled = addUsage(this.settled, {
          input: count(m.inputTokens),
          output: count(m.outputTokens),
          cacheRead: count(m.cacheReadInputTokens),
          cacheWrite: count(m.cacheCreationInputTokens),
        });
        this.settledCost += count(m.costUSD);
      }
    } else {
      // Older CLI versions: the tokens of the turn, without subagents.
      this.settled = addUsage(
        this.settled,
        evt.usage ? fromApiUsage(evt.usage) : sum(this.byMessage.values())
      );
      if (!this.resumed) this.settledCost = count(evt.total_cost_usd ?? evt.cost_usd);
    }
    this.byMessage.clear();
  }

  /** While a turn runs, this includes the messages finished so far. */
  public get tokens(): TokenUsage {
    return addUsage(this.settled, sum(this.byMessage.values()));
  }

  public get costUsd(): number {
    return this.settledCost;
  }
}
