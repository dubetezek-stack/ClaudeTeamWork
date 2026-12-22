/** "claude-opus-5-6-20261221" -> "Opus 5.6". Empty when the ID says nothing, as "default" does. */
export function shortModelName(id: string | undefined): string {
  const clean = (id ?? "").trim().replace(/\[[^\]]*\]$/, "");
  if (!clean || clean === "default" || clean === "pending") return "";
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
