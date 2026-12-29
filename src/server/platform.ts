import { ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliInfo, InstallCommands } from "./types";

export const INSTALL_COMMANDS: InstallCommands = {
  mac: "curl -fsSL https://claude.ai/install.sh | bash",
  windows: "irm https://claude.ai/install.ps1 | iex",
  windowsNpm: "npm install -g @anthropic-ai/claude-code",
  linux: "curl -fsSL https://claude.ai/install.sh | bash",
};

/** From https://antigravity.google/download. Installs to ~/.local/bin, or %LOCALAPPDATA%\agy\bin. */
const AGY_INSTALL_COMMANDS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  linux: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  win32: "irm https://antigravity.google/cli/install.ps1 | iex",
};

const activeChildren = new Set<ChildProcess>();

const DATA_FILES = [
  "config.json",
  "sessions.json",
  "team-runs.json",
  "shared-context.json",
  "plan-limits.json",
  "models-cache.json",
];

/** Best effort: a file system without permissions must not stop the server. */
function restrict(target: string, mode: number): void {
  if (isWindows()) return; // the user's profile folder is already private there
  try {
    fs.chmodSync(target, mode);
  } catch {
    // missing, or not ours
  }
}

/** Creates a folder that only this user can open, or closes one that already exists. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  restrict(dir, 0o700);
}

/** Like ensurePrivateDir, and also closes the files that earlier versions left readable. */
export function preparePrivateDataDir(dir: string): void {
  ensurePrivateDir(dir);
  for (const name of DATA_FILES) restrict(path.join(dir, name), 0o600);
}

/**
 * Writes a file that only this user can read. It is replaced in one step, so that
 * a crash or a power loss leaves the old content or the new one, never a part.
 */
