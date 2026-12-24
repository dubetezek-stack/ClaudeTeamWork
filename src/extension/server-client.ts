import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export interface ServerOptions {
  serverPath: string;
  dataDir: string;
  configDir: string;
  workspacePath?: string;
  /** Read each time the server starts, since the server only keeps it in memory. */
  readApiKey: () => Promise<string | undefined>;
  log: (line: string) => void;
}

/** They download something, which may take longer than the usual limit. */
const SLOW_TOOLS = new Set(["app_update_cli", "app_cloud_open"]);

/**
 * Runs the same `server.cjs` as the MCP App plugin, one process per window.
 * It starts on the first call and starts again if it ever exits.
 */
export class ServerClient {
  private connection: Promise<Client> | null = null;
  private disposed = false;

  constructor(private readonly options: ServerOptions) {}

  /** False when no process was started, so nothing can be working in it. */
  public get isRunning(): boolean {
    return this.connection !== null;
  }

  public async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (this.disposed) throw new Error("Claude Teamwork is shutting down.");
    this.connection ??= this.connect();
    const client = await this.connection;
    // The server gives `claude update` 180 s, but the SDK stops waiting after 60 s by default
    const options = SLOW_TOOLS.has(name) ? { timeout: 200_000 } : undefined;
    return client.callTool({ name, arguments: args }, undefined, options);
  }

  /** Closes the server's stdin, which makes it stop every running agent and exit. */
  public async dispose(): Promise<void> {
    this.disposed = true;
    const connection = this.connection;
    this.connection = null;
    await connection?.then((client) => client.close()).catch(() => {});
  }

  private async connect(): Promise<Client> {
    const { serverPath, dataDir, configDir, workspacePath, readApiKey, log } = this.options;
    const client = new Client({ name: "claude-teamwork-extension", version: "1.0.0" });
    client.onclose = () => {
      this.connection = null;
      if (!this.disposed) log("Server stopped. It starts again on the next action.");
    };

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath, "--data-dir", dataDir, "--config-dir", configDir, "--editor-host"],
      cwd: workspacePath,
      env: serverEnv(workspacePath),
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => log(chunk.toString().trimEnd()));

    try {
      // Before the server starts, which would otherwise save the settings without an old key
      const anthropicApiKey = await readApiKey();
      await client.connect(transport);
      if (anthropicApiKey) {
        await client.callTool({ name: "app_save_config", arguments: { anthropicApiKey } });
      }
      return client;
    } catch (err) {
      this.connection = null;
      log(`Could not start the server: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }
}

/** The editor's own variables must not reach the Claude CLI or the commands it runs. */
function serverEnv(workspacePath?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(VSCODE_|ELECTRON_|NODE_OPTIONS$)/.test(key)) env[key] = value;
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  if (workspacePath) env.CLAUDE_TEAMWORK_WORKSPACE = workspacePath;
  return env;
}
