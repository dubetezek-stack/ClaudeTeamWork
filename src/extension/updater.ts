import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";

const REPO = "dubetezek-stack/ClaudeTeamWork";
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${REPO}/releases`;
/** Under another publisher (Open VSX) the editor updates it, and this VSIX would be a second copy. */
const OWN_ID = "local.claude-teamwork";

const LAST_CHECK_KEY = "update.lastCheck";
/** Shared by all windows, so opening several at once asks GitHub only once. */
const MIN_INTERVAL_MS = 10 * 60 * 1000;
const RECHECK_MS = 6 * 60 * 60 * 1000;
const BUSY_POLL_MS = 15_000;
const MAX_VSIX_BYTES = 50 * 1024 * 1024;

export interface Release {
  version: string;
  pageUrl: string;
  downloadUrl: string;
  sha256: string;
}

export interface UpdaterOptions {
  context: vscode.ExtensionContext;
  /** Whether a reload now would interrupt agents of this window. */
  isBusy: () => Promise<boolean>;
  log: (line: string) => void;
}

function parseVersion(text: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return match ? match.slice(1).map(Number) : null;
}

export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  const at = a.findIndex((part, i) => part !== b[i]);
  return at >= 0 && a[at] > b[at];
}

/** Reads GitHub's answer. Throws when the release cannot be installed safely. */
export function readRelease(data: unknown): Release {
  const { tag_name: tag, assets } = (data ?? {}) as { tag_name?: unknown; assets?: unknown };
  if (typeof tag !== "string" || !parseVersion(tag)) {
    throw new Error("The latest release has no version tag such as v1.2.3.");
  }
  const files = (Array.isArray(assets) ? assets : []) as Array<Record<string, unknown>>;
  const file = files.find((f) => /^claude-teamwork[\w.-]*\.vsix$/.test(String(f?.name)));
  if (!file) throw new Error(`Release ${tag} has no claude-teamwork .vsix file.`);

  const downloadUrl = String(file.browser_download_url);
  if (!downloadUrl.startsWith(`${RELEASES_PAGE}/download/`)) {
    throw new Error(`Release ${tag} has an unexpected download address.`);
  }
  const digest = /^sha256:([0-9a-f]{64})$/.exec(String(file.digest));
  if (!digest) throw new Error(`Release ${tag} has no checksum.`);
  return {
    version: tag.replace(/^v/, ""),
    pageUrl: `${RELEASES_PAGE}/tag/${tag}`,
    downloadUrl,
    sha256: digest[1],
  };
}

async function request(url: string, timeoutMs: number): Promise<Response> {
  const response = await fetch(url, {
    headers: { "User-Agent": "claude-teamwork-updater" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}.`);
  return response;
}

async function download(release: Release): Promise<Buffer> {
  const response = await request(release.downloadUrl, 120_000);
  if (Number(response.headers.get("content-length")) > MAX_VSIX_BYTES) {
    throw new Error("The update is larger than expected.");
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(data).digest("hex") !== release.sha256) {
    throw new Error("The downloaded file does not match its checksum.");
  }
  return data;
}

/**
 * Installs the latest GitHub release when the editor opens, and on the user's command.
 * The new version is used after a reload, which is always the user's choice.
 */
export class Updater implements vscode.Disposable {
  private readonly version: string;
  private timer: NodeJS.Timeout | undefined;
  private working = false;
  /** Installed by this window, which still runs the old version. */
  private installed: string | undefined;
  private offering = false;
  private disposed = false;

  constructor(private readonly options: UpdaterOptions) {
    this.version = String(options.context.extension.packageJSON.version);
  }

  public start(): void {
    const { context } = this.options;
    if (context.extension.id !== OWN_ID || context.extensionMode !== vscode.ExtensionMode.Production) return;
    void this.check(false);
    this.timer = setInterval(() => void this.check(false), RECHECK_MS);
  }

