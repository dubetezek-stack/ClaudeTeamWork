/**
 * Gemini, in chats and as Teamwork workers, through the official Antigravity CLI (`agy`) and its own sign-in.
 * Nothing here reads Google credentials or calls Google directly.
 *
 * Checked with agy 1.6.2: `models` prints "id<TAB>label" lines and has no JSON output,
 * `usage` has it, and every stream-json line is {"event": X, [X]: {...}}.
 */
import os from "node:os";
import path from "node:path";
import { absolutePathDirs, buildEnrichedEnv, getCandidateBinDirs, isFile, isWindows, runClaudeQuickCommand } from "./platform";
import { describeToolCall } from "./tool-label";
import type {
  AgentTurnOutput,
  GeminiInfo,
  GeminiModel,
  GeminiQuota,
  PermissionMode,
  TokenUsage,
} from "./types";

type JsonObject = Record<string, unknown>;

const COMMAND_TIMEOUT_MS = 20_000;
const CACHE_MS = 5 * 60_000;
const SIGN_IN_HINT =
  "Click Sign in, or run `agy login` in a terminal, to use your Google account.";

/** Claude's key is of no use to agy, so it does not get it. */
export const AGY_ENV = { ANTHROPIC_API_KEY: undefined };

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function locateAgyBinary(platform: NodeJS.Platform = process.platform): string | null {
  const mock = process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN?.trim();
  if (mock) return isFile(path.resolve(mock)) ? path.resolve(mock) : null;
  // A test with a fake Claude must never reach the real Google account
  if (process.env.CLAUDE_TEAMWORK_MOCK_BIN?.trim()) return null;

  const env = buildEnrichedEnv();
  const names = isWindows(platform) ? ["agy.exe", "agy.cmd", "agy.bat"] : ["agy"];
  // The official installer's folder may be missing from PATH until the editor restarts
  const installDir = isWindows(platform)
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin")
    : path.join(os.homedir(), ".local", "bin");
  const dirs = [
    path.join(os.homedir(), ".gemini", "bin"),
    ...absolutePathDirs(env.PATH ?? ""),
    installDir,
    ...getCandidateBinDirs(platform),
  ];
  return dirs.flatMap((dir) => names.map((name) => path.join(dir, name))).find(isFile) ?? null;
}

/** Reads `agy models`. The Claude models it also offers are left out. */
export function parseGeminiModels(stdout: string): GeminiModel[] {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [id, label] = line.split("\t").map((part) => part.trim());
    return id.startsWith("gemini-") ? [{ id, label: label || id }] : [];
  });
}

const WINDOW_LABELS: Record<string, string> = { "5h": "5-hour limit", weekly: "Weekly limit" };

/** Reads `agy usage --output-format json`. Limits that are off or unknown are left out. */
export function parseGeminiQuota(stdout: string): GeminiQuota[] {
  let root: JsonObject;
  try {
    root = asObject(JSON.parse(stdout));
  } catch {
    return [];
  }
  const { groups } = asObject(asObject(root.command).data);
  const quota: GeminiQuota[] = [];
  for (const group of Array.isArray(groups) ? groups.map(asObject) : []) {
    // The other group is for the Claude and GPT models of Antigravity, not used here
    if (!/gemini/i.test(asText(group.name)) || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets.map(asObject)) {
      const left = bucket.remaining_fraction;
      if (bucket.disabled === true || typeof left !== "number" || !Number.isFinite(left)) continue;
      const name = asText(bucket.name).replace(/\s*remaining$/i, "");
      quota.push({
        label: WINDOW_LABELS[asText(bucket.window)] ?? (name || "Limit"),
        remainingPercent: Math.round(Math.min(1, Math.max(0, left)) * 1000) / 10,
        resetsAt: asText(bucket.reset_time) || undefined,
      });
    }
  }
  return quota;
}

