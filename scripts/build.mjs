#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");

const serverEntry = path.join(rootDir, "src", "server", "index.ts");
const uiEntry = path.join(rootDir, "src", "ui", "main.ts");
const uiHtmlPath = path.join(rootDir, "src", "ui", "index.html");
// Joined in this order: the component styles build on the shared ones
const uiCssPaths = ["styles.css", "composer.css", "history.css", "home.css"].map((name) =>
  path.join(rootDir, "src", "ui", name)
);

const MAX_APP_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB Antigravity MCP App limit

function assertExists(filePath, ownerHint) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required source file: ${filePath} (${ownerHint})`);
  }
}

/** The one place the version is written; the interface shows this one. */
function readExtensionVersion() {
  const manifest = path.join(rootDir, "extension", "package.json");
  return JSON.parse(fs.readFileSync(manifest, "utf8")).version;
}

const VOICE_APP = "ClaudeTeamworkVoice.app";
const VOICE_TARGETS = ["arm64-apple-macos12.0", "x86_64-apple-macos12.0"];
const VOICE_FLAGS = ["-O", "-swift-version", "5"];

function hasSwift() {
  try {
    // Without developer tools xcrun would open an install dialog; xcode-select -p does not
    execFileSync("xcode-select", ["-p"], { stdio: "ignore" });
    execFileSync("xcrun", ["--find", "swiftc"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Compiles and signs the macOS voice helper. Returns its path, or null without it. */
function buildVoiceApp() {
  if (process.platform !== "darwin") {
    console.log("[build] NOTE: the voice helper can only be built on macOS. Building without voice input.");
    return null;
  }
  const swift = path.join(rootDir, "src", "voice", "main.swift");
  const plist = path.join(rootDir, "src", "voice", "Info.plist");
  assertExists(swift, "voice helper");
  assertExists(plist, "voice helper");

  // macOS sees a rebuilt app as a new one and asks for permission again, so an
  // unchanged helper is taken from the cache.
  const hash = createHash("sha256")
    .update(fs.readFileSync(swift))
    .update(fs.readFileSync(plist))
    .update(JSON.stringify([VOICE_TARGETS, VOICE_FLAGS]))
    .digest("hex")
    .slice(0, 16);
  const cacheDir = path.join(rootDir, "node_modules", ".cache", "claude-teamwork-voice", hash);
  const cachedApp = path.join(cacheDir, VOICE_APP);
  if (fs.existsSync(cachedApp)) {
    console.log("[build] Voice helper unchanged, using the cached app.");
    return cachedApp;
  }
  if (!hasSwift()) {
    console.log(
      "[build] NOTE: swiftc was not found (install it with: xcode-select --install). Building without voice input."
    );
    return null;
  }

  console.log("[build] Compiling the voice helper (src/voice/main.swift)...");
  // Outside the project: iCloud Drive adds extended attributes that codesign refuses
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-voice-build-"));
  try {
    const compile = (target) => {
      const out = path.join(work, target);
      execFileSync("xcrun", ["swiftc", ...VOICE_FLAGS, "-target", target, swift, "-o", out], {
        stdio: "inherit",
      });
      return out;
    };
    const binaries = [compile(VOICE_TARGETS[0])];
    try {
      binaries.push(compile(VOICE_TARGETS[1]));
    } catch {
      console.log("[build] NOTE: the x86_64 build failed. The voice helper will run on Apple silicon only.");
    }

    const app = path.join(work, VOICE_APP);
    const binary = path.join(app, "Contents", "MacOS", "ClaudeTeamworkVoice");
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(path.join(app, "Contents", "Info.plist"), fs.readFileSync(plist));
    execFileSync("lipo", ["-create", ...binaries, "-output", binary]);
    fs.chmodSync(binary, 0o755);
    execFileSync("codesign", ["--force", "--sign", "-", app], { stdio: "inherit" });
    execFileSync("codesign", ["--verify", "--strict", app], { stdio: "inherit" });

    // Renamed into place, so an interrupted copy is never used
    const partial = `${cacheDir}.partial`;
    fs.rmSync(partial, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.cpSync(app, path.join(partial, VOICE_APP), { recursive: true });
    fs.renameSync(partial, cacheDir);
    return cachedApp;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  console.log("[build] Checking source entrypoints...");
  assertExists(serverEntry, "owned by @backend");
  assertExists(uiEntry, "owned by @frontend");
  assertExists(uiHtmlPath, "owned by @frontend");
  for (const cssPath of uiCssPaths) assertExists(cssPath, "owned by @frontend");

  // 1. Run TypeScript typecheck across src/server/** and src/ui/**
  const tscJs = path.join(rootDir, "node_modules", "typescript", "bin", "tsc");
  if (fs.existsSync(tscJs)) {
    console.log("[build] Running TypeScript typecheck (tsc --noEmit)...");
    execFileSync(process.execPath, [tscJs, "--noEmit", "-p", path.join(rootDir, "tsconfig.json")], {
      cwd: rootDir,
      stdio: "inherit",
    });
  }

  fs.mkdirSync(distDir, { recursive: true });

  // 2. Bundle MCP server -> dist/server.cjs (zero runtime node_modules required)
  const serverOutfile = path.join(distDir, "server.cjs");
  console.log("[build] Bundling src/server/index.ts -> dist/server.cjs...");
  await esbuild.build({
    entryPoints: [serverEntry],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    outfile: serverOutfile,
    sourcemap: false,
    legalComments: "none",
    logLevel: "info",
  });

  // 3. Bundle MCP App UI -> inlined self-contained dist/app.html
  console.log("[build] Bundling src/ui/main.ts -> dist/app.html...");
  const uiBuild = await esbuild.build({
    entryPoints: [uiEntry],
    define: { __APP_VERSION__: JSON.stringify(readExtensionVersion()) },
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2020",
    write: false,
    sourcemap: false,
    legalComments: "none",
    charset: "utf8",
    logLevel: "info",
  });

  if (!uiBuild.outputFiles || uiBuild.outputFiles.length === 0) {
    throw new Error("esbuild produced no output for src/ui/main.ts");
  }

  const rawJs = uiBuild.outputFiles[0].text;
  const rawCss = uiCssPaths.map((cssPath) => fs.readFileSync(cssPath, "utf8")).join("\n");
  const templateHtml = fs.readFileSync(uiHtmlPath, "utf8");

  // Prevent accidental premature closing of <script> or <style> tags inside HTML
  const safeJs = rawJs.replace(/<\/(script)/gi, "<\\/$1");
  const safeCss = rawCss.replace(/<\/(style)/gi, "<\\/$1");

  let appHtml = templateHtml;

  // Inline CSS (using function replacer so '$' patterns in CSS/JS are never mangled)
  if (appHtml.includes("<!--__INLINE_STYLE__-->")) {
    appHtml = appHtml.replace("<!--__INLINE_STYLE__-->", () => `<style>\n${safeCss}\n</style>`);
  } else if (appHtml.includes("/*__INLINE_CSS__*/")) {
    appHtml = appHtml.replace("/*__INLINE_CSS__*/", () => safeCss);
  } else {
    throw new Error(
      "src/ui/index.html is missing placeholder <!--__INLINE_STYLE__--> (or /*__INLINE_CSS__*/)"
    );
  }

  // Inline JS (using function replacer so '$&', '$$', etc. in bundled JS stay intact)
  if (appHtml.includes("<!--__INLINE_SCRIPT__-->")) {
    appHtml = appHtml.replace("<!--__INLINE_SCRIPT__-->", () => `<script>\n${safeJs}\n</script>`);
  } else if (appHtml.includes("/*__INLINE_JS__*/")) {
    appHtml = appHtml.replace("/*__INLINE_JS__*/", () => safeJs);
  } else {
    throw new Error(
      "src/ui/index.html is missing placeholder <!--__INLINE_SCRIPT__--> (or /*__INLINE_JS__*/)"
    );
  }

  // Validate Antigravity CSP safety (default-src 'none': zero external script/stylesheet URLs)
  const externalTagRegex = /<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']https?:\/\//i;
  if (externalTagRegex.test(appHtml)) {
    throw new Error(
      "CSP violation: dist/app.html contains an external http(s) <script> or <link> tag, which will be blocked by Antigravity's default-src 'none' policy."
    );
  }

  const appOutfile = path.join(distDir, "app.html");
  fs.writeFileSync(appOutfile, appHtml, "utf8");

  // 4. Editor extension -> extension/dist (same server and UI, hosted in a webview)
  console.log("[build] Bundling the editor extension -> extension/dist...");
  const extensionDist = path.join(rootDir, "extension", "dist");
  fs.rmSync(extensionDist, { recursive: true, force: true });
  await esbuild.build({
    entryPoints: [path.join(rootDir, "src", "extension", "extension.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    external: ["vscode"],
    outfile: path.join(extensionDist, "extension.js"),
    legalComments: "none",
    logLevel: "info",
  });
  fs.copyFileSync(serverOutfile, path.join(extensionDist, "server.cjs"));
  fs.writeFileSync(path.join(extensionDist, "app.js"), rawJs, "utf8");
  fs.writeFileSync(path.join(extensionDist, "app.css"), rawCss, "utf8");

  // 5. macOS voice helper, next to both copies of server.cjs
  const voiceApp = buildVoiceApp();
  for (const dir of [distDir, extensionDist]) {
    const voiceDir = path.join(dir, "voice");
    fs.rmSync(voiceDir, { recursive: true, force: true });
    if (voiceApp) fs.cpSync(voiceApp, path.join(voiceDir, VOICE_APP), { recursive: true });
  }

  const serverBytes = fs.statSync(serverOutfile).size;
  const appBytes = fs.statSync(appOutfile).size;
  if (appBytes >= MAX_APP_HTML_BYTES) {
    throw new Error(
      `dist/app.html size (${appBytes} bytes) exceeds Antigravity 10 MiB MCP App limit.`
    );
  }

  console.log(
    `[build] Success! dist/server.cjs (${(serverBytes / 1024).toFixed(1)} KiB), dist/app.html (${(
      appBytes / 1024
    ).toFixed(1)} KiB)`
  );
}

main().catch((err) => {
  console.error("[build] FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});
