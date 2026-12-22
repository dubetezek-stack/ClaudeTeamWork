---
name: claude-teamwork
description: Open and control the Claude Code + Teamwork MCP App panel. Use ONLY when the user explicitly invokes `/claude-teamwork` (or explicitly asks to open the Claude Code + Teamwork plugin UI). NEVER trigger or load this skill in normal coding, planning, debugging, or general Gemini conversations.
---

# Claude Code + Teamwork (`/claude-teamwork`)

> **Activation Guardrail (Strict Opt-In Only):**
> Activate this skill **only** when the user explicitly invokes `/claude-teamwork` or explicitly asks to open the **Claude Code + Teamwork** plugin panel. Do **not** activate it during normal Antigravity chats — default conversations remain 100% native Gemini without interference.

## What This Skill Does

The **Claude Code + Teamwork** plugin embeds an isolated MCP App UI panel backed by the user's own local `claude` CLI subscription (on macOS, Windows, or Linux):

1. **Claude Code Mode**: Interactive single-agent Claude Code sessions with live streaming thinking blocks, unified file-diff tool cards, permission tiers (`plan`, `edit`, `full`), and `--resume` conversation continuity.
2. **Teamwork (Multi-Agent Swarm) Mode**: Coordinated multi-agent execution where `@lead` inspects the workspace and decomposes a goal into non-overlapping slices, parallel `@worker` Claude agents execute concurrently, a shared `#seq` board tracks progress, and `@verifier` audits diffs/tests with an automated fix loop.
3. **Automatic Dynamic Model Discovery**: Automatically surfaces evergreen aliases (`default`, `sonnet`, `opus`, `haiku`, `opusplan`) plus newly released Anthropic Claude models via CLI introspection, Anthropic `/v1/models`, and public catalog sync — with support for custom model IDs.

## Procedure When Invoked

1. **Open or Refresh the Panel**
   Call the `open_claude_teamwork` MCP tool (on server `claude-teamwork_claude-teamwork`) with `{}`.
   - Calling `open_claude_teamwork` launches (or updates) the **Claude Code** side-pane / full-page MCP App UI and returns the current CLI & model state.

2. **Report a Brief Readiness Summary**
   From the `open_claude_teamwork` result:
   - Confirm that the **Claude Code + Teamwork** panel is open (also accessible anytime via the side-pane **`+` -> Claude Code** menu or the left sidebar **Claude Code** view).
   - State whether the local `claude` CLI was detected and authenticated; if missing, point the user to the one-click macOS/Windows setup instructions shown in the panel's Setup Banner.
   - Mention the currently selected default model and active workspace path.

3. **Keep Gemini & Claude Cleanly Separated**
   - Remind the user (in one short line if helpful) that everything inside the **Claude Code** panel runs directly on their `claude` CLI subscription, while closing the panel or chatting normally in Antigravity uses **100% Gemini** — and they can toggle the entire plugin anytime at `[claude-teamwork](customization://claude-teamwork)`.
