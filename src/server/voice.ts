/**
 * Voice input. A small macOS app (src/voice) listens and writes the text to
 * status.json in a private session folder; this module starts and stops it.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface VoiceStatus {
  state: "idle" | "starting" | "listening" | "done" | "error";
  text: string;
  error?: string;
}

interface VoiceOptions {
  platform?: string;
  appPath?: string;
  /** Starts the helper for a session folder. Replaced in tests. */
  launch?: (appPath: string, dir: string) => Promise<void>;
  /** How long the helper may stay silent before it counts as not running. */
  silenceMs?: number;
  stopWaitMs?: number;
  /** Without a poll for this long, nobody is showing the text: stop. */
  unusedMs?: number;
  /** How often the helper is told that the server is still running. */
  aliveMs?: number;
}

interface Session {
  dir: string;
  startedAt: number;
  polledAt: number;
  last: VoiceStatus;
  timer?: NodeJS.Timeout;
  stopping?: Promise<VoiceStatus>;
}

const IDLE: VoiceStatus = { state: "idle", text: "" };

export class VoiceInput {
  private readonly options: Required<VoiceOptions>;
  private session: Session | null = null;
  /** What poll() reports when nothing is running. */
  private result: VoiceStatus = IDLE;

  constructor(options: VoiceOptions = {}) {
    this.options = {
      platform: process.platform,
      appPath: options.appPath ?? path.join(__dirname, "voice", "ClaudeTeamworkVoice.app"),
      launch: openHelper,
      silenceMs: 10_000,
      stopWaitMs: 4_000,
      unusedMs: 30_000,
      aliveMs: 4_000,
      ...options,
    };
  }

  async start(): Promise<VoiceStatus> {
    this.cancel();
    const { platform, appPath, launch, aliveMs } = this.options;
    if (platform !== "darwin") {
      return this.fail(
        "Voice input is available on macOS only for now. On Windows, press Win+H to dictate into the box."
      );
    }
    if (!fs.existsSync(appPath)) {
      return this.fail(
        "The voice helper is missing from this installation. Build the extension on a Mac with Xcode or its Command Line Tools."
      );
    }

    let session: Session | null = null;
    try {
      makeExecutable(appPath);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-voice-"));
      const now = Date.now();
      session = { dir, startedAt: now, polledAt: now, last: { state: "starting", text: "" } };
      this.session = session;
      touch(path.join(dir, "alive"));
      session.timer = setInterval(() => this.keepAlive(), aliveMs);
      session.timer.unref();
      await launch(appPath, dir);
    } catch (error) {
      if (session && this.session !== session) return this.result; // cancelled meanwhile
      const reason = error instanceof Error ? error.message : String(error);
      return this.finish({
        state: "error",
        text: "",
        error: `The voice helper could not start: ${reason}`,
      });
    }
    return this.session === session ? this.poll() : this.result;
  }

  poll(): VoiceStatus {
    const session = this.session;
    if (!session) return this.result;
    session.polledAt = Date.now();
    return this.read(session);
  }

  stop(): Promise<VoiceStatus> {
    const session = this.session;
    if (!session) return Promise.resolve(this.result);
    session.stopping ??= this.waitForEnd(session);
    return session.stopping;
  }

  cancel(): VoiceStatus {
    return this.finish(IDLE);
  }

  dispose(): void {
    this.cancel();
  }

  private async waitForEnd(session: Session): Promise<VoiceStatus> {
    try {
      touch(path.join(session.dir, "stop"));
    } catch {
      // The folder is gone: read() below ends the session.
    }
    const deadline = Date.now() + this.options.stopWaitMs;
    while (this.session === session) {
      const status = this.read(session);
      if (this.session !== session) return status;
      if (Date.now() >= deadline) return this.finish({ state: "done", text: status.text });
      await new Promise<void>((resolve) => setTimeout(resolve, 100).unref());
    }
    // Ended meanwhile by a poll, or cancelled.
    return this.result;
  }

  /** Reads the helper's status and closes the session when it has ended. */
  private read(session: Session): VoiceStatus {
    const file = path.join(session.dir, "status.json");
    let writtenAt = session.startedAt;
    try {
      const status = parseStatus(fs.readFileSync(file, "utf8"));
      if (status) session.last = status;
      writtenAt = fs.statSync(file).mtimeMs;
    } catch {
      // Not written yet
    }
    const { last } = session;
    if (last.state === "done" || last.state === "error") return this.finish(last);
    // A running helper writes every 2 s, also while a permission dialog is open.
    if (Date.now() - writtenAt > this.options.silenceMs) {
      const error =
        writtenAt === session.startedAt
          ? "The voice helper did not start. Try again."
          : "The voice helper stopped unexpectedly. Try again.";
      return this.finish({ state: "error", text: last.text, error });
    }
    return last;
  }

  private keepAlive(): void {
    const session = this.session;
    if (!session) return;
    if (Date.now() - session.polledAt > this.options.unusedMs) void this.stop();
    try {
      touch(path.join(session.dir, "alive"));
    } catch {
      // The folder is gone; the next read ends the session.
    }
  }

  private fail(error: string): VoiceStatus {
    return this.finish({ state: "error", text: "", error });
  }

  /** Ends the session. A helper that is still running exits without its folder. */
  private finish(result: VoiceStatus): VoiceStatus {
    const session = this.session;
    this.session = null;
    this.result = result;
    if (session) {
      clearInterval(session.timer);
      try {
        touch(path.join(session.dir, "cancel"));
      } catch {
        // Already gone
      }
      try {
        fs.rmSync(session.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
      } catch {
        // "cancel" still ends the helper
      }
    }
    return result;
  }
}

function touch(file: string): void {
  fs.writeFileSync(file, "");
}

function parseStatus(raw: string): VoiceStatus | null {
  const data = JSON.parse(raw) as Partial<VoiceStatus> | null;
  const state = data?.state;
  if (state !== "starting" && state !== "listening" && state !== "done" && state !== "error") {
    return null;
  }
  const text = typeof data?.text === "string" ? data.text : "";
  if (state !== "error") return { state, text };
  return { state, text, error: data?.error || "Voice input failed." };
}

/** Packing the extension may lose the executable bit. */
function makeExecutable(appPath: string): void {
  const binary = path.join(appPath, "Contents", "MacOS", "ClaudeTeamworkVoice");
  if ((fs.statSync(binary).mode & 0o111) !== 0o111) fs.chmodSync(binary, 0o755);
}

/**
 * `open` makes macOS ask for permission in the helper's own name. Started as a
 * child process it would count as the editor, which has no text for it.
 */
function openHelper(appPath: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/open", ["-n", "-g", appPath, "--args", "--dir", dir], {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 10_000,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || "macOS did not open it."));
    });
  });
}