async function readGeminiInfo(binaryPath: string | null): Promise<GeminiInfo> {
  const info: GeminiInfo = { installed: false, signedIn: false, models: [], quota: [] };
  if (!binaryPath) {
    return {
      ...info,
      error: `The Antigravity CLI (agy) was not found. Click Install, then Sign in or run \`agy login\` in a terminal.`,
    };
  }
  info.installed = true;
  const run = (...args: string[]) =>
    runClaudeQuickCommand(args, binaryPath, COMMAND_TIMEOUT_MS, AGY_ENV);

  const status = await run("login", "--status");
  if (status.timedOut) return { ...info, error: "The Antigravity CLI (agy) did not answer in time." };
  if (status.code !== 0) {
    return { ...info, error: `The Antigravity CLI (agy) is not signed in. ${SIGN_IN_HINT}` };
  }
  info.signedIn = true;

  const [models, usage] = await Promise.all([run("models"), run("usage", "--output-format", "json")]);
  info.models = models.code === 0 ? parseGeminiModels(models.stdout) : [];
  info.quota = usage.code === 0 ? parseGeminiQuota(usage.stdout) : [];
  if (info.models.length === 0) {
    info.error = `The Antigravity CLI (agy) listed no Gemini models. If this continues, click Sign in or run \`agy login\` in a terminal.`;
  } else if (usage.code !== 0) {
    info.error = "The Antigravity CLI (agy) did not report the Gemini quota.";
  }
  return info;
}

let cached: { info: GeminiInfo; expiresAt: number } | null = null;
let pending: Promise<GeminiInfo> | null = null;

