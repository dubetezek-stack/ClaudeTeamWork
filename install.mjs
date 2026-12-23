#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sourceRoot = __dirname;

function parseArgs(argv) {
  let portable = false;
  let targetDir = path.join(os.homedir(), ".gemini", "config", "plugins", "claude-teamwork");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--portable") {
      portable = true;
    } else if (arg === "--target" && argv[i + 1]) {
      targetDir = path.resolve(argv[i + 1]);
      i++;
    } else if (arg.startsWith("--target=")) {
      targetDir = path.resolve(arg.slice("--target=".length));
    }
  }
  return { portable, targetDir };
}

function isNodeOnWindowsPath() {
  try {
    const res = spawnSync("node", ["-v"], {
      windowsHide: true,
      stdio: "ignore",
      shell: false,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Resolve the safest `command` for the installed `mcp_config.json`:
 * - `--portable`: always keep `"node"` for redistributable bundles.
 * - Windows (`win32`): keep `"node"` when `node.exe` is on PATH; otherwise fall back to `process.execPath`.
 * - macOS (`darwin`) & Linux: Antigravity Desktop GUI inherits a minimal GUI PATH (`/usr/bin:/bin:...`)
 *   that omits `/opt/homebrew/bin`, `/usr/local/bin`, `~/.nvm`, `~/.volta`, etc. When `process.execPath`
 *   lives outside `/usr/bin` and `/bin`, pin `process.execPath` in the installed `mcp_config.json` so
 *   GUI launches never hit `spawn node ENOENT`.
 */
function resolveMcpNodeCommand({ portable }) {
  if (portable) {
    return "node";
  }

  if (process.platform === "win32") {
    return isNodeOnWindowsPath() ? "node" : process.execPath;
  }

  const execDir = path.dirname(process.execPath);
  if (execDir === "/usr/bin" || execDir === "/bin") {
    return "node";
  }
  return stableNodePath();
}

/**
 * Homebrew runs Node from a versioned folder (`/opt/homebrew/Cellar/node/<version>/...`)
 * that disappears on upgrade. Prefer a PATH entry that points to the same binary.
 */
function stableNodePath() {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "node");
    try {
      if (fs.realpathSync(candidate) === fs.realpathSync(process.execPath)) return candidate;
    } catch {
      // not in this folder
    }
  }
  return process.execPath;
}

function copyRecursiveSync(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === ".DS_Store") continue;
      copyRecursiveSync(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

/**
 * The install replaces whole folders in the target, so a wrong `--target` could delete
 * someone's own `dist`. Only an empty folder or an earlier install is accepted.
 */
function assertSafeTarget(targetDir) {
  const source = fs.realpathSync(sourceRoot);
  const target = fs.realpathSync(targetDir);
  const inSource = path.relative(source, target);
  if (inSource === "" || ["dist", "assets", "skills"].includes(inSource.split(path.sep)[0])) {
    throw new Error(`The target is the plugin's own source folder: ${targetDir}`);
  }
  if (fs.readdirSync(target).every((entry) => entry === ".DS_Store")) return;
  let name;
  try {
    name = JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8")).name;
  } catch {
    // not an earlier install
  }
  if (name !== "claude-teamwork") {
    throw new Error(`The target has other files in it, so nothing was changed: ${targetDir}`);
  }
}

function main() {
  const { portable, targetDir } = parseArgs(process.argv.slice(2));

  const requiredPaths = [
    path.join(sourceRoot, "plugin.json"),
    path.join(sourceRoot, "mcp_config.json"),
    path.join(sourceRoot, "dist", "server.cjs"),
    path.join(sourceRoot, "dist", "app.html"),
    path.join(sourceRoot, "assets", "logo.svg"),
    path.join(sourceRoot, "skills", "claude-teamwork", "SKILL.md"),
    path.join(sourceRoot, "README.md"),
  ];

  for (const reqPath of requiredPaths) {
    if (!fs.existsSync(reqPath)) {
      console.error(`[install] Missing required file: ${reqPath}`);
      console.error(`[install] If installing from source, run "npm run build" first.`);
      process.exit(1);
    }
  }

  fs.mkdirSync(targetDir, { recursive: true });
  try {
    assertSafeTarget(targetDir);
  } catch (err) {
    console.error(`[install] ${err.message}`);
    process.exit(1);
  }

  // Clean managed subdirectories so outdated build artifacts never linger
  for (const sub of ["dist", "assets", "skills"]) {
    const destSub = path.join(targetDir, sub);
    if (fs.existsSync(destSub)) {
      fs.rmSync(destSub, { recursive: true, force: true });
    }
  }

  // Copy static files and directories
  fs.copyFileSync(path.join(sourceRoot, "plugin.json"), path.join(targetDir, "plugin.json"));
  fs.copyFileSync(path.join(sourceRoot, "README.md"), path.join(targetDir, "README.md"));
  copyRecursiveSync(path.join(sourceRoot, "dist"), path.join(targetDir, "dist"));
  copyRecursiveSync(path.join(sourceRoot, "assets"), path.join(targetDir, "assets"));
  copyRecursiveSync(path.join(sourceRoot, "skills"), path.join(targetDir, "skills"));

  // Read template mcp_config.json and adjust command for local OS vs portable mode
  const rawMcpConfig = fs.readFileSync(path.join(sourceRoot, "mcp_config.json"), "utf8");
  const mcpConfig = JSON.parse(rawMcpConfig);
  const resolvedCommand = resolveMcpNodeCommand({ portable });

  if (mcpConfig?.mcpServers?.["claude-teamwork"]) {
    mcpConfig.mcpServers["claude-teamwork"].command = resolvedCommand;
  }

  fs.writeFileSync(
    path.join(targetDir, "mcp_config.json"),
    JSON.stringify(mcpConfig, null, 2) + "\n",
    "utf8"
  );

  console.log("============================================================");
  console.log(" Claude Code + Teamwork Plugin Installed Successfully!");
  console.log("============================================================");
  console.log(` Platform       : ${process.platform} (${os.arch()})`);
  console.log(` Install Target : ${targetDir}`);
  console.log(` MCP Command    : ${resolvedCommand}${portable ? " (--portable)" : ""}`);
  console.log("");
  console.log(" How to use in Antigravity:");
  console.log("  1. Open from Side Pane '+' menu -> 'Claude Code' (or Left Sidebar 'Claude Code')");
  console.log("  2. Or invoke '/claude-teamwork' in chat");
  console.log("  3. Normal Antigravity chats stay 100% Gemini automatically!");
  console.log("  4. Manage or toggle anytime at: customization://claude-teamwork");
  console.log("============================================================");
}

main();
