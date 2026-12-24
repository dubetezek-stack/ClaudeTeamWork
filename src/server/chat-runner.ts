import { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { ApprovalDesk, approvalArgs, asksUser, userMessageLine } from "./approvals";
import type { NativeSessionData } from "./claude-history";
import { loadNativeSession } from "./claude-history";
import { judgePrompt, startJudge } from "./auto-model";
import { canChoose, chatCeiling, chatFloor, chatOptions, choiceForMessage, contextArgs, loweredFrom, type ModelChoice, leanArgs, modeArgs, modelArgs } from "./economy";
import { AGY_ENV, geminiArgs, GeminiTurnReader, locateAgyBinary } from "./gemini";
import { keepAwake } from "./keep-awake";
import {
  ensurePrivateDir,
  INSTALL_COMMANDS,
  isWindows,
  killProcessTree,
  locateClaudeBinary,
  preparePrivateDataDir,
  resolveValidWorkingDirectory,
  spawnClaudeProcess,
  writePrivateFile,
} from "./platform";
import { RemoteLink } from "./remote-link";
import { summarizeToolCall } from "./tool-label";
import { addUsage, contextTokensOf, latestPlanLimits, UsageMeter } from "./usage";
import {
  allowedToolsForMode,
  availableToolsForMode,
  isGeminiModel,
  type AgentTurnOutput,
  type ApprovalDecision,
  type ApprovalRequest,
  type ChatAttachment,
  type ChatItem,
  type ChatSessionRecord,
  type ChatSessionSummary,
  type ContextWindow,
  type EffortSetting,
  type PermissionMode,
  type PlanLimits,
  type TokenUsage,
} from "./types";

const PERMISSION_MODES: PermissionMode[] = ["plan", "edit", "auto", "full"];

/** For modes read from disk: allowedToolsForMode gives an unknown one all the tools. */
export function savedPermissionMode(value: unknown): PermissionMode {
  return PERMISSION_MODES.find((mode) => mode === value) ?? "edit";
}

/**
 * `--allowedTools` only adds to the rules saved in Claude Code, which may allow edits
 * or commands. Denied tools win over those, so an agent that only reads stays that way.
 */
export function readOnlyArgs(allowedTools: string): string[] {
  return /\b(?:Edit|Write|Bash)\b/.test(allowedTools)
    ? []
    : ["--disallowedTools", "Edit,Write,NotebookEdit,Bash"];
}

/** `-p` takes no value, so the CLI would read a prompt that starts with "-" as an option. */
export function promptArg(prompt: string): string {
  return prompt.startsWith("-") ? ` ${prompt}` : prompt;
}

/**
 * Generates a clean unified diff preview (`--- a/...`, `+++ b/...`, `-` / `+` lines)
 * for Edit, MultiEdit, and Write tool_use cards.
 */
export function buildToolDiffPreview(
  toolName: string,
  toolInput: Record<string, unknown>,
  workspacePath: string
): { filePath?: string; diff?: string } {
  const rawPath =
    (typeof toolInput.file_path === "string" && toolInput.file_path) ||
    (typeof toolInput.filePath === "string" && toolInput.filePath) ||
    (typeof toolInput.path === "string" && toolInput.path) ||
    (typeof toolInput.notebook_path === "string" && toolInput.notebook_path) ||
    undefined;

  const absPath = rawPath
    ? path.isAbsolute(rawPath)
      ? rawPath
      : path.resolve(workspacePath, rawPath)
    : undefined;

  const displayRel = absPath
    ? path.relative(workspacePath, absPath).startsWith("..")
      ? absPath
      : path.relative(workspacePath, absPath) || path.basename(absPath)
    : rawPath || "file";

  const normLabel = displayRel.replace(/\\/g, "/");
  const lowerTool = toolName.toLowerCase();

  if (lowerTool === "edit" || lowerTool === "str_replace_editor") {
    const oldStr =
      typeof toolInput.old_string === "string"
        ? toolInput.old_string
        : typeof toolInput.oldString === "string"
          ? toolInput.oldString
          : typeof toolInput.old_str === "string"
            ? toolInput.old_str
            : null;
    const newStr =
      typeof toolInput.new_string === "string"
        ? toolInput.new_string
        : typeof toolInput.newString === "string"
          ? toolInput.newString
          : typeof toolInput.new_str === "string"
            ? toolInput.new_str
            : null;

    if (oldStr !== null || newStr !== null) {
      const diff = formatUnifiedHunk(normLabel, oldStr ?? "", newStr ?? "");
      return { filePath: absPath, diff };
    }
  }

  if (lowerTool === "multiedit" && Array.isArray(toolInput.edits)) {
    const hunks: string[] = [`--- a/${normLabel}`, `+++ b/${normLabel}`];
    for (const edit of toolInput.edits) {
      if (edit && typeof edit === "object") {
        const e = edit as Record<string, unknown>;
        const o = typeof e.old_string === "string" ? e.old_string : "";
        const n = typeof e.new_string === "string" ? e.new_string : "";
        hunks.push(...formatHunkBody(o, n));
      }
    }
    return { filePath: absPath, diff: hunks.join("\n") };
  }

  if (lowerTool === "write" || lowerTool === "create_file") {
    const content =
      typeof toolInput.content === "string"
        ? toolInput.content
        : typeof toolInput.file_text === "string"
          ? toolInput.file_text
          : null;
    if (content !== null) {
      let existing = "";
      let existed = false;
      if (absPath) {
        try {
          if (fs.existsSync(absPath) && fs.statSync(absPath).size <= 120_000) {
            existing = fs.readFileSync(absPath, "utf8");
            existed = true;
          }
        } catch {
          // ignore
        }
      }
      const newLines = content.split(/\r?\n/);
      const maxPreviewLines = 80;
      const slicedNew = newLines.slice(0, maxPreviewLines);
      if (!existed) {
        const lines = [
          "--- /dev/null",
          `+++ b/${normLabel}`,
          `@@ -0,0 +1,${slicedNew.length} @@`,
          ...slicedNew.map((l) => `+${l}`),
        ];
        if (newLines.length > maxPreviewLines) {
          lines.push(`+... (${newLines.length - maxPreviewLines} more lines)`);
        }
        return { filePath: absPath, diff: lines.join("\n") };
      }
      return {
        filePath: absPath,
        diff: formatUnifiedHunk(normLabel, existing, content, maxPreviewLines),
      };
    }
  }

  return { filePath: absPath };
}

function formatHunkBody(
  oldStr: string,
  newStr: string,
  maxLines = 80
): string[] {
  const oldLines = oldStr ? oldStr.split(/\r?\n/) : [];
  const newLines = newStr ? newStr.split(/\r?\n/) : [];
  const shownOld = oldLines.slice(0, maxLines);
  const shownNew = newLines.slice(0, maxLines);
  const body: string[] = [
    `@@ -1,${shownOld.length} +1,${shownNew.length} @@`,
    ...shownOld.map((l) => `-${l}`),
    ...shownNew.map((l) => `+${l}`),
  ];
  if (oldLines.length > maxLines || newLines.length > maxLines) {
    body.push(" ... (diff truncated for preview)");
  }
  return body;
}

function formatUnifiedHunk(
  label: string,
  oldStr: string,
  newStr: string,
  maxLines = 80
): string {
  return [`--- a/${label}`, `+++ b/${label}`, ...formatHunkBody(oldStr, newStr, maxLines)].join(
    "\n"
  );
}

/** Placeholder for binary parts, whose base64 data must not end up in the chat. */
function binaryPartLabel(part: unknown): string | null {
  const type = part && typeof part === "object" ? (part as { type?: unknown }).type : null;
  return type === "image" || type === "document" ? `[${type}]` : null;
}

export function extractToolResultOutput(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        const label = binaryPartLabel(part);
        if (label) return label;
        if (part && typeof part === "object") {
          const obj = part as Record<string, unknown>;
          if (typeof obj.text === "string") return obj.text;
          if (typeof obj.content === "string") return obj.content;
        }
        return JSON.stringify(part);
      })
      .join("\n");
  }
  if (content && typeof content === "object") {
    const label = binaryPartLabel(content);
    if (label) return label;
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.stdout === "string") {
      return obj.stderr ? `${obj.stdout}\n${String(obj.stderr)}` : obj.stdout;
    }
    return JSON.stringify(content, null, 2);
  }
  return content === undefined || content === null ? "" : String(content);
}

