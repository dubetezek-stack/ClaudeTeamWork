/** Lists and ranks workspace files for the `@` autocomplete of the chat input. */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findProgram } from "./platform";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const CACHE_TTL_MS = 10_000;
const MAX_CACHED_WORKSPACES = 20;
const MAX_WALK_FILES = 20_000;
const BROAD_FOLDER_DEPTH = 3;
const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
export const SKIPPED_NAMES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".venv",
  "__pycache__",
  ".DS_Store",
]);

interface CachedList {
  expiresAt: number;
  files: Promise<string[]>;
}

const listCache = new Map<string, CachedList>();

/** Tracked plus untracked-but-not-ignored files, or null when git cannot answer. */
function listWithGit(root: string): Promise<string[] | null> {
  const git = findProgram("git");
  if (!git) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      git,
      // The project's own .git/config may name a program there, which git would run
      ["-c", "core.fsmonitor=", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      {
        cwd: root,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        // Conflicted files are listed once per stage; nested repositories end in "/".
        const files = new Set(stdout.split("\0"));
        resolve([...files].filter((file) => file && !file.endsWith("/")));
      }
    );
  });
}

/** Breadth-first, so the file cap drops the deepest files rather than random ones. */
async function walkFolder(root: string, maxDepth: number): Promise<string[]> {
  const files: string[] = [];
  let level = [""];
  for (let depth = 1; depth <= maxDepth && level.length > 0; depth += 1) {
    const nextLevel: string[] = [];
    for (const relativeDir of level) {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(path.join(root, relativeDir), {
          withFileTypes: true,
        });
      } catch {
        continue; // unreadable or just removed
      }
      for (const entry of entries) {
        if (SKIPPED_NAMES.has(entry.name)) continue;
        const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
        // Symlinks are neither isDirectory() nor isFile() here, so they are skipped.
        if (entry.isDirectory()) {
          nextLevel.push(relativePath);
        } else if (entry.isFile()) {
          files.push(relativePath);
          if (files.length >= MAX_WALK_FILES) return files;
        }
      }
    }
    level = nextLevel;
  }
  return files;
}

/** The home folder or a whole disk, which is too much to read in full. */
export function isBroadFolder(root: string): boolean {
  return path.parse(root).root === root || path.relative(os.homedir(), root) === "";
}

async function readFileList(root: string): Promise<string[]> {
  const fromGit = await listWithGit(root);
  // Git succeeds with no output when a parent repository ignores this folder.
  if (fromGit && fromGit.length > 0) return fromGit;
  return walkFolder(root, isBroadFolder(root) ? BROAD_FOLDER_DEPTH : Number.POSITIVE_INFINITY);
}

function cachedFileList(root: string): Promise<string[]> {
  const now = Date.now();
  const cached = listCache.get(root);
  if (cached && cached.expiresAt > now) return cached.files;

  // The promise is cached, so keystrokes that arrive meanwhile share one scan.
  const entry: CachedList = {
    expiresAt: Number.POSITIVE_INFINITY,
    files: readFileList(root).finally(() => {
      entry.expiresAt = Date.now() + CACHE_TTL_MS;
    }),
  };
  if (listCache.size >= MAX_CACHED_WORKSPACES) listCache.clear();
  listCache.set(root, entry);
  return entry.files;
}

/** Every file of a workspace, relative and with "/" separators. */
export async function listAllWorkspaceFiles(workspacePath: string): Promise<string[]> {
  return [...(await cachedFileList(path.resolve(workspacePath)))];
}

function isSubsequence(needle: string, haystack: string): boolean {
  let matched = 0;
  for (let i = 0; i < haystack.length && matched < needle.length; i += 1) {
    if (haystack[i] === needle[matched]) matched += 1;
  }
  return matched === needle.length;
}

/** Lower is better; -1 means the file does not match. */
function rankFile(lowerPath: string, query: string): number {
  const basename = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
  if (basename.startsWith(query)) return 0;
  if (basename.includes(query)) return 1;
  if (lowerPath.includes(query)) return 2;
  return isSubsequence(query, lowerPath) ? 3 : -1;
}

/** NFC, because macOS may return file names with decomposed accents. */
function normalizeForMatch(text: string): string {
  return text.normalize("NFC").toLowerCase();
}

/** Workspace-relative paths with "/" separators, best match first. */
export async function listWorkspaceFiles(
  workspacePath: string,
  query = "",
  limit = DEFAULT_LIMIT
): Promise<string[]> {
  if (!workspacePath) return [];
  const max = limit >= 1 ? Math.min(Math.floor(limit), MAX_LIMIT) : DEFAULT_LIMIT;
  const files = await cachedFileList(path.resolve(workspacePath));
  const needle = normalizeForMatch(query.trim().replace(/\\/g, "/"));

  const ranked: { file: string; rank: number }[] = [];
  for (const file of files) {
    const rank = needle
      ? rankFile(normalizeForMatch(file), needle)
      : file.split("/").length;
    if (rank >= 0) ranked.push({ file, rank });
  }
  ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.file.length - b.file.length ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  );
  return ranked.slice(0, max).map(({ file }) => file);
}
