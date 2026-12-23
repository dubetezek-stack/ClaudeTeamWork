/* ==========================================================================
   Claude Code + Teamwork — Visual Pipeline SVG Graph
   Renders @lead -> parallel @worker-* nodes -> @verifier with animated edges.
   ========================================================================== */

import { agentModelName, memberEffortName } from "./model-name";
import type { ClaudeModelInfo, TeamMember } from "./types";
import { describeUsage, formatTokens, totalTokens, usageTooltip } from "./usage-view";

const SVG_NS = "http://www.w3.org/2000/svg";

type NormalizedNodeState = "working" | "done" | "error" | "waiting" | "skipped";

export function classifyMemberStatus(status: string): NormalizedNodeState {
  const s = (status || "").toLowerCase();
  if (
    s === "working" ||
    s === "running" ||
    s === "executing" ||
    s === "planning" ||
    s === "verifying" ||
    s === "fixing" ||
    s === "in_progress"
  ) {
    return "working";
  }
  if (s === "done" || s === "verified" || s === "completed" || s === "complete") {
    return "done";
  }
  if (s === "error" || s === "failed" || s === "stopped" || s === "cancelled") {
    return "error";
  }
  // Not needed for this request: finished, and neither a success nor a problem
  if (s === "skipped") {
    return "skipped";
  }
  return "waiting";
}

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {}
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export interface GraphOptions {
  /** Small nodes with only the name, for a narrow panel. */
  compact?: boolean;
  selected?: string | null;
  onSelectMember?: (memberName: string) => void;
  /** Tell the version of an agent that only has an alias; newest first. */
  models?: ClaudeModelInfo[];
}

interface NodeSize {
  w: number;
  h: number;
  compact: boolean;
  showTask: boolean;
}

/** More workers than this are drawn as a grid, without one line for each. */
const MAX_WORKERS_IN_COLUMN = 6;

