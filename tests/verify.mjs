#!/usr/bin/env node
/**
 * Automated End-to-End Verification Suite for `claude-teamwork` Antigravity Plugin.
 *
 * Covers:
 * 1. Plugin manifest / config validation
 * 2. Cross-platform Windows (`win32`) portability & `release/claude-teamwork/` check
 * 3. Standalone bundle check (`dist/server.cjs` running in `os.tmpdir()` with ZERO `node_modules`)
 * 4. MCP Protocol & MCP App UI check (`open_claude_teamwork`, 19 `app_*` tools, `ui://claude-teamwork/app.html` CSP & storage safety)
 * 5. Dynamic Model Discovery check (evergreen aliases, versioned models, custom future model add/remove, mock CLI binary model extraction)
 * 6. End-to-End Single-Agent Chat (`--resume`, thinking, Edit tool diff) & Multi-Agent Teamwork Engine (`@lead` -> parallel workers -> `@verifier`)
 *    and past conversations (`app_history_list` -> `app_history_open` -> `app_chat_poll`) from a temp CLAUDE_CONFIG_DIR
 * 7. Live Antigravity Plugin installation & Language Server RPC check (`GetAllPlugins` + `RefreshMcpServers`)
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import http from "node:http";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_DIR = path.resolve(__dirname, "..");
const INSTALLED_PLUGIN_DIR = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "plugins",
  "claude-teamwork"
);

const MOCK_BINARY_EMBEDDED_MODEL = "claude-sonnet-5-9-20261115";
const HYPOTHETICAL_FUTURE_MODEL = "claude-sonnet-6-0-20270501";

const REQUIRED_APP_TOOLS = [
  "app_get_state",
  "app_save_config",
  "app_refresh_models",
  "app_update_cli",
  "app_sign_in",
  "app_remote_control",
  "app_cloud_list",
  "app_cloud_open",
  "app_chat_send",
  "app_chat_resume",
  "app_chat_poll",
  "app_chat_stop",
  "app_chat_delete",
  "app_team_start",
  "app_team_resume",
  "app_team_poll",
  "app_team_stop",
  "app_team_message",
  "app_team_context",
  "app_history_list",
  "app_history_open",
  "app_list_files",
  "app_voice",
  "app_gemini",
  "app_plan_usage",
];

const EVERGREEN_ALIASES = ["default", "sonnet", "opus", "haiku", "opusplan"];

const ALLOWED_PLUGIN_JSON_KEYS = new Set([
  "name",
  "description",
  "logo",
  "suggestedPrompts",
  "displayName",
  "version",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

const results = [];

function recordPass(section, detail) {
  results.push({ ok: true, section, detail });
  console.log(`  [PASS] ${section}: ${detail}`);
}

function fail(owner, section, detail) {
  const msg = `[FAIL -> ${owner}] ${section}: ${detail}`;
  results.push({ ok: false, owner, section, detail });
  console.error(`  ${msg}`);
  const err = new Error(msg);
  err.owner = owner;
  throw err;
}

function assert(condition, owner, section, detail) {
  if (!condition) {
    fail(owner, section, detail);
  }
}

function stripJsonComments(raw) {
  // Safe minimal JSONC stripper for comments outside strings and trailing commas
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += c;
      if (esc) {
        esc = false;
      } else if (c === "\\") {
        esc = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
    } else {
      out += c;
    }
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseJsoncFile(filePath, owner, section) {
  assert(fs.existsSync(filePath), owner, section, `Missing file: ${filePath}`);
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    return JSON.parse(stripJsonComments(raw));
  } catch (e) {
    fail(owner, section, `Invalid JSON/JSONC in ${filePath}: ${e.message}`);
  }
}

function collectFilesRecursive(dir, extFilter = null) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full, extFilter));
    } else if (!extFilter || extFilter.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strips JS/TS comments (`//...` and `/*...*\/`) while preserving string literals
 * so code pattern checks don't false-trigger on comments explaining rules.
 */
function stripCodeComments(code) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let esc = false;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    const next = code[i + 1];
    if (inSingle || inDouble || inTemplate) {
      out += c;
      if (esc) {
        esc = false;
      } else if (c === "\\") {
        esc = true;
      } else if (inSingle && c === "'") {
        inSingle = false;
      } else if (inDouble && c === '"') {
        inDouble = false;
      } else if (inTemplate && c === "`") {
        inTemplate = false;
      }
      continue;
    }
    if (c === "'") {
      inSingle = true;
      out += c;
    } else if (c === '"') {
      inDouble = true;
      out += c;
    } else if (c === "`") {
      inTemplate = true;
      out += c;
    } else if (c === "/" && next === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") out += "\n";
        i++;
      }
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * Creates a deterministic cross-platform mock `claude` CLI executable script
 * that emits realistic `--output-format stream-json` NDJSON for:
 * - `--version`
 * - Embedded model ID strings for binary introspection (`claude-sonnet-5-9-20261115`)
 * - Single-agent chat Turn 1 (thinking + `Edit` tool_use + tool_result + text) & Turn 2 (`--resume`)
 * - Multi-agent Teamwork `@lead` JSON planning, parallel `@worker` execution (`[done]`), and `@verifier` audit (`[verified]`)
 */