export function toSessionSummary(rec: ChatSessionRecord): ChatSessionSummary {
  return {
    id: rec.id,
    title: rec.title,
    claudeSessionId: rec.claudeSessionId ?? null,
    model: rec.model,
    permissionMode: rec.permissionMode,
    workspacePath: rec.workspacePath,
    status: rec.status,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    totalCostUsd: rec.totalCostUsd,
    usage: rec.usage,
    lastError: rec.lastError,
    itemCount: rec.items.length,
    origin: rec.origin ?? "panel",
    canResume:
      (rec.status === "stopped" || rec.status === "error") && lastUserMessage(rec) !== undefined,
    interrupted: rec.interrupted,
    remoteUrl: rec.remoteUrl,
    pick: rec.pick,
    ran: rec.ran,
    choosing: rec.choosing,
  };
}

function lastUserMessage(rec: ChatSessionRecord): ChatItem | undefined {
  return rec.items.filter((item) => item.role === "user" && item.kind === "text").pop();
}

export interface AttachmentInput {
  name: string;
  mediaType: string;
  /** Base64 content; a leading `data:...,` prefix is accepted and removed. */
  data: string;
  size?: number;
  previewDataUrl?: string;
}

export interface SendChatInput {
  sessionId?: string;
  prompt: string;
  model?: string;
  permissionMode?: PermissionMode;
  workspacePath?: string;
  attachments?: AttachmentInput[];
}

type ContentBlock = Record<string, unknown>;

/** What a chat takes from the settings. */
export interface ChatDefaults {
  model: string;
  permissionMode: PermissionMode;
  effort?: EffortSetting;
  contextWindow?: ContextWindow;
  economy?: boolean;
  /** Shows the chat in Remote Control, from where it can go on after the answer. */
  remoteControl?: boolean;
  workspacePath: string;
  anthropicApiKey?: string;
}

interface TurnOptions {
  effort: EffortSetting;
  economy: boolean;
  contextWindow?: ContextWindow;
  configuredApiKey?: string;
  remoteControl: boolean;
}

/** A CLI in Remote Control. It stays open between turns, while the chat counts as idle. */
interface LiveProcess {
  child: ChildProcess;
  /** The settings it was started with. A message with others needs a new process. */
  key: string;
  /** False once it has to end after its answer. */
  keep: boolean;
  send(prompt: string, attachmentBlocks: ContentBlock[]): void;
}

const SAVE_INTERVAL_MS = 2_000;
/** A CLI that does not know Remote Control may never answer the request. */
const REMOTE_LINK_TIMEOUT_MS = 30_000;

const CONTINUE_PROMPT =
  "Your last answer was interrupted. Continue exactly where you stopped. First check what is already done, and do not repeat it.";

function messageContent(prompt: string, attachmentBlocks: ContentBlock[]): string | ContentBlock[] {
  if (attachmentBlocks.length === 0) return prompt;
  return prompt ? [...attachmentBlocks, { type: "text", text: prompt }] : attachmentBlocks;
}