export function renderPipelineGraph(
  members: TeamMember[],
  runStatus: string,
  { compact = false, selected, onSelectMember, models = [] }: GraphOptions = {}
): SVGSVGElement {
  // While the lead plans, the workers still listed are those of the previous request
  const isPlanning = runStatus === "planning";

  const leadNode: TeamMember =
    members.find(
      (m) => m.role.toLowerCase() === "lead" || stripAt(m.name) === "lead"
    ) || {
      name: "lead",
      role: "lead",
      model: "default",
      status: runStatus === "planning" ? "working" : runStatus === "done" ? "done" : "waiting",
      taskTitle: "Task decomposition & briefs",
      ownedFiles: [],
      recentTools: [],
    };

  const verifierMember = members.find(
    (m) => m.role.toLowerCase() === "verifier" || stripAt(m.name) === "verifier"
  );
  const verifierNode: TeamMember =
    (!isPlanning && verifierMember) || {
      name: "verifier",
      role: "verifier",
      model: "default",
      status:
        runStatus === "verifying"
          ? "working"
          : runStatus === "done"
            ? "done"
            : "waiting",
      taskTitle: "Cross-worker audit & verification",
      ownedFiles: [],
      recentTools: [],
    };

  const workerNodes = isPlanning
    ? []
    : members.filter(
        (m) =>
          m !== leadNode &&
          m !== verifierNode &&
          m.role.toLowerCase() !== "lead" &&
          m.role.toLowerCase() !== "verifier"
      );

  const isGrid = workerNodes.length > MAX_WORKERS_IN_COLUMN;
  const size: NodeSize = compact
    ? { w: 112, h: 44, compact, showTask: false }
    : { w: isGrid ? 172 : 194, h: isGrid ? 53 : 66, compact, showTask: !isGrid };
  const { w: nodeW, h: nodeH } = size;
  const gapX = compact ? 14 : 64;
  const gapY = compact ? 6 : 8;
  const padX = compact ? 2 : 10;
  const padY = 6;

  // On a narrow panel the grid takes the whole width, between the lead and the verifier
  const isStacked = isGrid && compact;

  const colLeadX = isStacked ? padX + nodeW + gapY : padX;
  const colWorkerX = isStacked ? padX + 4 : colLeadX + nodeW + gapX;
  const gridCols = !isGrid ? 1 : compact ? 3 : Math.min(5, Math.ceil(workerNodes.length / 5));
  const gridRows = Math.ceil(workerNodes.length / gridCols);
  // The planning block has its own size, which does not hint at a number of workers
  const planningW = compact ? nodeW : 230;
  const planningH = nodeH * 2 + gapY;
  const workersW = isPlanning ? planningW : gridCols * nodeW + (gridCols - 1) * gapY;
  // Without workers nor a plan in progress, the verifier follows the lead directly
  const hasMiddle = isPlanning || workerNodes.length > 0;
  const colVerifierX = isStacked ? colLeadX : hasMiddle ? colWorkerX + workersW + gapX : colWorkerX;
  const totalWidth = isStacked ? workersW + (padX + 4) * 2 : colVerifierX + nodeW + padX;

  const workersStackH = isPlanning
    ? planningH
    : gridRows * nodeH + Math.max(0, gridRows - 1) * gapY;
  const stackGap = 18;
  const workersY = isStacked ? padY + nodeH + stackGap : padY;
  const totalHeight = isStacked
    ? workersY + workersStackH + stackGap + nodeH + padY
    : Math.max(nodeH + padY * 2, workersStackH + padY * 2);

  const svg = createSvgEl("svg", {
    class: "cc-pipeline-svg",
    viewBox: `0 0 ${totalWidth} ${totalHeight}`,
    role: "group",
    "aria-label": "Agents in this team",
  });
  svg.style.maxWidth = `${Math.round(totalWidth * 1.15)}px`;
  svg.style.minWidth = `${Math.round(totalWidth * (compact ? 0.78 : isGrid ? 0.55 : 0.7))}px`;
  // A large team scrolls instead of shrinking until it cannot be read
  if (isGrid || totalHeight > 320) svg.style.maxHeight = "none";

  const centerY = totalHeight / 2 - nodeH / 2;
  const leadState = classifyMemberStatus(leadNode.status);
  const verifierState = classifyMemberStatus(verifierNode.status);

  const draw = (member: TeamMember, x: number, y: number) =>
    drawMemberNode(member, x, y, size, {
      models,
      isSelected: selected != null && stripAt(selected) === stripAt(member.name),
      // Placeholders have no details to show
      isPlaceholder: !members.includes(member),
      onSelectMember,
    });

  const edgesGroup = createSvgEl("g");
  const nodesGroup = createSvgEl("g");

  const midY = totalHeight / 2;
  if (isPlanning) {
    edgesGroup.append(
      createSvgEl("path", {
        d: `M ${colLeadX + nodeW} ${midY} L ${colWorkerX} ${midY}`,
        class: "cc-edge-active",
      }),
      createSvgEl("path", {
        d: `M ${colWorkerX + planningW} ${midY} L ${colVerifierX} ${midY}`,
        class: "cc-edge-base",
      })
    );
    nodesGroup.appendChild(
      drawPlanningBlock(colWorkerX, midY - planningH / 2, planningW, planningH, compact)
    );
  } else if (!hasMiddle) {
    edgesGroup.appendChild(
      createSvgEl("path", {
        d: `M ${colLeadX + nodeW} ${midY} L ${colVerifierX} ${midY}`,
        class: "cc-edge-base",
      })
    );
  }

  if (isGrid) {
    const states = workerNodes.map((w) => classifyMemberStatus(w.status));
    const allDone = states.every((s) => s === "done");
    const pad = 4;
    const midX = totalWidth / 2;
    const workersEnd = workersY + workersStackH;
    const line = (side: "lead" | "verifier", className: string) => {
      const [from, to] = isStacked
        ? side === "lead"
          ? [padY + nodeH, workersY - pad]
          : [workersEnd + pad, workersEnd + stackGap]
        : side === "lead"
          ? [colLeadX + nodeW, colWorkerX - pad]
          : [colWorkerX + workersW + pad, colVerifierX];
      const d = isStacked ? `M ${midX} ${from} L ${midX} ${to}` : `M ${from} ${midY} L ${to} ${midY}`;
      return createSvgEl("path", { d, class: className });
    };
    edgesGroup.append(
      createSvgEl("rect", {
        x: colWorkerX - pad,
        y: workersY - pad,
        width: workersW + pad * 2,
        height: workersStackH + pad * 2,
        rx: 10,
        class: "cc-edge-base",
      }),
      line(
        "lead",
        leadState === "working" || states.includes("working")
          ? "cc-edge-active"
          : leadState === "done"
            ? "cc-edge-done"
            : "cc-edge-base"
      ),
      line(
        "verifier",
        verifierState === "working"
          ? "cc-edge-active"
          : verifierState === "done" && allDone
            ? "cc-edge-done"
            : "cc-edge-base"
      )
    );
  }

  workerNodes.forEach((worker, idx) => {
    if (isGrid) {
      const x = colWorkerX + (idx % gridCols) * (nodeW + gapY);
      nodesGroup.appendChild(draw(worker, x, workersY + Math.floor(idx / gridCols) * (nodeH + gapY)));
      return;
    }
    const wy = padY + idx * (nodeH + gapY);
    const wState = classifyMemberStatus(worker.status);

    // Edge 1: @lead -> @worker
    const x1 = colLeadX + nodeW;
    const y1 = centerY + nodeH / 2;
    const x2 = colWorkerX;
    const y2 = wy + nodeH / 2;
    const cx1 = (x1 + x2) / 2;

    const leadToWorkerClass =
      wState === "working" || leadState === "working"
        ? "cc-edge-active"
        : wState === "done" || leadState === "done"
          ? "cc-edge-done"
          : "cc-edge-base";

    edgesGroup.appendChild(
      createSvgEl("path", {
        d: `M ${x1} ${y1} C ${cx1} ${y1}, ${cx1} ${y2}, ${x2} ${y2}`,
        class: leadToWorkerClass,
      })
    );

    // Edge 2: @worker -> @verifier
    const vx1 = colWorkerX + nodeW;
    const vy1 = wy + nodeH / 2;
    const vx2 = colVerifierX;
    const vy2 = centerY + nodeH / 2;
    const vcx = (vx1 + vx2) / 2;

    const workerToVerifierClass =
      verifierState === "working" && wState === "done"
        ? "cc-edge-active"
        : verifierState === "done" && wState === "done"
          ? "cc-edge-done"
          : "cc-edge-base";

    edgesGroup.appendChild(
      createSvgEl("path", {
        d: `M ${vx1} ${vy1} C ${vcx} ${vy1}, ${vcx} ${vy2}, ${vx2} ${vy2}`,
        class: workerToVerifierClass,
      })
    );

    nodesGroup.appendChild(draw(worker, colWorkerX, wy));
  });

  const verifierEl = draw(
    verifierNode,
    colVerifierX,
    isStacked ? totalHeight - padY - nodeH : centerY
  );
  if (isPlanning || verifierState === "skipped") verifierEl.classList.add("is-dimmed");
  nodesGroup.append(draw(leadNode, colLeadX, isStacked ? padY : centerY), verifierEl);

  svg.append(edgesGroup, nodesGroup);
  return svg;
}

