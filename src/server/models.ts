import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { locateClaudeBinary, preparePrivateDataDir, resolveWindowsCmdJsEntrypoint, writePrivateFile } from "./platform";
import type { DiscoveredModel, ModelFamily, ModelSource } from "./types";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const NEW_BADGE_MS = 45 * 24 * 60 * 60 * 1000;
const VERSIONS_PER_TIER = 3;

export const EVERGREEN_ALIASES: DiscoveredModel[] = [
  {
    id: "default",
    label: "Claude (automatic)",
    family: "alias",
    source: "alias",
    description: "Uses Claude Code's recommended default model automatically",
  },
  {
    id: "sonnet",
    label: "Claude Sonnet (automatic)",
    family: "alias",
    source: "alias",
    description: "Always tracks Anthropic's latest Claude Sonnet release",
  },
  {
    id: "opus",
    label: "Claude Opus (automatic)",
    family: "alias",
    source: "alias",
    description: "Always tracks Anthropic's latest frontier Claude Opus release",
  },
  {
    id: "haiku",
    label: "Claude Haiku (automatic)",
    family: "alias",
    source: "alias",
    description: "Always tracks Anthropic's fastest Claude Haiku release",
  },
  {
    id: "opusplan",
    label: "Opus Plan + Sonnet Execute",
    family: "alias",
    source: "alias",
    description: "Architects with Claude Opus, executes edits with Claude Sonnet",
  },
];

export const BASELINE_MODELS: DiscoveredModel[] = [
  {
    id: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    family: "opus",
    source: "baseline",
    description: "Frontier reasoning & complex architecture",
    createdAt: "2026-02-01T00:00:00.000Z",
  },
  {
    id: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    family: "sonnet",
    source: "baseline",
    description: "Balanced daily coding & agentic execution",
    createdAt: "2026-02-15T00:00:00.000Z",
  },
  {
    id: "claude-haiku-4-5-20251001",
    label: "Claude Haiku 4.5 (2025-10-01)",
    family: "haiku",
    source: "baseline",
    description: "High-speed low-latency coding tasks",
    createdAt: "2025-10-01T00:00:00.000Z",
  },
  {
    id: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    family: "haiku",
    source: "baseline",
    description: "Fast lightweight Claude Haiku 4.5",
    createdAt: "2025-10-01T00:00:00.000Z",
  },
  {
    id: "claude-opus-4-5-20251101",
    label: "Claude Opus 4.5 (2025-11-01)",
    family: "opus",
    source: "baseline",
    createdAt: "2025-11-01T00:00:00.000Z",
  },
  {
    id: "claude-sonnet-4-5-20250929",
    label: "Claude Sonnet 4.5 (2025-09-29)",
    family: "sonnet",
    source: "baseline",
    createdAt: "2025-09-29T00:00:00.000Z",
  },
];

const ALIAS_IDS = new Set<string>(EVERGREEN_ALIASES.map((m) => m.id));

const NON_MODEL_WORDS = new Set<string>([
  "code",
  "cli",
  "sdk",
  "api",
  "app",
  "mcp",
  "agent",
  "agents",
  "teamwork",
  "plugin",
  "plugins",
  "desktop",
  "web",
  "request",
  "response",
  "session",
  "version",
  "hook",
  "hooks",
  "test",
  "instant",
  "config",
  "json",
  "md",
  "ai",
  "auth",
  "login",
  "local",
  "server",
  "client",
]);

export function inferModelFamily(modelId: string): ModelFamily {
  const lower = modelId.toLowerCase();
  if (ALIAS_IDS.has(lower)) return "alias";
  if (lower.includes("opus")) return "opus";
  if (lower.includes("sonnet")) return "sonnet";
  if (lower.includes("haiku")) return "haiku";
  return "other";
}

/**
 * Formats a canonical model ID such as `claude-sonnet-4-6` or `claude-sonnet-6-0-20270501`
 * into a human-friendly display label (`Claude Sonnet 4.6`, `Claude Sonnet 6.0 (2027-05-01)`).
 */