export function writePrivateFile(file: string, data: string | Uint8Array): void {
  let target = file;
  try {
    target = fs.realpathSync(file); // a link stays a link
  } catch {
    // a new file
  }
  const temp = path.join(path.dirname(target), `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(temp, target);
    } catch {
      // Windows refuses while another program has the file open
      restrict(target, 0o600);
      fs.writeFileSync(target, data, { mode: 0o600 });
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function registerCleanupHandlers(): void {
  const cleanupAll = () => {
    for (const child of activeChildren) {
      try {
        killProcessTree(child);
      } catch {
        // ignore cleanup errors on shutdown
      }
    }
    activeChildren.clear();
  };
  process.once("exit", cleanupAll);
  process.once("SIGINT", () => {
    cleanupAll();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    cleanupAll();
    process.exit(0);
  });
}

registerCleanupHandlers();

export function isWindows(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}

/**
 * Returns cross-platform candidate directories where Claude CLI and Node
 * binaries are commonly installed on macOS (darwin), Windows (win32), and Linux.
 */
export function getCandidateBinDirs(platform: NodeJS.Platform = process.platform): string[] {
  const home = os.homedir();
  if (isWindows(platform)) {
    const userProfile = process.env.USERPROFILE || home;
    const appData = process.env.APPDATA || path.join(userProfile, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(userProfile, "AppData", "Local");
    return [
      path.join(userProfile, ".local", "bin"),
      path.join(appData, "npm"),
      path.join(localAppData, "Programs", "claude"),
      path.join(localAppData, "Programs", "Claude"),
      path.join(localAppData, "AnthropicClaude"),
      path.join(userProfile, ".claude", "local"),
      path.join(userProfile, ".claude", "bin"),
    ];
  }

  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    path.join(home, ".claude", "bin"),
    path.join(home, ".npm-global", "bin"),
  ];
}

/**
 * Builds a child process environment with cross-platform PATH enrichment,
 * handling case-insensitive Path/PATH keys properly on Windows (win32).
 */
export function buildEnrichedEnv(
  extraEnv?: Record<string, string | undefined>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }

  const win = isWindows();
  const existingPathKeys = Object.keys(env).filter((k) => k.toLowerCase() === "path");
  const currentPathValue =
    existingPathKeys
      .map((k) => env[k])
      .find((v): v is string => typeof v === "string" && v.length > 0) || "";

  const existingEntries = currentPathValue
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);

  const seenNorm = new Set<string>(
    existingEntries.map((p) => (win ? p.toLowerCase() : p))
  );

  const additions: string[] = [];
  // Ensure directory containing current node binary is also reachable
  const nodeDir = path.dirname(process.execPath);
  const candidateDirs = [nodeDir, ...getCandidateBinDirs()];

  for (const dir of candidateDirs) {
    if (!dir) continue;
    const norm = win ? dir.toLowerCase() : dir;
    if (!seenNorm.has(norm)) {
      seenNorm.add(norm);
      additions.push(dir);
    }
  }

  const mergedPath = [...additions, ...existingEntries].join(path.delimiter);

  for (const key of existingPathKeys) {
    delete env[key];
  }
  if (win) {
    env.Path = mergedPath;
    env.PATH = mergedPath;
  } else {
    env.PATH = mergedPath;
  }

  // Otherwise cmd.exe runs a node.exe or git.exe of the open project before the installed one
  if (win) env.NoDefaultCurrentDirectoryInExePath = "1";

  env.NO_COLOR = "1";
  env.FORCE_COLOR = "0";

  return env;
}

/**
 * The key saved in Settings, for a CLI that runs an agent. The second variable makes Claude Code
 * leave credentials out of the commands, hooks and MCP servers it starts, which could read it.
 */
export function apiKeyEnv(configuredApiKey: string | undefined): Record<string, string> {
  const key = configuredApiKey?.trim();
  return key ? { ANTHROPIC_API_KEY: key, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } : {};
}

export function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Without the relative PATH entries, which would point into the project the CLI runs in. */
export function absolutePathDirs(pathValue: string): string[] {
  return pathValue
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => path.isAbsolute(dir));
}

/**
 * The full path of a program in PATH. Windows looks for a bare name in the working
 * folder first, so a project could bring its own git.exe.
 */
export function findProgram(name: string): string | null {
  const file = isWindows() ? `${name}.exe` : name;
  const { PATH = "" } = buildEnrichedEnv();
  for (const dir of absolutePathDirs(PATH)) {
    const candidate = path.join(dir, file);
    if (!isFile(candidate)) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // not executable
    }
  }
  return null;
}

export function windowsSystemProgram(name: string): string {
  return path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", name);
}

/**
 * Locates the Claude CLI executable across macOS, Windows, and Linux,
 * honoring CLAUDE_TEAMWORK_MOCK_BIN when set for deterministic verification.
 */
export function locateClaudeBinary(): string | null {
  const mockBin = process.env.CLAUDE_TEAMWORK_MOCK_BIN?.trim();
  if (mockBin) {
    const resolvedMock = path.resolve(mockBin);
    return isFile(resolvedMock) ? resolvedMock : null;
  }

  const win = isWindows();
  const env = buildEnrichedEnv();
  const pathStr = env.PATH || env.Path || "";
  const searchDirs = [
    ...absolutePathDirs(pathStr),
    ...getCandidateBinDirs(),
  ];

  const binaryNames = win
    ? ["claude.exe", "claude.cmd", "claude.bat", "claude"]
    : ["claude"];

  const seenDirs = new Set<string>();
  for (const dir of searchDirs) {
    const key = win ? dir.toLowerCase() : dir;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);

    for (const binName of binaryNames) {
      const candidate = path.join(dir, binName);
      if (isFile(candidate)) {
        return candidate;
      }
    }
  }

  // Additional npm global node_modules direct JS check on Windows
  if (win) {
    const userProfile = process.env.USERPROFILE || os.homedir();
    const appData = process.env.APPDATA || path.join(userProfile, "AppData", "Roaming");
    const directNpmCli = path.join(
      appData,
      "npm",
      "node_modules",
      "@anthropic-ai",
      "claude-code",
      "cli.js"
    );
    if (isFile(directNpmCli)) {
      return directNpmCli;
    }
  }

  return null;
}

/**
 * Checks if a file is a Node.js script (by extension or shebang) so it can be
 * executed directly via process.execPath across Windows and macOS without relying on chmod/cmd.exe.
 */
function isNodeScriptFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return true;
  }
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(64);
      const bytes = fs.readSync(fd, buf, 0, 64, 0);
      const head = buf.toString("utf8", 0, bytes);
      return head.startsWith("#!") && /\bnode\b/i.test(head.split(/\r?\n/, 1)[0] || "");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * On Windows, npm global wrappers (`claude.cmd`) delegate to a JS entrypoint or an .exe
 * (`"%~dp0\node_modules\@anthropic-ai\claude-code\cli.js" %*`, or `%dp0%` in newer npm).
 * Resolving it lets us start that file directly with `shell: false`,
 * completely avoiding cmd.exe quoting pitfalls and 8191-char command line limits.
 */
export function resolveWindowsCmdJsEntrypoint(cmdFilePath: string): string | null {
  try {
    const content = fs.readFileSync(cmdFilePath, "utf8");
    const cmdDir = path.dirname(cmdFilePath);
    const regex = /%(?:~dp0|dp0%)[\\/]?([^"\r\n]+?\.(?:[mc]?js|exe))\b/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      const rel = match[1].replace(/[\\/]+/g, path.sep);
      const candidate = path.resolve(cmdDir, rel);
      // The wrapper may also name the node.exe that runs the script
      if (path.basename(candidate).toLowerCase() !== "node.exe" && isFile(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore read errors and fall back to safe cmd.exe wrapper
  }
  return null;
}

/**
 * Safely quotes arguments for `cmd.exe /d /s /c ""cmdPath" "arg1" ..."` on Windows
 * when running a non-JS `.cmd` or `.bat` batch file without shell injection.
 * These are the rules of Rust's standard library for batch files (CVE-2024-24576), and they
 * need `/e:ON /v:OFF`:
 * - `""` keeps cmd.exe inside the quotes, and the program reads it as one quote.
 * - Backslashes before a quote are doubled, or the program would end the argument there.
 * - `%%` is not an escape on a command line. `%cd:~,%` expands to nothing, so what stays
 *   of `%%cd:~,%` is one `%` that no longer pairs with another.
 */
export function buildSafeWindowsCmdInvocation(cmdPath: string, args: string[]): string {
  const quoteForCmd = (val: string): string => {
    const cleaned = val
      .replace(/\0/g, "")
      .replace(/\r\n|\r|\n/g, " ") // a line break would end the command
      .replace(/(\\*)"/g, '$1$1""')
      .replace(/(\\+)$/, "$1$1")
      .replace(/%/g, "%%cd:~,%");
    return `"${cleaned}"`;
  };
  // Windows paths cannot have quotes
  if (cmdPath.includes('"')) throw new Error("The path of the CLI has a character that is not allowed.");
  const parts = [quoteForCmd(cmdPath), ...args.map(quoteForCmd)];
  return `"${parts.join(" ")}"`;
}

export interface SpawnClaudeOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  binaryPath?: string;
  /** Written to the child's stdin, which is then closed. Without it stdin stays closed. */
  stdinData?: string;
  /** Leaves stdin open after `stdinData`, for a CLI that asks questions while it works. */
  keepStdinOpen?: boolean;
}

export function resolveValidWorkingDirectory(requestedCwd?: string): string {
  if (requestedCwd && requestedCwd.trim()) {
    const resolved = path.resolve(requestedCwd.trim());
    try {
      if (fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    } catch {
      // fall through
    }
  }
  try {
    const procCwd = process.cwd();
    if (fs.statSync(procCwd).isDirectory()) {
      return procCwd;
    }
  } catch {
    // fall through
  }
  return os.homedir();
}

/**
 * Spawns the Claude CLI cleanly on macOS, Windows, and Linux:
 * - Closes stdin (`"ignore"`, or right after `stdinData`) so `claude -p` never hangs waiting for TTY input
 * - Sets `windowsHide: true` so no console window flashes on Windows
 * - Safely handles `.js`/`.mjs` scripts, `.exe` binaries, and Windows `.cmd` wrappers
 */
export function spawnClaudeProcess(
  args: string[],
  options: SpawnClaudeOptions = {}
): ChildProcess {
  const binaryPath = options.binaryPath || locateClaudeBinary();
  if (!binaryPath) {
    throw new Error(
      "Claude CLI binary not found. Please install Claude Code (`curl -fsSL https://claude.ai/install.sh | bash` on macOS or `irm https://claude.ai/install.ps1 | iex` on Windows)."
    );
  }

  const cwd = resolveValidWorkingDirectory(options.cwd);
  const env = buildEnrichedEnv(options.env);
  const win = isWindows();
  const lowerBin = binaryPath.toLowerCase();

  let command = binaryPath;
  let finalArgs = args;
  let windowsVerbatimArguments = false;

  // Inside the editor extension, process.execPath is Electron: it needs this flag to act as Node.
  const nodeFlag = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};

  if (isNodeScriptFile(binaryPath)) {
    command = process.execPath;
    Object.assign(env, nodeFlag);
    finalArgs = [binaryPath, ...args];
  } else if (win && (lowerBin.endsWith(".cmd") || lowerBin.endsWith(".bat"))) {
    const jsEntry = resolveWindowsCmdJsEntrypoint(binaryPath);
    if (jsEntry?.toLowerCase().endsWith(".exe")) {
      command = jsEntry;
    } else if (jsEntry) {
      command = process.execPath;
      Object.assign(env, nodeFlag);
      finalArgs = [jsEntry, ...args];
    } else {
      command = process.env.ComSpec || windowsSystemProgram("cmd.exe");
      finalArgs = ["/d", "/e:ON", "/v:OFF", "/s", "/c", buildSafeWindowsCmdInvocation(binaryPath, args)];
      windowsVerbatimArguments = true;
    }
  }

  const { stdinData } = options;
  const child = spawn(command, finalArgs, {
    cwd,
    env,
    stdio: [stdinData === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    windowsVerbatimArguments,
    detached: !win,
  });

  activeChildren.add(child);
  child.once("close", () => {
    activeChildren.delete(child);
  });
  child.once("error", () => {
    activeChildren.delete(child);
  });

  if (stdinData !== undefined && child.stdin) {
    // The CLI may exit before reading everything (EPIPE, or EOF on Windows). Its
    // exit code and stderr already report the failure, so this must not crash the server.
    child.stdin.on("error", () => {});
    child.stdin.write(stdinData, "utf8");
    if (!options.keepStdinOpen) child.stdin.end();
  }

  return child;
}

