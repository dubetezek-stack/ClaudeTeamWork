/* Text for token counts and plan limits. */
import type { PlanLimits, PlanWindow, TokenUsage } from "./types";

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 999_500) return `${(count / 1000).toFixed(count < 9950 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function sumUsage(parts: Array<TokenUsage | undefined>): TokenUsage | undefined {
  const known = parts.filter((p): p is TokenUsage => p !== undefined);
  if (known.length === 0) return undefined;
  return known.reduce((a, b) => ({
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }));
}

export function totalTokens(usage: TokenUsage): number {
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** For example "44k tokens (30k from cache) · ≈ $0.02". Empty when nothing is known. */
export function describeUsage(usage?: TokenUsage, costUsd?: number): string {
  const parts: string[] = [];
  if (usage && totalTokens(usage) > 0) {
    const cached = usage.cacheRead > 0 ? ` (${formatTokens(usage.cacheRead)} from cache)` : "";
    parts.push(`${formatTokens(totalTokens(usage))} tokens${cached}`);
  }
  if (costUsd) parts.push(`≈ $${costUsd.toFixed(costUsd < 0.1 ? 3 : 2)}`);
  return parts.join(" · ");
}

export function usageTooltip(usage?: TokenUsage): string {
  const lines = usage
    ? [
        `New input: ${formatTokens(usage.input)}`,
        `Saved to cache: ${formatTokens(usage.cacheWrite)}`,
        `Read from cache (much cheaper): ${formatTokens(usage.cacheRead)}`,
        `Written by Claude: ${formatTokens(usage.output)}`,
      ]
    : [];
  lines.push("The dollar value is the API price. With a Claude plan it counts toward your limit instead.");
  return lines.join("\n");
}

export function hasReset(window: PlanWindow): boolean {
  return Boolean(window.resetsAt && Date.parse(window.resetsAt) <= Date.now());
}

export function percentLeft(window: PlanWindow): number {
  return Math.round(Math.min(100, Math.max(0, 100 - window.usedPercent)));
}

/** "Tue 14:30"; empty for a date that cannot be read. */
export function formatWhen(iso: string | undefined): string {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** The button in the header: what is left in the windows that have not reset. */
export function describePlan(limits?: PlanLimits): { text: string; tooltip: string; low: boolean } {
  const windows: Array<[string, string, PlanWindow | undefined]> = [
    ["5h", "5-hour limit", limits?.fiveHour],
    ["7d", "Weekly limit", limits?.sevenDay],
  ];
  const text: string[] = [];
  const tooltip = ["Left in your Claude plan, as of the last message"];
  let low = false;
  for (const [short, long, window] of windows) {
    if (!window || hasReset(window)) continue;
    const left = percentLeft(window);
    text.push(`${short} ${left}% left`);
    const when = formatWhen(window.resetsAt);
    tooltip.push(`${long}: ${left}% left${when ? `, resets ${when}` : ""}`);
    if (left <= 20) low = true;
  }
  return text.length > 0
    ? { text: text.join(" · "), tooltip: tooltip.join("\n"), low }
    : { text: "Quota", tooltip: "How much of your plans is left", low: false };
}
