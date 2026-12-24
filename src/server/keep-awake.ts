/**
 * Keeps the computer from sleeping while an agent works. Only system sleep is
 * blocked: the screen may still turn off and lock. Every failure is silent.
 */
import { ChildProcess, spawn } from "node:child_process";
import os from "node:os";
import { findProgram, isFile, windowsSystemProgram } from "./platform";

const LINGER_MS = 5_000;

let holders = 0;
let helper: ChildProcess | null = null;
let stopTimer: NodeJS.Timeout | null = null;

/** Returns the release. Calling it more than once does nothing. */
export function keepAwake(): () => void {
  if (process.env.CLAUDE_TEAMWORK_KEEP_AWAKE === "0") return () => {};
  holders += 1;
  if (stopTimer) clearTimeout(stopTimer);
  stopTimer = null;
  start();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders > 0) return;
    stopTimer = setTimeout(stop, LINGER_MS);
    stopTimer.unref();
  };
}

function isWsl(): boolean {
  if (process.platform !== "linux") return false;
  return Boolean(process.env.WSL_DISTRO_NAME) || os.release().toLowerCase().includes("microsoft");
}

/**
 * Holds the request until stdin closes. On WSL it also keeps one process inside
 * the distro, which Windows would otherwise shut down as idle. That process
 * reads from a pipe of this script, so it cannot outlive it.
 */
function powershellScript(distro?: string): string {
  // The name goes into a command line, so anything unusual is left out
  const safe = distro && /^[\p{L}\p{N}][\p{L}\p{N} ._()+-]*$/u.test(distro) ? distro : null;
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$power = Add-Type -Name Power -Namespace ClaudeTeamwork -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'`,
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
    "$null = $power::SetThreadExecutionState([uint32]2147483649)",
    ...(safe
      ? [
          "$info = New-Object System.Diagnostics.ProcessStartInfo",
          "$info.FileName = $env:SystemRoot + '\\System32\\wsl.exe'",
          `$info.Arguments = '-d "${safe}" --exec cat'`,
          "$info.WorkingDirectory = $env:SystemRoot",
          "$info.UseShellExecute = $false",
          "$info.CreateNoWindow = $true",
          "$info.RedirectStandardInput = $true",
          "$distro = [System.Diagnostics.Process]::Start($info)",
        ]
      : []),
    "$null = [Console]::In.ReadToEnd()",
    ...(safe ? ["$distro.StandardInput.Close()"] : []),
  ].join("; ");
}

function helperCommand(): { command: string; args: string[] } | null {
  if (process.platform === "darwin") {
    return { command: "/usr/bin/caffeinate", args: ["-i", "-s", "-w", String(process.pid)] };
  }
  const powershell = (command: string, distro?: string) => ({
    command,
    args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", powershellScript(distro)],
  });
  if (process.platform === "win32") {
    return powershell(windowsSystemProgram("WindowsPowerShell\\v1.0\\powershell.exe"));
  }
  if (isWsl()) {
    // Not in PATH when the distro does not take over the Windows one
    const mounted = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    const found = findProgram("powershell.exe") ?? (isFile(mounted) ? mounted : null);
    return found ? powershell(found, process.env.WSL_DISTRO_NAME) : null;
  }
  const inhibit = findProgram("systemd-inhibit");
  const cat = findProgram("cat");
  if (!inhibit || !cat) return null;
  return {
    command: inhibit,
    args: ["--what=sleep", "--who=Claude Teamwork", "--why=An agent is working", cat],
  };
}

function start(): void {
  if (helper) return;
  try {
    const found = helperCommand();
    if (!found) return;
    const child = spawn(found.command, found.args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    const forget = () => {
      if (helper === child) helper = null;
    };
    child.on("error", forget);
    child.on("exit", forget);
    child.stdin?.on("error", () => {});
    child.unref();
    helper = child;
  } catch {
    // the computer may sleep, as it did before
  }
}

function stop(): void {
  if (stopTimer) clearTimeout(stopTimer);
  stopTimer = null;
  const child = helper;
  helper = null;
  if (!child) return;
  try {
    // The others end when their input does, which also reaches Windows from WSL
    child.stdin?.end();
    if (process.platform === "darwin") child.kill();
  } catch {
    // already gone
  }
}

process.once("exit", stop);