/** What an editor terminal needs to run a command the user must see and answer. */
export interface TerminalCommand {
  command: string;
  args: string[];
}

/**
 * How a terminal starts a CLI on `platform`. Nothing is started here.
 * `call` keeps cmd.exe from removing the quotes around a path with spaces.
 * The terminal quotes only what has spaces, so anything else that cmd.exe would read as
 * a command is refused.
 */
export function buildTerminalCommand(
  binaryPath: string,
  args: string[],
  platform: NodeJS.Platform = process.platform
): TerminalCommand {
  if (/\.[mc]?js$/i.test(binaryPath)) {
    // Not process.execPath: inside the editor that is Electron
    return { command: "node", args: [binaryPath, ...args] };
  }
  if (isWindows(platform) && /\.(cmd|bat)$/i.test(binaryPath)) {
    const unsafe = (text: string) =>
      /["%^\r\n]/.test(text) || (/[&|<>]/.test(text) && !/\s/.test(text));
    if ([binaryPath, ...args].some(unsafe)) {
      throw new Error(
        `This command cannot be started safely because its path has special characters: ${binaryPath}. Run it yourself in a terminal.`
      );
    }
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/c", "call", binaryPath, ...args],
    };
  }
  return { command: binaryPath, args };
}

/** How a terminal runs the official installer of Claude Code or of agy on `platform`. */
export function buildInstallCommand(
  platform: NodeJS.Platform = process.platform,
  provider: "claude" | "gemini" = "claude"
): TerminalCommand {
  let script: string | undefined;
  if (provider === "gemini") {
    script = AGY_INSTALL_COMMANDS[platform];
    if (!script) {
      throw new Error(
        "There is no official install command of the Antigravity CLI (agy) for this system. See https://antigravity.google/download."
      );
    }
  } else {
    const { mac, windows, linux } = INSTALL_COMMANDS;
    script = isWindows(platform) ? windows : platform === "darwin" ? mac : (linux ?? mac);
  }
  if (isWindows(platform)) {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
    };
  }
  return { command: "/bin/bash", args: ["-c", script] };
}