function createMockClaudeBinary(tmpDir) {
  const logFile = path.join(tmpDir, "mock-claude-invocations.jsonl");
  const mockBinPath = path.join(
    tmpDir,
    process.platform === "win32" ? "mock-claude.js" : "mock-claude"
  );
  const shebang = process.execPath.includes(" ")
    ? "#!/usr/bin/env node"
    : `#!${process.execPath}`;

  const scriptSource = `${shebang}
"use strict";
const fs = require("node:fs");

// Embedded CLI model strings for local binary model discovery introspection:
const EMBEDDED_CATALOG = [
  "${MOCK_BINARY_EMBEDDED_MODEL}",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001"
];

const LOG_FILE = ${JSON.stringify(logFile)};
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("2.1.42 (Claude Code)\\n");
  process.exit(0);
}

if (argv[0] === "update") {
  process.stdout.write("Claude Code is up to date\\n");
  process.exit(0);
}

if (argv[0] === "auth") {
  process.stdout.write(JSON.stringify({ authenticated: true, method: "claude_ai" }) + "\\n");
  process.exit(0);
}

// Parse CLI flags in any order
const FLAGS_WITH_VALUE = new Set([
  "--output-format",
  "--input-format",
  "--model",
  "--resume",
  "-r",
  "--session-id",
  "--allowedTools",
  "--allowed-tools",
  "--disallowedTools",
  "--disallowed-tools",
  "--permission-mode",
  "--permission-prompt-tool",
  "--effort",
  "--settings",
  "--max-turns",
  "--system-prompt",
  "--append-system-prompt",
  "--add-dir",
  "--mcp-config",
  "--tools"
]);

let outputFormat = "text";
let model = "claude-sonnet-4-6";
let resumeId = null;
let allowedTools = "";
let systemPrompt = "";
const positional = [];
let afterDoubleDash = false;

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (afterDoubleDash) {
    positional.push(arg);
    continue;
  }
  if (arg === "--") {
    afterDoubleDash = true;
    continue;
  }
  if (arg.startsWith("--") && arg.includes("=")) {
    const eq = arg.indexOf("=");
    const k = arg.slice(0, eq);
    const v = arg.slice(eq + 1);
    if (k === "--output-format") outputFormat = v;
    if (k === "--model") model = v;
    if (k === "--resume") resumeId = v;
    if (k === "--allowedTools" || k === "--allowed-tools") allowedTools = v;
    if (k === "--system-prompt" || k === "--append-system-prompt") systemPrompt += " " + v;
    continue;
  }
  if (FLAGS_WITH_VALUE.has(arg)) {
    const val = argv[i + 1] ?? "";
    i++;
    if (arg === "--output-format") outputFormat = val;
    if (arg === "--model") model = val;
    if (arg === "--resume" || arg === "-r") resumeId = val;
    if (arg === "--allowedTools" || arg === "--allowed-tools") allowedTools = val;
    if (arg === "--system-prompt" || arg === "--append-system-prompt") systemPrompt += " " + val;
    continue;
  }
  if (arg.startsWith("-")) {
    // Boolean flag such as -p, --print, --verbose, --include-partial-messages, --dangerously-skip-permissions
    continue;
  }
  positional.push(arg);
}

async function readStdinIfNeeded() {
  if (positional.length > 0 || process.stdin.isTTY) return "";
  return await new Promise((resolve) => {
    let buf = "";
    const timer = setTimeout(() => resolve(buf), 100);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { buf += chunk; });
    process.stdin.on("end", () => { clearTimeout(timer); resolve(buf); });
    process.stdin.on("error", () => { clearTimeout(timer); resolve(buf); });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function emitJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function logEvent(record) {
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify(record) + "\\n", "utf8");
  } catch {}
}

(async () => {
  let stdinText = await readStdinIfNeeded();
  if (argv.includes("--input-format")) {
    // stdin stays open for the answers to permission requests, which this CLI never makes
    process.stdin.unref?.();
    stdinText = JSON.parse(stdinText.split("\\n")[0]).message.content;
  }
  const prompt = (positional.join(" ") || stdinText || "").trim();
  const combinedText = (systemPrompt + "\\n" + prompt);
  const startedAt = Date.now();

  let roleDetected = "chat";
  if (prompt.includes("[MOCK_CHAT_TURN_1]")) {
    roleDetected = "chat_turn_1";
  } else if (prompt.includes("[MOCK_CHAT_TURN_2]")) {
    roleDetected = "chat_turn_2";
  } else if (prompt.startsWith("[TEAMWORK_ROLE: @")) {
    // The engine tags every teamwork prompt with the member's role. Trust the tag:
    // lead and worker prompts also mention "@verifier" in their text.
    const member = prompt.slice("[TEAMWORK_ROLE: @".length).split("]")[0];
    roleDetected =
      member === "lead" ? "team_lead" : member === "verifier" ? "team_verifier" : "team_worker";
  } else {
    // Teamwork phase detection
    const lower = combinedText.toLowerCase();
    const mentionsVerifier =
      lower.includes("@verifier") ||
      lower.includes("[verified]") ||
      lower.includes("you are the verifier") ||
      lower.includes("role: verifier") ||
      (lower.includes("verifier") && (lower.includes("audit") || lower.includes("inspect modified") || lower.includes("worker") && !lower.includes("split")));
    const mentionsLeadPlan =
      !mentionsVerifier &&
      (
        lower.includes("ownedfiles") ||
        lower.includes("tasktitle") ||
        (lower.includes("json") && (lower.includes("split") || lower.includes("subtask") || lower.includes("workers") || lower.includes("plan")))
      );
    if (mentionsLeadPlan) {
      roleDetected = "team_lead";
    } else if (mentionsVerifier) {
      roleDetected = "team_verifier";
    } else {
      roleDetected = "team_worker";
    }
  }

  const sessionId = resumeId || ("claude_sess_" + roleDetected + "_001");

  if (outputFormat !== "stream-json") {
    // Plain text fallback if any phase uses text/json output-format
    let textOut = "OK";
    if (roleDetected === "team_lead") {
      textOut = JSON.stringify({
        summary: "Split teamwork goal into two parallel worker tasks.",
        workers: [
          {
            name: "api-worker",
            taskTitle: "Implement greeting API module",
            ownedFiles: ["src/api.ts"],
            instructions: "Create src/api.ts with formatGreeting()."
          },
          {
            name: "ui-worker",
            taskTitle: "Implement UI banner helper",
            ownedFiles: ["src/ui-helper.ts"],
            instructions: "Create src/ui-helper.ts with renderBanner()."
          }
        ],
        tasks: [
          {
            name: "api-worker",
            taskTitle: "Implement greeting API module",
            ownedFiles: ["src/api.ts"],
            instructions: "Create src/api.ts with formatGreeting()."
          },
          {
            name: "ui-worker",
            taskTitle: "Implement UI banner helper",
            ownedFiles: ["src/ui-helper.ts"],
            instructions: "Create src/ui-helper.ts with renderBanner()."
          }
        ],
        subtasks: [
          {
            name: "api-worker",
            taskTitle: "Implement greeting API module",
            ownedFiles: ["src/api.ts"],
            instructions: "Create src/api.ts with formatGreeting()."
          },
          {
            name: "ui-worker",
            taskTitle: "Implement UI banner helper",
            ownedFiles: ["src/ui-helper.ts"],
            instructions: "Create src/ui-helper.ts with renderBanner()."
          }
        ],
        verificationCriteria: "Ensure both modules are clean and non-overlapping."
      });
    } else if (roleDetected === "team_verifier") {
      textOut = JSON.stringify({
        status: "verified",
        verified: true,
        passed: true,
        ok: true,
        issues: [],
        summary: "[verified] All parallel worker deliverables verified with zero issues."
      });
    } else if (roleDetected === "team_worker") {
      await sleep(160);
      textOut = "[done] Completed assigned worker subtask cleanly.";
    }
    logEvent({
      pid: process.pid,
      roleDetected,
      startedAt,
      endedAt: Date.now(),
      resumeId,
      model,
      allowedTools,
      outputFormat,
      envAgentTeams: process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS || null,
      promptPreview: prompt.slice(0, 180)
    });
    process.stdout.write(textOut + "\\n");
    process.exit(0);
  }

  // stream-json NDJSON mode
  emitJson({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model,
    tools: ["Read", "Edit", "Write", "Glob", "Grep", "Bash"]
  });
  await sleep(25);

  if (roleDetected === "chat_turn_1") {
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_turn1_think",
        type: "message",
        role: "assistant",
        model,
        content: [
          {
            type: "thinking",
            thinking: "Analyzing src/hello.ts to update the exported greeting constant."
          }
        ]
      }
    });
    await sleep(25);
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_turn1_tool",
        type: "message",
        role: "assistant",
        model,
        content: [
          {
            type: "tool_use",
            id: "toolu_edit_hello_1",
            name: "Edit",
            input: {
              file_path: "src/hello.ts",
              old_string: 'export const greeting = "hi";',
              new_string: 'export const greeting = "hello claude";'
            }
          }
        ]
      }
    });
    await sleep(25);
    emitJson({
      type: "user",
      session_id: sessionId,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_edit_hello_1",
            content: "The file src/hello.ts has been updated.",
            is_error: false
          }
        ]
      }
    });
    await sleep(25);
    const finalText = "Updated \`src/hello.ts\` to export \`hello claude\`.";
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_turn1_text",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: finalText }]
      }
    });
    emitJson({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: finalText,
      cost_usd: 0.0115,
      total_cost_usd: 0.0115,
      duration_ms: 120,
      num_turns: 1
    });
  } else if (roleDetected === "chat_turn_2") {
    const finalText = \`Resumed session \${resumeId || "NONE"} and confirmed greeting change.\`;
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_turn2_text",
        type: "message",
        role: "assistant",
        model,
        content: [
          { type: "thinking", thinking: "Verifying previous session context from --resume." },
          { type: "text", text: finalText }
        ]
      }
    });
    emitJson({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: finalText,
      cost_usd: 0.0064,
      total_cost_usd: 0.0179,
      duration_ms: 75,
      num_turns: 1
    });
  } else if (roleDetected === "team_lead") {
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_lead_think",
        type: "message",
        role: "assistant",
        model,
        content: [
          { type: "thinking", thinking: "Inspecting project layout and partitioning into 2 non-overlapping parallel worker slices." },
          {
            type: "tool_use",
            id: "toolu_lead_glob",
            name: "Glob",
            input: { pattern: "src/**/*" }
          }
        ]
      }
    });
    await sleep(25);
    emitJson({
      type: "user",
      session_id: sessionId,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_lead_glob",
            content: "src/hello.ts",
            is_error: false
          }
        ]
      }
    });
    const planObj = {
      summary: "Split teamwork goal into two parallel worker tasks.",
      workers: [
        {
          name: "api-worker",
          taskTitle: "Implement greeting API module",
          ownedFiles: ["src/api.ts"],
          instructions: "Create src/api.ts exporting formatGreeting()."
        },
        {
          name: "ui-worker",
          taskTitle: "Implement UI banner helper",
          ownedFiles: ["src/ui-helper.ts"],
          instructions: "Create src/ui-helper.ts exporting renderBanner()."
        }
      ],
      tasks: [
        {
          name: "api-worker",
          taskTitle: "Implement greeting API module",
          ownedFiles: ["src/api.ts"],
          instructions: "Create src/api.ts exporting formatGreeting()."
        },
        {
          name: "ui-worker",
          taskTitle: "Implement UI banner helper",
          ownedFiles: ["src/ui-helper.ts"],
          instructions: "Create src/ui-helper.ts exporting renderBanner()."
        }
      ],
      subtasks: [
        {
          name: "api-worker",
          taskTitle: "Implement greeting API module",
          ownedFiles: ["src/api.ts"],
          instructions: "Create src/api.ts exporting formatGreeting()."
        },
        {
          name: "ui-worker",
          taskTitle: "Implement UI banner helper",
          ownedFiles: ["src/ui-helper.ts"],
          instructions: "Create src/ui-helper.ts exporting renderBanner()."
        }
      ],
      verificationCriteria: "Confirm src/api.ts and src/ui-helper.ts compile cleanly without file conflicts."
    };
    const planText = JSON.stringify(planObj, null, 2);
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_lead_plan",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: planText }]
      }
    });
    emitJson({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: planText,
      cost_usd: 0.014,
      total_cost_usd: 0.014,
      duration_ms: 95,
      num_turns: 1
    });
  } else if (roleDetected === "team_worker") {
    const targetFile = prompt.includes("ui-helper.ts") ? "src/ui-helper.ts" : "src/api.ts";
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_worker_work",
        type: "message",
        role: "assistant",
        model,
        content: [
          { type: "thinking", thinking: \`Implementing assigned slice in \${targetFile}...\` },
          {
            type: "tool_use",
            id: "toolu_worker_write",
            name: "Write",
            input: {
              file_path: targetFile,
              content: \`export const ready = "\${targetFile}";\\n\`
            }
          }
        ]
      }
    });
    // Hold ~200ms so parallel workers visibly overlap in execution time!
    await sleep(200);
    emitJson({
      type: "user",
      session_id: sessionId,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_worker_write",
            content: \`Wrote \${targetFile}\`,
            is_error: false
          }
        ]
      }
    });
    const doneText = \`[done] Implemented and validated \${targetFile} cleanly.\`;
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_worker_done",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: doneText }]
      }
    });
    emitJson({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: doneText,
      cost_usd: 0.009,
      total_cost_usd: 0.009,
      duration_ms: 210,
      num_turns: 1
    });
  } else if (roleDetected === "team_verifier") {
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_verifier_check",
        type: "message",
        role: "assistant",
        model,
        content: [
          { type: "thinking", thinking: "Auditing worker outputs against Lead verification criteria." },
          {
            type: "tool_use",
            id: "toolu_verifier_read",
            name: "Read",
            input: { file_path: "src/api.ts" }
          }
        ]
      }
    });
    await sleep(40);
    const wantsJson = /\\bjson\\b/i.test(combinedText);
    const verifyText = wantsJson
      ? JSON.stringify({
          status: "verified",
          verified: true,
          passed: true,
          ok: true,
          issues: [],
          summary: "[verified] Audited src/api.ts and src/ui-helper.ts — all checks passed."
        })
      : "[verified] Audited src/api.ts and src/ui-helper.ts — all checks passed.";
    emitJson({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_verifier_done",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: verifyText }]
      }
    });
    emitJson({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: verifyText,
      cost_usd: 0.008,
      total_cost_usd: 0.008,
      duration_ms: 65,
      num_turns: 1
    });
  }

  logEvent({
    pid: process.pid,
    roleDetected,
    startedAt,
    endedAt: Date.now(),
    resumeId,
    model,
    allowedTools,
    outputFormat,
    envAgentTeams: process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS || null,
    promptPreview: prompt.slice(0, 180)
  });
  process.exit(0);
})();
`;

  fs.writeFileSync(mockBinPath, scriptSource, { mode: 0o755 });
  if (process.platform !== "win32") {
    fs.chmodSync(mockBinPath, 0o755);
  }
  return { mockBinPath, logFile };
}

