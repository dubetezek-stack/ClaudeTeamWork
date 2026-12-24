/**
 * Reads the transcripts that Claude Code itself saves under
 * `<config>/projects/<workspace-slug>/<session-uuid>.jsonl`.
 *
 * STRICTLY READ-ONLY: nothing in this module may write, rename or delete files.
 * The format is internal to the CLI, so every field is treated as optional.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildToolDiffPreview,
  extractToolResultOutput,
} from "./chat-runner";
import { summarizeToolCall } from "./tool-label";
import type { ChatAttachment, ChatItem } from "./types";

export interface NativeSessionSummary {
  claudeSessionId: string;
  title: string;
  firstPrompt: string;
  createdAt: string;
  updatedAt: string;
  /** Visible messages: real user prompts plus assistant replies that contain text. */
  messageCount: number;
  gitBranch?: string;
}

export interface NativeSessionData {
  claudeSessionId: string;
  title: string;
  cwd: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
  items: ChatItem[];
}

const DEFAULT_LIST_LIMIT = 100;
const READ_CONCURRENCY = 8;
const MAX_SLUG_LENGTH = 200;
const MAX_TITLE_CHARS = 80;
const MAX_FIRST_PROMPT_CHARS = 500;
const MAX_ITEMS = 400;
const MAX_TOOL_OUTPUT_CHARS = 4000;
const MAX_PREVIEW_DATA_URL_CHARS = 60_000;
const MAX_CACHE_ENTRIES = 5000;

const SESSION_ID_PATTERN = /^[a-zA-Z0-9-]{8,64}$/;
/** Every agent the Teamwork engine spawns starts its prompt with this tag. */
const TEAMWORK_PROMPT_PREFIX = "[TEAMWORK_ROLE: @";
const INTERRUPTED_PATTERN = /^\[Request interrupted by user[^\]]*\]$/;

/** Text blocks the CLI or an IDE injects around what the user really typed. */
const WRAPPER_TAGS = [
  "command-name",
  "command-message",
  "command-args",
  "command-contents",
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
  "system-reminder",
  "task-notification",
  "user-prompt-submit-hook",
  "bash-input",
  "bash-stdout",
  "bash-stderr",
  "ide_opened_file",
  "ide_selection",
  "ide_diagnostics",
];
const LEADING_WRAPPER = new RegExp(`^<(${WRAPPER_TAGS.join("|")})(?:\\s[^>]*)?>`);
/** Marks text the user pasted: the tags are noise, the content is theirs. */
const PASTED_CONTENT_TAG = /<\/?pasted_content(?:\s[^>]*)?>/g;

/** Bulky bookkeeping lines with nothing we show; skipped without parsing them. */
const SKIPPED_LINE =
  /^\{"type":"(?:api-request|api-request-blob|api-request-shape|data-flow-records|file-history-snapshot)"/;

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function collapse(text: string, maxChars: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxChars).trim();
}