/**
 * Terminates an entire spawned Claude process tree across Windows (`taskkill /T /F`)
 * and POSIX (`SIGTERM` process group -> `SIGKILL` escalation).
 */
export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child || child.pid === undefined) return;
  const pid = child.pid;
  activeChildren.delete(child);

  if (isWindows()) {
    try {
      const killer = spawn(windowsSystemProgram("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
      killer.once("error", () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    return;
  }

  // POSIX: signal entire detached process group (-pid), falling back to direct child.kill
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
  }

  const timer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  }, 1500);
  timer.unref();
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function runClaudeQuickCommand(
  args: string[],
  binaryPath: string,
  timeoutMs = 4000,
  extraEnv?: Record<string, string | undefined>
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnClaudeProcess(args, { binaryPath, env: extraEnv });
    } catch (err) {
      resolve({
        code: -1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      finish(null);
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < 65536) {
        stdout += chunk.toString();
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 65536) {
        stderr += chunk.toString();
      }
    });
    child.once("error", (err) => {
      stderr += err.message;
      finish(-1);
    });
    child.once("close", (code) => {
      finish(code);
    });
  });
}

export function readJsonFileSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!isFile(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (stat.size > 5 * 1024 * 1024) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Claude Code asks for a theme and more the first time it opens in a terminal, before anything else. */
export function isFirstTerminalUse(): boolean {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim() || os.homedir();
  return readJsonFileSafe(path.join(dir, ".claude.json"))?.hasCompletedOnboarding !== true;
}

const SIGNED_OUT_HINT =
  "Click Sign in, or run `claude auth login` in a terminal, to use your Claude Pro/Max/Team account (or add an Anthropic API key in Settings).";

export interface LocalAuth {
  authenticated: boolean;
  hint: string;
  /** True for a key or provider. A saved profile may be left over from an expired sign-in. */
  certain: boolean;
}

function checkLocalConfigAuth(configuredApiKey?: string): LocalAuth {
  if (configuredApiKey && configuredApiKey.trim()) {
    return {
      authenticated: true,
      hint: "Authenticated via plugin Anthropic API key",
      certain: true,
    };
  }
  if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim()) {
    return {
      authenticated: true,
      hint: "Authenticated via ANTHROPIC_API_KEY environment variable",
      certain: true,
    };
  }

  const home = os.homedir();
  const settingsJson = readJsonFileSafe(path.join(home, ".claude", "settings.json"));
  if (settingsJson) {
    const envBlock =
      settingsJson.env && typeof settingsJson.env === "object"
        ? (settingsJson.env as Record<string, unknown>)
        : null;
    if (
      settingsJson.apiKeyHelper ||
      (envBlock &&
        (envBlock.ANTHROPIC_API_KEY ||
          envBlock.CLAUDE_CODE_USE_BEDROCK ||
          envBlock.CLAUDE_CODE_USE_VERTEX))
    ) {
      return {
        authenticated: true,
        hint: "Authenticated via ~/.claude/settings.json provider configuration",
        certain: true,
      };
    }
  }

  const claudeJson = readJsonFileSafe(path.join(home, ".claude.json"));
  if (claudeJson) {
    if (
      claudeJson.oauthAccount ||
      claudeJson.primaryApiKey ||
      claudeJson.claudeAiOauth ||
      claudeJson.storedClaudeAiLogin === true
    ) {
      return {
        authenticated: true,
        hint: "Logged in via local Claude Code profile (~/.claude.json)",
        certain: false,
      };
    }
  }

  const credentialsJson = readJsonFileSafe(
    path.join(home, ".claude", ".credentials.json")
  );
  if (credentialsJson && Object.keys(credentialsJson).length > 0) {
    return {
      authenticated: true,
      hint: "Authenticated via Claude Code credentials store",
      certain: false,
    };
  }

  return {
    authenticated: false,
    hint: SIGNED_OUT_HINT,
    certain: false,
  };
}

