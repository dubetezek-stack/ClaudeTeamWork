#!/usr/bin/env node
/**
 * Packs extension/ into release/claude-teamwork.vsix, plus the folder and the ZIP to copy
 * to other computers. Run "npm run build" first, or "npm run export:extension" for both.
 * To build, pack and install in one step, use install-extension.command.
 * --out <folder> writes everything there instead of release/.
 */
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createVSIX } from "@vscode/vsce";
// Both come with @vscode/vsce.
import yauzl from "yauzl";
import yazl from "yazl";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHARE_NAME = "claude-teamwork-extension";

/** Everything a VSIX may hold. Anything else (sources, maps, .env) stops the packaging. */
const RUNTIME_FILES = [
  /^extension\.vsixmanifest$/,
  /^\[Content_Types\]\.xml$/,
  /^extension\/(package\.json|readme\.md|LICENSE\.txt)$/,
  /^extension\/dist\/(app\.css|app\.js|extension\.js|server\.cjs)$/,
  /^extension\/dist\/voice\/ClaudeTeamworkVoice\.app\/Contents\/(Info\.plist|MacOS\/ClaudeTeamworkVoice|_CodeSignature\/CodeResources)$/,
  /^extension\/media\/[\w-]+\.(png|svg)$/,
];

const LEIA_ME = `CLAUDE TEAMWORK - COMO INSTALAR

Antes: o Antigravity IDE (ou o Visual Studio Code) precisa estar instalado.
Não precisa de Node.js nem de Python.
Só o arquivo claude-teamwork.vsix já basta (veja "Manual"); os instaladores são uma comodidade.
Extraia o ZIP inteiro antes de abrir qualquer arquivo.

Mac
  1. Dê dois cliques em install-extension.command.
  2. Se o macOS bloquear: Ajustes do Sistema > Privacidade e Segurança > "Abrir Mesmo Assim".
     Ou, no Terminal, digite "bash " (com espaço), arraste o arquivo para a janela e tecle Enter.

Windows
  1. Dê dois cliques em install-extension.cmd.
  2. Se o SmartScreen avisar: "Mais informações" > "Executar assim mesmo".

Manual (qualquer sistema)
  Cmd/Ctrl+Shift+P > "Extensions: Install from VSIX..." > escolha claude-teamwork.vsix.

Depois
  Rode "Developer: Reload Window" e clique no ícone Claude Teamwork na barra esquerda.
  O Claude Code e o Antigravity CLI (agy) não vêm dentro do VSIX. Aqui, Claude Code é a versão
  de terminal (CLI), separada da extensão Claude Code do editor: ter só a extensão não basta.
  No painel, use o botão de instalar (no Claude, "Install Claude Code CLI"; instalador oficial,
  precisa de internet) e depois Sign in, em cada um. São contas
  separadas; o que já estiver instalado e com login é aproveitado.
  Equipes precisam do Claude. O Gemini é opcional, e chats só com Gemini funcionam sem Claude.
  Logins, configurações e histórico não são copiados. A voz funciona só no macOS.


CLAUDE TEAMWORK - HOW TO INSTALL

First: Antigravity IDE (or Visual Studio Code) must be installed.
Node.js and Python are not needed.
The claude-teamwork.vsix file alone is enough (see "Manual"); the installers are a convenience.
Extract the whole ZIP before opening any file.

Mac
  1. Double-click install-extension.command.
  2. If macOS blocks it: System Settings > Privacy & Security > "Open Anyway".
     Or, in Terminal, type "bash " (with a space), drag the file into the window, press Enter.

Windows
  1. Double-click install-extension.cmd.
  2. If SmartScreen warns: "More info" > "Run anyway".

Manual (any system)
  Cmd/Ctrl+Shift+P > "Extensions: Install from VSIX..." > pick claude-teamwork.vsix.

Then
  Run "Developer: Reload Window" and click the Claude Teamwork icon in the left bar.
  Claude Code and the Antigravity CLI (agy) are not inside the VSIX. Here, Claude Code
  means the terminal version (CLI), which is separate from the Claude Code extension of the
  editor: having only that extension is not enough. In the panel, use the install button
  ("Install Claude Code CLI" for Claude; official installer, needs internet), then Sign in,
  for each one. The accounts are separate; a CLI already installed and signed in is reused.
  Teams need Claude. Gemini is optional, and Gemini-only chats work without Claude.
  Logins, settings and history are not copied. Voice works on macOS only.
`;

export function listZip(file) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const names = [];
      zip.on("entry", (entry) => {
        names.push(entry.fileName);
        zip.readEntry();
      });
      zip.on("end", () => resolve(names));
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}

export async function checkVsix(file) {
  const extra = (await listZip(file)).filter((name) => !RUNTIME_FILES.some((ok) => ok.test(name)));
  if (extra.length) {
    fs.rmSync(file, { force: true });
    throw new Error(`Files that must not be in the VSIX: ${extra.join(", ")}`);
  }
}

async function packageExtension(outDir) {
  const extensionDir = path.join(root, "extension");
  if (!fs.existsSync(path.join(extensionDir, "dist", "extension.js"))) {
    throw new Error('extension/dist is missing. Run "npm run build" first.');
  }
  const vsix = path.join(outDir, "claude-teamwork.vsix");
  fs.mkdirSync(outDir, { recursive: true });
  await createVSIX({
    cwd: extensionDir,
    packagePath: vsix,
    dependencies: false,
    allowMissingRepository: true,
    skipLicense: true,
  });
  await checkVsix(vsix);
  console.log(`[extension] Created ${vsix}`);

  // Everything another computer needs, to be copied as one folder or as one ZIP.
  const shareDir = path.join(outDir, SHARE_NAME);
  fs.rmSync(shareDir, { recursive: true, force: true });
  fs.mkdirSync(shareDir, { recursive: true });
  const text = (name) => fs.readFileSync(path.join(root, name), "utf8").replace(/\r\n/g, "\n");
  const files = [
    [path.basename(vsix), fs.readFileSync(vsix), 0o100644],
    ["install-extension.command", text("install-extension.command"), 0o100755],
    ["install-extension.cmd", text("install-extension.cmd").replace(/\n/g, "\r\n"), 0o100644],
    // The BOM makes Windows Notepad show the accents.
    ["LEIA-ME.txt", "\uFEFF" + LEIA_ME.replace(/\n/g, "\r\n"), 0o100644],
  ];
  const zip = new yazl.ZipFile();
  for (const [name, content, mode] of files) {
    const data = Buffer.from(content);
    fs.writeFileSync(path.join(shareDir, name), data);
    fs.chmodSync(path.join(shareDir, name), mode & 0o777);
    zip.addBuffer(data, `${SHARE_NAME}/${name}`, { mode });
  }
  zip.end();
  const zipFile = `${shareDir}.zip`;
  await pipeline(zip.outputStream, fs.createWriteStream(zipFile));
  console.log(`[extension] Folder for other computers: ${shareDir}`);
  console.log(`[extension] ZIP to copy: ${zipFile}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--out");
  const out = at > 0 ? process.argv[at + 1] : undefined;
  try {
    await packageExtension(path.resolve(out ?? path.join(root, "release")));
  } catch (error) {
    console.error(`[extension] ${error.message}`);
    process.exit(1);
  }
}
