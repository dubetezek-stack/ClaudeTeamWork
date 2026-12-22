/* ==========================================================================
   Claude Code + Teamwork — Visual Pipeline SVG Graph
   Renders @lead -> parallel @worker-* nodes -> @verifier with animated edges.
   ========================================================================== */

import type { TeamMember } from "./types";

const SVG_NS = "http://www.w3.org/2000/svg";

type NormalizedNodeState = "working" | "done" | "error" | "waiting";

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
}

interface NodeSize {
  w: number;
  h: number;
  compact: boolean;
}

export function renderPipelineGraph(
  members: TeamMember[],
  runStatus: string,
  { compact = false, selected, onSelectMember }: GraphOptions = {}
): SVGSVGElement {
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

  const verifierNode: TeamMember =
    members.find(
      (m) => m.role.toLowerCase() === "verifier" || stripAt(m.name) === "verifier"
    ) || {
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

  let workerNodes = members.filter(
    (m) =>
      m !== leadNode &&
      m !== verifierNode &&
      m.role.toLowerCase() !== "lead" &&
      m.role.toLowerCase() !== "verifier"
  );

  if (workerNodes.length === 0) {
    workerNodes = [
      {
        name: "worker-1",
        role: "worker",
        model: "pending",
        status: "waiting",
        taskTitle: "Awaiting @lead plan…",
        ownedFiles: [],
        recentTools: [],
      },
      {
        name: "worker-2",
        role: "worker",
        model: "pending",
        status: "waiting",
        taskTitle: "Awaiting @lead plan…",
        ownedFiles: [],
        recentTools: [],
      },
    ];
  }

  const size: NodeSize = compact ? { w: 104, h: 26, compact } : { w: 194, h: 42, compact };
  const { w: nodeW, h: nodeH } = size;
  const gapX = compact ? 20 : 64;
  const gapY = compact ? 6 : 8;
  const padX = compact ? 2 : 10;
  const padY = 6;

  const colLeadX = padX;
  const colWorkerX = colLeadX + nodeW + gapX;
  const colVerifierX = colWorkerX + nodeW + gapX;
  const totalWidth = colVerifierX + nodeW + padX;

  const workersStackH =
    workerNodes.length * nodeH + Math.max(0, workerNodes.length - 1) * gapY;
  const totalHeight = Math.max(nodeH + padY * 2, workersStackH + padY * 2);

  const svg = createSvgEl("svg", {
    class: "cc-pipeline-svg",
    viewBox: `0 0 ${totalWidth} ${totalHeight}`,
    role: "group",
    "aria-label": "Agents in this team",
  });
  svg.style.maxWidth = `${Math.round(totalWidth * 1.15)}px`;
  svg.style.minWidth = `${Math.round(totalWidth * (compact ? 0.8 : 0.7))}px`;

  const centerY = totalHeight / 2 - nodeH / 2;
  const leadState = classifyMemberStatus(leadNode.status);
  const verifierState = classifyMemberStatus(verifierNode.status);

  const draw = (member: TeamMember, x: number, y: number) =>
    drawMemberNode(
      member,
      x,
      y,
      size,
      selected != null && stripAt(selected) === stripAt(member.name),
      // Placeholders have no details to show
      members.includes(member) ? onSelectMember : undefined
    );

  const edgesGroup = createSvgEl("g");
  const nodesGroup = createSvgEl("g");

  workerNodes.forEach((worker, idx) => {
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

  nodesGroup.append(draw(leadNode, colLeadX, centerY), draw(verifierNode, colVerifierX, centerY));

  svg.append(edgesGroup, nodesGroup);
  return svg;
}

const STATE_LABELS: Record<NormalizedNodeState, string> = {
  working: "Working",
  done: "Done",
  error: "Error",
  waiting: "Waiting",
};

const STATE_COLORS: Record<NormalizedNodeState, string> = {
  working: "#D97757",
  done: "#2EA043",
  error: "#E5534B",
  waiting: "#78766F",
};

function drawMemberNode(
  member: TeamMember,
  x: number,
  y: number,
  { w, h, compact }: NodeSize,
  isSelected: boolean,
  onSelectMember?: (name: string) => void
): SVGGElement {
  const state = classifyMemberStatus(member.status);
  const color = STATE_COLORS[state];
  const stateLabel = member.status === "stopped" ? "Stopped" : STATE_LABELS[state];
  const handle = `@${stripAt(member.name)}`;
  const g = createSvgEl("g", {
    class: `cc-node-group status-${state}${isSelected ? " is-selected" : ""}`,
    transform: `translate(${x}, ${y})`,
  });

  const tooltip = createSvgEl("title");
  tooltip.textContent = `${handle} · ${stateLabel}\n${member.taskTitle || member.model}`;
  g.append(
    tooltip,
    createSvgEl("rect", { x: 0, y: 0, width: w, height: h, rx: 8, ry: 8, class: "cc-node-box" })
  );

  const dotX = compact ? 10 : 14;
  const dotY = compact ? h / 2 : 15;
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
  name.textContent = truncate(handle, compact ? 14 : 23);
  g.appendChild(name);

  if (!compact) {
    const detail = createSvgEl("text", { x: 11, y: 33, fill: "currentColor", "font-size": "10" });
    const status = createSvgEl("tspan", { fill: color, "font-weight": "700" });
    status.textContent = stateLabel;
    const task = createSvgEl("tspan", { opacity: "0.68" });
    task.textContent = `  ${truncate(member.taskTitle || member.model, 24)}`;
    detail.append(status, task);
    g.appendChild(detail);
  }

  if (onSelectMember) {
    const select = () => onSelectMember(member.name);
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

function stripAt(name: string): string {
  return name.replace(/^@+/, "");
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}
