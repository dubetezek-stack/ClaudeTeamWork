const SVG_NS = "http://www.w3.org/2000/svg";

let gradientCount = 0;

/** The symbol of an AI, next to the name of its models. */
export function createAiIcon(provider: "claude" | "gemini", size: number): SVGSVGElement {
  if (provider === "gemini") return createGeminiStarSvg(size);
  return createClaudeSparkSvg(size, "#D97757");
}

/** Its look is set on the paths, because the styles of the chat input change every `svg` in it. */
export function createClaudeSparkSvg(size: number, color = "currentColor"): SVGSVGElement {
  const svg = createSvg(size);
  const look = { stroke: color, "stroke-width": "2.1", "stroke-linecap": "round" };
  for (const d of ["M12 2v20", "M2 12h20", "M4.9 4.9l14.2 14.2", "M19.1 4.9L4.9 19.1"]) {
    svg.appendChild(createSvgPart("path", { d, ...look }));
  }
  return svg;
}

function createGeminiStarSvg(size: number): SVGSVGElement {
  // One per icon: a gradient inside a hidden icon would not paint the others that share its ID
  const id = `cc-gemini-gradient-${++gradientCount}`;
  const gradient = createSvgPart("linearGradient", { id, x1: "0", y1: "1", x2: "1", y2: "0" });
  gradient.append(
    createSvgPart("stop", { offset: "0", "stop-color": "#4285F4" }),
    createSvgPart("stop", { offset: "1", "stop-color": "#A66BF0" })
  );
  const star = createSvgPart("path", {
    d: "M12 1C12.9 7.6 16.4 11.1 23 12 16.4 12.9 12.9 16.4 12 23 11.1 16.4 7.6 12.9 1 12 7.6 11.1 11.1 7.6 12 1Z",
    fill: `url(#${id})`,
    stroke: "none",
  });
  const svg = createSvg(size);
  svg.append(gradient, star);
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
