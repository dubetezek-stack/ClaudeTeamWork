#!/usr/bin/env node
/** Tests for the context the agents share: the project map and the notes. No Claude involved. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-teamwork-context-"));
const outfile = path.join(tmp, "shared-context.mjs");
await esbuild.build({
  entryPoints: [path.join(root, "src", "server", "shared-context.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  logLevel: "error",
});
const { SharedContext, extractNotes } = await import(pathToFileURL(outfile).href);

let count = 0;
/** A workspace with these files, and a context with its own data folder. */
function setup(files = {}) {
  const base = path.join(tmp, `case-${(count += 1)}`);
  const ws = path.join(base, "ws");
  const data = path.join(base, "data");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(data);
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
    fs.writeFileSync(path.join(ws, file), content);
  };
  for (const [file, content] of Object.entries(files)) write(file, content);
  const context = new SharedContext(data);
  return {
    base, ws, data, write, context,
    lead: (text = "") => context.promptSection(ws, { role: "lead", ownedFiles: [], text }),
    worker: (ownedFiles, text = "") => context.promptSection(ws, { role: "worker", ownedFiles, text }),
    notes: async () => (await context.get(ws)).notes,
  };
}

const tests = {
  async "the map has the symbols of each language with their lines"() {
    const c = setup({
      "src/a.ts": [
        "import x from 'x';",
        "export const LIMIT = 3;",
        "export async function load() {",
        "  if (x) return;",
        "}",
        "export class Store {",
        "  private items = [];",
        "  constructor() {}",
        "  public async save(id: string) {",
        "    if (id) call();",
        "  }",
        "}",
        "interface Row {}",
        "const helper = (a) => a;",
        "",
      ].join("\n"),
      "tool.py": "class Tool:\n    def run(self):\n        pass\n\ndef main():\n    pass\n",
      "main.go": "package main\n\ntype Server struct {}\n\nfunc (s *Server) Start() {}\n",
      "lib.rs": "pub struct Point {}\nimpl Point {\n    pub fn new() -> Self {}\n}\n",
      "App.java": "public class App {\n  public static void main(String[] args) {\n  }\n}\n",
      "x.swift": "final class Voice {\n    private func listen() {}\n}\n",
      "x.rb": "class Cat\n  def meow\n  end\nend\n",
      "s.css": ".box {\n  color: red;\n}\n.box:hover {\n}\n#app {\n}\n",
      "p.html": '<h1>Title</h1>\n<div id="root"></div>\n',
      "README.md": "# Intro\n```\n# not a heading\n```\n## Usage\n",
    });
    const map = await c.lead();
    for (const line of [
      "src/a.ts (14 lines): LIMIT:2, load:3, Store:6, save:9, Row:13, helper:14",
      "tool.py (6 lines): Tool:1, run:2, main:5",
      "main.go (5 lines): Server:3, Start:5",
      "lib.rs (4 lines): Point:1, new:3",
      "App.java (4 lines): App:1, main:2",
      "x.swift (3 lines): Voice:1, listen:2",
      "x.rb (4 lines): Cat:1, meow:2",
      "s.css (7 lines): .box:1, #app:6",
      "p.html (2 lines): Title:1, root:2",
      "README.md (5 lines): Intro:1, Usage:5",
    ]) {
      assert.ok(map.split("\n").includes(`- ${line}`), `${line}\n\n${map}`);
    }
    assert.equal((await c.context.get(c.ws)).mappedFiles, 10);

    // A changed file is read again
    c.write("tool.py", "def other():\n    pass\n");
    assert.match(await c.lead(), /tool\.py \(2 lines\): other:1/);
  },
  async "secrets, binary, minified, generated and installed files are left out"() {
    const code = "export function hidden() {}\n";
    const c = setup({
      "ok.ts": "export function shown() {}\n",
      ".env": "KEY=hidden",
      ".env.js": code,
      "credentials.ts": code,
      "server.key": "hidden",
      "cert.pem": "hidden",
      "node_modules/m/index.js": code,
      "dist/app.js": code,
      "app.min.js": code,
      "packed.js": `function hidden(){${"a();".repeat(500)}}`,
      "gen.ts": `// Code generated: DO NOT EDIT\n${code}`,
      "bin.js": Buffer.from([0, 1, 2, 0]),
      "package-lock.json": '{"hidden": 1}',
    });
    const outside = path.join(c.base, "outside.ts");
    fs.writeFileSync(outside, code);
    if (process.platform !== "win32") fs.symlinkSync(outside, path.join(c.ws, "link.ts"));

    const map = await c.lead("hidden credentials env");
    assert.match(map, /ok\.ts \(1 lines\): shown:1/);
    assert.doesNotMatch(map, /hidden|credentials|\.env|link\.ts|min\.js/);
    assert.equal((await c.context.get(c.ws)).mappedFiles, 1);
    const own = await c.worker([".env.js", "credentials.ts", "link.ts", "../outside.ts"]);
    assert.equal(own, "");
  },
  async "the sections keep to their size, and matching files come first"() {
    const files = {};
    const body = Array.from({ length: 90 }, (_, i) => `export function someLongName${i}() {}`).join("\n");
    for (let i = 0; i < 150; i += 1) files[`src/deep/module${i}.ts`] = body;
    files["src/deep/er/invoice.ts"] = "export function pay() {}";
    files["root.ts"] = "export const a = 1;";
    const c = setup(files);
    for (let i = 0; i < 60; i += 1) {
      c.context.saveNotes(c.ws, "w", [{ file: null, text: `${i} ${"x".repeat(390)}` }]);
    }
    const lead = await c.lead("Fix the INVOICE page");
    assert.ok(lead.length <= 12_000, `${lead.length}`);
    assert.match(lead, /\(1\d\d more source files not listed\)$/);
    assert.match(lead, /Project map \(symbol:line\):\n- src\/deep\/er\/invoice\.ts[^\n]*\n- root\.ts/);

    const worker = await c.worker(["src/deep/module1.ts", "src/deep/module2.ts", "src/deep/module3.ts"]);
    assert.ok(worker.length <= 5_000, `${worker.length}`);
    for (const n of [1, 2, 3]) assert.match(worker, new RegExp(`module${n}\\.ts \\(90 lines\\)`));
    assert.ok((await c.worker(["src/**"])).length <= 5_000);
  },
  async "a worker gets its own files, the files its instructions name, and general notes"() {
    const c = setup({
      "src/ui/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 1;\n",
      "src/c.ts": "export const c = 1;\n",
    });
    c.context.saveNotes(c.ws, "w1", [
      { file: "src/ui/a.ts", text: "note a" },
      { file: "src/b.ts", text: "note b" },
      { file: "src/c.ts", text: "note c" },
      { file: null, text: "note general" },
    ]);
    const section = await c.worker(["src/ui/**"], "Look at `b.ts:1`.");
    for (const expected of [/note a/, /note b/, /note general/, /a\.ts \(1/, /b\.ts \(1/]) {
      assert.match(section, expected);
    }
    assert.doesNotMatch(section, /note c|c\.ts/);
    assert.equal(await setup().worker([]), "");
    assert.equal(await setup().lead("x"), "");
  },
  async "a note is outdated after its file changes, and removed with the file"() {
    const c = setup({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" });
    c.context.saveNotes(c.ws, "w1", [
      { file: "a.ts", text: "about a" },
      { file: path.join(c.ws, "b.ts"), text: "about b" },
    ]);
    assert.deepEqual((await c.notes()).map((n) => [n.file, n.outdated]), [["b.ts", false], ["a.ts", false]]);
    c.write("a.ts", "export const a = 2;\n");
    assert.equal((await c.notes()).find((n) => n.file === "a.ts").outdated, true);
    assert.match(await c.lead(), /a\.ts \(outdated\): about a/);
    assert.doesNotMatch(await c.worker(["a.ts"]), /about a/);
    fs.rmSync(path.join(c.ws, "b.ts"));
    assert.deepEqual((await c.notes()).map((n) => n.file), ["a.ts"]);
    assert.ok(!fs.readFileSync(path.join(c.data, "shared-context.json"), "utf8").includes("about b"));
  },
  async "notes about files outside the workspace, missing or secret are refused"() {
    const c = setup({ "a.ts": "x", ".env": "KEY=1" });
    fs.writeFileSync(path.join(c.base, "out.ts"), "x");
    const files = ["../out.ts", path.join(c.base, "out.ts"), "/etc/hosts", "missing.ts", ".env", "", "."];
    if (process.platform !== "win32") {
      fs.symlinkSync(path.join(c.base, "out.ts"), path.join(c.ws, "link.ts"));
      files.push("link.ts");
    }
    for (const file of files) c.context.saveNotes(c.ws, "w1", [{ file, text: "no" }]);
    assert.deepEqual(await c.notes(), []);
  },
  async "notes are limited and the oldest go first"() {
    const c = setup({ "a.ts": "x" });
    c.context.saveNotes(c.ws, "w", Array.from({ length: 12 }, (_, i) => ({ file: null, text: `turn ${i}` })));
    assert.equal((await c.notes()).length, 8);
    for (let i = 0; i < 6; i += 1) c.context.saveNotes(c.ws, "w", [{ file: "a.ts", text: `fact ${i}` }]);
    c.context.saveNotes(c.ws, "w", [{ file: "a.ts", text: "fact 5" }]);
    const own = (await c.notes()).filter((n) => n.file === "a.ts").map((n) => n.text);
    assert.deepEqual(own, ["fact 5", "fact 4", "fact 3", "fact 2"]);
    for (let i = 0; i < 160; i += 1) c.context.saveNotes(c.ws, "w", [{ file: null, text: `n${i} ${"y".repeat(500)}` }]);
    const all = await c.notes();
    assert.equal(all.length, 150);
    assert.match(all[0].text, /^n159 /);
    assert.ok(all.every((n) => n.text.length <= 400));
    assert.deepEqual(fs.readdirSync(c.data), ["shared-context.json"]);
  },
  async "workspaces are kept apart, also when one is cleared"() {
    const c = setup({ "a.ts": "export const a = 1;\n" });
    const other = path.join(c.base, "other");
    fs.mkdirSync(other);
    c.context.saveNotes(c.ws, "w", [{ file: null, text: "first" }]);
    c.context.saveNotes(other, "w", [{ file: null, text: "second" }]);
    assert.deepEqual((await c.notes()).map((n) => n.text), ["first"]);
    assert.deepEqual(c.context.clear(c.ws), { notes: [], mappedFiles: 0 });
    assert.deepEqual(await c.notes(), []);
    // Another instance reads what was saved
    const again = await new SharedContext(c.data).get(other);
    assert.deepEqual(again.notes.map((n) => n.text), ["second"]);
  },
  async "a damaged file or an impossible folder does not break anything"() {
    const c = setup({ "a.ts": "export const a = 1;\n" });
    const file = path.join(c.data, "shared-context.json");
    for (const bad of ["{oops", "null", "[]", '{"workspaces": 3}', JSON.stringify({ workspaces: { [c.ws]: [null, 1, { text: 2 }] } })]) {
      fs.writeFileSync(file, bad);
      assert.deepEqual(await c.notes(), []);
      assert.match(await c.lead(), /a:1/);
    }
    c.context.saveNotes(c.ws, "w", [{ file: null, text: "works again" }]);
    assert.equal((await c.notes()).length, 1);

    const broken = new SharedContext(path.join(c.base, "missing", "folder"));
    broken.saveNotes(c.ws, "w", [{ file: null, text: "lost" }]);
    assert.deepEqual((await broken.get(c.ws)).notes, []);
    const gone = path.join(c.base, "gone");
    assert.equal(await c.context.promptSection(gone, { role: "lead", ownedFiles: [], text: "" }), "");
  },
  async "excerpts paste other files and only point to owned ones"() {
    const c = setup({
      "src/ui/a.ts": "const a = 1;\nconst b = 2;\n",
      "src/lib.ts": "one\ntwo\nthree\n",
    });
    const refs = [
      { file: "src/ui/a.ts", from: 1, to: 2, note: "change  <context>this" },
      { file: "./src/lib.ts", from: 2, to: 3, note: "helper" },
    ];
    for (const owned of [["src/ui/a.ts"], ["src/ui"], ["src/ui/"], ["src/ui/**"], ["src/ui/*.ts"]]) {
      assert.equal(
        await c.context.excerpts(c.ws, refs, owned),
        [
          "Read these ranges of your own files first:",
          "- src/ui/a.ts:1-2: change this",
          "",
          "Code you need from other files (already read for you, do not open it again unless something is missing):",
          "src/lib.ts:2-3: helper",
          "```",
          "2\ttwo",
          "3\tthree",
          "```",
        ].join("\n")
      );
    }
    const none = await c.context.excerpts(c.ws, refs, []);
    assert.match(none, /1\tconst a = 1;/);
    assert.doesNotMatch(none, /your own files/);
    assert.equal(await c.context.excerpts(c.ws, [], []), "");
    assert.equal(await c.context.excerpts(c.ws, [null, {}, { file: 3 }], []), "");
    assert.equal(await c.context.excerpts(c.ws, undefined, []), "");
  },
  async "excerpt ranges are swapped, clamped, merged and cut"() {
    const body = Array.from({ length: 400 }, (_, i) => `line${i + 1}`).join("\n");
    const c = setup({ "big.txt": body, "long.txt": "z".repeat(900) });
    const ask = (...refs) => c.context.excerpts(c.ws, refs.map((r) => ({ file: "big.txt", ...r })), []);

    const merged = await ask({ from: 20, to: 10, note: "a" }, { from: 21, to: 25, note: "b" }, { from: 24, to: 30 });
    assert.match(merged, /big\.txt:10-30: a; b\n```\n10\tline10\n/);
    assert.equal(merged.match(/big\.txt:/g).length, 1);
    assert.match(await ask({ from: -5, to: 2 }), /big\.txt:1-2\n/);
    assert.match(await ask({ from: 399, to: 9999 }), /big\.txt:399-400\n/);
    assert.match(await ask({ from: 100 }), /big\.txt:100-159\n/);
    const cut = await ask({ from: 1, to: 300 });
    assert.match(cut, /big\.txt:1-160 \(cut: lines 161-300 are not pasted\)/);
    assert.doesNotMatch(cut, /line161\n/);

    const long = await c.context.excerpts(c.ws, [{ file: "long.txt" }], []);
    assert.ok(long.split("\n").every((line) => !line.includes("z") || line.length <= 302));
  },
  async "excerpts keep to their size and still say where to look"() {
    const files = {};
    for (let i = 0; i < 8; i += 1) files[`f${i}.ts`] = `${"x".repeat(200)}\n`.repeat(40);
    const c = setup(files);
    const section = await c.context.excerpts(c.ws, Object.keys(files).map((file) => ({ file })), []);
    assert.ok(section.length <= 10_000, `${section.length}`);
    assert.match(section, /f0\.ts:1-40\n```/);
    assert.match(section, /- f7\.ts:1-40 \(not pasted, read it yourself\)/);
  },
  async "excerpts without a range paste small files and outline large ones"() {
    const c = setup({
      "small.ts": "export const a = 1;\n".repeat(120),
      "large.ts": `export function first() {}\n${"//\n".repeat(200)}`,
      "large.txt": "t\n".repeat(200),
    });
    const section = await c.context.excerpts(
      c.ws,
      [{ file: "small.ts" }, { file: "large.ts", note: "api" }, { file: "large.txt" }],
      []
    );
    assert.match(section, /small\.ts:1-120\n```/);
    assert.match(section, /- large\.ts \(201 lines\): first:1: api/);
    assert.match(section, /- large\.txt \(200 lines\)/);
    assert.doesNotMatch(section, /\/\/\n/);
  },
  async "excerpts fence backticks and reach the end of a large file"() {
    const c = setup({
      "a.md": "text\n````js\ncode\n````\n",
      "huge.txt": `${"y".repeat(99)}\n`.repeat(7_000) + "the end\n",
    });
    assert.match(await c.context.excerpts(c.ws, [{ file: "a.md" }], []), /\n`````\n1\ttext[\s\S]*\n`````$/);
    const huge = await c.context.excerpts(c.ws, [{ file: "huge.txt", from: 7001, to: 7001 }], []);
    assert.match(huge, /7001\tthe end/);
  },
  async "excerpts leave out secrets, binary, missing and outside files"() {
    const c = setup({ ".env": "KEY=hidden", "server.key": "hidden", "bin.dat": Buffer.from([1, 0, 2]) });
    const outside = path.join(c.base, "outside.ts");
    fs.writeFileSync(outside, "hidden");
    const files = [".env", "server.key", "bin.dat", "missing.ts", "../outside.ts", outside, "."];
    if (process.platform !== "win32") {
      fs.symlinkSync(outside, path.join(c.ws, "link.ts"));
      fs.symlinkSync(path.join(c.ws, ".env"), path.join(c.ws, "harmless.txt"));
      files.push("link.ts", "harmless.txt");
    }
    const refs = files.map((file) => ({ file }));
    assert.equal(await c.context.excerpts(c.ws, refs, []), "");
    assert.equal(await c.context.excerpts(c.ws, refs, files), "");
  },
  async "a worker gets few general notes, the matching ones first, and the verifier all"() {
    const c = setup({ "a.ts": "export const a = 1;\n" });
    c.context.saveNotes(c.ws, "w", [{ file: null, text: "the invoice total is rounded" }]);
    c.context.saveNotes(c.ws, "w", [{ file: "a.ts", text: "own note" }]);
    for (let i = 0; i < 8; i += 1) c.context.saveNotes(c.ws, "w", [{ file: null, text: `general ${i}` }]);
    const texts = (section) => [...section.matchAll(/^- (?:general|a\.ts): (.*) \(@w\)$/gm)].map((m) => m[1]);

    assert.deepEqual(texts(await c.worker(["a.ts"], "Fix the invoice")), [
      "own note", "the invoice total is rounded",
      "general 7", "general 6", "general 5", "general 4", "general 3",
    ]);
    const verifier = await c.context.promptSection(c.ws, { role: "verifier", ownedFiles: ["a.ts"], text: "" });
    assert.equal(texts(verifier).length, 10);
  },
  async "the context block is read and taken out of an answer"() {
    const read = (text) => extractNotes(text);
    assert.deepEqual(read("Did it.\n<context>\n- src/a.ts: fact: one\n* `b.ts:12`: two\n- general: three\nnoise\n</context>\n[done] ok"), {
      text: "Did it.\n[done] ok",
      notes: [
        { file: "src/a.ts", text: "fact: one" },
        { file: "b.ts", text: "two" },
        { file: null, text: "three" },
      ],
    });
    assert.deepEqual(read("[done] ok"), { text: "[done] ok", notes: [] });
    // Never closed: the list goes, the rest of the answer stays
    assert.deepEqual(read("<context>\n- general: x\n\n[done] ok"), {
      text: "[done] ok", notes: [{ file: null, text: "x" }],
    });
    assert.equal(read("<context>\n- general: x\nThe end.").text, "The end.");
    assert.deepEqual(read("<context>- general: x</context>\n[done] ok"), {
      text: "[done] ok", notes: [{ file: null, text: "x" }],
    });
    assert.equal(read("[verified] ok\n<context>\n</context>").text, "[verified] ok");
    // Only mentioned
    const mention = "[done] the `<context>` block is read\n- a.ts: changed";
    assert.deepEqual(read(mention), { text: mention, notes: [] });
  },
};

let failures = 0;
for (const [name, test] of Object.entries(tests)) {
  try {
    await test();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  [FAIL] ${name}\n${err.stack}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
const total = Object.keys(tests).length;
console.log(`\n${total - failures}/${total} shared context tests passed`);
process.exit(failures ? 1 : 0);
