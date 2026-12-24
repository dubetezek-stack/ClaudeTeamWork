#!/usr/bin/env node
/**
 * Tests for past conversations, attachments and the `@` file search.
 * A fake `claude` CLI records how it was called, and CLAUDE_CONFIG_DIR points to a
 * temp folder, so no Claude account, real history or network is used.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// On macOS the temp folder is a symlink; Claude Code names its folders after the real path.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-chat-")));
const configDir = path.join(tmp, "claude-config");
const callsDir = path.join(tmp, "calls");
fs.mkdirSync(callsDir);

const mockCli = path.join(tmp, "mock-claude.cjs");
fs.writeFileSync(
  mockCli,
  `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const startedAt = Date.now();
const firstLine = () => {
  const byte = Buffer.alloc(1);
  const bytes = [];
  for (;;) {
    try { if (fs.readSync(0, byte, 0, 1) === 0 || byte[0] === 10) break; } catch (e) { if (e.code === "EAGAIN") continue; throw e; }
    bytes.push(byte[0]);
  }
  return Buffer.from(bytes).toString("utf8");
};
const viaStdin = args[args.indexOf("--input-format") + 1] === "stream-json" && args.includes("--input-format");
const stdin = viaStdin ? firstLine() + "\\n" : null;
const file = path.join(${JSON.stringify(callsDir)}, startedAt + "-" + process.pid + ".json");
const prompt = viaStdin
  ? [JSON.parse(stdin).message.content].flat().map((b) => typeof b === "string" ? b : b.type === "text" ? b.text : null).filter((t) => t !== null).pop()
  : args[args.indexOf("-p") + 1];
const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
const out = (o) => fs.writeSync(1, JSON.stringify({ session_id: resume || "mock-" + process.pid, ...o }) + "\\n");
// The question of Efficiency mode, answered with the "rate=..." of the message
const judged = args.includes("--system-prompt")
  && (/rate=(\\w+)/.exec(prompt.split("<message>")[1]) || [0, "unsure"])[1].replace("_", " ");
const answer = () => {
  const text = judged || "answer to: " + prompt;
  const size = Number((/size=(\\d+)/.exec(prompt) || [0, 0])[1]);
  out({ type: "assistant", message: { ...(size && !judged && { id: "m1", usage: { input_tokens: size, output_tokens: 1 } }), content: [{ type: "text", text }] } });
  out({ type: "result", subtype: "success", result: text });
};
const wait = (name) => Number((new RegExp(name + "=(\\\\d+)").exec(prompt) || [0, 20])[1]);
// A stopped process may still print something and fail a moment later.
process.on("SIGTERM", () => setTimeout(() => {
  answer();
  process.stderr.write("terminated");
  process.exit(143);
}, wait("dying")));
out({ type: "system", subtype: "init", ...(/version=/.test(prompt) && { model: /version=([\\w-]+)/.exec(prompt)[1] }) });
if (/partial/.test(prompt)) {
  out({ type: "assistant", message: { content: [{ type: "text", text: "first part" }] } });
  out({ type: "stream_event", event: { delta: { type: "text_delta", text: "half a sent" } } });
}
if (args.includes("--replay-user-messages")) {
  // Remote Control: stays open, and "phone=..." makes the phone send a message after the answer
  const replay = (m) => out({ ...m, isReplay: true });
  const turn = (m) => {
    const text = [m.message.content].flat().map((b) => b.text ?? b).pop();
    const say = (t) => {
      out({ type: "assistant", message: { id: "m" + Math.random(), usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "answer to: " + t }] } });
      out({ type: "result", subtype: "success", result: "answer to: " + t, model_usage_since_last_result: { m: { inputTokens: 10, outputTokens: 1, costUSD: 1 } } });
    };
    replay(m);
    setTimeout(() => {
      say(text);
      const phone = /phone=(\\w+)/.exec(text);
      if (phone) setTimeout(() => {
        replay({ type: "user", uuid: "phone", message: { role: "user", content: phone[1] } });
        setTimeout(() => say(phone[1]), 100);
      }, 200);
    }, wait("delay"));
  };
  turn(JSON.parse(stdin));
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.type === "user") {
      fs.appendFileSync(file + ".more", line + "\\n");
      return turn(m);
    }
    const base = { request_id: m.request_id };
    out({ type: "control_response", response: /nolink/.test(prompt)
      ? { ...base, subtype: "error", error: "not signed in" }
      : { ...base, subtype: "success", response: { session_url: "https://claude.ai/code/s1" } } });
  }).on("close", () => process.exit(0));
} else setTimeout(() => { answer(); process.exit(0); }, wait("delay"));
fs.writeFileSync(file + ".part", JSON.stringify({ startedAt, args, stdin, prompt, resume, cwd: fs.realpathSync(process.cwd()) }));
fs.renameSync(file + ".part", file);
`
);
process.env.CLAUDE_TEAMWORK_MOCK_BIN = mockCli;
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.CLAUDE_TEAMWORK_KEEP_AWAKE = "0";

const mockAgy = path.join(tmp, "mock-agy.cjs");
fs.writeFileSync(
  mockAgy,
  `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const startedAt = Date.now();
const value = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const prompt = value("-p");
const conversation_id = value("--conversation") || "g-" + process.pid;
const out = (event, body) => fs.writeSync(1, JSON.stringify({ event, [event]: body }) + "\\n");
const file = path.join(${JSON.stringify(callsDir)}, startedAt + "-" + process.pid + ".json");
fs.writeFileSync(file + ".part", JSON.stringify({ cli: "agy", startedAt, args, prompt, resume: value("--conversation"), key: "ANTHROPIC_API_KEY" in process.env, cwd: fs.realpathSync(process.cwd()) }));
fs.renameSync(file + ".part", file);
out("init", { conversation_id, model: value("--model") });
if (/fail/.test(prompt.split("\\n").pop())) { process.stderr.write("Error: quota exceeded\\n"); process.exit(3); }
const say = (step_index, text_delta) => out("step_update", { step_index, step_type: "agent_response", text_delta });
say(1, "Let me look.");
out("step_update", { step_index: 2, tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "ls" } } });
say(3, "gemini "); say(3, "answer");
out("result", { status: "SUCCESS", response: "gemini answer", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } });
`
);
process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN = mockAgy;
// The user's global ignore rules must not change the result of the file search.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = "1";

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

const { listNativeSessions, loadNativeSession } = await load("claude-history.ts");
const { listWorkspaceFiles } = await load("workspace-files.ts");
const { ChatSessionManager } = await load("chat-runner.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;

function workspace(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
}

// --- Claude Code transcripts ------------------------------------------------

const at = (minute) => new Date(Date.UTC(2026, 0, 10, 12, minute)).toISOString();
const user = (content, minute = 0, extra = {}) => ({
  type: "user", timestamp: at(minute), message: { role: "user", content }, ...extra,
});
const assistant = (content, minute = 1, extra = {}) => ({
  type: "assistant", timestamp: at(minute),
  message: { role: "assistant", model: "claude-opus-5-6", content }, ...extra,
});
const text = (value) => ({ type: "text", text: value });

/** Writes a transcript. A string is written as it is, to simulate a broken line. */
function transcript(ws, lines, minute = 0, id = crypto.randomUUID()) {
  const dir = path.join(configDir, "projects", ws.replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const raw = lines.map((l) =>
    typeof l === "string" ? l : JSON.stringify({ sessionId: id, cwd: ws, ...l })
  );
  fs.writeFileSync(file, raw.join("\n") + "\n");
  fs.utimesSync(file, new Date(at(minute)), new Date(at(minute)));
  return { id, file };
}

// --- Chat manager -----------------------------------------------------------

function chat(name, options = {}) {
  const ws = workspace(name);
  const dataDir = path.join(tmp, `${name}-data`);
  const manager = new ChatSessionManager(dataDir);
  const self = {
    ws,
    manager,
    dataDir,
    defaults: { model: "default", permissionMode: "edit", workspacePath: ws, ...options },
    stored: () => {
      const file = path.join(dataDir, "sessions.json");
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    },
    send: (input) =>
      manager.sendMessage(
        { prompt: "", ...input },
        self.defaults
      ).sessionId,
    calls: (cwd = ws) =>
      fs.readdirSync(callsDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => JSON.parse(fs.readFileSync(path.join(callsDir, f), "utf8")))
        .filter((c) => c.cwd === cwd)
        .sort((a, b) => a.startedAt - b.startedAt),
    until: async (check, what) => {
      const deadline = Date.now() + 15000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await sleep(15);
      }
    },
    finish: async (id) => {
      await self.until(
        () => manager.pollSession(id).session.status !== "running",
        "the turn to finish"
      );
      return manager.pollSession(id);
    },
  };
  return self;
}

