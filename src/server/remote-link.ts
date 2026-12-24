/** Makes a running CLI process visible in Claude Code Remote Control. */
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null;

export class RemoteLink {
  /** Where the conversation can be followed, once the CLI answered. */
  url?: string;
  error?: string;
  private readonly requestId = `remote-${randomUUID()}`;

  constructor(
    child: ChildProcess,
    name: string,
    private readonly onChange: () => void
  ) {
    // A CLI that cannot be reached remotely still does its turn
    try {
      if (!child.stdin?.writable) return;
      child.stdin.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: this.requestId,
          request: { subtype: "remote_control", enabled: true, name },
        })}\n`
      );
    } catch {
      // the process is ending; its exit reports why
    }
  }

  /** Returns whether the event was the answer to this request. */
  public onEvent(evt: Json): boolean {
    const response = evt.type === "control_response" && isObject(evt.response) ? evt.response : null;
    if (!response || response.request_id !== this.requestId) return false;
    const body = isObject(response.response) ? response.response : {};
    const url = response.subtype === "success" ? httpsUrl(body.session_url) : undefined;
    if (url) {
      this.url = url;
      this.error = undefined;
    } else {
      this.error =
        typeof response.error === "string" && response.error
          ? response.error
          : "Remote Control gave no link";
    }
    this.onChange();
    return true;
  }
}

/** The link is opened on a click, so nothing but https gets through. */
function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}