function normalizeForSearch(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

// ---------------------------------------------------------------------------
// Locating transcripts
// ---------------------------------------------------------------------------

interface ProjectFolder {
  dir: string;
  /** The folder name only shares a truncated prefix, so check each transcript's cwd. */
  verifyCwd: boolean;
}

function projectsRoot(): string {
  const base = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  return path.join(base, "projects");
}

/** The workspace path as given and resolved through symlinks, in both Unicode forms. */
async function workspaceVariants(workspacePath: string): Promise<string[]> {
  const absolute = path.resolve(workspacePath);
  const variants = [absolute];
  try {
    variants.push(await fs.promises.realpath(absolute));
  } catch {
    // The workspace may no longer exist; its history still can.
  }
  // macOS may hand out decomposed accents, which slugify to a different name.
  return [...new Set(variants.flatMap((p) => [p, p.normalize("NFC"), p.normalize("NFD")]))];
}

function slugify(absolutePath: string): string {
  return absolutePath.replace(/[^a-zA-Z0-9]/g, "-");
}

async function findProjectFolders(variants: string[]): Promise<ProjectFolder[]> {
  const root = projectsRoot();
  const slugs = [...new Set(variants.map(slugify))];
  const folders = new Map<string, ProjectFolder>();

  for (const slug of slugs) {
    const dir = path.join(root, slug);
    try {
      if ((await fs.promises.stat(dir)).isDirectory()) {
        folders.set(dir, { dir, verifyCwd: false });
      }
    } catch {
      // no history under this name
    }
  }

  const prefixes = slugs
    .filter((slug) => slug.length > MAX_SLUG_LENGTH)
    .map((slug) => slug.slice(0, MAX_SLUG_LENGTH));
  if (prefixes.length > 0) {
    try {
      for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
        const dir = path.join(root, entry.name);
        if (
          entry.isDirectory() &&
          !folders.has(dir) &&
          prefixes.some((prefix) => entry.name.startsWith(prefix))
        ) {
          folders.set(dir, { dir, verifyCwd: true });
        }
      }
    } catch {
      // no projects folder at all
    }
  }
  return [...folders.values()];
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a).normalize("NFC");
  const right = path.resolve(b).normalize("NFC");
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function cwdMatches(cwd: string | undefined, variants: string[]): boolean {
  return cwd !== undefined && variants.some((variant) => samePath(variant, cwd));
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Streams a file line by line. node:readline is avoided on purpose: it also
 * splits on U+2028/U+2029, which JSON leaves unescaped inside strings, so any
 * message containing one would be broken in two and lost.
 */
async function* readLines(filePath: string): AsyncGenerator<string> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  try {
    let pending: string[] = [];
    for await (const data of stream) {
      const chunk = data as string;
      let start = 0;
      let newline = chunk.indexOf("\n");
      while (newline !== -1) {
        pending.push(chunk.slice(start, newline));
        yield pending.join("");
        pending = [];
        start = newline + 1;
        newline = chunk.indexOf("\n", start);
      }
      if (start < chunk.length) pending.push(chunk.slice(start));
    }
    if (pending.length > 0) yield pending.join("");
  } finally {
    stream.destroy();
  }
}

async function* readEntries(filePath: string): AsyncGenerator<JsonObject> {
  for await (const line of readLines(filePath)) {
    if (!line.trim() || SKIPPED_LINE.test(line)) continue;
    let entry: JsonObject | null = null;
    try {
      entry = asObject(JSON.parse(line));
    } catch {
      // Unknown or half-written line (the CLI may be appending right now).
    }
    if (entry) yield entry;
  }
}

/** Removes harness blocks before and after the user's text, never in the middle of it. */
function stripWrappers(raw: string): string {
  let text = raw.trim();
  for (;;) {
    const open = LEADING_WRAPPER.exec(text);
    if (!open) break;
    const close = `</${open[1]}>`;
    const end = text.indexOf(close, open[0].length);
    if (end === -1) return "";
    text = text.slice(end + close.length).trimStart();
  }
  for (;;) {
    const tag = WRAPPER_TAGS.find((name) => text.endsWith(`</${name}>`));
    const start = tag ? text.lastIndexOf(`<${tag}`) : -1;
    if (start === -1) break;
    text = text.slice(0, start).trimEnd();
  }
  return text.replace(PASTED_CONTENT_TAG, "").trim();
}

function isHiddenEntry(entry: JsonObject): boolean {
  return Boolean(
    entry.isSidechain ||
      entry.isMeta ||
      entry.isCompactSummary ||
      entry.isVisibleInTranscriptOnly
  );
}

interface UserPrompt {
  text: string;
  media: JsonObject[];
  interrupted: boolean;
}

/** What the user really sent in this line, or null when the line holds no prompt. */
function readUserPrompt(entry: JsonObject): UserPrompt | null {
  let content: unknown;
  if (entry.type === "user") {
    content = asObject(entry.message)?.content;
  } else if (entry.type === "attachment") {
    // Messages sent while Claude was still working are stored as queued commands.
    const queued = asObject(entry.attachment);
    const origin = asObject(queued?.origin)?.kind;
    if (
      queued?.type !== "queued_command" ||
      queued.commandMode !== "prompt" ||
      queued.isMeta ||
      (origin !== undefined && origin !== "human")
    ) {
      return null;
    }
    content = queued.prompt;
  }

  const blocks: unknown[] =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : Array.isArray(content)
        ? content
        : [];
  const texts: string[] = [];
  const media: JsonObject[] = [];
  let interrupted = false;
  for (const raw of blocks) {
    const block = typeof raw === "string" ? { type: "text", text: raw } : asObject(raw);
    if (!block) continue;
    if (block.type === "text") {
      const text = stripWrappers(asText(block.text));
      if (INTERRUPTED_PATTERN.test(text)) interrupted = true;
      else if (text) texts.push(text);
    } else if (block.type === "image" || block.type === "document") {
      media.push(block);
    }
  }
  if (texts.length === 0 && media.length === 0 && !interrupted) return null;
  return { text: texts.join("\n\n"), media, interrupted };
}

