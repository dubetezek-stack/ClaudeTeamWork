#!/usr/bin/env node
/**
 * Security tests for the extension host, the panel's bridge and the plugin installer.
 * `vscode` and the server are stubs, so no editor, Claude account or network is used.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-security-ui-")));
const require = createRequire(import.meta.url);

/** Bundles the real extension. With `windows`, it sees Windows paths and a fake disk. */
async function loadExtension(name, { folders, windows = false }) {
  const seen = { infos: [], reply: {}, secrets: new Map(), tools: [], opened: [], warnings: [], terminals: [], created: [], shown: 0, disk: [], answer: undefined };
  globalThis.__stub = globalThis.__stub ?? {};
  const disk = (p) => (seen.disk.push(p), p);
  globalThis.__stub[name] = {
    fs: { existsSync: (p) => Boolean(disk(p)), realpathSync: { native: disk } },
    ServerClient: class {
      async callTool(tool, args) {
        seen.tools.push([tool, args]);
        return { structuredContent: { command: "/bin/fake", args: [], env: {}, ...seen.reply } };
      }
      async dispose() {}
    },
    vscode: {
      workspace: { workspaceFolders: folders.map((fsPath) => ({ uri: { fsPath } })) },
      window: {
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
        onDidCloseTerminal: (handler) => ((seen.closeTerminal = handler), { dispose() {} }),
        registerWebviewViewProvider: (_id, provider) => ((seen.provider = provider), { dispose() {} }),
        createTerminal: (options) => {
          const terminal = { show: () => void seen.shown++ };
          seen.terminals.push(options);
          seen.created.push(terminal);
          return terminal;
        },
        showErrorMessage: () => {},
        showInformationMessage: async (text) => void seen.infos.push(text),
        showWarningMessage: async (...args) => (seen.warnings.push(args), seen.answer),
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async (_command, uri) => void seen.opened.push(uri.fsPath),
      },
      env: { openExternal: async () => {} },
      Uri: { file: (fsPath) => ({ fsPath }), joinPath: (base) => base, parse: (value) => ({ value }) },
      Position: class {},
      Range: class {},
      Disposable: class {
        dispose() {}
      },
    },
  };
  const stub = (key) => ({ contents: `module.exports = globalThis.__stub.${name}.${key}`, loader: "js" });
  const outfile = path.join(tmp, `${name}.cjs`);
  await esbuild.build({
    entryPoints: [path.join(root, "src", "extension", "extension.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "error",
    plugins: [
      {
        name: "stubs",
        setup(build) {
          build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "stub" }));
          build.onResolve({ filter: /server-client$/ }, () => ({ path: "server", namespace: "stub" }));
          build.onResolve({ filter: /\/updater$/ }, () => ({ path: "updater", namespace: "stub" }));
          if (windows) {
            build.onResolve({ filter: /^node:(fs|path)$/ }, ({ path: id }) => ({ path: id, namespace: "stub" }));
          }
          build.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: id }) => {
            if (id === "vscode") return stub("vscode");
            if (id === "updater") return { contents: "exports.Updater = class { start() {} }", loader: "js" };
            if (id === "node:fs") return stub("fs");
            if (id === "node:path") return { contents: `module.exports = require("path").win32`, loader: "js" };
            return { contents: `exports.ServerClient = globalThis.__stub.${name}.ServerClient`, loader: "js" };
          });
        },
      },
    ],
  });

  require(outfile).activate({
    globalStorageUri: { fsPath: tmp },
    secrets: {
      get: async (k) => seen.secrets.get(k),
      store: async (k, v) => void seen.secrets.set(k, v),
      delete: async (k) => void seen.secrets.delete(k),
      onDidChange: () => ({ dispose() {} }),
    },
    asAbsolutePath: (p) => p,
    extensionUri: {},
    subscriptions: [],
  });
  const replies = [];
  let receive;
  seen.provider.resolveWebviewView({
    webview: {
      cspSource: "stub:",
      asWebviewUri: () => "stub:",
      postMessage: (message) => replies.push(message),
      onDidReceiveMessage: (handler) => ((receive = handler), { dispose() {} }),
    },
    onDidDispose() {},
  });
  return {
    seen,
    replies,
    /** A second view of the panel, which hears what the first one changed. */
    addView: (postMessage) =>
      seen.provider.resolveWebviewView({
        webview: {
          cspSource: "stub:",
          asWebviewUri: () => "stub:",
          postMessage,
          onDidReceiveMessage: () => ({ dispose() {} }),
        },
        onDidDispose() {},
      }),
    remoteControl: (sessionId) => receive({ type: "remoteControl", sessionId }),
    call: async (tool, args = {}) => {
      await receive({ type: "callTool", id: 1, name: tool, args });
      return replies.pop();
    },
    signIn: () => receive({ type: "signIn", provider: "claude", action: "login" }),
    /** Returns the paths that were opened. */
    open: async (file, cwd, answer) => {
      seen.opened.length = seen.warnings.length = seen.disk.length = 0;
      seen.answer = answer;
      await receive({ type: "openFile", path: file, cwd });
      return [...seen.opened];
    },
  };
}

