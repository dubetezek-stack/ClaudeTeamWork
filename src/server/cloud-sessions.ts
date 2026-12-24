/**
 * Asks the Claude Code CLI for the sessions that run on claude.ai. The CLI uses its own sign-in,
 * which is never read here, and only gets control requests: no message, so no tokens.
 * These requests are internal to the CLI, so every field is treated as optional.
 */
import { execFile, type ChildProcess } from "node:child_process";
import os from "node:os";
import { findProgram, killProcessTree, locateClaudeBinary, spawnClaudeProcess } from "./platform";

export interface CloudSession {
  id: string;
  title: string;
  updatedAt: string;
  status: "running" | "waiting" | "archived" | "";
  /** A session of some computer, shown on claude.ai by Remote Control. */
  remoteControl: boolean;
  /** "owner/name", when it has one. */
  repository: string;
  branch: string;
  /** It belongs to the repository of this project. */
  here: boolean;
}

export interface CloudList {
  sessions: CloudSession[];
  /** The repository of this project, or "" when it has none. */
  repository: string;
  truncated: boolean;
}

export type JsonObject = Record<string, unknown>;

const REPLY_TIMEOUT_MS = 45_000;
const GIT_TIMEOUT_MS = 5_000;
const RETRY_DELAY_MS = 1_000;
const PAGE_LIMIT = 1000;
const RETRY_PAGE_LIMIT = 200;
const MAX_PAGES = 500;
const MAX_TRANSCRIPT_CHARS = 200 * 1024 * 1024;

const ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--settings",
  '{"disableAllHooks":true}',
];

const TOO_OLD =
  "This version of the Claude Code CLI cannot open cloud sessions here. Update it and try again.";
const PROBLEMS: Record<string, string> = {
  temporarily_unavailable: "The cloud sessions are temporarily unavailable. Try again in a moment.",
  not_signed_in: "Sign in with your Claude account in Settings to see the cloud sessions.",
  sign_in_expired: "Your Claude sign-in has expired. Sign in again in Settings.",
  provider: "Cloud sessions need a Claude account, not another provider.",
  nonessential_traffic: "Cloud sessions are off because nonessential traffic is disabled in Claude Code.",
  policy: "Your organization does not allow cloud sessions.",
  policy_unverified: "Could not check whether your organization allows cloud sessions. Try again.",
  forbidden: "Your account does not have access to this.",
  not_found: "This session is no longer in the cloud.",
};

export function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

export function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function isCloudSessionId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$/.test(id);
}

class CloudError extends Error {
  constructor(
    message: string,
    readonly temporary = false
  ) {
    super(message);
  }
}

/** One CLI that answers control requests, one at a time. Always `close` it. */
class CloudCli {
  private readonly child: ChildProcess;
  private waiting: { id: string; resolve: (reply: JsonObject) => void; reject: (err: Error) => void } | null = null;
  private ended = false;
  private count = 0;

