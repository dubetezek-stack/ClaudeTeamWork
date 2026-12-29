#!/usr/bin/env node
/** Tests for reading the plan usage. A fake CLI records its stdin; no Claude account is used. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-plan-usage-"));
const outfile = path.join(tmp, "plan-usage.cjs");
await esbuild.build({
  stdin: {
    contents: 'export * from "./plan-usage"; export { initPlanLimits, UsageMeter } from "./usage"; export { planManageUrl, planName } from "../ui/usage-view";',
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
const scenario = path.join(tmp, "scenario.txt");
const mockCli = path.join(tmp, "mock-claude.cjs");
fs.writeFileSync(
  mockCli,
  `const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8").trim().split("\\n").map((l) => JSON.parse(l));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), input }) + "\\n");
const mode = fs.readFileSync(${JSON.stringify(scenario)}, "utf8");
const reply = (request_id, rest) => process.stdout.write(JSON.stringify({ type: "control_response", response: { request_id, ...rest } }) + "\\n");
const id = input.find((l) => l.request.subtype === "get_usage").request_id;
const window = (utilization, resets_at) => ({ utilization, resets_at });
if (mode === "exit") process.exit(1);
// Usage of another request, which must be ignored
reply("other", { subtype: "success", response: { rate_limits_available: true, rate_limits: { five_hour: window(99, null) } } });
if (mode === "ok") reply(id, { subtype: "success", response: { subscription_type: "pro", rate_limits_available: true, rate_limits: {
  five_hour: window(1, "2030-01-01T19:00:00+00:00"), seven_day: window(47.6, "2030-01-03T00:00:00+00:00") } } });
if (mode === "unsupported") reply(id, { subtype: "error", error: "Unsupported control request subtype: get_usage" });
if (mode === "no-plan") reply(id, { subtype: "success", response: { rate_limits_available: false, rate_limits: null } });
setInterval(() => {}, 1000); // stays open until it is killed
`
);
process.env.CLAUDE_TEAMWORK_MOCK_BIN = mockCli;
delete process.env.ANTHROPIC_API_KEY;
process.env.CLAUDE_CONFIG_DIR = tmp; // never the real profile

const { readPlanUsage, initPlanLimits, UsageMeter, planManageUrl, planName } = (await import(pathToFileURL(outfile).href)).default;
initPlanLimits(tmp);

const play = (mode) => fs.writeFileSync(scenario, mode);
const calls = () =>
  fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const LIMITS = {
  fiveHour: { usedPercent: 1, resetsAt: "2030-01-01T19:00:00.000Z" },
  sevenDay: { usedPercent: 48, resetsAt: "2030-01-03T00:00:00.000Z" },
  plan: "pro",
};
const assertSaved = ({ planLimits }) => {
  const { updatedAt, ...windows } = planLimits;
  assert.deepEqual(windows, LIMITS);
  assert.ok(updatedAt);
};

// In order: the later ones need the limits saved by the success
const tests = {
  async "a failure before any reading gives null and an error"() {
    play("exit");
    const reply = await readPlanUsage();
    assert.equal(reply.planLimits, null);
    assert.match(reply.error, /did not report/);
  },

  async "success: percentages of 0-100, saved, one process for simultaneous calls"() {
    play("ok");
    const before = calls().length;
    const replies = await Promise.all([readPlanUsage(), readPlanUsage({ refresh: true })]);
    for (const reply of replies) {
      assertSaved(reply);
      assert.equal(reply.error, undefined);
    }
    assert.equal(calls().length, before + 1);
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, "plan-limits.json"), "utf8"));
    assertSaved({ planLimits: saved });
  },

  async "the plan survives a restart and the limits that come with a message"() {
    initPlanLimits(tmp);
    assertSaved(await readPlanUsage());
    const five_hour = { utilization: 0.01, resetsAt: Date.parse(LIMITS.fiveHour.resetsAt) / 1000 };
    new UsageMeter(false).observe({
      type: "rate_limit_event",
      rate_limit_info: { unifiedWindows: { five_hour } },
    });
    assertSaved(await readPlanUsage());
  },

  async "after an upgrade the plan of the profile wins over the one of the sign-in"() {
    const profile = path.join(tmp, ".claude.json");
    const planFor = async (oauthAccount) => {
      fs.writeFileSync(profile, JSON.stringify({ oauthAccount }));
      return (await readPlanUsage({ refresh: true })).planLimits.plan;
    };
    const max = { organizationType: "claude_max" };
    assert.equal(await planFor({ ...max, organizationRateLimitTier: "default_claude_max_5x" }), "max 5x");
    assert.equal(await planFor({ ...max, organizationRateLimitTier: "default_claude_max_20x" }), "max 20x");
    assert.equal(await planFor(max), "max");
    assert.equal(await planFor({ organizationType: "claude_team" }), "team");
    assert.equal(await planFor(undefined), "pro");
    fs.rmSync(profile);
  },

  async "the plan has a name and a page to change it"() {
    assert.equal(planName("max 5x"), "Max 5x");
    assert.equal(planName(undefined), "");
    assert.equal(planManageUrl("pro"), "https://claude.ai/settings/billing");
    assert.equal(planManageUrl(undefined), "https://claude.ai/settings/billing");
    assert.equal(planManageUrl("team"), "https://claude.ai/admin-settings/billing");
  },

  async "a recent result is reused, unless refresh is asked"() {
    const before = calls().length;
    assertSaved(await readPlanUsage());
    assert.equal(calls().length, before);
    await readPlanUsage({ refresh: true });
    assert.equal(calls().length, before + 1);
  },

  async "an old CLI keeps the saved limits"() {
    play("unsupported");
    const reply = await readPlanUsage({ refresh: true });
    assertSaved(reply);
    assert.match(reply.error, /Update it/);
  },

  async "no plan: the error tells an API key from a missing sign-in"() {
    play("no-plan");
    assert.match((await readPlanUsage({ refresh: true })).error, /Sign in/);
    const reply = await readPlanUsage({ refresh: true, apiKey: "fake" });
    assertSaved(reply);
    assert.match(reply.error, /API key/);
  },

  async "timeout keeps the saved limits"() {
    play("silent");
    const reply = await readPlanUsage({ refresh: true, timeoutMs: 1000 });
    assertSaved(reply);
    assert.match(reply.error, /too long/);
  },

  async "a missing CLI keeps the saved limits"() {
    process.env.CLAUDE_TEAMWORK_MOCK_BIN = path.join(tmp, "missing");
    const { PATH, HOME } = process.env;
    Object.assign(process.env, { PATH: tmp, HOME: tmp });
    const before = calls().length;
    const reply = await readPlanUsage({ refresh: true, timeoutMs: 1000 });
    Object.assign(process.env, { PATH, HOME, CLAUDE_TEAMWORK_MOCK_BIN: mockCli });
    assertSaved(reply);
    assert.match(reply.error, /not installed|could not be started/);
    assert.equal(calls().length, before);
  },

  async "only control requests reach stdin, and every process ends"() {
    assert.ok(calls().length > 0);
    for (const { args, input } of calls()) {
      assert.deepEqual(
        input.map((l) => [l.type, l.request.subtype]),
        [["control_request", "initialize"], ["control_request", "get_usage"]]
      );
      assert.ok(args.includes("--strict-mcp-config"));
    }
    const deadline = Date.now() + 5000;
    while (calls().some((c) => isAlive(c.pid)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(!calls().some((c) => isAlive(c.pid)));
  },
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
  try {
    await test();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}\n${err.stack}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `${failed} plan usage tests failed` : "All plan usage tests passed");
process.exit(failed ? 1 : 0);
