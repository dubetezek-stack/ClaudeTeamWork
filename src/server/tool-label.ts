const MAX_LABEL = 120;
const MAX_COMMAND = 300;

/** Fields that say what a call does when it has no command, best first. */
const DETAIL_FIELDS = [
  "file_path", "filePath", "path", "pattern", "query", "url", "skill", "description",
];

function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/**
 * One line that says what a tool call does, such as "Bash: Run the tests".
 * `command` is set only when the label shows a description in its place.
 */
export function describeToolCall(
  toolName: string,
  toolInput: Record<string, unknown>
): { label: string; command?: string } {
  const command = oneLine(toolInput.command);
  const description = oneLine(toolInput.description).slice(0, MAX_LABEL);
  if (command) {
    return description
      ? { label: `${toolName}: ${description}`, command: command.slice(0, MAX_COMMAND) }
      : { label: `${toolName}: ${command.slice(0, MAX_LABEL)}` };
  }
  const detail = DETAIL_FIELDS.map((field) => oneLine(toolInput[field])).find(Boolean);
  return { label: detail ? `${toolName}: ${detail}` : toolName };
}

export function summarizeToolCall(toolName: string, toolInput: Record<string, unknown>): string {
  return describeToolCall(toolName, toolInput).label;
}