const attachment = (name, mediaType, bytes, extra = {}) => ({
  name, mediaType, data: Buffer.from(bytes).toString("base64"), ...extra,
});
const png = (size = 3000) => attachment("shot.png", "image/png", crypto.randomBytes(size));

/** The content blocks the CLI received through stdin, after checking the envelope. */
function sentContent(call) {
  const lines = call.stdin.trim().split("\n");
  assert.equal(lines.length, 1, "one message must be one line");
  const message = JSON.parse(lines[0]);
  assert.equal(message.type, "user");
  assert.equal(message.message.role, "user");
  return message.message.content;
}

function assertNoPositionalPrompt(args) {
  assert.ok(args.includes("-p"));
  assert.ok(args[args.indexOf("-p") + 1].startsWith("--"), `unexpected prompt in ${args}`);
  assert.equal(args[args.indexOf("--input-format") + 1], "stream-json");
}

const tests = {
  async "recent prompts are the latest unique chat messages, oldest first"() {
    const c = chat("recent");
    const long = "x".repeat(8001);
    let sessionId;
    for (const prompt of ["one", "two", long, "one"]) {
      sessionId = c.send({ prompt, sessionId });
      await c.finish(sessionId);
    }
    assert.deepEqual(c.manager.recentPrompts(), ["two", "one"]);
  },

  // --- History ---
  async "history lists the newest conversation first and respects the limit"() {
    const ws = workspace("order");
    const oldest = transcript(ws, [user("first", 1)], 1);
    const newest = transcript(ws, [user("third", 3)], 3);
    const middle = transcript(ws, [user("second", 2)], 2);
    const ids = (list) => list.map((s) => s.claudeSessionId);
    assert.deepEqual(ids(await listNativeSessions(ws)), [newest.id, middle.id, oldest.id]);
    assert.deepEqual(ids(await listNativeSessions(ws, { limit: 2 })), [newest.id, middle.id]);
  },
  async "history of another workspace is not listed or opened"() {
    const mine = workspace("mine");
    const other = workspace("other");
    const { id } = transcript(other, [user("private")]);
    assert.deepEqual(await listNativeSessions(mine), []);
    assert.equal(await loadNativeSession(mine, id), null);
  },
  async "titles come from custom-title, ai-title, summary, then the first prompt"() {
    const ws = workspace("titles");
    const custom = { type: "custom-title", customTitle: "Custom" };
    const ai = { type: "ai-title", aiTitle: "Generated" };
    const summary = { type: "summary", summary: "Summary" };
    const cases = [
      [[custom, ai, summary], "Custom"],
      [[ai, summary], "Generated"],
      [[summary], "Summary"],
      [[], "The prompt"],
    ];
    for (const [lines, expected] of cases) {
      const { id } = transcript(ws, [user("The prompt"), ...lines]);
      const listed = (await listNativeSessions(ws)).find((s) => s.claudeSessionId === id);
      assert.equal(listed.title, expected);
      assert.equal((await loadNativeSession(ws, id)).title, expected);
    }
  },
  async "broken, meta and sidechain lines are skipped"() {
    const ws = workspace("skipped");
    const { id } = transcript(ws, [
      "{ not json",
      user("hidden meta", 0, { isMeta: true }),
      user("hidden sidechain", 0, { isSidechain: true }),
      user("visible question", 1),
      assistant([text("hidden subagent")], 2, { isSidechain: true }),
      assistant([text("visible answer")], 3),
      '{"type":"assistant","message":{"content":[{"type":"te',
    ]);
    const [listed] = await listNativeSessions(ws);
    assert.equal(listed.firstPrompt, "visible question");
    assert.equal(listed.title, "visible question");
    const { items } = await loadNativeSession(ws, id);
    assert.deepEqual(items.map((i) => i.text), ["visible question", "visible answer"]);
  },
  async "conversations of Teamwork agents are hidden"() {
    const ws = workspace("swarm");
    transcript(ws, [user("[TEAMWORK_ROLE: @lead]\nPlan the work")], 2);
    transcript(ws, [user([text("[TEAMWORK_ROLE: @verifier]\nCheck")])], 3);
    const mine = transcript(ws, [user("What is [TEAMWORK_ROLE: @lead]?")], 1);
    assert.deepEqual((await listNativeSessions(ws)).map((s) => s.claudeSessionId), [mine.id]);
  },
  async "the history search ignores case and accents"() {
    const ws = workspace("search");
    const accents = transcript(ws, [user("Correção do botão")]);
    transcript(ws, [user("Something else")]);
    const titled = transcript(ws, [user("hi"), { type: "custom-title", customTitle: "Página inicial" }]);
    const find = async (query) =>
      (await listNativeSessions(ws, { query })).map((s) => s.claudeSessionId);
    assert.deepEqual(await find("CORRECAO DO BOTAO"), [accents.id]);
    assert.deepEqual(await find("botão"), [accents.id]);
    assert.deepEqual(await find("pagina"), [titled.id]);
    assert.deepEqual(await find("nothing like this"), []);
  },
  async "a workspace without history gives an empty list"() {
    assert.deepEqual(await listNativeSessions(workspace("nohistory")), []);
    assert.deepEqual(await listNativeSessions(path.join(tmp, "does-not-exist")), []);
  },
  async "an id cannot point outside the workspace history"() {
    const ws = workspace("traversal");
    const { id } = transcript(ws, [user("hello")]);
    fs.writeFileSync(path.join(configDir, "x.jsonl"), JSON.stringify(user("secret")) + "\n");
    fs.writeFileSync(path.join(configDir, "long-enough-id.jsonl"), JSON.stringify(user("secret")) + "\n");
    for (const bad of [
      "../../x", "../../long-enough-id", "..\\..\\long-enough-id",
      path.join(configDir, "long-enough-id"), `./${id}`, "", crypto.randomUUID(),
    ]) {
      assert.equal(await loadNativeSession(ws, bad), null, `"${bad}" must not load`);
    }
    assert.ok(await loadNativeSession(ws, id));
  },
  async "a workspace opened through a symlink finds its history"() {
    if (process.platform === "win32") return; // creating symlinks needs extra rights there
    const ws = workspace("linked");
    const { id } = transcript(ws, [user("hello")]);
    const link = path.join(tmp, "link-to-workspace");
    fs.symlinkSync(ws, link);
    assert.deepEqual((await listNativeSessions(link)).map((s) => s.claudeSessionId), [id]);
  },
  async "loading maps every kind of block to an item"() {
    const ws = workspace("blocks");
    const data = crypto.randomBytes(300).toString("base64");
    const { id } = transcript(ws, [
      user([
        { type: "image", source: { type: "base64", media_type: "image/png", data } },
        text("look at this"),
      ], 0),
      assistant([{ type: "thinking", thinking: "hmm" }], 1),
      assistant([{
        type: "tool_use", id: "t1", name: "Edit",
        input: { file_path: path.join(ws, "a.ts"), old_string: "one", new_string: "two" },
      }], 2),
      user([{ type: "tool_result", tool_use_id: "t1", content: "edited" }], 3),
      user([{ type: "tool_result", tool_use_id: "t2", content: [text("boom")], is_error: true }], 4),
      assistant([text("all done")], 5),
    ]);
    const session = await loadNativeSession(ws, id);
    assert.equal(session.claudeSessionId, id);
    assert.equal(session.cwd, ws);
    assert.equal(session.createdAt, at(0));
    assert.equal(session.updatedAt, at(5));

    const { items } = session;
    assert.deepEqual(items.map((i) => `${i.role}/${i.kind}`), [
      "user/text", "assistant/thinking", "assistant/tool_use",
      "tool/tool_result", "tool/tool_result", "assistant/text",
    ]);
    items.forEach((item, i) => {
      assert.ok(i === 0 || item.seq > items[i - 1].seq, "seq must increase");
      assert.equal(item.timestamp, at(i));
    });
    const [question, thinking, edit, result, failed, answer] = items;
    assert.equal(question.text, "look at this");
    assert.equal(question.attachments.length, 1);
    assert.equal(question.attachments[0].kind, "image");
    assert.equal(question.attachments[0].mediaType, "image/png");
    assert.equal(question.attachments[0].size, 300);
    assert.equal(question.attachments[0].previewDataUrl, `data:image/png;base64,${data}`);
    assert.equal(thinking.text, "hmm");
    assert.equal(edit.toolName, "Edit");
    assert.equal(edit.filePath, path.join(ws, "a.ts"));
    assert.match(edit.diff, /-one\n[^]*\+two/);
    assert.equal(result.toolName, "Edit");
    assert.equal(result.output, "edited");
    assert.equal(Boolean(result.isError), false);
    assert.equal(failed.output, "boom");
    assert.equal(failed.isError, true);
    assert.equal(answer.text, "all done");
  },

  // --- Import ---
  async "importing twice gives one session, refreshed by a newer transcript"() {
    const c = chat("import");
    const lines = [user("hello", 0), assistant([text("hi")], 1)];
    const { id } = transcript(c.ws, lines);
    const older = await loadNativeSession(c.ws, id);
    const defaults = { model: "default", permissionMode: "edit" };
    assert.equal(c.manager.findByClaudeSessionId(id), null);

    const first = c.manager.importNativeSession(older, defaults);
    assert.equal(first.status, "idle");
    assert.equal(c.manager.importNativeSession(older, defaults).id, first.id);
    assert.equal(c.manager.listSummaries().length, 1);
    assert.equal(c.manager.findByClaudeSessionId(id), first.id);
    const texts = () => c.manager.pollSession(first.id).items.map((i) => i.text);
    assert.deepEqual(texts(), ["hello", "hi"]);

    transcript(c.ws, [...lines, user("more", 2), assistant([text("sure")], 3)], 3, id);
    const newer = await loadNativeSession(c.ws, id);
    assert.equal(c.manager.importNativeSession(newer, defaults).id, first.id);
    assert.deepEqual(texts(), ["hello", "hi", "more", "sure"]);
    c.manager.importNativeSession(older, defaults);
    assert.deepEqual(texts(), ["hello", "hi", "more", "sure"], "older data must not win");
    assert.equal(c.manager.listSummaries().length, 1);
  },
  async "an imported conversation continues with --resume in its original folder"() {
    const c = chat("continue");
    const original = workspace("continue-original");
    const { id } = transcript(original, [user("hello", 0), assistant([text("hi")], 1)]);
    const { id: sessionId } = c.manager.importNativeSession(
      await loadNativeSession(original, id),
      { model: "default", permissionMode: "edit" }
    );
    c.send({ sessionId, prompt: "go on", workspacePath: c.ws });
    const { session, items } = await c.finish(sessionId);
    assert.equal(session.status, "idle");
    assert.equal(session.claudeSessionId, id);
    assert.equal(c.calls(c.ws).length, 0);
    const [call, ...rest] = c.calls(original);
    assert.equal(rest.length, 0);
    assert.equal(call.resume, id);
    assert.equal(call.prompt, "go on");
    assert.deepEqual(
      items.filter((i) => i.kind === "text").map((i) => i.text),
      ["hello", "hi", "go on", "answer to: go on"]
    );
    items.forEach((item, i) => assert.ok(i === 0 || item.seq > items[i - 1].seq));
  },
  async "deleting an imported session keeps Claude Code's own file"() {
    const c = chat("delete");
    const { id, file } = transcript(c.ws, [user("keep me")]);
    const before = fs.readFileSync(file);
    const { id: sessionId } = c.manager.importNativeSession(
      await loadNativeSession(c.ws, id),
      { model: "default", permissionMode: "edit" }
    );
    assert.equal(c.manager.deleteSession(sessionId).ok, true);
    assert.equal(c.manager.listSummaries().length, 0);
    assert.equal(c.manager.findByClaudeSessionId(id), null);
    assert.ok(fs.readFileSync(file).equals(before));
    assert.equal((await listNativeSessions(c.ws)).length, 1);
  },

  // --- Attachments ---
  async "an image goes through stdin, before the prompt text"() {
    const c = chat("image");
    const image = png();
    const preview = "data:image/png;base64,cHJldmlldw==";
    const id = c.send({
      prompt: "what is this?",
      attachments: [{ ...image, size: 3000, previewDataUrl: preview }],
    });
    const { session, items } = await c.finish(id);
    assert.equal(session.status, "idle");
    const [call] = c.calls();
    assertNoPositionalPrompt(call.args);
    assert.ok(!call.args.includes("what is this?"));
    assert.deepEqual(sentContent(call), [
      { type: "image", source: { type: "base64", media_type: "image/png", data: image.data } },
      text("what is this?"),
    ]);
    assert.equal(items[0].text, "what is this?");
    assert.equal(items[0].attachments[0].name, "shot.png");
    assert.equal(items[0].attachments[0].size, 3000);
    assert.equal(items[0].attachments[0].previewDataUrl, preview);
    assert.ok(c.stored().includes("shot.png"));
    assert.ok(!c.stored().includes(image.data), "sessions.json must not hold the image");
    assert.ok(!JSON.stringify(items).includes(image.data));
  },
  async "a message with only an image works"() {
    const c = chat("onlyimage");
    const image = png();
    const { session } = await c.finish(c.send({ attachments: [image] }));
    assert.equal(session.status, "idle");
    assert.ok(session.title);
    const [call] = c.calls();
    assertNoPositionalPrompt(call.args);
    const content = sentContent(call);
    assert.deepEqual(content.map((b) => b.type), ["image"]);
    assert.equal(content[0].source.data, image.data);
  },
  async "PDFs and text files are sent with their content"() {
    const c = chat("documents");
    const pdf = attachment("doc.pdf", "application/pdf", "%PDF-1.4 fake");
    // Browsers report .ts files as video.
    const code = attachment("util.ts", "video/mp2t", "export const olá = 1;");
    const id = c.send({ prompt: "review", attachments: [pdf, code] });
    assert.equal((await c.finish(id)).session.status, "idle");
    const content = sentContent(c.calls()[0]);
    assert.equal(content.length, 3);
    assert.equal(content[0].type, "document");
    assert.equal(content[0].source.media_type, "application/pdf");
    assert.equal(content[0].source.data, pdf.data);
    assert.equal(content[1].type, "text");
    assert.match(content[1].text, /util\.ts[^]*export const olá = 1;/);
    assert.deepEqual(content[2], text("review"));
    assert.ok(!c.stored().includes("export const"), "sessions.json must not hold the file");
  },
  async "an image at the size limit arrives whole"() {
    const c = chat("limit");
    const image = png(5 * MB);
    const id = c.send({ prompt: "big", attachments: [image] });
    assert.equal((await c.finish(id)).session.status, "idle");
    assert.ok(sentContent(c.calls()[0])[0].source.data === image.data);
  },
  async "invalid attachments are rejected without creating a session"() {
    const c = chat("rejected");
    const pdf = attachment("big.pdf", "application/pdf", Buffer.alloc(13 * MB, 1));
    const cases = {
      "a binary file": [attachment("a.zip", "application/zip", [80, 75, 3, 4, 0, 0])],
      "an unsupported image type": [attachment("a.heic", "image/heic", "heic")],
      "more than 10 files": Array.from({ length: 11 }, () => png(10)),
      "an image over 5 MB": [png(5 * MB + 1)],
      "a PDF over 20 MB": [attachment("a.pdf", "application/pdf", Buffer.alloc(20 * MB + 1, 1))],
      "a text file over 512 KB": [attachment("a.txt", "text/plain", "a".repeat(512 * 1024 + 1))],
      "more than 25 MB in total": [pdf, pdf],
      "no prompt and no files": [],
    };
    for (const [what, attachments] of Object.entries(cases)) {
      const prompt = attachments.length ? "hi" : "  ";
      assert.throws(() => c.send({ prompt, attachments }), Error, `${what} must be rejected`);
    }
    assert.equal(c.manager.listSummaries().length, 0);
    assert.equal(c.stored(), "");
    await sleep(200);
    assert.equal(c.calls().length, 0);
  },
  async "a rejected attachment does not stop the turn that is running"() {
    const c = chat("rejectedbusy");
    const id = c.send({ prompt: "delay=400" });
    await c.until(() => c.calls().length === 1, "the turn to start");
    assert.throws(() => c.send({ sessionId: id, attachments: [png(5 * MB + 1)] }));
    const { session, items } = await c.finish(id);
    assert.equal(session.status, "idle");
    assert.ok(items.some((i) => i.text === "answer to: delay=400"));
  },
  async "in a mode that never asks, the prompt without attachments is an argument"() {
    const c = chat("plain");
    const id = c.send({ prompt: "just text", attachments: [], permissionMode: "plan" });
    await c.finish(id);
    const [{ args, stdin }] = c.calls();
    assert.equal(args[args.indexOf("-p") + 1], "just text");
    assert.ok(!args.includes("--input-format"));
    assert.equal(stdin, null);
  },

  // --- Race ---
  async "a message sent while a turn is running replaces that turn"() {
    // The stopped process ends either while the second turn runs or after it ended.
    for (const [name, dying, delay] of [["during", 100, 600], ["after", 700, 20]]) {
      const c = chat(`race-${name}`);
      const id = c.send({ prompt: `old delay=9000 dying=${dying}` });
      await c.until(() => c.calls().length === 1, "the first turn to start");
      c.send({ sessionId: id, prompt: `new delay=${delay}` });
      assert.equal((await c.finish(id)).session.status, "idle", name);
      await sleep(dying + 200);
      const { session, items } = c.manager.pollSession(id);
      assert.equal(session.status, "idle", name);
      assert.equal(session.lastError, undefined);
      assert.ok(!items.some((i) => i.kind === "error"), JSON.stringify(items));
      assert.deepEqual(
        items.filter((i) => i.role === "assistant").map((i) => i.text),
        [`answer to: new delay=${delay}`]
      );
    }
  },
  async "auto mode leaves commands to the CLI, also in economy mode"() {
    for (const economy of [false, true]) {
      const c = chat(`auto-${economy}`, { economy });
      await c.finish(c.send({ prompt: "one", permissionMode: "auto" }));
      const [{ args }] = c.calls();
      const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
      assert.equal(value("--permission-mode"), "auto");
      assert.equal(value("--allowedTools"), "Read,Edit,Write,Glob,Grep");
      assert.equal(value("--tools"), economy ? "Read,Edit,Write,Glob,Grep,Bash" : undefined);
      assert.equal(args.includes("--strict-mcp-config"), economy);
    }
    const c = chat("auto-off");
    await c.finish(c.send({ prompt: "one", permissionMode: "full" }));
    const { args } = c.calls()[0];
    assert.equal(args[args.indexOf("--permission-mode") + 1], "bypassPermissions");
  },
  async "economy mode without a pick stays on the selected model, and leaves skills on for commands"() {
    const c = chat("economy", { economy: true });
    const id = c.send({ prompt: "one", permissionMode: "plan", model: "haiku" });
    await c.finish(id);
    c.send({ prompt: "two", permissionMode: "edit", sessionId: id });
    await c.finish(id);
    c.send({ prompt: "/my-skill", permissionMode: "edit", sessionId: id });
    await c.finish(id);
    const calls = c.calls().map(({ args }) => ({
      model: args[args.indexOf("--model") + 1],
      effort: args[args.indexOf("--effort") + 1],
      lean: args.includes("--strict-mcp-config") && args.includes("--tools"),
    }));
    assert.deepEqual(calls, [
      { model: "opus", effort: "medium", lean: true },
      { model: "opus", effort: "medium", lean: true },
      { model: "opus", effort: "medium", lean: false },
    ]);
  },
  async "in economy mode the selected model chooses, up to itself and its effort"() {
    const opus = "claude-opus-5-6";
    const c = chat("rated", { economy: true, model: opus, effort: "high" });
    const judges = () => c.calls(fs.realpathSync(os.tmpdir())).filter((j) => j.args.includes("--system-prompt") && /rated-/.test(j.prompt));
    const flag = ({ args }, name) => args[args.indexOf(name) + 1];
    let id;
    const run = async (prompt, permissionMode = "edit") => {
      id = c.send({ prompt, permissionMode, sessionId: id });
      const { items, session } = await c.finish(id);
      assert.deepEqual(items.at(-1).pick, session.pick);
      assert.deepEqual(items.at(-1).ran, session.ran);
      assert.deepEqual(session.ran, { model: flag(c.calls().at(-1), "--model"), effort: flag(c.calls().at(-1), "--effort") });
      const call = c.calls().at(-1);
      return [flag(call, "--model"), flag(call, "--effort"), session.pick];
    };
    const from = { from: opus, fromEffort: "high" };
    assert.deepEqual(await run("rated-1 rate=haiku_low"), ["haiku", "low", { model: "haiku", effort: "low", ...from }]);
    assert.deepEqual(await run("rated-2 rate=sonnet_high"), ["sonnet", "high", { model: "sonnet", effort: "high", ...from }]);
    assert.deepEqual(await run("rated-3 rate=keep_high"), [opus, "high", undefined]);
    assert.deepEqual(await run("rated-4 rate=keep_low"), [opus, "low", { model: opus, effort: "low", ...from }]);
    // Above the limit, and no usable answer
    assert.deepEqual(await run("rated-5 rate=keep_max"), [opus, "high", undefined]);
    assert.deepEqual(await run("rated-6 rate=what", "plan"), [opus, "high", undefined]);

    assert.equal(judges().length, 6);
    assert.ok(judges().every((j) => flag(j, "--model") === opus));
    assert.equal(flag(judges()[1], "--tools"), "");
    assert.ok(judges()[1].args.includes("--strict-mcp-config") && judges()[1].args.includes("--no-session-persistence"));
    assert.match(flag(judges()[1], "--system-prompt"), /\nhaiku - [^]*\nsonnet - [^]*\nkeep - [^]*: low, medium, high\n/);
    assert.doesNotMatch(flag(judges()[1], "--system-prompt"), /\nopus - /);
    assert.match(judges()[1].prompt, /<previous_message>\nrated-1[^]*<end_of_previous_answer>\nanswer to: rated-1/);
    assert.match(judges()[5].prompt, /plan only/);

    // A long conversation is not moved to a weaker model while it is in the cache
    assert.equal((await run("rated-7 rate=keep_high size=50000"))[0], opus);
    assert.equal((await run("rated-8 rate=haiku_low"))[0], opus);
    assert.equal(judges().length, 7);

    const plain = chat("unrated", { economy: true, model: opus, remoteControl: true });
    await plain.finish(plain.send({ prompt: "rated-9 rate=haiku_low" }));
    assert.equal(judges().length, 7);
  },
  async "each answer says the model and effort it ran on"() {
    const c = chat("ran", { effort: "high" });
    const id = c.send({ prompt: "one version=claude-opus-5-6" });
    assert.deepEqual((await c.finish(id)).items.at(-1).ran, { model: "claude-opus-5-6", effort: "high" });
    c.defaults.effort = "default";
    c.send({ prompt: "two", model: "sonnet", sessionId: id });
    assert.deepEqual(c.manager.pollSession(id).session.ran, { model: "sonnet", effort: "default" });
    assert.deepEqual((await c.finish(id)).items.at(-1).ran, { model: "sonnet", effort: "default" });
    c.send({ prompt: "three", model: "gemini-4-neon-high", sessionId: id });
    assert.deepEqual((await c.finish(id)).items.at(-1).ran, { model: "gemini-4-neon-high", effort: "default" });
  },
  async "a chat stopped while its model is chosen does not start"() {
    const c = chat("stopchoice", { economy: true, model: "opus" });
    const id = c.send({ prompt: "one rate=haiku_low delay=400" });
    assert.equal(c.manager.pollSession(id).session.choosing, true);
    c.manager.stopSession(id);
    assert.equal(c.manager.pollSession(id).session.choosing, undefined);
    await sleep(700);
    assert.equal(c.calls().length, 0);
    assert.equal(c.manager.pollSession(id).session.status, "stopped");

    // A newer message takes the place of the one being rated
    c.send({ prompt: "two rate=haiku_low delay=400", sessionId: id });
    c.send({ prompt: "three rate=keep", sessionId: id });
    await c.finish(id);
    await sleep(500);
    assert.deepEqual(c.calls().map((call) => [call.prompt, call.args[call.args.indexOf("--model") + 1]]), [["three rate=keep", "opus"]]);
  },
  async "in economy mode the selected model is the ceiling of the chat"() {
    for (const [model, plan, edit] of [
      ["claude-sonnet-5-6", "claude-sonnet-5-6", "claude-sonnet-5-6"],
      ["haiku", "haiku", "haiku"],
      ["fable", "fable", "fable"],
    ]) {
      const c = chat(`ceiling-${model}`, { economy: true, model });
      const id = c.send({ prompt: "one", permissionMode: "plan" });
      await c.finish(id);
      c.send({ prompt: "two", permissionMode: "edit", sessionId: id });
      await c.finish(id);
      assert.deepEqual(c.calls().map(({ args }) => args[args.indexOf("--model") + 1]), [plan, edit]);
    }
  },
  async "the chosen effort and model reach the CLI"() {
    const c = chat("effort", { effort: "xhigh" });
    await c.finish(c.send({ prompt: "hi", model: "haiku" }));
    const { args } = c.calls()[0];
    assert.equal(args[args.indexOf("--effort") + 1], "xhigh");
    assert.equal(args[args.indexOf("--model") + 1], "haiku");
    assert.ok(!args.includes("--tools"));
  },
  async "the context window reaches the CLI, and automatic adds nothing"() {
    for (const [contextWindow, expected] of [["400k", "400k"], ["auto", undefined], [undefined, undefined]]) {
      const c = chat(`context-${contextWindow}`, { contextWindow });
      await c.finish(c.send({ prompt: "hi" }));
      const { args } = c.calls()[0];
      assert.equal(args.includes("--autocompact") ? args[args.indexOf("--autocompact") + 1] : undefined, expected);
    }
  },
  async "a Gemini model answers through agy and keeps its conversation"() {
    const c = chat("gemini", { anthropicApiKey: "secret", contextWindow: "400k", effort: "high" });
    const model = "gemini-4-neon-high";
    const id = c.send({ prompt: "one", model, permissionMode: "plan" });
    const { session, items } = await c.finish(id);
    assert.equal(session.status, "idle");
    assert.equal(session.claudeSessionId, null);
    assert.deepEqual(session.usage, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(
      items.map((i) => [i.kind, i.text, i.provider]),
      [
        ["text", "one", undefined],
        ["text", "Let me look.", "gemini"],
        ["tool_use", "run_command: ls", "gemini"],
        ["text", "gemini answer", "gemini"],
        ["meta", undefined, "gemini"],
      ]
    );
    await c.finish(c.send({ prompt: "two", model, permissionMode: "edit", sessionId: id }));
    const [first, second] = c.calls();
    assert.equal(first.cli, "agy");
    assert.equal(first.key, false);
    assert.deepEqual(first.args, ["-p", "one", "--output-format", "stream-json", "--model", model, "--mode", "plan"]);
    assert.match(second.resume, /^g-/);
    assert.equal(second.prompt, "two");
  },
  async "changing between Claude and Gemini hands over only what the other missed"() {
    const c = chat("handoff");
    const gemini = { model: "gemini-4-neon-high" };
    const claude = { model: "sonnet" };
    const id = c.send({ prompt: "alpha", ...claude });
    await c.finish(id);
    for (const [prompt, who] of [["beta", gemini], ["gamma", gemini], ["delta", claude], ["/skill", gemini], ["omega", gemini]]) {
      await c.finish(c.send({ prompt, ...who, sessionId: id }));
    }
    const [alpha, beta, gamma, delta, skill, omega] = c.calls();
    assert.deepEqual([alpha, beta, gamma, delta, skill, omega].map((x) => x.cli ?? "claude"), [
      "claude", "agy", "agy", "claude", "agy", "agy",
    ]);
    assert.match(beta.prompt, /User: alpha[^]*Assistant: answer to: alpha[^]*New message from the user:\s+beta$/);
    assert.equal(gamma.prompt, "gamma");
    assert.equal(delta.resume, c.manager.pollSession(id).session.claudeSessionId);
    assert.match(delta.prompt, /User: beta[^]*gemini answer[^]*User: gamma[^]*delta$/);
    assert.doesNotMatch(delta.prompt, /alpha/);
    assert.equal(skill.prompt, "/skill");
    assert.match(omega.prompt, /User: delta[^]*omega$/);
    // What the user sees is only what they wrote
    assert.equal(c.manager.pollSession(id).items.find((i) => i.text?.includes("beta")).text, "beta");
  },
  async "a failed Gemini turn says why, and the next one still gets the context"() {
    const c = chat("gemini-fail");
    const id = c.send({ prompt: "alpha" });
    await c.finish(id);
    const model = "gemini-4-neon-high";
    const { session, items } = await c.finish(c.send({ prompt: "fail", model, sessionId: id }));
    assert.equal(session.status, "error");
    assert.match(session.lastError, /quota exceeded/);
    assert.equal(items.filter((i) => i.kind === "error").length, 1);
    await c.finish(c.send({ prompt: "again", model, sessionId: id }));
    assert.match(c.calls()[2].prompt, /User: alpha/);
  },
  async "files for Gemini are saved for it to read, and removed with the chat"() {
    const c = chat("gemini-files");
    const id = c.send({ prompt: "", model: "gemini-4-neon-high", attachments: [attachment("../notes.txt", "text/plain", "x")] });
    await c.finish(id);
    const [{ args, prompt }] = c.calls();
    const dir = args[args.indexOf("--add-dir") + 1];
    const [file] = fs.readdirSync(dir);
    assert.ok(prompt.includes(path.join(dir, file)));
    assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), "x");
    c.manager.deleteSession(id);
    assert.ok(!fs.existsSync(dir));
  },
  async "a stopped turn stays stopped"() {
    const c = chat("stopped");
    const id = c.send({ prompt: "old delay=9000 dying=100" });
    await c.until(() => c.calls().length === 1, "the turn to start");
    assert.equal(c.manager.stopSession(id).status, "stopped");
    await sleep(400);
    const { session, items } = c.manager.pollSession(id);
    assert.equal(session.status, "stopped");
    assert.ok(!items.some((i) => i.kind === "error" || i.role === "assistant"));
  },

  // --- Interruptions ---
  async "the conversation id is saved during the turn, and a new server resumes it"() {
    const c = chat("resume");
    const id = c.send({ prompt: "partial delay=9000", model: "sonnet", permissionMode: "plan" });
    const saved = () => JSON.parse(c.stored() || "[]")[0];
    await c.until(() => saved()?.claudeSessionId, "the id on the disk");
    assert.equal(saved().status, "running");
    await c.until(() => c.manager.pollSession(id).liveText, "the live text");
    c.manager.flush();

    // The old server is gone, as after a crash
    const next = new ChatSessionManager(c.dataDir);
    let poll = next.pollSession(id);
    assert.equal(poll.session.status, "stopped");
    assert.equal(poll.session.interrupted, true);
    assert.equal(poll.session.canResume, true);
    assert.deepEqual(poll.items.map((i) => i.text), ["partial delay=9000", "first part", "half a sent"]);
    assert.throws(() => c.manager.resumeSession(id, c.defaults), /already running/);
    c.manager.stopSession(id);

    next.resumeSession(id, c.defaults);
    assert.equal(next.pollSession(id).session.interrupted, undefined);
    await c.until(() => next.pollSession(id).session.status === "idle", "the resumed turn");
    poll = next.pollSession(id);
    assert.equal(poll.session.canResume, false);
    assert.equal(poll.items.filter((i) => i.role === "user").length, 1);
    assert.equal(poll.items.filter((i) => i.text === "Resumed").length, 1);
    const [first, second] = c.calls();
    assert.equal(first.resume, null);
    assert.equal(second.resume, poll.session.claudeSessionId);
    assert.match(second.prompt, /Continue exactly where you stopped/);
    assert.doesNotMatch(second.prompt, /delay=9000/);
    const model = (call) => call.args[call.args.indexOf("--model") + 1];
    assert.equal(model(second), model(first));
    assert.ok(!second.args.includes("--permission-prompt-tool"), "it stays in Plan mode");
  },
  async "without a conversation id, resume runs the last message again"() {
    const c = chat("resume-no-id");
    const id = c.send({ prompt: "hello" });
    await c.finish(id);
    const file = path.join(c.dataDir, "sessions.json");
    const [rec] = JSON.parse(fs.readFileSync(file, "utf8"));
    Object.assign(rec, { claudeSessionId: null, status: "running", items: rec.items.slice(0, 1) });
    fs.writeFileSync(file, JSON.stringify([rec]));
    const next = new ChatSessionManager(c.dataDir);
    next.resumeSession(id, c.defaults);
    await c.until(() => next.pollSession(id).session.status === "idle", "the resumed turn");
    const call = c.calls()[1];
    assert.equal(call.resume, null);
    assert.equal(call.prompt, "hello");
    const { items } = next.pollSession(id);
    assert.deepEqual(items.filter((i) => i.kind !== "meta").map((i) => i.text), ["hello", "answer to: hello"]);
    next.markRemoteControlStarted(id);
    assert.throws(() => next.resumeSession(id, c.defaults), /Remote Control/);
  },

  // --- Remote Control ---
  async "a chat in Remote Control stays open for the phone and the panel"() {
    const c = chat("remote", { remoteControl: true, permissionMode: "full" });
    const texts = () => c.manager.pollSession(id).items.filter((i) => i.kind === "text").map((i) => i.text);
    const id = c.send({ prompt: "one phone=two" });
    assert.equal(c.manager.isWorkingIn(c.ws), true);
    let { session } = await c.finish(id);
    assert.equal(session.status, "idle");
    assert.equal(session.remoteUrl, "https://claude.ai/code/s1");
    assert.doesNotMatch(c.stored(), /claude\.ai\/code/);
    assert.equal(c.manager.isWorkingIn(c.ws), false);
    assert.deepEqual(texts(), ["one phone=two", "answer to: one phone=two"]);

    await c.until(() => c.manager.pollSession(id).session.status === "running", "the phone turn");
    ({ session } = await c.finish(id));
    assert.deepEqual(texts().slice(2), ["two", "answer to: two"]);
    assert.equal(session.usage.input, 20);
    assert.equal(session.totalCostUsd, 2);

    c.send({ prompt: "three", sessionId: id });
    ({ session } = await c.finish(id));
    assert.deepEqual(texts().slice(4), ["three", "answer to: three"]);
    assert.equal(session.usage.input, 30);
    assert.equal(c.calls().length, 1, "the same process answers");

    // Other settings need a new process
    c.send({ prompt: "four", sessionId: id, model: "sonnet" });
    ({ session } = await c.finish(id));
    assert.equal(c.calls().length, 2);
    assert.equal(c.calls()[1].resume, session.claudeSessionId);
    assert.deepEqual(texts().slice(6), ["four", "answer to: four"]);

    c.manager.remoteControlTarget(id);
    assert.equal(c.manager.pollSession(id).session.remoteUrl, undefined);
    await sleep(200);
    assert.equal(c.manager.pollSession(id).session.status, "idle");

    c.send({ prompt: "five", sessionId: id });
    await c.finish(id);
    c.manager.endRemoteControl();
    ({ session } = c.manager.pollSession(id));
    assert.deepEqual([session.status, session.remoteUrl], ["idle", undefined]);
    c.manager.deleteSession(id);
  },
  async "an idle Remote Control process that ends is not an error"() {
    const c = chat("remote-exit", { remoteControl: true });
    const id = c.send({ prompt: "one" });
    const { session } = await c.finish(id);
    const [{ args }] = c.calls();
    assert.ok(args.includes("--permission-prompt-tool"));
    process.kill(Number(session.claudeSessionId.slice("mock-".length)), "SIGKILL");
    await c.until(() => !c.manager.pollSession(id).session.remoteUrl, "the link to go away");
    const after = c.manager.pollSession(id);
    assert.equal(after.session.status, "idle");
    assert.ok(!after.items.some((i) => i.kind === "error"));
  },
  async "a failed Remote Control link says why once, and the turn ends normally"() {
    const c = chat("remote-fail", { remoteControl: true, permissionMode: "plan" });
    const id = c.send({ prompt: "nolink delay=300" });
    await c.finish(id);
    c.send({ prompt: "nolink again", sessionId: id });
    const { session, items } = await c.finish(id);
    await sleep(100);
    assert.equal(session.status, "idle");
    assert.equal(session.remoteUrl, undefined);
    assert.equal(items.filter((i) => /not available: not signed in/.test(i.text ?? "")).length, 1);
    assert.equal(c.calls().length, 2);
  },

  // --- Files ---
  async "the file search respects .gitignore in a git repository"() {
    const ws = workspace("git");
    writeFiles(ws, {
      ".gitignore": "secret.txt\nlogs/\n",
      "secret.txt": "", "logs/app.txt": "", "src/tracked.txt": "", "src/untracked.txt": "",
    });
    const git = (...args) => execFileSync("git", args, { cwd: ws, stdio: "pipe" });
    git("init", "-q");
    git("add", ".gitignore", "src/tracked.txt");
    assert.deepEqual((await listWorkspaceFiles(ws, "txt")).sort(), [
      "src/tracked.txt", "src/untracked.txt",
    ]);
    assert.deepEqual((await listWorkspaceFiles(ws)).sort(), [
      ".gitignore", "src/tracked.txt", "src/untracked.txt",
    ]);
  },
  async "the file search works outside git and ranks name matches first"() {
    const ws = workspace("nogit");
    writeFiles(ws, {
      "src/deep/folder/main.ts": "", "src/domain.ts": "", "main/other.ts": "",
      "node_modules/main.js": "", "README.md": "",
    });
    const found = await listWorkspaceFiles(ws, "MAIN");
    assert.deepEqual(found, ["src/deep/folder/main.ts", "src/domain.ts", "main/other.ts"]);
    assert.ok(found.every((f) => !f.includes("\\")));
    assert.deepEqual(await listWorkspaceFiles(ws, "main", 1), ["src/deep/folder/main.ts"]);
    assert.deepEqual(await listWorkspaceFiles(ws, "zzz"), []);
    assert.equal((await listWorkspaceFiles(ws)).length, 4);
  },
};

const results = await Promise.allSettled(Object.values(tests).map((t) => t()));
let failures = 0;
Object.keys(tests).forEach((name, i) => {
  const res = results[i];
  if (res.status === "fulfilled") return console.log(`  [PASS] ${name}`);
  failures += 1;
  console.error(`  [FAIL] ${name}\n${res.reason.stack}`);
});
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${results.length - failures}/${results.length} chat feature tests passed`);
process.exit(failures ? 1 : 0);
