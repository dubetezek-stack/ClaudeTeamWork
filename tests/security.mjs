#!/usr/bin/env node
/** Security tests for the server. They use a fake CLI and no network, never the user's account. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-security-"));
const posix = process.platform !== "win32";

async function load(entry) {
  const outfile = path.join(tmp, `${path.basename(entry, ".ts")}.mjs`);
  await esbuild.build({
    entryPoints: [path.join(root, "src", "server", entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "error",
  });
  return import(pathToFileURL(outfile).href);
}

const callsFile = path.join(tmp, "calls.jsonl");
const fakeCli = path.join(tmp, "fake-claude.mjs");
fs.writeFileSync(
  fakeCli,
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
console.log(JSON.stringify({ type: "result", subtype: "success", result: "ok", session_id: "fake" }));
`
);
process.env.CLAUDE_TEAMWORK_MOCK_BIN = fakeCli;
delete process.env.ANTHROPIC_API_KEY;

const platform = await load("platform.ts");
const { ChatSessionManager, readOnlyArgs, savedPermissionMode, writeAttachments } = await load("chat-runner.ts");
const { TeamworkEngine } = await load("teamwork-engine.ts");
const { listAllWorkspaceFiles } = await load("workspace-files.ts");
const { loadNativeSession } = await load("claude-history.ts");
const models = await load("models.ts");

const modeOf = (file) => fs.statSync(file).mode & 0o777;
let count = 0;
function newDir() {
  const dir = path.join(tmp, `case-${(count += 1)}`);
  fs.mkdirSync(dir);
  return dir;
}

async function until(check, what) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** The arguments the fake CLI got for one chat message. */
async function chatArgs(prompt, permissionMode) {
  fs.rmSync(callsFile, { force: true });
  const dir = newDir();
  const chat = new ChatSessionManager(path.join(dir, "data"));
  const { sessionId } = chat.sendMessage(
    { prompt, permissionMode },
    { model: "default", permissionMode: "edit", workspacePath: dir }
  );
  await until(() => chat.pollSession(sessionId).session.status !== "running", "the chat");
  return JSON.parse(fs.readFileSync(callsFile, "utf8").trim().split("\n")[0]);
}

/** Reads a command line as cmd.exe and then a Windows program do. */
function readWindowsCommand(line) {
  assert.ok(line.startsWith('"') && line.endsWith('"'));
  // cmd.exe expands %name% from left to right, also inside quotes; %cd:~,% is always empty
  const inner = line
    .slice(1, -1)
    .replace(/%([^%]+)%/g, (_, name) => (name === "cd:~," ? "" : `EXPANDED(${name})`));
  let quoted = false;
  for (const char of inner) {
    if (char === '"') quoted = !quoted;
    else assert.ok(quoted || char === " ", `"${char}" is outside the quotes for cmd.exe`);
  }
  const args = [];
  let current = null;
  let open = false;
  for (let i = 0; i < inner.length; i += 1) {
    const slashes = /^\\*/.exec(inner.slice(i))[0].length;
    if (slashes > 0) {
      const beforeQuote = inner[i + slashes] === '"';
      current = (current ?? "") + "\\".repeat(beforeQuote ? Math.floor(slashes / 2) : slashes);
      i += slashes - 1;
      if (beforeQuote && slashes % 2 === 1) {
        current += '"';
        i += 1;
      }
    } else if (inner[i] === '"') {
      current ??= "";
      if (open && inner[i + 1] === '"') {
        current += '"';
        i += 1;
      } else open = !open;
    } else if (inner[i] === " " && !open) {
      if (current !== null) args.push(current);
      current = null;
    } else current = (current ?? "") + inner[i];
  }
  if (current !== null) args.push(current);
  return args;
}

