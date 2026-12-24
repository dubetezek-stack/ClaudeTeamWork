#!/usr/bin/env node
/** Tests for the sessions on claude.ai. A fake CLI answers the requests; no Claude account is used. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-cloud-")));
const outfile = path.join(tmp, "cloud.cjs");
await esbuild.build({
  stdin: {
    contents:
      'export * from "./cloud-sessions"; export * from "./cloud-copy"; export { loadNativeSession, listNativeSessions } from "./claude-history";',
    resolveDir: path.join(root, "src", "server"),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "error",
});

const log = path.join(tmp, "calls.jsonl");
const scenario = path.join(tmp, "scenario.json");
const mockCli = path.join(tmp, "mock-claude.cjs");
fs.writeFileSync(
  mockCli,
  `const fs = require("node:fs");
const { list, pages, once } = JSON.parse(fs.readFileSync(${JSON.stringify(scenario)}, "utf8"));
let failed = false;
const key = process.env.ANTHROPIC_API_KEY;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { type, request_id, request } = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), key, type, request }) + "\\n");
  const reply = (response, subtype = "success") =>
    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype, request_id, response } }) + "\\n");
  if (request.subtype === "initialize") return reply({});
  if (request.subtype === "list_cloud_sessions") return list === "old" ? reply(undefined, "error") : list === "exit" ? process.exit(1) : reply(list);
  if (once && !failed) return (failed = true), reply({ status: "unavailable", reason: "failed" });
  const page = pages[Number(request.cursor ?? 0)];
  reply({ status: "ok", ...page });
});
setInterval(() => {}, 1000); // stays open until it is killed
`
);
process.env.CLAUDE_TEAMWORK_MOCK_BIN = mockCli;
process.env.ANTHROPIC_API_KEY = "fake-key";
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "config");

const cloudModule = (await import(pathToFileURL(outfile).href)).default;
const { listCloudSessions, repositoryOf, readCloudTranscript, bringCloudSession, buildCopy, loadNativeSession } = cloudModule;

const play = (next) => fs.writeFileSync(scenario, JSON.stringify(next));
const calls = () =>
  fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];

const project = path.join(tmp, "my project");
fs.mkdirSync(project);
const git = (...args) => execFileSync("git", args, { cwd: project, stdio: "ignore" });
git("init");
git("remote", "add", "origin", "git@github.com:Me/App.git");
const folder = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"));
const saved = () => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : []);

const user = (uuid, text, extra = {}) => ({
  type: "user", uuid, sessionId: "remote", timestamp: "2026-01-01T10:00:00Z", message: { role: "user", content: text }, ...extra,
});
const claude = (uuid, text) => ({
  type: "assistant", uuid, requestId: "r", timestamp: "2026-01-01T10:00:05Z",
  message: { id: `m-${uuid}`, role: "assistant", model: "claude-x", content: [{ type: "text", text }] },
});
const session = (extra = {}) => ({
  id: "session_01AbCdEfGh", title: "Fix login", updatedAt: "2026-01-01T10:00:05.000Z", status: "", remoteControl: false,
  repository: "Me/App", branch: "claude/fix", here: true, ...extra,
});

const tests = {
  "the repository of a remote address"() {
    for (const url of ["git@github.com:o/n.git", "https://github.com/o/n", "https://x@github.com/o/n.git/", "ssh://git@github.com/o/n.git\n"]) {
      assert.equal(repositoryOf(url), "o/n", url);
    }
    assert.equal(repositoryOf("nothing"), "");
  },

  async "the list: this project's repository, states, order, bad rows, and no message sent"() {
    const row = (id, extra) => ({ id, title: id, last_event_at: "2026-01-01T00:00:00Z", repository: { owner: "me", name: "app" }, ...extra });
    play({ list: { status: "ok", truncated: true, sessions: [
      row("session_older", { status: "archived" }),
      row("session_newer", { title: " A\n b ", last_event_at: "2026-02-01T00:00:00Z", status: "running", environment_kind: "bridge" }),
      row("session_other", { repository: { owner: "me", name: "x" }, status: "requires_action" }),
      row("session_second", { repository: null, other_repositories: [{ owner: "ME", name: "APP" }], title: "" }),
      row("--bad id"), null, "x",
    ] } });
    const { sessions, repository, truncated } = await listCloudSessions(project);
    assert.equal(repository, "Me/App");
    assert.equal(truncated, true);
    const byId = Object.fromEntries(sessions.map((s) => [s.id, s]));
    assert.equal(sessions.length, 4);
    assert.equal(sessions[0].id, "session_newer");
    assert.deepEqual([sessions[0].title, sessions[0].status, sessions[0].remoteControl, sessions[0].here], ["A b", "running", true, true]);
    assert.equal(byId.session_older.status, "archived");
    assert.deepEqual([byId.session_other.here, byId.session_other.status], [false, "waiting"]);
    assert.deepEqual([byId.session_second.here, byId.session_second.title], [true, "Untitled"]);

    const all = calls();
    assert.ok(all.every((c) => c.type === "control_request"), "a user line would spend the plan");
    assert.ok(all.every((c) => c.key === undefined), "the API key is not an account");
    assert.ok(all[0].args.includes("--strict-mcp-config"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.throws(() => process.kill(all[0].pid, 0), "the CLI is closed");
  },

  async "without a repository every session is shown"() {
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    const { sessions, repository } = await listCloudSessions(plain);
    assert.equal(repository, "");
    assert.ok(sessions.every((s) => s.here));
  },

  async "problems are explained"() {
    for (const [list, expected] of [
      [{ status: "unavailable", reason: "not_signed_in" }, /Sign in/],
      [{ status: "unavailable", reason: "new_one", message: "From the CLI" }, /From the CLI/],
      ["old", /Update it/],
      ["exit", /closed without an answer/],
    ]) {
      play({ list });
      await assert.rejects(listCloudSessions(project), expected);
    }
  },

  async "the transcript: every page, an empty one, a retry, and no endless loop"() {
    play({ once: true, pages: [
      { entries: [user("u1", "hi")], next_cursor: "1" }, { entries: [], next_cursor: "2" }, { entries: [claude("a1", "yo")] },
    ] });
    assert.deepEqual((await readCloudTranscript("session_01AbCdEfGh")).map((e) => e.uuid), ["u1", "a1"]);
    play({ pages: [{ entries: [user("u1", "hi")], next_cursor: "0" }] });
    await assert.rejects(readCloudTranscript("session_01AbCdEfGh"), /too long/);
  },

  "the copy has only the conversation, in one chain"() {
    const entries = [
      user("u1", "hi"), user("u1", "hi"), user("s1", "sub", { isSidechain: true }), user("s2", "sub", { parent_tool_use_id: "t" }),
      { type: "system", uuid: "x" }, { type: "result" }, user("m1", "meta", { isMeta: true }), claude("a1", "yo"),
    ];
    const text = buildCopy(entries, session(), { sessionId: "new-session", cwd: project, savedAt: "2026-01-02T00:00:00Z" });
    const lines = text.trim().split("\n").map((l) => JSON.parse(l));
    const messages = lines.filter((l) => l.message);
    assert.deepEqual(messages.map((m) => [m.uuid, m.parentUuid]), [["u1", null], ["m1", "u1"], ["a1", "m1"]]);
    assert.ok(lines.every((l) => l.sessionId === "new-session"));
    assert.ok(messages.every((m) => m.cwd === project));
    assert.equal(messages[1].isMeta, true);
    assert.equal(lines[0].type, "teleported-from");
    assert.equal(lines.at(-1).remoteSessionId, "session_01AbCdEfGh");
    assert.equal(buildCopy([], session(), { sessionId: "n", cwd: "/", savedAt: "" }), null);
  },

  async "opening: a copy, the same copy, an update, and a new copy after it was continued"() {
    play({ pages: [{ entries: [user("u1", "hi"), claude("a1", "yo")] }] });
    const [first, twin] = await Promise.all([bringCloudSession(project, session()), bringCloudSession(project, session())]);
    assert.equal(first.copied, true);
    assert.deepEqual(twin, first);
    const file = path.join(folder, `${first.claudeSessionId}.jsonl`);
    assert.deepEqual(saved(), [path.basename(file)]);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const data = await loadNativeSession(project, first.claudeSessionId);
    assert.equal(data.title, "Fix login");
    assert.equal(data.cwd, project);
    assert.deepEqual(data.items.map((i) => [i.role, i.text]), [["user", "hi"], ["assistant", "yo"]]);

    const before = calls().length;
    assert.deepEqual(await bringCloudSession(project, session()), { ...first, copied: false });
    assert.equal(calls().length, before, "nothing is downloaded again");

    const later = session({ updatedAt: "2099-01-01T00:00:00.000Z" });
    play({ pages: [{ entries: [user("u1", "hi"), claude("a1", "yo"), user("u2", "more")] }] });
    assert.deepEqual(await bringCloudSession(project, later), first);
    assert.equal((await loadNativeSession(project, first.claudeSessionId)).items.length, 3);

    fs.appendFileSync(file, `${JSON.stringify({ ...user("u3", "said here"), sessionId: first.claudeSessionId })}\n`);
    const continued = fs.readFileSync(file, "utf8");
    const next = await bringCloudSession(project, later);
    assert.notEqual(next.claudeSessionId, first.claudeSessionId);
    assert.equal(fs.readFileSync(file, "utf8"), continued, "what was said here is kept");
    assert.equal(saved().length, 2);
  },

  async "without a history: Remote Control of another computer has no copy, and a new cloud session says so"() {
    play({ pages: [{ entries: [] }] });
    const before = saved();
    assert.equal(await bringCloudSession(project, session({ id: "session_01Elsewhere", remoteControl: true })), null);
    await assert.rejects(bringCloudSession(project, session({ id: "session_01NewEmpty" })), /no messages yet/);
    assert.deepEqual(saved(), before);
  },

  async "a Remote Control session of this computer opens the original"() {
    const id = "11111111-2222-3333-4444-555555555555";
    const mark = { type: "bridge-session", sessionId: id, bridgeSessionId: "cse_01Remote99" };
    fs.writeFileSync(path.join(folder, `${id}.jsonl`), [user("u1", "hi"), mark].map((l) => `${JSON.stringify(l)}\n`).join(""));
    // A fork brings the mark along, and a message may mention the ID
    const fork = "99999999-2222-3333-4444-555555555555";
    fs.writeFileSync(path.join(folder, `${fork}.jsonl`), [mark, user("u1", 'session_01Remote99 "bridge-session"')].map((l) => `${JSON.stringify(l)}\n`).join(""));
    const before = calls().length;
    assert.deepEqual(await bringCloudSession(project, session({ id: "session_01Remote99", remoteControl: true })), { claudeSessionId: id, copied: false });
    assert.equal(calls().length, before);
  },
};

let failures = 0;
try {
  for (const [name, run] of Object.entries(tests)) {
    try {
      await run();
      console.log(`✓ ${name}`);
    } catch (err) {
      failures++;
      console.error(`✗ ${name}\n${err.stack}`);
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
