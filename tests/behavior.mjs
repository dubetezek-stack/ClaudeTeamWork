#!/usr/bin/env node
/**
 * Behavior tests for the Teamwork engine and the model list.
 * Each scenario scripts a fake `claude` CLI through `scenario.json` in its own
 * workspace, so scenarios run in parallel without using a Claude account.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-behavior-"));

const mockCli = path.join(tmp, "mock-claude.cjs");
fs.writeFileSync(
  mockCli,
  `const fs = require("node:fs");
const args = process.argv.slice(2);
const firstLine = () => {
  const byte = Buffer.alloc(1);
  const bytes = [];
  for (;;) {
    try { if (fs.readSync(0, byte, 0, 1) === 0 || byte[0] === 10) break; } catch (e) { if (e.code === "EAGAIN") continue; throw e; }
    bytes.push(byte[0]);
  }
  return Buffer.from(bytes).toString("utf8");
};
const viaStdin = args.includes("--input-format");
const prompt = viaStdin ? JSON.parse(firstLine()).message.content : args[args.indexOf("-p") + 1];
const role = /^\\[TEAMWORK_ROLE: @([^\\]]+)\\]/.exec(prompt)[1];
const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
const read = () => fs.existsSync("calls.jsonl")
  ? fs.readFileSync("calls.jsonl", "utf8").trim().split("\\n").map((l) => JSON.parse(l)) : [];
const index = read().filter((c) => c.role === role).length;
fs.appendFileSync("calls.jsonl", JSON.stringify({ role, resume, prompt, args }) + "\\n");
const steps = JSON.parse(fs.readFileSync("scenario.json", "utf8"))[role] || [{}];
const step = steps[Math.min(index, steps.length - 1)];
const out = (o) => process.stdout.write(JSON.stringify({ session_id: "s-" + role, ...o }) + "\\n");
out({ type: "system", subtype: "init", model: "claude-test-" + (args[args.indexOf("--model") + 1] || "x") });
if (step.remote) {
  const { request_id, request } = JSON.parse(firstLine());
  fs.appendFileSync("remote.jsonl", JSON.stringify(request) + "\\n");
  out({ type: "control_response", response: { request_id, ...step.remote } });
}
setTimeout(() => {
  if (step.exit) { process.stderr.write(step.stderr || "boom"); process.exit(step.exit); }
  const text = step.text ?? (role === "verifier" ? "[verified] ok" : "[done] ok");
  for (const input of step.tools || []) out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input }] } });
  for (const event of step.stream || []) out({ type: "stream_event", ...event });
  if (step.hang) return setTimeout(() => {}, 60000);
  for (const [name, input] of step.uses || []) {
    out({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
    if (name === "Edit") fs.writeFileSync(input.file_path, fs.readFileSync(input.file_path, "utf8").replace(input.old_string, input.new_string));
  }
  if (!step.subtype) out({ type: "assistant", message: { content: [{ type: "text", text }] } });
  if (step.limits) out({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: step.limits } });
  out({ type: "result", subtype: step.subtype || "success", result: step.subtype ? undefined : text,
    total_cost_usd: 0.5 * (index + 1), // cumulative, like the real CLI
    model_usage_since_last_result: { m: { costUSD: 0.5, inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 30, cacheCreationInputTokens: 4 } } });
}, step.delay ?? 20);
`
);
process.env.CLAUDE_TEAMWORK_MOCK_BIN = mockCli;
process.env.CLAUDE_TEAMWORK_KEEP_AWAKE = "0";

// Answers like agy 1.6.2: `models` is plain text, and each stream line is {event, [event]: {...}}
const GEMINI = "gemini-4-neon-high";
const AGY_USAGE = {
  status: "SUCCESS",
  command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.0734, reset_time: "2026-12-26T13:56:05Z" },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.5 },
      { id: "gemini-x", name: "Monthly Limit Remaining", window: "monthly" },
      { id: "gemini-y", name: "Off Limit Remaining", window: "y", disabled: true, remaining_fraction: 1 },
    ] },
    { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0 }] },
  ] } },
};
const AGY_MODELS = `${GEMINI}\tGemini Neon (High)\ngemini-4-carbon-low\tGemini Carbon (Low)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n`;
const mockAgy = path.join(tmp, "mock-agy.cjs");
fs.writeFileSync(
  mockAgy,
  `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "login") process.exit(0);
if (args[0] === "models") { process.stdout.write(${JSON.stringify(AGY_MODELS)}); process.exit(0); }
if (args[0] === "usage") { process.stdout.write(${JSON.stringify(JSON.stringify(AGY_USAGE))}); process.exit(0); }
const value = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const prompt = value("-p");
const role = /^\\[TEAMWORK_ROLE: @([^\\]]+)\\]/.exec(prompt)[1];
const index = fs.readFileSync("calls.jsonl", "utf8").trim().split("\\n").filter((l) => JSON.parse(l).role === role).length;
fs.appendFileSync("calls.jsonl", JSON.stringify({ cli: "agy", role, resume: value("--conversation"), prompt, args, key: "ANTHROPIC_API_KEY" in process.env }) + "\\n");
const steps = JSON.parse(fs.readFileSync("scenario.json", "utf8"))[role] || [{}];
const step = steps[Math.min(index, steps.length - 1)];
const conversation_id = "g-" + role;
const out = (event, body) => process.stdout.write(JSON.stringify({ event, conversation_id, [event]: body }) + "\\n");
if (step.stderr) process.stderr.write(step.stderr + "\\n");
out("init", { model: value("--model"), permission_mode: "x" });
const tool = { step_index: 1, state: "RUNNING", step_type: "tool", tool_name: "run_command" };
out("step_update", tool);
out("step_update", { ...tool, tool_info: { name: "run_command", parameters: { CommandLine: "ls -a" } } });
out("step_update", { ...tool, state: "DONE", tool_info: { name: "run_command", parameters: { CommandLine: "ls -a" }, output: "x" } });
setTimeout(() => {
  const text = step.text ?? "[done] gemini ok";
  for (const text_delta of [text.slice(0, 4), text.slice(4)]) out("step_update", { step_index: 2, step_type: "agent_response", text_delta });
  if (step.silent) process.exit(0);
  const usage = { input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 60, total_tokens: 115 };
  out("result", { conversation_id, status: step.error ? "ERROR" : "SUCCESS", response: step.error ? "" : text, error: step.error, usage });
  process.exitCode = step.error ? 3 : 0;
}, step.delay ?? 20);
`
);
process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN = mockAgy;

/** Another `copy` has its own module state, like a restarted server. */
async function load(entry, copy = "") {
  const outfile = path.join(tmp, `${path.basename(entry, ".ts")}${copy}.mjs`);
  await esbuild.build({
    entryPoints: [path.resolve(root, "src", "server", entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "error",
  });
  return import(pathToFileURL(outfile).href);
}

const { TeamworkEngine, parallelLimit, parseLeadPlan } = await load("teamwork-engine.ts");
const { ReadPool } = await load("read-pool.ts");
const { leanArgs } = await load("economy.ts");
const gemini = await load("gemini.ts");
const platform = await load("platform.ts");
const { describeToolCall, summarizeToolCall } = await load("tool-label.ts");
const { appendToLog, logNewTurn, logToolCall, readAnswerJson, splitAgentLog } = await load("../shared/agent-log.ts");
const { UsageMeter, limitsSection, lowestGeminiLimit } = await load("usage.ts");
const { ModelDiscoveryEngine, isModelNew, selectRelevantModels } = await load("models.ts");

/** An engine with its own limits: how much of Claude is used and of Gemini is left, from 0 to 1. */
async function engineWithLimits(copy, claudeUsed, geminiLeft) {
  const entry = path.join(tmp, `team-${copy}.ts`);
  const from = (file) => JSON.stringify(path.join(root, "src", "server", file));
  fs.writeFileSync(
    entry,
    `export { TeamworkEngine } from ${from("teamwork-engine")};
export { getGeminiInfo } from ${from("gemini")};
export { UsageMeter } from ${from("usage")};`
  );
  const team = await load(entry);
  new team.UsageMeter(false).observe({
    type: "rate_limit_event",
    rate_limit_info: { unifiedWindows: { five_hour: { utilization: claudeUsed } } },
  });
  const agy = path.join(tmp, `agy-${copy}.cjs`);
  const usage = { command: { data: { groups: [
    { name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: geminiLeft }] },
  ] } } };
  const answers = { models: AGY_MODELS, usage: JSON.stringify(usage) };
  fs.writeFileSync(agy, `process.stdout.write(${JSON.stringify(answers)}[process.argv[2]] || "");`);
  // The binary is chosen before the first await, and the answer is cached for the run
  process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN = agy;
  const info = team.getGeminiInfo();
  process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN = mockAgy;
  assert.equal((await info).quota.length, 1);
  return team.TeamworkEngine;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PLAN = JSON.stringify({
  summary: "plan",
  workers: ["w1", "w2"].map((name) => ({
    name,
    taskTitle: name,
    ownedFiles: [`${name}.txt`],
    instructions: `do ${name}`,
  })),
  verificationCriteria: "check",
});

/** PLAN with these fields added to the worker of each position, and to the plan itself. */
const planWith = (workers, top = {}) => {
  const [base] = JSON.parse(PLAN).workers;
  return [{
    text: JSON.stringify({
      ...JSON.parse(PLAN),
      ...top,
      workers: workers.map((w, i) => ({ ...base, name: `w${i + 1}`, ownedFiles: [`w${i + 1}.txt`], ...w })),
    }),
  }];
};

/** A plan in which the lead keeps the task; `verify` is left out when undefined. */
const soloPlan = (verify, extra = {}) =>
  JSON.stringify({
    summary: "small edit",
    leadTask: { taskTitle: "Rename the title", ownedFiles: ["a.txt"], verify, ...extra },
    verificationCriteria: "check",
  });

/** What a lead writes in "leadTask" to do it on a cheaper model. */
const CHEAPER = { model: "haiku", effort: "low", instructions: "Change the title in a.txt" };

/** The same plan, with the first worker on Gemini. */
const MIXED = JSON.stringify({
  ...JSON.parse(PLAN),
  workers: JSON.parse(PLAN).workers.map((w, i) => ({ ...w, agent: i === 0 ? "gemini" : "claude" })),
});

function start(name, scenario, options = {}, parallelWorkers = 2, input = {}, files = {}, Engine = TeamworkEngine) {
  const ws = path.join(tmp, name.replace(/\W+/g, "-"));
  fs.mkdirSync(ws);
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(ws, file), text);
  fs.writeFileSync(
    path.join(ws, "scenario.json"),
    JSON.stringify({ lead: [{ text: PLAN }], ...scenario })
  );
  let dataDir = path.join(ws, "data");
  let engine = new Engine(dataDir);
  const defaults = {
    workspacePath: ws, defaultModel: "default", leadModel: "", workerModel: "",
    verifierModel: "", parallelWorkers: 2, permissionMode: "edit", useNativeAgentTeams: false,
    ...options,
  };
  const { runId } = engine.startRun(
    { goal: "goal", workspacePath: ws, parallelWorkers: parallelWorkers || undefined, ...input },
    defaults
  );
  const run = {
    poll: (outputOf) => engine.pollRun(runId, undefined, outputOf),
    member: (m) => run.poll().members.find((x) => x.name === m),
    say: (to, msg, changed, files) =>
      engine.postUserMessage(runId, to, msg, { ...defaults, ...changed }, files),
    stop: (m) => engine.stopRun(runId, m),
    resume: (changed) => engine.resumeRun(runId, { ...defaults, ...changed }),
    listed: () => engine.listSummaries().find((x) => x.id === runId),
    saved: () => JSON.parse(fs.readFileSync(path.join(dataDir, "team-runs.json"), "utf8")).find((x) => x.run.id === runId),
    idle: () => run.until(() => run.poll().run.canResume, "the run to be resumable"),
    /** A new server that only has what the old one had on disk when it died. */
    crash: () => {
      const old = engine;
      const before = dataDir;
      dataDir += "-next";
      fs.cpSync(before, dataDir, { recursive: true });
      old.stopRun(runId);
      engine = new Engine(dataDir);
    },
    context: () => engine.sharedContext.get(ws),
    calls: (role) => {
      const f = path.join(ws, "calls.jsonl");
      const all = fs.existsSync(f)
        // The last line may still be being written
        ? fs.readFileSync(f, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l))
        : [];
      return role ? all.filter((c) => c.role === role) : all;
    },
    until: async (check, what, ms = 15000) => {
      const deadline = Date.now() + ms;
      while (!check()) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${what}: ${JSON.stringify(run.poll(), null, 1)}`);
        }
        await sleep(15);
      }
    },
    finish: async () => {
      await run.until(
        () => ["done", "error", "stopped"].includes(run.poll().run.status),
        "the run to finish"
      );
      return run.poll().run;
    },
  };
  return run;
}

const flag = (call, name) =>
  call.args.includes(name) ? call.args[call.args.indexOf(name) + 1] : undefined;

const tests = {
  async "economy mode picks the model by difficulty and raises it for a fix"() {
    const plan = JSON.parse(PLAN);
    plan.workers[0].difficulty = "simple";
    plan.workers[1].difficulty = "hard";
    const r = start(
      "economy",
      { lead: [{ text: JSON.stringify(plan) }], verifier: [{ text: "[fix:@w1] typo" }, {}] },
      { economy: true, workerModel: "opus" }
    );
    assert.equal((await r.finish()).status, "done");
    const models = (role) => r.calls(role).map((c) => flag(c, "--model"));
    assert.deepEqual(models("lead"), ["opus"]);
    assert.deepEqual(models("w1"), ["haiku", "sonnet"]);
    assert.deepEqual(models("w2"), ["opus"]);
    assert.deepEqual(models("verifier"), ["sonnet", "sonnet"]);
    for (const call of r.calls()) {
      assert.equal(flag(call, "--effort"), "medium");
      const tools = { lead: "Read,Glob,Grep", verifier: "Read,Glob,Grep,Bash" }[call.role];
      assert.equal(flag(call, "--tools"), tools ?? "Read,Edit,Write,Glob,Grep,Bash");
      assert.ok(call.args.includes("--strict-mcp-config"));
    }
  },
  async "the lead's effort is the default of the team, not forced on weaker models"() {
    const plan = JSON.parse(PLAN);
    plan.workers[0].difficulty = "simple";
    const r = start(
      "economy-effort",
      { lead: [{ text: JSON.stringify(plan) }], verifier: [{ text: "[fix:@w1] typo" }, {}] },
      { economy: true, effort: "high" }
    );
    assert.equal((await r.finish()).status, "done");
    const efforts = (role) => r.calls(role).map((c) => flag(c, "--effort"));
    assert.deepEqual(efforts("lead"), ["high"]);
    for (const role of ["w1", "w2", "verifier"]) assert.ok(efforts(role).every((e) => e === "medium"));
    assert.deepEqual(r.calls("w1").map((c) => flag(c, "--model")), ["haiku", "sonnet"]);
    assert.deepEqual(r.calls("w2").map((c) => flag(c, "--model")), ["sonnet"]);
  },
  async "in economy mode the lead chooses models and effort, and a fix goes one step up"() {
    const lead = planWith(
      [{ model: "haiku", effort: "low", difficulty: "hard" }, { model: "gpt", effort: "default", difficulty: "hard" }, { model: "opus" }],
      { verifier: { model: "sonnet", effort: "high" } }
    );
    const scenario = { lead, verifier: [{ text: "[fix:@w1] typo" }, {}] };
    const used = (r, role) => r.calls(role).map((c) => [flag(c, "--model"), flag(c, "--effort")]);
    const r = start("leadchoice", scenario, { economy: true });
    assert.equal((await r.finish()).status, "done");
    assert.match(r.calls("lead")[0].prompt, /"model": "haiku \| sonnet \| opus"[^]*"verifier": \{"model"/);
    assert.deepEqual(used(r, "w1"), [["haiku", "low"], ["sonnet", "low"]]);
    assert.deepEqual(used(r, "w2"), [["opus", "medium"]]);
    assert.deepEqual(used(r, "w3"), [["opus", "medium"]]);
    assert.deepEqual(used(r, "verifier"), [["sonnet", "high"], ["sonnet", "high"]]);
    assert.equal(r.poll().run.verifierModel, "sonnet");

    const own = start("leadchoice-effort", scenario, { economy: true, effort: "max" });
    await own.finish();
    assert.deepEqual(used(own, "lead"), [["opus", "max"]]);
    assert.deepEqual(used(own, "w1"), [["haiku", "low"], ["sonnet", "low"]]);
    assert.deepEqual(used(own, "w2"), [["opus", "medium"]]);
    assert.deepEqual(used(own, "verifier"), [["sonnet", "high"], ["sonnet", "high"]]);

    const off = start("leadchoice-off", scenario, { workerModel: "opus", verifierModel: "opus", splitSimple: false });
    await off.finish();
    assert.doesNotMatch(off.calls("lead")[0].prompt, /"model"|"effort"/);
    for (const role of ["w1", "verifier"]) {
      assert.ok(used(off, role).every(([model, effort]) => model === "opus" && effort === undefined));
    }
  },
  async "invalid models of the lead are ignored, also for the verifier"() {
    const lead = planWith([{ model: 5, effort: "huge" }], { verifier: { model: "claude", effort: "default" } });
    const r = start("badchoice", { lead }, { economy: true });
    assert.equal((await r.finish()).status, "done");
    const used = (role) => [flag(r.calls(role)[0], "--model"), flag(r.calls(role)[0], "--effort")];
    assert.deepEqual(used("w1"), ["sonnet", "medium"]);
    assert.deepEqual(used("verifier"), ["sonnet", "medium"]);
  },
  async "the lead's model and effort are the ceiling, also in the fix round"() {
    const lead = planWith(
      [{ model: "sonnet", effort: "high" }, { model: "opus", effort: "high" }, { model: "haiku", effort: "max" }],
      { verifier: { model: "opus", effort: "xhigh" } }
    );
    const scenario = { lead, verifier: [{ text: "[fix:@w1] typo" }, {}] };
    const used = (r, role) => r.calls(role).map((c) => [flag(c, "--model"), flag(c, "--effort")]);
    const r = start("effort-ceiling", scenario, { economy: true });
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual(used(r, "w1"), [["sonnet", "high"], ["opus", "medium"]]);
    assert.deepEqual(used(r, "w2"), [["opus", "medium"]]);
    assert.deepEqual(used(r, "w3"), [["haiku", "high"]]);
    assert.ok(used(r, "verifier").every(([m, e]) => m === "opus" && e === "medium"));
    const [{ prompt }] = r.calls("lead");
    assert.match(prompt, /You run on "opus" with "medium" effort/);
    assert.match(prompt, /"effort": "low \| medium \| high",[^]*"verifier": \{[^}]*"effort": "low \| medium \| high"\}/);

    const low = start("effort-ceiling-low", scenario, { economy: true, leadModel: "haiku", effort: "low" });
    await low.finish();
    assert.ok(low.calls().every((c) => flag(c, "--effort") === "low"));
    assert.match(low.calls("lead")[0].prompt, /"effort": "low",/);
  },
  async "the selected model is the ceiling for workers, verifier and fix rounds"() {
    const lead = planWith(
      [{ model: "opus" }, { model: "haiku" }, { difficulty: "hard" }],
      { verifier: { model: "opus" } }
    );
    const top = "claude-sonnet-5-6";
    const r = start(
      "ceiling-sonnet",
      { lead, verifier: [{ text: "[fix:@w2] typo" }, {}] },
      { economy: true, defaultModel: top }
    );
    assert.equal((await r.finish()).status, "done");
    const models = (run, role) => run.calls(role).map((c) => flag(c, "--model"));
    assert.deepEqual(models(r, "lead"), [top]);
    assert.deepEqual(models(r, "w1"), [top]);
    assert.deepEqual(models(r, "w2"), ["haiku", top]);
    assert.deepEqual(models(r, "w3"), [top]);
    assert.ok(models(r, "verifier").every((m) => m === top));
    const [{ prompt }] = r.calls("lead");
    assert.match(prompt, /"model": "haiku \| sonnet",[^]*"verifier": \{"model": "sonnet",/);
    assert.doesNotMatch(prompt, /opus/);

    const low = start(
      "ceiling-haiku",
      { lead, verifier: [{ text: "[fix:@w1] typo" }, {}] },
      { economy: true, leadModel: "haiku", defaultModel: "opus" }
    );
    assert.equal((await low.finish()).status, "done");
    assert.ok(low.calls().every((c) => flag(c, "--model") === "haiku"));
    assert.match(low.calls("lead")[0].prompt, /"model": "haiku",[^]*"verifier": \{"model": "haiku",/);
    assert.doesNotMatch(low.calls("lead")[0].prompt, /opus|sonnet/);
  },
  async "a worker starts after those it depends on, and gets their reports"() {
    const lead = planWith([
      { name: "Last One", dependsOn: ["@API Server", "w3", "nobody", "Last One"] },
      { name: "API Server" },
      {},
    ]);
    const r = start("depends", {
      lead,
      "api-server": [{ delay: 300, text: "[done] the port is 4100" }],
      w3: [{ exit: 1, stderr: "disk full" }],
    }, {}, 3);
    await r.until(() => r.calls("api-server").length === 1, "the dependency to start");
    assert.match(r.member("last-one").currentActivity, /^Waiting for @api-server/);
    assert.deepEqual(r.member("last-one").dependsOn, ["api-server", "w3"]);
    assert.equal((await r.finish()).status, "error");
    assert.deepEqual(r.calls().map((c) => c.role).slice(-2), ["last-one", "verifier"]);
    const [{ prompt }] = r.calls("last-one");
    assert.match(prompt, /Results of the workers you depend on:\n- @api-server \(done\)[^\n]*the port is 4100\n- @w3 \(error\)[^\n]*disk full[^\n]*did not finish/);
    assert.doesNotMatch(r.calls("api-server")[0].prompt, /Results of the workers/);
  },
  async "circles are cut, and workers that share a file run one after the other"() {
    const lead = planWith([
      { dependsOn: ["w2"] }, { dependsOn: ["w3"] }, { dependsOn: ["w1"] },
      { ownedFiles: ["./same.txt"] }, { ownedFiles: ["same.txt"] },
    ]);
    const r = start("circle", { lead, w4: [{ delay: 200 }] }, {}, 5);
    await r.until(() => r.calls("w4").length === 1, "w4 to start");
    assert.equal(r.calls("w5").length, 0);
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual(
      ["w1", "w2", "w3", "w4", "w5"].map((w) => r.member(w).dependsOn),
      [["w2"], ["w3"], undefined, undefined, ["w4"]]
    );
    const order = r.calls().map((c) => c.role).filter((n) => /w[123]/.test(n));
    assert.deepEqual(order, ["w3", "w2", "w1"]);
    assert.equal(r.calls("w5").length, 1);
  },
  async "stopping a run while a worker waits for another one ends it"() {
    const lead = planWith([{}, { dependsOn: ["w1"] }]);
    const r = start("stopwaiting", { lead: [...lead, ...lead], w1: [{ delay: 5000 }, {}] });
    await r.until(() => r.calls("w1").length === 1, "w1 to start");
    r.stop();
    assert.equal(r.poll().run.status, "stopped");
    assert.equal(r.member("w2").status, "stopped");
    // It only accepts a new request once the old pipeline has ended
    await r.until(() => { try { return r.say("team", "again"); } catch { return false; } }, "the stop");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.calls("w2").length, 1);
  },
  async "a stopped dependency lets the next worker start, also when a message restarts it"() {
    const lead = planWith([{}, { dependsOn: ["w1"] }]);
    const r = start("stopdependency", { lead, w1: [{ delay: 5000 }] });
    await r.until(() => r.calls("w1").length === 1, "w1 to start");
    r.stop("w1");
    assert.equal((await r.finish()).status, "done");
    assert.match(r.calls("w2")[0].prompt, /- @w1 \(stopped\)/);

    const again = start("restartdependency", { lead, w1: [{ delay: 5000 }, { delay: 300, text: "[done] used blue" }] });
    await again.until(() => again.calls("w1").length === 1, "w1 to start");
    again.stop("w1");
    again.say("w1", "use blue");
    assert.equal((await again.finish()).status, "done");
    assert.match(again.calls("w2")[0].prompt, /- @w1 \(done\)[^\n]*used blue/);
    assert.equal(again.calls("w1").length, 2);
  },
  async "a waiting worker that is stopped and then gets a message runs once, in its turn"() {
    const lead = planWith([{}, { dependsOn: ["w1"] }]);
    const r = start("requeue", { lead, w1: [{ delay: 400 }] });
    await r.until(() => r.calls("w1").length === 1, "w1 to start");
    r.stop("w2");
    r.say("w2", "use blue");
    assert.equal(r.member("w2").status, "waiting");
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual(r.calls().map((c) => c.role), ["lead", "w1", "w2", "verifier"]);
    assert.match(r.calls("w2")[0].prompt, /do w1[^]*use blue/);
  },
  async "the code the lead points to is pasted for files the worker does not own"() {
    const text = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = "text ${i + 1}";`).join("\n");
    const context = [
      { file: "other.ts", lines: "10-12", note: "the contract" },
      { file: "own.ts", lines: "20" },
      { lines: "1-2" }, null,
    ];
    const lead = planWith([{ ownedFiles: ["own.ts"], context }, {}]);
    const r = start("excerpt", { lead }, {}, 2, {}, { "other.ts": text, "own.ts": text.replaceAll("text", "mine") });
    assert.equal((await r.finish()).status, "done");
    const [{ prompt }] = r.calls("w1");
    assert.match(prompt, /"text 10"[^]*"text 12"/);
    assert.match(prompt, /the contract/);
    assert.doesNotMatch(prompt, /"text 9"|"text 13"|"mine/);
    assert.doesNotMatch(r.calls("w2")[0].prompt, /"text 1/);
  },
  async "the read pool finds moved code again and ignores what it may not keep"() {
    const ws = path.join(tmp, "pool");
    fs.mkdirSync(ws);
    const file = path.join(ws, "a.ts");
    const text = Array.from({ length: 10 }, (_, i) => `const a${i + 1} = ${i + 1};`).join("\n");
    fs.writeFileSync(file, text);
    fs.writeFileSync(path.join(ws, ".env"), "TOKEN=1");
    fs.writeFileSync(path.join(tmp, "outside.ts"), "const outside = 1;");

    const pool = new ReadPool(ws);
    const refs = () => pool.refsForWorker(["w1"], "see a.ts, .env and outside.ts", [".env", "../outside.ts"], []);
    pool.observe("w1", "Read", { file_path: file, offset: 4, limit: 2 });
    pool.observe("w1", "Read", { file_path: path.join(ws, ".env") });
    pool.observe("w1", "Read", { file_path: path.join(tmp, "outside.ts") });
    pool.observe("w1", "Write", { file_path: ".env", content: "TOKEN=2" });
    pool.observe("w1", "Write", { file_path: "../outside.ts", content: "const outside = 1;" });
    assert.deepEqual(refs(), [{ file: "a.ts", from: 4, to: 5, note: "read by @w1" }]);
    assert.deepEqual(pool.refsForVerifier(), []);

    fs.writeFileSync(file, `// one\n// two\n${text}`);
    assert.deepEqual(refs(), [{ file: "a.ts", from: 6, to: 7, note: "read by @w1" }]);
    fs.writeFileSync(file, text.replace("const a4 = 4;", "const a4 = 0;"));
    assert.deepEqual(refs(), []);
  },
  async "later agents get the code already read, and the verifier the changed code"() {
    const code = (name) => Array.from({ length: 30 }, (_, i) => `const ${name}${i + 1} = "${name} ${i + 1}";`).join("\n");
    const lead = planWith([
      {},
      { dependsOn: ["w1"], ownedFiles: ["own.ts"], instructions: "use api.ts" },
      { instructions: "use api.ts and base.ts" },
    ]);
    const read = (file, offset) => ["Read", { file_path: file, offset, limit: 3 }];
    const scenario = {
      lead: [{ ...lead[0], uses: [read("base.ts", 4)] }],
      w1: [{ uses: [read("api.ts", 10), read("own.ts", 5)] }],
      w2: [{ uses: [["Edit", { file_path: "own.ts", old_string: 'const mine20 = "mine 20";', new_string: 'const fresh = "by w2";' }]] }],
    };
    const files = { "api.ts": code("api"), "base.ts": code("base"), "own.ts": code("mine") };
    const r = start("readpool", scenario, {}, 1, {}, files);
    assert.equal((await r.finish()).status, "done");
    const prompt = (role) => r.calls(role)[0].prompt;

    assert.match(prompt("w2"), /"api 10"[^]*"api 12"/);
    assert.match(prompt("w2"), /- own\.ts:5-7: read by @w1/);
    assert.doesNotMatch(prompt("w2"), /"mine 5"|"api 13"|"base 4"/);
    // w3 does not wait for w1, so it only gets what the lead read
    assert.match(prompt("w3"), /"base 4"[^]*"base 6"/);
    assert.doesNotMatch(prompt("w3"), /"api 10"/);
    assert.match(prompt("verifier"), /current code around the team's changes[^]*"mine 19"[^]*const fresh = "by w2";[^]*"mine 21"/);
    assert.doesNotMatch(prompt("verifier"), /"api 10"|"base 4"/);
  },
  async "a worker gets a short goal and the plan, and the verifier the full goal"() {
    const goal = `start ${"x".repeat(9000)} end-of-goal`;
    const lead = planWith([{ ownedFiles: ["a/1.ts"] }, { ownedFiles: ["a/2.ts"], taskTitle: "near" }, { ownedFiles: ["b/3.ts"], taskTitle: "far away" }]);
    const r = start("shortgoal", { lead }, {}, 2, { goal });
    assert.equal((await r.finish()).status, "done");
    const [{ prompt }] = r.calls("w1");
    assert.match(prompt, /Overall Goal: start x+\.\.\.\nPlan: plan\n/);
    assert.match(prompt, /- @w2: near \(owns: a\/2\.ts\)\n- Others: @w3 \(b\/3\.ts\)/);
    assert.doesNotMatch(prompt, /end-of-goal|far away/);
    assert.match(r.calls("verifier")[0].prompt, /end-of-goal[^]*git diff/);
    assert.doesNotMatch(r.calls("verifier")[0].prompt, /current code around|pasted above/);
  },
  async "workers that may touch the same files run one after the other"() {
    const waits = (a, b) => parseLeadPlan(JSON.stringify({ workers: [{ name: "a", ownedFiles: a }, { name: "b", ownedFiles: b }] }), "g", false, "/w").workers[1].dependsOn.length > 0;
    for (const [a, b] of [
      [["src/App.ts"], ["./src/app.ts"]],
      [["src/ui/"], ["src/ui/main.ts"]],
      [["src/ui"], ["src/ui/main.ts"]],
      [["src/ui/*.ts"], ["src/ui/main.ts"]],
      [["/w/src/a.ts"], ["src/a.ts"]],
      [[], ["src/a.ts"]],
    ]) assert.ok(waits(a, b), `${a} and ${b}`);
    assert.ok(!waits(["src/ui/a.ts"], ["src/ui/b.ts"]));
    assert.ok(!waits(["src/ui/"], ["src/uix/a.ts"]));
    // A plan that cannot be read gives two workers with the same goal: never at once
    assert.deepEqual(parseLeadPlan("no json", "g").workers[1].dependsOn, ["worker-1"]);
  },
  async "splitting gives only simple tasks a cheaper model, and fixes them on the workers' own"() {
    const lead = planWith([{ difficulty: "simple", model: "haiku" }, { difficulty: "normal", model: "haiku" }]);
    const r = start("splitsimple", { lead, verifier: [{ text: "[fix:@w1] typo" }, {}] }, { workerModel: "opus" });
    assert.equal((await r.finish()).status, "done");
    assert.match(r.calls("lead")[0].prompt, /Give a simple part[^]*"model": "haiku \| sonnet"/);
    const models = (role) => r.calls(role).map((c) => flag(c, "--model"));
    assert.deepEqual(models("w1"), ["haiku", "opus"]);
    assert.deepEqual(models("w2"), ["opus"]);

    const off = start("splitsimple-off", { lead }, { workerModel: "opus", splitSimple: false });
    await off.finish();
    assert.doesNotMatch(off.calls("lead")[0].prompt, /Give a simple part|"difficulty"/);
    assert.deepEqual(off.calls("w1").map((c) => flag(c, "--model")), ["opus"]);
  },
  async "one audit can send several workers to fix"() {
    const r = start("twofixes", { verifier: [{ text: "[fix:@w1] [fix:@w2] both wrong" }, {}] });
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.calls("w1").length, 2);
    assert.equal(r.calls("w2").length, 2);
    assert.equal(r.calls("verifier").length, 2);
  },
  async "the verifier is told about edits outside the owned files, and workers not to discard changes"() {
    const r = start("stray", { w1: [{ uses: [["Edit", { file_path: "w2.txt", old_string: "a", new_string: "b" }]] }] }, {}, 2, {}, { "w2.txt": "a\n" });
    assert.equal((await r.finish()).status, "done");
    assert.match(r.calls("verifier")[0].prompt, /outside the owned files[^]*- @w1: w2\.txt/);
    assert.match(r.calls("w1")[0].prompt, /Never run `git stash`/);
  },
  async "the user is told when a chat is working in the same folder"() {
    class Busy extends TeamworkEngine {
      constructor(dir) { super(dir, () => true); }
    }
    const r = start("sharedfolder", {}, {}, 2, {}, {}, Busy);
    const done = await r.finish();
    assert.equal(done.status, "done");
    assert.ok(r.poll().board.some((p) => /a Code chat is also working in this folder/.test(p.text)));
  },
  async "attached files are saved and given to every agent"() {
    const file = (name, text) => ({
      name, mediaType: "text/plain", data: Buffer.from(text).toString("base64"),
    });
    const r = start("attach", {}, {}, 2, { goal: "", attachments: [file("../../x.txt", "hello")] });
    assert.equal((await r.finish()).status, "done");
    const [post] = r.poll().board;
    assert.equal(post.text, "@lead Goal: See the attached files.");
    assert.equal(post.attachments[0].name, "../../x.txt");

    const folder = flag(r.calls("lead")[0], "--add-dir");
    const [saved] = fs.readdirSync(folder);
    assert.match(saved, /^[0-9a-f]{8}-x\.txt$/);
    assert.equal(path.basename(path.dirname(folder)), "team-attachments");
    assert.equal(fs.readFileSync(path.join(folder, saved), "utf8"), "hello");
    for (const call of r.calls()) {
      assert.ok(call.prompt.includes(path.join(folder, saved)), call.role);
      assert.ok(call.args[call.args.indexOf("--add-dir") + 2].startsWith("--"));
    }

    r.say("w1", "", {}, [file("notes.md", "more")]);
    await r.finish();
    assert.match(r.calls("w1")[1].prompt, /See the attached files\.[^]*-notes\.md \(notes\.md\)/);
    const message = r.poll().board.find((p) => p.text === "@w1 See the attached files.");
    assert.equal(message.attachments[0].name, "notes.md");
  },
  async "an invalid attachment leaves nothing behind"() {
    const bad = [{ name: "a.bin", mediaType: "application/octet-stream", data: "AAAA" }];
    const ws = path.join(tmp, "badfile");
    const engine = new TeamworkEngine(ws);
    assert.throws(() => engine.startRun({ goal: "goal", attachments: bad }, {}), /not a supported/);
    assert.equal(engine.listSummaries().length, 0);
    assert.ok(!fs.existsSync(path.join(ws, "team-attachments")));
  },
  async "economy mode allows a single worker"() {
    const plan = JSON.parse(PLAN);
    plan.workers.pop();
    const r = start("single", { lead: [{ text: JSON.stringify(plan) }] }, { economy: true });
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.poll().members.filter((m) => m.role === "worker").length, 1);
  },
  async "the lead decides the team size, and only some workers run at once"() {
    const plan = JSON.parse(PLAN);
    plan.workers = Array.from({ length: 60 }, (_, i) => ({
      ...plan.workers[0], name: `n${i}`, ownedFiles: [`n${i}.txt`],
    }));
    const r = start("large", { lead: [{ text: JSON.stringify(plan) }] }, { parallelWorkers: 5 }, 0);
    let most = 0;
    await r.until(() => {
      const { run, members } = r.poll();
      most = Math.max(most, members.filter((m) => m.role === "worker" && m.status === "working").length);
      return run.status === "done";
    }, "the large team", 60000);
    assert.equal(r.poll().members.length, 52);
    assert.ok(most > 1 && most <= 5, `${most} workers at once`);
    assert.equal(parallelLimit(9), 9);
    assert.ok(parallelLimit(0) >= 4 && parallelLimit(0) <= 16);
  },
  async "agents report the version they run, and output only when asked"() {
    const r = start("version", {}, { economy: true });
    await r.finish();
    assert.equal(r.member("lead").activeModel, "claude-test-opus");
    assert.ok(r.member("w1").outputText);
    const members = r.poll("w1").members;
    assert.ok(members.find((m) => m.name === "w1").outputText);
    assert.equal(members.find((m) => m.name === "w2").outputText, undefined);
  },
  async "without economy mode the chosen effort is used and nothing is turned off"() {
    const r = start("effort", {}, { effort: "high" });
    await r.finish();
    for (const call of r.calls()) {
      assert.equal(flag(call, "--effort"), "high");
      assert.ok(!call.args.includes("--tools") && !call.args.includes("--strict-mcp-config"));
    }
    const plain = start("noeffort", {});
    await plain.finish();
    assert.ok(plain.calls().every((c) => !c.args.includes("--effort")));
  },
  async "tokens add up over the turns of an agent, and plan limits are read"() {
    const limits = { five_hour: { utilization: 0.04, resetsAt: 1797975000 } };
    const r = start("tokens", { verifier: [{ text: "[fix:@w1] typo" }, { limits }] });
    await r.finish();
    assert.deepEqual(r.member("w1").usage, { input: 2, output: 4, cacheRead: 60, cacheWrite: 8 });
    assert.equal(r.member("w1").costUsd, 1);
    assert.equal(r.member("w2").costUsd, 0.5);
    assert.equal(r.poll().planLimits.fiveHour.usedPercent, 4);
  },
  async "a running turn counts each message once, and the result replaces the count"() {
    const meter = new UsageMeter(false);
    const message = { id: "a", usage: { input_tokens: 5, output_tokens: 1 } };
    meter.observe({ type: "assistant", message });
    meter.observe({ type: "assistant", message });
    meter.observe({ type: "assistant", message: { ...message, id: "b" } });
    assert.deepEqual(meter.tokens, { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 });
    meter.observe({ type: "result", usage: { input_tokens: 10, output_tokens: 40 } });
    assert.equal(meter.tokens.output, 40);
    // An older CLI only reports the cost of the whole conversation.
    const resumed = new UsageMeter(true);
    resumed.observe({ type: "result", total_cost_usd: 9, usage: { output_tokens: 3 } });
    assert.equal(resumed.costUsd, 0);
    assert.equal(resumed.tokens.output, 3);
  },
  async "auto mode is passed to workers and verifier, and commands stay out of the allow list"() {
    for (const economy of [false, true]) {
      const r = start(`auto-${economy}`, { verifier: [{ text: "[fix:@w1] typo" }, {}] }, { permissionMode: "auto", economy });
      assert.equal((await r.finish()).status, "done");
      r.say("w2", "one more thing");
      await r.finish();
      assert.equal(r.calls("w1").length + r.calls("w2").length, 4);
      for (const call of [...r.calls("w1"), ...r.calls("w2")]) {
        assert.equal(flag(call, "--permission-mode"), "auto");
        assert.equal(flag(call, "--allowedTools"), "Read,Edit(./**),Glob,Grep");
        assert.equal(flag(call, "--tools"), economy ? "Read,Edit,Write,Glob,Grep,Bash" : undefined);
        assert.equal(call.args.includes("--strict-mcp-config"), economy);
      }
      for (const call of r.calls("verifier")) {
        assert.equal(flag(call, "--permission-mode"), "auto");
        assert.equal(flag(call, "--allowedTools"), "Read,Glob,Grep");
        assert.equal(flag(call, "--tools"), economy ? "Read,Glob,Grep,Bash" : undefined);
      }
      for (const call of r.calls("lead")) {
        assert.ok(!call.args.includes("--permission-mode"));
        assert.equal(flag(call, "--tools"), economy ? flag(call, "--allowedTools") : undefined);
      }
    }
    const edit = start("noauto", {});
    await edit.finish();
    assert.ok(edit.calls().every((c) => !c.args.includes("--permission-mode")));
  },
  async "plan limits survive a restart, and a window that is not reported is kept"() {
    const dir = path.join(tmp, "limits");
    fs.mkdirSync(dir);
    const report = (usage, windows) =>
      new usage.UsageMeter(false).observe({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: windows } });
    const first = await load("usage.ts", "-a");
    first.initPlanLimits(dir);
    assert.equal(first.latestPlanLimits(), null);
    report(first, { five_hour: { utilization: 0.1 }, seven_day: { utilization: 0.4, resetsAt: 1797975000 } });
    report(first, { five_hour: { utilization: 0.2 } });
    const second = await load("usage.ts", "-b");
    second.initPlanLimits(dir);
    const limits = second.latestPlanLimits();
    assert.equal(limits.fiveHour.usedPercent, 20);
    assert.deepEqual(limits.sevenDay, { usedPercent: 40, resetsAt: new Date(1797975000000).toISOString() });
    assert.ok(Date.now() - Date.parse(limits.updatedAt) < 60_000);

    for (const [i, bad] of ["{", "null", '{"fiveHour": {"usedPercent": "x"}}'].entries()) {
      fs.writeFileSync(path.join(dir, "plan-limits.json"), bad);
      const third = await load("usage.ts", `-c${i}`);
      third.initPlanLimits(dir);
      assert.equal(third.latestPlanLimits(), null);
    }
  },
  async "the limits of each AI are described, without those unknown or already reset"() {
    const now = Date.parse("2026-01-10T12:00:00Z");
    const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
    const lines = (claude, gemini = null) =>
      limitsSection({ claude, gemini, allGemini: false, economy: false, now }).filter((l) => /^- (Claude|Gemini): /.test(l));
    const left = (remainingPercent, minutes) =>
      ({ label: "5-hour limit", remainingPercent, resetsAt: minutes && at(minutes) });

    assert.deepEqual(
      lines(
        { fiveHour: { usedPercent: 38, resetsAt: at(130) }, sevenDay: { usedPercent: 82, resetsAt: at(3 * 1440) }, updatedAt: at(-5) },
        [left(9, 40)]
      ),
      [
        "- Claude: 5-hour limit 62% left (resets in 2h 10m), Weekly limit 18% left (resets in 3d)",
        "- Gemini: 5-hour limit 9% left (resets in 40m)",
      ]
    );
    assert.deepEqual(lines(null, []), ["- Claude: unknown", "- Gemini: unknown"]);
    assert.deepEqual(lines({ fiveHour: { usedPercent: 99, resetsAt: at(-1) }, updatedAt: at(-300) }, [left(1, -1)]), [
      "- Claude: unknown", "- Gemini: unknown",
    ]);
    assert.deepEqual(
      lines({ fiveHour: { usedPercent: 130 }, sevenDay: { usedPercent: -5 }, updatedAt: at(-180) }),
      ["- Claude: 5-hour limit 0% left, Weekly limit 100% left (measured 3h ago)"]
    );
    assert.equal(lowestGeminiLimit([left(1, -1)], now), null);
    assert.equal(lowestGeminiLimit([left(40), left(4, 10), left(50)], now).left, 4);
  },
  async "rules about limits appear only under 30%, and only those that fit the team"() {
    const rules = (claudeLeft, geminiLeft, { allGemini = false, economy = false } = {}) =>
      limitsSection({
        claude: claudeLeft === null ? null : { fiveHour: { usedPercent: 0 }, sevenDay: { usedPercent: 100 - claudeLeft } },
        gemini: geminiLeft === null ? null : [{ label: "Weekly limit", remainingPercent: geminiLeft }],
        allGemini,
        economy,
      }).filter((l) => !/^(- (Claude|Gemini): |Limits left now:|$)/.test(l)).join("\n");

    for (const none of [rules(30, 30), rules(null, null), rules(null, 30), rules(30, null)]) assert.equal(none, "");

    const geminiLow = rules(80, 29);
    assert.match(geminiLow, /Gemini is low: give it only small/);
    assert.doesNotMatch(geminiLow, /Claude is|Prefer Gemini|@verifier/);
    assert.match(geminiLow, /user asked[^]*mention the low limit/);
    assert.match(rules(80, 9), /Gemini is almost used up: give it no task/);

    const claudeLow = rules(20, 80);
    assert.match(claudeLow, /Claude is low[^]*Prefer Gemini[^]*@verifier/);
    assert.match(rules(5, 20), /Claude is almost used up[^]*Gemini is low[^]*Prefer Gemini/);
    assert.match(rules(5, 6), /Both are almost used up/);

    const alone = rules(20, null);
    assert.match(alone, /fewer workers/);
    assert.doesNotMatch(alone, /Gemini|cheaper/);
    assert.match(rules(20, null, { economy: true }), /cheaper models/);

    const all = rules(80, 5, { allGemini: true });
    assert.match(all, /as few and as small/);
    assert.doesNotMatch(all, /other AI|@verifier/);
    assert.match(rules(20, 80, { allGemini: true }), /@verifier/);
  },
  async "the lead gets the limits in every round, and Gemini only when it can work"() {
    const Engine = await engineWithLimits("both", 0.75, 0.2);
    for (const economy of [false, true]) {
      const lead = [{ text: MIXED }, { text: '{"answer": "yes"}' }];
      const r = start(`limits-both-${economy}`, { lead }, { geminiWorkerModel: GEMINI, economy }, 2, {}, {}, Engine);
      assert.equal((await r.finish()).status, "done");
      r.say("team", "is it done?");
      await r.until(() => r.calls("lead").length === 2, "the second round");
      await r.finish();
      for (const { prompt } of r.calls("lead")) {
        assert.match(prompt, /Limits left now:\n- Claude: 5-hour limit 25% left\n- Gemini: 5-hour limit 20% left\n/);
        assert.match(prompt, /Gemini is low/);
      }
      assert.equal(r.calls("w1")[0].cli, "agy");
    }
    const off = start("limits-claude", {}, {}, 2, {}, {}, Engine);
    await off.finish();
    assert.match(off.calls("lead")[0].prompt, /- Claude: 5-hour limit 25% left/);
    assert.doesNotMatch(off.calls("lead")[0].prompt, /Gemini/);
  },
  async "a mixed team leaves Gemini out at 5% or less, but a team that is all Gemini keeps it"() {
    const Engine = await engineWithLimits("low", 0.1, 0.05);
    const mixed = start("limits-mixed", { lead: [{ text: MIXED }] }, { geminiWorkerModel: GEMINI }, 2, {}, {}, Engine);
    assert.equal((await mixed.finish()).status, "done");
    assert.ok(mixed.calls().every((c) => !c.cli));
    assert.doesNotMatch(mixed.calls("lead")[0].prompt, /"agent"|Gemini/);
    const posts = mixed.poll().board.filter((p) => /Claude only/.test(p.text));
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /only 5% left \(5-hour limit\)/);

    const all = start("limits-all", {}, { workerModel: GEMINI }, 2, {}, {}, Engine);
    assert.equal((await all.finish()).status, "done");
    assert.ok(["w1", "w2"].every((w) => all.calls(w)[0].cli === "agy"));
    assert.match(all.calls("lead")[0].prompt, /Gemini is almost used up/);
    assert.ok(!all.poll().board.some((p) => /Claude only/.test(p.text)));
  },
  async "a Gemini worker gets its model and mode, and nothing meant for Claude"() {
    const file = { name: "a.txt", mediaType: "text/plain", data: Buffer.from("x").toString("base64") };
    const modes = {
      plan: ["--mode", "plan"], edit: ["--mode", "accept-edits"],
      auto: ["--mode", "auto"], full: ["--dangerously-skip-permissions"],
    };
    for (const [permissionMode, expected] of Object.entries(modes)) {
      const economy = permissionMode === "auto";
      const r = start(
        `gemini-${permissionMode}`,
        { lead: [{ text: MIXED }] },
        { geminiWorkerModel: GEMINI, permissionMode, economy, effort: "high", anthropicApiKey: "secret" },
        2,
        { attachments: [file] }
      );
      assert.equal((await r.finish()).status, "done");
      const [lead] = r.calls("lead");
      assert.match(lead.prompt, /"agent": "claude \| gemini"/);
      const [call] = r.calls("w1");
      assert.equal(call.cli, "agy");
      assert.equal(call.key, false);
      const folder = flag(call, "--add-dir");
      assert.equal(path.basename(path.dirname(folder)), "team-attachments");
      assert.deepEqual(call.args, [
        "-p", call.prompt, "--output-format", "stream-json", "--model", GEMINI, ...expected, "--add-dir", folder,
      ]);
      assert.ok(!r.calls("w2")[0].cli && !r.calls("verifier")[0].cli);

      const member = r.member("w1");
      assert.equal(member.provider, "gemini");
      assert.equal(member.model, GEMINI);
      assert.equal(member.activeModel, GEMINI);
      assert.equal(member.effort, undefined);
      assert.equal(member.summary, "[done] gemini ok");
      assert.deepEqual(member.recentTools, ["run_command: ls -a"]);
      assert.ok(member.outputText.includes("\n▶ [run_command: ls -a]\n"));
      assert.doesNotMatch(member.outputText, /^ {2}\$ /m);
      assert.equal(member.outputText.match(/gemini ok/g).length, 1);
      assert.deepEqual(member.usage, { input: 40, output: 15, cacheRead: 60, cacheWrite: 0 });
      assert.equal(r.member("w2").provider, undefined);
    }
  },
  async "a Gemini worker keeps its model and conversation in the fix round and for messages"() {
    const r = start(
      "geminifix",
      { lead: [{ text: MIXED }], verifier: [{ text: "[fix:@w1] typo" }, {}] },
      { geminiWorkerModel: GEMINI, economy: true }
    );
    assert.equal((await r.finish()).status, "done");
    r.say("w1", "one more thing");
    await r.finish();
    const calls = r.calls("w1");
    assert.deepEqual(calls.map((c) => [c.cli, c.resume, flag(c, "--model"), flag(c, "--mode")]), [
      ["agy", null, GEMINI, "accept-edits"],
      ["agy", "g-w1", GEMINI, "accept-edits"],
      ["agy", "g-w1", GEMINI, "accept-edits"],
    ]);
    assert.match(calls[2].prompt, /one more thing/);
    assert.equal(r.member("w1").usage.output, 45);
  },
  async "with a Gemini model for the workers, all of them use it and the others stay on Claude"() {
    const cases = {
      default: { defaultModel: GEMINI },
      role: { workerModel: GEMINI, defaultModel: "opus" },
      economy: { workerModel: GEMINI, economy: true },
      mixed: { workerModel: GEMINI, geminiWorkerModel: "gemini-4-carbon-low" },
    };
    for (const [name, options] of Object.entries(cases)) {
      const r = start(`allgemini-${name}`, {}, { contextWindow: "200k", ...options });
      assert.equal((await r.finish()).status, "done", name);
      assert.match(r.calls("lead")[0].prompt, /Every worker runs on Gemini/);
      assert.doesNotMatch(r.calls("lead")[0].prompt, /"agent"/);
      for (const worker of ["w1", "w2"]) {
        const [call] = r.calls(worker);
        assert.deepEqual([call.cli, flag(call, "--model")], ["agy", GEMINI]);
        assert.ok(!call.args.includes("--autocompact"));
      }
      for (const call of [...r.calls("lead"), ...r.calls("verifier")]) {
        assert.ok(!call.cli);
        assert.doesNotMatch(flag(call, "--model") ?? "", /gemini/);
        assert.equal(flag(call, "--autocompact"), "200k");
      }
    }
  },
  async "economy mode does not send the workers to a Gemini default model"() {
    const r = start("economy-gemini-default", {}, { defaultModel: GEMINI, economy: true });
    assert.equal((await r.finish()).status, "done");
    assert.ok(r.calls().every((c) => !c.cli));
  },
  async "workers go to Claude when the Gemini model chosen for all is not available"() {
    const r = start("allgemini-gone", {}, { workerModel: "gemini-gone" });
    assert.equal((await r.finish()).status, "done");
    assert.ok(r.calls().every((c) => !c.cli && !c.args.includes("--model")));
    assert.ok(r.poll().board.some((p) => /Claude only/.test(p.text)));
  },
  async "a Gemini worker can be stopped"() {
    const r = start("geministop", { lead: [{ text: MIXED }], w1: [{ delay: 20000 }] }, { geminiWorkerModel: GEMINI });
    await r.until(() => r.member("w1")?.recentTools.length === 1, "w1 to work");
    r.stop("w1");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.member("w1").status, "stopped");
  },
  async "a Gemini worker that fails, or loses its permission mode, is an error"() {
    const lead = [{ text: MIXED }];
    const failing = start("geminierror", { lead, w1: [{ error: "quota exceeded" }] }, { geminiWorkerModel: GEMINI });
    assert.match((await failing.finish()).error, /@w1 \(quota exceeded\)/);
    const silent = start("geminisilent", { lead, w1: [{ silent: true, stderr: "a long warning" }] }, { geminiWorkerModel: GEMINI });
    assert.match((await silent.finish()).error, /@w1 \(a long warning\)/);

    const stderr = "warning: --mode accept-edits is not supported in print mode; continuing in the default mode.";
    const mode = start("geminimode", { lead, w1: [{ delay: 20000, stderr }] }, { geminiWorkerModel: GEMINI });
    assert.match((await mode.finish()).error, /cannot work in this permission mode/);
  },
  async "without Gemini the team is planned with Claude only, and the board says why"() {
    const r = start("nogemini", { lead: [{ text: MIXED }] }, { geminiWorkerModel: "gemini-gone" });
    assert.equal((await r.finish()).status, "done");
    assert.doesNotMatch(r.calls("lead")[0].prompt, /"agent"|on Gemini/);
    assert.ok(r.calls().every((c) => !c.cli));
    const posts = r.poll().board.filter((p) => /Claude only/.test(p.text));
    assert.equal(posts.length, 1);
    assert.equal(posts[0].kind, "progress");
    assert.match(posts[0].text, /gemini-gone is not available/);

    const off = start("geminioff", { lead: [{ text: MIXED }] });
    await off.finish();
    assert.doesNotMatch(off.calls("lead")[0].prompt, /"agent"|on Gemini/);
    assert.ok(off.calls().every((c) => !c.cli));
    assert.ok(!off.poll().board.some((p) => /gemini/i.test(p.text)));
  },
  async "the models and the quota of agy are read, without the limits that do not count"() {
    const info = await gemini.getGeminiInfo();
    assert.deepEqual(info, {
      installed: true,
      signedIn: true,
      models: [
        { id: GEMINI, label: "Gemini Neon (High)" },
        { id: "gemini-4-carbon-low", label: "Gemini Carbon (Low)" },
      ],
      quota: [
        { label: "Weekly limit", remainingPercent: 7.3, resetsAt: "2026-12-26T13:56:05Z" },
        { label: "5-hour limit", remainingPercent: 50, resetsAt: undefined },
      ],
    });
    assert.equal(await gemini.getGeminiInfo(), info, "the answer is cached");
    assert.deepEqual(gemini.parseGeminiQuota("not json"), []);
    assert.deepEqual(gemini.parseGeminiQuota("{}"), []);
    assert.deepEqual(gemini.parseGeminiModels(""), []);
    assert.equal(gemini.geminiProblem(info, GEMINI), null);
    const usedUp = { ...info, quota: [{ label: "5-hour limit", remainingPercent: 0 }] };
    assert.match(gemini.geminiProblem(usedUp, GEMINI), /used up/);
  },
  async "a missing or signed out agy says what to do, and the real one is never used in tests"() {
    const signedOut = path.join(tmp, "signed-out.cjs");
    fs.writeFileSync(signedOut, "process.exit(1);");
    const other = await load("gemini.ts", "-other");
    // The binary is chosen before the first await, so the other tests keep theirs
    const check = (bin) => {
      if (bin) process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN = bin;
      else delete process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN;
      const located = other.locateAgyBinary();
      const info = other.getGeminiInfo(true);
      process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN = mockAgy;
      return { located, info };
    };
    const missing = check(null);
    assert.equal(missing.located, null);
    const gone = await missing.info;
    assert.equal(gone.installed, false);
    assert.match(gone.error, /agy login/);
    const out = await check(signedOut).info;
    assert.deepEqual([out.installed, out.signedIn, out.models], [true, false, []]);
    assert.match(out.error, /agy login/);
  },
  async "Gemini tokens are not counted twice, whichever way agy adds them up"() {
    const read = (total_tokens) =>
      gemini.readGeminiUsage({ input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 60, total_tokens });
    const usage = (input, output) => ({ input, output, cacheRead: 60, cacheWrite: 0 });
    assert.deepEqual(read(110), usage(40, 10));
    assert.deepEqual(read(115), usage(40, 15));
    assert.deepEqual(read(170), usage(100, 10));
    assert.deepEqual(read(175), usage(100, 15));
    assert.deepEqual(read(undefined), usage(40, 15));
  },
  async "limiting tools always turns MCP servers off too"() {
    // Without it the CLI loads every MCP tool definition: over 400k tokens per call.
    assert.ok(leanArgs("Read").includes("--strict-mcp-config"));
  },
  async "a message reaches a worker that is busy, before the audit"() {
    const r = start("busy", { w1: [{ delay: 500 }, { text: "[done] used blue" }] });
    await r.until(() => r.calls("w1").length === 1, "w1 to start");
    r.say("@w1", "use blue");
    assert.equal((await r.finish()).status, "done");
    const [, second] = r.calls("w1");
    assert.match(second.prompt, /use blue/);
    assert.equal(second.resume, "s-w1");
    assert.equal(r.calls().at(-1).role, "verifier");
    assert.match(r.calls("verifier")[0].prompt, /used blue/);
    assert.match(r.calls("verifier")[0].prompt, /override the goal[^]*@w1 use blue/);
  },
  async "a message to a waiting verifier is part of its first prompt"() {
    const r = start("waiting", { w1: [{ delay: 400 }] });
    await r.until(() => r.calls("w1").length === 1, "w1 to start");
    r.say("verifier", "check spelling");
    await r.finish();
    assert.equal(r.calls("verifier").length, 1);
    assert.match(r.calls("verifier")[0].prompt, /check spelling/);
  },
  async "a message to all reaches every busy worker"() {
    const r = start("all", { w1: [{ delay: 400 }, {}], w2: [{ delay: 400 }, {}] });
    await r.until(() => r.calls("w1").length + r.calls("w2").length === 2, "workers to start");
    r.say("all", "hurry");
    await r.finish();
    for (const w of ["w1", "w2"]) assert.match(r.calls(w)[1].prompt, /hurry/);
  },
  async "a chatty lead reply does not replace its plan"() {
    const r = start("lead", { lead: [{ text: PLAN, delay: 400 }, { text: "sure, noted" }] });
    await r.until(() => r.calls("lead").length === 1, "lead to start");
    r.say("lead", "keep it small");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.calls("lead").length, 2);
    assert.match(r.calls("w1")[0].prompt, /do w1/);
  },
  async "editing during the audit repeats the audit"() {
    const r = start("reaudit", { verifier: [{ delay: 500 }, {}] });
    await r.until(() => r.calls("verifier").length === 1, "the audit to start");
    r.say("w1", "one more change");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.calls("verifier").length, 2);
  },
  async "the audit after a fix checks the fix, unless the user changed files meanwhile"() {
    const scenario = (delay) => ({
      w1: [{}, { delay, text: "[done] fixed the typo" }],
      verifier: [{ text: "[fix:@w1] typo in the title; tests passed" }, {}],
    });
    const r = start("recheck", scenario(0));
    assert.equal((await r.finish()).status, "done");
    const [full, focused] = r.calls("verifier").map((c) => c.prompt);
    assert.match(full, /Worker Deliverables:/);
    assert.match(full, /code around each change[^]*Use Grep[^]*regressions[^]*full typecheck, build and tests/);
    assert.match(full, /\*\*What changed\*\*[^]*\*\*Checks\*\*[^]*\*\*Nothing broken\*\*[^]*\*\*Attention\*\*/);
    assert.match(focused, /Worker reports from before the fix:\n- @w1[^]*- @w2[^]*cover every worker[^]*\*\*What changed\*\*/);
    assert.match(focused, /Your first report:\n\[fix:@w1\] typo in the title[^]*Fix summary: \[done\] fixed the typo[^]*Check each fix/);
    assert.doesNotMatch(focused, /Worker Deliverables:/);

    // w2 is free and starts at once; w1 is busy with the fix, so its message waits in line
    for (const to of ["w2", "w1"]) {
      const edited = start(`recheck-edited-${to}`, scenario(600));
      await edited.until(() => edited.calls("w1").length === 2, "the fix to start");
      edited.say(to, "one more change");
      assert.equal((await edited.finish()).status, "done");
      assert.match(edited.calls(to).at(-1).prompt, /one more change/);
      assert.equal(edited.calls("verifier").length, 2);
      const again = edited.calls("verifier")[1].prompt;
      assert.match(again, /Worker Deliverables:/, to);
      assert.doesNotMatch(again, /Your first report/, to);
    }
  },
  async "a verifier turn that is running when the new plan arrives is counted once"() {
    const r = start("usage-race", {
      lead: [{ text: PLAN }, { text: PLAN, delay: 400 }],
      verifier: [{}, { delay: 1000, text: "sure" }, {}],
    });
    await r.finish();
    r.say("team", "more");
    await r.until(() => r.calls("lead").length === 2, "the new plan to start");
    r.say("verifier", "is it fine?");
    await r.until(() => r.calls("verifier").length === 2, "the verifier to answer");
    const run = await r.finish();
    assert.equal(run.status, "done");
    const { members } = r.poll();
    const output = members.reduce((sum, m) => sum + m.usage.output, run.pastUsage.output);
    const cost = members.reduce((sum, m) => sum + m.costUsd, run.pastCostUsd);
    assert.equal(output, 2 * r.calls().length);
    assert.equal(cost, 0.5 * r.calls().length);
  },
  async "a message to the team on a finished run starts a new round with the current settings"() {
    const next = JSON.parse(PLAN);
    next.workers = [{ ...next.workers[0], name: "w3", taskTitle: "w3" }];
    const r = start("round", {
      lead: [{ text: PLAN }, { text: JSON.stringify(next) }],
      w2: [{ text: "[done] made the red button" }],
    });
    await r.finish();
    r.say("@team", "now make it blue", { defaultModel: "opus", permissionMode: "plan" });
    assert.equal(r.poll().run.status, "planning");
    const run = await r.finish();
    assert.equal(run.status, "done");
    const [, lead] = r.calls("lead");
    assert.equal(lead.resume, "s-lead");
    assert.match(lead.prompt, /now make it blue[^]*made the red button/);
    assert.deepEqual(r.poll().members.map((m) => m.name), ["lead", "w3", "verifier"]);
    assert.match(r.calls("w3")[0].prompt, /now make it blue/);
    assert.equal(flag(r.calls("w3")[0], "--model"), "opus");
    assert.ok(!flag(r.calls("w3")[0], "--allowedTools").includes("Edit"));
    assert.match(r.calls("verifier")[1].prompt, /Goal: now make it blue/);
    // Each agent counts this request only, and the first one stays in the total
    assert.equal(run.pastCostUsd, 2);
    assert.equal(run.pastUsage.output, 8);
    for (const m of r.poll().members) assert.equal(m.usage.output, 2, m.name);
  },
  async "a follow-up that only needs an answer changes nothing else"() {
    for (const [name, text] of [["json", '{"answer": "It is red."}'], ["prose", "It is red. See [1]."]]) {
      const r = start(`answer-${name}`, { lead: [{ text: PLAN }, { text }], w1: [{ exit: 1, stderr: "disk full" }] });
      const before = await r.finish();
      assert.equal(before.status, "error");
      const others = () => r.poll().members.filter((m) => m.role !== "lead");
      const total = (past) => [
        r.poll().members.reduce((sum, m) => sum + (m.usage?.output ?? 0), past.pastUsage?.output ?? 0),
        r.poll().members.reduce((sum, m) => sum + (m.costUsd ?? 0), past.pastCostUsd ?? 0),
      ];
      const [output, cost] = total(before);
      r.say("team", "what color is it?");
      const run = await r.finish();
      assert.equal(run.status, "error");
      assert.equal(run.error, before.error);
      assert.equal(r.poll().members.length, 4);
      // The old workers hold nothing from the previous request, and the total counts each call once
      for (const m of others()) assert.deepEqual([m.usage, m.costUsd], [undefined, undefined], m.name);
      assert.equal(r.member("lead").usage.output, 2);
      assert.equal(run.pastUsage.output, output);
      assert.deepEqual(total(run), [output + 2, cost + 0.5]);
      const last = r.poll().board.at(-1);
      assert.equal(last.from, "lead");
      assert.match(last.text, /^@user It is red\./);
      assert.equal(r.calls().length, 5);
    }
  },
  async "the lead does a very simple request itself and can skip the verifier"() {
    const r = start("solo", { lead: [{ text: soloPlan(false) }, { text: "[done] changed the title" }] });
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual(r.calls().map((c) => c.role), ["lead", "lead"]);
    const [plan, work] = r.calls();
    assert.match(plan.prompt, /"leadTask"[^]*Never use "leadTask" when the user asks[^]*for a team/);
    assert.equal(plan.resume, null);
    assert.equal(flag(plan, "--allowedTools"), "Read,Glob,Grep");
    assert.equal(work.resume, "s-lead");
    assert.ok(flag(work, "--allowedTools").includes("Edit(./**)"));
    assert.deepEqual(r.poll().members.map((m) => [m.name, m.status]), [["lead", "done"], ["verifier", "skipped"]]);
    assert.match(r.poll().board.at(-1).text, /changed the title/);
  },
  async "the verifier checks the lead's own work unless the lead says not to"() {
    for (const verify of [true, undefined]) {
      const r = start(`solo-verify-${verify}`, { lead: [{ text: soloPlan(verify) }, {}] });
      assert.equal((await r.finish()).status, "done");
      assert.deepEqual(r.calls().map((c) => c.role), ["lead", "lead", "verifier"]);
      assert.equal(r.member("verifier").status, "done");
    }
  },
  async "a fix for the lead's own work keeps its model and effort and is audited again"() {
    const r = start(
      "solo-fix",
      { lead: [{ text: soloPlan(true) }, {}, { text: "[done] fixed" }], verifier: [{ text: "[fix:@lead] typo" }, {}] },
      { economy: true, leadModel: "opus" }
    );
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual(r.calls().map((c) => c.role), ["lead", "lead", "verifier", "lead", "verifier"]);
    const [, work, fix] = r.calls("lead");
    assert.match(fix.prompt, /typo/);
    assert.equal(fix.resume, "s-lead");
    for (const name of ["--model", "--effort", "--allowedTools"]) assert.equal(flag(fix, name), flag(work, name), name);
  },
  async "economy mode runs the lead's simple task on a cheaper model, and fixes it on its own"() {
    const r = start(
      "solo-cheaper",
      {
        lead: [{ text: soloPlan(true, CHEAPER) }, {}, { text: "[done] fixed" }],
        verifier: [{ text: "[fix:@lead] typo" }, {}],
      },
      { economy: true, leadModel: "opus" }
    );
    const run = await r.finish();
    assert.equal(run.status, "done");
    const [plan, work, fix] = r.calls("lead");
    assert.match(plan.prompt, /"instructions" is required[^]*never lower it[^]*"leadTask": \{.*"model": "haiku \| sonnet \| opus"/);
    assert.deepEqual([work.resume, flag(work, "--model"), flag(work, "--effort")], [null, "haiku", "low"]);
    for (const part of [/Workspace directory: /, /User Goal: goal/, /Change the title in a\.txt/]) {
      assert.match(work.prompt, part);
    }
    assert.ok(flag(work, "--allowedTools").includes("Edit(./**)"));
    assert.deepEqual([fix.resume, flag(fix, "--model"), flag(fix, "--effort")], ["s-lead", "opus", "medium"]);
    const { leadPlan } = run;
    assert.deepEqual(
      [leadPlan.model, leadPlan.activeModel, leadPlan.effort, leadPlan.usage.output, leadPlan.costUsd],
      ["opus", "claude-test-opus", "medium", 2, 0.5]
    );
    assert.equal(r.member("lead").model, "opus");
    assert.equal(r.member("lead").usage.output, 6);
  },
  async "the lead keeps its model and conversation when nothing cheaper applies"() {
    const cases = {
      "no-model": [{ effort: "low", instructions: "x" }, true],
      "own-model": [{ model: "opus", effort: "low", instructions: "x" }, true],
      "no-instructions": [{ model: "haiku" }, true],
      "economy-off": [CHEAPER, false],
    };
    for (const [name, [extra, economy]] of Object.entries(cases)) {
      const r = start(`solo-kept-${name}`, { lead: [{ text: soloPlan(false, extra) }, {}] }, { economy, leadModel: "opus" });
      const run = await r.finish();
      assert.equal(run.status, "done", name);
      const [plan, work] = r.calls("lead");
      assert.equal(/"instructions" is required/.test(plan.prompt), economy, name);
      assert.equal(work.resume, "s-lead", name);
      for (const f of ["--model", "--effort"]) assert.equal(flag(work, f), flag(plan, f), name);
      assert.equal(run.leadPlan, undefined, name);
    }
  },
  async "a request after a cheaper work turn is planned on the lead's model, in a new conversation"() {
    for (const economy of [true, false]) {
      const r = start(
        `solo-cheaper-next-${economy}`,
        { lead: [{ text: soloPlan(false, CHEAPER) }, {}, { text: '{"answer": "ok"}' }] },
        { economy: true, leadModel: "opus" }
      );
      assert.equal((await r.finish()).leadPlan.model, "opus");
      assert.equal(r.member("lead").activeModel, "claude-test-haiku");
      r.say("team", "a question", { economy });
      const run = await r.finish();
      const next = r.calls("lead")[2];
      assert.deepEqual([next.resume, flag(next, "--model")], [null, "opus"]);
      assert.equal(run.leadPlan, undefined);
      assert.equal(r.member("lead").model, "opus");
    }
  },
  async "what the user told the lead while it planned reaches the cheaper model"() {
    const r = start(
      "solo-cheaper-message",
      { lead: [{ delay: 500, text: soloPlan(false, CHEAPER) }, { text: "ok" }, {}] },
      { economy: true, leadModel: "opus" }
    );
    await r.until(() => r.calls("lead").length === 1, "the lead to plan");
    r.say("lead", "use blue");
    assert.equal((await r.finish()).status, "done");
    const work = r.calls("lead")[2];
    assert.equal(flag(work, "--model"), "haiku");
    assert.match(work.prompt, /use blue/);
  },
  async "a failed work turn of the lead ends the run as error"() {
    const r = start("solo-fail", { lead: [{ text: soloPlan(false) }, { exit: 1, stderr: "disk full" }] });
    const run = await r.finish();
    assert.equal(run.status, "error");
    assert.match(run.error, /lead/);
    assert.equal(r.member("lead").status, "error");
    assert.equal(r.calls("verifier").length, 0);
  },
  async "a message queued while the lead works is delivered and answered in text"() {
    const r = start("solo-busy", {
      lead: [{ text: soloPlan(false) }, { delay: 500 }, { text: "[done] used blue" }],
    });
    await r.until(() => r.calls("lead").length === 2, "the lead to work");
    r.say("lead", "use blue");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.calls().length, 3);
    const reply = r.calls()[2];
    assert.match(reply.prompt, /use blue/);
    assert.equal(reply.resume, "s-lead");
    assert.ok(flag(reply, "--allowedTools").includes("Edit(./**)"));
    assert.match(r.member("lead").summary, /used blue/);
    assert.equal(r.member("verifier").status, "skipped");
  },
  async "follow-ups can switch between a team and the lead alone"() {
    const r = start("solo-switch", {
      lead: [{ text: PLAN }, { text: soloPlan(false) }, {}, { text: PLAN }],
    });
    await r.finish();
    r.say("team", "a tiny change");
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual(r.poll().members.map((m) => [m.name, m.status]), [["lead", "done"], ["verifier", "skipped"]]);
    assert.equal(r.calls("verifier").length, 1);
    r.say("team", "a big change");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.calls("w1").length, 2);
    assert.equal(r.calls("verifier").length, 2);
    assert.equal(r.member("verifier").status, "done");
  },
  async "a first request that is only a question is answered directly, but prose is still planned"() {
    const asked = start("first-answer", { lead: [{ text: '{"answer": "It is red."}' }] });
    assert.equal((await asked.finish()).status, "done");
    assert.equal(asked.calls().length, 1);
    assert.match(asked.poll().board.at(-1).text, /^@user It is red\./);
    assert.equal(asked.member("verifier").status, "skipped");

    const prose = start("first-prose", { lead: [{ text: "It is red." }] });
    assert.equal((await prose.finish()).status, "done");
    assert.equal(prose.poll().members.filter((m) => m.role === "worker").length, 2);
    assert.equal(prose.calls("verifier").length, 1);
  },
  async "workers win over a leadTask and are always verified"() {
    const r = start("solo-and-team", { lead: planWith([{}, {}], { leadTask: { verify: false } }) });
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual(r.calls().map((c) => c.role).sort(), ["lead", "verifier", "w1", "w2"]);
  },
  async "a message to the team while it works reaches the workers, and a stopped run can continue"() {
    const r = start("team", { w1: [{ delay: 400 }, {}, { delay: 3000 }, {}], w2: [{ delay: 400 }, {}] });
    await r.until(() => r.calls("w1").length + r.calls("w2").length === 2, "workers to start");
    r.say("team", "hurry");
    assert.equal((await r.finish()).status, "done");
    assert.match(r.calls("w1")[1].prompt, /hurry/);
    assert.equal(r.calls("lead").length, 1);

    r.say("team", "more");
    await r.until(() => r.calls("w1").length === 3, "the second round");
    r.stop();
    assert.throws(() => r.say("team", "again"), /still stopping/);
    await r.until(() => { try { return r.say("team", "again"); } catch { return false; } }, "the stop");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.calls("lead").length, 3);
  },
  async "the notes of the lead and the project map reach the agents"() {
    const plan = JSON.parse(PLAN);
    plan.workers[0].ownedFiles = ["a.ts"];
    plan.sharedContext = [
      { file: "a.ts", note: "alpha is called by the server" },
      { file: null, note: "dates are always UTC" },
      { file: "../outside.ts", note: "not allowed" },
      { note: 5 },
      null,
    ];
    const r = start("leadnotes", { lead: [{ text: JSON.stringify(plan) }] }, {}, 2, {}, {
      "a.ts": "\nexport function alpha() {}\n",
    });
    assert.equal((await r.finish()).status, "done");
    assert.match(r.calls("lead")[0].prompt, /^\[TEAMWORK_ROLE: @lead\][^]*a\.ts \(2 lines\): alpha:2/);
    assert.match(r.calls("w1")[0].prompt, /alpha is called by the server/);
    assert.match(r.calls("w1")[0].prompt, /dates are always UTC[^]*alpha:2/);
    assert.match(r.calls("w2")[0].prompt, /dates are always UTC/);
    assert.doesNotMatch(r.calls("w2")[0].prompt, /alpha is called/);
    assert.match(r.calls("verifier")[0].prompt, /alpha is called[^]*alpha:2/);
    assert.equal((await r.context()).notes.length, 2);
  },
  async "a note reaches the workers that start later, and is not shown as part of the answer"() {
    const block = (fact) => `<context>\n- general: ${fact}\n</context>`;
    const r = start(
      "laternotes",
      {
        w1: [{ text: `I did it.\n${block("the port is 4100")}\n[done] made the server` }, { text: `[done] fixed it\n${block("the port may change")}` }],
        verifier: [{ text: `[fix:@w1] typo\n${block("tests need a build")}` }, { text: `[verified] all good\n${block("lint is slow")}` }],
      },
      {},
      1
    );
    assert.equal((await r.finish()).status, "done");
    assert.doesNotMatch(r.calls("w1")[0].prompt, /4100/);
    assert.match(r.calls("w2")[0].prompt, /the port is 4100 \(@w1\)/);
    assert.equal(r.member("w1").summary, "[done] fixed it");
    assert.equal(r.member("verifier").summary, "[verified] all good");
    const shown = JSON.stringify([r.poll().board, r.poll().members.map((m) => m.summary)]);
    assert.doesNotMatch(shown, /context>|4100|need a build|lint is slow/);
    const { notes } = await r.context();
    assert.deepEqual(notes.map((n) => [n.text, n.from]), [
      ["lint is slow", "verifier"],
      ["the port may change", "w1"],
      ["tests need a build", "verifier"],
      ["the port is 4100", "w1"],
    ]);

    r.say("w1", "one more thing");
    await r.finish();
    assert.equal(r.poll().board.at(-1).text, "[done] fixed it");
  },
  async "a new round in economy mode starts a new lead conversation that knows the earlier requests"() {
    const r = start("ecoround", {}, { economy: true });
    await r.finish();
    r.say("team", "now make it blue");
    await r.finish();
    r.say("team", "and bigger");
    await r.finish();
    const leads = r.calls("lead");
    assert.deepEqual(leads.map((c) => c.resume), [null, null, null]);
    assert.match(leads[2].prompt, /and bigger[^]*first asked[^]*goal[^]*Earlier requests[^]*now make it blue[^]*last plan or answer: plan/);
    assert.equal(leads[2].prompt.match(/and bigger/g).length, 1);
  },
  async "a new round outside economy mode resumes the lead without repeating the requests"() {
    const r = start("resumeround", {});
    await r.finish();
    r.say("team", "now make it blue");
    await r.finish();
    r.say("team", "and bigger");
    await r.finish();
    const last = r.calls("lead")[2];
    assert.equal(last.resume, "s-lead");
    assert.doesNotMatch(last.prompt, /Earlier requests/);
  },
  async "messages and stops that arrive before the first process starts are not lost"() {
    const r = start("early", {});
    r.say("lead", "keep it small");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.calls("lead").length, 1);
    assert.match(r.calls("lead")[0].prompt, /keep it small/);

    const stopped = start("earlystop", {});
    stopped.stop();
    await sleep(200);
    assert.equal(stopped.poll().run.status, "stopped");
    assert.equal(stopped.calls().length, 0);
  },
  async "an unknown recipient is rejected"() {
    const r = start("unknown", {});
    assert.throws(() => r.say("nobody", "hi"), /no agent named @nobody/);
    await r.finish();
  },
  async "a failed worker makes the run an error"() {
    const r = start("failed", { w1: [{ exit: 1, stderr: "disk full" }] });
    const run = await r.finish();
    assert.equal(run.status, "error");
    assert.match(run.error, /@w1.*disk full/);
  },
  async "an error result without is_error counts as a failure"() {
    const r = start("maxturns", { w1: [{ subtype: "error_max_turns" }] });
    assert.match((await r.finish()).error, /error_max_turns/);
  },
  async "the audit is skipped when every worker fails"() {
    const r = start("allfailed", { w1: [{ exit: 1 }], w2: [{ exit: 1 }] });
    assert.equal((await r.finish()).status, "error");
    assert.equal(r.calls("verifier").length, 0);
  },
  async "a failed worker repaired in the fix round ends well"() {
    const r = start("repaired", {
      w1: [{ exit: 1 }, {}],
      verifier: [{ text: "[fix:@w1] file is missing" }, {}],
    });
    const run = await r.finish();
    assert.equal(run.status, "done");
    assert.equal(run.error, undefined);
  },
  async "problems left after the fix round are not reported as verified"() {
    const r = start("stillbroken", { verifier: [{ text: "[fix:@w1] typo" }] });
    const run = await r.finish();
    assert.equal(run.status, "error");
    assert.match(run.error, /found problems: typo/);
    assert.ok(!r.poll().board.some((p) => /\[verified\]/i.test(p.text)));
  },
  async "a report without a verdict is not a success"() {
    const r = start("noverdict", { verifier: [{ text: "looked around" }] });
    assert.match((await r.finish()).error, /did not confirm/);
  },
  async "retrying a failed worker after the run clears the error"() {
    const r = start("retry", { w1: [{ exit: 1 }, {}] });
    assert.equal((await r.finish()).status, "error");
    r.say("w1", "try again");
    assert.equal(r.poll().run.status, "executing");
    assert.equal((await r.finish()).status, "done");
  },
  async "stopping the lead ends the run"() {
    const r = start("stoplead", { lead: [{ delay: 5000 }] });
    await r.until(() => r.calls("lead").length === 1, "lead to start");
    r.stop("lead");
    assert.equal((await r.finish()).status, "stopped");
    assert.equal(r.member("verifier").status, "stopped");
  },
  async "stopping the verifier ends the run"() {
    const r = start("stopverifier", { verifier: [{ delay: 5000 }] });
    await r.until(() => r.calls("verifier").length === 1, "the audit to start");
    r.stop("verifier");
    assert.equal((await r.finish()).status, "done");
    assert.equal(r.member("verifier").status, "stopped");
  },
  async "a message after stopping everything does not restart the pipeline"() {
    const r = start("stopall", { w1: [{ delay: 5000 }, {}], w2: [{ delay: 5000 }] });
    await r.until(() => r.calls("w1").length + r.calls("w2").length === 2, "workers to start");
    r.stop();
    r.say("w1", "just summarize");
    await r.until(() => r.member("w1").status === "done", "w1 to answer");
    assert.equal((await r.finish()).status, "stopped");
    await sleep(150);
    assert.equal(r.calls("verifier").length, 0);
    assert.equal(r.calls("w2").length, 1);
  },
  async "a tool label says what the call does"() {
    const label = (input, name = "Bash") => summarizeToolCall(name, input);
    assert.equal(label({ command: "npm test", description: "Run the tests" }), "Bash: Run the tests");
    assert.equal(label({ command: "a \\\n  && b", description: "  " }), "Bash: a \\ && b");
    assert.equal(label({ command: "x".repeat(500) }), `Bash: ${"x".repeat(120)}`);
    assert.equal(label({ description: "Find it", prompt: "..." }, "Task"), "Task: Find it");
    assert.equal(label({ query: "news" }, "WebSearch"), "WebSearch: news");
    assert.equal(label({ url: "https://a.b", prompt: "x" }, "WebFetch"), "WebFetch: https://a.b");
    assert.equal(label({ skill: "review" }, "Skill"), "Skill: review");
    assert.equal(label({ file_path: "/a/b.ts", description: "x" }, "Read"), "Read: /a/b.ts");
    assert.equal(label({ todos: [] }, "TodoWrite"), "TodoWrite");
    assert.deepEqual(describeToolCall("Bash", { command: `a\n${"b".repeat(400)}`, description: "Do" }), {
      label: "Bash: Do", command: `a ${"b".repeat(298)}`,
    });
    assert.equal(describeToolCall("Bash", { command: "ls" }).command, undefined);
  },
  async "the output log shows the command only below a description"() {
    const tools = [{ command: "npm\ntest", description: "Run the tests" }, { command: "ls" }];
    const r = start("toollog", { w1: [{ tools }] });
    assert.equal((await r.finish()).status, "done");
    const member = r.member("w1");
    assert.deepEqual(member.recentTools, ["Bash: Run the tests", "Bash: ls"]);
    assert.ok(
      member.outputText.includes("\n▶ [Bash: Run the tests]\n  $ npm test\n\n▶ [Bash: ls]\n[done] ok"),
      member.outputText
    );
  },
  async "the log of an agent is read back as calls, changes, texts and errors"() {
    const diff = ["--- a/x", "+++ b/x", "@@ -1,1 +1,14 @@", "-old", ...Array.from({ length: 14 }, (_, i) => `+n${i}`)].join("\n");
    const log = [
      "Hello\n", logToolCall("Bash: Test", "npm test"), logToolCall("Edit: x", undefined, diff),
      "Text\n\nDone\n", "\n[Error] it broke\nbadly\n",
    ].join("");
    const blocks = splitAgentLog(log);
    assert.deepEqual(blocks.map((b) => b.kind), ["text", "tool", "tool", "text", "error"]);
    assert.deepEqual(blocks[1], { kind: "tool", label: "Bash: Test", command: "npm test" });
    const change = blocks[2].change.split("\n");
    assert.deepEqual([change[0], change[1], change.at(-2), change.at(-1)], ["-old", "+n0", "+n11", " … 2 more lines"]);
    assert.equal(blocks[3].text, "Text\n\nDone");
    assert.equal(blocks[4].text, "[Error] it broke\nbadly");

    const turns = `{"a": 1}\n${logNewTurn("x")}Working\n`;
    assert.deepEqual(splitAgentLog(turns).map((b) => b.text), ['{"a": 1}', "Working"]);
    assert.equal(logNewTurn(""), "");

    let long = "";
    for (let i = 0; i < 2000; i++) long = appendToLog(long, logToolCall(`Edit: ${i}`, undefined, diff));
    assert.ok(long.length <= 40000);
    assert.ok(splitAgentLog(long).every((b) => b.kind === "tool"));
  },
  async "the lead's answer is read while it is still being written"() {
    const whole = JSON.stringify({ answer: 'Say "hi"\n- a \\ é \u0007' });
    for (let end = 0; end <= whole.length; end++) {
      const read = readAnswerJson(whole.slice(0, end));
      assert.ok(read === null ? end < 11 : 'Say "hi"\n- a \\ é \u0007'.startsWith(read), `${end}: ${read}`);
    }
    assert.equal(readAnswerJson('```json\n{ "answer": "two\nlines'), "two\nlines");
    assert.equal(readAnswerJson('{"summary": "x"}'), null);
    assert.equal(readAnswerJson("text"), null);
  },
  async "text is shown while it is written, without that of subagents"() {
    const delta = (text, extra) => ({ event: { type: "content_block_delta", delta: { type: "text_delta", text } }, ...extra });
    const r = start("live", {
      lead: [{ stream: [delta('{"answer": "It is '), delta("a **test")], hang: true }],
    });
    await r.until(() => r.member("lead").liveText?.endsWith("test"), "the lead to write");
    const [lead] = r.poll("w1").members;
    assert.equal(lead.replyText, "It is a **test");
    assert.equal(lead.liveText, undefined);
    assert.ok(r.calls("lead")[0].args.includes("--include-partial-messages"));
    r.stop();
    await r.until(() => /It is a \*\*test/.test(r.member("lead").outputText), "the cut text to stay in the log");
    assert.equal(r.member("lead").replyText, undefined);
    assert.equal(r.member("lead").liveText, undefined);

    const w = start("liveworker", {
      w1: [{ stream: [delta("Mine"), delta("Not mine", { parent_tool_use_id: "t1" })], hang: true }],
    });
    await w.until(() => w.member("w1")?.liveText, "the worker to write");
    await sleep(100);
    assert.equal(w.member("w1").liveText, "Mine");
    assert.equal(w.member("w1").replyText, undefined);
    assert.equal(w.poll("w2").members.find((m) => m.name === "w1").liveText, undefined);
    w.stop();

    // A plan is not a message to the user
    const p = start("liveplan", { lead: [{ stream: [delta('Let me see.\n{"summary": "x"')], hang: true }] });
    await p.until(() => p.member("lead").liveText, "the plan");
    assert.equal(p.member("lead").replyText, "Let me see.");
    p.stop();
  },
  async "an edit shows its change in the log of the agent"() {
    const edit = { file_path: "w1.txt", old_string: "a", new_string: "b" };
    const r = start("editlog", { w1: [{ uses: [["Edit", edit]] }] }, {}, 2, {}, { "w1.txt": "a\n" });
    await r.finish();
    assert.match(r.member("w1").outputText, /\n▶ \[Edit: [^\n]*w1\.txt\]\n {2}\| -a\n {2}\| \+b\n/);
  },
  async "a described Gemini command is shown like a Claude one"() {
    const calls = [];
    const reader = new gemini.GeminiTurnReader({
      addTool: (...call) => calls.push(call), setActivity() {}, setConversation() {},
    });
    const step = (step_index, parameters) =>
      reader.onEvent({ event: "step_update", step_update: { step_index, tool_name: "t", tool_info: { parameters } } });
    step(1, { CommandLine: "ls -a", Description: "List files" });
    step(2, { Url: "https://a.b" });
    assert.deepEqual(calls, [["t: List files", "ls -a"], ["t: https://a.b", undefined]]);
  },
  async "the sign-in and install commands fit each system"() {
    const { buildTerminalCommand, buildInstallCommand, INSTALL_COMMANDS } = platform;
    const args = ["auth", "login"];
    const mac = "/Users/a b/.local/bin/claude";
    assert.deepEqual(buildTerminalCommand(mac, args, "darwin"), { command: mac, args });
    const exe = "C:\\Users\\a b\\claude.exe";
    assert.deepEqual(buildTerminalCommand(exe, args, "win32"), { command: exe, args });
    for (const cmd of ["C:\\Users\\a b\\claude.cmd", "C:\\x\\AGY.BAT"]) {
      assert.deepEqual(buildTerminalCommand(cmd, args, "win32"), {
        command: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", "call", cmd, ...args],
      });
    }
    for (const system of ["darwin", "win32"]) {
      for (const js of ["cli.js", "cli.mjs", "cli.cjs"]) {
        assert.deepEqual(buildTerminalCommand(js, args, system), { command: "node", args: [js, ...args] });
      }
    }
    for (const system of ["darwin", "linux"]) {
      assert.deepEqual(buildInstallCommand(system), { command: "/bin/bash", args: ["-c", INSTALL_COMMANDS.mac] });
    }
    assert.deepEqual(buildInstallCommand("win32"), {
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", INSTALL_COMMANDS.windows],
    });
  },
  async "a saved Claude profile counts only while the CLI does not say it is signed out"() {
    const { resolveAuth } = platform;
    const saved = { authenticated: true, hint: "profile", certain: false };
    const none = { authenticated: false, hint: "none", certain: false };
    const key = { authenticated: true, hint: "key", certain: true };
    const signedOut = resolveAuth(saved, '{\n  "loggedIn": false\n}\n');
    assert.equal(signedOut.authenticated, false);
    assert.match(signedOut.hint, /Sign in.*claude auth login/);
    assert.equal(resolveAuth(key, '{"loggedIn": false}').authenticated, true);
    for (const unclear of ["", "unknown command", "null", "{}", '{"loggedIn": "no"}']) {
      assert.deepEqual(resolveAuth(saved, unclear), { authenticated: true, hint: "profile" });
      assert.equal(resolveAuth(none, unclear).authenticated, false);
    }
    assert.deepEqual(resolveAuth(none, '{"loggedIn": true, "authMethod": "claude.ai", "subscriptionType": "max"}'), {
      authenticated: true, hint: "Signed in via claude.ai (max)",
    });
  },
  async "agy is installed with Google's official script, or says where to get it"() {
    const platform = await load("platform.ts", "-install");
    const script = (system) => platform.buildInstallCommand(system, "gemini").args.at(-1);
    for (const system of ["darwin", "linux"]) {
      assert.equal(script(system), "curl -fsSL https://antigravity.google/cli/install.sh | bash");
    }
    assert.equal(script("win32"), "irm https://antigravity.google/cli/install.ps1 | iex");
    assert.throws(() => script("freebsd"), /antigravity\.google\/download/);
    assert.match(platform.buildInstallCommand("darwin").args.at(-1), /claude\.ai/);
  },
  async "agy is found under its Windows names, and never by a test with a fake Claude"() {
    const home = path.join(tmp, "agy-home");
    const bin = path.join(home, ".gemini", "bin");
    fs.mkdirSync(bin, { recursive: true });
    const names = ["HOME", "USERPROFILE", "LOCALAPPDATA", "CLAUDE_TEAMWORK_MOCK_BIN", "CLAUDE_TEAMWORK_MOCK_AGY_BIN"];
    const before = names.map((name) => [name, process.env[name]]);
    // No await until the variables are back, as other tests run at the same time
    try {
      process.env.HOME = process.env.USERPROFILE = home;
      delete process.env.CLAUDE_TEAMWORK_MOCK_AGY_BIN;
      for (const name of ["agy.bat", "agy.cmd", "agy.exe"]) {
        fs.writeFileSync(path.join(bin, name), "");
        process.env.CLAUDE_TEAMWORK_MOCK_BIN = mockCli;
        assert.equal(gemini.locateAgyBinary("win32"), null);
        delete process.env.CLAUDE_TEAMWORK_MOCK_BIN;
        assert.equal(gemini.locateAgyBinary("win32"), path.join(bin, name));
      }
      // The official installer's folder, which an editor's old PATH does not have
      fs.rmSync(bin, { recursive: true });
      process.env.LOCALAPPDATA = path.join(home, "local");
      const installed = path.join(home, "local", "agy", "bin", "agy.exe");
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.writeFileSync(installed, "");
      assert.equal(gemini.locateAgyBinary("win32"), installed);
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  },
  async "the Mac installer picks Antigravity first, and VS Code when asked or alone"() {
    if (process.platform === "win32") return;
    const dir = path.join(tmp, "installer");
    const apps = path.join(dir, "Applications");
    fs.mkdirSync(apps, { recursive: true });
    fs.writeFileSync(path.join(dir, "claude-teamwork.vsix"), "");
    // A copy that looks for editors in the temp folder only
    const script = fs.readFileSync(path.join(root, "install-extension.command"), "utf8");
    assert.ok(script.includes('"/Applications"'));
    fs.writeFileSync(path.join(dir, "install.sh"), script.replace('"/Applications"', JSON.stringify(apps)));
    const addEditor = (app, cli) => {
      const bin = path.join(apps, `${app}.app`, "Contents", "Resources", "app", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, cli), "#!/bin/sh\necho local.claude-teamwork\n", { mode: 0o755 });
    };
    const run = (...args) => {
      const res = spawnSync("/bin/bash", [path.join(dir, "install.sh"), ...args], {
        encoding: "utf8", env: { ...process.env, HOME: dir + "/none" }, stdio: ["ignore", "pipe", "pipe"],
      });
      return `${res.status} ${res.stdout}`;
    };
    assert.match(run(), /^1 [^]*NOT INSTALLED: neither/);
    addEditor("Visual Studio Code", "code");
    assert.match(run(), /^0 [^]*INSTALLED\. In Visual Studio Code/);
    addEditor("Antigravity IDE", "antigravity-ide");
    assert.match(run(), /^0 [^]*INSTALLED\. In Antigravity IDE/);
    assert.doesNotMatch(run(), /Visual Studio Code/);
    assert.match(run("--vscode"), /^0 [^]*INSTALLED\. In Visual Studio Code/);
    assert.match(run("--other"), /^1 [^]*unknown option/);
  },
  async "after a crash, only the interrupted worker goes on, in its own conversation"() {
    const lead = planWith([{}, {}, { dependsOn: ["w2"] }]);
    const r = start("crash-worker", { lead, w1: [{ text: "[done] one is ready" }], w2: [{ hang: true }, {}] }, { economy: true });
    await r.until(
      () => r.saved().members.some((m) => m.name === "w1" && m.status === "done") &&
        r.saved().members.some((m) => m.name === "w2" && m.claudeSessionId),
      "the session to be saved"
    );
    r.crash();
    const { run } = r.poll();
    assert.deepEqual([run.status, run.interrupted, run.canResume], ["stopped", true, true]);
    assert.equal(r.listed().canResume, true);
    assert.doesNotMatch(JSON.stringify([r.poll(), r.listed()]), /"pipeline"|"kept"/);
    assert.deepEqual(r.resume({ economy: false, workerModel: "opus" }), { ok: true });
    assert.throws(() => r.resume(), /already working/);
    const ended = await r.finish();
    assert.deepEqual([ended.status, ended.canResume, ended.interrupted], ["done", false, undefined]);
    assert.equal(r.saved().pipeline, undefined);
    assert.deepEqual(r.calls().map((c) => c.role).sort(), ["lead", "verifier", "w1", "w2", "w2", "w3"]);
    const [first, second] = r.calls("w2");
    assert.equal(first.resume, null);
    assert.equal(second.resume, "s-w2");
    assert.equal(flag(second, "--model"), flag(first, "--model"));
    assert.match(second.prompt, /Continue from where you stopped/);
    assert.doesNotMatch(second.prompt, /Your Assignment/);
    assert.match(r.calls("w3")[0].prompt, /Your Assignment:\ndo w1/);
    assert.match(r.calls("verifier")[0].prompt, /one is ready/);
    assert.ok(r.poll().board.some((p) => p.text === "@all Resumed from where it stopped."));
    assert.throws(() => r.resume(), /nothing to resume/);
  },
  async "a cut plan goes on in the lead's conversation, and a lost one is planned again"() {
    const r = start("crash-plan", { lead: [{ hang: true }, { text: PLAN }] });
    await r.until(() => r.saved().members[0].claudeSessionId, "the session to be saved");
    r.crash();
    r.resume();
    assert.equal((await r.finish()).status, "done");
    const [, again] = r.calls("lead");
    assert.equal(again.resume, "s-lead");
    assert.doesNotMatch(again.prompt, /User Goal/);

    const lost = start("crash-plan-lost", {
      lead: [{ hang: true }, { exit: 1, stderr: "No conversation found with session ID: s-lead" }, { text: PLAN }],
    });
    await lost.until(() => lost.saved().members[0].claudeSessionId, "the session to be saved");
    lost.crash();
    lost.resume();
    assert.equal((await lost.finish()).status, "done");
    assert.deepEqual(lost.calls("lead").map((c) => c.resume), [null, "s-lead", null]);
    assert.match(lost.calls("lead")[2].prompt, /User Goal: goal/);
  },
  async "a run cut at the verifier or in a fix goes on from there"() {
    const r = start("crash-verifier", { verifier: [{ hang: true }, { text: "[fix:@w1] typo" }, {}], w1: [{}, { hang: true }, {}] });
    await r.until(() => r.saved().members.at(-1).claudeSessionId, "the audit to be saved");
    r.crash();
    r.resume();
    await r.until(() => r.saved().pipeline?.kept.turns.some(([n, t]) => n === "w1" && t.step === "fix" && t.session), "the fix");
    r.crash();
    assert.equal(r.poll().run.fixRound, 1);
    r.resume();
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual(r.calls("verifier").map((c) => c.resume), [null, "s-verifier", null]);
    assert.match(r.calls("verifier")[2].prompt, /You already audited this work[^]*typo[^]*@w1 \(done\) then replied/);
    assert.deepEqual([r.calls("lead").length, r.calls("w1").length, r.calls("w2").length], [1, 3, 1]);
    assert.match(r.calls("w1")[2].prompt, /Finish the fix/);
    assert.equal(r.poll().board.filter((p) => p.text.includes("[fix requested]")).length, 1);
  },
  async "a lead that does the work itself, and a verifier that failed, can resume"() {
    const r = start("resume-solo", {
      lead: [{ text: soloPlan(true) }, { exit: 1 }, { text: "[done] renamed" }],
      verifier: [{ exit: 1 }, {}],
    });
    for (const step of ["lead", "verifier"]) {
      assert.equal((await r.finish()).status, "error", step);
      await r.idle();
      r.resume();
    }
    const run = await r.finish();
    assert.deepEqual([run.status, run.error], ["done", undefined]);
    assert.deepEqual(r.calls().map((c) => c.role), ["lead", "lead", "lead", "verifier", "verifier"]);
    assert.match(r.calls("lead")[2].prompt, /Finish the task/);
  },
  async "a failed worker can be done again after the verdict"() {
    const r = start("resume-failed", { w1: [{ exit: 1 }, {}], verifier: [{ text: "[failed] no w1" }, {}] });
    assert.equal((await r.finish()).status, "error");
    await r.idle();
    r.resume();
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual([r.calls("w1").length, r.calls("w2").length, r.calls("verifier")[1].resume], [2, 1, null]);
  },
  async "a word such as continue resumes a stopped team, and other messages do not"() {
    const scenario = { w1: [{ hang: true }, {}] };
    const r = start("resume-word", scenario);
    await r.until(() => r.member("w1")?.claudeSessionId, "w1 to start");
    r.stop();
    if (!r.poll().run.canResume) assert.throws(() => r.resume(), /still stopping/);
    await r.idle();
    r.say("team", " Retomar! ");
    assert.equal((await r.finish()).status, "done");
    assert.deepEqual([r.calls("lead").length, r.calls("w1").at(-1).resume], [1, "s-w1"]);
    assert.ok(r.poll().board.some((p) => p.from === "user" && p.text === "@team Retomar!"));
    assert.doesNotMatch(r.calls("verifier")[0].prompt, /Retomar/);

    const other = start("resume-other", scenario);
    await other.until(() => other.member("w1")?.claudeSessionId, "w1 to start");
    other.stop();
    await other.idle();
    other.say("team", "continue with the docs");
    await other.until(() => other.calls("lead").length === 2, "a new plan");
    assert.match(other.calls("lead")[1].prompt, /User Goal: continue with the docs/);
    await other.finish();
  },
  async "Remote Control links show only while an agent works, and a failure is told once"() {
    const url = "https://claude.ai/code/session_1";
    const remote = { subtype: "success", response: { session_url: url } };
    const r = start("remote", { lead: [{ remote, delay: 500, text: PLAN }], w1: [{ remote }], w2: [{ remote }], verifier: [{ remote }] },
      { remoteControl: true, permissionMode: "full" });
    await r.until(() => r.member("lead").remoteUrl, "the link");
    assert.deepEqual([r.member("lead").remoteUrl, r.poll().run.remoteUrl, r.listed().remoteUrl], [url, url, url]);
    assert.equal((await r.finish()).status, "done");
    assert.ok(r.poll().members.every((m) => m.remoteUrl === undefined));
    assert.doesNotMatch(JSON.stringify(r.saved()), /session_1/);
    for (const call of r.calls()) {
      assert.equal(flag(call, "--input-format"), "stream-json");
      assert.ok(!call.args.includes(call.prompt) && !call.args.includes("--permission-prompt-tool"));
    }
    const asked = fs.readFileSync(path.join(tmp, "remote", "remote.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(asked.map((a) => a.name).sort(), ["Team @lead: goal", "Team @verifier: goal", "Team @w1: goal", "Team @w2: goal"]);

    const failing = { subtype: "error", error: "not signed in" };
    const bad = start("remote-bad", { lead: [{ remote: failing, text: PLAN }], w1: [{ remote: failing }], w2: [{ remote: failing }] }, { remoteControl: true });
    assert.equal((await bad.finish()).status, "done");
    assert.equal(bad.poll().board.filter((p) => p.text.includes("not signed in")).length, 1);
  },
  async "the model list keeps recent versions, once each"() {
    const ids = [
      "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8",
      "claude-haiku-5-5", "claude-haiku-4-5", "claude-haiku-4-5-20251001",
      "claude-3-5-haiku", "claude-3-opus-20240229", "claude-sonnet-6-0-20270501",
      "claude-newtier-5",
    ];
    const models = ids.map((id) => ({ id, label: id, family: "other", source: "cli" }));
    const pick = (keep = []) =>
      selectRelevantModels(models.filter((m) => !m.id.includes("6-0")), new Set(keep)).map((m) => m.id);
    assert.deepEqual(pick().sort(), [
      "claude-haiku-4-5", "claude-haiku-5-5", "claude-newtier-5",
      "claude-opus-5", "claude-opus-5-5", "claude-opus-5-6",
    ]);
    assert.ok(pick(["claude-3-opus-20240229"]).includes("claude-3-opus-20240229"));
    const withNext = selectRelevantModels(models, new Set()).map((m) => m.id);
    assert.ok(withNext.includes("claude-sonnet-6-0-20270501"));
    assert.ok(!withNext.includes("claude-haiku-4-5"));
  },
  async "NEW depends on the release date, then on when it was first seen"() {
    const now = Date.parse("2026-12-22T00:00:00Z");
    assert.equal(isModelNew("claude-opus-5-6", "2026-12-21T00:00:00Z", undefined, now), true);
    assert.equal(isModelNew("claude-opus-5-5", "2026-09-22T00:00:00Z", "2026-12-20T00:00:00Z", now), false);
    assert.equal(isModelNew("claude-opus-5-9-20261215", undefined, undefined, now), true);
    assert.equal(isModelNew("claude-opus-9", undefined, undefined, now), false);
    assert.equal(isModelNew("claude-opus-9", undefined, "2026-12-20T00:00:00Z", now), true);
  },
  async "a model that appears after the first sync is flagged"() {
    const dir = path.join(tmp, "models-data");
    fs.mkdirSync(dir);
    const remote = (id) => ({ id, label: id, family: "other", source: "catalog" });
    const old = "claude-opus-90";
    fs.writeFileSync(
      path.join(dir, "models-cache.json"),
      JSON.stringify({
        lastModelsSync: new Date().toISOString(),
        remoteModels: [remote(old), remote("claude-opus-91")],
        firstSeen: { [old]: null, "claude-opus-91": new Date().toISOString() },
      })
    );
    const models = new ModelDiscoveryEngine(dir).getModels();
    assert.equal(models.find((m) => m.id === old).isNew, false);
    assert.equal(models.find((m) => m.id === "claude-opus-91").isNew, true);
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
console.log(`\n${results.length - failures}/${results.length} behavior tests passed`);
process.exit(failures ? 1 : 0);
