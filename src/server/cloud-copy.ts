/**
 * Saves a cloud conversation where Claude Code keeps the ones of this computer, in the format its
 * own extension uses, so that it can be read and continued like any other.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findCloudOrigins, projectFolderFor } from "./claude-history";
import { asObject, asText, readCloudTranscript, type CloudSession, type JsonObject } from "./cloud-sessions";

const SAVED_BY = "claude-teamwork";

export interface CloudCopy {
  claudeSessionId: string;
  /** False when the conversation was already on this computer. */
  copied: boolean;
}

/** The lines of the copy, or null when there is no message to show. */
export function buildCopy(
  entries: JsonObject[],
  cloud: Pick<CloudSession, "id" | "title" | "branch">,
  target: { sessionId: string; cwd: string; savedAt: string }
): string | null {
  const { sessionId, cwd, savedAt } = target;
  const messages: JsonObject[] = [];
  const seen = new Set<string>();
  let parentUuid: string | null = null;
  for (const entry of entries) {
    const message = asObject(entry.message);
    if ((entry.type !== "user" && entry.type !== "assistant") || !message || entry.isSidechain) continue;
    if (entry.parent_tool_use_id || entry.parentToolUseId) continue; // a subagent's
    const uuid = asText(entry.uuid) || randomUUID();
    if (seen.has(uuid)) continue;
    seen.add(uuid);
    const time = Date.parse(asText(entry.timestamp));
    messages.push({
      parentUuid,
      isSidechain: false,
      userType: "unknown",
      cwd,
      sessionId,
      version: "1.0",
      type: entry.type,
      message: { role: entry.type, ...message },
      ...(entry.type === "assistant" && entry.requestId ? { requestId: entry.requestId } : {}),
      ...(entry.isMeta ? { isMeta: true } : {}),
      ...(entry.isCompactSummary ? { isCompactSummary: true } : {}),
      uuid,
      timestamp: Number.isNaN(time) ? savedAt : new Date(time).toISOString(),
      remoteSourced: true,
    });
    parentUuid = uuid;
  }
  if (messages.length === 0) return null;

  const origin = {
    type: "teleported-from",
    sessionId,
    remoteSessionId: cloud.id,
    ...(cloud.branch ? { branch: cloud.branch } : {}),
    messageCount: messages.length,
    savedAt,
    savedBy: SAVED_BY,
  };
  const lines = [origin, ...messages, { type: "ai-title", sessionId, aiTitle: cloud.title }, origin];
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

const opening = new Map<string, Promise<CloudCopy | null>>();

/**
 * The conversation on this computer: the original, the copy made before, or a new copy. Null when
 * it is only on claude.ai, as Remote Control keeps the history on the computer where it started.
 */
export function bringCloudSession(workspacePath: string, cloud: CloudSession): Promise<CloudCopy | null> {
  const key = `${workspacePath}\n${cloud.id}`;
  let pending = opening.get(key);
  if (!pending) {
    pending = bring(workspacePath, cloud).finally(() => opening.delete(key));
    opening.set(key, pending);
  }
  return pending;
}

async function bring(workspacePath: string, cloud: CloudSession): Promise<CloudCopy | null> {
  const found = await findCloudOrigins(workspacePath, cloud.id);
  if (found.original) return { claudeSessionId: found.original, copied: false };
  const { copy } = found;
  if (copy && cloud.updatedAt && Date.parse(copy.savedAt) >= Date.parse(cloud.updatedAt)) {
    return { claudeSessionId: copy.claudeSessionId, copied: false };
  }

  const savedAt = new Date().toISOString();
  const entries = await readCloudTranscript(cloud.id);
  const { dir, cwd } = await projectFolderFor(workspacePath);
  // A copy that was continued here keeps what was said; one that was not is only brought up to date
  const again = copy && copy.untouched && copy.savedBy === SAVED_BY && path.dirname(copy.filePath) === dir;
  const sessionId = again ? copy.claudeSessionId : randomUUID();
  const text = buildCopy(entries, cloud, { sessionId, cwd, savedAt });
  if (text === null) {
    if (cloud.remoteControl) return null;
    throw new Error("This cloud session has no messages yet.");
  }

  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${sessionId}.jsonl`);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await fs.promises.rename(temporary, file);
  } catch (err) {
    await fs.promises.rm(temporary, { force: true });
    throw err;
  }
  return { claudeSessionId: sessionId, copied: true };
}