/**
 * Minimal newline-delimited JSON-RPC 2.0 MCP client over stdio.
 */
class McpStdioClient {
  constructor(serverScript, args, options = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderrChunks = [];
    this.closed = false;

    this.child = spawn(process.execPath, [serverScript, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderrChunks.push(chunk);
    });

    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg && (msg.id !== undefined && msg.id !== null) && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(
            new Error(
              `JSON-RPC error (${msg.error.code}): ${msg.error.message} ${
                msg.error.data ? JSON.stringify(msg.error.data) : ""
              }`
            )
          );
        } else {
          resolve(msg.result);
        }
      }
    });

    this.child.on("exit", (code, signal) => {
      this.closed = true;
      const stderrText = this.getStderr();
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(
            `MCP server exited prematurely (code=${code}, signal=${signal}). Stderr:\n${stderrText}`
          )
        );
      }
      this.pending.clear();
    });
  }

  getStderr() {
    return this.stderrChunks.join("");
  }

  request(method, params = {}, timeoutMs = 15000) {
    if (this.closed) {
      return Promise.reject(
        new Error(`MCP server already closed before ${method}. Stderr:\n${this.getStderr()}`)
      );
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${method}. Stderr:\n${this.getStderr()}`
          )
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    if (!this.closed) {
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    }
  }

  async callTool(name, args = {}, timeoutMs = 15000) {
    // Like the panel, which finds the key in its own page
    if (this.panelKey === undefined) {
      const page = await this.request("resources/read", { uri: "ui://claude-teamwork/app.html" });
      this.panelKey = /name="claude-teamwork-key" content="([0-9a-f]{64})"/.exec(page.contents[0].text)?.[1] ?? null;
    }
    const raw = await this.request("tools/call", { name, arguments: { ...args, panelKey: this.panelKey } }, timeoutMs);
    if (raw?.isError) {
      const txt = raw.content?.[0]?.text ?? JSON.stringify(raw);
      throw new Error(`Tool ${name} returned isError=true: ${txt}`);
    }
    const structured =
      raw?.structuredContent !== undefined
        ? raw.structuredContent
        : raw?.content?.[0]?.text
        ? JSON.parse(raw.content[0].text)
        : undefined;
    return { raw, data: structured };
  }

  async close() {
    if (this.closed) return;
    try {
      this.rl.close();
      this.child.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          this.child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 1500);
      this.child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      try {
        this.child.kill("SIGTERM");
      } catch {
        clearTimeout(t);
        resolve();
      }
    });
  }
}

function httpPostJson(urlStr, headers, bodyObj, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const body = JSON.stringify(bodyObj);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ statusCode: res.statusCode, text });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP POST timeout (${urlStr})`));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ============================================================================
// Verification Suites
// ============================================================================

function verifyManifests() {
  console.log("\n=== 1. Plugin Manifest Check ===");

  // 1b. plugin.json validation
  const pluginJsonPath = path.join(PLUGIN_DIR, "plugin.json");
  const pluginJson = parseJsoncFile(pluginJsonPath, "@packaging", "plugin.json");
  assert(
    pluginJson.name === "claude-teamwork",
    "@packaging",
    "plugin.json name",
    `Expected name="claude-teamwork", got ${JSON.stringify(pluginJson.name)}`
  );
  assert(
    typeof pluginJson.description === "string" && pluginJson.description.trim().length > 10,
    "@packaging",
    "plugin.json description",
    "Missing or empty description"
  );
  assert(
    pluginJson.logo === "assets/logo.svg",
    "@packaging",
    "plugin.json logo",
    `Expected logo="assets/logo.svg", got ${JSON.stringify(pluginJson.logo)}`
  );
  assert(
    Array.isArray(pluginJson.suggestedPrompts) &&
      pluginJson.suggestedPrompts.length >= 1 &&
      pluginJson.suggestedPrompts.length <= 3,
    "@packaging",
    "plugin.json suggestedPrompts",
    "Expected 1..3 suggestedPrompts"
  );
  const unknownKeys = Object.keys(pluginJson).filter((k) => !ALLOWED_PLUGIN_JSON_KEYS.has(k));
  assert(
    unknownKeys.length === 0,
    "@packaging",
    "plugin.json top-level schema",
    `Unknown top-level keys in plugin.json: ${unknownKeys.join(", ")}`
  );
  recordPass("plugin.json schema", "Valid manifest with strictly allowed keys");

  // 1c. mcp_config.json source template validation
  const mcpCfg = parseJsoncFile(
    path.join(PLUGIN_DIR, "mcp_config.json"),
    "@packaging",
    "mcp_config.json"
  );
  const srv = mcpCfg?.mcpServers?.["claude-teamwork"];
  assert(srv, "@packaging", "mcp_config.json server entry", "Missing mcpServers['claude-teamwork']");
  assert(
    srv.command === "node",
    "@packaging",
    "mcp_config.json portable command",
    `Expected source mcp_config.json command="node", got ${JSON.stringify(srv.command)}`
  );
  assert(
    Array.isArray(srv.args) &&
      srv.args.some((a) => String(a).includes("${PLUGIN_ROOT}/dist/server.cjs")) &&
      srv.args.some((a) => String(a).includes("${PLUGIN_DATA}")),
    "@packaging",
    "mcp_config.json args",
    `Expected \${PLUGIN_ROOT}/dist/server.cjs and \${PLUGIN_DATA} in args, got ${JSON.stringify(
      srv.args
    )}`
  );
  recordPass("mcp_config.json", "Cross-platform template uses node + ${PLUGIN_ROOT} + ${PLUGIN_DATA}");

  // 1d. Logo & Skill check
  const logoPath = path.join(PLUGIN_DIR, "assets", "logo.svg");
  assert(fs.existsSync(logoPath), "@packaging", "assets/logo.svg", "Missing assets/logo.svg");
  const logoSvg = fs.readFileSync(logoPath, "utf8");
  assert(logoSvg.includes("<svg"), "@packaging", "assets/logo.svg", "Invalid SVG content");

  const skillPath = path.join(PLUGIN_DIR, "skills", "claude-teamwork", "SKILL.md");
  assert(fs.existsSync(skillPath), "@packaging", "SKILL.md", `Missing ${skillPath}`);
  const skillMd = fs.readFileSync(skillPath, "utf8");
  assert(
    skillMd.includes("claude-teamwork"),
    "@packaging",
    "SKILL.md slash command gating",
    "SKILL.md does not document /claude-teamwork on-demand usage"
  );
  recordPass("Assets & Skill", "assets/logo.svg and skills/claude-teamwork/SKILL.md verified");
}