export function formatModelLabel(modelId: string): string {
  const trimmed = modelId.trim();
  const modernMatch = trimmed.match(
    /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-(\d{4})(\d{2})(\d{2}))?$/i
  );
  if (modernMatch) {
    const [, tierRaw, major, minor, yyyy, mm, dd] = modernMatch;
    const tier = tierRaw.charAt(0).toUpperCase() + tierRaw.slice(1).toLowerCase();
    const ver = minor !== undefined ? `${major}.${minor}` : major;
    const datePart = yyyy ? ` (${yyyy}-${mm}-${dd})` : "";
    return `Claude ${tier} ${ver}${datePart}`;
  }

  const v3Match = trimmed.match(
    /^claude-(\d+)(?:-(\d+))?-([a-z]+)(?:-(\d{4})(\d{2})(\d{2})|-(latest))?$/i
  );
  if (v3Match) {
    const [, major, minor, tierRaw, yyyy, mm, dd, latest] = v3Match;
    const tier = tierRaw.charAt(0).toUpperCase() + tierRaw.slice(1).toLowerCase();
    const ver = minor !== undefined ? `${major}.${minor}` : major;
    const suffix = yyyy ? ` (${yyyy}-${mm}-${dd})` : latest ? " (Latest)" : "";
    return `Claude ${ver} ${tier}${suffix}`;
  }

  return trimmed;
}

/**
 * Computes numeric version score so newer generations (e.g. Claude 6.0, 5.6, 4.7)
 * sort cleanly above older generations.
 */
function computeVersionScore(modelId: string): number {
  const lower = modelId.toLowerCase();
  // claude-<tier>-<major>[-<minor>][-<yyyymmdd>]
  const m1 = lower.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?/);
  if (m1) {
    const tierWeight =
      m1[1] === "opus" ? 3 : m1[1] === "sonnet" ? 2 : m1[1] === "haiku" ? 1 : 2;
    const major = parseInt(m1[2], 10);
    const minor = m1[3] ? parseInt(m1[3], 10) : 0;
    const date = m1[4] ? parseInt(m1[4], 10) / 100000000 : 0.9; // undated rolling alias slightly above dated snapshot of same minor
    return major * 10000 + minor * 100 + tierWeight * 10 + date;
  }

  // claude-<major>[-<minor>]-<tier>[-<yyyymmdd>]
  const m2 = lower.match(/^claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)(?:-(\d{8}))?/);
  if (m2) {
    const major = parseInt(m2[1], 10);
    const minor = m2[2] ? parseInt(m2[2], 10) : 0;
    const tierWeight =
      m2[3] === "opus" ? 3 : m2[3] === "sonnet" ? 2 : m2[3] === "haiku" ? 1 : 2;
    const date = m2[4] ? parseInt(m2[4], 10) / 100000000 : 0.9;
    return major * 10000 + minor * 100 + tierWeight * 10 + date;
  }

  return 0;
}

interface ModelVersion {
  tier: string;
  major: number;
  minor: number;
  /** Release date as YYYYMMDD when the ID is a dated snapshot. */
  snapshot?: string;
}

function parseModelVersion(modelId: string): ModelVersion | null {
  const id = modelId.toLowerCase();
  const modern = id.match(/^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-(\d{8}|latest))?$/);
  const legacy = id.match(/^claude-(\d{1,2})(?:-(\d{1,2}))?-([a-z]+)(?:-(\d{8}|latest))?$/);
  if (!modern && !legacy) return null;
  const [tier, major, minor, suffix] = modern
    ? [modern[1], modern[2], modern[3], modern[4]]
    : [legacy![3], legacy![1], legacy![2], legacy![4]];
  return {
    tier,
    major: parseInt(major, 10),
    minor: minor ? parseInt(minor, 10) : 0,
    snapshot: suffix && suffix !== "latest" ? suffix : undefined,
  };
}

/** Which family each alias stands for. */
const ALIAS_FAMILY: Record<string, ModelFamily> = {
  default: "opus",
  opus: "opus",
  opusplan: "opus",
  sonnet: "sonnet",
  haiku: "haiku",
};

/**
 * Turns an alias into the newest version of its family. Models reported by the CLI or
 * the API come first, because the public catalog may list ones this CLI does not know.
 */
export function resolveModelAlias(id: string, models: DiscoveredModel[]): string {
  if (!ALIAS_IDS.has(id)) return id;
  const family = ALIAS_FAMILY[id];
  const candidates = models.flatMap((model) => {
    if (model.family !== family || model.source === "alias" || model.source === "custom") return [];
    const version = parseModelVersion(model.id);
    return version ? [{ model, version }] : [];
  });
  const known = candidates.filter((c) => c.model.source === "cli" || c.model.source === "api");
  const newest = (known.length ? known : candidates).sort(
    (a, b) => b.version.major - a.version.major || b.version.minor - a.version.minor
  )[0];
  return newest?.model.id ?? id;
}

