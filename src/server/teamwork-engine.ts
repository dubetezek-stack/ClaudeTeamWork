import { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { summarizeToolCall } from "./chat-runner";
import {
  INSTALL_COMMANDS,
  isWindows,
  killProcessTree,
  locateClaudeBinary,
  resolveValidWorkingDirectory,
  spawnClaudeProcess,
} from "./platform";
import {
  allowedToolsForMode,
  type PermissionMode,
  type TeamBoardKind,
  type TeamBoardPost,
  type TeamMember,
  type TeamRunRecord,
  type TeamRunStatus,
  type TeamRunSummary,
} from "./types";

export interface PlannedWorkerSpec {
  name: string;
  taskTitle: string;
  ownedFiles: string[];
  instructions: string;
}

export interface ParsedLeadPlan {
  workers: PlannedWorkerSpec[];
  verificationCriteria: string;
  leadNotes?: string;
}

const RESERVED_NAMES = new Set(["lead", "verifier", "all", "user", "coordinator"]);

function sanitizeWorkerName(raw: string, index: number, used: Set<string>): string {
  let slug = raw
    .replace(/^@+/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 22);

  if (!slug || RESERVED_NAMES.has(slug)) {
    slug = `worker-${index + 1}`;
  }
  let candidate = slug;
  let suffix = 2;
  while (used.has(candidate) || RESERVED_NAMES.has(candidate)) {
    candidate = `${slug.slice(0, 19)}-${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Extracts a JSON object or array from Lead's output, handling raw JSON,
 * ```json ... ``` markdown fences, or surrounding explanatory prose.
 */
function extractJsonSubstring(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Direct parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Markdown code fence ```json ... ``` or ``` ... ```
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(trimmed)) !== null) {
    const body = m[1].trim();
    try {
      return JSON.parse(body);
    } catch {
      // keep trying other fences
    }
  }

  // 3. Balanced brace/bracket scan
  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  if (firstObj !== -1 && lastObj > firstObj) {
    try {
      return JSON.parse(trimmed.slice(firstObj, lastObj + 1));
    } catch {
      // continue
    }
  }

  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");
  if (firstArr !== -1 && lastArr > firstArr) {
    try {
      return JSON.parse(trimmed.slice(firstArr, lastArr + 1));
    } catch {
      // continue
    }
  }

  return null;
}

/**
 * Parses Lead's JSON plan into 1..maxWorkers validated worker assignments,
 * with safe fallback splitting if the model outputs unstructured prose.
 */
export function parseLeadPlan(
  rawText: string,
  maxWorkers: number,
  goal: string
): ParsedLeadPlan {
  const parsed = extractJsonSubstring(rawText);
  const usedNames = new Set<string>();
  const clampedMax = Math.max(2, Math.min(6, maxWorkers || 3));

  let rawWorkers: unknown[] = [];
  let verificationCriteria =
    "Verify all worker deliverables match their briefs, owned file boundaries are respected, and there are no syntax or runtime errors.";
  let leadNotes: string | undefined;

  if (Array.isArray(parsed)) {
    rawWorkers = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.workers)) rawWorkers = obj.workers;
    else if (Array.isArray(obj.tasks)) rawWorkers = obj.tasks;
    else if (Array.isArray(obj.subtasks)) rawWorkers = obj.subtasks;
    else if (Array.isArray(obj.members)) rawWorkers = obj.members;

    const vc =
      obj.verificationCriteria ?? obj.verification ?? obj.verify ?? obj.criteria;
    if (typeof vc === "string" && vc.trim()) {
      verificationCriteria = vc.trim();
    } else if (Array.isArray(vc)) {
      verificationCriteria = vc.map(String).join("; ");
    }

    if (typeof obj.summary === "string" && obj.summary.trim()) {
      leadNotes = obj.summary.trim();
    }
  }

  const workers: PlannedWorkerSpec[] = [];
  for (let i = 0; i < rawWorkers.length && workers.length < clampedMax; i++) {
    const item = rawWorkers[i];
    if (!item || typeof item !== "object") continue;
    const w = item as Record<string, unknown>;

    const rawName =
      typeof w.name === "string"
        ? w.name
        : typeof w.id === "string"
          ? w.id
          : `worker-${i + 1}`;
    const name = sanitizeWorkerName(rawName, i, usedNames);

    const taskTitle =
      (typeof w.taskTitle === "string" && w.taskTitle.trim()) ||
      (typeof w.title === "string" && w.title.trim()) ||
      (typeof w.task === "string" && w.task.trim()) ||
      `Subtask ${i + 1}`;

    const rawFiles = w.ownedFiles ?? w.files ?? w.paths;
    const ownedFiles = Array.isArray(rawFiles)
      ? rawFiles
          .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
          .map((f) => f.trim())
      : typeof rawFiles === "string" && rawFiles.trim()
        ? rawFiles
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

    const instructions =
      (typeof w.instructions === "string" && w.instructions.trim()) ||
      (typeof w.brief === "string" && w.brief.trim()) ||
      (typeof w.prompt === "string" && w.prompt.trim()) ||
      (typeof w.description === "string" && w.description.trim()) ||
      taskTitle;

    workers.push({
      name,
      taskTitle,
      ownedFiles,
      instructions,
    });
  }

  if (workers.length === 0) {
    // Graceful fallback 2-worker split if Lead answered in plain prose without JSON
    workers.push(
      {
        name: sanitizeWorkerName("worker-1", 0, usedNames),
        taskTitle: "Core implementation & logic",
        ownedFiles: [],
        instructions: `Execute the primary implementation slice for goal: ${goal}\n\nLead context:\n${rawText.slice(0, 1500)}`,
      },
      {
        name: sanitizeWorkerName("worker-2", 1, usedNames),
        taskTitle: "Edge cases, integration & polish",
        ownedFiles: [],
        instructions: `Inspect and complete supporting integration, edge cases, and documentation/tests for goal: ${goal}\n\nLead context:\n${rawText.slice(0, 1500)}`,
      }
    );
  }

  return { workers, verificationCriteria, leadNotes };
}

export interface StartTeamInput {
  goal: string;
  workspacePath?: string;
  leadModel?: string;
  workerModel?: string;
  verifierModel?: string;
  maxWorkers?: number;
  permissionMode?: PermissionMode;
  useNativeAgentTeams?: boolean;
}

interface InternalRunState {
  record: TeamRunRecord;
  instructionsByMember: Map<string, string>;
  activeProcs: Map<string, ChildProcess>;
  stoppedMembers: Set<string>;
  cancelled: boolean;
}

export class TeamworkEngine {
  private readonly runsFilePath: string;
  private runs = new Map<string, InternalRunState>();

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.runsFilePath = path.join(dataDir, "team-runs.json");
    this.loadRuns();
  }

  private loadRuns(): void {
    try {
      if (!fs.existsSync(this.runsFilePath)) return;
      const raw = fs.readFileSync(this.runsFilePath, "utf8");
      const parsed = JSON.parse(raw) as TeamRunRecord[];
      if (!Array.isArray(parsed)) return;
      for (const rec of parsed) {
        if (!rec || !rec.run || typeof rec.run.id !== "string") continue;
        if (
          rec.run.status === "planning" ||
          rec.run.status === "executing" ||
          rec.run.status === "verifying" ||
          rec.run.status === "fixing"
        ) {
          rec.run.status = "stopped";
        }
        if (Array.isArray(rec.members)) {
          for (const m of rec.members) {
            if (m.status === "working" || m.status === "waiting") {
              m.status = "stopped";
            }
          }
        } else {
          rec.members = [];
        }
        if (!Array.isArray(rec.board)) rec.board = [];
        this.runs.set(rec.run.id, {
          record: rec,
          instructionsByMember: new Map(),
          activeProcs: new Map(),
          stoppedMembers: new Set(),
          cancelled: false,
        });
      }
    } catch {
      // ignore corrupted file
    }
  }

  private saveRuns(): void {
    try {
      const list = Array.from(this.runs.values())
        .map((s) => s.record)
        .sort((a, b) => Date.parse(b.run.updatedAt) - Date.parse(a.run.updatedAt))
        .slice(0, 35);
      fs.writeFileSync(this.runsFilePath, JSON.stringify(list, null, 2), "utf8");
    } catch {
      // ignore write errors
    }
  }

  public listSummaries(): TeamRunSummary[] {
    return Array.from(this.runs.values())
      .map((s) => s.record.run)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  private postBoard(
    state: InternalRunState,
    from: string,
    to: string,
    kind: TeamBoardKind,
    text: string
  ): TeamBoardPost {
    const board = state.record.board;
    const last = board[board.length - 1];
    const seq = last ? last.seq + 1 : 1;
    const timestamp = new Date().toISOString();
    const post: TeamBoardPost = { seq, timestamp, from, to, kind, text };
    board.push(post);
    state.record.run.updatedAt = timestamp;
    return post;
  }

  public startRun(
    input: StartTeamInput,
    defaults: {
      workspacePath: string;
      defaultModel: string;
      leadModel: string;
      workerModel: string;
      verifierModel: string;
      maxWorkers: number;
      permissionMode: PermissionMode;
      useNativeAgentTeams: boolean;
      anthropicApiKey?: string;
    }
  ): { runId: string; status: TeamRunStatus } {
    const goal = input.goal.trim();
    if (!goal) {
      throw new Error("Teamwork goal cannot be empty.");
    }

    const now = new Date().toISOString();
    const runId = `team_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const workspacePath = resolveValidWorkingDirectory(
      input.workspacePath || defaults.workspacePath
    );
    const fallbackModel = defaults.defaultModel || "default";
    const leadModel = input.leadModel?.trim() || defaults.leadModel || fallbackModel;
    const workerModel =
      input.workerModel?.trim() || defaults.workerModel || fallbackModel;
    const verifierModel =
      input.verifierModel?.trim() || defaults.verifierModel || fallbackModel;
    const maxWorkers = Math.max(
      2,
      Math.min(6, input.maxWorkers ?? defaults.maxWorkers ?? 3)
    );
    const permissionMode = input.permissionMode || defaults.permissionMode || "edit";
    const useNativeAgentTeams =
      input.useNativeAgentTeams ?? defaults.useNativeAgentTeams ?? false;

    const leadMember: TeamMember = {
      name: "lead",
      role: "lead",
      model: leadModel,
      status: "working",
      taskTitle: "Inspect workspace & architect parallel plan",
      ownedFiles: [],
      currentActivity: "Starting @lead workspace inspection...",
      recentTools: [],
      outputText: "",
      claudeSessionId: null,
    };

    const verifierMember: TeamMember = {
      name: "verifier",
      role: "verifier",
      model: verifierModel,
      status: "waiting",
      taskTitle: "Audit worker deliverables & run verification",
      ownedFiles: [],
      currentActivity: "Waiting for workers to complete",
      recentTools: [],
      outputText: "",
      claudeSessionId: null,
    };

    const record: TeamRunRecord = {
      run: {
        id: runId,
        goal,
        workspacePath,
        status: "planning",
        leadModel,
        workerModel,
        verifierModel,
        maxWorkers,
        permissionMode,
        useNativeAgentTeams,
        fixRound: 0,
        createdAt: now,
        updatedAt: now,
      },
      members: [leadMember, verifierMember],
      board: [],
    };

    const state: InternalRunState = {
      record,
      instructionsByMember: new Map(),
      activeProcs: new Map(),
      stoppedMembers: new Set(),
      cancelled: false,
    };
    this.runs.set(runId, state);

    this.postBoard(state, "user", "lead", "brief", `@lead Goal: ${goal}`);

    const binaryPath = locateClaudeBinary();
    if (!binaryPath) {
      const msg = isWindows()
        ? `Claude CLI is not installed on this Windows PC. Run \`${INSTALL_COMMANDS.windows}\` in PowerShell (or \`${INSTALL_COMMANDS.windowsNpm}\`), then sign in with \`claude\`.`
        : `Claude CLI is not installed on this Mac. Run \`${INSTALL_COMMANDS.mac}\` in Terminal, then sign in with \`claude\`.`;
      record.run.status = "error";
      record.run.error = msg;
      leadMember.status = "error";
      leadMember.currentActivity = "Claude CLI missing";
      verifierMember.status = "stopped";
      this.postBoard(state, "lead", "all", "error", msg);
      this.saveRuns();
      return { runId, status: record.run.status };
    }

    this.saveRuns();
    void this.orchestrateRun(state, binaryPath, defaults.anthropicApiKey);

    return { runId, status: record.run.status };
  }

  private async orchestrateRun(
    state: InternalRunState,
    binaryPath: string,
    configuredApiKey?: string
  ): Promise<void> {
    const { record } = state;
    const lead = record.members.find((m) => m.name === "lead")!;
    const verifier = record.members.find((m) => m.name === "verifier")!;

    try {
      // ================= PHASE 1: @lead PLANNING =================
      const leadPrompt = [
        `[TEAMWORK_ROLE: @lead]`,
        `You are @lead, the Team Lead architect for a parallel Claude Code Teamwork swarm.`,
        `Workspace directory: ${record.run.workspacePath}`,
        `User Goal: ${record.run.goal}`,
        ``,
        `Inspect the workspace using Read, Glob, or Grep as needed, then split the goal into 2 to ${record.run.maxWorkers} non-overlapping parallel worker tasks.`,
        `CRITICAL RULE: Two workers must NEVER edit the same file. Assign non-overlapping ownedFiles to each worker.`,
        ``,
        `Output ONLY a valid JSON object matching this exact schema (no extra commentary needed):`,
        `{`,
        `  "summary": "Brief architectural overview of the parallel plan",`,
        `  "workers": [`,
        `    {`,
        `      "name": "worker-1",`,
        `      "taskTitle": "Short imperative task title",`,
        `      "ownedFiles": ["relative/path1.ts", "relative/path2.ts"],`,
        `      "instructions": "Detailed self-contained instructions for what this worker owns, must implement, and must not touch."`,
        `    }`,
        `  ],`,
        `  "verificationCriteria": "Concrete checks @verifier should run to confirm correctness"`,
        `}`,
      ].join("\n");

      const leadOut = await this.runMemberTurn({
        state,
        member: lead,
        prompt: leadPrompt,
        allowedTools: "Read,Glob,Grep",
        binaryPath,
        configuredApiKey,
      });

      if (state.cancelled || state.stoppedMembers.has("lead")) {
        return;
      }

      if (!leadOut.ok) {
        lead.status = "error";
        record.run.status = "error";
        record.run.error = leadOut.error || "@lead planning failed";
        verifier.status = "stopped";
        this.postBoard(
          state,
          "lead",
          "all",
          "error",
          `@all Planning failed: ${record.run.error}`
        );
        this.saveRuns();
        return;
      }

      const plan = parseLeadPlan(
        leadOut.assistantText,
        record.run.maxWorkers,
        record.run.goal
      );
      record.run.verificationCriteria = plan.verificationCriteria;
      lead.status = "done";
      lead.currentActivity = `Planned ${plan.workers.length} parallel worker tasks`;
      lead.summary =
        plan.leadNotes ||
        `Split goal into ${plan.workers.length} parallel tasks (${plan.workers.map((w) => `@${w.name}`).join(", ")}).`;

      this.postBoard(
        state,
        "lead",
        "all",
        "progress",
        `@all Plan ready (${plan.workers.length} workers): ${lead.summary}\nVerification criteria: ${plan.verificationCriteria}`
      );

      const workerMembers: TeamMember[] = plan.workers.map((spec) => {
        state.instructionsByMember.set(spec.name, spec.instructions);
        return {
          name: spec.name,
          role: "worker",
          model: record.run.workerModel,
          status: "waiting",
          taskTitle: spec.taskTitle,
          ownedFiles: spec.ownedFiles,
          currentActivity: "Queued for parallel execution",
          recentTools: [],
          outputText: "",
          claudeSessionId: null,
        };
      });

      // Insert workers between @lead and @verifier for clean pipeline visualization
      record.members = [lead, ...workerMembers, verifier];

      for (const spec of plan.workers) {
        const filesBadge =
          spec.ownedFiles.length > 0
            ? `Owned files: ${spec.ownedFiles.join(", ")}`
            : "Owned scope: assigned slice";
        this.postBoard(
          state,
          "lead",
          spec.name,
          "brief",
          `@${spec.name} [${spec.taskTitle}]\n${filesBadge}\n\n${spec.instructions}`
        );
      }
      this.saveRuns();

      // ================= PHASE 2: PARALLEL @worker EXECUTION =================
      if (state.cancelled) return;
      record.run.status = "executing";
      this.saveRuns();

      const workerAllowedTools = allowedToolsForMode(record.run.permissionMode);
      const queue = [...workerMembers];
      const poolSize = Math.min(record.run.maxWorkers, queue.length);

      const runNextFromQueue = async (): Promise<void> => {
        while (queue.length > 0 && !state.cancelled) {
          const worker = queue.shift();
          if (!worker) break;
          if (state.stoppedMembers.has(worker.name)) {
            worker.status = "stopped";
            continue;
          }

          const instructions =
            state.instructionsByMember.get(worker.name) || worker.taskTitle;
          const peerList = workerMembers
            .filter((w) => w.name !== worker.name)
            .map(
              (w) =>
                `- @${w.name}: ${w.taskTitle} (owns: ${w.ownedFiles.join(", ") || "separate slice"})`
            )
            .join("\n");

          const workerPrompt = [
            `[TEAMWORK_ROLE: @${worker.name}]`,
            `You are worker @${worker.name} in a parallel Claude Code Teamwork swarm.`,
            `Overall Goal: ${record.run.goal}`,
            `Your Task: ${worker.taskTitle}`,
            `Your Owned Files: ${worker.ownedFiles.length > 0 ? worker.ownedFiles.join(", ") : "(see instructions — stay strictly inside your assigned scope)"}`,
            peerList ? `\nPeer Workers (DO NOT touch their files):\n${peerList}` : "",
            `\nYour Assignment:\n${instructions}`,
            `\nExecute your assignment thoroughly. End your final response with "[done] <concise summary of what you implemented or found>".`,
          ].join("\n");

          const res = await this.runMemberTurn({
            state,
            member: worker,
            prompt: workerPrompt,
            allowedTools: workerAllowedTools,
            binaryPath,
            configuredApiKey,
          });

          if (state.cancelled || state.stoppedMembers.has(worker.name)) {
            worker.status = "stopped";
            worker.currentActivity = "Stopped";
            continue;
          }

          if (!res.ok) {
            worker.status = "error";
            worker.currentActivity = "Failed";
            worker.summary = res.error || "Worker execution error";
            this.postBoard(
              state,
              worker.name,
              "verifier",
              "error",
              `@verifier Error in @${worker.name}: ${worker.summary}`
            );
          } else {
            worker.status = "done";
            worker.currentActivity = "Completed";
            const summary = extractConciseDoneSummary(res.assistantText, worker.taskTitle);
            worker.summary = summary;
            const donePost = summary.toLowerCase().startsWith("[done]")
              ? `@verifier ${summary}`
              : `@verifier [done] ${summary}`;
            this.postBoard(state, worker.name, "verifier", "done", donePost);
          }
          this.saveRuns();
        }
      };

      await Promise.all(Array.from({ length: poolSize }, () => runNextFromQueue()));
      if (state.cancelled) return;

      // ================= PHASE 3: @verifier AUDIT & AUTO-FIX LOOP =================
      await this.runVerificationLoop(
        state,
        workerMembers,
        verifier,
        workerAllowedTools,
        binaryPath,
        configuredApiKey
      );
    } catch (err) {
      if (!state.cancelled) {
        const msg = err instanceof Error ? err.message : String(err);
        record.run.status = "error";
        record.run.error = msg;
        this.postBoard(state, "lead", "all", "error", `Swarm error: ${msg}`);
        this.saveRuns();
      }
    }
  }

  private async runVerificationLoop(
    state: InternalRunState,
    workerMembers: TeamMember[],
    verifier: TeamMember,
    workerAllowedTools: string,
    binaryPath: string,
    configuredApiKey?: string
  ): Promise<void> {
    const { record } = state;

    while (!state.cancelled) {
      if (state.stoppedMembers.has("verifier")) {
        verifier.status = "stopped";
        record.run.status = "done";
        this.saveRuns();
        return;
      }

      record.run.status = "verifying";
      verifier.status = "working";
      verifier.currentActivity =
        record.run.fixRound > 0
          ? "Re-verifying fixes..."
          : "Auditing worker changes & running checks...";
      this.saveRuns();

      const workerReports = workerMembers
        .map(
          (w) =>
            `- @${w.name} (${w.status}) [${w.taskTitle}]\n  Owned files: ${w.ownedFiles.join(", ") || "(assigned slice)"}\n  Report: ${w.summary || "(no summary)"}`
        )
        .join("\n\n");

      const verifierPrompt = [
        `[TEAMWORK_ROLE: @verifier]`,
        `You are @verifier, the quality & integration verifier for this Claude Teamwork run.`,
        `Workspace: ${record.run.workspacePath}`,
        `Goal: ${record.run.goal}`,
        `Verification Criteria: ${record.run.verificationCriteria || "Check all modified files and run relevant checks."}`,
        ``,
        `Worker Deliverables:`,
        workerReports,
        ``,
        `Inspect the modified files/diffs and run read-only or test checks as needed (do NOT edit code yourself).`,
        `- If everything satisfies the goal and briefs, start your response with "[verified]" followed by a concise verification report.`,
        record.run.fixRound < 1
          ? `- If a specific worker introduced a concrete bug or missed a requirement, start your response with "[fix:@<worker-name>]" followed by exact actionable feedback for that worker.`
          : `- This is the post-fix verification pass; summarize the final state starting with "[verified]".`,
      ].join("\n");

      const verRes = await this.runMemberTurn({
        state,
        member: verifier,
        prompt: verifierPrompt,
        allowedTools: "Read,Glob,Grep,Bash",
        binaryPath,
        configuredApiKey,
        resumeSession: false,
      });

      if (state.cancelled || state.stoppedMembers.has("verifier")) {
        return;
      }

      if (!verRes.ok) {
        verifier.status = "error";
        verifier.currentActivity = "Verification error";
        record.run.status = "error";
        record.run.error = verRes.error || "@verifier failed";
        this.postBoard(
          state,
          "verifier",
          "all",
          "error",
          `@all Verification failed: ${record.run.error}`
        );
        this.saveRuns();
        return;
      }

      const fixDirective =
        record.run.fixRound < 1
          ? parseVerifierFixTarget(verRes.assistantText, workerMembers)
          : null;

      if (fixDirective) {
        record.run.fixRound += 1;
        record.run.status = "fixing";
        verifier.status = "waiting";
        verifier.currentActivity = `Waiting on fix from @${fixDirective.worker.name}`;

        this.postBoard(
          state,
          "verifier",
          fixDirective.worker.name,
          "verify",
          `@${fixDirective.worker.name} [fix requested] ${fixDirective.feedback}`
        );
        this.saveRuns();

        const targetWorker = fixDirective.worker;
        if (!state.stoppedMembers.has(targetWorker.name) && !state.cancelled) {
          const fixPrompt = [
            `[TEAMWORK_ROLE: @${targetWorker.name}]`,
            `@verifier audited your changes and reported an issue to fix:`,
            fixDirective.feedback,
            ``,
            `Fix the issue within your owned files (${targetWorker.ownedFiles.join(", ") || "your assigned scope"}) and reply starting with "[done] <summary of fix>".`,
          ].join("\n");

          const fixRes = await this.runMemberTurn({
            state,
            member: targetWorker,
            prompt: fixPrompt,
            allowedTools: workerAllowedTools,
            binaryPath,
            configuredApiKey,
            resumeSession: true,
          });

          if (!state.cancelled && !state.stoppedMembers.has(targetWorker.name)) {
            if (fixRes.ok) {
              targetWorker.status = "done";
              targetWorker.currentActivity = "Fix applied";
              targetWorker.summary = extractConciseDoneSummary(
                fixRes.assistantText,
                targetWorker.taskTitle
              );
              this.postBoard(
                state,
                targetWorker.name,
                "verifier",
                "done",
                `@verifier [done] ${targetWorker.summary}`
              );
            } else {
              targetWorker.status = "error";
              this.postBoard(
                state,
                targetWorker.name,
                "verifier",
                "error",
                `@verifier Fix attempt failed: ${fixRes.error || "unknown error"}`
              );
            }
            this.saveRuns();
          }
        }
        // Loop back for final verification pass
        continue;
      }

      // Verified!
      verifier.status = "done";
      verifier.currentActivity = "Verified";
      const cleanReport = verRes.assistantText.trim() || "[verified] All checks passed.";
      verifier.summary = cleanReport.slice(0, 600);
      const formattedVerify = cleanReport.toLowerCase().includes("[verified]")
        ? cleanReport
        : `[verified] ${cleanReport}`;

      this.postBoard(state, "verifier", "all", "verify", `@all ${formattedVerify}`);
      record.run.status = "done";
      this.saveRuns();
      return;
    }
  }

  private runMemberTurn(opts: {
    state: InternalRunState;
    member: TeamMember;
    prompt: string;
    allowedTools: string;
    binaryPath: string;
    configuredApiKey?: string;
    resumeSession?: boolean;
  }): Promise<{ ok: boolean; assistantText: string; error?: string }> {
    const {
      state,
      member,
      prompt,
      allowedTools,
      binaryPath,
      configuredApiKey,
      resumeSession = true,
    } = opts;
    const { record } = state;

    return new Promise((resolve) => {
      member.status = "working";
      member.currentActivity = "Starting Claude CLI...";

      const args: string[] = [
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--verbose",
        "--allowedTools",
        allowedTools,
      ];

      if (resumeSession && member.claudeSessionId) {
        args.push("--resume", member.claudeSessionId);
      }
      if (member.model && member.model !== "default") {
        args.push("--model", member.model);
      }

      const extraEnv: Record<string, string | undefined> = {};
      if (record.run.useNativeAgentTeams) {
        extraEnv.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = "1";
      }
      if (configuredApiKey && configuredApiKey.trim()) {
        extraEnv.ANTHROPIC_API_KEY = configuredApiKey.trim();
      }

      let child: ChildProcess;
      try {
        child = spawnClaudeProcess(args, {
          cwd: record.run.workspacePath,
          env: extraEnv,
          binaryPath,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        resolve({ ok: false, assistantText: "", error: msg });
        return;
      }

      state.activeProcs.set(member.name, child);

      const textChunks: string[] = [];
      let liveDeltaBuf = "";
      let stderrBuf = "";
      const plainLines: string[] = [];
      let resultError: string | undefined;

      const appendOutputLog = (snippet: string) => {
        const next = ((member.outputText || "") + snippet).slice(-24000);
        member.outputText = next;
      };

      const recordTool = (toolName: string, input: Record<string, unknown>) => {
        const label = summarizeToolCall(toolName, input);
        member.recentTools = [...member.recentTools.slice(-11), label];
        member.currentActivity = label;
        appendOutputLog(`\n▶ [${label}]\n`);
      };

      const handleBlock = (blk: Record<string, unknown>) => {
        const bType = typeof blk.type === "string" ? blk.type : "";
        if (bType === "thinking") {
          member.currentActivity = "Thinking...";
          return;
        }
        if (bType === "tool_use") {
          const name =
            typeof blk.name === "string"
              ? blk.name
              : typeof blk.toolName === "string"
                ? blk.toolName
                : "Tool";
          const input =
            blk.input && typeof blk.input === "object"
              ? (blk.input as Record<string, unknown>)
              : {};
          recordTool(name, input);
          return;
        }
        if (bType === "text" && typeof blk.text === "string" && blk.text) {
          liveDeltaBuf = "";
          textChunks.push(blk.text);
          member.currentActivity = "Writing response...";
          appendOutputLog(`${blk.text}\n`);
        }
      };

      const handleEvent = (evt: Record<string, unknown>) => {
        if (typeof evt.session_id === "string" && evt.session_id.trim()) {
          member.claudeSessionId = evt.session_id.trim();
        } else if (typeof evt.sessionId === "string" && evt.sessionId.trim()) {
          member.claudeSessionId = evt.sessionId.trim();
        }

        const type = typeof evt.type === "string" ? evt.type : "";
        if (type === "stream_event" || type === "content_block_delta") {
          const inner =
            evt.event && typeof evt.event === "object"
              ? (evt.event as Record<string, unknown>)
              : evt;
          const delta =
            inner.delta && typeof inner.delta === "object"
              ? (inner.delta as Record<string, unknown>)
              : null;
          if (delta?.type === "text_delta" && typeof delta.text === "string") {
            liveDeltaBuf += delta.text;
            member.currentActivity = "Streaming output...";
          } else if (delta?.type === "thinking_delta") {
            member.currentActivity = "Thinking...";
          }
          return;
        }

        if (type === "assistant") {
          const msg =
            evt.message && typeof evt.message === "object"
              ? (evt.message as Record<string, unknown>)
              : null;
          const content = Array.isArray(msg?.content)
            ? msg.content
            : Array.isArray(evt.content)
              ? evt.content
              : null;
          if (content) {
            for (const b of content) {
              if (b && typeof b === "object") {
                handleBlock(b as Record<string, unknown>);
              }
            }
          } else if (typeof evt.text === "string" && evt.text) {
            handleBlock({ type: "text", text: evt.text });
          }
          return;
        }

        if (type === "thinking" || type === "tool_use" || type === "text") {
          handleBlock(evt);
          return;
        }

        if (type === "error") {
          resultError =
            typeof evt.error === "string"
              ? evt.error
              : typeof evt.message === "string"
                ? evt.message
                : "Claude stream error";
          return;
        }

        if (type === "result") {
          const isErr = Boolean(evt.is_error || evt.subtype === "error");
          const resTxt = typeof evt.result === "string" ? evt.result : "";
          if (isErr) {
            resultError =
              resTxt ||
              (typeof evt.error === "string" ? evt.error : "Claude execution failed");
          } else if (resTxt && textChunks.length === 0) {
            textChunks.push(resTxt);
            appendOutputLog(`${resTxt}\n`);
          }
        }
      };

      if (child.stdout) {
        const rl = readline.createInterface({
          input: child.stdout,
          crlfDelay: Infinity,
        });
        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          if (trimmed.startsWith("{")) {
            try {
              const parsed = JSON.parse(trimmed) as Record<string, unknown>;
              handleEvent(parsed);
              return;
            } catch {
              // treat as plain stdout
            }
          }
          plainLines.push(line);
        });
      }

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderrBuf.length < 32768) {
          stderrBuf += chunk.toString();
        }
      });

      child.once("error", (err) => {
        state.activeProcs.delete(member.name);
        resolve({ ok: false, assistantText: "", error: err.message });
      });

      child.once("close", (code) => {
        state.activeProcs.delete(member.name);
        if (liveDeltaBuf && textChunks.length === 0) {
          textChunks.push(liveDeltaBuf);
          appendOutputLog(`${liveDeltaBuf}\n`);
        }
        if (textChunks.length === 0 && plainLines.length > 0) {
          const joined = plainLines.join("\n").trim();
          if (joined) {
            textChunks.push(joined);
            appendOutputLog(`${joined}\n`);
          }
        }

        const fullText = textChunks.join("\n").trim();
        if (state.cancelled || state.stoppedMembers.has(member.name)) {
          resolve({ ok: false, assistantText: fullText, error: "Stopped by user" });
          return;
        }

        if (resultError || code !== 0) {
          const errMsg =
            resultError ||
            stderrBuf.trim() ||
            `Claude CLI exited with code ${code ?? "unknown"}`;
          appendOutputLog(`\n[Error] ${errMsg}\n`);
          resolve({ ok: false, assistantText: fullText, error: errMsg });
          return;
        }

        resolve({ ok: true, assistantText: fullText });
      });
    });
  }

  public pollRun(
    runId: string,
    sinceSeq?: number
  ): {
    run: TeamRunSummary;
    members: TeamMember[];
    board: TeamBoardPost[];
    nextSeq: number;
  } {
    const state = this.runs.get(runId);
    if (!state) {
      throw new Error(`Teamwork run not found: ${runId}`);
    }

    const allPosts = state.record.board;
    const minSeq = typeof sinceSeq === "number" && sinceSeq > 0 ? sinceSeq : 0;
    const board =
      minSeq > 0 ? allPosts.filter((p) => p.seq > minSeq) : [...allPosts];
    const lastPost = allPosts[allPosts.length - 1];
    const nextSeq = lastPost ? lastPost.seq : 0;

    return {
      run: { ...state.record.run },
      members: state.record.members.map((m) => ({
        ...m,
        ownedFiles: [...m.ownedFiles],
        recentTools: [...m.recentTools],
      })),
      board,
      nextSeq,
    };
  }

  public stopRun(
    runId: string,
    memberName?: string
  ): { ok: boolean; status: TeamRunStatus } {
    const state = this.runs.get(runId);
    if (!state) {
      return { ok: false, status: "stopped" };
    }

    const cleanMember = memberName?.replace(/^@+/, "").trim();
    if (cleanMember) {
      state.stoppedMembers.add(cleanMember);
      const proc = state.activeProcs.get(cleanMember);
      if (proc) {
        state.activeProcs.delete(cleanMember);
        killProcessTree(proc);
      }
      const member = state.record.members.find((m) => m.name === cleanMember);
      if (member) {
        member.status = "stopped";
        member.currentActivity = "Stopped by user";
      }
      this.postBoard(
        state,
        "user",
        cleanMember,
        "progress",
        `@${cleanMember} stopped by user.`
      );
      this.saveRuns();
      return { ok: true, status: state.record.run.status };
    }

    state.cancelled = true;
    for (const [name, proc] of state.activeProcs.entries()) {
      state.stoppedMembers.add(name);
      killProcessTree(proc);
    }
    state.activeProcs.clear();

    for (const m of state.record.members) {
      if (m.status === "working" || m.status === "waiting") {
        m.status = "stopped";
        m.currentActivity = "Stopped by user";
      }
    }
    state.record.run.status = "stopped";
    this.postBoard(state, "user", "all", "progress", "@all Swarm stopped by user.");
    this.saveRuns();
    return { ok: true, status: "stopped" };
  }

  public postUserMessage(
    runId: string,
    target: string,
    message: string,
    configuredApiKey?: string
  ): { ok: boolean } {
    const state = this.runs.get(runId);
    if (!state) {
      throw new Error(`Teamwork run not found: ${runId}`);
    }

    const trimmedMsg = message.trim();
    if (!trimmedMsg) {
      throw new Error("Message cannot be empty.");
    }

    const cleanTarget = target.replace(/^@+/, "").trim().toLowerCase() || "all";
    this.postBoard(
      state,
      "user",
      cleanTarget,
      "brief",
      `@${cleanTarget} ${trimmedMsg}`
    );
    this.saveRuns();

    const binaryPath = locateClaudeBinary();
    if (!binaryPath) {
      return { ok: true };
    }

    // Determine which member(s) to wake for a follow-up turn with board context
    const recipients: TeamMember[] =
      cleanTarget === "all"
        ? state.record.members.filter((m) => m.role === "worker")
        : state.record.members.filter((m) => m.name.toLowerCase() === cleanTarget);

    if (recipients.length === 0 && cleanTarget === "all") {
      const lead = state.record.members.find((m) => m.name === "lead");
      if (lead) recipients.push(lead);
    }

    const recentBoardContext = state.record.board
      .slice(-10)
      .map((p) => `#${p.seq} [${p.from} -> @${p.to}] (${p.kind}): ${p.text}`)
      .join("\n");

    for (const member of recipients) {
      // Un-stop member if user explicitly messages them
      state.stoppedMembers.delete(member.name);
      if (state.cancelled) {
        state.cancelled = false;
      }
      if (state.activeProcs.has(member.name)) {
        // Member is currently working; board note is recorded for subsequent phases
        continue;
      }

      const allowedTools =
        member.role === "lead"
          ? "Read,Glob,Grep"
          : member.role === "verifier"
            ? "Read,Glob,Grep,Bash"
            : allowedToolsForMode(state.record.run.permissionMode);

      const followUpPrompt = [
        `[TEAMWORK_ROLE: @${member.name}]`,
        `You are @${member.name} (${member.role}) in an active Claude Teamwork workspace.`,
        `Original Goal: ${state.record.run.goal}`,
        `Recent Shared Board Context:\n${recentBoardContext}`,
        ``,
        `New User Guidance for @${cleanTarget}:`,
        trimmedMsg,
        ``,
        `Act on this guidance within your role/owned files and respond concisely for the shared team board.`,
      ].join("\n");

      if (
        state.record.run.status === "done" ||
        state.record.run.status === "stopped"
      ) {
        state.record.run.status = "executing";
      }

      void this.runMemberTurn({
        state,
        member,
        prompt: followUpPrompt,
        allowedTools,
        binaryPath,
        configuredApiKey,
        resumeSession: true,
      }).then((res) => {
        if (res.ok) {
          member.status = "done";
          member.currentActivity = "Responded to user guidance";
          const summary = extractConciseDoneSummary(res.assistantText, member.taskTitle);
          member.summary = summary;
          this.postBoard(
            state,
            member.name,
            "all",
            member.role === "verifier" ? "verify" : "done",
            summary
          );
        } else if (!state.stoppedMembers.has(member.name)) {
          member.status = "error";
          this.postBoard(
            state,
            member.name,
            "all",
            "error",
            `Error responding to message: ${res.error || "failed"}`
          );
        }
        const anyWorking = state.record.members.some((m) => m.status === "working");
        if (!anyWorking && state.record.run.status === "executing") {
          state.record.run.status = "done";
        }
        this.saveRuns();
      });
    }

    return { ok: true };
  }
}