/** Stands where the workers go while the lead has not decided the team. */
function drawPlanningBlock(
  x: number,
  y: number,
  w: number,
  h: number,
  compact: boolean
): SVGGElement {
  const g = createSvgEl("g", { class: "cc-planning", transform: `translate(${x}, ${y})` });
  const tooltip = createSvgEl("title");
  tooltip.textContent = "@lead is planning\nDeciding how many workers are needed";
  g.append(
    tooltip,
    createSvgEl("rect", { x: 0, y: 0, width: w, height: h, rx: 10, ry: 10, class: "cc-planning-box" })
  );

  const text = (textY: number, size: string, content: string, attrs: Record<string, string> = {}) => {
    const el = createSvgEl("text", {
      x: w / 2,
      y: textY,
      fill: "currentColor",
      "font-size": size,
      "text-anchor": "middle",
      ...attrs,
    });
    el.textContent = content;
    g.appendChild(el);
  };
  const mid = h / 2;
  text(compact ? mid - 2 : mid - 11, compact ? "10.5" : "13", "Planning…", { "font-weight": "700" });
  if (!compact) text(mid + 8, "10", "Deciding how many workers are needed", { opacity: "0.68" });

  const dotsY = compact ? mid + 13 : mid + 27;
  for (const offset of [-1, 0, 1]) {
    g.appendChild(
      createSvgEl("circle", {
        cx: w / 2 + offset * (compact ? 10 : 12),
        cy: dotsY,
        r: compact ? 2.6 : 3.2,
        class: "cc-planning-dot",
      })
    );
  }
  return g;
}

const STATE_LABELS: Record<NormalizedNodeState, string> = {
  working: "Working",
  done: "Done",
  error: "Error",
  waiting: "Waiting",
  skipped: "Skipped",
};

const STATE_COLORS: Record<NormalizedNodeState, string> = {
  working: "#D97757",
  done: "#2EA043",
  error: "#E5534B",
  waiting: "#78766F",
  skipped: "#78766F",
};