/** Uses the known release date, or the date inside a snapshot ID such as `-20261115`. */
function releaseTime(modelId: string, createdAt?: string): number | null {
  const known = createdAt ? Date.parse(createdAt) : NaN;
  if (!Number.isNaN(known)) return known;
  const snap = parseModelVersion(modelId)?.snapshot;
  if (!snap) return null;
  const ts = Date.parse(`${snap.slice(0, 4)}-${snap.slice(4, 6)}-${snap.slice(6, 8)}T00:00:00Z`);
  return Number.isNaN(ts) ? null : ts;
}

/**
 * Decides the `NEW` badge: released in the last 45 days or, when the release date is
 * unknown, first seen on this computer in the last 45 days (after the initial sync).
 */
export function isModelNew(
  modelId: string,
  createdAt?: string,
  firstSeenAt?: string,
  now = Date.now()
): boolean {
  const since = releaseTime(modelId, createdAt) ?? (firstSeenAt ? Date.parse(firstSeenAt) : NaN);
  return !Number.isNaN(since) && now - since < NEW_BADGE_MS;
}

/**
 * Reduces everything discovered to what is worth choosing from: one entry per version,
 * the latest versions of each tier, and nothing older than the previous generation.
 * `keepIds` (custom models and models selected in the settings) are always kept.
 */
export function selectRelevantModels(
  models: DiscoveredModel[],
  keepIds: ReadonlySet<string>
): DiscoveredModel[] {
  const byVersion = new Map<string, { version: ModelVersion; model: DiscoveredModel }>();
  for (const model of models) {
    const version = parseModelVersion(model.id);
    if (!version) continue;
    const key = `${version.tier}-${version.major}-${version.minor}`;
    const current = byVersion.get(key);
    if (!current) {
      byVersion.set(key, { version, model });
      continue;
    }
    // Prefer the undated ID, which is the shortest, and keep any release date we know.
    const [best, other] =
      model.id.length < current.model.id.length
        ? [{ version, model }, current]
        : [current, { version, model }];
    byVersion.set(key, {
      version: best.version,
      model: {
        ...best.model,
        createdAt: best.model.createdAt ?? other.model.createdAt,
        description: best.model.description ?? other.model.description,
      },
    });
  }

  const versions = [...byVersion.values()].sort(
    (a, b) => b.version.major - a.version.major || b.version.minor - a.version.minor
  );
  const newestMajor = versions[0]?.version.major ?? 0;
  const perTier = new Map<string, number>();
  const selected = new Map<string, DiscoveredModel>();
  for (const { version, model } of versions) {
    const count = perTier.get(version.tier) ?? 0;
    if (version.major < newestMajor - 1 || count >= VERSIONS_PER_TIER) continue;
    perTier.set(version.tier, count + 1);
    selected.set(model.id, model);
  }
  for (const model of models) {
    if (keepIds.has(model.id) && !selected.has(model.id)) selected.set(model.id, model);
  }
  return [...selected.values()];
}

/**
 * Normalizes raw candidate strings from binaries, configs, or OpenRouter into
 * canonical Anthropic CLI model IDs, returning null if it's a false positive.
 */
export function normalizeScannedModelCandidate(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;

  if (s.toLowerCase().startsWith("anthropic/")) {
    s = s.slice("anthropic/".length);
  }
  // Strip OpenRouter variant tags like `:thinking`, `:beta`, `:free`
  const colonIdx = s.indexOf(":");
  if (colonIdx !== -1) {
    s = s.slice(0, colonIdx);
  }

  // If `.` is followed by letters (binary concatenation like `5.anthropic`), truncate at `.`
  const alphaDotIdx = s.search(/\.[a-z]/i);
  if (alphaDotIdx !== -1) {
    s = s.slice(0, alphaDotIdx);
  }

  // Convert version dots between digits `4.6` -> `4-6`
  s = s.replace(/(\d)\.(\d)/g, "$1-$2");
  // Trim trailing punctuation
  s = s.replace(/[-._]+$/g, "").toLowerCase();
  // Strip AWS Bedrock `-v1` / `-v2` suffix
  s = s.replace(/-v\d+$/, "");

  if (!s.startsWith("claude-")) return null;
  if (ALIAS_IDS.has(s)) return null;

  // Modern Claude 4 / 5 / 6+ naming: claude-<tier>-<major>[-<minor>][-<yyyymmdd>|latest]
  const modern = s.match(
    /^claude-([a-z]{3,12})-(\d{1,2})(?:-(\d{1,2}))?(?:-(\d{8}|latest))?$/
  );
  if (modern) {
    const tier = modern[1];
    const major = parseInt(modern[2], 10);
    if (NON_MODEL_WORDS.has(tier)) return null;
    if (major < 3 || major > 99) return null;
    return s;
  }

  // Claude 3.x+ naming: claude-<major>[-<minor>]-<tier>[-<yyyymmdd>|latest]
  const legacy3 = s.match(
    /^claude-([3-9])(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-(\d{8}|latest))?$/
  );
  if (legacy3) {
    return s;
  }

  return null;
}

