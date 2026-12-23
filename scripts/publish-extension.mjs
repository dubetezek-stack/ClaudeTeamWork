#!/usr/bin/env node
/**
 * Prepares the extension for Open VSX (open-vsx.org). Run "npm run build" first.
 *
 *   node scripts/publish-extension.mjs --publisher <name>             create and check the VSIX
 *   node scripts/publish-extension.mjs --publisher <name> --publish   also upload it (needs OVSX_PAT)
 *
 * --dir <folder> and --out <folder> replace extension/ and release/open-vsx/.
 * The repository keeps the publisher "local": only a temporary copy gets the new name.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createVSIX } from "@vscode/vsce";
import { checkVsix } from "./package-extension.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OVSX = "ovsx@1.5.0";

function stop(message) {
  console.error(`[publish] ${message}`);
  process.exit(1);
}

let options;
try {
  options = parseArgs({
    options: {
      publisher: { type: "string" },
      publish: { type: "boolean", default: false },
      dir: { type: "string" },
      out: { type: "string" },
    },
  }).values;
} catch (error) {
  stop(error.message);
}
const { publisher, publish } = options;
if (!publisher) stop("Missing --publisher <name>: your namespace on open-vsx.org.");
if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(publisher) || publisher === "local") {
  stop(`"${publisher}" cannot be used as publisher. Use letters, numbers, - or _, and not "local".`);
}

const extensionDir = path.resolve(options.dir ?? path.join(root, "extension"));
if (!fs.existsSync(path.join(extensionDir, "LICENSE"))) {
  stop(
    "extension/LICENSE is missing. Choose a license (see https://choosealicense.com), " +
      "save its text as extension/LICENSE and run this again.",
  );
}
if (!fs.existsSync(path.join(extensionDir, "dist", "extension.js"))) {
  stop('extension/dist is missing. Run "npm run build" first.');
}
if (publish && !process.env.OVSX_PAT) {
  stop("--publish needs the Open VSX access token in the OVSX_PAT environment variable.");
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-publish-"));
process.on("exit", () => fs.rmSync(temp, { recursive: true, force: true }));

fs.cpSync(extensionDir, temp, { recursive: true });
const manifestFile = path.join(temp, "package.json");
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
manifest.publisher = publisher;
delete manifest.private;
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");

const outDir = path.resolve(options.out ?? path.join(root, "release", "open-vsx"));
const vsix = path.join(outDir, `claude-teamwork-${manifest.version}.vsix`);
fs.mkdirSync(outDir, { recursive: true });
try {
  await createVSIX({ cwd: temp, packagePath: vsix, dependencies: false, allowMissingRepository: true });
  await checkVsix(vsix);
} catch (error) {
  stop(error.message);
}
console.log(`[publish] Created and checked ${vsix} (${publisher}.${manifest.name} ${manifest.version})`);

if (!publish) {
  console.log("[publish] Nothing was uploaded. To upload, set OVSX_PAT and add --publish.");
  process.exit(0);
}
// ovsx reads OVSX_PAT from the environment, so the token is never in the arguments.
const windows = process.platform === "win32";
const result = spawnSync(
  windows ? "npx.cmd" : "npx",
  ["--yes", OVSX, "publish", windows ? `"${vsix}"` : vsix],
  { cwd: temp, stdio: "inherit", shell: windows },
);
if (result.status !== 0) stop("Open VSX did not accept the extension. See the messages above.");
console.log(`[publish] Published: https://open-vsx.org/extension/${publisher}/${manifest.name}`);