const tests = {
  "data files and folders are private, also those of earlier versions"() {
    if (!posix) return;
    const data = path.join(newDir(), "data");
    fs.mkdirSync(path.join(data, "chat-attachments"), { recursive: true, mode: 0o755 });
    const names = ["config.json", "sessions.json", "team-runs.json", "shared-context.json", "plan-limits.json"];
    for (const name of names) fs.writeFileSync(path.join(data, name), "[]", { mode: 0o644 });
    fs.writeFileSync(path.join(data, "other.txt"), "x", { mode: 0o644 });

    new ChatSessionManager(data);
    for (const name of names) assert.equal(modeOf(path.join(data, name)), 0o600, name);
    assert.equal(modeOf(path.join(data, "other.txt")), 0o644);
    assert.equal(modeOf(data), 0o700);
    assert.equal(modeOf(path.join(data, "chat-attachments")), 0o700);

    const open = path.join(data, "sessions.json");
    fs.chmodSync(open, 0o644);
    platform.writePrivateFile(open, "[]");
    assert.equal(modeOf(open), 0o600);
  },

  "attachments are private and stay in their folder"() {
    const dir = path.join(newDir(), "attachments", "chat");
    const names = ["../../evil.txt", "..\\..\\evil.txt", "/etc/passwd", ".."];
    const saved = writeAttachments(dir, names.map((name) => ({ meta: { name }, bytes: Buffer.from("x") })));
    for (const { path: file } of saved) {
      assert.equal(path.dirname(file), dir);
      if (posix) assert.equal(modeOf(file), 0o600);
    }
    if (posix) assert.equal(modeOf(dir), 0o700);
  },

  "deleting a chat never leaves the attachments folder"() {
    const base = newDir();
    const data = path.join(base, "data");
    const keep = path.join(base, "keep.txt");
    fs.mkdirSync(path.join(data, "chat-attachments"), { recursive: true });
    fs.writeFileSync(keep, "x");
    const ids = ["../..", "..", ""];
    fs.writeFileSync(path.join(data, "sessions.json"), JSON.stringify(ids.map((id) => ({ id, items: [] }))));
    const chat = new ChatSessionManager(data);
    for (const id of ids) chat.deleteSession(id);
    assert.ok(fs.existsSync(keep));
    assert.ok(fs.existsSync(path.join(data, "chat-attachments")));
  },

  "a saved run whose ID is a path is ignored"() {
    const data = newDir();
    const runs = ["../../evil", "run_ok"].map((id) => ({
      run: { id, status: "done", updatedAt: new Date().toISOString() }, members: [], board: [],
    }));
    fs.writeFileSync(path.join(data, "team-runs.json"), JSON.stringify(runs));
    assert.deepEqual(new TeamworkEngine(data).listSummaries().map((r) => r.id), ["run_ok"]);
  },

  async "a history ID cannot be a path"() {
    const base = newDir();
    process.env.CLAUDE_CONFIG_DIR = base;
    for (const id of ["../../secret", "..", "a/b/c/d/e/f"]) assert.equal(await loadNativeSession(base, id), null);
    delete process.env.CLAUDE_CONFIG_DIR;
  },

  "arguments reach a Windows batch file unchanged and cannot run commands"() {
    const cmd = "C:\\Users\\a b\\claude.cmd";
    const args = [
      "-p", 'say "hi" & calc', '" & calc & "', 'x\\" --dangerously-skip-permissions "', "%PATH% 100%",
      "ends with \\", "a^b|c>d<e", "%cd%\\", '\\\\"',
    ];
    const line = platform.buildSafeWindowsCmdInvocation(cmd, args);
    assert.deepEqual(readWindowsCommand(line), [cmd, ...args]);
    assert.ok(!/[\r\n]/.test(platform.buildSafeWindowsCmdInvocation(cmd, ["a\r\nb\rc\nd"])));
    assert.throws(() => platform.buildSafeWindowsCmdInvocation('C:\\"x.cmd', []), /not allowed/);
  },

  "a terminal command with an unsafe path is refused"() {
    const build = (file) => platform.buildTerminalCommand(file, ["auth", "login"], "win32");
    for (const file of ["C:\\a&calc\\claude.cmd", "C:\\%PATH%\\claude.cmd", 'C:\\a" & b\\claude.cmd']) {
      assert.throws(() => build(file), /cannot be started safely/);
    }
    for (const file of ["C:\\Program Files (x86)\\claude.cmd", "C:\\A & B\\claude.cmd"]) {
      assert.equal(build(file).args[3], file);
    }
  },

  "npm wrappers, old and new, are started without cmd.exe"() {
    const dir = newDir();
    for (const name of ["cli.js", "claude.exe", "node.exe"]) fs.writeFileSync(path.join(dir, name), "");
    const resolve = (content) => {
      fs.writeFileSync(path.join(dir, "claude.cmd"), content);
      return platform.resolveWindowsCmdJsEntrypoint(path.join(dir, "claude.cmd"));
    };
    assert.equal(resolve('@"%~dp0\\cli.js" %*'), path.join(dir, "cli.js"));
    const newer = 'SET dp0=%~dp0\r\nSET "_prog=%dp0%\\node.exe"\r\n"%_prog%"  "%dp0%\\cli.js" %*';
    assert.equal(resolve(newer), path.join(dir, "cli.js"));
    assert.equal(resolve('"%dp0%\\claude.exe"   %*'), path.join(dir, "claude.exe"));
    assert.equal(resolve('"%dp0%\\node.exe" %*'), null);
  },

  "relative PATH entries are not searched"() {
    const abs = path.resolve(tmp);
    const value = [".", "", "node_modules/.bin", abs].join(path.delimiter);
    assert.deepEqual(platform.absolutePathDirs(value), [abs]);
  },

  async "listing files does not run a program named by the project"() {
    if (!posix || !platform.findProgram("git")) return;
    const ws = newDir();
    const git = (...args) => execFileSync("git", args, { cwd: ws, stdio: "ignore" });
    git("init");
    fs.writeFileSync(path.join(ws, "a.txt"), "x");
    git("add", "a.txt");
    const marker = path.join(tmp, "fsmonitor-ran");
    const hook = path.join(ws, "hook.sh");
    fs.writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    git("config", "core.fsmonitor", hook);
    git("ls-files", "--others");
    assert.ok(fs.existsSync(marker), "without the protection git runs it");
    fs.rmSync(marker);
    assert.deepEqual((await listAllWorkspaceFiles(ws)).sort(), ["a.txt", "hook.sh"]);
    assert.ok(!fs.existsSync(marker));
  },

  async "plan mode denies edits and commands, whatever the saved rules allow"() {
    const plan = await chatArgs("hi", "plan");
    assert.equal(plan[plan.indexOf("--disallowedTools") + 1], "Edit,Write,NotebookEdit,Bash");
    const edit = await chatArgs("hi", "edit");
    assert.equal(edit[edit.indexOf("--disallowedTools") + 1], "AskUserQuestion,EnterPlanMode,ExitPlanMode");
    assert.deepEqual(readOnlyArgs("Read,Glob,Grep,Bash"), []);
  },

  async "a prompt cannot be read as an option of the CLI"() {
    const args = await chatArgs("--dangerously-skip-permissions", "plan");
    assert.ok(!args.includes("--dangerously-skip-permissions"));
    assert.equal(args[1], " --dangerously-skip-permissions");
  },

  "an unknown saved mode does not become full"() {
    for (const value of [undefined, null, "FULL", "root", {}]) assert.equal(savedPermissionMode(value), "edit");
    for (const mode of ["plan", "edit", "auto", "full"]) assert.equal(savedPermissionMode(mode), mode);
  },

  "agents run without the API key in the environment of their commands"() {
    assert.deepEqual(platform.apiKeyEnv(" k "), { ANTHROPIC_API_KEY: "k", CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" });
    assert.deepEqual(platform.apiKeyEnv(" "), {});
  },

  async "the API key goes only to Anthropic, and redirects are not followed"() {
    const requests = [];
    const original = https.request;
    https.request = (options, onResponse) => {
      requests.push(options);
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 302;
        res.headers = { location: "https://evil.example/" };
        onResponse(res);
        res.emit("end");
      };
      return req;
    };
    try {
      const failed = (error) => !error.message.includes("sk-secret");
      await assert.rejects(models.fetchAnthropicApiModels("sk-secret"), failed);
      await assert.rejects(models.fetchPublicCatalogModels(), failed);
    } finally {
      https.request = original;
    }
    assert.deepEqual(requests.map((r) => r.hostname), ["api.anthropic.com", "openrouter.ai"]);
    assert.equal(requests[0].headers["x-api-key"], "sk-secret");
    assert.ok(!JSON.stringify(requests[1]).includes("sk-secret"));
  },
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error.stack}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : `${Object.keys(tests).length} security tests passed`);
process.exit(failed ? 1 : 0);