/** What the user wrote in a `user` event, without tool results and what the CLI adds itself. */
function typedText(evt: Record<string, unknown>): string {
  if (evt.type !== "user" || evt.isSynthetic === true || evt.parent_tool_use_id) return "";
  const content = (evt.message as { content?: unknown } | undefined)?.content;
  const text = (Array.isArray(content) ? content : [{ type: "text", text: content }])
    .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
  return /^(?:<(?:task-notification|local-command|command-|system-reminder)|\[Request interrupted)/.test(text)
    ? ""
    : text;
}

export interface PreparedAttachment {
  meta: ChatAttachment;
  /** The decoded file content. */
  bytes: Buffer;
  block: ContentBlock;
}

const KB = 1024;
const MB = 1024 * KB;
const MAX_ATTACHMENTS = 10;
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * MB;
const MAX_PREVIEW_CHARS = 60_000;
const MAX_ATTACHMENT_BYTES: Record<ChatAttachment["kind"], number> = {
  image: 5 * MB,
  pdf: 20 * MB,
  text: 512 * KB,
};
const IMAGE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function formatLimit(bytes: number): string {
  return bytes >= MB ? `${bytes / MB} MB` : `${bytes / KB} KB`;
}

function decodeUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Validates the files sent with a message and builds their API content blocks. */
export function prepareAttachments(inputs: AttachmentInput[]): PreparedAttachment[] {
  if (inputs.length > MAX_ATTACHMENTS) {
    throw new Error(
      `Too many attachments: ${inputs.length}. You can send up to ${MAX_ATTACHMENTS} per message.`
    );
  }

  let totalBytes = 0;
  return inputs.map((input) => {
    const name = input.name.replace(/\s+/g, " ").trim().slice(0, 200) || "attachment";
    let mediaType = input.mediaType.split(";")[0].trim().toLowerCase();
    if (mediaType === "image/jpg") mediaType = "image/jpeg";

    const data = input.data.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
      throw new Error(`"${name}" could not be read: its content is not valid base64.`);
    }
    const bytes = Buffer.from(data, "base64");

    const kind: ChatAttachment["kind"] = IMAGE_MEDIA_TYPES.has(mediaType)
      ? "image"
      : mediaType === "application/pdf"
        ? "pdf"
        : "text";

    // Browsers mislabel source files (.ts is reported as video/mp2t), so apart from
    // other image formats the content decides whether a file is text.
    let text: string | null = null;
    if (kind === "text") {
      const unsupportedImage = mediaType.startsWith("image/") && !mediaType.endsWith("+xml");
      if (!unsupportedImage && !bytes.includes(0)) {
        text = decodeUtf8(bytes);
        if (text === null && mediaType.startsWith("text/")) {
          text = new TextDecoder("windows-1252").decode(bytes);
        }
      }
      if (text === null) {
        throw new Error(
          `"${name}" is not a supported file type. Attach PNG, JPEG, GIF or WebP images, PDFs, or text files.`
        );
      }
    } else if (bytes.length === 0) {
      throw new Error(`"${name}" is empty.`);
    }

    const limit = MAX_ATTACHMENT_BYTES[kind];
    if (bytes.length > limit) {
      const label = { image: "images", pdf: "PDFs", text: "text files" }[kind];
      throw new Error(`"${name}" is too large. The limit for ${label} is ${formatLimit(limit)}.`);
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new Error(
        `The attachments are too large together. The limit is ${formatLimit(MAX_TOTAL_ATTACHMENT_BYTES)} per message.`
      );
    }

    const meta: ChatAttachment = {
      id: `att_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
      name,
      mediaType: mediaType || "text/plain",
      size: bytes.length,
      kind,
    };
    const preview = input.previewDataUrl;
    if (preview?.startsWith("data:image/") && preview.length <= MAX_PREVIEW_CHARS) {
      meta.previewDataUrl = preview;
    }

    if (kind === "text") {
      return { meta, bytes, block: { type: "text", text: `Attached file: ${name}\n\n${text}` } };
    }
    const source = { type: "base64", media_type: mediaType, data: bytes.toString("base64") };
    return {
      meta,
      bytes,
      block:
        kind === "image"
          ? { type: "image", source }
          : { type: "document", source, title: name },
    };
  });
}

/** A file name that cannot leave its folder, with the extension kept. */
function safeFileName(name: string): string {
  const base = path.posix.basename(name.replace(/\\/g, "/")).replace(/[^\p{L}\p{N}._-]/gu, "_");
  const ext = path.posix.extname(base).slice(0, 12);
  return `${base.slice(0, base.length - path.posix.extname(base).length).slice(0, 48)}${ext}`;
}

/** Writes attachments as files, for the agents that read them from the disk. */
export function writeAttachments(dir: string, prepared: PreparedAttachment[]) {
  ensurePrivateDir(path.dirname(dir));
  ensurePrivateDir(dir);
  return prepared.map(({ meta, bytes }) => {
    const file = path.join(dir, `${crypto.randomUUID().slice(0, 8)}-${safeFileName(meta.name)}`);
    writePrivateFile(file, bytes);
    return { name: meta.name, path: file };
  });
}

/** Also has to fit in the command line, which is short on Windows. */
const MAX_HANDOFF_CHARS = 16_000;

/** What was said since item `seen`, for a CLI that joins a chat the other one was answering. */
function handoffText(items: ChatItem[], seen: number): string {
  const said = items
    .filter((i) => i.seq > seen && i.kind === "text" && i.text)
    .map((i) => `${i.role === "user" ? "User" : "Assistant"}: ${i.text}`)
    .join("\n\n");
  if (!said) return "";
  return [
    "Earlier messages of this conversation, answered by another assistant (for context only):",
    said.length > MAX_HANDOFF_CHARS ? `[...]${said.slice(-MAX_HANDOFF_CHARS)}` : said,
    "New message from the user:\n",
  ].join("\n\n");
}

/** Sorts by time and keeps the latest copy of each text, for the recall of old prompts. */
export function latestPrompts(prompts: { at: string; text: string }[]): string[] {
  const unique = new Set<string>();
  for (const { text } of [...prompts].sort((a, b) => a.at.localeCompare(b.at))) {
    if (!text.trim() || text.length > 8000) continue;
    unique.delete(text);
    unique.add(text);
  }
  return [...unique].slice(-30);
}

export class ChatSessionManager {
  private readonly attachmentsDir: string;
  private readonly sessionsFilePath: string;
  private sessions = new Map<string, ChatSessionRecord>();
  private activeProcs = new Map<string, ChildProcess>();
  /** What each process waits for the user to allow. */
  private desks = new WeakMap<ChildProcess, ApprovalDesk>();
  /** The Remote Control processes; those not in `activeProcs` wait for a message. */
  private live = new Map<string, LiveProcess>();
  /** Releases the computer to sleep, one per running turn. */
  private awake = new Map<string, () => void>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    preparePrivateDataDir(dataDir);
    this.sessionsFilePath = path.join(dataDir, "sessions.json");
    this.attachmentsDir = path.resolve(dataDir, "chat-attachments");
    if (fs.existsSync(this.attachmentsDir)) ensurePrivateDir(this.attachmentsDir);
    this.loadSessions();
    this.removeOldAttachments();
  }

  public recentPrompts(): string[] {
    return latestPrompts(
      [...this.sessions.values()].flatMap((session) =>
        session.items
          .filter((item) => item.role === "user" && item.kind === "text")
          .map((item) => ({ at: item.timestamp, text: item.text ?? "" }))
      )
    );
  }

  private attachmentsDirOf(sessionId: string): string {
    return path.join(this.attachmentsDir, sessionId.replace(/[^\w-]/g, "_"));
  }

  /** Deletes the files of chats that are no longer saved. */
  private removeOldAttachments(): void {
    try {
      const kept = new Set([...this.sessions.keys()].map((id) => this.attachmentsDirOf(id)));
      for (const name of fs.readdirSync(this.attachmentsDir)) {
        const dir = path.join(this.attachmentsDir, name);
        if (!kept.has(dir)) fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // nothing was attached yet, or a folder is in use
    }
  }

  private loadSessions(): void {
    try {
      if (!fs.existsSync(this.sessionsFilePath)) return;
      const raw = fs.readFileSync(this.sessionsFilePath, "utf8");
      const parsed = JSON.parse(raw) as ChatSessionRecord[];
      if (!Array.isArray(parsed)) return;
      for (const rec of parsed) {
        if (!rec || typeof rec.id !== "string" || !rec.id) continue;
        rec.permissionMode = savedPermissionMode(rec.permissionMode);
        // Reset stale "running" status from previous server lifecycle
        if (rec.status === "running") {
          rec.status = "stopped";
          rec.interrupted = true;
        }
        rec.remoteUrl = undefined;
        rec.liveText = undefined;
        rec.liveThinking = undefined;
        rec.liveTool = undefined;
        rec.choosing = undefined;
        if (!Array.isArray(rec.items)) rec.items = [];
        this.sessions.set(rec.id, rec);
      }
    } catch {
      // start fresh if corrupted
    }
  }

  /** Saves now, with what is being written, before the server ends. */
  public flush(): void {
    this.saveSessions();
  }

  /** Saves while a turn runs, but not at each of its many steps. */
  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveSessions(), SAVE_INTERVAL_MS);
    this.saveTimer.unref();
  }

  private saveSessions(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      const list = Array.from(this.sessions.values())
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .slice(0, 60)
        .map((s) => ({
          ...s,
          // After a crash this is all that is left of the text being written
          items: s.liveText?.trim() ? [...s.items, this.liveTextItem(s, s.liveText)] : s.items,
          remoteUrl: undefined,
          liveText: undefined,
          liveThinking: undefined,
          liveTool: undefined,
          choosing: undefined,
        }));
      writePrivateFile(this.sessionsFilePath, JSON.stringify(list, null, 2));
    } catch {
      // ignore persistence errors
    }
  }

  public listSummaries(): ChatSessionSummary[] {
    return Array.from(this.sessions.values())
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(toSessionSummary);
  }

  private nextItemSeq(session: ChatSessionRecord): number {
    const last = session.items[session.items.length - 1];
    return last ? last.seq + 1 : 1;
  }

  private liveTextItem(session: ChatSessionRecord, text: string): ChatItem {
    return {
      seq: this.nextItemSeq(session),
      timestamp: new Date().toISOString(),
      role: "assistant",
      kind: "text",
      text,
      ...(isGeminiModel(session.model) ? { provider: "gemini" as const } : {}),
    };
  }

  private appendItem(
    session: ChatSessionRecord,
    partial: Omit<ChatItem, "seq" | "timestamp">
  ): ChatItem {
    const item: ChatItem = {
      ...partial,
      seq: this.nextItemSeq(session),
      timestamp: new Date().toISOString(),
    };
    session.items.push(item);
    session.updatedAt = item.timestamp;
    this.saveSoon();
    return item;
  }

  /** Marks the turn of this process as running. */
  private hold(sessionId: string, child: ChildProcess): void {
    this.activeProcs.set(sessionId, child);
    if (!this.awake.has(sessionId)) this.awake.set(sessionId, keepAwake());
  }

  /** The turn ended, whatever the reason. */
  private release(sessionId: string): void {
    this.activeProcs.delete(sessionId);
    this.awake.get(sessionId)?.();
    this.awake.delete(sessionId);
  }

  /** The process ended or is about to. Its late events no longer reach the chat. */
  private forget(sessionId: string): void {
    this.release(sessionId);
    this.live.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.remoteUrl = undefined;
    session.choosing = undefined;
  }

  /** Ends the process that only waits for a message, if there is one. */
  private endIdle(sessionId: string): void {
    const live = this.live.get(sessionId);
    if (!live || this.activeProcs.has(sessionId)) return;
    this.forget(sessionId);
    killProcessTree(live.child);
  }

  /** For when the setting is turned off. A running answer ends first. */
  public endRemoteControl(): void {
    for (const [id, live] of [...this.live]) {
      live.keep = false;
      this.endIdle(id);
    }
  }

  /** Whether a chat that may change files is running in this folder. */
  public isWorkingIn(workspacePath: string): boolean {
    return [...this.activeProcs.keys()].some((id) => {
      const session = this.sessions.get(id);
      return session?.workspacePath === workspacePath && session.permissionMode !== "plan";
    });
  }

  public sendMessage(
    input: SendChatInput,
    defaults: ChatDefaults
  ): { sessionId: string; status: ChatSessionRecord["status"] } {
    const prompt = input.prompt.trim();
    const attachments = prepareAttachments(input.attachments ?? []);
    if (!prompt && attachments.length === 0) {
      throw new Error("Prompt cannot be empty.");
    }

    let session = input.sessionId ? this.sessions.get(input.sessionId) : undefined;
    if (session && this.activeProcs.has(session.id)) {
      this.stopSession(session.id);
    }

    const now = new Date().toISOString();
    const permissionMode =
      input.permissionMode || session?.permissionMode || defaults.permissionMode || "edit";
    const economy = defaults.economy ?? false;
    // Before the session changes, since it depends on what its last turn left in the cache
    const floor =
      economy && session?.claudeSessionId
        ? chatFloor(
            {
              model: session.model,
              // How long an imported conversation is only shows after its first turn here
              contextTokens: session.contextTokens ?? (session.origin === "native" ? Infinity : 0),
              idleMs: Date.now() - Date.parse(session.updatedAt),
            },
            defaults.model
          )
        : undefined;
    const ceiling = chatCeiling(defaults.model, defaults.effort);
    // A phone may write in the same process at any moment, so there the model stays
    const auto = economy && !defaults.remoteControl && !prompt.startsWith("/");
    const { model, effort } = economy
      ? ceiling
      : {
          model: input.model?.trim() || session?.model || defaults.model || "default",
          effort: defaults.effort ?? "default",
        };
    const provider = isGeminiModel(model) ? "gemini" : "claude";
    // `--resume` only finds a conversation from the folder it was started in, which
    // for an imported one may differ from the workspace open in the panel.
    const importedCwd =
      session?.origin === "native" && fs.existsSync(session.workspacePath)
        ? session.workspacePath
        : undefined;
    const workspacePath = resolveValidWorkingDirectory(
      importedCwd || input.workspacePath || session?.workspacePath || defaults.workspacePath
    );

    if (!session) {
      const id =
        input.sessionId?.trim() || `chat_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const cleanTitle = (prompt || attachments[0]?.meta.name || "")
        .replace(/\s+/g, " ")
        .slice(0, 64);
      session = {
        id,
        title: cleanTitle || "New Claude Session",
        claudeSessionId: null,
        model,
        permissionMode,
        workspacePath,
        status: "running",
        createdAt: now,
        updatedAt: now,
        totalCostUsd: 0,
        origin: "panel",
        items: [],
      };
      this.sessions.set(id, session);
    } else {
      const previous = isGeminiModel(session.model) ? "gemini" : "claude";
      if (previous !== provider) session.seen ??= { [previous]: this.nextItemSeq(session) - 1 };
      session.model = model;
      session.permissionMode = permissionMode;
      session.workspacePath = workspacePath;
      session.status = "running";
      session.lastError = undefined;
      session.interrupted = undefined;
      session.updatedAt = now;
    }

    session.liveText = undefined;
    session.liveThinking = undefined;
    session.liveTool = undefined;
    session.pick = undefined;
    // This turn goes into the same transcript, so a later sync would append it twice
    delete session.remoteControlStartedAt;

    // A command must stay at the start of the message, so it goes without the context
    const handoff =
      session.seen && !prompt.startsWith("/")
        ? handoffText(session.items, session.seen[provider] ?? 0)
        : "";

    const earlier = [...session.items];
    this.appendItem(session, {
      role: "user",
      kind: "text",
      text: prompt,
      ...(attachments.length > 0 ? { attachments: attachments.map((a) => a.meta) } : {}),
    });

    const chat = session;
    const start = (turnEffort: EffortSetting) =>
      this.startTurn(chat, handoff + prompt, attachments, {
        effort: turnEffort,
        economy,
        contextWindow: defaults.contextWindow,
        configuredApiKey: defaults.anthropicApiKey,
        remoteControl: defaults.remoteControl ?? false,
      }, handoff !== "");

    const binaryPath = auto && canChoose(ceiling, floor) ? locateClaudeBinary() : null;
    if (binaryPath) {
      const question = judgePrompt(prompt, attachments.length, permissionMode, earlier);
      this.chooseModel(chat, question, ceiling, binaryPath, defaults.anthropicApiKey, (pick) => {
        const choice = choiceForMessage(pick, ceiling, floor);
        chat.model = choice.model;
        chat.pick = loweredFrom(choice, ceiling);
        start(choice.effort);
      });
    } else {
      start(effort);
    }
    return { sessionId: chat.id, status: chat.status };
  }

  /** Asks the selected model who should handle the message, then goes on, unless the chat was stopped meanwhile. */
  private chooseModel(
    session: ChatSessionRecord,
    question: string,
    ceiling: ModelChoice,
    binaryPath: string,
    apiKey: string | undefined,
    then: (pick: Partial<ModelChoice>) => void
  ): void {
    let judge: ReturnType<typeof startJudge>;
    try {
      judge = startJudge(question, ceiling.model, chatOptions(ceiling), binaryPath, apiKey);
    } catch {
      then({});
      return;
    }
    this.endIdle(session.id);
    this.hold(session.id, judge.child);
    session.choosing = true;
    this.saveSessions();
    void judge.answer.then(({ pick, usage, costUsd }) => {
      session.usage = addUsage(session.usage, usage);
      session.totalCostUsd = (session.totalCostUsd ?? 0) + costUsd;
      if (this.activeProcs.get(session.id) !== judge.child) return;
      this.release(session.id);
      session.choosing = undefined;
      then(pick);
    });
  }

  /**
   * Continues an answer that did not end. The CLI still has the conversation, so
   * nothing is sent again. Only without one does the last message run again.
   */
  public resumeSession(
    sessionId: string,
    defaults: ChatDefaults
  ): { sessionId: string; status: ChatSessionRecord["status"] } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Chat session not found: ${sessionId}`);
    if (session.status === "running" || this.activeProcs.has(sessionId)) {
      throw new Error("This chat is already running.");
    }
    if (session.remoteControlStartedAt) {
      throw new Error("This chat is open in a Remote Control terminal. Bring its messages back first.");
    }
    const last = lastUserMessage(session);
    if (!last) throw new Error("There is no message to resume.");

    const provider = isGeminiModel(session.model) ? "gemini" : "claude";
    const known = provider === "gemini" ? session.geminiConversationId : session.claudeSessionId;
    const lastText = last.text ?? "";
    let prompt: string;
    let handoff = "";
    if (known) {
      handoff = session.seen ? handoffText(session.items, session.seen[provider] ?? 0) : "";
      // It may have been cut off before the CLI took the message
      const answered = session.items.some((i) => i.seq > last.seq && i.role !== "user" && i.role !== "system");
      prompt =
        answered || handoff || !lastText
          ? CONTINUE_PROMPT
          : `${CONTINUE_PROMPT}\n\nMy last message, in case you did not get it:\n\n${lastText}`;
    } else {
      if (last.attachments?.length) {
        throw new Error("The attached files were not kept. Send the message again with the files.");
      }
      prompt = lastText;
      if (!prompt.startsWith("/")) {
        const before = session.items.filter((i) => i.seq < last.seq);
        handoff = handoffText(before, session.seen?.[provider] ?? 0);
      }
    }

    session.workspacePath = resolveValidWorkingDirectory(session.workspacePath);
    session.status = "running";
    session.lastError = undefined;
    session.interrupted = undefined;
    session.liveText = undefined;
    session.liveThinking = undefined;
    session.liveTool = undefined;
    this.appendItem(session, { role: "system", kind: "meta", text: "Resumed" });

    const economy = defaults.economy ?? false;
    const effort = economy
      ? ((session.pick?.effort as EffortSetting | undefined) ?? chatCeiling(defaults.model, defaults.effort).effort)
      : (defaults.effort ?? "default");
    this.startTurn(session, handoff + prompt, [], {
      effort,
      economy,
      contextWindow: defaults.contextWindow,
      configuredApiKey: defaults.anthropicApiKey,
      remoteControl: defaults.remoteControl ?? false,
    }, handoff !== "");
    return { sessionId: session.id, status: session.status };
  }

  /** Runs a message that is already in the chat. */
  private startTurn(
    session: ChatSessionRecord,
    prompt: string,
    attachments: PreparedAttachment[],
    options: TurnOptions,
    hasHandoff: boolean
  ): void {
    if (!options.remoteControl) this.endRemoteControl();
    // A Gemini model has its effort in the name
    const effort = isGeminiModel(session.model) ? "default" : options.effort;
    session.ran = { model: session.model, effort };
    if (isGeminiModel(session.model)) {
      this.endIdle(session.id);
      this.startGeminiTurn(session, prompt, attachments);
      return;
    }

    const binaryPath = locateClaudeBinary();
    if (!binaryPath) {
      const setupHelp = isWindows()
        ? `Claude Code CLI was not found on this Windows PC.\n\nInstall it in PowerShell:\n  ${INSTALL_COMMANDS.windows}\nOr via npm:\n  ${INSTALL_COMMANDS.windowsNpm}\n\nThen run \`claude\` once in your terminal to sign in with your Claude account.`
        : `Claude Code CLI was not found on this Mac.\n\nInstall it in Terminal:\n  ${INSTALL_COMMANDS.mac}\n\nThen run \`claude\` once in your terminal to sign in with your Claude account.`;
      session.status = "error";
      session.lastError = "Claude CLI not installed";
      this.appendItem(session, {
        role: "system",
        kind: "error",
        text: setupHelp,
        isError: true,
      });
      this.saveSessions();
      return;
    }

    const blocks = attachments.map((a) => a.block);
    // Skills are off in the lean setup, so a command cannot go to such a process
    const lean = options.economy && !prompt.startsWith("/");
    const key = JSON.stringify([
      session.model,
      session.permissionMode,
      session.workspacePath,
      options.effort,
      options.contextWindow ?? "auto",
      lean,
      options.configuredApiKey ?? "",
    ]);
    const live = this.live.get(session.id);
    if (live && !hasHandoff && live.key === key && live.child.stdin?.writable) {
      live.send(prompt, blocks);
      return;
    }
    this.endIdle(session.id);
    this.saveSessions();
    this.spawnTurn(session, prompt, blocks, binaryPath, options, { lean, key });
  }

  /** The CLI that just answered knows the whole chat, unless a command left the context out. */
  private markSeen(session: ChatSessionRecord, provider: "claude" | "gemini", prompt: string): void {
    if (session.seen && !prompt.startsWith("/")) {
      session.seen[provider] = this.nextItemSeq(session) - 1;
    }
  }

  /** Runs one message on the Antigravity CLI, which keeps its own conversation. */
  private startGeminiTurn(
    session: ChatSessionRecord,
    prompt: string,
    attachments: PreparedAttachment[]
  ): void {
    const fail = (text: string) => {
      session.status = "error";
      session.lastError = text;
      this.appendItem(session, {
        role: "system",
        kind: "error",
        text,
        isError: true,
        provider: "gemini",
      });
      this.saveSessions();
    };

    const binaryPath = locateAgyBinary();
    if (!binaryPath) {
      fail(
        "The Antigravity CLI (agy) was not found. Install it, run `agy login` in a terminal, or choose a Claude model."
      );
      return;
    }

    const startedAt = Date.now();
    const usageBefore = session.usage;
    let usage: TokenUsage | undefined;
    let shown = "";
    let stopReason = "";
    let child: ChildProcess;
    const isCurrent = () => this.activeProcs.get(session.id) === child;

    const addText = (text: string) => {
      if (!text.trim()) return;
      shown += text;
      this.appendItem(session, { role: "assistant", kind: "text", text, provider: "gemini" });
    };
    /** Turns the text streamed so far into a message, so it stays above the next tool. */
    const flush = () => {
      const text = session.liveText ?? "";
      session.liveText = undefined;
      addText(text);
    };
    const out: AgentTurnOutput = {
      live: "",
      log: (text) => {
        session.liveText = (session.liveText ?? "") + text;
      },
      addText: (answer) => {
        flush();
        if (!shown.includes(answer)) addText(answer);
      },
      addTool: (label, command) => {
        flush();
        const toolName = label.split(":")[0];
        this.appendItem(session, {
          role: "assistant",
          kind: "tool_use",
          toolName,
          toolInput: command
            ? { command, description: label.slice(toolName.length + 2) }
            : undefined,
          text: label,
          provider: "gemini",
        });
      },
      setActivity: () => {},
      setConversation: (id) => {
        if (session.geminiConversationId === id) return;
        session.geminiConversationId = id;
        this.saveSessions();
      },
      setModel: () => {},
      setUsage: (spent) => {
        usage = spent;
        session.usage = addUsage(usageBefore, spent);
      },
    };
    const reader = new GeminiTurnReader(out);

    try {
      const dir = this.attachmentsDirOf(session.id);
      const files = attachments.length > 0 ? writeAttachments(dir, attachments) : [];
      const fullPrompt = [
        prompt || "See the attached files.",
        ...(files.length > 0
          ? ["\nFiles the user attached (open them to answer):", ...files.map((f) => `- ${f.path} (${f.name})`)]
          : []),
      ].join("\n");
      child = spawnClaudeProcess(
        geminiArgs({
          prompt: fullPrompt,
          model: session.model,
          mode: session.permissionMode,
          conversationId: session.geminiConversationId,
          addDir: fs.existsSync(dir) ? dir : undefined,
        }),
        { cwd: session.workspacePath, env: AGY_ENV, binaryPath }
      );
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      return;
    }
    this.hold(session.id, child);
    this.saveSessions();

    if (child.stdout) {
      readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
        if (!isCurrent() || !line.trim().startsWith("{")) return;
        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        reader.onEvent(evt);
      });
    }
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (reader.onStderr(chunk.toString())) killProcessTree(child);
    });
    child.once("error", (err) => {
      stopReason = `Failed to execute the Antigravity CLI: ${err.message}`;
      finish(null);
    });
    child.once("close", (code) => finish(code));

    const finish = (code: number | null) => {
      if (!isCurrent()) return;
      this.release(session.id);
      flush();
      const problem = stopReason || reader.failure(code);
      if (!problem) session.status = "idle";
      this.appendItem(session, {
        role: "system",
        kind: "meta",
        durationMs: Date.now() - startedAt,
        ran: session.ran,
        usage,
        provider: "gemini",
      });
      if (problem) return fail(problem);
      this.markSeen(session, "gemini", prompt);
      this.saveSessions();
    };
  }

  private spawnTurn(
    session: ChatSessionRecord,
    prompt: string,
    attachmentBlocks: ContentBlock[],
    binaryPath: string,
    { effort, contextWindow, configuredApiKey, remoteControl }: TurnOptions,
    { lean, key }: { lean: boolean; key: string }
  ): void {
    const mode = session.permissionMode;
    const asks = asksUser(mode);
    const grants = (session.grants ??= { allow: [], directories: [] });
    // Files cannot go on the command line, and neither can the answers to the CLI's
    // questions, so those messages are sent through stdin. Remote Control needs it too.
    let stdinData: string | undefined;
    const args: string[] = ["-p"];
    /** What the panel sent and the CLI did not repeat yet, to tell it from what the phone sends. */
    const sent: { uuid: string; text: string }[] = [];
    const messageLine = (text: string, blocks: ContentBlock[]) => {
      const line = userMessageLine(messageContent(text, blocks));
      if (!remoteControl) return line;
      const uuid = crypto.randomUUID();
      sent.push({ uuid, text: text.trim() });
      return `${JSON.stringify({ ...JSON.parse(line), uuid })}\n`;
    };
    if (asks || remoteControl || attachmentBlocks.length > 0) {
      stdinData = messageLine(prompt, attachmentBlocks);
      args.push(...(asks ? approvalArgs(grants) : ["--input-format", "stream-json"]));
    } else {
      args.push(promptArg(prompt));
    }
    // Partial messages are what makes the answer appear while it is written
    args.push("--output-format", "stream-json", "--verbose", "--include-partial-messages");
    if (remoteControl) args.push("--replay-user-messages");

    if (session.claudeSessionId) {
      args.push("--resume", session.claudeSessionId);
    }
    args.push(...modelArgs({ model: session.model, effort }), ...modeArgs(mode));
    args.push(...contextArgs(contextWindow));
    const allowedTools = allowedToolsForMode(mode);
    args.push("--allowedTools", allowedTools, ...readOnlyArgs(allowedTools));
    if (lean) args.push(...leanArgs(availableToolsForMode(mode)));

    const extraEnv: Record<string, string | undefined> = {};
    if (configuredApiKey && configuredApiKey.trim()) {
      extraEnv.ANTHROPIC_API_KEY = configuredApiKey.trim();
    }

    const newTurn = (text: string) => ({
      prompt: text,
      meter: new UsageMeter(Boolean(session.claudeSessionId)),
      usageBefore: session.usage,
      costBefore: session.totalCostUsd ?? 0,
      startedAt: Date.now(),
      answered: false,
      hasResult: false,
    });
    let turn = newTurn(prompt);
    let child: ChildProcess;
    try {
      child = spawnClaudeProcess(args, {
        cwd: session.workspacePath,
        env: extraEnv,
        binaryPath,
        stdinData,
        keepStdinOpen: asks || remoteControl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      session.status = "error";
      session.lastError = msg;
      this.appendItem(session, {
        role: "system",
        kind: "error",
        text: msg,
        isError: true,
      });
      this.saveSessions();
      return;
    }

    this.hold(session.id, child);
    const desk = asks
      ? new ApprovalDesk(child, session.workspacePath, grants, (tool, input) =>
          buildToolDiffPreview(tool, input, session.workspacePath)
        )
      : undefined;
    if (desk) this.desks.set(child, desk);
    // False once this turn was stopped, deleted or replaced by a newer message. Its
    // late events must not touch the session, which may already be running a new turn.
    const isActive = () => this.activeProcs.get(session.id) === child;
    const isCurrent = () => isActive() || this.live.get(session.id)?.child === child;

    /** A further turn of the same process, from the panel or the phone. */
    const beginTurn = (text: string) => {
      turn = newTurn(text);
      session.status = "running";
      session.lastError = undefined;
      session.interrupted = undefined;
      this.hold(session.id, child);
      this.saveSessions();
    };
    const closeInput = () => (desk ? desk.close() : child.stdin?.end());

    let live: LiveProcess | undefined;
    let link: RemoteLink | undefined;
    if (remoteControl) {
      const process: LiveProcess = {
        child,
        key,
        keep: true,
        send: (text, blocks) => {
          beginTurn(text);
          child.stdin?.write(messageLine(text, blocks));
        },
      };
      live = process;
      this.live.set(session.id, process);
      const unlink = (reason: string) => {
        clearTimeout(timer);
        if (!isCurrent() || !process.keep) return;
        process.keep = false;
        session.remoteUrl = undefined;
        const text = `Remote Control is not available: ${reason}`;
        // Said once, since the reason is often the same for each message
        if (!session.items.some((item) => item.text === text)) {
          this.appendItem(session, { role: "system", kind: "meta", text });
        }
        if (isActive()) return;
        this.forget(session.id);
        closeInput();
        this.saveSessions();
      };
      const timer = setTimeout(() => unlink("Claude Code did not answer"), REMOTE_LINK_TIMEOUT_MS);
      timer.unref();
      link = new RemoteLink(child, session.title, () => {
        clearTimeout(timer);
        if (link?.error) unlink(link.error);
        else session.remoteUrl = link?.url;
      });
      child.once("close", () => clearTimeout(timer));
    }

    /** Turns what was streamed but never sent as a whole message into items. */
    const keepLiveText = () => {
      session.liveTool = undefined;
      if (session.liveThinking) {
        const text = session.liveThinking;
        session.liveThinking = undefined;
        this.appendItem(session, { role: "assistant", kind: "thinking", text });
      }
      if (session.liveText) {
        const text = session.liveText;
        session.liveText = undefined;
        if (!turn.answered) {
          turn.answered = true;
          this.appendItem(session, { role: "assistant", kind: "text", text });
        }
      }
    };

    /** Ends the turn, but not the process, so that the phone can go on. */
    const settleTurn = () => {
      keepLiveText();
      session.status = session.lastError ? "error" : "idle";
      if (!session.lastError) this.markSeen(session, "claude", turn.prompt);
      this.release(session.id);
      this.saveSessions();
    };

    /** Handles what only a Remote Control process sends. Returns whether the event is done. */
    const onRemoteEvent = (evt: Record<string, unknown>): boolean => {
      if (link?.onEvent(evt)) return true;
      const text = typedText(evt);
      if (text) {
        const echo = sent.findIndex((m) => m.uuid === evt.uuid || m.text === text);
        if (echo >= 0) {
          sent.splice(echo, 1);
          return true;
        }
        // During a turn the CLI also adds texts of its own, which are not replays
        if (isActive() && evt.isReplay !== true) return false;
        if (!isActive()) beginTurn(text);
        this.appendItem(session, { role: "user", kind: "text", text });
        return true;
      }
      if (isActive()) return false;
      const starts =
        evt.type === "control_request" ||
        evt.type === "result" ||
        ((evt.type === "assistant" || evt.type === "stream_event") && !evt.parent_tool_use_id);
      if (starts) beginTurn("");
      else if (evt.type === "rate_limit_event") turn.meter.observe(evt);
      // The rest, such as a subagent in the background, belongs to no turn
      return !starts && evt.type !== "control_cancel_request";
    };

    let stderrBuf = "";
    const plainStdoutLines: string[] = [];
    const toolNameById = new Map<string, string>();

    const handleBlock = (block: Record<string, unknown>) => {
      const bType = typeof block.type === "string" ? block.type : "";
      if (bType === "thinking") {
        const thought =
          typeof block.thinking === "string"
            ? block.thinking
            : typeof block.text === "string"
              ? block.text
              : "";
        session.liveThinking = undefined;
        if (thought.trim()) {
          this.appendItem(session, {
            role: "assistant",
            kind: "thinking",
            text: thought,
          });
        }
        return;
      }

      if (bType === "text") {
        const txt = typeof block.text === "string" ? block.text : "";
        session.liveText = undefined;
        if (txt) {
          turn.answered = true;
          this.appendItem(session, {
            role: "assistant",
            kind: "text",
            text: txt,
          });
        }
        return;
      }

      if (bType === "tool_use") {
        session.liveTool = undefined;
        const toolName =
          typeof block.name === "string"
            ? block.name
            : typeof block.toolName === "string"
              ? block.toolName
              : "Tool";
        const toolInput =
          block.input && typeof block.input === "object"
            ? (block.input as Record<string, unknown>)
            : {};
        if (typeof block.id === "string") {
          toolNameById.set(block.id, toolName);
        }
        const { filePath, diff } = buildToolDiffPreview(
          toolName,
          toolInput,
          session.workspacePath
        );
        this.appendItem(session, {
          role: "assistant",
          kind: "tool_use",
          toolName,
          toolInput,
          filePath,
          diff,
          text: summarizeToolCall(toolName, toolInput),
        });
        return;
      }

      if (bType === "tool_result") {
        const toolUseId =
          typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
        const toolName =
          (toolUseId && toolNameById.get(toolUseId)) ||
          (typeof block.toolName === "string" ? block.toolName : undefined);
        const output = extractToolResultOutput(block.content ?? block.output);
        const isErr = Boolean(block.is_error ?? block.isError);
        this.appendItem(session, {
          role: "tool",
          kind: "tool_result",
          toolName,
          output: output.slice(0, 24000),
          isError: isErr,
        });
      }
    };

    const handleStreamEvent = (evt: Record<string, unknown>) => {
      turn.meter.observe(evt);
      const context = evt.parent_tool_use_id ? 0 : contextTokensOf(evt);
      if (context > 0) session.contextTokens = context;
      session.usage = addUsage(turn.usageBefore, turn.meter.tokens);
      session.totalCostUsd = turn.costBefore + turn.meter.costUsd;

      const id = [evt.session_id, evt.sessionId].find((v) => typeof v === "string" && v.trim());
      if (typeof id === "string" && id.trim() !== session.claudeSessionId) {
        session.claudeSessionId = id.trim();
        // A crash must not lose it, or the chat would start over
        this.saveSessions();
      }

      const type = typeof evt.type === "string" ? evt.type : "";

      if (type === "system") {
        // The exact version, also when no model was selected
        if (evt.subtype === "init" && typeof evt.model === "string" && evt.model && session.ran) {
          session.ran = { ...session.ran, model: evt.model };
        }
        return;
      }

      if (type === "stream_event" || type === "content_block_delta") {
        const inner =
          evt.event && typeof evt.event === "object"
            ? (evt.event as Record<string, unknown>)
            : evt;
        // What a subagent writes is not part of the answer
        if (typeof evt.parent_tool_use_id === "string") return;
        const started = inner.type === "content_block_start" ? inner.content_block : null;
        if (started && typeof started === "object") {
          const { type: kind, name } = started as Record<string, unknown>;
          session.liveTool = kind === "tool_use" && typeof name === "string" ? name : undefined;
        }
        const delta =
          inner.delta && typeof inner.delta === "object"
            ? (inner.delta as Record<string, unknown>)
            : null;
        if (delta) {
          if (delta.type === "text_delta" && typeof delta.text === "string") {
            session.liveText = (session.liveText || "") + delta.text;
          } else if (
            delta.type === "thinking_delta" &&
            typeof delta.thinking === "string"
          ) {
            session.liveThinking = (session.liveThinking || "") + delta.thinking;
          }
        }
        return;
      }

      if (type === "assistant") {
        const msg =
          evt.message && typeof evt.message === "object"
            ? (evt.message as Record<string, unknown>)
            : null;
        const content = Array.isArray(msg?.content)
          ? msg.content
          : Array.isArray(evt.content)
            ? evt.content
            : null;
        if (content) {
          for (const blk of content) {
            if (blk && typeof blk === "object") {
              handleBlock(blk as Record<string, unknown>);
            }
          }
        } else if (typeof evt.text === "string" && evt.text) {
          handleBlock({ type: "text", text: evt.text });
        }
        return;
      }

      if (type === "user") {
        const msg =
          evt.message && typeof evt.message === "object"
            ? (evt.message as Record<string, unknown>)
            : null;
        const content = Array.isArray(msg?.content)
          ? msg.content
          : Array.isArray(evt.content)
            ? evt.content
            : [];
        for (const blk of content) {
          if (blk && typeof blk === "object") {
            const b = blk as Record<string, unknown>;
            if (b.type === "tool_result") {
              handleBlock(b);
            }
          }
        }
        return;
      }

      if (
        type === "thinking" ||
        type === "text" ||
        type === "tool_use" ||
        type === "tool_result"
      ) {
        handleBlock(evt);
        return;
      }

      if (type === "error") {
        const errText =
          typeof evt.error === "string"
            ? evt.error
            : typeof evt.message === "string"
              ? evt.message
              : JSON.stringify(evt);
        session.lastError = errText;
        this.appendItem(session, {
          role: "system",
          kind: "error",
          text: errText,
          isError: true,
        });
        return;
      }

      if (type === "result") {
        turn.hasResult = true;
        if (!live?.keep) closeInput();
        const isErr = Boolean(evt.is_error || evt.subtype === "error");
        const resultText = typeof evt.result === "string" ? evt.result : "";

        if (isErr) {
          const errMsg =
            resultText ||
            (typeof evt.error === "string" ? evt.error : "Claude reported an execution error.");
          session.lastError = errMsg;
          this.appendItem(session, {
            role: "system",
            kind: "error",
            text: errMsg,
            isError: true,
          });
        } else if (resultText && !turn.answered) {
          if (session.liveText) session.liveText = undefined;
          turn.answered = true;
          this.appendItem(session, {
            role: "assistant",
            kind: "text",
            text: resultText,
          });
        }

        const costUsd = turn.meter.costUsd || undefined;
        const durationMs =
          typeof evt.duration_ms === "number"
            ? evt.duration_ms
            : typeof evt.durationMs === "number"
              ? evt.durationMs
              : Date.now() - turn.startedAt;

        this.appendItem(session, {
          role: "system",
          kind: "meta",
          costUsd,
          durationMs,
          usage: turn.meter.tokens,
          pick: session.pick,
          ran: session.ran,
        });
        if (live?.keep) settleTurn();
      }
    };

    if (child.stdout) {
      const rl = readline.createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      rl.on("line", (line) => {
        if (!isCurrent()) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        if (trimmed.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            if (live && onRemoteEvent(parsed)) return;
            if (!desk?.onEvent(parsed)) handleStreamEvent(parsed);
            return;
          } catch {
            // fall through to plain stdout collector
          }
        }
        plainStdoutLines.push(line);
      });
    }

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrBuf.length < 32768) {
        stderrBuf += chunk.toString();
      }
    });

    child.once("error", (err) => {
      if (!isCurrent()) return;
      const wasActive = isActive();
      this.forget(session.id);
      if (!wasActive) return;
      session.liveText = undefined;
      session.liveThinking = undefined;
      if (session.status !== "stopped") {
        session.status = "error";
        session.lastError = err.message;
        this.appendItem(session, {
          role: "system",
          kind: "error",
          text: `Failed to execute Claude CLI: ${err.message}`,
          isError: true,
        });
      }
      this.saveSessions();
    });

    child.once("close", (code) => {
      if (!isCurrent()) return;
      const wasActive = isActive();
      this.forget(session.id);
      // Between turns there is nothing to lose: the next message starts a new process
      if (!wasActive) return;
      keepLiveText();

      if (session.status === "stopped") {
        this.saveSessions();
        return;
      }

      if (!turn.answered && plainStdoutLines.length > 0) {
        const plain = plainStdoutLines.join("\n").trim();
        if (plain) {
          this.appendItem(session, {
            role: code === 0 ? "assistant" : "system",
            kind: code === 0 ? "text" : "error",
            text: plain,
            isError: code !== 0,
          });
        }
      }

      if (code !== 0 && !session.lastError) {
        const errDetail =
          stderrBuf.trim() ||
          `Claude CLI exited with code ${code ?? "unknown"}. Make sure you are signed in (\`claude\` in terminal).`;
        session.status = "error";
        session.lastError = errDetail;
        this.appendItem(session, {
          role: "system",
          kind: "error",
          text: errDetail,
          isError: true,
        });
      } else if (session.lastError) {
        session.status = "error";
      } else {
        session.status = "idle";
        this.markSeen(session, "claude", turn.prompt);
        if (!turn.hasResult) {
          const durationMs = Date.now() - turn.startedAt;
          this.appendItem(session, {
            role: "system",
            kind: "meta",
            durationMs,
            text: `Completed in ${(durationMs / 1000).toFixed(1)}s`,
          });
        }
      }

      // Cut off before the CLI saved anything: with this id every new message would fail
      const lostId = /No conversation found/i.test(`${session.lastError ?? ""}\n${stderrBuf}`);
      if (code !== 0 && lostId && !session.items.some((i) => i.role === "assistant")) {
        session.claudeSessionId = null;
      }

      this.saveSessions();
    });
  }

  private findRecordByClaudeSessionId(id: string): ChatSessionRecord | undefined {
    for (const session of this.sessions.values()) {
      if (session.claudeSessionId === id) return session;
    }
    return undefined;
  }

  /** Returns the panel session that already holds a Claude Code conversation. */
  public findByClaudeSessionId(id: string): string | null {
    return this.findRecordByClaudeSessionId(id)?.id ?? null;
  }

  /**
   * Adds a conversation from the Claude Code history to the panel, or refreshes the
   * copy imported before. The next message continues it through `--resume`.
   */
  public importNativeSession(
    data: NativeSessionData,
    defaults: { model: string; permissionMode: PermissionMode }
  ): ChatSessionSummary {
    // Polling and nextItemSeq rely on a gapless, increasing sequence.
    const importedItems = () => data.items.map((item, i) => ({ ...item, seq: i + 1 }));
    const title = data.title.replace(/\s+/g, " ").trim() || "Claude Session";

    const existing = this.findRecordByClaudeSessionId(data.claudeSessionId);
    if (existing) {
      const isNewer = Date.parse(data.updatedAt) > Date.parse(existing.updatedAt);
      // Replacing the items before the Remote Control sync would make it append them twice
      const busy = this.activeProcs.has(existing.id) || Boolean(existing.remoteControlStartedAt);
      if (!busy && existing.origin === "native" && isNewer) {
        existing.items = importedItems();
        existing.title = title;
        existing.updatedAt = data.updatedAt;
        this.saveSessions();
      }
      return toSessionSummary(existing);
    }

    const session: ChatSessionRecord = {
      id: `chat_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
      title,
      claudeSessionId: data.claudeSessionId,
      // It was a Claude conversation so far, whatever answers next
      model: isGeminiModel(defaults.model) ? "default" : defaults.model || "default",
      permissionMode: defaults.permissionMode,
      workspacePath: data.cwd,
      status: "idle",
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
      totalCostUsd: 0,
      origin: "native",
      items: importedItems(),
    };
    this.sessions.set(session.id, session);
    this.saveSessions();
    return toSessionSummary(session);
  }

  /** What the Remote Control terminal needs to continue this chat. */
  public remoteControlTarget(sessionId: string): {
    claudeSessionId: string;
    model: string;
    workspacePath: string;
  } {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Chat session not found: ${sessionId}`);
    if (session.status === "running" || this.activeProcs.has(sessionId)) {
      throw new Error("Wait for the answer to finish before starting Remote Control.");
    }
    if (!session.claudeSessionId) {
      throw new Error("Send a first message to Claude before starting Remote Control.");
    }
    // Two processes must not write to the same conversation
    this.endIdle(sessionId);
    const { claudeSessionId, model, workspacePath } = session;
    return { claudeSessionId, model, workspacePath };
  }

  public markRemoteControlStarted(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // An earlier start that was never synced still has messages to bring back
    session.remoteControlStartedAt ??= new Date().toISOString();
    this.saveSessions();
  }

  /** Appends what was said in the Remote Control terminal. Older items are never replaced. */
  public async syncRemoteControl(sessionId: string): Promise<{ session: ChatSessionSummary }> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Chat session not found: ${sessionId}`);
    const startedAt = session.remoteControlStartedAt;
    const data =
      startedAt && session.claudeSessionId
        ? await loadNativeSession(session.workspacePath, session.claudeSessionId)
        : null;
    // Checked after the read: a turn or another sync may have run in the meantime
    if (
      !data ||
      !startedAt ||
      session.remoteControlStartedAt !== startedAt ||
      session.status === "running" ||
      this.activeProcs.has(sessionId)
    ) {
      return { session: toSessionSummary(session) };
    }

    const since = Date.parse(startedAt);
    const added = data.items.filter((item) => Date.parse(item.timestamp) > since);
    // Claude stays up to date only if nothing was waiting to be handed to it
    const seen = session.seen?.claude;
    const claudeKnewAll =
      seen !== undefined && !session.items.some((i) => i.seq > seen && i.kind === "text" && i.text);
    for (const item of added) {
      session.items.push({ ...item, seq: this.nextItemSeq(session) });
    }
    if (claudeKnewAll) session.seen!.claude = this.nextItemSeq(session) - 1;
    session.updatedAt = new Date().toISOString();
    delete session.remoteControlStartedAt;
    this.saveSessions();
    return { session: toSessionSummary(session) };
  }

  public pollSession(
    sessionId: string,
    sinceSeq?: number
  ): {
    session: ChatSessionSummary;
    items: ChatItem[];
    liveText?: string;
    liveThinking?: string;
    liveTool?: string;
    approvals: ApprovalRequest[];
    nextSeq: number;
    planLimits: PlanLimits | null;
  } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Chat session not found: ${sessionId}`);
    }

    const minSeq = typeof sinceSeq === "number" && sinceSeq > 0 ? sinceSeq : 0;
    const items =
      minSeq > 0 ? session.items.filter((it) => it.seq > minSeq) : [...session.items];
    const lastItem = session.items[session.items.length - 1];
    const nextSeq = lastItem ? lastItem.seq : 0;

    return {
      session: toSessionSummary(session),
      items,
      liveText: session.liveText,
      liveThinking: session.liveThinking,
      liveTool: session.liveTool,
      approvals: this.deskOf(sessionId)?.list() ?? [],
      nextSeq,
      planLimits: latestPlanLimits(),
    };
  }

  private deskOf(sessionId: string): ApprovalDesk | undefined {
    const child = this.activeProcs.get(sessionId);
    return child && this.desks.get(child);
  }

  /** False when the request is no longer open. */
  public replyApproval(sessionId: string, requestId: string, decision: ApprovalDecision): boolean {
    const answered = this.deskOf(sessionId)?.reply(requestId, decision) ?? false;
    if (answered) this.saveSessions();
    return answered;
  }

  public stopSession(sessionId: string): {
    ok: boolean;
    status: ChatSessionRecord["status"];
  } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, status: "idle" };
    }

    const proc = this.activeProcs.get(sessionId);
    if (proc) {
      session.status = "stopped";
      // The user has already read it, so it must not disappear
      if (session.liveText?.trim()) {
        session.items.push(this.liveTextItem(session, session.liveText));
      }
      session.liveText = undefined;
      session.liveThinking = undefined;
      session.liveTool = undefined;
      this.forget(sessionId);
      killProcessTree(proc);
      this.appendItem(session, {
        role: "system",
        kind: "meta",
        text: "Stopped by user",
      });
      this.saveSessions();
    } else if (session.status === "running") {
      session.status = "stopped";
      this.saveSessions();
    }

    return { ok: true, status: session.status };
  }

  /** Removes the panel's copy only; the Claude Code history in ~/.claude is kept. */
  public deleteSession(sessionId: string): {
    ok: boolean;
    sessions: ChatSessionSummary[];
  } {
    const proc = this.activeProcs.get(sessionId) ?? this.live.get(sessionId)?.child;
    if (proc) {
      this.forget(sessionId);
      killProcessTree(proc);
    }
    const existed = this.sessions.delete(sessionId);
    if (existed) {
      fs.rmSync(this.attachmentsDirOf(sessionId), { recursive: true, force: true });
      this.saveSessions();
    }
    return {
      ok: existed,
      sessions: this.listSummaries(),
    };
  }
}
