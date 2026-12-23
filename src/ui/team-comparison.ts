/* Estimate: what a finished team run would have spent as one conversation with the lead's model. */
import { agentModelName, isGeminiModel, memberEffortName } from "./model-name";
import { teamSpending } from "./team-view";
import type { TeamMember, TeamRunSummary, TokenUsage } from "./types";
import { formatTokens, sumUsage, totalTokens } from "./usage-view";

/** Starting context (system prompt, tools, project notes) that every agent pays for again. */
const BASE_CONTEXT = 20_000;
/** Context one conversation keeps before it is compacted. */
const CONTEXT_CAP = 150_000;
/** A smaller difference than this is not worth a claim. */
const SAME_BELOW = 0.05;

export interface ComparisonSide {
  tokens: number;
  costUsd?: number;
}

export interface TeamComparison {
  team: ComparisonSide;
  single: ComparisonSide;
}

export function usesGemini(member: TeamMember): boolean {
  return member.provider === "gemini" || isGeminiModel(member.activeModel ?? member.model);
}

export function hasUsage(member: TeamMember): member is TeamMember & { usage: TokenUsage } {
  return member.usage !== undefined && totalTokens(member.usage) > 0;
}

/** Price relative to one new input token, the same ratios for every Claude model. */
function priceWeight(usage: TokenUsage): number {
  return usage.input + 1.25 * usage.cacheWrite + 0.1 * usage.cacheRead + 5 * usage.output;
}

export function compareWithSingleModel(
  run: TeamRunSummary,
  members: TeamMember[]
): TeamComparison | null {
  const known = members.filter(hasUsage);
  const lead = known.find((m) => m.role === "lead");
  const others = known.filter((m) => m.role !== "lead");
  if (!lead || others.length === 0) return null;

  let earlier = 0;
  const steps = [lead, ...others].map((member): TokenUsage => {
    const { input, output, cacheRead, cacheWrite } = member.usage;
    const context = input + cacheWrite;
    // The context grows evenly, so each step reads half of the final one on average
    const stepCount = context > 0 ? (2 * cacheRead) / context : 0;
    const carried = Math.min(earlier, Math.max(0, CONTEXT_CAP - context));
    earlier += Math.max(0, context - BASE_CONTEXT);

    const saved = member === lead ? 0 : Math.min(BASE_CONTEXT, context);
    const savedWrite = Math.min(saved, cacheWrite);
    return {
      input: input - (saved - savedWrite),
      output,
      cacheRead: Math.round(cacheRead + stepCount * carried),
      cacheWrite: cacheWrite - savedWrite,
    };
  });

  const spent = teamSpending(run, members);
  const singleUsage = sumUsage([run.pastUsage, ...steps]);
  if (!spent.usage || !singleUsage) return null;

  const team: ComparisonSide = { tokens: totalTokens(spent.usage) };
  const single: ComparisonSide = { tokens: totalTokens(singleUsage) };
  // A lowered lead's totals mix two models, so the rate comes from its planning alone
  const rated = run.leadPlan ? { ...lead, ...run.leadPlan } : lead;
  if (rated.costUsd && hasUsage(rated) && !usesGemini(rated)) {
    team.costUsd = spent.costUsd;
    single.costUsd = (rated.costUsd / priceWeight(rated.usage)) * priceWeight(singleUsage);
  }
  return { team, single };
}

/** The current prompt only: the members' usage, without what earlier requests spent. */
export function compareCurrentPrompt(
  run: TeamRunSummary,
  members: TeamMember[]
): TeamComparison | null {
  return compareWithSingleModel({ ...run, pastUsage: undefined, pastCostUsd: undefined }, members);
}

/** The lead with the model the user selected, also when a cheaper one did the task. */
export function selectedLead(run: TeamRunSummary, lead: TeamMember): TeamMember {
  if (!run.leadPlan) return lead;
  const { model, activeModel, effort } = run.leadPlan;
  return { ...lead, model, activeModel, effort };
}

/** The lead's model with its effort, for example "Opus 5.6 Medium". */
export function leadModelName(
  lead: TeamMember,
  models: ReadonlyArray<{ id: string }>
): string {
  // A Gemini model's name already has the effort, so the label is empty there
  return [agentModelName(lead, models), memberEffortName(lead)].filter(Boolean).join(" ");
}

export function formatPrice(cost = 0): string {
  return `≈ $${cost.toFixed(cost < 0.1 ? 3 : 2)}`;
}

/**
 * The line for a prompt the lead did by itself; null when others spent tokens too.
 * `doneBy` is the cheaper model that did the task after `model` planned it.
 */
export function leadOnlySummary(
  members: TeamMember[],
  model: string,
  doneBy?: string
): string | null {
  const [lead, ...others] = members.filter(hasUsage);
  if (!lead || lead.role !== "lead" || others.length > 0) return null;
  const price = lead.costUsd && !usesGemini(lead) ? ` · ${formatPrice(lead.costUsd)}` : "";
  const by = doneBy ? `planned by ${model}, done by ${doneBy}` : `done by ${model} alone`;
  return `This prompt: ${formatTokens(totalTokens(lead.usage))} tokens${price}, ${by}`;
}

/** For example "35% fewer", "12% more" or "about the same". */
export function describeDifference(team: number, single: number, lower: "fewer" | "less"): string {
  const change = single > 0 ? team / single - 1 : 0;
  if (Math.abs(change) < SAME_BELOW) return "about the same";
  return `${Math.round(Math.abs(change) * 100)}% ${change < 0 ? lower : "more"}`;
}

export function comparisonSummary({ team, single }: TeamComparison, model: string): string {
  const difference = describeDifference(team.tokens, single.tokens, "fewer");
  return difference === "about the same"
    ? `This prompt: about the same tokens as ${model} alone`
    : `This prompt: ${difference} tokens than ${model} alone`;
}