/**
 * Decides with the output of `claude auth status`, which prints JSON (and exits with 1
 * when signed out). Without a clear answer, what was found on this computer counts.
 */
export function resolveAuth(
  local: LocalAuth,
  statusOutput: string
): { authenticated: boolean; hint: string } {
  const fallback = { authenticated: local.authenticated, hint: local.hint };
  if (local.certain) return fallback;
  let status: Record<string, unknown> | null;
  try {
    status = JSON.parse(statusOutput) as Record<string, unknown> | null;
  } catch {
    return fallback;
  }
  if (status?.loggedIn === false) return { authenticated: false, hint: SIGNED_OUT_HINT };
  if (status?.loggedIn !== true) return fallback;
  const method = typeof status.authMethod === "string" ? status.authMethod : "Claude CLI";
  const tier = typeof status.subscriptionType === "string" ? ` (${status.subscriptionType})` : "";
  return { authenticated: true, hint: `Signed in via ${method}${tier}` };
}

let cachedCliDetection: {
  key: string;
  expiresAt: number;
  info: CliInfo;
} | null = null;

export function invalidateCliCache(): void {
  cachedCliDetection = null;
}

/**
 * Detects whether Claude CLI is installed, resolves its version safely,
 * checks authentication state, and returns cross-platform install guidance.
 */
