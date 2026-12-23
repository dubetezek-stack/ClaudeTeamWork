/**
 * What the Claude agents of one run already read and changed, so that an agent that starts later
 * gets that code in its prompt instead of reading it again. Kept in memory only.
 * Nothing in this file may make a run fail: on an error the agents just get less code.
 */
import fs from "node:fs";
import path from "node:path";
import type { FileRef } from "./shared-context";

const MAX_LINES = 160;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 300;
const MAX_REFS = 20;
/** Lines around a change that the verifier gets. */
const VERIFIER_MARGIN = 8;

interface Entry {
  member: string;
  kind: "read" | "change";
  file: string;
  /** The kept lines joined with "\n", so they can be found again after the file moved. */
  text: string;
  /** Where the text was when it was seen, 1-based. */
  line: number;
}

interface Range {
  file: string;
  from: number;
  to: number;
  notes: string[];
  /** Position in the pool: higher is newer. */
  age: number;
}

const normalize = (text: string) => text.replace(/\r\n/g, "\n");
const memberName = (member: string) => member.replace(/^@+/, "");

/** The lines of a text, without the empty one after a final newline. */
function toLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !/^\.\.(?:[\\/]|$)/.test(relative) && !path.isAbsolute(relative);
}

function maySecret(file: string): boolean {
  return /^(?:\.env.*|credentials.*|.*\.pem|.*\.key)$/i.test(path.basename(file));
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

/** The line where `text` starts in `content`, the nearest to `near` when it is there twice. */
function findLine(content: string, text: string, near: number, wholeLines: boolean): number | null {
  let best: number | null = null;
  let line = 1;
  let counted = 0;
  for (let at = content.indexOf(text); at !== -1; at = content.indexOf(text, at + 1)) {
    const end = at + text.length;
    if (wholeLines && ((at > 0 && content[at - 1] !== "\n") || (end < content.length && content[end] !== "\n"))) {
      continue;
    }
    for (; counted < at; counted++) if (content[counted] === "\n") line++;
    if (best === null || Math.abs(line - near) < Math.abs(best - near)) best = line;
  }
  return best;
}

/** True when `name` stands in `text` as a path of its own, not as a part of a longer one. */
function isNamed(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w./-])(?:\\./)?${escaped}(?![\\w/-]|\\.\\w)`).test(text);
}

export class ReadPool {
  private readonly root: string;
  /** Oldest first. */
  private entries: Entry[] = [];

  constructor(workspacePath: string) {
    this.root = path.resolve(workspacePath || ".");
  }

  /** Call for each Claude tool_use, before the tool runs: it needs the file as it still is. */
  observe(member: string, tool: string, input: Record<string, unknown>): void {
    try {
      if (tool !== "Read" && tool !== "Edit" && tool !== "MultiEdit" && tool !== "Write") return;
      const file = this.toFile(input.file_path);
      if (file === null) return;
      if (tool === "Read") {
        this.observeRead(member, file, input.offset, input.limit);
        return;
      }
      const content = this.load(file);
      // A file that is there but may not be read: keep nothing of it. Write may create a new one.
      if (content === null && fs.existsSync(path.join(this.root, file))) return;
      if (tool === "Write") {
        this.addChange(member, file, input.content, 1);
        return;
      }
      const edits = tool === "Edit" ? [input] : Array.isArray(input.edits) ? input.edits : [];
      for (const edit of edits as Array<Record<string, unknown> | null>) {
        const old = typeof edit?.old_string === "string" ? normalize(edit.old_string) : "";
        const at = old && content !== null ? content.indexOf(old) : -1;
        this.addChange(member, file, edit?.new_string, at === -1 ? 1 : lineAt(content as string, at));
      }
    } catch {
      // Less context is fine
    }
  }

  /** Reads and changes of the members in `from`, for the files the worker owns or is told about. */
  refsForWorker(from: string[], instructions: string, ownedFiles: string[], skipFiles: string[]): FileRef[] {
    try {
      const members = new Set(from.map(memberName));
      const owned = ownedFiles.map((file) => this.relative(file));
      const skipped = new Set(skipFiles.map((file) => this.relative(file)));
      const text = instructions.split(this.root + path.sep).join("");

      const sameName = new Map<string, Set<string>>();
      for (const { file } of this.entries) {
        const name = path.posix.basename(file);
        sameName.set(name, (sameName.get(name) ?? new Set()).add(file));
      }
      const wanted = (file: string) => {
        if (skipped.has(file)) return false;
        if (owned.some((own) => own === file || (own.endsWith("/") && file.startsWith(own)))) return true;
        const name = path.posix.basename(file);
        return isNamed(text, file) || (sameName.get(name)?.size === 1 && isNamed(text, name));
      };
      return this.refs((entry) => members.has(memberName(entry.member)) && wanted(entry.file), 0);
    } catch {
      return [];
    }
  }

  /** The changes of all members, with some lines around them. */
  refsForVerifier(): FileRef[] {
    try {
      return this.refs((entry) => entry.kind === "change", VERIFIER_MARGIN);
    } catch {
      return [];
    }
  }

  private observeRead(member: string, file: string, offset: unknown, limit: unknown): void {
    const content = this.load(file);
    if (content === null) return;
    const lines = toLines(content);
    const from = Math.max(1, Math.floor(Number(offset)) || 1);
    const count = Math.floor(Number(limit));
    const kept = lines.slice(from - 1, count > 0 ? from - 1 + count : lines.length);
    if (kept.length > MAX_LINES) return;
    this.add({ member, kind: "read", file, text: kept.join("\n"), line: from });
  }

  private addChange(member: string, file: string, text: unknown, line: number): void {
    if (typeof text !== "string" || !text.trim()) return;
    if (text.length > MAX_FILE_BYTES || text.includes("\0")) return;
    const kept = toLines(normalize(text)).slice(0, MAX_LINES).join("\n");
    this.add({ member, kind: "change", file, text: kept, line });
  }

  private add(entry: Entry): void {
    if (!entry.text.trim()) return;
    // Seen again: it only becomes the newest
    this.entries = this.entries.filter(
      (old) =>
        old.member !== entry.member || old.kind !== entry.kind || old.file !== entry.file || old.text !== entry.text,
    );
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
  }

  /** A path relative to the workspace with "/". */
  private relative(file: string): string {
    const relative = path.relative(this.root, path.resolve(this.root, file)).split(path.sep).join("/");
    return /[\\/]$/.test(file) ? `${relative}/` : relative;
  }

  /** The same, or null for anything outside the workspace (also through links) or that may hold secrets. */
  private toFile(file: unknown): string | null {
    if (typeof file !== "string" || !file) return null;
    const target = path.resolve(this.root, file);
    if (!isInside(this.root, target) || maySecret(target)) return null;
    // A new file does not exist yet: check the closest folder that does
    let existing = target;
    while (existing !== this.root && !fs.existsSync(existing)) existing = path.dirname(existing);
    const realRoot = fs.realpathSync(this.root);
    const real = fs.realpathSync(existing);
    if (real !== realRoot && !isInside(realRoot, real)) return null;
    if (maySecret(real)) return null;
    return path.relative(this.root, target).split(path.sep).join("/");
  }

  /** The text of a workspace file with "\n", or null when it may not be used. */
  private load(file: string): string | null {
    try {
      // Checked again each time: the file may have become a link since it was seen
      if (this.toFile(file) === null) return null;
      const target = path.join(this.root, file);
      const stat = fs.statSync(target);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
      const content = fs.readFileSync(target, "utf8");
      return content.includes("\0") ? null : normalize(content);
    } catch {
      return null;
    }
  }

  private refs(accept: (entry: Entry) => boolean, margin: number): FileRef[] {
    const files = new Map<string, { content: string; length: number } | null>();
    const found = new Map<string, Range[]>();
    this.entries.forEach((entry, age) => {
      if (!accept(entry)) return;
      let current = files.get(entry.file);
      if (current === undefined) {
        const content = this.load(entry.file);
        current = content === null ? null : { content, length: toLines(content).length };
        files.set(entry.file, current);
      }
      if (current === null) return;
      const line = findLine(current.content, entry.text, entry.line, entry.kind === "read");
      if (line === null) return;
      const ranges = found.get(entry.file) ?? [];
      found.set(entry.file, ranges);
      ranges.push({
        file: entry.file,
        from: Math.max(1, line - margin),
        to: Math.min(current.length, line + entry.text.split("\n").length - 1 + margin),
        notes: [`${entry.kind === "read" ? "read" : "changed"} by @${memberName(entry.member)}`],
        age,
      });
    });

    const merged: Range[] = [];
    for (const ranges of found.values()) {
      ranges.sort((a, b) => a.from - b.from || b.to - a.to);
      let last: Range | undefined;
      for (const range of ranges) {
        // Not merged past the limit of one excerpt, or its end would be cut off
        if (last && range.from <= last.to && (range.to <= last.to || range.to - last.from < MAX_LINES)) {
          last.to = Math.max(last.to, range.to);
          last.age = Math.max(last.age, range.age);
          last.notes = [...new Set([...last.notes, ...range.notes])];
        } else {
          merged.push((last = range));
        }
      }
    }
    return merged
      .sort((a, b) => b.age - a.age)
      .slice(0, MAX_REFS)
      .map(({ file, from, to, notes }) => ({ file, from, to, note: notes.join(", ") }));
  }
}
