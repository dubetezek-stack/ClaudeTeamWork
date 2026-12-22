/* ==========================================================================
   Claude Code + Teamwork — Safe DOM Markdown & Unified Diff Renderer
   100% DOM-constructed (zero unescaped innerHTML, zero XSS).
   ========================================================================== */

import { copyTextSafe } from "./bridge";

export interface MarkdownRenderCallbacks {
  onOpenFile?: (filePath: string) => void;
  onOpenUrl?: (url: string) => void;
}

const FILE_LIKE_REGEX =
  /^(?:\/[A-Za-z0-9._~/-]+\.[A-Za-z0-9]{1,10}|[A-Za-z]:[\\/][A-Za-z0-9._~\\/-]+\.[A-Za-z0-9]{1,10}|(?:\.{0,2}\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,10}|[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|py|rs|go|java|rb|sh|ps1|yml|yaml|toml))(?:[:#]L?\d+(?::\d+|-\d+)?)?$/;

export function looksLikeFilePath(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length < 3 || trimmed.length > 260) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  return FILE_LIKE_REGEX.test(trimmed);
}

export function createFileLinkButton(
  filePath: string,
  onOpenFile?: (path: string) => void,
  labelOverride?: string
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cc-file-link";
  btn.title = `Open ${filePath} in Antigravity side pane`;
  btn.textContent = labelOverride || formatCompactPath(filePath);
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (onOpenFile) {
      onOpenFile(filePath);
    }
  });
  return btn;
}

export function formatCompactPath(rawPath: string): string {
  const norm = rawPath.replace(/\\/g, "/");
  const parts = norm.split("/").filter(Boolean);
  if (parts.length <= 3) return rawPath;
  return `…/${parts.slice(-3).join("/")}`;
}

/**
 * Renders Markdown text safely into a DocumentFragment / HTMLElement container.
 */
export function renderMarkdown(
  markdown: string,
  callbacks: MarkdownRenderCallbacks = {}
): HTMLElement {
  const container = document.createElement("div");
  container.className = "cc-md";

  if (!markdown) return container;

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 1. Fenced code block ```lang
    const fenceMatch = line.match(/^\s*```([A-Za-z0-9_+.-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || "code";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // skip closing fence

      const codeText = codeLines.join("\n");
      if (lang.toLowerCase() === "diff" || lang.toLowerCase() === "patch") {
        container.appendChild(renderDiffBlock(codeText));
      } else {
        container.appendChild(createCodeBlock(codeText, lang));
      }
      continue;
    }

    // 2. Empty line
    if (!line.trim()) {
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      container.appendChild(document.createElement("hr"));
      i++;
      continue;
    }

    // 4. Heading (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      const h = document.createElement(`h${level}`);
      appendInlineNodes(h, headingMatch[2], callbacks);
      container.appendChild(h);
      i++;
      continue;
    }

    // 5. Blockquote (> ...)
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      const bq = document.createElement("blockquote");
      appendInlineNodes(bq, quoteLines.join("\n"), callbacks);
      container.appendChild(bq);
      continue;
    }

    // 6. Unordered list (- / * )
    if (/^\s*[-*]\s+/.test(line)) {
      const ul = document.createElement("ul");
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInlineNodes(li, lines[i].replace(/^\s*[-*]\s+/, ""), callbacks);
        ul.appendChild(li);
        i++;
      }
      container.appendChild(ul);
      continue;
    }

    // 7. Ordered list (1. )
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement("ol");
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInlineNodes(li, lines[i].replace(/^\s*\d+\.\s+/, ""), callbacks);
        ol.appendChild(li);
        i++;
      }
      container.appendChild(ol);
      continue;
    }

    // 8. Paragraph (collect contiguous plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^\s*```/.test(lines[i]) &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = document.createElement("p");
    paraLines.forEach((pl, idx) => {
      if (idx > 0) p.appendChild(document.createElement("br"));
      appendInlineNodes(p, pl, callbacks);
    });
    container.appendChild(p);
  }

  return container;
}

function createCodeBlock(code: string, lang: string): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "cc-code-block";

  const head = document.createElement("div");
  head.className = "cc-code-block-head";

  const langSpan = document.createElement("span");
  langSpan.textContent = lang || "code";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "cc-btn-xs";
  copyBtn.textContent = "Copy";
  copyBtn.addEventListener("click", async () => {
    const ok = await copyTextSafe(code);
    copyBtn.textContent = ok ? "Copied ✓" : "Copy";
    setTimeout(() => {
      copyBtn.textContent = "Copy";
    }, 1500);
  });

  head.append(langSpan, copyBtn);

  const pre = document.createElement("pre");
  const codeEl = document.createElement("code");
  codeEl.textContent = code;
  pre.appendChild(codeEl);

  wrap.append(head, pre);
  return wrap;
}