/** Starts the CLI up to three times, so only call it when the user needs the answer. */
export function getGeminiInfo(refresh = false): Promise<GeminiInfo> {
  if (!refresh && cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.info);
  pending ??= readGeminiInfo(locateAgyBinary())
    .then((info) => {
      // A problem is checked again next time, as the user may have just fixed it
      cached = info.error ? null : { info, expiresAt: Date.now() + CACHE_MS };
      return info;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

/** Why this model cannot work now, or null when it can. */
export function geminiProblem(info: GeminiInfo, model: string): string | null {
  if (!info.installed || !info.signedIn || info.models.length === 0) {
    return info.error ?? "The Antigravity CLI (agy) is not available.";
  }
  if (!info.models.some((m) => m.id === model)) {
    return `The model ${model} is not available in your Google account.`;
  }
  const empty = info.quota.find((q) => q.remainingPercent <= 0);
  return empty ? `The Gemini quota is used up (${empty.label}).` : null;
}

const MODE_ARGS: Record<PermissionMode, string[]> = {
  plan: ["--mode", "plan"],
  edit: ["--mode", "accept-edits"],
  auto: ["--mode", "auto"],
  full: ["--dangerously-skip-permissions"],
};

/**
 * `--disable-slash-commands` must not be added: agy then ignores `--mode plan`, and a
 * worker that may only read could change files.
 */
export function geminiArgs(turn: {
  prompt: string;
  model: string;
  mode: PermissionMode;
  conversationId?: string | null;
  addDir?: string;
}): string[] {
  return [
    "-p",
    turn.prompt,
    "--output-format",
    "stream-json",
    "--model",
    turn.model,
    ...MODE_ARGS[turn.mode],
    ...(turn.addDir ? ["--add-dir", turn.addDir] : []),
    ...(turn.conversationId ? ["--conversation", turn.conversationId] : []),
  ];
}

/**
 * The documentation does not say whether `input_tokens` has the cached tokens and
 * `output_tokens` the thinking ones, so the total decides. Without a match, the cached
 * tokens count as part of the input, as in the Gemini API.
 */
export function readGeminiUsage(raw: unknown): TokenUsage {
  const u = asObject(raw);
  const input = count(u.input_tokens);
  const output = count(u.output_tokens);
  const thinking = count(u.thinking_tokens);
  const cacheRead = count(u.cache_read_tokens);
  const total = count(u.total_tokens);
  const separate = (parts: number) => total === input + output + parts;
  const thinkingInOutput = separate(0) || (!separate(thinking) && separate(cacheRead));
  const cacheInInput =
    separate(0) || separate(thinking) || !(separate(cacheRead) || separate(thinking + cacheRead));
  return {
    input: cacheInInput ? Math.max(0, input - cacheRead) : input,
    output: thinkingInOutput ? output : output + thinking,
    cacheRead,
    cacheWrite: 0,
  };
}

/** Gives agy's parameter names the ones that describeToolCall knows. */
function describeAgyTool(name: string, parameters: unknown): { label: string; command?: string } {
  const params = asObject(parameters);
  const find = (pattern: RegExp) =>
    Object.entries(params).find(([key, value]) => pattern.test(key) && typeof value === "string")?.[1];
  return describeToolCall(name, {
    command: find(/^command_?(line)?$/i),
    path: find(/(file|path|directory|pattern|query)$/i),
    url: find(/^url$/i),
    description: find(/^description$/i),
  });
}

/** Turns the output of one agy process into the progress and the answer of a worker. */
export class GeminiTurnReader {
  private readonly seenTools = new Set<unknown>();
  private streamed = "";
  private stderrTail = "";
  private finished = false;
  private modeProblem: string | undefined;

  constructor(private readonly out: AgentTurnOutput) {}

  public onEvent(evt: JsonObject): void {
    const kind = asText(evt.event);
    const body = asObject(evt[kind]);
    const conversationId = asText(body.conversation_id) || asText(evt.conversation_id);
    if (conversationId) this.out.setConversation(conversationId);

    if (kind === "init") {
      if (asText(body.model)) this.out.setModel(asText(body.model));
    } else if (kind === "step_update") {
      this.onStep(body);
    } else if (kind === "result") {
      this.finished = true;
      this.out.setUsage(readGeminiUsage(body.usage), 0);
      if (body.status === "SUCCESS") {
        // The whole answer, which was normally shown piece by piece already
        const answer = asText(body.response) || this.streamed.trim();
        if (answer) this.out.addText(answer, this.streamed !== "");
      } else {
        this.out.error =
          asText(body.error) || `Gemini stopped early (${asText(body.finished_reason) || "error"}).`;
      }
    }
  }

  private onStep(step: JsonObject): void {
    const info = asObject(step.tool_info);
    const tool = asText(step.tool_name) || asText(info.name);
    if (tool) {
      // A step is reported several times; its parameters may come after the first one
      if (info.parameters === undefined) this.out.setActivity(tool);
      else if (!this.seenTools.has(step.step_index)) {
        this.seenTools.add(step.step_index);
        const { label, command } = describeAgyTool(tool, info.parameters);
        this.out.addTool(label, command);
      }
      return;
    }
    if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
      this.streamed += step.text_delta;
      this.out.log(step.text_delta);
      this.out.setActivity("Writing response...");
    } else if (/think|thought/i.test(asText(step.step_type))) {
      this.out.setActivity("Thinking...");
    }
  }

  /** Returns true when the worker must be stopped, before it works with other permissions. */
  public onStderr(text: string): boolean {
    this.stderrTail = (this.stderrTail + text).slice(-16_000);
    if (this.modeProblem) return false;
    const warning = /^.*(?:unrecognized --mode|--mode \S+ (?:is not|is unavailable|has no effect)).*$/m.exec(
      this.stderrTail
    );
    if (!warning) return false;
    this.modeProblem = `Gemini cannot work in this permission mode here, so the worker was stopped. Choose another mode. (${warning[0].trim().slice(0, 300)})`;
    return true;
  }

  public failure(code: number | null): string | undefined {
    if (this.modeProblem) return this.modeProblem;
    if (this.out.error) return this.out.error;
    if (this.finished && code === 0) return undefined;
    // agy may print long warnings about the user's settings before the real reason
    const lines = this.stderrTail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const reason = lines.reverse().find((l) => /^(AGY_ERROR|error)\b/i.test(l)) ?? lines[0];
    return reason?.slice(0, 500) || `The Antigravity CLI (agy) ended without a result (code ${code ?? "unknown"}).`;
  }
}
