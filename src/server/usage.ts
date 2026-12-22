/** Token counts and plan limits, read from the CLI's stream-json events. */
import fs from "node:fs";
import path from "node:path";
import type { PlanLimits, PlanWindow, TokenUsage } from "./types";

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

/** Loads the limits of the last session and keeps them up to date in `dir`. */
export function initPlanLimits(dir: string): void {
  planLimitsFile = path.join(dir, "plan-limits.json");
  try {
    const saved = asObject(JSON.parse(fs.readFileSync(planLimitsFile, "utf8")));
    const fiveHour = readSavedWindow(saved.fiveHour);
    const sevenDay = readSavedWindow(saved.sevenDay);
    if (!fiveHour && !sevenDay) return;
    const updatedAt = typeof saved.updatedAt === "string" ? saved.updatedAt : undefined;
    planLimits = { fiveHour, sevenDay, updatedAt };
  } catch {
    // nothing saved yet, or not readable
  }
}

function updatePlanLimits(fiveHour?: PlanWindow, sevenDay?: PlanWindow): void {
  if (!fiveHour && !sevenDay) return;
  planLimits = {
    fiveHour: fiveHour ?? planLimits?.fiveHour,
    sevenDay: sevenDay ?? planLimits?.sevenDay,
    updatedAt: new Date().toISOString(),
  };
  if (!planLimitsFile) return;
  try {
    fs.writeFileSync(planLimitsFile, JSON.stringify(planLimits), "utf8");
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

/** Counts what one CLI process spends. `resumed` is true when it continues a conversation. */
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