/** Session-level facts gathered while walking a transcript. */
class SessionFacts {
  customTitle = "";
  aiTitle = "";
  summary = "";
  firstPrompt = "";
  hasPrompt = false;
  messageCount = 0;
  createdAt?: string;
  updatedAt?: string;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  private lastTextMessageId = "";

  /** Records one line and returns the user prompt it holds, if any. */
  observe(entry: JsonObject): UserPrompt | null {
    this.customTitle = asText(entry.customTitle).trim() || this.customTitle;
    this.aiTitle = asText(entry.aiTitle).trim() || this.aiTitle;
    if (entry.type === "summary") {
      this.summary = asText(entry.summary).trim() || this.summary;
    }

    const timestamp = asText(entry.timestamp);
    if (timestamp && !Number.isNaN(Date.parse(timestamp))) {
      this.createdAt ??= timestamp;
      this.updatedAt = timestamp;
    }
    if (entry.isSidechain) return null;

    // First cwd = where the session was started; later lines may be in subfolders.
    this.cwd ??= asText(entry.cwd) || undefined;
    this.gitBranch = asText(entry.gitBranch) || this.gitBranch;
    if (isHiddenEntry(entry)) return null;

    if (entry.type === "assistant") {
      const message = asObject(entry.message);
      const model = asText(message?.model);
      if (model && model !== "<synthetic>") this.model = model;
      this.countAssistantText(message);
      return null;
    }

    const prompt = readUserPrompt(entry);
    if (prompt && (prompt.text || prompt.media.length > 0)) {
      this.hasPrompt = true;
      this.messageCount += 1;
      this.firstPrompt ||= prompt.text;
    }
    return prompt;
  }

  /** The CLI writes one line per block, so lines of the same message count once. */
  private countAssistantText(message: JsonObject | null): void {
    const content = message?.content;
    const hasText =
      typeof content === "string"
        ? content.trim() !== ""
        : Array.isArray(content) &&
          content.some((b) => asObject(b)?.type === "text" && asText(asObject(b)?.text).trim());
    if (!hasText) return;
    const id = asText(message?.id);
    if (!id || id !== this.lastTextMessageId) this.messageCount += 1;
    this.lastTextMessageId = id;
  }

  get isTeamworkAgent(): boolean {
    return this.firstPrompt.startsWith(TEAMWORK_PROMPT_PREFIX);
  }

  get title(): string {
    return (
      collapse(this.customTitle || this.aiTitle || this.summary, 200) ||
      collapse(this.firstPrompt, MAX_TITLE_CHARS) ||
      (this.hasPrompt ? "Image or file" : "Untitled session")
    );
  }
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

interface CachedSummary {
  mtimeMs: number;
  size: number;
  cwd?: string;
  /** null = not something to list (swarm agent, or no real prompt). */
  summary: NativeSessionSummary | null;
}

interface TranscriptFile {
  filePath: string;
  id: string;
  mtimeMs: number;
  size: number;
  verifyCwd: boolean;
}

const summaryCache = new Map<string, CachedSummary>();

async function mapInBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += READ_CONCURRENCY) {
    results.push(...(await Promise.all(items.slice(i, i + READ_CONCURRENCY).map(run))));
  }
  return results;
}

async function listTranscripts(folder: ProjectFolder): Promise<TranscriptFile[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(folder.dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => entry.name)
    .filter((name) => SESSION_ID_PATTERN.test(name.slice(0, -".jsonl".length)));

  const files = await mapInBatches(names, async (name): Promise<TranscriptFile | null> => {
    const filePath = path.join(folder.dir, name);
    try {
      const { mtimeMs, size } = await fs.promises.stat(filePath);
      const id = name.slice(0, -".jsonl".length);
      return { filePath, id, mtimeMs, size, verifyCwd: folder.verifyCwd };
    } catch {
      return null;
    }
  });
  return files.filter((file): file is TranscriptFile => file !== null);
}