export async function detectClaudeCli(
  configuredApiKey?: string,
  forceRefresh = false
): Promise<CliInfo> {
  const mockBin = process.env.CLAUDE_TEAMWORK_MOCK_BIN?.trim() || "";
  const hasKey = Boolean(
    (configuredApiKey && configuredApiKey.trim()) ||
      (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim())
  );
  const cacheKey = `${mockBin}|${hasKey}`;

  if (
    !forceRefresh &&
    cachedCliDetection &&
    cachedCliDetection.key === cacheKey &&
    Date.now() < cachedCliDetection.expiresAt
  ) {
    return cachedCliDetection.info;
  }

  const binaryPath = locateClaudeBinary();
  if (!binaryPath) {
    const missingInfo: CliInfo = {
      installed: false,
      binaryPath: null,
      version: null,
      authenticated: false,
      authHint: isWindows()
        ? `Claude CLI not detected. Run \`${INSTALL_COMMANDS.windows}\` in PowerShell (or \`${INSTALL_COMMANDS.windowsNpm}\`), then click Sign in or run \`claude auth login\`.`
        : `Claude CLI not detected. Run \`${INSTALL_COMMANDS.mac}\` in Terminal, then click Sign in or run \`claude auth login\`.`,
      platform: process.platform,
      installCommands: INSTALL_COMMANDS,
    };
    cachedCliDetection = {
      key: cacheKey,
      expiresAt: Date.now() + 5000,
      info: missingInfo,
    };
    return missingInfo;
  }

  const verRes = await runClaudeQuickCommand(["--version"], binaryPath, 4500);
  const combinedOut = `${verRes.stdout}\n${verRes.stderr}`.trim();
  const versionMatch = combinedOut.match(/\b(\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)\b/i);
  const version =
    versionMatch?.[1] ||
    (combinedOut.split(/\r?\n/)[0]?.trim().slice(0, 64) || null);
  const installed = verRes.code === 0 || Boolean(version);

  let authenticated = false;
  let authHint = "";

  if (mockBin && installed) {
    authenticated = true;
    authHint = "Connected via mock Claude CLI (CLAUDE_TEAMWORK_MOCK_BIN)";
  } else if (installed) {
    const localAuth = checkLocalConfigAuth(configuredApiKey);
    const status = localAuth.certain
      ? null
      : await runClaudeQuickCommand(["auth", "status"], binaryPath, 3000);
    ({ authenticated, hint: authHint } = resolveAuth(
      localAuth,
      status && !status.timedOut ? status.stdout : ""
    ));
  } else {
    authHint = `Found binary at ${binaryPath}, but \`claude --version\` failed (${combinedOut || "exit " + verRes.code}).`;
  }

  const info: CliInfo = {
    installed,
    binaryPath,
    version,
    authenticated,
    authHint,
    platform: process.platform,
    installCommands: INSTALL_COMMANDS,
  };

  cachedCliDetection = {
    key: cacheKey,
    expiresAt: Date.now() + 10000,
    info,
  };
  return info;
}
