import fs from "node:fs";
import path from "node:path";
import type * as vscode from "vscode";

const SECRET = "anthropicApiKey";

interface ApiKeyOptions {
  secrets: vscode.SecretStorage;
  /** Where versions before 1.35.0 kept the key, in config.json. */
  configDir: string;
  log: (line: string) => void;
}

/** The Anthropic API key, kept in the editor's encrypted storage and never in a settings file. */
export class ApiKeyVault {
  constructor(private readonly options: ApiKeyOptions) {}

  /** Moves a key saved by an earlier version first. */
  public async read(): Promise<string | undefined> {
    const { secrets, log } = this.options;
    const old = this.takeFromFile();
    try {
      const stored = await secrets.get(SECRET);
      if (!old) return stored;
      if (!stored) await secrets.store(SECRET, old.key);
      old.remove();
      return stored || old.key;
    } catch (err) {
      log(`Could not use the editor's secret storage: ${err instanceof Error ? err.message : String(err)}`);
      return old?.key;
    }
  }

  public async save(key: string): Promise<void> {
    const { secrets } = this.options;
    if (key.trim()) await secrets.store(SECRET, key.trim());
    else await secrets.delete(SECRET);
  }

  /** Also called for what another window saved. */
  public onChange(listener: () => void): vscode.Disposable {
    return this.options.secrets.onDidChange((event) => {
      if (event.key === SECRET) listener();
    });
  }

  private takeFromFile(): { key: string; remove: () => void } | undefined {
    const file = path.join(this.options.configDir, "config.json");
    try {
      const { anthropicApiKey, ...rest } = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (typeof anthropicApiKey !== "string" || !anthropicApiKey.trim()) return undefined;
      return {
        key: anthropicApiKey.trim(),
        remove: () => {
          // Replaced in one step, so that a crash cannot leave half a file
          const temp = `${file}.${process.pid}.tmp`;
          fs.writeFileSync(temp, JSON.stringify(rest, null, 2), { mode: 0o600 });
          fs.renameSync(temp, file);
        },
      };
    } catch {
      return undefined; // no settings yet
    }
  }
}
