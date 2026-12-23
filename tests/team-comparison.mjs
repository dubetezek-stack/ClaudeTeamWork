#!/usr/bin/env node
/** Tests for the estimate "team vs. one model". Expected values are calculated by hand. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-comparison-"));
const outfile = path.join(tmp, "team-comparison.cjs");
await esbuild.build({
  entryPoints: [path.join(root, "src", "ui", "team-comparison.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  logLevel: "error",
  // The bridge talks to the webview as soon as it is loaded, and is not needed here
  plugins: [
    {
      name: "no-bridge",
      setup(build) {
        build.onLoad({ filter: /[\\/]bridge\.ts$/ }, () => ({
          contents: "export const bridge = {}; export const copyTextSafe = () => {};",
        }));
      },
    },
  ],
});
const {
  compareCurrentPrompt,
  compareWithSingleModel,
  comparisonSummary,
  describeDifference,
  leadModelName,
  leadOnlySummary,
  selectedLead,
} = (
  await import(pathToFileURL(outfile).href)
).default;

const k = (input, cacheWrite, cacheRead, output) => ({
  input: input * 1000,
  cacheWrite: cacheWrite * 1000,
  cacheRead: cacheRead * 1000,
  output: output * 1000,
});
const member = (role, usage, costUsd, extra = {}) => ({
  name: `@${role}`,
  role,
  model: "opus",
  status: "done",
  taskTitle: "",
  ownedFiles: [],
  recentTools: [],
  usage,
  costUsd,
  ...extra,
});
const run = { id: "r", goal: "g", status: "done" };
const near = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

// Lead: weight 50k + 20k + 5k = 75k for $0.75, so $0.00001 per unit
const lead = member("lead", k(0, 40, 200, 1), 0.75);
// Context 60k, 10 steps
const worker = member("worker", k(10, 50, 300, 2), 0.5);

// Fewer: the worker carries 20k of the lead for 10 steps (+200k) and saves 20k of start context
const fewer = compareWithSingleModel(run, [lead, worker]);
assert.equal(fewer.team.tokens, 603_000);
assert.equal(fewer.single.tokens, 783_000);
near(fewer.team.costUsd, 1.25);
near(fewer.single.costUsd, 1.825); // 10k + 87.5k + 70k + 15k = 182.5k units
assert.equal(comparisonSummary(fewer, "Opus 5"), "This prompt: 23% fewer tokens than Opus 5 alone");
assert.deepEqual(compareWithSingleModel(run, [worker, lead]), fewer, "the lead always goes first");

// More: a short worker only repeats the start context. 5k comes off cacheWrite, 15k off input
const more = compareWithSingleModel(run, [lead, member("worker", k(25, 5, 0, 1), 0.1)]);
assert.equal(more.team.tokens, 272_000);
assert.equal(more.single.tokens, 252_000);
near(more.single.costUsd, 0.9); // 10k + 50k + 20k + 10k = 90k units
assert.equal(comparisonSummary(more, "Opus 5"), "This prompt: 8% more tokens than Opus 5 alone");

// A context smaller than the start context never goes below zero
const small = compareWithSingleModel(run, [lead, member("worker", k(3, 5, 0, 1), 0.1)]);
assert.equal(small.single.tokens, 242_000);

// CAP: 180k are waiting, but only 50k fit beside 100k, and nothing beside 160k
const capped = compareWithSingleModel(run, [
  member("lead", k(0, 200, 400, 0), 1),
  member("worker", k(0, 100, 200, 0), 1),
  member("verifier", k(0, 160, 320, 0), 1),
]);
assert.equal(capped.team.tokens, 1_380_000);
assert.equal(capped.single.tokens, 420_000 + 400_000 + 400_000 + 320_000);

// Workers of earlier requests count the same on both sides
const past = compareWithSingleModel({ ...run, pastUsage: k(1, 4, 3, 2), pastCostUsd: 0.25 }, [lead, worker]);
assert.equal(past.team.tokens, 613_000);
assert.equal(past.single.tokens, 793_000);
near(past.team.costUsd, 1.5);
near(past.single.costUsd, 1.988); // 1k + 5k + 0.3k + 10k = 16.3k more units

// The current prompt leaves out what earlier requests spent
assert.deepEqual(
  compareCurrentPrompt({ ...run, pastUsage: k(1, 4, 3, 2), pastCostUsd: 0.25 }, [lead, worker]),
  fewer
);

// The name has the lead's model and effort
const models = [{ id: "claude-opus-5-6" }];
const name = leadModelName({ ...lead, effort: "medium" }, models);
assert.equal(name, "Opus 5.6 Medium");
assert.equal(leadModelName(lead, models), "Opus 5.6 Default effort");
assert.equal(comparisonSummary(fewer, name), "This prompt: 23% fewer tokens than Opus 5.6 Medium alone");

// Only the lead spent tokens: one line, with the price when known
const alone = member("lead", k(0, 100, 190, 10), 1.2);
assert.equal(
  leadOnlySummary([alone, member("worker", k(0, 0, 0, 0), 0)], name),
  "This prompt: 300k tokens · ≈ $1.20, done by Opus 5.6 Medium alone"
);
assert.equal(
  leadOnlySummary([{ ...alone, costUsd: undefined }], name),
  "This prompt: 300k tokens, done by Opus 5.6 Medium alone"
);
assert.equal(leadOnlySummary([alone, worker], name), null);
assert.equal(leadOnlySummary([worker], name), null);
assert.equal(leadOnlySummary([], name), null);

// A lead lowered for a simple task: the selected model gives the name and the price rate
const cheap = member("lead", lead.usage, 0.3, { model: "haiku", effort: "low" });
// Weight 20k + 5 * 1k = 25k for $0.50, so $0.00002 per unit
const leadPlan = { model: "opus", effort: "medium", usage: k(0, 16, 0, 1), costUsd: 0.5 };
const lowered = compareWithSingleModel({ ...run, leadPlan }, [cheap, worker]);
near(lowered.team.costUsd, 0.8);
near(lowered.single.costUsd, 3.65); // 182.5k units
assert.equal(lowered.single.tokens, 783_000);
assert.equal(leadModelName(selectedLead({ ...run, leadPlan }, cheap), models), "Opus 5.6 Medium");
assert.equal(selectedLead(run, cheap), cheap);
for (const missing of [{ costUsd: undefined }, { usage: undefined }]) {
  const unpriced = compareWithSingleModel({ ...run, leadPlan: { ...leadPlan, ...missing } }, [cheap, worker]);
  assert.deepEqual(unpriced, { team: { tokens: 603_000 }, single: { tokens: 783_000 } });
}
assert.equal(
  leadOnlySummary([alone], name, "Haiku 4.5 Low"),
  "This prompt: 300k tokens · ≈ $1.20, planned by Opus 5.6 Medium, done by Haiku 4.5 Low"
);

// Gemini: a worker has tokens but no price; a lead gives no price to scale from
const geminiWorker = { ...worker, costUsd: undefined, provider: "gemini", model: "gemini-3-pro" };
const mixed = compareWithSingleModel(run, [lead, geminiWorker]);
assert.equal(mixed.team.tokens, 603_000);
near(mixed.team.costUsd, 0.75);
near(mixed.single.costUsd, 1.825);
for (const noPrice of [
  { ...lead, provider: "gemini" },
  { ...lead, model: "gemini-3-pro" },
  { ...lead, costUsd: undefined },
  { ...lead, costUsd: 0 },
]) {
  assert.deepEqual(compareWithSingleModel(run, [noPrice, worker]), {
    team: { tokens: 603_000 },
    single: { tokens: 783_000 },
  });
}

// Nothing to compare
const zero = k(0, 0, 0, 0);
assert.equal(compareWithSingleModel(run, []), null);
assert.equal(compareWithSingleModel(run, [lead]), null);
assert.equal(compareWithSingleModel(run, [lead, member("worker")]), null);
assert.equal(compareWithSingleModel(run, [lead, member("worker", zero, 0)]), null);
assert.equal(compareWithSingleModel(run, [member("lead"), worker]), null);
assert.equal(compareWithSingleModel(run, [member("lead", zero, 0), worker]), null);

// No NaN when a member has no new input
const odd = compareWithSingleModel(run, [
  member("lead", k(0, 0, 0, 1), 0.1),
  member("worker", k(0, 0, 50, 0)),
]);
for (const side of [odd.team, odd.single]) {
  assert.ok(Number.isFinite(side.tokens) && Number.isFinite(side.costUsd));
}

assert.equal(describeDifference(96, 100, "fewer"), "about the same");
assert.equal(describeDifference(104, 100, "fewer"), "about the same");
assert.equal(describeDifference(65, 100, "less"), "35% less");
assert.equal(describeDifference(1, 0, "less"), "about the same");
assert.equal(
  comparisonSummary({ team: { tokens: 100 }, single: { tokens: 100 } }, "Opus 5"),
  "This prompt: about the same tokens as Opus 5 alone"
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log("team-comparison: ok");