async function testTools(ext) {
  // Every tool named in the interface must still work, or the allow list broke a feature
  const ui = fs.readFileSync(path.join(root, "src", "ui", "main.ts"), "utf8");
  const used = new Set([...ui.matchAll(/"(app_\w+)"/g)].map((m) => m[1]));
  used.delete("app_sign_in");
  assert.ok(used.size > 10);
  for (const tool of used) assert.equal((await ext.call(tool)).type, "toolResult", tool);
  assert.equal((await ext.call("app_sign_in", { action: "check" })).type, "toolResult");

  const before = ext.seen.tools.length;
  for (const [tool, args] of [
    ["app_sign_in", { action: "login" }],
    ["app_sign_in", { action: "install" }],
    ["app_sign_in", undefined],
    ["open_claude_teamwork", {}],
    ["constructor", {}],
  ]) {
    assert.equal((await ext.call(tool, args)).type, "toolError", tool);
  }
  assert.equal(ext.seen.tools.length, before, "a refused call must not reach the server");

  await ext.signIn();
  assert.deepEqual(ext.seen.tools.at(-1), ["app_sign_in", { provider: "claude", action: "login" }]);
  assert.equal(ext.seen.terminals.length, 1);
}

/** The cloud list is only read, and opening a session needs no terminal. */
async function testCloudTools(ext) {
  ext.replies.length = 0;
  assert.equal((await ext.call("app_cloud_list")).type, "toolResult");
  assert.ok(!ext.replies.some((r) => r.type === "changed"));
  assert.equal((await ext.call("app_cloud_open", { cloudSessionId: "session_1" })).type, "toolResult");
  assert.equal(ext.seen.terminals.length, 1, "no terminal is opened");
}

/** The key goes to the editor's secret storage, and one from an old settings file moves there. */
async function testApiKey(ext) {
  await ext.call("app_save_config", { anthropicApiKey: " k1 " });
  assert.deepEqual([...ext.seen.secrets.values()], ["k1"]);
  await ext.call("app_save_config", { effort: "low" });
  assert.equal(ext.seen.secrets.size, 1);
  await ext.call("app_save_config", { anthropicApiKey: "" });
  assert.equal(ext.seen.secrets.size, 0);

  const outfile = path.join(tmp, "api-key.cjs");
  await esbuild.build({
    entryPoints: [path.join(root, "src", "extension", "api-key.ts")],
    bundle: true, platform: "node", format: "cjs", outfile, logLevel: "error",
  });
  const { ApiKeyVault } = require(outfile);
  const configDir = fs.mkdtempSync(path.join(tmp, "vault-"));
  const file = path.join(configDir, "config.json");
  const old = JSON.stringify({ effort: "low", anthropicApiKey: "old" });
  const stored = new Map();
  const secrets = { get: async (k) => stored.get(k), store: async (k, v) => void stored.set(k, v) };
  fs.writeFileSync(file, old);
  const broken = { ...secrets, store: async () => { throw new Error("locked"); } };
  assert.equal(await new ApiKeyVault({ secrets: broken, configDir, log() {} }).read(), "old");
  assert.equal(fs.readFileSync(file, "utf8"), old, "a key that could not be moved stays");
  const vault = new ApiKeyVault({ secrets, configDir, log() {} });
  assert.equal(await vault.read(), "old");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { effort: "low" });
  assert.equal(await vault.read(), "old");
}