function extractConciseDoneSummary(text: string, fallbackTitle: string): string {
  const trimmed = text.trim();
  if (!trimmed) return `[done] Completed ${fallbackTitle}`;
  const doneIdx = trimmed.toLowerCase().lastIndexOf("[done]");
  if (doneIdx !== -1) {
    return trimmed.slice(doneIdx).trim().slice(0, 900);
  }
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const tail = paragraphs[paragraphs.length - 1] || trimmed;
  return tail.slice(0, 900);
}

function parseVerifierFixTarget(
  text: string,
  workers: TeamMember[]
): { worker: TeamMember; feedback: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/\[verified\]/i.test(trimmed) && !/\[fix:/i.test(trimmed)) {
    return null;
  }

  // Match explicit tag `[fix:@worker-1]` or `[issues:@worker-1]`
  const tagMatch = trimmed.match(/\[(?:fix|issue|issues)\s*:\s*@?([a-z0-9_-]+)\]/i);
  if (tagMatch) {
    const targetName = tagMatch[1].toLowerCase();
    const found = workers.find((w) => w.name.toLowerCase() === targetName);
    if (found) {
      return { worker: found, feedback: trimmed };
    }
  }

  // Match JSON verdict `{"verdict": "fix", "target": "worker-1", "feedback": "..."}`
  const maybeJson = extractJsonSubstring(trimmed);
  if (maybeJson && typeof maybeJson === "object" && !Array.isArray(maybeJson)) {
    const obj = maybeJson as Record<string, unknown>;
    if (
      typeof obj.verdict === "string" &&
      obj.verdict.toLowerCase() === "fix" &&
      typeof obj.target === "string"
    ) {
      const targetName = obj.target.replace(/^@+/, "").toLowerCase();
      const found = workers.find((w) => w.name.toLowerCase() === targetName);
      if (found) {
        const fb =
          typeof obj.feedback === "string" ? obj.feedback : JSON.stringify(obj);
        return { worker: found, feedback: fb };
      }
    }
  }

  return null;
}
