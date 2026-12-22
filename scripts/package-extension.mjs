#!/usr/bin/env node
/**
 * Packs extension/ into release/claude-teamwork.vsix. With --install, also adds
 * it to Antigravity IDE. Run "npm run build" first.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createVSIX } from "@vscode/vsce";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionDir = path.join(root, "extension");
const vsix = path.join(root, "release", "claude-teamwork.vsix");

if (!fs.existsSync(path.join(extensionDir, "dist", "extension.js"))) {
  console.error('[extension] extension/dist is missing. Run "npm run build" first.');
  process.exit(1);
}

fs.mkdirSync(path.dirname(vsix), { recursive: true });
await createVSIX({
  cwd: extensionDir,
  packagePath: vsix,
  dependencies: false,
  allowMissingRepository: true,
  skipLicense: true,
});
console.log(`[extension] Created ${vsix}`);

if (process.argv.includes("--install")) {
  const cli = "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide";
  if (fs.existsSync(cli)) {
    execFileSync(cli, ["--install-extension", vsix, "--force"], { stdio: "inherit" });
  } else {
    console.log('[extension] In the editor, run "Extensions: Install from VSIX..." and pick this file.');
  }
}