const INLINE_TOKEN_REGEX =
  /(`[^`\n]+`|\[([^\]]+)\]\((https?:\/\/[^\s)]+|file:\/\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*\n]+)\*)/g;

function appendInlineNodes(
  parent: HTMLElement,
  text: string,
  callbacks: MarkdownRenderCallbacks
): void {
  let lastIdx = 0;
  INLINE_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_TOKEN_REGEX.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }

    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      const inner = token.slice(1, -1);
      if (callbacks.onOpenFile && looksLikeFilePath(inner)) {
        parent.appendChild(createFileLinkButton(inner, callbacks.onOpenFile, inner));
      } else {
        const code = document.createElement("code");
        code.className = "cc-inline-code";
        code.textContent = inner;
        parent.appendChild(code);
      }
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const href = match[3];
      if (href.startsWith("file://") && callbacks.onOpenFile) {
        parent.appendChild(createFileLinkButton(href, callbacks.onOpenFile, label));
      } else {
        const linkBtn = document.createElement("button");
        linkBtn.type = "button";
        linkBtn.className = "cc-md-link";
        linkBtn.title = href;
        linkBtn.textContent = label;
        linkBtn.addEventListener("click", () => {
          if (callbacks.onOpenUrl) {
            callbacks.onOpenUrl(href);
          }
        });
        parent.appendChild(linkBtn);
      }
    } else if (match[4] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[4];
      parent.appendChild(strong);
    } else if (match[5] !== undefined) {
      const em = document.createElement("em");
      em.textContent = match[5];
      parent.appendChild(em);
    }

    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

/**
 * Renders a unified diff string with green (+) and red (-) lines.
 */
export function renderDiffBlock(diffText: string): HTMLElement {
  const box = document.createElement("div");
  box.className = "cc-diff-box";

  const lines = diffText.replace(/\r\n/g, "\n").split("\n");
  for (const rawLine of lines) {
    const row = document.createElement("div");
    row.className = "cc-diff-line";

    const gutter = document.createElement("span");
    gutter.className = "cc-diff-gutter";

    const content = document.createElement("span");

    if (rawLine.startsWith("@@")) {
      row.classList.add("is-hunk");
      gutter.textContent = "@";
      content.textContent = rawLine;
    } else if (rawLine.startsWith("+++") || rawLine.startsWith("---")) {
      row.classList.add("is-meta");
      gutter.textContent = " ";
      content.textContent = rawLine;
    } else if (rawLine.startsWith("+")) {
      row.classList.add("is-add");
      gutter.textContent = "+";
      content.textContent = rawLine.slice(1);
    } else if (rawLine.startsWith("-")) {
      row.classList.add("is-del");
      gutter.textContent = "-";
      content.textContent = rawLine.slice(1);
    } else {
      gutter.textContent = " ";
      content.textContent = rawLine.startsWith(" ") ? rawLine.slice(1) : rawLine;
    }

    row.append(gutter, content);
    box.appendChild(row);
  }

  return box;
}

/**
 * Builds a unified red/green diff fallback if an Edit/Write tool card has
 * old_string/new_string in toolInput without a precomputed diff string.
 */
export function buildFallbackDiffFromInput(
  toolName: string,
  toolInput?: Record<string, unknown> | string
): string | null {
  if (!toolInput || typeof toolInput !== "object") return null;
  const lower = toolName.toLowerCase();

  const oldStr =
    typeof toolInput.old_string === "string"
      ? toolInput.old_string
      : typeof toolInput.oldString === "string"
        ? toolInput.oldString
        : null;
  const newStr =
    typeof toolInput.new_string === "string"
      ? toolInput.new_string
      : typeof toolInput.newString === "string"
        ? toolInput.newString
        : null;

  if (oldStr !== null || newStr !== null) {
    const out: string[] = [];
    if (oldStr) {
      for (const l of oldStr.replace(/\r\n/g, "\n").split("\n")) {
        out.push(`-${l}`);
      }
    }
    if (newStr) {
      for (const l of newStr.replace(/\r\n/g, "\n").split("\n")) {
        out.push(`+${l}`);
      }
    }
    return out.length > 0 ? out.join("\n") : null;
  }

  if (lower === "write" && typeof toolInput.content === "string") {
    const lines = toolInput.content.replace(/\r\n/g, "\n").split("\n");
    const preview = lines.slice(0, 45).map((l) => `+${l}`);
    if (lines.length > 45) {
      preview.push(`@@ ... (${lines.length - 45} more lines written) @@`);
    }
    return preview.join("\n");
  }

  return null;
}
