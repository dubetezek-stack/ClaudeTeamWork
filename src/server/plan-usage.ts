/** Asks the CLI for the Claude plan limits with control requests only: no message, so no tokens. */
import type { ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  killProcessTree,
  locateClaudeBinary,
  readJsonFileSafe,
  spawnClaudeProcess,
} from "./platform";
import type { PlanLimits } from "./types";
import { latestPlanLimits, savePlanUsage } from "./usage";

export interface PlanUsageReply {
  planLimits: PlanLimits | null;
  error?: string;
}

const FRESH_MS = 60_000;
const TIMEOUT_MS = 15_000;
const USAGE_ID = "plan-usage";

const ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--settings",
  '{"disableAllHooks":true}',
];

/** Never add a `user` line here: it would call a model and spend the plan. */
const REQUESTS = [
  { request_id: "plan-init", request: { subtype: "initialize" } },
  { request_id: USAGE_ID, request: { subtype: "get_usage", skip_behaviors: true } },
]
  .map((r) => `${JSON.stringify({ type: "control_request", ...r })}\n`)
  .join("");

const TOO_OLD =
  "This version of the Claude Code CLI cannot report the plan usage. Update it and try again.";
const NO_ANSWER = "The Claude Code CLI did not report the plan usage. It may need an update.";

interface ControlResponse {
  subtype?: string;
  request_id?: string;
  response?: {
    subscription_type?: unknown;
    rate_limits_available?: boolean;
    rate_limits?: unknown;
  } | null;
}

/** The answer to the usage request, or null for any other line. */
function readAnswer(line: string): ControlResponse | null {
  try {
    const event = JSON.parse(line) as { type?: string; response?: ControlResponse } | null;
    const response = event?.type === "control_response" ? event.response : undefined;
    return response?.request_id === USAGE_ID ? response : null;
  } catch {
    return null;
  }
}

/**
 * The plan in the account profile that Claude Code keeps, for example "pro" or "max 5x".
 * The plan in the usage answer comes from the sign-in, so it stays old after an upgrade.
 */
function readProfilePlan(): string | undefined {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim() || os.homedir();
  const account = readJsonFileSafe(path.join(dir, ".claude.json"))?.oauthAccount as
    | { organizationType?: unknown; organizationRateLimitTier?: unknown }
    | null
    | undefined;
  const plan = /^claude_([a-z]+)$/.exec(String(account?.organizationType))?.[1];
  if (plan !== "max") return plan;
  const size = /_max_(\d+x)$/.exec(String(account?.organizationRateLimitTier))?.[1];
  return size ? `max ${size}` : plan;
}

/** Saves the limits of an answer. Returns what went wrong, if anything. */
function saveAnswer(answer: ControlResponse, hasKey: boolean): string | undefined {
  if (answer.subtype !== "success") return TOO_OLD;
  if (answer.response?.rate_limits_available === false) {
    return hasKey
      ? "An API key has no plan limits. They only exist for a Claude plan."
      : "No plan limits for this account. Sign in with a Claude plan to see them.";
  }
  const { rate_limits, subscription_type } = answer.response ?? {};
  return savePlanUsage(rate_limits, readProfilePlan() ?? subscription_type) ? undefined : NO_ANSWER;
}

function askCli(apiKey: string | undefined, timeoutMs: number): Promise<string | undefined> {
  const binaryPath = locateClaudeBinary();
  if (!binaryPath) return Promise.resolve("The Claude Code CLI is not installed.");
  const key = apiKey?.trim();
  const hasKey = Boolean(key || process.env.ANTHROPIC_API_KEY?.trim());

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnClaudeProcess(ARGS, {
        binaryPath,
        cwd: os.tmpdir(), // away from the settings of any project
        env: key ? { ANTHROPIC_API_KEY: key } : {},
        stdinData: REQUESTS,
      });
    } catch {
      resolve("The Claude Code CLI could not be started.");
      return;
    }

    let settled = false;
    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) killProcessTree(child);
      resolve(error);
    };
    const timer = setTimeout(
      () => finish("The Claude Code CLI took too long to report the plan usage."),
      timeoutMs
    );

    let buffer = "";
    const readLine = (line: string) => {
      const answer = settled ? null : readAnswer(line);
      if (answer) finish(saveAnswer(answer, hasKey));
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach(readLine);
    });
    child.stderr?.resume();
    child.once("error", () => finish("The Claude Code CLI could not be started."));
    child.once("close", () => {
      readLine(buffer);
      finish(NO_ANSWER);
    });
  });
}

let readAt = 0;
let pending: Promise<PlanUsageReply> | null = null;

/** Never rejects: when the limits cannot be read, the saved ones come with an `error`. */
export function readPlanUsage(
  options: { refresh?: boolean; apiKey?: string; timeoutMs?: number } = {}
): Promise<PlanUsageReply> {
  if (pending) return pending;
  if (!options.refresh && Date.now() - readAt < FRESH_MS) {
    return Promise.resolve({ planLimits: latestPlanLimits() });
  }
  pending = askCli(options.apiKey, options.timeoutMs ?? TIMEOUT_MS)
    .then((error) => {
      // A failure is not kept, so that signing in or updating counts at once
      readAt = error ? 0 : Date.now();
      return { planLimits: latestPlanLimits(), ...(error ? { error } : {}) };
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}
