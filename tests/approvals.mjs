#!/usr/bin/env node
/**
 * Tests for the permission requests of chats and teams, the streamed answer, and the
 * Efficiency mode of teams. A fake `claude` CLI asks like the real one (2.1.358): it
 * sends a `control_request` and waits for the answer on stdin.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-approvals-")));
const mockCli = path.join(tmp, "mock-claude.cjs");
fs.writeFileSync(
  mockCli,
  `const fs = require("node:fs");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const out = (o) => process.stdout.write(JSON.stringify({ session_id: "s1", ...o }) + "\\n");
const log = (o) => fs.appendFileSync("calls.jsonl", JSON.stringify(o) + "\\n");
const say = (text) => {
  out({ type: "assistant", message: { content: [{ type: "text", text }] } });
  out({ type: "result", subtype: "success", result: text });
};
const delta = (text, extra) => out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } }, ...extra });
const ask = (request_id, request) => out({ type: "control_request", request_id, request: { subtype: "can_use_tool", ...request } });
const start = (prompt) => {
  log({ args, prompt });
  const role = (/^\\[TEAMWORK_ROLE: @([^\\]]+)\\]/.exec(prompt) || [])[1];
  if (role === "lead") return say(JSON.stringify({ planSummary: "p", verificationCriteria: "c", workers: [
    { name: "w1", taskTitle: "t", ownedFiles: ["a.txt"], instructions: "do it" },
    { name: "w2", taskTitle: "t", ownedFiles: ["b.txt"], instructions: "do it" } ] }));
  if (prompt.includes("stream")) { delta("Hel"); delta("from a subagent", { parent_tool_use_id: "t" }); delta("lo"); return; }
  if (prompt.includes("odd")) return out({ type: "control_request", request_id: "odd", request: { subtype: "hook_callback" } });
  if (prompt.includes("cancel")) { ask("c", { tool_name: "Bash", input: { command: "ls" } }); return setTimeout(() => { out({ type: "control_cancel_request", request_id: "c" }); say("gave up"); }, 300); }
  ask("req-" + (role || "chat"), {
    tool_name: "Bash", input: { command: "npm test", description: "Run the tests" }, decision_reason: "because",
    permission_suggestions: [
      { type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "Bash", ruleContent: "npm test (all)" }] },
      { type: "addDirectories", directories: [process.cwd(), "/elsewhere"], destination: "session" },
      { type: "setMode", mode: "bypassPermissions", destination: "session" },
    ],
  });
};
if (!args.includes("--input-format")) { start(flag("-p")); }
else {
  let first = true;
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    if (first) { first = false; return start(message.message.content); }
    log({ answer: message });
    const { response } = message.response;
    say(!response ? "refused by the panel" : message.response.request_id === "req-verifier" ? "[verified] ok" : response.behavior === "allow" ? "[done] ran" : "[done] did not run");
  // Like the real CLI, it does not end before its input does
  }).on("close", () => process.exit(0));
}
`
);
process.env.CLAUDE_TEAMWORK_MOCK_BIN = mockCli;

async function bundle(entry, format, outfile) {
  await esbuild.build({
    entryPoints: [path.join(root, "src", "server", entry)],
    bundle: true, platform: "node", format, outfile, logLevel: "error",
  });
  return outfile;
}
const load = async (entry) =>
  import(pathToFileURL(await bundle(entry, "esm", path.join(tmp, `${entry}.mjs`))).href);
const { ChatSessionManager } = await load("chat-runner.ts");
const { TeamworkEngine } = await load("teamwork-engine.ts");
const { ApprovalDesk, folderEditRule } = await load("approvals.ts");

async function until(read, what) {
  for (let i = 0; i < 400; i++) {
    const value = read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out: ${what}`);
}

function setup(name) {
  const dir = path.join(tmp, name);
  const ws = path.join(dir, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const manager = new ChatSessionManager(path.join(dir, "data"));
  return {
    dir, ws, manager,
    log: () => fs.readFileSync(path.join(ws, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)),
    send: (prompt, permissionMode = "edit", sessionId) =>
      manager.sendMessage({ prompt, permissionMode, sessionId }, { model: "default", permissionMode: "edit", workspacePath: ws }).sessionId,
    approval: (id) => until(() => manager.pollSession(id).approvals[0], "a request"),
    end: async (id) => {
      await until(() => manager.pollSession(id).session.status !== "running", "the chat to end");
      return manager.pollSession(id);
    },
  };
}
const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const lastText = ({ items }) => items.filter((i) => i.kind === "text").pop().text;

const tests = {
  async "a command waits for the user, and runs once allowed"() {
    const c = setup("allow");
    const id = c.send("go");
    const { id: requestId, diff, filePath, ...shown } = await c.approval(id);
    assert.deepEqual(shown, {
      toolName: "Bash", title: "Run the tests", details: "npm test", isCommand: true, reason: "because",
      // The workspace itself is not news, and a mode change is never offered
      remembers: ["Bash(npm test \\(all\\))", "Files in /elsewhere"],
    });
    assert.equal(c.manager.pollSession(id).session.status, "running");
    assert.equal(c.manager.replyApproval(id, "unknown", "allow"), false);
    assert.equal(c.manager.replyApproval(id, requestId, "allow"), true);
    assert.equal(c.manager.replyApproval(id, requestId, "allow"), false);
    const done = await c.end(id);
    assert.equal(done.session.status, "idle");
    assert.equal(lastText(done), "[done] ran");
    assert.deepEqual(done.approvals, []);
    const [{ args }, { answer }] = c.log();
    assert.equal(flag(args, "--permission-prompt-tool"), "stdio");
    assert.ok(args.includes("--include-partial-messages"));
    assert.deepEqual(answer.response, {
      subtype: "success", request_id: requestId,
      response: { behavior: "allow", updatedInput: { command: "npm test", description: "Run the tests" } },
    });
    // Allowed once only
    c.send("again", "edit", id);
    await c.approval(id);
    assert.equal(flag(c.log().filter((l) => l.args)[1].args, "--settings"), undefined);
    c.manager.stopSession(id);
  },
  "a change outside the project can be allowed for its folder"() {
    const written = [];
    const grants = { allow: [], directories: [] };
    const desk = new ApprovalDesk({ stdin: { writable: true, write: (l) => written.push(JSON.parse(l)) } }, "/ws", grants, () => ({ filePath: "/other/a.txt" }));
    // What the real CLI (2.1.358) sends
    desk.onEvent({ type: "control_request", request_id: "w", request: {
      subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/other/a.txt", content: "x" },
      permission_suggestions: [
        { type: "setMode", mode: "acceptEdits", destination: "session" },
        { type: "addDirectories", directories: ["/other"], destination: "session" },
      ],
    } });
    assert.deepEqual(desk.list()[0].remembers, ["Files in /other"]);
    desk.reply("w", "always");
    assert.deepEqual(grants, { allow: ["Edit(//other/**)"], directories: ["/other"] });
    assert.deepEqual(written[0].response.response.updatedPermissions, [
      { type: "addDirectories", directories: ["/other"], destination: "session" },
      { type: "addRules", behavior: "allow", rules: [{ toolName: "Edit", ruleContent: "//other/**" }], destination: "session" },
    ]);
    assert.equal(folderEditRule("C:\\Users\\a b").ruleContent, "//c/Users/a b/**");
    for (const dir of ["/", "/a*", "/a[b]", "relative", "\\\\server\\share"]) assert.equal(folderEditRule(dir), undefined, dir);
  },
  async "a denied command does not run, and the chat goes on"() {
    const c = setup("deny");
    const id = c.send("go");
    c.manager.replyApproval(id, (await c.approval(id)).id, "deny");
    assert.equal(lastText(await c.end(id)), "[done] did not run");
  },
  async "allowed in this chat lasts for it, also after a restart, and never changes the mode"() {
    const c = setup("always");
    const id = c.send("go");
    c.manager.replyApproval(id, (await c.approval(id)).id, "always");
    await c.end(id);
    const updates = c.log()[1].answer.response.response.updatedPermissions;
    assert.deepEqual(updates.map((u) => [u.type, u.destination]), [["addRules", "session"], ["addDirectories", "session"]]);
    assert.deepEqual(updates[1].directories, ["/elsewhere"]);

    const settingsOf = async (manager, permissionMode, sessionId) => {
      const before = c.log().length;
      const sent = manager.sendMessage({ prompt: "more", permissionMode, sessionId }, { model: "default", permissionMode: "edit", workspacePath: c.ws }).sessionId;
      const { args } = await until(() => c.log()[before], "the call");
      manager.stopSession(sent);
      return flag(args, "--settings");
    };
    const restarted = new ChatSessionManager(path.join(c.dir, "data"));
    assert.deepEqual(JSON.parse(await settingsOf(restarted, "edit", id)), {
      permissions: { allow: ["Bash(npm test \\(all\\))"], additionalDirectories: ["/elsewhere"] },
    });
    assert.equal(await settingsOf(restarted, "plan", id), undefined);
    assert.equal(await settingsOf(restarted, "edit", undefined), undefined, "another chat asks again");
  },
  async "a request the CLI takes back disappears, and an unknown one gets an answer"() {
    const c = setup("cancel");
    const id = c.send("cancel");
    await c.approval(id);
    assert.equal(lastText(await c.end(id)), "gave up");
    const odd = c.send("odd");
    assert.equal(lastText(await c.end(odd)), "refused by the panel");
    assert.equal(c.log().pop().answer.response.subtype, "error");
  },
  async "stopping while it asks closes the request"() {
    const c = setup("stop");
    const id = c.send("go");
    const request = await c.approval(id);
    c.manager.stopSession(id);
    assert.deepEqual(c.manager.pollSession(id).approvals, []);
    assert.equal(c.manager.replyApproval(id, request.id, "allow"), false);
  },
  async "the answer is shown while it is written, and stays when it is stopped"() {
    const c = setup("stream");
    const id = c.send("stream");
    await until(() => c.manager.pollSession(id).liveText === "Hello", "the text, without the subagent's");
    c.manager.stopSession(id);
    const { items, liveText } = c.manager.pollSession(id);
    assert.equal(liveText, undefined);
    assert.ok(items.some((i) => i.role === "assistant" && i.text === "Hello"));
  },
  async "Full never asks, and Plan refuses"() {
    const c = setup("modes");
    for (const [mode, expected] of [["full", "bypassPermissions"], ["plan", undefined]]) {
      const before = fs.existsSync(path.join(c.ws, "calls.jsonl")) ? c.log().length : 0;
      const id = c.send("stream", mode);
      const { args } = await until(() => fs.existsSync(path.join(c.ws, "calls.jsonl")) && c.log()[before], "the call");
      c.manager.stopSession(id);
      const root = process.getuid?.() === 0;
      assert.equal(flag(args, "--permission-mode"), root ? undefined : expected, mode);
      assert.ok(!args.includes("--permission-prompt-tool"), mode);
    }
  },
  async "each worker of a team asks, and says who it is"() {
    const c = setup("team");
    const engine = new TeamworkEngine(path.join(c.dir, "team-data"));
    const { runId } = engine.startRun({ goal: "g", permissionMode: "edit" }, { workspacePath: c.ws, defaultModel: "default", permissionMode: "edit" });
    const asked = () => engine.pollRun(runId).approvals;
    await until(() => asked().length === 2, "both workers to ask");
    assert.deepEqual(asked().map((a) => a.agent).sort(), ["w1", "w2"]);
    const activity = (name) => engine.pollRun(runId).members.find((m) => m.name === name).currentActivity;
    assert.equal(activity("w1"), "Waiting for your approval");
    assert.ok(engine.replyApproval(runId, "req-w1", "always"));
    assert.ok(engine.replyApproval(runId, "req-w2", "deny"));
    assert.equal(engine.replyApproval("no-such-run", "req-w2", "deny"), false);
    // The verifier too waits for the user before a command
    await until(() => asked().length === 1, "the verifier to ask");
    assert.equal(asked()[0].agent, "verifier");
    assert.ok(engine.replyApproval(runId, "req-verifier", "allow"));
    await until(() => engine.pollRun(runId).run.status === "done", "the run to end");
    assert.deepEqual(asked(), []);
    const asking = c.log().filter((l) => l.args?.includes("--permission-prompt-tool"));
    assert.equal(asking.length, 3, "only the lead that plans does not ask");
    const { args } = asking[2];
    assert.equal(flag(args, "--allowedTools"), "Read,Glob,Grep");
    assert.match(flag(args, "--disallowedTools"), /,Edit,Write,NotebookEdit$/);
    assert.equal(args.filter((a) => a === "--disallowedTools").length, 1);
    // What was allowed for the team counts for it
    assert.match(flag(args, "--settings"), /npm test/);
  },
  async "only the panel can use its tools, and the editor's server never saves the API key"() {
    const serverPath = await bundle("index.ts", "cjs", path.join(tmp, "server-key.cjs"));
    const page = path.join(tmp, "app.html");
    fs.writeFileSync(page, "<html><head></head></html>");
    const dataDir = path.join(tmp, "panel-key");
    const connect = async (...extra) => {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [serverPath, "--data-dir", dataDir, ...extra], cwd: tmp,
        env: { ...process.env, CLAUDE_TEAMWORK_WORKSPACE: tmp, CLAUDE_TEAMWORK_APP_HTML: page }, stderr: "ignore",
      }));
      const { contents } = await client.readResource({ uri: "ui://claude-teamwork/app.html" });
      return { client, key: /content="(\w+)"/.exec(contents[0].text)?.[1], call: (name, args = {}) => client.callTool({ name, arguments: args }) };
    };
    const plugin = await connect();
    assert.match(plugin.key, /^[0-9a-f]{64}$/);
    const { tools } = await plugin.client.listTools();
    for (const { name } of tools.filter((t) => t.name.startsWith("app_"))) {
      for (const args of [{}, { panelKey: "0".repeat(64) }]) {
        const res = await plugin.call(name, args);
        assert.ok(res.isError && /Only the Claude Teamwork panel/.test(res.structuredContent.error), name);
      }
    }
    assert.ok(!(await plugin.call("app_save_config", { panelKey: plugin.key })).isError);
    const opened = await plugin.call("open_claude_teamwork");
    assert.ok(!opened.isError && !JSON.stringify([opened, tools]).includes(plugin.key), "the model must not see the key");
    await plugin.client.close();

    const again = await connect();
    assert.equal(again.key, plugin.key, "a page that is still open keeps working");
    await again.client.close();
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dataDir, "panel-key")).mode & 0o777, 0o600);

    const editor = await connect("--editor-host");
    assert.equal(editor.key, undefined);
    const hasKey = async (args) => (await editor.call("app_save_config", args)).structuredContent.config.hasApiKey;
    assert.equal(await hasKey({ anthropicApiKey: "sk-secret" }), true);
    assert.equal(await hasKey({ effort: "low" }), true);
    const saved = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");
    assert.ok(saved.includes('"low"') && !saved.includes("sk-secret"));
    assert.equal(await hasKey({ anthropicApiKey: "" }), Boolean(process.env.ANTHROPIC_API_KEY));
    await editor.client.close();
  },
  async "Efficiency mode is on for teams by default, and apart from the chats"() {
    const serverPath = await bundle("index.ts", "cjs", path.join(tmp, "server.cjs"));
    const state = async (name, saved) => {
      const dataDir = path.join(tmp, name);
      fs.mkdirSync(dataDir);
      if (saved) fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(saved));
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [serverPath, "--data-dir", dataDir, "--editor-host"], cwd: tmp,
        env: { ...process.env, CLAUDE_TEAMWORK_WORKSPACE: tmp }, stderr: "ignore",
      }));
      const call = async (tool, args = {}) => (await client.callTool({ name: tool, arguments: args })).structuredContent;
      return { call, close: () => client.close() };
    };
    const modes = ({ config }) => [config.economy, config.teamEconomy];
    const cases = [
      [undefined, [false, true]],
      [{ economy: true }, [true, true]],
      [{ economy: false, defaultModel: "gemini-4-neon-high" }, [false, false]],
      [{ economy: false, teamEconomy: false }, [false, false]],
    ];
    for (const [i, [saved, expected]] of cases.entries()) {
      const s = await state(`config-${i}`, saved);
      // Auto only without earlier settings
      assert.equal((await s.call("app_save_config", {})).config.permissionMode, saved ? "edit" : "auto");
      assert.deepEqual(modes(await s.call("app_save_config", {})), expected, JSON.stringify(saved));
      if (i === 0) {
        assert.deepEqual(modes(await s.call("app_save_config", { teamEconomy: false })), [false, false]);
        assert.deepEqual(modes(await s.call("app_save_config", { economy: true })), [true, false]);
        assert.deepEqual(await s.call("app_approval", { sessionId: "x", requestId: "y", decision: "allow" }), { ok: false });
      }
      await s.close();
    }
  },
};

let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try {
    await run();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}\n${err.stack}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${Object.keys(tests).length - failed}/${Object.keys(tests).length} approval tests passed`);
process.exit(failed ? 1 : 0);
