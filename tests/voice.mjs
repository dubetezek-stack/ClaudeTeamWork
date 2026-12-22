#!/usr/bin/env node
/**
 * Tests for the voice input server module. A fake launcher writes status.json
 * in place of the macOS helper, so the microphone is never used.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-voice-test-"));
const outfile = path.join(tmp, "voice.cjs");
await esbuild.build({
  entryPoints: [path.join(root, "src", "server", "voice.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "error",
});
const { VoiceInput } = (await import(pathToFileURL(outfile).href)).default;

// An app folder whose executable bit was lost, as after packing
const appPath = path.join(tmp, "ClaudeTeamworkVoice.app");
const binary = path.join(appPath, "Contents", "MacOS", "ClaudeTeamworkVoice");
fs.mkdirSync(path.dirname(binary), { recursive: true });
fs.writeFileSync(binary, "", { mode: 0o644 });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A VoiceInput with a fake helper; `write` plays the helper's part. */
function setup(options = {}, onLaunch = () => {}) {
  const helper = {
    dirs: [],
    get dir() {
      return this.dirs.at(-1);
    },
    has: (name) => fs.existsSync(path.join(helper.dir, name)),
    write(state, text = "", error) {
      const file = path.join(helper.dir, "status.json");
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ state, text, error }));
      fs.renameSync(`${file}.tmp`, file);
    },
  };
  const launch = async (app, dir) => {
    assert.equal(app, appPath);
    helper.dirs.push(dir);
    await onLaunch(helper);
  };
  const voice = new VoiceInput({ platform: "darwin", appPath, launch, ...options });
  return { voice, helper };
}

const tests = {
  async "normal flow: starting, listening, then the final text"() {
    const { voice, helper } = setup({}, (h) => h.write("starting"));
    assert.deepEqual(voice.poll(), { state: "idle", text: "" });
    assert.deepEqual(await voice.start(), { state: "starting", text: "" });
    assert.ok(helper.has("alive"));
    assert.equal(fs.statSync(helper.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(binary).mode & 0o111, 0o111);

    helper.write("listening", "hello");
    assert.deepEqual(voice.poll(), { state: "listening", text: "hello" });

    const stopped = voice.stop();
    assert.ok(helper.has("stop"));
    helper.write("done", "hello world");
    assert.deepEqual(await stopped, { state: "done", text: "hello world" });
    assert.ok(!fs.existsSync(helper.dir));
  },

  async "stop returns the last text when the helper does not answer"() {
    const { voice, helper } = setup({ stopWaitMs: 150 }, (h) => h.write("listening", "half a"));
    await voice.start();
    assert.deepEqual(await voice.stop(), { state: "done", text: "half a" });
    assert.ok(!fs.existsSync(helper.dir));
  },

  async "cancel and dispose remove the folder at once"() {
    const { voice, helper } = setup({}, (h) => h.write("listening", "secret"));
    await voice.start();
    assert.deepEqual(voice.cancel(), { state: "idle", text: "" });
    assert.ok(!fs.existsSync(helper.dir));
    assert.deepEqual(voice.poll(), { state: "idle", text: "" });

    await voice.start();
    voice.dispose();
    assert.ok(!fs.existsSync(helper.dir));
  },

  async "cancel while the helper is being opened"() {
    const { voice, helper } = setup({}, () => wait(50));
    const started = voice.start();
    assert.equal(voice.cancel().state, "idle");
    assert.equal((await started).state, "idle");
    assert.ok(!fs.existsSync(helper.dir));
  },

  async "a new start replaces the earlier session"() {
    const { voice, helper } = setup({}, (h) => h.write("listening", `take ${h.dirs.length}`));
    await voice.start();
    assert.equal((await voice.start()).text, "take 2");
    assert.ok(!fs.existsSync(helper.dirs[0]));
    voice.dispose();
  },

  async "an error from the helper is reported and keeps the text"() {
    const { voice, helper } = setup({}, (h) => h.write("listening", "so far"));
    await voice.start();
    helper.write("error", "so far", "The microphone is not allowed.");
    const expected = { state: "error", text: "so far", error: "The microphone is not allowed." };
    assert.deepEqual(voice.poll(), expected);
    assert.ok(!fs.existsSync(helper.dir));
  },

  async "a helper that never starts"() {
    const { voice, helper } = setup({ silenceMs: 100 });
    assert.equal((await voice.start()).state, "starting");
    await wait(150);
    const status = voice.poll();
    assert.equal(status.state, "error");
    assert.match(status.error, /did not start/);
    assert.ok(!fs.existsSync(helper.dir));
  },

  async "a permission dialog may stay open, but a dead helper is noticed"() {
    const { voice, helper } = setup({ silenceMs: 300 }, (h) => h.write("starting"));
    await voice.start();
    for (let i = 0; i < 5; i++) {
      await wait(100);
      helper.write("starting");
      assert.equal(voice.poll().state, "starting");
    }
    await wait(400);
    assert.match(voice.poll().error, /stopped unexpectedly/);
  },

  async "a launcher that fails, and a missing helper"() {
    const { voice, helper } = setup({}, () => Promise.reject(new Error("blocked")));
    assert.match((await voice.start()).error, /could not start: blocked/);
    assert.ok(!fs.existsSync(helper.dir));

    const missing = setup({ appPath: path.join(tmp, "none.app") });
    assert.match((await missing.voice.start()).error, /helper is missing/);
    assert.equal(missing.helper.dirs.length, 0);
  },

  async "recording ends when nobody asks for the text any more"() {
    const { voice, helper } = setup({ unusedMs: 100, aliveMs: 30, stopWaitMs: 100 }, (h) =>
      h.write("listening", "kept")
    );
    await voice.start();
    await wait(500);
    assert.ok(!fs.existsSync(helper.dir));
    assert.deepEqual(voice.poll(), { state: "done", text: "kept" });
  },

  async "another platform"() {
    const { voice, helper } = setup({ platform: "win32" });
    assert.deepEqual(await voice.start(), {
      state: "error",
      text: "",
      error:
        "Voice input is available on macOS only for now. On Windows, press Win+H to dictate into the box.",
    });
    assert.equal(helper.dirs.length, 0);
  },
};

// The module's timers use unref(), so the test keeps the process running itself.
setInterval(() => {}, 1000);
let failures = 0;
for (const [name, test] of Object.entries(tests)) {
  try {
    await test();
    console.log(`  [PASS] ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  [FAIL] ${name}\n${error.stack}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
const total = Object.keys(tests).length;
console.log(`\n${total - failures}/${total} voice tests passed`);
process.exit(failures ? 1 : 0);
