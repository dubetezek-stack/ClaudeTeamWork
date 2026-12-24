#!/usr/bin/env node
/** The automatic update. `vscode` and `fetch` are stubs: nothing is downloaded or installed. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-updater-test-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

const VSIX = Buffer.from("a fake vsix");
const PAGE = "https://github.com/dubetezek-stack/ClaudeTeamWork/releases";
const release = (tag, file = {}) => ({
  tag_name: tag,
  assets: [
    {
      name: "claude-teamwork.vsix",
      browser_download_url: `${PAGE}/download/${tag}/claude-teamwork.vsix`,
      digest: `sha256:${createHash("sha256").update(VSIX).digest("hex")}`,
      ...file,
    },
  ],
});

let seen;
globalThis.__vscode = {
  ExtensionMode: { Production: 1, Development: 2 },
  ProgressLocation: { Window: 10, Notification: 15 },
  Uri: { file: (fsPath) => ({ fsPath }), parse: (value) => value },
  env: { openExternal: async (url) => void seen.urls.push(url) },
  ConfigurationTarget: { Global: 1 },
  workspace: {
    getConfiguration: () => ({
      get: () => seen.enabled,
      update: async (key, value, target) => {
        assert.deepEqual([key, target], ["checkForUpdates", 1]);
        if (seen.refuse) throw new Error("refused");
        seen.enabled = value;
      },
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  window: {
    withProgress: (_options, task) => task(),
    showInformationMessage: async (text) => (seen.messages.push(text), seen.answers.shift()),
    showErrorMessage: async (text) => void seen.errors.push(text),
  },
  commands: {
    executeCommand: async (command, uri) => {
      if (command === "workbench.action.reloadWindow") return void seen.reloads++;
      assert.equal(command, "workbench.extensions.installExtension");
      if (seen.refuse) throw new Error("refused");
      seen.installed.push(fs.readFileSync(uri.fsPath));
      seen.file = uri.fsPath;
    },
  },
};

const outfile = path.join(tmp, "updater.cjs");
await esbuild.build({
  entryPoints: [path.join(root, "src", "extension", "updater.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "error",
  plugins: [
    {
      name: "vscode",
      setup(build) {
        build.onResolve({ filter: /^vscode$/ }, () => ({ path: "vscode", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = globalThis.__vscode" }));
      },
    },
  ],
});
const { Updater, isNewer, readRelease } = createRequire(import.meta.url)(outfile);

function setup({ latest = release("v1.10.0"), body = VSIX, id = "local.claude-teamwork", mode = 1, ...rest } = {}) {
  seen = { enabled: true, answers: [], messages: [], errors: [], installed: [], urls: [], fetched: [], states: [], reloads: 0, ...rest };
  const state = new Map();
  globalThis.fetch = async (url) => {
    seen.fetched.push(url);
    if (seen.offline) throw new Error("offline");
    return url.startsWith("https://api.github.com/") ? Response.json(latest) : new Response(body);
  };
  return new Updater({
    context: {
      extension: { id, packageJSON: { version: "1.9.0" } },
      extensionMode: mode,
      globalState: {
        get: (key, fallback) => state.get(key) ?? fallback,
        update: async (key, value) => void state.set(key, value),
      },
    },
    isBusy: async () => seen.busy ?? false,
    log: () => {},
    onState: (state) => seen.states.push(state),
  });
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

assert.ok(isNewer("1.10.0", "1.9.9") && isNewer("2.0.0", "1.99.99"));
assert.ok(!isNewer("1.9.0", "1.9.0") && !isNewer("1.8.9", "1.9.0") && !isNewer("latest", "1.0.0"));
assert.equal(readRelease(release("v1.10.0", { name: "claude-teamwork_1.10.0.vsix" })).version, "1.10.0");
for (const bad of [
  null,
  { message: "Not Found" },
  release("newest"),
  { tag_name: "v1.10.0", assets: [] },
  release("v1.10.0", { name: "other.vsix" }),
  release("v1.10.0", { digest: null }),
  release("v1.10.0", { browser_download_url: "https://example.com/claude-teamwork.vsix" }),
]) {
  assert.throws(() => readRelease(bad));
}
console.log("ok - versions are compared as numbers and unsafe releases are refused");

let updater = setup({ answers: ["Reload Window"] });
await updater.check(false);
await settle();
assert.deepEqual(seen.installed, [VSIX]);
assert.ok(!fs.existsSync(seen.file), "the temporary file is removed");
assert.equal(seen.messages.length, 1, "it installs without asking");
assert.equal(seen.reloads, 1);
await updater.check(false);
assert.equal(seen.fetched.length, 2, "a second check right after does not ask GitHub");
await updater.check(true);
await settle();
assert.equal(seen.installed.length, 1, "an installed version is not installed again");
assert.equal(seen.reloads, 1, "without a click nothing reloads");
console.log("ok - the latest release is installed, and only a click reloads");

updater = setup({ busy: true, answers: ["Reload Window"] });
await updater.check(false);
await settle();
assert.equal(seen.installed.length, 1);
assert.match(seen.messages[0], /when the agents finish/);
assert.equal(seen.reloads, 0);
updater.dispose();
console.log("ok - working agents are not interrupted");

for (const options of [{ body: Buffer.from("changed") }, { refuse: true }, { offline: true }]) {
  updater = setup(options);
  await updater.check(false);
  assert.deepEqual([seen.installed.length, seen.messages.length, seen.errors.length], [0, 0, 0]);
  const before = seen.fetched.length;
  await updater.check(true);
  assert.ok(seen.fetched.length > before, "a failure is tried again");
  assert.equal(seen.errors.length, 1, "the user's own check reports the problem");
}
console.log("ok - a changed file is refused, and automatic failures stay quiet");

for (const options of [{ latest: release("v1.9.0") }, { latest: release("v1.8.0") }, { enabled: false }]) {
  updater = setup(options);
  await updater.check(false);
  assert.equal(seen.installed.length + seen.messages.length, 0);
}
for (const options of [{ id: "someone.claude-teamwork" }, { mode: 2 }]) {
  updater = setup(options);
  updater.start();
  await settle();
  assert.equal(seen.fetched.length, 0);
}
console.log("ok - no downgrade, and nothing when turned off, published elsewhere or in development");

updater = setup();
await updater.reload();
assert.equal(seen.reloads, 0, "nothing is installed yet");
await updater.check(false);
assert.deepEqual(seen.states.map((s) => s.status), ["checking", "installing", "ready"]);
assert.equal(updater.state.version, "1.10.0");
seen.offline = true;
await updater.check(true);
assert.equal(updater.state.status, "ready", "a failed check does not hide the installed version");
seen.busy = true;
await updater.reload();
assert.equal(seen.reloads, 0, "the panel's button does not interrupt agents");
seen.busy = false;
await updater.reload();
assert.equal(seen.reloads, 1);

updater = setup({ latest: release("v1.9.0") });
await updater.check(true);
assert.equal(updater.state.status, "latest");
await updater.setAutomatic(false);
assert.equal(seen.states.at(-1).automatic, false);
seen.refuse = true;
await updater.setAutomatic(true);
assert.equal(seen.states.at(-1).automatic, false, "a setting that was not saved is not shown as saved");
assert.equal(seen.errors.length, 1);
assert.equal(setup({ id: "someone.claude-teamwork" }).state.selfUpdating, false);
console.log("ok - the panel shows the state, reloads and turns automatic updates off");
// The busy case left a 15 s wait
process.exit(0);
