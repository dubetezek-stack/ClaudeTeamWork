#!/usr/bin/env node
/**
 * Packs extension/ into release/claude-teamwork.vsix. Run "npm run build" first.
 * To build, pack and install in one step, use install-extension.command.
 */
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

// Everything another computer needs, to be copied as one folder.
const shareDir = path.join(root, "release", "claude-teamwork-extension");
fs.rmSync(shareDir, { recursive: true, force: true });
fs.mkdirSync(shareDir, { recursive: true });
fs.copyFileSync(vsix, path.join(shareDir, path.basename(vsix)));
for (const installer of ["install-extension.command", "install-extension.cmd"]) {
  fs.copyFileSync(path.join(root, installer), path.join(shareDir, installer));
}
console.log(`[extension] Folder for other computers: ${shareDir}`);
