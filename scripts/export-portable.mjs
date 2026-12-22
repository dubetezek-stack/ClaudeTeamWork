#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const releaseDir = path.join(rootDir, "release", "claude-teamwork");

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

function main() {
  const requiredFiles = [
    "plugin.json",
    "mcp_config.json",
    "install.mjs",
    "install-mac.sh",
    "install-windows.ps1",
    "README.md",
    path.join("dist", "server.cjs"),
    path.join("dist", "app.html"),
    path.join("assets", "logo.svg"),
    path.join("skills", "claude-teamwork", "SKILL.md"),
  ];

  for (const rel of requiredFiles) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) {
      console.error(`[export-portable] Missing required file: ${abs}`);
      console.error(`[export-portable] Run "npm run build" before exporting.`);
      process.exit(1);
    }
  }

  if (fs.existsSync(releaseDir)) {
    fs.rmSync(releaseDir, { recursive: true, force: true });
  }
  fs.mkdirSync(releaseDir, { recursive: true });

  // Copy top-level portable installer files & docs
  for (const file of [
    "plugin.json",
    "install.mjs",
    "install-mac.sh",
    "install-windows.ps1",
    "README.md",
  ]) {
    fs.copyFileSync(path.join(rootDir, file), path.join(releaseDir, file));
  }

  // Ensure executable bit on install-mac.sh & install.mjs
  try {
    fs.chmodSync(path.join(releaseDir, "install-mac.sh"), 0o755);
    fs.chmodSync(path.join(releaseDir, "install.mjs"), 0o755);
  } catch {
    // Ignore chmod no-op on Windows filesystems
  }

  // Write clean portable mcp_config.json with "command": "node"
  const portableMcpConfig = {
    mcpServers: {
      "claude-teamwork": {
        command: "node",
        args: ["${PLUGIN_ROOT}/dist/server.cjs", "--data-dir", "${PLUGIN_DATA}"],
      },
    },
  };
  fs.writeFileSync(
    path.join(releaseDir, "mcp_config.json"),
    JSON.stringify(portableMcpConfig, null, 2) + "\n",
    "utf8"
  );

  // Copy prebuilt dist/, assets/, and skills/ (ZERO node_modules needed!)
  copyRecursiveSync(path.join(rootDir, "dist"), path.join(releaseDir, "dist"));
  copyRecursiveSync(path.join(rootDir, "assets"), path.join(releaseDir, "assets"));
  copyRecursiveSync(path.join(rootDir, "skills"), path.join(releaseDir, "skills"));

  console.log(`[export-portable] Created standalone cross-platform bundle at:`);
  console.log(`  ${releaseDir}`);
  console.log(`[export-portable] Copy this folder to any Windows PC or Mac and run:`);
  console.log(`  Windows (PowerShell) : powershell -ExecutionPolicy Bypass -File .\\install-windows.ps1`);
  console.log(`  macOS / Linux        : ./install-mac.sh`);
  console.log(`  Any OS with Node 18+ : node install.mjs`);
}

main();