async function summarizeTranscript(file: TranscriptFile): Promise<CachedSummary | null> {
  const cached = summaryCache.get(file.filePath);
  if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
    return cached;
  }

  const facts = new SessionFacts();
  try {
    for await (const entry of readEntries(file.filePath)) {
      facts.observe(entry);
      if (facts.isTeamworkAgent) break;
    }
  } catch {
    return null;
  }

  const mtimeIso = new Date(file.mtimeMs).toISOString();
  const result: CachedSummary = {
    mtimeMs: file.mtimeMs,
    size: file.size,
    cwd: facts.cwd,
    summary:
      facts.isTeamworkAgent || !facts.hasPrompt
        ? null
        : {
            claudeSessionId: file.id,
            title: facts.title,
            firstPrompt: facts.firstPrompt.slice(0, MAX_FIRST_PROMPT_CHARS),
            createdAt: facts.createdAt ?? mtimeIso,
            updatedAt: facts.updatedAt ?? mtimeIso,
            messageCount: facts.messageCount,
            gitBranch: facts.gitBranch,
          },
  };
  if (summaryCache.size >= MAX_CACHE_ENTRIES) summaryCache.clear();
  summaryCache.set(file.filePath, result);
  return result;
}

/** Past Claude Code conversations of a workspace, most recent first. */
export async function listNativeSessions(
  workspacePath: string,
  options: { query?: string; limit?: number } = {}
): Promise<NativeSessionSummary[]> {
  if (!workspacePath) return [];
  const limit =
    options.limit !== undefined && options.limit >= 1
      ? Math.floor(options.limit)
      : DEFAULT_LIST_LIMIT;
  const query = normalizeForSearch(options.query?.trim() ?? "");

  const variants = await workspaceVariants(workspacePath);
  const files: TranscriptFile[] = [];
  for (const folder of await findProjectFolders(variants)) {
    files.push(...(await listTranscripts(folder)));
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Reads newest first and stops as soon as the page is full.
  const found = new Map<string, NativeSessionSummary>();
  for (let i = 0; i < files.length && found.size < limit; i += READ_CONCURRENCY) {
    const batch = files.slice(i, i + READ_CONCURRENCY);
    const parsed = await Promise.all(batch.map(summarizeTranscript));
    parsed.forEach((result, index) => {
      const summary = result?.summary;
      if (!summary || found.has(summary.claudeSessionId)) return;
      if (batch[index].verifyCwd && !cwdMatches(result.cwd, variants)) return;
      if (
        query &&
        !normalizeForSearch(summary.title).includes(query) &&
        !normalizeForSearch(summary.firstPrompt).includes(query)
      ) {
        return;
      }
      found.set(summary.claudeSessionId, { ...summary });
    });
  }
  return [...found.values()].slice(0, limit);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function toAttachment(block: JsonObject, id: string, position: number): ChatAttachment {
  const source = asObject(block.source) ?? {};
  const isImage = block.type === "image";
  const mediaType =
    asText(source.media_type) ||
    (isImage ? "image/png" : source.type === "text" ? "text/plain" : "application/pdf");
  const kind = isImage ? "image" : mediaType.startsWith("text/") ? "text" : "pdf";

  const data = asText(source.data);
  let size = 0;
  if (source.type === "base64") {
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    size = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
  } else if (source.type === "text") {
    size = Buffer.byteLength(data, "utf8");
  }

  const extension =
    kind === "image"
      ? (/^image\/([a-z0-9]+)/.exec(mediaType)?.[1] ?? "png").replace("jpeg", "jpg")
      : kind === "pdf"
        ? "pdf"
        : "txt";
  const attachment: ChatAttachment = {
    id,
    name: asText(block.title) || `${isImage ? "image" : "document"}-${position}.${extension}`,
    mediaType,
    size,
    kind,
  };
  if (isImage && source.type === "base64" && data) {
    const dataUrl = `data:${mediaType};base64,${data}`;
    if (dataUrl.length <= MAX_PREVIEW_DATA_URL_CHARS) attachment.previewDataUrl = dataUrl;
  }
  return attachment;
}

/** Keeps base64 payloads (screenshots and the like) out of the text output. */
function toolResultText(content: unknown): string {
  const readable = Array.isArray(content)
    ? content.map((part) => {
        const type = asObject(part)?.type;
        return type === "image" || type === "document" ? `[${type}]` : part;
      })
    : content;
  return extractToolResultOutput(readable).slice(0, MAX_TOOL_OUTPUT_CHARS);
}

function describeToolUse(
  toolName: string,
  toolInput: JsonObject,
  cwd: string
): { filePath?: string; diff?: string } {
  if (/^(write|create_file)$/i.test(toolName)) {
    // With content, the helper would diff against the file as it is on disk today.
    const { filePath } = buildToolDiffPreview(
      toolName,
      { ...toolInput, content: undefined, file_text: undefined },
      cwd
    );
    return { filePath };
  }
  return buildToolDiffPreview(toolName, toolInput, cwd);
}

async function findTranscript(
  folders: ProjectFolder[],
  claudeSessionId: string
): Promise<TranscriptFile | null> {
  let newest: TranscriptFile | null = null;
  for (const folder of folders) {
    try {
      const realDir = await fs.promises.realpath(folder.dir);
      const filePath = await fs.promises.realpath(
        path.join(folder.dir, `${claudeSessionId}.jsonl`)
      );
      if (!filePath.startsWith(realDir + path.sep)) continue;
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile() || (newest && newest.mtimeMs >= stat.mtimeMs)) continue;
      newest = {
        filePath,
        id: claudeSessionId,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        verifyCwd: folder.verifyCwd,
      };
    } catch {
      // not in this folder
    }
  }
  return newest;
}

/** Full conversation of one past session, or null when it is not in this workspace. */
export async function loadNativeSession(
  workspacePath: string,
  claudeSessionId: string
): Promise<NativeSessionData | null> {
  if (!workspacePath || !SESSION_ID_PATTERN.test(claudeSessionId)) return null;
  const variants = await workspaceVariants(workspacePath);
  const file = await findTranscript(await findProjectFolders(variants), claudeSessionId);
  if (!file) return null;

  const mtimeIso = new Date(file.mtimeMs).toISOString();
  const facts = new SessionFacts();
  const toolNames = new Map<string, string>();
  let items: ChatItem[] = [];
  let mediaCount = 0;

  try {
    for await (const entry of readEntries(file.filePath)) {
      const prompt = facts.observe(entry);
      if (isHiddenEntry(entry)) continue;
      const timestamp = asText(entry.timestamp) || facts.updatedAt || mtimeIso;
      const add = (item: Omit<ChatItem, "seq" | "timestamp">) =>
        items.push({ ...item, seq: 0, timestamp });

      const content = asObject(entry.message)?.content;
      const blocks: unknown[] = Array.isArray(content) ? content : [];

      if (entry.type === "assistant") {
        if (typeof content === "string" && content.trim()) {
          add({ role: "assistant", kind: "text", text: content });
        }
        for (const raw of blocks) {
          const block = asObject(raw);
          if (block?.type === "text" && asText(block.text).trim()) {
            add({ role: "assistant", kind: "text", text: asText(block.text) });
          } else if (block?.type === "thinking" && asText(block.thinking).trim()) {
            add({ role: "assistant", kind: "thinking", text: asText(block.thinking) });
          } else if (block?.type === "tool_use") {
            const toolName = asText(block.name) || "Tool";
            const toolInput = asObject(block.input) ?? {};
            if (typeof block.id === "string") toolNames.set(block.id, toolName);
            add({
              role: "assistant",
              kind: "tool_use",
              toolName,
              toolInput,
              ...describeToolUse(toolName, toolInput, facts.cwd ?? workspacePath),
              text: summarizeToolCall(toolName, toolInput),
            });
          }
        }
        continue;
      }

      if (entry.type === "user") {
        for (const raw of blocks) {
          const block = asObject(raw);
          if (block?.type !== "tool_result") continue;
          add({
            role: "tool",
            kind: "tool_result",
            toolName: toolNames.get(asText(block.tool_use_id)),
            output: toolResultText(block.content),
            isError: Boolean(block.is_error),
          });
        }
      }
      if (!prompt) continue;
      if (prompt.text || prompt.media.length > 0) {
        const attachments = prompt.media.map((block) => {
          mediaCount += 1;
          return toAttachment(block, `${claudeSessionId}-${mediaCount}`, mediaCount);
        });
        add({
          role: "user",
          kind: "text",
          text: prompt.text,
          ...(attachments.length > 0 ? { attachments } : {}),
        });
      }
      if (prompt.interrupted) {
        add({ role: "system", kind: "meta", text: "Interrupted by user" });
      }
    }
  } catch {
    return null;
  }

  if (file.verifyCwd && !cwdMatches(facts.cwd, variants)) return null;

  items = items.slice(-MAX_ITEMS);
  items.forEach((item, index) => {
    item.seq = index + 1;
  });
  return {
    claudeSessionId,
    title: facts.title,
    cwd: facts.cwd ?? workspacePath,
    model: facts.model,
    createdAt: facts.createdAt ?? mtimeIso,
    updatedAt: facts.updatedAt ?? mtimeIso,
    items,
  };
}

// ---------------------------------------------------------------------------
// Conversations that are also in the cloud
// ---------------------------------------------------------------------------

/** Where Claude Code keeps the conversations it starts in this workspace, and the path it uses. */
export async function projectFolderFor(workspacePath: string): Promise<{ dir: string; cwd: string }> {
  const absolute = path.resolve(workspacePath);
  const cwd = (await fs.promises.realpath(absolute).catch(() => absolute)).normalize("NFC");
  const slug = slugify(cwd);
  if (slug.length <= MAX_SLUG_LENGTH) return { dir: path.join(projectsRoot(), slug), cwd };
  // A long name ends in a hash that only the CLI knows, so its folder must exist already
  for (const { dir } of await findProjectFolders([cwd])) {
    for (const file of await listTranscripts({ dir, verifyCwd: true })) {
      if (cwdMatches((await summarizeTranscript(file))?.cwd, [cwd])) return { dir, cwd };
    }
  }
  throw new Error("Start a chat in this project first, then open the cloud session again.");
}

export interface CloudOrigins {
  /** The conversation itself, when Remote Control sent it to the cloud from this computer. */
  original?: string;
  /** The last copy made of it here. */
  copy?: {
    claudeSessionId: string;
    filePath: string;
    savedAt: string;
    savedBy: string;
    /** Nothing was written after it was copied. */
    untouched: boolean;
  };
}

export async function findCloudOrigins(workspacePath: string, cloudId: string): Promise<CloudOrigins> {
  const variants = await workspaceVariants(workspacePath);
  const files: TranscriptFile[] = [];
  for (const folder of await findProjectFolders(variants)) files.push(...(await listTranscripts(folder)));
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Remote Control saves "cse_…" for what claude.ai calls "session_…"
  const tail = cloudId.replace(/^(?:session|cse)_/, "");
  const result: CloudOrigins = {};
  await mapInBatches(files, async (file) => {
    let copy: JsonObject | null = null;
    let last = "";
    let isOriginal = false;
    let cwd: string | undefined;
    try {
      for await (const line of readLines(file.filePath)) {
        if (!line.trim()) continue;
        last = line;
        const isMark = line.includes('"bridge-session"') || line.includes('"teleported-from"');
        const needsCwd = file.verifyCwd && !cwd && line.includes('"cwd"');
        if (!needsCwd && !(isMark && line.includes(tail))) continue;
        const entry = asObject(JSON.parse(line));
        cwd ??= asText(entry?.cwd) || undefined;
        if (entry?.sessionId !== file.id) continue; // brought along by a fork
        if (entry?.type === "teleported-from" && entry.remoteSessionId === cloudId) copy = entry;
        if (
          entry?.type === "bridge-session" &&
          asText(entry.bridgeSessionId).replace(/^(?:session|cse)_/, "") === tail
        ) {
          isOriginal = true;
        }
      }
    } catch {
      return null; // unreadable, or being written now
    }
    if (file.verifyCwd && !cwdMatches(cwd, variants)) return null;
    if (isOriginal) result.original ??= file.id;
    if (copy) {
      const savedAt = asText(copy.savedAt);
      if (!result.copy || savedAt > result.copy.savedAt) {
        result.copy = {
          claudeSessionId: file.id,
          filePath: file.filePath,
          savedAt,
          savedBy: asText(copy.savedBy),
          untouched: last.includes('"teleported-from"') && last.includes(tail),
        };
      }
    }
    return null;
  });
  return result;
}
