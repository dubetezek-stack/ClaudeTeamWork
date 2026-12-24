export function isGeminiModel(id: string | undefined): boolean {
  return /^gemini-/i.test(id ?? "");
}

/** Google's Orchestrator: its variants are the AI that leads, not effort levels. */
export function isOrchestrator(id: string | undefined): boolean {
  return /^gemini-pro-orchestrator(?:-|$)/i.test(id ?? "");
}

export interface GeminiModelGroup {
  name: string;
  /** `level` is the effort in the ID, and is empty for a model without one. */
  variants: Array<{ id: string; name: string; level: string }>;
}

const VARIANT_ORDER = ["low", "medium", "high", "xhigh", "max"];

/** Puts "Gemini Neon (Low)", "Gemini Neon (High)"... under one name, from low to high. */
export function groupGeminiModels(
  models: ReadonlyArray<{ id: string; label: string }>
): GeminiModelGroup[] {
  const groups = new Map<string, GeminiModelGroup>();
  for (const { id, label } of models) {
    const [, name, variant] = /^(.+?)\s*\(([^()]+)\)$/.exec(label) ?? [null, label, ""];
    const group = groups.get(name) ?? { name, variants: [] };
    const level = geminiLevel(id);
    group.variants.push({ id, name: EFFORT_NAMES[level] ?? variant, level });
    groups.set(name, group);
  }
  for (const group of groups.values()) {
    group.variants.sort((a, b) => VARIANT_ORDER.indexOf(a.level) - VARIANT_ORDER.indexOf(b.level));
  }
  return [...groups.values()];
}

/** "gemini-4-neon-high" -> "high". Empty when the ID has no effort. */
export function geminiLevel(id: string): string {
  const last = id.split("-").pop()!.toLowerCase();
  return VARIANT_ORDER.includes(last) ? last : "";
}

/** "gemini-4-neon-high" -> "Gemini 4 Neon" and "High", for places that show them apart. */
export function splitGeminiName(id: string): { name: string; effort: string } {
  const effort = EFFORT_NAMES[geminiLevel(id)] ?? "";
  const name = shortModelName(id);
  return { name: effort ? name.replace(/ \([^()]*\)$/, "") : name, effort };
}

/** "claude-opus-5-6" and "claude-3-opus-20240229" -> "opus". */
export function claudeFamily(id: string): string {
  return /^claude-(?:\d+-)*([a-z]+)/i.exec(id)?.[1].toLowerCase() ?? "";
}

/** "claude-opus-5-6-20261221" -> "Opus 5.6". Empty when the ID says nothing, as "default" does. */
export function shortModelName(id: string | undefined): string {
  const clean = (id ?? "").trim().replace(/\[[^\]]*\]$/, "");
  if (!clean || clean === "default" || clean === "pending") return "";
  const gemini = /^(?:.*[./])?gemini-(.+)$/i.exec(clean);
  if (gemini) return geminiName(gemini[1]);
  const match = /^(?:.*[./])?claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?=$|[-@:])/i.exec(clean);
  if (!match) return /^[a-z]+$/i.test(clean) ? capitalize(clean) : clean;
  return `${capitalize(match[1])} ${match[2]}${match[3] ? `.${match[3]}` : ""}`;
}

/**
 * The version of an agent's model. A waiting agent only has an alias such as "sonnet", so it
 * takes the version of the newest model of that family (`models` is sorted newest first).
 * What the CLI reports as active always wins.
 */
export function agentModelName(
  member: { model: string; activeModel?: string },
  models: ReadonlyArray<{ id: string }>
): string {
  const name = shortModelName(member.activeModel ?? member.model);
  if (!/^[a-z]+$/i.test(name)) return name;
  const family = new RegExp(`^claude-${name}-\\d`, "i");
  const newest = models.find((m) => family.test(m.id));
  return newest ? shortModelName(newest.id) : name;
}

/** "4-carbon-high" -> "Gemini 4 Carbon (High)". The effort is part of a Gemini model's name. */
function geminiName(rest: string): string {
  const orchestrator = /^pro-orchestrator(?:-(.+))?$/i.exec(rest);
  if (orchestrator) {
    const lead = orchestrator[1]?.split("-").map(capitalize).join(" ");
    return lead ? `Orchestrator (${lead})` : "Orchestrator";
  }
  const words = rest.split("-").filter(Boolean);
  const last = (words[words.length - 1] ?? "").toLowerCase();
  const effort = words.length > 1 ? EFFORT_NAMES[last] : undefined;
  if (effort) words.pop();
  const name = ["Gemini", ...words.map(capitalize)].join(" ");
  return effort ? `${name} (${effort})` : name;
}

/** Empty for a Gemini agent: its effort is already in the model name. */
export function memberEffortName(member: {
  provider?: string;
  model: string;
  activeModel?: string;
  effort?: string;
}): string {
  const gemini =
    member.provider === "gemini" || /^gemini-/i.test(member.activeModel ?? member.model);
  return gemini ? "" : effortName(member.effort);
}

const EFFORT_NAMES: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export function effortName(effort: string | undefined): string {
  return EFFORT_NAMES[effort ?? ""] ?? "Default effort";
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