  constructor() {
    const binaryPath = locateClaudeBinary();
    if (!binaryPath) throw new CloudError("The Claude Code CLI is not installed.");
    this.child = spawnClaudeProcess(ARGS, {
      binaryPath,
      cwd: os.tmpdir(), // away from the settings of any project
      env: { ANTHROPIC_API_KEY: undefined }, // cloud sessions belong to the account
      stdinData: "",
      keepStdinOpen: true,
    });
    // Whole lines only are joined, because one page of a transcript has many chunks
    let parts: string[] = [];
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => {
      const lines = chunk.split("\n");
      parts.push(lines[0]);
      for (const next of lines.slice(1)) {
        this.readLine(parts.join(""));
        parts = [next];
      }
    });
    this.child.stderr?.resume();
    this.child.once("error", () => this.end("The Claude Code CLI could not be started."));
    this.child.once("close", () => {
      this.readLine(parts.join(""));
      this.end("The Claude Code CLI closed without an answer. It may need an update.");
    });
  }

  /** The answer with status "ok". Anything else is thrown as a message for the user. */
  async ask(request: JsonObject): Promise<JsonObject> {
    const reply = await this.send(request);
    if (reply.subtype !== "success") throw new CloudError(TOO_OLD);
    const answer = asObject(reply.response) ?? {};
    if (answer.status === "ok") return answer;
    const reason = asText(answer.reason) || asText(answer.status);
    throw new CloudError(
      PROBLEMS[reason] || asText(answer.message).slice(0, 300) || "The cloud sessions could not be read.",
      reason === "temporarily_unavailable" || reason === "failed"
    );
  }

  /** Never send a `user` line here: it would call a model and spend the plan. */
  send(request: JsonObject): Promise<JsonObject> {
    if (this.ended) return Promise.reject(new CloudError("The Claude Code CLI closed without an answer."));
    const id = `cloud-${++this.count}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.end("The Claude Code CLI took too long to answer. Try again."),
        REPLY_TIMEOUT_MS
      );
      const settle = <T>(done: (value: T) => void) => (value: T) => {
        clearTimeout(timer);
        this.waiting = null;
        done(value);
      };
      this.waiting = { id, resolve: settle(resolve), reject: settle(reject) };
      this.child.stdin?.write(`${JSON.stringify({ type: "control_request", request_id: id, request })}\n`);
    });
  }

  close(): void {
    this.end("Closed.");
  }

  private end(problem: string): void {
    if (this.ended) return;
    this.ended = true;
    if (this.child.exitCode === null && this.child.signalCode === null) killProcessTree(this.child);
    this.waiting?.reject(new CloudError(problem));
  }

  private readLine(line: string): void {
    if (!this.waiting || !line.trim()) return;
    try {
      const event = asObject(JSON.parse(line));
      const response = event?.type === "control_response" ? asObject(event.response) : null;
      if (response?.request_id === this.waiting.id) this.waiting.resolve(response);
    } catch {
      // Not for us
    }
  }
}

async function withCli<T>(work: (cli: CloudCli) => Promise<T>): Promise<T> {
  const cli = new CloudCli();
  try {
    await cli.send({ subtype: "initialize" });
    return await work(cli);
  } finally {
    cli.close();
  }
}

/** "owner/name" in the address of a git remote, or "". */
export function repositoryOf(remoteUrl: string): string {
  const match = /[:/]([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim());
  return match ? `${match[1]}/${match[2]}` : "";
}

function projectRepository(workspacePath: string): Promise<string> {
  const git = findProgram("git");
  if (!git) return Promise.resolve("");
  return new Promise((resolve) => {
    execFile(
      git,
      ["-c", "core.fsmonitor=", "remote", "get-url", "origin"],
      { cwd: workspacePath, windowsHide: true, timeout: GIT_TIMEOUT_MS, encoding: "utf8" },
      (error, stdout) => resolve(error ? "" : repositoryOf(stdout))
    );
  });
}

function repositoryName(value: unknown): string {
  const repository = asObject(value);
  const owner = asText(repository?.owner);
  const name = asText(repository?.name);
  return owner && name ? `${owner}/${name}` : "";
}

const STATUSES: Record<string, CloudSession["status"]> = {
  running: "running",
  requires_action: "waiting",
  archived: "archived",
};

function readSession(value: unknown, repository: string): CloudSession | null {
  const raw = asObject(value);
  const id = asText(raw?.id);
  if (!raw || !isCloudSessionId(id)) return null;
  const own = repositoryName(raw.repository);
  const others = Array.isArray(raw.other_repositories) ? raw.other_repositories.map(repositoryName) : [];
  const time = Date.parse(asText(raw.last_event_at) || asText(raw.updated_at));
  return {
    id,
    title: asText(raw.title).replace(/\s+/g, " ").trim().slice(0, 200) || "Untitled",
    updatedAt: Number.isNaN(time) ? "" : new Date(time).toISOString(),
    status: STATUSES[asText(raw.status)] ?? "",
    remoteControl: raw.environment_kind === "bridge",
    repository: own,
    branch: asText(raw.branch).slice(0, 250),
    here: !repository || [own, ...others].some((name) => name.toLowerCase() === repository.toLowerCase()),
  };
}

/** Most recent first. */
export async function listCloudSessions(workspacePath: string): Promise<CloudList> {
  const [repository, reply] = await Promise.all([
    projectRepository(workspacePath),
    withCli((cli) => cli.ask({ subtype: "list_cloud_sessions", user_initiated: true })),
  ]);
  const sessions = (Array.isArray(reply.sessions) ? reply.sessions : [])
    .map((raw) => readSession(raw, repository))
    .filter((session): session is CloudSession => session !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { sessions, repository, truncated: reply.truncated === true };
}

/** Every entry of the conversation, oldest first. */
export function readCloudTranscript(sessionId: string): Promise<JsonObject[]> {
  return withCli(async (cli) => {
    const entries: JsonObject[] = [];
    const seen = new Set<string>();
    let cursor = "";
    let size = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const ask = (limit: number) =>
        cli.ask({
          subtype: "get_cloud_session_transcript",
          session_id: sessionId,
          limit,
          ...(cursor ? { cursor } : {}),
        });
      const reply = await ask(PAGE_LIMIT).catch(async (err) => {
        if (!(err instanceof CloudError) || !err.temporary) throw err;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        return ask(RETRY_PAGE_LIMIT);
      });
      for (const raw of Array.isArray(reply.entries) ? reply.entries : []) {
        const entry = asObject(raw);
        if (!entry) continue;
        entries.push(entry);
        size += JSON.stringify(entry).length;
      }
      if (size > MAX_TRANSCRIPT_CHARS) break;
      cursor = asText(reply.next_cursor);
      if (!cursor) return entries;
      if (seen.has(cursor)) break;
      seen.add(cursor);
    }
    // A part of it would look like the whole conversation
    throw new CloudError("This conversation is too long to copy here. Open it on claude.ai.");
  });
}