function drawMemberNode(
  member: TeamMember,
  x: number,
  y: number,
  { w, h, compact, showTask }: NodeSize,
  {
    models,
    isSelected,
    isPlaceholder,
    onSelectMember,
  }: {
    models: ClaudeModelInfo[];
    isSelected: boolean;
    isPlaceholder: boolean;
    onSelectMember?: (name: string) => void;
  }
): SVGGElement {
  const state = classifyMemberStatus(member.status);
  const color = STATE_COLORS[state];
  const stateLabel = statusLabel(member);
  const handle = `@${stripAt(member.name)}`;
  const model = agentModelName(member, models);
  const g = createSvgEl("g", {
    class: `cc-node-group status-${state}${isSelected ? " is-selected" : ""}`,
    transform: `translate(${x}, ${y})`,
  });

  const tooltip = createSvgEl("title");
  tooltip.textContent = isPlaceholder
    ? `${handle} · ${stateLabel}\n${member.taskTitle}`
    : memberTooltip(member, models);
  g.append(
    tooltip,
    createSvgEl("rect", { x: 0, y: 0, width: w, height: h, rx: 8, ry: 8, class: "cc-node-box" })
  );

  const dotX = compact ? 10 : 14;
  const dotY = compact ? 11 : 15;
  if (state === "working") {
    g.appendChild(
      createSvgEl("circle", { cx: dotX, cy: dotY, r: compact ? 5.5 : 7, fill: "rgba(217, 119, 87, 0.25)" })
    );
  }
  g.appendChild(createSvgEl("circle", { cx: dotX, cy: dotY, r: compact ? 3 : 4, fill: color }));

  const name = createSvgEl("text", {
    x: compact ? 18 : 25,
    y: dotY + 3.8,
    fill: "currentColor",
    "font-size": compact ? "9.5" : "11.5",
    "font-weight": "700",
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  });
  name.textContent = truncate(handle, compact ? 15 : showTask ? 23 : 20);
  g.appendChild(name);

  const line = (lineY: number, size: number, text: string, attrs: Record<string, string> = {}) => {
    const el = createSvgEl("text", {
      x: compact ? 7 : 11,
      y: lineY,
      fill: "currentColor",
      "font-size": size,
      ...attrs,
    });
    el.textContent = text;
    g.appendChild(el);
    return el;
  };

  // Placeholders have no model, effort or tokens yet
  const effort = memberEffortName(member);
  const modelLine = isPlaceholder
    ? ""
    : [truncate(model, effort ? (showTask ? 15 : 12) : showTask ? 28 : 22), compact && effort === "Default effort" ? "Default" : effort]
        .filter(Boolean)
        .join(" · ");

  if (compact) {
    line(26, 8.4, modelLine || stateLabel, { "font-weight": "600" });
    const tokens = line(37, 8.4, "", { opacity: "0.68", class: "cc-node-tokens", "data-form": "short" });
    if (!isPlaceholder) tokens.textContent = tokensText(member, true);
  } else {
    const detail = line(32, 10, "");
    const status = createSvgEl("tspan", { fill: color, "font-weight": "700" });
    status.textContent = stateLabel;
    const tokens = createSvgEl("tspan", { class: "cc-node-tokens", "data-form": "full" });
    if (!isPlaceholder) tokens.textContent = tokensText(member, false);
    detail.append(status, tokens);
    if (modelLine) line(45, 10, modelLine, { "font-weight": "600" });
    if (showTask) line(58, 10, truncate(member.taskTitle, 33), { opacity: "0.68" });
  }

  if (onSelectMember && !isPlaceholder) {
    const select = () => onSelectMember(member.name);
    g.setAttribute("data-member", stripAt(member.name));
    g.setAttribute("role", "button");
    g.setAttribute("tabindex", "0");
    g.addEventListener("click", select);
    g.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      select();
    });
  } else {
    g.classList.add("is-placeholder");
  }

  return g;
}

/**
 * Tokens change all the time: only their texts and the tooltips are replaced in the drawn
 * graph, so that a click on a node is never lost to an update.
 */
export function updateGraphUsage(
  graph: Element,
  members: TeamMember[],
  models: ClaudeModelInfo[]
): void {
  for (const node of graph.querySelectorAll("g[data-member]")) {
    const member = members.find((m) => stripAt(m.name) === node.getAttribute("data-member"));
    if (!member) continue;
    const tokens = node.querySelector(".cc-node-tokens");
    if (tokens) {
      const text = tokensText(member, tokens.getAttribute("data-form") === "short");
      if (tokens.textContent !== text) tokens.textContent = text;
    }
    const tooltip = node.querySelector("title");
    const text = memberTooltip(member, models);
    if (tooltip && tooltip.textContent !== text) tooltip.textContent = text;
  }
}

function statusLabel(member: TeamMember): string {
  return member.status === "stopped" ? "Stopped" : STATE_LABELS[classifyMemberStatus(member.status)];
}

/** Empty while there is no usage. The long form follows the status on the same line. */
function tokensText(member: TeamMember, short: boolean): string {
  const total = member.usage ? totalTokens(member.usage) : 0;
  if (total <= 0) return "";
  return short ? `${formatTokens(total)} tok` : ` · ${formatTokens(total)} tokens`;
}

function memberTooltip(member: TeamMember, models: ClaudeModelInfo[]): string {
  const head = [
    `@${stripAt(member.name)}`,
    statusLabel(member),
    agentModelName(member, models),
    memberEffortName(member),
  ];
  const lines = [head.filter(Boolean).join(" · "), member.taskTitle];
  const spent = describeUsage(member.usage, member.costUsd);
  if (spent) lines.push("", spent, usageTooltip(member.usage));
  return lines.join("\n");
}

function stripAt(name: string): string {
  return name.replace(/^@+/, "");
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}