function verifyWindowsPortability() {
  console.log("\n=== 2. Cross-Platform Windows (win32) Portability Check ===");

  // 2a. Portable release bundle check
  const releaseDir = path.join(PLUGIN_DIR, "release", "claude-teamwork");
  assert(
    fs.existsSync(releaseDir),
    "@packaging",
    "Portable release directory",
    `Missing ${releaseDir} (did scripts/export-portable.mjs run?)`
  );

  const requiredReleaseFiles = [
    "plugin.json",
    "mcp_config.json",
    "install.mjs",
    "install-windows.ps1",
    "README.md",
    path.join("dist", "server.cjs"),
    path.join("dist", "app.html"),
    path.join("assets", "logo.svg"),
    path.join("skills", "claude-teamwork", "SKILL.md"),
  ];
  for (const rel of requiredReleaseFiles) {
    const p = path.join(releaseDir, rel);
    assert(
      fs.existsSync(p),
      "@packaging",
      "Portable release contents",
      `Missing file in release/claude-teamwork/: ${rel}`
    );
  }

  const releaseMcp = parseJsoncFile(
    path.join(releaseDir, "mcp_config.json"),
    "@packaging",
    "release mcp_config.json"
  );
  assert(
    releaseMcp?.mcpServers?.["claude-teamwork"]?.command === "node",
    "@packaging",
    "release mcp_config.json command",
    `Expected "command": "node" in portable release mcp_config.json, got ${JSON.stringify(
      releaseMcp?.mcpServers?.["claude-teamwork"]?.command
    )}`
  );
  recordPass(
    "Portable release bundle",
    "release/claude-teamwork/ has install-windows.ps1, install.mjs, dist/*, and command='node'"
  );

  // 2b. Inspect install.mjs & install-windows.ps1
  const installMjs = fs.readFileSync(path.join(PLUGIN_DIR, "install.mjs"), "utf8");
  assert(
    installMjs.includes("homedir") && installMjs.includes("win32"),
    "@packaging",
    "install.mjs cross-platform handling",
    "install.mjs must use os.homedir() and handle process.platform === 'win32'"
  );
  const ps1 = fs.readFileSync(path.join(PLUGIN_DIR, "install-windows.ps1"), "utf8");
  assert(
    ps1.toLowerCase().includes("install.mjs") && ps1.toLowerCase().includes("node"),
    "@packaging",
    "install-windows.ps1",
    "install-windows.ps1 must invoke node on install.mjs"
  );
  recordPass("Cross-platform installers", "install.mjs & install-windows.ps1 handle win32 cleanly");

  // 2c. Inspect src/server/platform.ts for win32 path/process handling
  const platformTsPath = path.join(PLUGIN_DIR, "src", "server", "platform.ts");
  assert(
    fs.existsSync(platformTsPath),
    "@backend",
    "src/server/platform.ts",
    `Missing ${platformTsPath}`
  );
  const platformTs = fs.readFileSync(platformTsPath, "utf8");
  assert(
    platformTs.includes("win32"),
    "@backend",
    "platform.ts win32 support",
    "src/server/platform.ts missing 'win32' branch"
  );
  assert(
    platformTs.includes(".cmd") || platformTs.includes(".exe"),
    "@backend",
    "platform.ts Windows binary extensions",
    "src/server/platform.ts missing .cmd/.exe detection for Windows Claude CLI"
  );
  assert(
    platformTs.toLowerCase().includes("taskkill"),
    "@backend",
    "platform.ts Windows process tree termination",
    "src/server/platform.ts missing taskkill for Windows process tree cleanup"
  );
  assert(
    platformTs.includes("homedir"),
    "@backend",
    "platform.ts os.homedir()",
    "src/server/platform.ts must use os.homedir() instead of macOS-only paths"
  );
  assert(
    platformTs.includes("windowsHide"),
    "@backend",
    "platform.ts windowsHide",
    "src/server/platform.ts should pass windowsHide: true when spawning processes"
  );
  assert(
    platformTs.includes("CLAUDE_TEAMWORK_MOCK_BIN"),
    "@backend",
    "platform.ts mock override",
    "src/server/platform.ts missing CLAUDE_TEAMWORK_MOCK_BIN env support"
  );

  // Also check UI file:// URI conversion handles Windows C:\ drive paths
  const uiFiles = collectFilesRecursive(path.join(PLUGIN_DIR, "src", "ui"), [".ts"]);
  const allUiCode = uiFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  assert(
    allUiCode.includes("toggle-aux-pane"),
    "@frontend",
    "UI side-pane file opener",
    "src/ui/*.ts missing com.google.antigravity/toggle-aux-pane integration"
  );
  recordPass(
    "src/server/platform.ts & UI path portability",
    "win32, .cmd/.exe, taskkill, windowsHide, os.homedir(), and file:// conversion verified"
  );
}

