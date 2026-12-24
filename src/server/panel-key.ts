/**
 * Proves that a call comes from the panel. MCP hosts are asked to hide the `app_*` tools from
 * the model, but nothing makes them do it. The key goes inside the panel's page, which the
 * model does not get, and each call of the panel brings it back.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writePrivateFile } from "./platform";

const FILE = "panel-key";
const VALID = /^[0-9a-f]{64}$/;

/** Saved, because a host may show a page that an earlier process of this server gave it. */
export function loadPanelKey(dataDir: string): string {
  const file = path.join(dataDir, FILE);
  const saved = () => {
    try {
      const text = fs.readFileSync(file, "utf8").trim();
      return VALID.test(text) ? text : undefined;
    } catch {
      return undefined;
    }
  };
  const existing = saved();
  if (existing) return existing;
  const key = randomBytes(32).toString("hex");
  try {
    writePrivateFile(file, key);
  } catch {
    return key; // works until this process ends
  }
  return saved() ?? key;
}

export function addPanelKey(html: string, key: string): string {
  return html.replace("<head>", () => `<head>\n  <meta name="claude-teamwork-key" content="${key}" />`);
}