  public dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
  }

  /** `manual` is the user's command: it always asks GitHub and always answers. */
  public async check(manual: boolean): Promise<void> {
    if (this.working) {
      if (manual) void vscode.window.showInformationMessage("An update check is already in progress.");
      return;
    }
    this.working = true;
    try {
      const release = await this.findUpdate(manual);
      if (!release || this.disposed) return;
      if (this.installed !== release.version && !(await this.update(release, manual))) return;
      void this.offerReload(release);
    } finally {
      this.working = false;
    }
  }

  private async findUpdate(manual: boolean): Promise<Release | null> {
    const { context, log } = this.options;
    if (context.extension.id !== OWN_ID) {
      if (manual) void vscode.window.showInformationMessage("The editor updates this copy of Claude Teamwork.");
      return null;
    }
    const state = context.globalState;
    if (!manual) {
      const enabled = vscode.workspace.getConfiguration("claudeTeamwork").get("checkForUpdates", true);
      const elapsed = Date.now() - state.get(LAST_CHECK_KEY, 0);
      // A negative time means that the clock was changed
      if (!enabled || (elapsed >= 0 && elapsed < MIN_INTERVAL_MS)) return null;
    }
    try {
      await state.update(LAST_CHECK_KEY, Date.now());
      const release = readRelease(await (await request(LATEST_URL, 15_000)).json());
      if (isNewer(release.version, this.version)) return release;
      if (manual) {
        void vscode.window.showInformationMessage(`Claude Teamwork ${this.version} is the latest version.`);
      }
    } catch (err) {
      // Offline, for example. The next start tries again.
      await state.update(LAST_CHECK_KEY, undefined);
      log(`Update check failed: ${errorText(err)}`);
      if (manual) void vscode.window.showErrorMessage(`Could not check for updates: ${errorText(err)}`);
    }
    return null;
  }

  /** Returns whether it was installed. An automatic update that fails only writes to the log. */
  private async update(release: Release, manual: boolean): Promise<boolean> {
    const { context, log } = this.options;
    try {
      await vscode.window.withProgress(
        {
          location: manual ? vscode.ProgressLocation.Notification : vscode.ProgressLocation.Window,
          title: `Updating Claude Teamwork to ${release.version}...`,
        },
        () => this.install(release)
      );
      this.installed = release.version;
      log(`Installed version ${release.version}. It is used after a reload.`);
      return true;
    } catch (err) {
      await context.globalState.update(LAST_CHECK_KEY, undefined);
      log(`Update failed: ${errorText(err)}`);
      if (manual) void this.showFailure(release, err);
      return false;
    }
  }

  private async showFailure(release: Release, err: unknown): Promise<void> {
    const choice = await vscode.window.showErrorMessage(
      `Could not update Claude Teamwork: ${errorText(err)}`,
      "Open Download Page"
    );
    if (choice) await vscode.env.openExternal(vscode.Uri.parse(release.pageUrl));
  }

  private async install(release: Release): Promise<void> {
    const data = await download(release);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "claude-teamwork-update-"));
    try {
      const file = path.join(dir, "claude-teamwork.vsix");
      await fs.promises.writeFile(file, data);
      await vscode.commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(file));
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** A reload stops the agents of this window, so it is only offered when none is working. */
  private async offerReload(release: Release): Promise<void> {
    if (this.offering) return;
    this.offering = true;
    try {
      await this.askReload(release);
    } finally {
      this.offering = false;
    }
  }

  private async askReload(release: Release): Promise<void> {
    const { isBusy } = this.options;
    let told = false;
    while (!this.disposed) {
      if (await isBusy()) {
        if (!told) {
          void vscode.window.showInformationMessage(
            `Claude Teamwork ${release.version} is installed. You can reload when the agents finish.`
          );
          told = true;
        }
        await new Promise((resolve) => setTimeout(resolve, BUSY_POLL_MS));
        continue;
      }
      const answer = await vscode.window.showInformationMessage(
        `Claude Teamwork ${release.version} is installed. Reload the window to use it.`,
        "Reload Window",
        "What's New"
      );
      if (!answer) return;
      if (answer === "What's New") {
        // The notification closed with the click, so it is shown again
        await vscode.env.openExternal(vscode.Uri.parse(release.pageUrl));
        continue;
      }
      // Work may have started while the message was open
      if (await isBusy()) {
        told = false;
        continue;
      }
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
      return;
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