/** The other views read their lists again after a resume. */
async function testResume(ext) {
  for (const [tool, args] of [
    ["app_chat_resume", { sessionId: "a" }],
    ["app_team_resume", { runId: "r" }],
  ]) {
    const other = [];
    ext.addView((message) => other.push(message));
    assert.equal((await ext.call(tool, args)).type, "toolResult", tool);
    assert.deepEqual(ext.seen.tools.at(-1), [tool, args]);
    assert.deepEqual(other, [{ type: "changed" }], tool);
  }
}

async function testRemoteControl(ext) {
  const before = ext.seen.tools.length;
  assert.equal((await ext.call("app_remote_control", { sessionId: "a", action: "start" })).type, "toolError");
  assert.equal(ext.seen.tools.length, before, "the panel must not get commands");

  const terminals = ext.seen.terminals.length;
  await Promise.all([ext.remoteControl("a"), ext.remoteControl("a")]);
  await ext.remoteControl("a");
  assert.equal(ext.seen.terminals.length, terminals + 1, "one terminal per chat");
  assert.equal(ext.seen.terminals.at(-1).name, "Remote Control");
  assert.deepEqual(ext.seen.tools.slice(before), [["app_remote_control", { sessionId: "a", action: "start" }]]);

  assert.equal((await ext.call("app_chat_send", { sessionId: "a", prompt: "x" })).type, "toolError");
  assert.equal((await ext.call("app_chat_send", { sessionId: "b", prompt: "x" })).type, "toolResult");

  ext.replies.length = 0;
  ext.seen.closeTerminal(ext.seen.created.at(-1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ext.seen.tools.at(-1), ["app_remote_control", { sessionId: "a", action: "sync" }]);
  assert.deepEqual(ext.replies, [{ type: "remoteControlFinished", sessionId: "a" }]);
  assert.equal((await ext.call("app_chat_send", { sessionId: "a", prompt: "x" })).type, "toolResult");
}

async function testOpenFile(ext, project) {
  const inside = path.join(project, "a.ts");
  const outside = path.join(tmp, "outside.txt");
  const sibling = path.join(tmp, "project-other", "b.ts");
  for (const file of [inside, outside, sibling]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  }

  assert.deepEqual(await ext.open("a.ts:3:2"), [inside]);
  assert.equal(ext.seen.warnings.length, 0, "a project file needs no question");
  assert.deepEqual(await ext.open("b.ts", path.dirname(sibling)), [sibling]);
  assert.equal(ext.seen.warnings.length, 0, "nor does a file of the panel's folder");

  for (const file of [outside, "../outside.txt", sibling]) {
    assert.deepEqual(await ext.open(file), [], file);
    assert.equal(ext.seen.warnings[0][1].modal, true);
  }
  assert.deepEqual(await ext.open(outside, undefined, "Open"), [outside]);

  if (process.platform !== "win32") {
    fs.symlinkSync(outside, path.join(project, "link.txt"));
    assert.deepEqual(await ext.open("link.txt"), []);
    assert.equal(ext.seen.warnings[0][1].modal, true, "a link to the outside must ask");
  }
}

async function testNetworkPaths() {
  const local = await loadExtension("winLocal", { folders: ["C:\\work"], windows: true });
  assert.deepEqual(await local.open("src\\a.ts:4"), ["C:\\work\\src\\a.ts"]);
  for (const [file, cwd] of [
    ["\\\\evil\\share\\a.ts"],
    ["//evil/share/a.ts:3"],
    ["\\/evil/share/a.ts"],
    ["\\\\?\\UNC\\evil\\share\\a.ts"],
    ["\\\\.\\pipe\\x"],
    ["//?/C:/work/a.ts"],
    ["a.ts", "\\\\evil\\share"],
  ]) {
    assert.deepEqual(await local.open(file, cwd, "Open"), [], file);
    assert.deepEqual(local.seen.disk, [], `${file} must be refused before any file access`);
  }

  const network = await loadExtension("winNetwork", { folders: ["\\\\nas\\team\\app"], windows: true });
  assert.deepEqual(await network.open("a.ts"), ["\\\\nas\\team\\app\\a.ts"]);
  assert.deepEqual(await network.open("//nas/team/app/a.ts"), ["\\\\nas\\team\\app\\a.ts"]);
  for (const file of ["\\\\evil\\share\\a.ts", "..\\other\\a.ts", "\\\\?\\UNC\\nas\\team\\app\\a.ts"]) {
    assert.deepEqual(await network.open(file, undefined, "Open"), [], file);
    assert.deepEqual(network.seen.disk, []);
  }
}

async function testBridge() {
  const outfile = path.join(tmp, "bridge.cjs");
  await esbuild.build({
    entryPoints: [path.join(root, "src", "ui", "bridge.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "error",
  });
  const { bridge } = require(outfile);
  const uris = [];
  bridge.connected = true;
  bridge.app.request = async ({ params }) => (uris.push(params.uri), {});
  const open = async (file, workspace) => {
    uris.length = 0;
    await bridge.openFileInSidePane(file, workspace);
    return uris[0];
  };
  for (const file of [
    "\\\\evil\\share\\a.ts",
    "//evil/share/a.ts",
    "file://evil/share/a.ts",
    "file:////evil/share/a.ts",
    "file:///%5Cevil/share/a.ts",
    "file:///%zz",
  ]) {
    assert.equal(await open(file, "C:\\work"), undefined, file);
  }
  assert.equal(await open("\\\\nas\\app\\..\\x\\a.ts", "\\\\nas\\app"), undefined);
  assert.equal(await open("\\\\nas\\app\\a.ts", "\\\\nas\\app"), "file://nas/app/a.ts");
  assert.equal(await open("src/a.ts:3", "/work"), "file:///work/src/a.ts");
  assert.equal(await open("file:///work/a.ts", "/work"), "file:///work/a.ts");
}

function testInstaller() {
  const source = path.join(tmp, "source");
  for (const file of ["dist/server.cjs", "dist/app.html", "assets/logo.svg", "skills/claude-teamwork/SKILL.md", "README.md"]) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), "x");
  }
  for (const file of ["install.mjs", "plugin.json", "mcp_config.json"]) {
    fs.copyFileSync(path.join(root, file), path.join(source, file));
  }
  const install = (target) =>
    spawnSync(process.execPath, [path.join(source, "install.mjs"), "--target", target], { encoding: "utf8" }).status;

  const mine = path.join(tmp, "my-app", "dist", "keep.txt");
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  fs.writeFileSync(mine, "x");
  assert.equal(install(path.join(tmp, "my-app")), 1);
  assert.ok(fs.existsSync(mine), "another project's dist must survive");

  assert.equal(install(source), 1);
  assert.equal(install(path.join(source, "dist", "x")), 1);
  assert.ok(fs.existsSync(path.join(source, "dist", "server.cjs")));

  const target = path.join(tmp, "plugin");
  assert.equal(install(target), 0);
  fs.writeFileSync(path.join(target, "dist", "old.js"), "x");
  assert.equal(install(target), 0, "an update must work");
  assert.ok(!fs.existsSync(path.join(target, "dist", "old.js")));
}

try {
  const project = path.join(tmp, "project");
  fs.mkdirSync(project);
  const ext = await loadExtension("local", { folders: [project] });
  await testTools(ext);
  await testResume(ext);
  await testApiKey(ext);
  await testCloudTools(ext);
  await testRemoteControl(ext);
  await testOpenFile(ext, project);
  await testNetworkPaths();
  await testBridge();
  testInstaller();
  console.log("security-ui: all tests passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
