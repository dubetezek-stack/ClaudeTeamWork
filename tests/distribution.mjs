/**
 * The ZIP for other computers and the Open VSX preparation. Needs "npm run build".
 * Everything is written to a temporary folder, and nothing is published or installed.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yauzl from "yauzl";
import { checkVsix, listZip } from "../scripts/package-extension.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-dist-test-"));
process.on("exit", () => fs.rmSync(temp, { recursive: true, force: true }));
const script = (name) => path.join(root, "scripts", name);

const readZip = (file) =>
  new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const entries = new Map();
      zip.on("entry", (entry) => {
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          stream.on("data", (chunk) => chunks.push(chunk));
          stream.on("end", () => {
            const mode = entry.externalFileAttributes >>> 16;
            entries.set(entry.fileName, { mode, data: Buffer.concat(chunks) });
            zip.readEntry();
          });
        });
      });
      zip.on("end", () => resolve(entries));
      zip.readEntry();
    });
  });

execFileSync(process.execPath, [script("package-extension.mjs"), "--out", temp], { stdio: "pipe" });
const shared = await readZip(path.join(temp, "claude-teamwork-extension.zip"));
const at = (name) => shared.get(`claude-teamwork-extension/${name}`);
assert.equal(shared.size, 4);
assert.ok(at("claude-teamwork.vsix"));
assert.equal(at("install-extension.command").mode & 0o777, 0o755);
assert.ok(!at("install-extension.command").data.includes("\r"));
assert.doesNotMatch(at("install-extension.cmd").data.toString(), /(^|[^\r])\n/);
assert.match(at("LEIA-ME.txt").data.toString(), /Install from VSIX/);

const vsix = path.join(temp, "claude-teamwork.vsix");
await checkVsix(vsix);
const personal = [os.homedir(), root];
for (const [name, { data }] of await readZip(vsix)) {
  for (const secret of personal) assert.ok(!data.includes(secret), `personal path in ${name}`);
}
console.log("ok - the ZIP has the installers and a VSIX with runtime files only");

const publish = (args, env = {}) =>
  spawnSync(process.execPath, [script("publish-extension.mjs"), ...args], {
    encoding: "utf8",
    env: { ...process.env, OVSX_PAT: "", ...env },
  });

const copy = path.join(temp, "extension");
fs.cpSync(path.join(root, "extension"), copy, { recursive: true });
fs.rmSync(path.join(copy, "LICENSE"), { force: true });
const out = path.join(temp, "open-vsx");
const args = ["--publisher", "someone", "--dir", copy, "--out", out];

assert.match(publish(args).stderr, /LICENSE is missing/);
fs.writeFileSync(path.join(copy, "LICENSE"), "Test license.\n");
assert.match(publish([...args, "--publish"]).stderr, /OVSX_PAT/);
assert.equal(publish(["--publisher", "local", "--dir", copy]).status, 1);

const dry = publish(args, { OVSX_PAT: "test-token-never-printed" });
assert.equal(dry.status, 0, dry.stderr);
assert.doesNotMatch(dry.stdout + dry.stderr, /test-token-never-printed/);
const [built] = fs.readdirSync(out);
assert.ok((await listZip(path.join(out, built))).includes("extension/LICENSE.txt"));
const manifest = JSON.parse((await readZip(path.join(out, built))).get("extension/package.json").data);
assert.equal(manifest.publisher, "someone");
assert.equal(manifest.private, undefined);
const own = JSON.parse(fs.readFileSync(path.join(root, "extension", "package.json"), "utf8"));
assert.equal(own.publisher, "local");
console.log("ok - Open VSX preparation checks the license and keeps the repository publisher");