const binaryScanMemoryCache = new Map<string, string[]>();

/**
 * Streams a file in 2 MiB chunks (with 128-byte boundary overlap) to extract
 * canonical `claude-*` model IDs safely even from 300+ MiB native Claude binaries
 * using minimal memory.
 */
export function scanFileForClaudeModels(filePath: string): string[] {
  let realPath = filePath;
  try {
    realPath = fs.realpathSync(filePath);
  } catch {
    // keep original path
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 600 * 1024 * 1024) {
      return [];
    }
  } catch {
    return [];
  }

  const cacheKey = `${realPath}:${stat.size}:${stat.mtimeMs}`;
  const memo = binaryScanMemoryCache.get(cacheKey);
  if (memo) return memo;

  const found = new Set<string>();
  const CHUNK_SIZE = 2 * 1024 * 1024;
  const OVERLAP = 128;
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, stat.size));

  // Case-sensitive lowercase pattern avoids concatenating capitalized words (e.g. `Claude`, `May`)
  // adjacent to model IDs inside native binary string tables.
  const lowerPattern = /\bclaude-(?:opus|sonnet|haiku|[a-z]{3,12}|[3-9])[-a-z0-9.]{1,48}/g;
  // Quoted case-insensitive pattern catches uppercase model strings inside JSON/JS scripts.
  const quotedPattern = /["'](claude-(?:opus|sonnet|haiku|[a-z]{3,12}|[3-9])[-a-z0-9.]{1,48})["']/gi;

  let fd: number | null = null;
  try {
    fd = fs.openSync(realPath, "r");
    let offset = 0;
    let tail = "";

    while (offset < stat.size) {
      const toRead = Math.min(buf.length, stat.size - offset);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;

      const text = tail + buf.toString("latin1", 0, bytesRead);

      let m: RegExpExecArray | null;
      lowerPattern.lastIndex = 0;
      while ((m = lowerPattern.exec(text)) !== null) {
        const norm = normalizeScannedModelCandidate(m[0]);
        if (norm) found.add(norm);
      }

      quotedPattern.lastIndex = 0;
      while ((m = quotedPattern.exec(text)) !== null) {
        const norm = normalizeScannedModelCandidate(m[1]);
        if (norm) found.add(norm);
      }

      tail = text.slice(-OVERLAP);
      offset += bytesRead;
    }
  } catch {
    // ignore unreadable binary
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  const result = Array.from(found);
  // Bound cache size
  if (binaryScanMemoryCache.size > 12) {
    binaryScanMemoryCache.clear();
  }
  binaryScanMemoryCache.set(cacheKey, result);
  return result;
}

/**
 * Introspects local Claude CLI binary/bundle plus `~/.claude/settings.json` and `~/.claude.json`.
 */
export function discoverLocalCliModels(): {
  models: DiscoveredModel[];
  checked: string[];
} {
  const checked: string[] = [];
  const ids = new Set<string>();
  const home = os.homedir();
  const isMockActive = Boolean(process.env.CLAUDE_TEAMWORK_MOCK_BIN?.trim());

  const binaryPath = locateClaudeBinary();
  if (binaryPath) {
    checked.push(`cli:${path.basename(binaryPath)}`);
    for (const id of scanFileForClaudeModels(binaryPath)) {
      ids.add(id);
    }
    if (binaryPath.toLowerCase().endsWith(".cmd") || binaryPath.toLowerCase().endsWith(".bat")) {
      const jsEntry = resolveWindowsCmdJsEntrypoint(binaryPath);
      if (jsEntry) {
        for (const id of scanFileForClaudeModels(jsEntry)) {
          ids.add(id);
        }
      }
    }
  }

  if (!isMockActive) {
    const configFiles = [
      path.join(home, ".claude", "settings.json"),
      path.join(home, ".claude.json"),
    ];
    for (const cfgPath of configFiles) {
      try {
        if (fs.existsSync(cfgPath) && fs.statSync(cfgPath).size < 5 * 1024 * 1024) {
          checked.push(`config:${path.basename(cfgPath)}`);
          for (const id of scanFileForClaudeModels(cfgPath)) {
            ids.add(id);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  const models: DiscoveredModel[] = Array.from(ids).map((id) => ({
    id,
    label: formatModelLabel(id),
    family: inferModelFamily(id),
    source: "cli" as const,
  }));

  return { models, checked };
}

function httpsGetJson(
  urlStr: string,
  headers: Record<string, string>,
  timeoutMs = 6000
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": "claude-teamwork-plugin/1.0.0",
          ...headers,
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes <= 8 * 1024 * 1024) {
            chunks.push(chunk);
          }
        });
        res.on("end", () => {
          if (statusCode < 200 || statusCode >= 300) {
            reject(new Error(`HTTP ${statusCode} from ${url.hostname}`));
            return;
          }
          try {
            const raw = Buffer.concat(chunks).toString("utf8");
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(err);
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms fetching ${url.hostname}`));
    });
    req.on("error", (err) => reject(err));
    req.end();
  });
}

/**
 * Fetches live model list directly from Anthropic `/v1/models` when an API key is available.
 */
export async function fetchAnthropicApiModels(
  apiKey?: string
): Promise<DiscoveredModel[]> {
  const key = (apiKey?.trim() || process.env.ANTHROPIC_API_KEY?.trim() || "");
  if (!key) return [];

  const body = (await httpsGetJson(
    "https://api.anthropic.com/v1/models?limit=100",
    {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    6000
  )) as { data?: Array<Record<string, unknown>> };

  if (!body || !Array.isArray(body.data)) return [];

  const results: DiscoveredModel[] = [];
  for (const item of body.data) {
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    if (!rawId || !rawId.toLowerCase().startsWith("claude-")) continue;
    const id = rawId.toLowerCase();
    if (ALIAS_IDS.has(id)) continue;

    const displayName =
      typeof item.display_name === "string" && item.display_name.trim()
        ? item.display_name.trim()
        : formatModelLabel(id);
    const createdAt =
      typeof item.created_at === "string" ? item.created_at : undefined;

    results.push({
      id,
      label: displayName,
      family: inferModelFamily(id),
      source: "api",
      createdAt,
    });
  }
  return results;
}

/**
 * Fetches unauthenticated public Claude catalog from OpenRouter (`GET https://openrouter.ai/api/v1/models`)
 * with a 6s timeout so newly launched Claude models appear automatically even without an API key.
 */
export async function fetchPublicCatalogModels(): Promise<DiscoveredModel[]> {
  const body = (await httpsGetJson(
    "https://openrouter.ai/api/v1/models",
    {},
    6000
  )) as { data?: Array<Record<string, unknown>> };

  if (!body || !Array.isArray(body.data)) return [];

  const byId = new Map<string, DiscoveredModel>();
  for (const item of body.data) {
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    if (!rawId.toLowerCase().startsWith("anthropic/claude-")) continue;
    // Skip colon variant duplicates like `:thinking` or `:free` if base exists
    const isVariant = rawId.includes(":");
    const canonicalId = normalizeScannedModelCandidate(rawId);
    if (!canonicalId) continue;
    if (isVariant && byId.has(canonicalId)) continue;

    let createdAt: string | undefined;
    if (typeof item.created === "number" && item.created > 1_000_000_000) {
      createdAt = new Date(item.created * 1000).toISOString();
    }

    const rawName = typeof item.name === "string" ? item.name.replace(/^Anthropic:\s*/i, "").trim() : "";
    const label = rawName && !rawName.includes("(") ? rawName : formatModelLabel(canonicalId);
    const description =
      typeof item.description === "string"
        ? item.description.split(/\.\s+/)[0]?.slice(0, 140)
        : undefined;

    byId.set(canonicalId, {
      id: canonicalId,
      label,
      family: inferModelFamily(canonicalId),
      source: "catalog",
      description,
      createdAt,
    });
  }

  return Array.from(byId.values());
}

interface ModelsCacheFile {
  lastModelsSync: string | null;
  sourcesChecked: string[];
  remoteModels: DiscoveredModel[];
  /** When each model was first seen here; `null` for models known since the first sync. */
  firstSeen: Record<string, string | null>;
}

const SOURCE_PRIORITY: Record<ModelSource, number> = {
  alias: 6,
  custom: 5,
  api: 4,
  cli: 3,
  catalog: 2,
  baseline: 1,
};

export class ModelDiscoveryEngine {
  private readonly cacheFilePath: string;
  private cache: ModelsCacheFile = {
    lastModelsSync: null,
    sourcesChecked: [],
    remoteModels: [],
    firstSeen: {},
  };
  private refreshInFlight: Promise<{
    models: DiscoveredModel[];
    lastModelsSync: string;
    sourcesChecked: string[];
  }> | null = null;

  constructor(dataDir: string) {
    preparePrivateDataDir(dataDir);
    this.cacheFilePath = path.join(dataDir, "models-cache.json");
    this.loadCache();
  }

  private loadCache(): void {
    try {
      if (fs.existsSync(this.cacheFilePath)) {
        const raw = fs.readFileSync(this.cacheFilePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<ModelsCacheFile>;
        this.cache = {
          lastModelsSync:
            typeof parsed.lastModelsSync === "string" ? parsed.lastModelsSync : null,
          sourcesChecked: Array.isArray(parsed.sourcesChecked)
            ? parsed.sourcesChecked.filter((x): x is string => typeof x === "string")
            : [],
          remoteModels: Array.isArray(parsed.remoteModels) ? parsed.remoteModels : [],
          firstSeen:
            parsed.firstSeen && typeof parsed.firstSeen === "object" ? parsed.firstSeen : {},
        };
      }
    } catch {
      // start with clean cache
    }
  }

  private saveCache(): void {
    try {
      writePrivateFile(this.cacheFilePath, JSON.stringify(this.cache, null, 2));
    } catch {
      // ignore disk write failures
    }
  }

  public getLastSync(): string | null {
    return this.cache.lastModelsSync;
  }

  /**
   * Triggers non-blocking background refresh on startup if cache is missing or > 6 hours old.
   */
  public ensureFreshInBackground(
    getCustomIds: () => string[],
    getApiKey: () => string | undefined
  ): void {
    const last = this.cache.lastModelsSync ? Date.parse(this.cache.lastModelsSync) : 0;
    const stale = !last || Number.isNaN(last) || Date.now() - last > SIX_HOURS_MS;
    if (stale && !this.refreshInFlight) {
      void this.refreshModels(getCustomIds(), getApiKey()).catch(() => {
        // background refresh is best-effort
      });
    }
  }

  /**
   * Combines Evergreen Aliases + Custom Models + Local CLI/Config Introspection +
   * Cached Remote API/Catalog Models + Safe Offline Baseline.
   */
  public getModels(
    customModelIds: string[] = [],
    selectedModelIds: string[] = []
  ): DiscoveredModel[] {
    const { models: cliModels } = discoverLocalCliModels();
    return this.mergeAllModels(
      customModelIds,
      selectedModelIds,
      cliModels,
      this.cache.remoteModels
    );
  }

  /**
   * Explicitly refreshes all local and remote model discovery sources and updates models-cache.json.
   */
  public async refreshModels(
    customModelIds: string[] = [],
    configuredApiKey?: string,
    selectedModelIds: string[] = []
  ): Promise<{
    models: DiscoveredModel[];
    lastModelsSync: string;
    sourcesChecked: string[];
  }> {
    if (this.refreshInFlight) {
      const res = await this.refreshInFlight;
      return {
        models: this.getModels(customModelIds, selectedModelIds),
        lastModelsSync: res.lastModelsSync,
        sourcesChecked: res.sourcesChecked,
      };
    }

    this.refreshInFlight = (async () => {
      const sourcesChecked: string[] = ["aliases", "baseline"];
      const { models: cliModels, checked: localChecked } = discoverLocalCliModels();
      sourcesChecked.push(...localChecked);

      const remoteCollected: DiscoveredModel[] = [];
      const hasApiKey = Boolean(
        (configuredApiKey && configuredApiKey.trim()) ||
          (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim())
      );

      const tasks: Promise<void>[] = [];

      if (hasApiKey) {
        tasks.push(
          fetchAnthropicApiModels(configuredApiKey)
            .then((apiModels) => {
              sourcesChecked.push(`anthropic-api(${apiModels.length})`);
              remoteCollected.push(...apiModels);
            })
            .catch(() => {
              sourcesChecked.push("anthropic-api(error)");
            })
        );
      }

      tasks.push(
        fetchPublicCatalogModels()
          .then((catalogModels) => {
            sourcesChecked.push(`openrouter-catalog(${catalogModels.length})`);
            remoteCollected.push(...catalogModels);
          })
          .catch(() => {
            sourcesChecked.push("openrouter-catalog(offline)");
          })
      );

      await Promise.all(tasks);

      const nowIso = new Date().toISOString();
      // Preserve previously cached remote models if completely offline right now
      const effectiveRemote =
        remoteCollected.length > 0 ? remoteCollected : this.cache.remoteModels;

      const firstSync = Object.keys(this.cache.firstSeen).length === 0;
      const firstSeen = { ...this.cache.firstSeen };
      for (const m of [...cliModels, ...effectiveRemote]) {
        if (!(m.id in firstSeen)) firstSeen[m.id] = firstSync ? null : nowIso;
      }

      this.cache = {
        lastModelsSync: nowIso,
        sourcesChecked,
        remoteModels: effectiveRemote,
        firstSeen,
      };
      this.saveCache();

      const merged = this.mergeAllModels(
        customModelIds,
        selectedModelIds,
        cliModels,
        effectiveRemote
      );
      return {
        models: merged,
        lastModelsSync: nowIso,
        sourcesChecked,
      };
    })();

    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }

  private mergeAllModels(
    customModelIds: string[],
    selectedModelIds: string[],
    cliModels: DiscoveredModel[],
    remoteModels: DiscoveredModel[]
  ): DiscoveredModel[] {
    const map = new Map<string, DiscoveredModel>();

    const upsert = (candidate: DiscoveredModel) => {
      const key = candidate.id.trim();
      if (!key || ALIAS_IDS.has(key)) return;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { ...candidate, id: key });
        return;
      }

      const candPrio = SOURCE_PRIORITY[candidate.source] ?? 0;
      const existPrio = SOURCE_PRIORITY[existing.source] ?? 0;
      if (candPrio >= existPrio) {
        map.set(key, {
          ...existing,
          ...candidate,
          id: key,
          createdAt: candidate.createdAt || existing.createdAt,
          description: candidate.description || existing.description,
        });
      } else {
        map.set(key, {
          ...existing,
          createdAt: existing.createdAt || candidate.createdAt,
          description: existing.description || candidate.description,
        });
      }
    };

    for (const m of BASELINE_MODELS) upsert(m);
    for (const m of remoteModels) upsert(m);
    for (const m of cliModels) upsert(m);

    for (const rawCustom of customModelIds) {
      const id = rawCustom.trim();
      if (!id || ALIAS_IDS.has(id)) continue;
      const fam = inferModelFamily(id);
      upsert({
        id,
        label: formatModelLabel(id),
        family: fam === "other" ? "custom" : fam,
        source: "custom",
        description: "User-added custom Claude model ID",
      });
    }

    const keepIds = new Set([...customModelIds, ...selectedModelIds].map((id) => id.trim()));
    const relevant = selectRelevantModels(Array.from(map.values()), keepIds).map((m) => ({
      ...m,
      isNew: isModelNew(m.id, m.createdAt, this.cache.firstSeen[m.id] ?? undefined),
    }));

    const discovered = relevant.sort((a, b) => {
      // Custom models float right to the top of versioned models
      if (a.source === "custom" && b.source !== "custom") return -1;
      if (b.source === "custom" && a.source !== "custom") return 1;

      const scoreDiff = computeVersionScore(b.id) - computeVersionScore(a.id);
      if (Math.abs(scoreDiff) > 0.00001) return scoreDiff;

      const dateA = a.createdAt ? Date.parse(a.createdAt) : 0;
      const dateB = b.createdAt ? Date.parse(b.createdAt) : 0;
      if (dateB !== dateA) return dateB - dateA;

      return a.id.localeCompare(b.id);
    });

    return [...EVERGREEN_ALIASES, ...discovered];
  }
}
