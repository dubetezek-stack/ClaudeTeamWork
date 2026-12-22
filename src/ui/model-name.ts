/** "claude-opus-5-6-20261221" -> "Opus 5.6". Empty when the ID says nothing, as "default" does. */
export function shortModelName(id: string | undefined): string {
  const clean = (id ?? "").trim().replace(/\[[^\]]*\]$/, "");
  if (!clean || clean === "default" || clean === "pending") return "";
  const match = /^(?:.*[./])?claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?=$|[-@:])/i.exec(clean);
  if (!match) return /^[a-z]+$/i.test(clean) ? capitalize(clean) : clean;
  return `${capitalize(match[1])} ${match[2]}${match[3] ? `.${match[3]}` : ""}`;
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
