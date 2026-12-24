const SVG_NS = "http://www.w3.org/2000/svg";

let gradientCount = 0;

export type AiIcon = "claude" | "gemini" | "orchestrator";

/** The symbol of an AI, next to the name of its models. */
export function createAiIcon(provider: AiIcon, size: number): SVGSVGElement {
  if (provider === "orchestrator") return createOrchestratorSvg(size);
  if (provider === "gemini") return createGeminiStarSvg(size);
  return createClaudeColorSvg(size);
}

/** Ten rounded rays that widen outwards, every other one shorter. */
const CLAUDE_SPARK = Array.from({ length: 10 }, (_, i) => {
  const angle = ((i * 36 - 90) * Math.PI) / 180;
  const end = (i % 2 ? 9.4 : 11.2) - 1.25;
  const at = (along: number, across: number) =>
    [
      12 + along * Math.cos(angle) - across * Math.sin(angle),
      12 + along * Math.sin(angle) + across * Math.cos(angle),
    ]
      .map((n) => n.toFixed(2))
      .join(" ");
  return `M${at(0, -0.7)}L${at(end, -1.25)}A1.25 1.25 0 0 1 ${at(end, 1.25)}L${at(0, 0.7)}Z`;
}).join("");

/** Its look is set on the path, because the styles of the chat input change every `svg` in it. */
export function createClaudeSparkSvg(size: number, color = "currentColor"): SVGSVGElement {
  const svg = createSvg(size);
  svg.appendChild(createSvgPart("path", { d: CLAUDE_SPARK, fill: color, stroke: "none" }));
  return svg;
}

function createClaudeColorSvg(size: number): SVGSVGElement {
  const { gradient, fill } = createGradient("claude", "#C8502B", "#F7A878");
  const svg = createClaudeSparkSvg(size, fill);
  svg.prepend(gradient);
  return svg;
}

/** From the bottom left to the top right. */
function createGradient(name: string, from: string, to: string): { gradient: SVGElement; fill: string } {
  // One per icon: a gradient inside a hidden icon would not paint the others that share its ID
  const id = `cc-${name}-gradient-${++gradientCount}`;
  const gradient = createSvgPart("linearGradient", { id, x1: "0", y1: "1", x2: "1", y2: "0" });
  gradient.append(
    createSvgPart("stop", { offset: "0", "stop-color": from }),
    createSvgPart("stop", { offset: "1", "stop-color": to })
  );
  return { gradient, fill: `url(#${id})` };
}

function createGeminiStarSvg(size: number): SVGSVGElement {
  const { gradient, fill } = createGradient("gemini", "#4285F4", "#A66BF0");
  const star = createSvgPart("path", {
    d: "M12 1C12.9 7.6 16.4 11.1 23 12 16.4 12.9 12.9 16.4 12 23 11.1 16.4 7.6 12.9 1 12 7.6 11.1 11.1 7.6 12 1Z",
    fill,
    stroke: "none",
  });
  const svg = createSvg(size);
  svg.append(gradient, star);
  return svg;
}

/** Several AIs working together. */
function createOrchestratorSvg(size: number): SVGSVGElement {
  const svg = createSvg(size);
  for (const [cx, cy, fill] of [
    ["12", "7", "#34A853"],
    ["7", "15.5", "#EA4335"],
    ["17", "15.5", "#4285F4"],
  ]) {
    svg.appendChild(createSvgPart("circle", { cx, cy, r: "5.6", fill, stroke: "none" }));
  }
  svg.appendChild(
    createSvgPart("circle", { cx: "12", cy: "12.7", r: "2.6", fill: "#FBBC04", stroke: "none" })
  );
  return svg;
}

function createSvg(size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  return svg;
}

function createSvgPart(tag: string, attributes: Record<string, string>): SVGElement {
  const part = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
  return part;
}
