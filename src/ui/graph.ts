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

export function renderPipelineGraph(
  members: TeamMember[],
  runStatus: string,
  onSelectMember?: (memberName: string) => void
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

  const nodeW = 162;
  const nodeH = 44;
  const gapY = 10;
  const padX = 14;
  const padY = 10;

  const colLeadX = padX;
  const colWorkerX = 258;
  const colVerifierX = 502;
  const totalWidth = colVerifierX + nodeW + padX;

  const workersStackH =
    workerNodes.length * nodeH + Math.max(0, workerNodes.length - 1) * gapY;
  const totalHeight = Math.max(nodeH + padY * 2, workersStackH + padY * 2);

  const svg = createSvgEl("svg", {
    class: "cc-pipeline-svg",
    viewBox: `0 0 ${totalWidth} ${totalHeight}`,
    role: "img",
    "aria-label": "Teamwork multi-agent execution pipeline",
  });

  const centerY = totalHeight / 2 - nodeH / 2;
  const leadState = classifyMemberStatus(leadNode.status);
  const verifierState = classifyMemberStatus(verifierNode.status);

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

    nodesGroup.appendChild(
      drawMemberNode(worker, colWorkerX, wy, nodeW, nodeH, onSelectMember)
    );
  });

  nodesGroup.appendChild(
    drawMemberNode(leadNode, colLeadX, centerY, nodeW, nodeH, onSelectMember)
  );
  nodesGroup.appendChild(
    drawMemberNode(
      verifierNode,
      colVerifierX,
      centerY,
      nodeW,
      nodeH,
      onSelectMember
    )
  );

  svg.append(edgesGroup, nodesGroup);
  return svg;
}

function drawMemberNode(
  member: TeamMember,
  x: number,
  y: number,
  w: number,
  h: number,
  onSelectMember?: (name: string) => void
): SVGGElement {
  const state = classifyMemberStatus(member.status);
  const g = createSvgEl("g", {
    class: `cc-node-group status-${state}`,
    transform: `translate(${x}, ${y})`,
  });

  const rect = createSvgEl("rect", {
    x: 0,
    y: 0,
    width: w,
    height: h,
    rx: 8,
    ry: 8,
    class: "cc-node-box",
  });
  g.appendChild(rect);

  const dotColor =
    state === "working"
      ? "#D97757"
      : state === "done"
        ? "#2EA043"
        : state === "error"
          ? "#E5534B"
          : "#78766F";

  if (state === "working") {
    const halo = createSvgEl("circle", {
      cx: 15,
      cy: 16,
      r: 7,
      fill: "rgba(217, 119, 87, 0.25)",
    });
    g.appendChild(halo);
  }

  const dot = createSvgEl("circle", {
    cx: 15,
    cy: 16,
    r: 4,
    fill: dotColor,
  });
  g.appendChild(dot);

  const handleLabel = `@${stripAt(member.name)}`;
  const titleText = createSvgEl("text", {
    x: 26,
    y: 19,
    fill: "currentColor",
    "font-size": "11.5",
    "font-weight": "700",
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  });
  titleText.textContent = truncate(handleLabel, 17);
  g.appendChild(titleText);

  const statusTag = createSvgEl("text", {
    x: w - 8,
    y: 18,
    fill: dotColor,
    "font-size": "9.5",
    "font-weight": "700",
    "text-anchor": "end",
  });
  statusTag.textContent = state.toUpperCase();
  g.appendChild(statusTag);

  const subText = createSvgEl("text", {
    x: 12,
    y: 34,
    fill: "currentColor",
    opacity: "0.68",
    "font-size": "10",
  });
  subText.textContent = truncate(member.taskTitle || member.model, 24);
  g.appendChild(subText);

  if (onSelectMember) {
    g.addEventListener("click", () => {
      onSelectMember(member.name);
    });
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