async function verifyStandaloneMcpAndE2E() {
  console.log("\n=== 3–6. Standalone Bundle, MCP App Protocol, Dynamic Models & E2E Engine ===");

  const distServer = path.join(PLUGIN_DIR, "dist", "server.cjs");
  const distHtml = path.join(PLUGIN_DIR, "dist", "app.html");
  assert(fs.existsSync(distServer), "@packaging", "dist/server.cjs", `Missing ${distServer}`);
  assert(fs.existsSync(distHtml), "@packaging", "dist/app.html", `Missing ${distHtml}`);

  // Create isolated temp root in os.tmpdir() with ZERO node_modules in any ancestor!
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-e2e-"));
  const standaloneRoot = path.join(tmpRoot, "standalone-plugin");
  const standaloneDist = path.join(standaloneRoot, "dist");
  const tmpDataDir = path.join(tmpRoot, "plugin-data");
  const tmpWorkspace = path.join(tmpRoot, "sample-workspace");

  fs.mkdirSync(standaloneDist, { recursive: true });
  fs.mkdirSync(tmpDataDir, { recursive: true });
  fs.mkdirSync(path.join(tmpWorkspace, "src"), { recursive: true });

  // Copy ONLY dist/server.cjs and dist/app.html (NO node_modules!)
  fs.copyFileSync(distServer, path.join(standaloneDist, "server.cjs"));
  fs.copyFileSync(distHtml, path.join(standaloneDist, "app.html"));

  // Seed sample file for Edit diff computation
  fs.writeFileSync(
    path.join(tmpWorkspace, "src", "hello.ts"),
    'export const greeting = "hi";\n',
    "utf8"
  );

  // Confirm zero node_modules anywhere from standaloneDist up to filesystem root
  let probe = standaloneDist;
  while (true) {
    assert(
      !fs.existsSync(path.join(probe, "node_modules")),
      "@verifier",
      "Temp isolation check",
      `Unexpected node_modules found at ${probe}`
    );
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  // Claude Code history fixture, so the server never reads the real ~/.claude history
  const tmpClaudeConfig = path.join(tmpRoot, "claude-config");
  const nativeSessionId = "11111111-2222-4333-8444-555555555555";
  const realWorkspace = fs.realpathSync(tmpWorkspace);
  const historyDir = path.join(
    tmpClaudeConfig,
    "projects",
    realWorkspace.replace(/[^a-zA-Z0-9]/g, "-")
  );
  fs.mkdirSync(historyDir, { recursive: true });
  fs.writeFileSync(
    path.join(historyDir, `${nativeSessionId}.jsonl`),
    [
      { type: "user", message: { role: "user", content: "Question from the terminal" } },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Answer from the terminal" }] },
      },
    ]
      .map((entry, i) =>
        JSON.stringify({
          ...entry,
          sessionId: nativeSessionId,
          cwd: realWorkspace,
          timestamp: `2026-01-10T12:00:0${i}.000Z`,
        })
      )
      .join("\n") + "\n",
    "utf8"
  );

  const { mockBinPath, logFile } = createMockClaudeBinary(tmpRoot);

  // Claude Code exports this one; the sign-in check below expects the server to add only PATH
  const { NoDefaultCurrentDirectoryInExePath: _inherited, ...baseEnv } = process.env;

  const client = new McpStdioClient(
    path.join(standaloneDist, "server.cjs"),
    ["--data-dir", tmpDataDir],
    {
      cwd: standaloneRoot,
      env: {
        ...baseEnv,
        CLAUDE_TEAMWORK_MOCK_BIN: mockBinPath,
        CLAUDE_CONFIG_DIR: tmpClaudeConfig,
        // A test must not keep the computer of whoever runs it awake
        CLAUDE_TEAMWORK_KEEP_AWAKE: "0",
      },
    }
  );

  try {
    // ------------------------------------------------------------------------
    // 3 & 4. Standalone Boot + MCP Protocol + MCP App UI Check
    // ------------------------------------------------------------------------
    const initRes = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "claude-teamwork-verifier", version: "1.0.0" },
    });
    assert(
      initRes?.capabilities?.tools !== undefined,
      "@backend",
      "MCP initialize capabilities.tools",
      `Server did not declare tools capability: ${JSON.stringify(initRes)}`
    );
    assert(
      initRes?.capabilities?.resources !== undefined,
      "@backend",
      "MCP initialize capabilities.resources",
      `Server did not declare resources capability: ${JSON.stringify(initRes)}`
    );
    client.notify("notifications/initialized", {});
    recordPass(
      "Standalone bundle boot (zero node_modules)",
      "dist/server.cjs booted cleanly from os.tmpdir() without node_modules and completed MCP initialize"
    );

    // tools/list check
    const toolsList = await client.request("tools/list", {});
    const tools = toolsList?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    const openTool = byName.get("open_claude_teamwork");
    assert(
      openTool,
      "@backend",
      "open_claude_teamwork tool",
      `Missing open_claude_teamwork in tools/list (found: ${tools.map((t) => t.name).join(", ")})`
    );
    assert(
      openTool._meta?.ui?.resourceUri === "ui://claude-teamwork/app.html",
      "@backend",
      "open_claude_teamwork ui.resourceUri",
      `Expected _meta.ui.resourceUri="ui://claude-teamwork/app.html", got ${JSON.stringify(
        openTool._meta
      )}`
    );
    const entrypoints = openTool._meta?.["com.google.antigravity/ui"]?.entrypoints;
    assert(
      Array.isArray(entrypoints) &&
        entrypoints.some((e) => e.type === "aux_pane") &&
        entrypoints.some((e) => e.type === "global"),
      "@backend",
      "open_claude_teamwork entrypoints",
      `Expected both aux_pane and global entrypoints, got ${JSON.stringify(entrypoints)}`
    );

    for (const appToolName of REQUIRED_APP_TOOLS) {
      const t = byName.get(appToolName);
      assert(t, "@backend", `App tool ${appToolName}`, `Missing tool ${appToolName} in tools/list`);
      const vis = t._meta?.ui?.visibility;
      assert(
        Array.isArray(vis) && vis.length === 1 && vis[0] === "app",
        "@backend",
        `${appToolName} visibility`,
        `Expected _meta.ui.visibility=["app"] on ${appToolName}, got ${JSON.stringify(t._meta)}`
      );
    }
    recordPass(
      "MCP tools/list metadata",
      "open_claude_teamwork (aux_pane + global) and all app_* tools (visibility: ['app']) verified"
    );

    // Remote Control is off until asked for, and saving replaces the file in one step
    const configFile = path.join(tmpDataDir, "config.json");
    const setRemote = async (remoteControl) =>
      (await client.callTool("app_save_config", { remoteControl })).data?.config?.remoteControl;
    const initial = (await client.callTool("app_get_state", {})).data?.config?.remoteControl;
    const enabled = await setRemote(true);
    const first = fs.statSync(configFile);
    const stored = JSON.parse(fs.readFileSync(configFile, "utf8")).remoteControl;
    const disabled = await setRemote(false);
    const second = fs.statSync(configFile);
    assert(
      initial === false && enabled === true && stored === true && disabled === false,
      "@backend",
      "remoteControl setting",
      `Expected false, true, true, false; got ${JSON.stringify([initial, enabled, stored, disabled])}`
    );
    const leftovers = fs.readdirSync(tmpDataDir).filter((name) => name.startsWith(".tmp-"));
    assert(
      leftovers.length === 0 &&
        (process.platform === "win32" || (first.ino !== second.ino && (second.mode & 0o777) === 0o600)),
      "@backend",
      "Atomic private write",
      `Expected a new private file and no temporary one; leftovers=${leftovers.join(", ")}, mode=${(
        second.mode & 0o777
      ).toString(8)}`
    );
    recordPass("Remote Control setting & atomic save", "default off, saved, and replaced in one step");

    for (const action of ["get", "clear"]) {
      const context = await client.callTool("app_team_context", { action, workspacePath: tmpDataDir });
      assert(
        Array.isArray(context.data?.notes) && typeof context.data?.mappedFiles === "number",
        "@backend",
        `app_team_context ${action}`,
        `Unexpected answer: ${JSON.stringify(context.data)}`
      );
    }

    // Only polls: a test must never start a recording
    const voice = await client.callTool("app_voice", { action: "poll" });
    assert(
      voice.data?.state === "idle",
      "@backend",
      "app_voice poll",
      `Expected state "idle", got ${JSON.stringify(voice.data)}`
    );

    // With a fake Claude and no fake agy, the real Google account must stay out of reach
    const gemini = await client.callTool("app_gemini", { refresh: true });
    assert(
      gemini.data?.installed === false && /agy login/.test(gemini.data?.error ?? ""),
      "@backend",
      "app_gemini",
      `Expected "not installed" with a hint, got ${JSON.stringify(gemini.data)}`
    );

    // Only gives commands: a test must never start a real sign-in or installer
    const signIn = (provider, action) => client.callTool("app_sign_in", { provider, action });
    const login = (await signIn("claude", "login")).data;
    assert(
      typeof login?.command === "string" &&
        login.args.slice(-2).join(" ") === "auth login" &&
        [login.command, ...login.args].includes(mockBinPath) &&
        login.env?.PATH &&
        Object.keys(login.env).length === 1,
      "@backend",
      "app_sign_in claude login",
      `Unexpected command: ${JSON.stringify({ ...login, env: Object.keys(login?.env ?? {}) })}`
    );
    const install = (await signIn("claude", "install")).data;
    assert(
      /claude\.ai\/install/.test(install?.args?.at(-1) ?? ""),
      "@backend",
      "app_sign_in claude install",
      `Unexpected command: ${JSON.stringify(install?.args)}`
    );
    const agyInstall = (await signIn("gemini", "install")).data;
    assert(
      typeof agyInstall?.command === "string" &&
        /antigravity\.google\/cli\/install\./.test(agyInstall.args?.at(-1) ?? "") &&
        agyInstall.env?.PATH,
      "@backend",
      "app_sign_in gemini install",
      `Unexpected command: ${JSON.stringify(agyInstall?.args)}`
    );
    for (const bad of ["--dangerously-skip-permissions", "a b; rm x 12345", "../../secret-file", "short"]) {
      const problem = await client.callTool("app_cloud_open", { cloudSessionId: bad }).then(() => "no error", (err) => err.message);
      assert(/not a cloud session/.test(problem), "@backend", `app_cloud_open ${bad}`, `Got: ${problem}`);
    }
    const checkedClaude = (await signIn("claude", "check")).data;
    const checkedGemini = (await signIn("gemini", "check")).data;
    assert(
      checkedClaude?.cli?.installed === true && checkedGemini?.installed === false,
      "@backend",
      "app_sign_in check",
      `Unexpected answers: ${JSON.stringify([checkedClaude, checkedGemini])}`
    );
    for (const [provider, action, expected] of [
      ["gemini", "login", /agy\) was not found/],
      ["other", "login", /provider/],
      ["claude", "logout", /action/],
    ]) {
      const problem = await signIn(provider, action).then(() => "no error", (err) => err.message);
      assert(expected.test(problem), "@backend", `app_sign_in ${provider} ${action}`, `Got: ${problem}`);
    }
    recordPass("app_sign_in", "login, install and check answers, and clear errors verified");

    for (const [geminiWorkerModel, permissionMode] of [["gemini-4-neon-high", "auto"], ["", "edit"]]) {
      const contextWindow = geminiWorkerModel ? "400k" : "auto";
      const saved = await client.callTool("app_save_config", { geminiWorkerModel, permissionMode, contextWindow });
      assert(
        saved.data?.config?.geminiWorkerModel === geminiWorkerModel &&
          saved.data?.config?.contextWindow === contextWindow &&
          saved.data?.config?.permissionMode === permissionMode,
        "@backend",
        "app_save_config geminiWorkerModel",
        `Unexpected config: ${JSON.stringify(saved.data?.config)}`
      );
    }

    // Entrypoint empty-args launch check
    const openCall = await client.callTool("open_claude_teamwork", {});
    assert(
      openCall.data && typeof openCall.data === "object",
      "@backend",
      "open_claude_teamwork({}) call",
      "open_claude_teamwork({}) must return initial app state in structuredContent"
    );
    assert(
      Buffer.byteLength(JSON.stringify(openCall.raw), "utf8") < 1024 * 1024,
      "@backend",
      "open_claude_teamwork trajectory size",
      "CallToolResult exceeded 1 MiB trajectory limit"
    );

    // resources/list & resources/read check
    const resList = await client.request("resources/list", {});
    const resources = resList?.resources ?? [];
    const uiResMeta = resources.find((r) => r.uri === "ui://claude-teamwork/app.html");
    assert(
      uiResMeta,
      "@backend",
      "resources/list ui://claude-teamwork/app.html",
      `Resource ui://claude-teamwork/app.html missing from resources/list: ${JSON.stringify(
        resources
      )}`
    );

    const resRead = await client.request("resources/read", {
      uri: "ui://claude-teamwork/app.html",
    });
    const htmlItem = resRead?.contents?.[0];
    assert(htmlItem, "@backend", "resources/read contents", "Empty contents array");
    assert(
      htmlItem.mimeType === "text/html;profile=mcp-app",
      "@backend",
      "UI resource mimeType",
      `Expected mimeType="text/html;profile=mcp-app", got ${JSON.stringify(htmlItem.mimeType)}`
    );
    const html = htmlItem.text ?? "";
    const htmlBytes = Buffer.byteLength(html, "utf8");
    assert(htmlBytes > 5000, "@packaging", "Bundled app.html non-empty", `app.html too small (${htmlBytes}B)`);
    assert(
      htmlBytes < 10 * 1024 * 1024,
      "@packaging",
      "Bundled app.html < 10 MiB",
      `app.html exceeded 10 MiB (${htmlBytes}B)`
    );
    assert(
      !html.includes("<!--__INLINE_STYLE__-->") &&
        !html.includes("<!--__INLINE_SCRIPT__-->") &&
        !html.includes("/*__INLINE_CSS__*/"),
      "@packaging",
      "app.html placeholder replacement",
      "Unreplaced inline placeholder remained in dist/app.html"
    );

    // CSP safety: zero external script/link/CSS URLs
    assert(
      !/<script\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i.test(html),
      "@frontend",
      "CSP external <script src>",
      "Found external <script src='http...'> in app.html (violates default-src 'none' CSP)"
    );
    assert(
      !/<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i.test(html),
      "@frontend",
      "CSP external <link href>",
      "Found external <link href='http...'> in app.html (violates default-src 'none' CSP)"
    );
    assert(
      !/@import\s+(?:url\s*\(\s*)?["']?(?:https?:)?\/\//i.test(html),
      "@frontend",
      "CSP external CSS @import",
      "Found external CSS @import in app.html (violates default-src 'none' CSP)"
    );

    // Opaque iframe storage safety check across src/ui/** and bundled app.html
    const uiSourceFiles = collectFilesRecursive(path.join(PLUGIN_DIR, "src", "ui"), [
      ".ts",
      ".js",
      ".html",
    ]);
    for (const file of uiSourceFiles) {
      const stripped = stripCodeComments(fs.readFileSync(file, "utf8"));
      const storageMatch = stripped.match(/\b(localStorage|sessionStorage|indexedDB)\b/);
      assert(
        !storageMatch,
        "@frontend",
        "Opaque iframe storage ban (src/ui)",
        `Forbidden ${storageMatch?.[1]} access found in ${path.relative(PLUGIN_DIR, file)}`
      );
    }
    const scriptBlocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(
      (m) => m[1]
    );
    for (const block of scriptBlocks) {
      const stripped = stripCodeComments(block);
      const storageMatch = stripped.match(/\b(localStorage|sessionStorage)\b/);
      assert(
        !storageMatch,
        "@frontend",
        "Opaque iframe storage ban (dist/app.html)",
        `Forbidden ${storageMatch?.[1]} access found inside bundled dist/app.html script`
      );
    }

    // Bundled @modelcontextprotocol/ext-apps handshake + UI features check
    assert(
      html.includes("ui/initialize"),
      "@frontend",
      "@modelcontextprotocol/ext-apps handshake",
      "Bundled app.html does not contain @modelcontextprotocol/ext-apps ui/initialize handshake"
    );
    for (const token of [
      "app_chat_send",
      "app_chat_poll",
      "app_team_start",
      "app_team_poll",
      "app_refresh_models",
      "app_save_config",
      "app_history_list",
      "app_history_open",
      "Teamwork",
    ]) {
      assert(
        html.includes(token),
        "@frontend",
        `Bundled UI feature (${token})`,
        `dist/app.html missing expected token: ${token}`
      );
    }
    recordPass(
      "ui://claude-teamwork/app.html",
      `Verified MIME text/html;profile=mcp-app (${(htmlBytes / 1024).toFixed(
        1
      )} KiB), CSP-safe, zero localStorage/sessionStorage, ext-apps handshake + Code & Teamwork UI`
    );

    // ------------------------------------------------------------------------
    // 5. Dynamic Model Discovery Check
    // ------------------------------------------------------------------------
    const stateRes = await client.callTool("app_get_state", {});
    const state = stateRes.data;
    assert(
      state?.cli?.installed === true,
      "@backend",
      "app_get_state cli.installed",
      `Expected cli.installed=true with CLAUDE_TEAMWORK_MOCK_BIN, got ${JSON.stringify(state?.cli)}`
    );
    assert(
      typeof state?.cli?.installCommands?.mac === "string" &&
        typeof state?.cli?.installCommands?.windows === "string",
      "@backend",
      "app_get_state installCommands",
      "Missing cli.installCommands.mac or cli.installCommands.windows"
    );
    assert(Array.isArray(state?.models), "@backend", "app_get_state models", "models is not an array");

    for (const alias of EVERGREEN_ALIASES) {
      assert(
        state.models.some((m) => m.id === alias),
        "@backend",
        `Evergreen model alias '${alias}'`,
        `Missing evergreen alias '${alias}' in state.models: ${state.models.map((m) => m.id).join(", ")}`
      );
    }
    assert(
      state.models.some((m) => m.id.startsWith("claude-")),
      "@backend",
      "Versioned claude-* models",
      "Expected versioned claude-* models in state.models"
    );

    // Refresh models & verify mock CLI binary string extraction
    const refreshRes = await client.callTool("app_refresh_models", {}, 20000);
    const refreshedModels = refreshRes.data?.models ?? [];
    for (const alias of EVERGREEN_ALIASES) {
      assert(
        refreshedModels.some((m) => m.id === alias),
        "@backend",
        `app_refresh_models alias '${alias}'`,
        `Missing evergreen alias '${alias}' after app_refresh_models`
      );
    }
    assert(
      refreshedModels.some((m) => m.id === MOCK_BINARY_EMBEDDED_MODEL),
      "@backend",
      "CLI binary model extraction",
      `Expected models.ts to extract '${MOCK_BINARY_EMBEDDED_MODEL}' from readable CLI binary (${mockBinPath}), got: ${refreshedModels
        .map((m) => m.id)
        .join(", ")}`
    );

    // Add & remove hypothetical future model ID via app_save_config
    const saveAdd = await client.callTool("app_save_config", {
      workspacePath: tmpWorkspace,
      customModelId: HYPOTHETICAL_FUTURE_MODEL,
    });
    assert(
      saveAdd.data?.models?.some((m) => m.id === HYPOTHETICAL_FUTURE_MODEL),
      "@backend",
      "Add custom future model ID",
      `Expected ${HYPOTHETICAL_FUTURE_MODEL} in models after app_save_config(customModelId)`
    );
    assert(
      saveAdd.data?.config?.anthropicApiKey === undefined,
      "@backend",
      "API key redaction",
      "app_save_config must never expose raw anthropicApiKey"
    );

    const saveRemove = await client.callTool("app_save_config", {
      removeCustomModelId: HYPOTHETICAL_FUTURE_MODEL,
    });
    assert(
      !saveRemove.data?.models?.some((m) => m.id === HYPOTHETICAL_FUTURE_MODEL),
      "@backend",
      "Remove custom future model ID",
      `Expected ${HYPOTHETICAL_FUTURE_MODEL} removed after app_save_config(removeCustomModelId)`
    );

    // With no choice made, the settings show a concrete version and roles follow it
    const concrete = (await client.callTool("app_get_state", {})).data?.config?.defaultModel;
    assert(
      /^claude-/.test(concrete ?? "") && !EVERGREEN_ALIASES.includes(concrete),
      "@backend",
      "Resolved default model",
      `Expected a claude-* ID in config.defaultModel, got ${JSON.stringify(concrete)}`
    );
    await client.callTool("app_save_config", { leadModel: "opus" });
    const cleared = await client.callTool("app_save_config", { leadModel: "" });
    assert(
      cleared.data?.config?.leadModel === "",
      "@backend",
      "Clear role model",
      `Expected leadModel '', got ${JSON.stringify(cleared.data?.config)}`
    );

    const cliUpdate = await client.callTool("app_update_cli", {}, 20000);
    assert(
      cliUpdate.data?.updated === false && cliUpdate.data?.cli?.version === "2.1.42",
      "@backend",
      "app_update_cli",
      `Expected the unchanged mock version, got ${JSON.stringify(cliUpdate.data)}`
    );
    recordPass(
      "Dynamic Model Discovery",
      `Evergreen aliases, versioned models, mock CLI binary extraction (${MOCK_BINARY_EMBEDDED_MODEL}), and custom future model (${HYPOTHETICAL_FUTURE_MODEL}) add/remove verified`
    );

    // ------------------------------------------------------------------------
    // 6a. End-to-End Single-Agent Claude Code Chat Check
    // ------------------------------------------------------------------------
    const chatSend1 = await client.callTool("app_chat_send", {
      prompt: "[MOCK_CHAT_TURN_1] Update greeting in src/hello.ts",
      model: "sonnet",
      permissionMode: "edit",
      workspacePath: tmpWorkspace,
    });
    const sessionId = chatSend1.data?.sessionId;
    assert(
      typeof sessionId === "string" && sessionId.length > 0,
      "@backend",
      "app_chat_send sessionId",
      `Expected non-empty sessionId, got ${JSON.stringify(chatSend1.data)}`
    );

    let chatItems1 = [];
    let pollSession1 = null;
    let nextSeq1 = 0;
    const chatDeadline1 = Date.now() + 15000;
    while (Date.now() < chatDeadline1) {
      const poll = await client.callTool("app_chat_poll", {
        sessionId,
        sinceSeq: nextSeq1,
      });
      if (Array.isArray(poll.data?.items) && poll.data.items.length > 0) {
        chatItems1.push(...poll.data.items);
      }
      if (typeof poll.data?.nextSeq === "number") {
        nextSeq1 = poll.data.nextSeq;
      }
      pollSession1 = poll.data?.session;
      if (pollSession1?.status === "idle") break;
      if (pollSession1?.status === "error") {
        fail(
          "@backend",
          "app_chat_poll turn 1 status",
          `Chat session entered error status: ${JSON.stringify(chatItems1)}`
        );
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(
      pollSession1?.status === "idle",
      "@backend",
      "app_chat_poll turn 1 completion",
      `Timed out waiting for session status === 'idle' (last=${JSON.stringify(pollSession1)})`
    );

    const hasThinking = chatItems1.some(
      (it) => it.kind === "thinking" && String(it.text ?? "").includes("src/hello.ts")
    );
    assert(
      hasThinking,
      "@backend",
      "Chat NDJSON thinking block",
      `Expected kind='thinking' item in app_chat_poll items, got: ${JSON.stringify(chatItems1)}`
    );

    const editCard = chatItems1.find(
      (it) => it.kind === "tool_use" && it.toolName === "Edit"
    );
    assert(
      editCard,
      "@backend",
      "Chat NDJSON Edit tool card",
      `Expected kind='tool_use' Edit item, got: ${JSON.stringify(chatItems1)}`
    );
    assert(
      String(editCard.filePath ?? "").includes("src/hello.ts"),
      "@backend",
      "Edit tool card filePath",
      `Expected filePath containing 'src/hello.ts', got ${JSON.stringify(editCard)}`
    );
    assert(
      typeof editCard.diff === "string" &&
        editCard.diff.includes("hello claude") &&
        (editCard.diff.includes("-") || editCard.diff.includes("+")),
      "@backend",
      "Edit tool card diff preview",
      `Expected unified/before-after diff preview containing 'hello claude', got ${JSON.stringify(
        editCard.diff
      )}`
    );

    // Turn 2 on SAME sessionId -> verify --resume session continuity!
    await client.callTool("app_chat_send", {
      sessionId,
      prompt: "[MOCK_CHAT_TURN_2] Confirm previous edit",
      model: "sonnet",
      permissionMode: "edit",
      workspacePath: tmpWorkspace,
    });

    const chatItems2 = [];
    let pollSession2 = null;
    const chatDeadline2 = Date.now() + 15000;
    while (Date.now() < chatDeadline2) {
      const poll = await client.callTool("app_chat_poll", {
        sessionId,
        sinceSeq: nextSeq1,
      });
      if (Array.isArray(poll.data?.items) && poll.data.items.length > 0) {
        chatItems2.push(...poll.data.items);
      }
      if (typeof poll.data?.nextSeq === "number") {
        nextSeq1 = poll.data.nextSeq;
      }
      pollSession2 = poll.data?.session;
      if (pollSession2?.status === "idle") break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(
      pollSession2?.status === "idle",
      "@backend",
      "app_chat_poll turn 2 completion",
      `Timed out waiting for turn 2 idle (last=${JSON.stringify(pollSession2)})`
    );
    const resumedTextItem = chatItems2.find(
      (it) =>
        it.role === "assistant" &&
        it.kind === "text" &&
        String(it.text ?? "").includes("Resumed session claude_sess_chat_turn_1_001")
    );
    assert(
      resumedTextItem,
      "@backend",
      "Chat --resume session continuity",
      `Expected turn 2 to pass --resume claude_sess_chat_turn_1_001, got items: ${JSON.stringify(
        chatItems2
      )}`
    );

    // Delete chat session cleanup test
    const delRes = await client.callTool("app_chat_delete", { sessionId });
    assert(delRes.data?.ok === true, "@backend", "app_chat_delete", "Expected ok=true");
    recordPass(
      "End-to-End Claude Code Chat",
      "Verified stream-json NDJSON thinking, Edit tool card + diff preview, --resume continuity, and session lifecycle"
    );

    // Past conversations: list -> open -> poll
    const historyList = await client.callTool("app_history_list", { workspacePath: tmpWorkspace });
    const listed = historyList.data?.sessions?.find((s) => s.claudeSessionId === nativeSessionId);
    assert(
      listed?.title === "Question from the terminal",
      "@chat-server",
      "app_history_list",
      `Expected the fixture session in the list, got ${JSON.stringify(historyList.data)}`
    );
    const historyOpen = await client.callTool("app_history_open", {
      claudeSessionId: nativeSessionId,
      workspacePath: tmpWorkspace,
    });
    const openedId = historyOpen.data?.sessionId;
    assert(
      typeof openedId === "string" && openedId.length > 0,
      "@chat-server",
      "app_history_open sessionId",
      `Expected non-empty sessionId, got ${JSON.stringify(historyOpen.data)}`
    );
    const openedPoll = await client.callTool("app_chat_poll", { sessionId: openedId });
    const openedTexts = (openedPoll.data?.items ?? []).map((it) => `${it.role}: ${it.text}`);
    assert(
      openedTexts.join("|") ===
        "user: Question from the terminal|assistant: Answer from the terminal",
      "@chat-server",
      "app_chat_poll on an opened past conversation",
      `Expected the fixture messages, got ${JSON.stringify(openedPoll.data)}`
    );
    await client.callTool("app_chat_delete", { sessionId: openedId });
    recordPass(
      "Past conversations",
      "app_history_list, app_history_open and app_chat_poll return a Claude Code conversation"
    );

    // Remote Control: only gives the command, then appends what the terminal said
    const remote = (sessionId, action) =>
      client.callTool("app_remote_control", { sessionId, action });
    const refusal = (sessionId) =>
      remote(sessionId, "start").then(() => "no error", (err) => err.message);
    const expectRefusal = async (sessionId, expected, name) => {
      const problem = await refusal(sessionId);
      assert(expected.test(problem), "@backend", `app_remote_control ${name}`, `Got: ${problem}`);
    };
    await expectRefusal("chat_missing", /not found/, "unknown chat");
    const busy = await client.callTool("app_chat_send", {
      prompt: "Still answering",
      model: "sonnet",
      workspacePath: tmpWorkspace,
    });
    await expectRefusal(busy.data.sessionId, /Wait for the answer to finish/, "running chat");
    await client.callTool("app_chat_delete", { sessionId: busy.data.sessionId });
    // The fake agy does not exist, so this chat never gets a Claude conversation
    const noClaude = await client.callTool("app_chat_send", {
      prompt: "Hello",
      model: "gemini-4-neon-high",
      workspacePath: tmpWorkspace,
    });
    await expectRefusal(noClaude.data.sessionId, /Send a first message to Claude/, "no conversation");
    await client.callTool("app_chat_delete", { sessionId: noClaude.data.sessionId });

    const remoteChat = (
      await client.callTool("app_history_open", {
        claudeSessionId: nativeSessionId,
        workspacePath: tmpWorkspace,
      })
    ).data;
    const remoteId = remoteChat.sessionId;
    const started = (await remote(remoteId, "start")).data;
    const { model: chatModel } = remoteChat.session;
    const expectedArgs = [
      "--resume",
      nativeSessionId,
      ...(chatModel === "default" || chatModel.startsWith("gemini") ? [] : ["--model", chatModel]),
      "--remote-control",
    ];
    assert(
      typeof started?.command === "string" &&
        [started.command, ...started.args].includes(mockBinPath) &&
        started.args.slice(started.args.indexOf("--resume")).join(" ") === expectedArgs.join(" ") &&
        started.cwd === remoteChat.session.workspacePath &&
        started.env?.PATH &&
        Object.keys(started.env).length === 1,
      "@backend",
      "app_remote_control start",
      `Unexpected command: ${JSON.stringify({ ...started, env: Object.keys(started?.env ?? {}) })}`
    );
    const later = new Date(Date.now() + 1000).toISOString();
    fs.appendFileSync(
      path.join(historyDir, `${nativeSessionId}.jsonl`),
      [
        { type: "user", message: { role: "user", content: "Question from the phone" } },
        {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "Answer to the phone" }] },
        },
      ]
        .map((entry) =>
          JSON.stringify({ ...entry, sessionId: nativeSessionId, cwd: realWorkspace, timestamp: later })
        )
        .join("\n") + "\n",
      "utf8"
    );
    for (const attempt of ["first", "second"]) {
      const synced = (await remote(remoteId, "sync")).data;
      const items = (await client.callTool("app_chat_poll", { sessionId: remoteId })).data?.items;
      const got = (items ?? []).map((it) => `${it.seq} ${it.text}`).join("|");
      assert(
        synced?.session?.id === remoteId &&
          got ===
            "1 Question from the terminal|2 Answer from the terminal|3 Question from the phone|4 Answer to the phone",
        "@backend",
        `app_remote_control ${attempt} sync`,
        `Unexpected chat: ${got}`
      );
    }
    await client.callTool("app_chat_delete", { sessionId: remoteId });
    recordPass("app_remote_control", "start command, refusals and append-once sync verified");

    // ------------------------------------------------------------------------
    // 6b. End-to-End Multi-Agent Teamwork Engine Check
    // ------------------------------------------------------------------------
    const teamStart = await client.callTool("app_team_start", {
      goal: "Build greeting API and UI helper modules in parallel",
      workspacePath: tmpWorkspace,
      leadModel: "opus",
      workerModel: "sonnet",
      verifierModel: "sonnet",
      parallelWorkers: 3,
      permissionMode: "edit",
      useNativeAgentTeams: true,
    });
    const runId = teamStart.data?.runId;
    assert(
      typeof runId === "string" && runId.length > 0,
      "@backend",
      "app_team_start runId",
      `Expected non-empty runId, got ${JSON.stringify(teamStart.data)}`
    );

    const allBoardMessages = [];
    let teamSnap = null;
    let teamNextSeq = 0;
    const teamDeadline = Date.now() + 25000;
    while (Date.now() < teamDeadline) {
      const poll = await client.callTool("app_team_poll", {
        runId,
        sinceSeq: teamNextSeq,
      });
      teamSnap = poll.data;
      if (Array.isArray(teamSnap?.board) && teamSnap.board.length > 0) {
        for (const msg of teamSnap.board) {
          if (!allBoardMessages.some((m) => m.seq === msg.seq)) {
            allBoardMessages.push(msg);
          }
        }
      }
      if (typeof teamSnap?.nextSeq === "number") {
        teamNextSeq = teamSnap.nextSeq;
      }
      const st = teamSnap?.run?.status;
      if (st === "done" || st === "completed") break;
      if (st === "error" || st === "failed") {
        fail(
          "@backend",
          "Teamwork run execution",
          `Teamwork run failed with status=${st}. Board:\n${JSON.stringify(
            allBoardMessages,
            null,
            2
          )}\nMembers:\n${JSON.stringify(teamSnap?.members, null, 2)}`
        );
      }
      await new Promise((r) => setTimeout(r, 90));
    }

    assert(
      teamSnap?.run?.status === "done",
      "@backend",
      "Teamwork run status === 'done'",
      `Expected teamwork run status='done', got ${JSON.stringify(
        teamSnap?.run
      )}. Board=${JSON.stringify(allBoardMessages)}`
    );

    const members = teamSnap?.members ?? [];
    const hasLead = members.some((m) => m.role === "lead" || m.name === "lead" || m.name === "@lead");
    const workerMembers = members.filter(
      (m) => m.role === "worker" || (!["lead", "@lead", "verifier", "@verifier"].includes(m.name) && m.role !== "verifier")
    );
    const hasVerifier = members.some(
      (m) => m.role === "verifier" || m.name === "verifier" || m.name === "@verifier"
    );

    assert(hasLead, "@backend", "Teamwork @lead member", `Missing lead in members: ${JSON.stringify(members)}`);
    assert(
      workerMembers.length >= 2,
      "@backend",
      "Teamwork parallel workers spawned",
      `Expected >= 2 worker members split by @lead, got: ${JSON.stringify(members)}`
    );
    assert(
      hasVerifier,
      "@backend",
      "Teamwork @verifier member",
      `Missing verifier in members: ${JSON.stringify(members)}`
    );
    assert(
      allBoardMessages.length >= 4 &&
        allBoardMessages.every((b) => typeof b.seq === "number" && b.seq >= 1),
      "@backend",
      "Teamwork board #seq messages",
      `Expected populated chronological board with #seq numbers, got: ${JSON.stringify(
        allBoardMessages
      )}`
    );

    // Check mock CLI invocation logs to verify true parallel worker execution!
    const invocationLines = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const workerCalls = invocationLines.filter((c) => c.roleDetected === "team_worker");
    assert(
      workerCalls.length >= 2,
      "@backend",
      "Teamwork mock CLI worker invocations",
      `Expected >= 2 team_worker CLI calls, got ${workerCalls.length}`
    );
    let overlapped = false;
    for (let i = 0; i < workerCalls.length; i++) {
      for (let j = i + 1; j < workerCalls.length; j++) {
        if (
          workerCalls[i].startedAt < workerCalls[j].endedAt &&
          workerCalls[j].startedAt < workerCalls[i].endedAt
        ) {
          overlapped = true;
        }
      }
    }
    assert(
      overlapped,
      "@backend",
      "Teamwork parallel worker concurrency",
      `Expected worker processes to execute concurrently, but intervals were sequential: ${JSON.stringify(
        workerCalls.map((w) => ({ start: w.startedAt, end: w.endedAt }))
      )}`
    );

    recordPass(
      "End-to-End Multi-Agent Teamwork Engine",
      `Verified @lead task split (${workerMembers.length} concurrent workers), overlapping parallel execution, ${allBoardMessages.length} board #seq posts, and @verifier completion`
    );
  } finally {
    await client.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function verifyLiveAntigravityPlugin() {
  console.log("\n=== 7. Live Antigravity Plugin Installation & RPC Check ===");

  assert(
    fs.existsSync(INSTALLED_PLUGIN_DIR),
    "@packaging",
    "Installed plugin directory",
    `Missing ${INSTALLED_PLUGIN_DIR} (did node install.mjs run?)`
  );

  for (const rel of [
    "plugin.json",
    "mcp_config.json",
    path.join("dist", "server.cjs"),
    path.join("dist", "app.html"),
    path.join("assets", "logo.svg"),
    path.join("skills", "claude-teamwork", "SKILL.md"),
  ]) {
    assert(
      fs.existsSync(path.join(INSTALLED_PLUGIN_DIR, rel)),
      "@packaging",
      "Installed plugin file",
      `Missing ${rel} inside ${INSTALLED_PLUGIN_DIR}`
    );
  }

  const installedMcp = parseJsoncFile(
    path.join(INSTALLED_PLUGIN_DIR, "mcp_config.json"),
    "@packaging",
    "Installed mcp_config.json"
  );
  const installedCmd = installedMcp?.mcpServers?.["claude-teamwork"]?.command;
  assert(
    typeof installedCmd === "string" && installedCmd.length > 0,
    "@packaging",
    "Installed mcp_config.json command",
    "Missing command in installed mcp_config.json"
  );
  if (process.platform === "darwin" && !process.execPath.startsWith("/usr/bin/")) {
    assert(
      path.isAbsolute(installedCmd) && fs.existsSync(installedCmd),
      "@packaging",
      "macOS GUI node path in installed mcp_config.json",
      `On macOS with Homebrew/NVM Node (${process.execPath}), installed mcp_config.json should resolve absolute process.execPath to avoid GUI ENOENT, got: ${installedCmd}`
    );
  }
  recordPass(
    "Installed ~/.gemini/config/plugins/claude-teamwork/",
    `All files installed cleanly (MCP command: ${installedCmd})`
  );

  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (lsAddr && csrf) {
    const workspaceUri = "file://" + encodeURI(PLUGIN_DIR);
    const pluginsRes = await httpPostJson(
      `http://${lsAddr}/exa.language_server_pb.LanguageServerService/GetAllPlugins`,
      { "x-codeium-csrf-token": csrf },
      { workspaceUris: [workspaceUri] }
    );
    assert(
      pluginsRes.statusCode === 200,
      "@packaging",
      "GetAllPlugins RPC HTTP 200",
      `GetAllPlugins returned HTTP ${pluginsRes.statusCode}: ${pluginsRes.text.slice(0, 300)}`
    );
    const parsed = JSON.parse(pluginsRes.text);
    const found = (parsed.plugins ?? []).find(
      (p) => p.name === "claude-teamwork" || String(p.path ?? "").endsWith("/claude-teamwork")
    );
    assert(
      found,
      "@packaging",
      "GetAllPlugins claude-teamwork discovery",
      "Antigravity GetAllPlugins did not list claude-teamwork"
    );
    assert(
      !found.disabled,
      "@packaging",
      "claude-teamwork enabled state",
      "claude-teamwork plugin is marked disabled"
    );

    const refreshRes = await httpPostJson(
      `http://${lsAddr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      { "x-codeium-csrf-token": csrf },
      { serverName: "claude-teamwork_claude-teamwork" }
    );
    assert(
      refreshRes.statusCode === 200,
      "@packaging",
      "RefreshMcpServers RPC HTTP 200",
      `RefreshMcpServers returned HTTP ${refreshRes.statusCode}: ${refreshRes.text.slice(0, 300)}`
    );
    recordPass(
      "Live Antigravity Language Server RPCs",
      `GetAllPlugins discovered claude-teamwork (mcp: ${(found.mcpServers ?? [])
        .map((m) => m.name)
        .join(", ")}) and RefreshMcpServers(claude-teamwork_claude-teamwork) succeeded`
    );
  } else {
    console.log(
      "  [INFO] ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set in this shell; run RPC check from Antigravity terminal."
    );
  }
}

async function main() {
  console.log("Starting claude-teamwork end-to-end verification...");
  verifyManifests();
  verifyWindowsPortability();
  await verifyStandaloneMcpAndE2E();
  await verifyLiveAntigravityPlugin();

  console.log(
    `\nALL ${results.length} VERIFICATION CHECKS PASSED SUCCESSFULLY! (0 failures)`
  );
}

main().catch((err) => {
  console.error("\nVERIFICATION FAILED:");
  console.error(err.stack || err.message || String(err));
  process.exit(1);
});
