# Claude Code + Teamwork for Antigravity

Created by Eduardo Betezek Monteiro

**Claude Code + Teamwork** (`claude-teamwork`) is a self-contained, cross-platform Antigravity MCP App plugin that embeds the **Claude Code** IDE experience plus a **Multi-Agent Teamwork (Swarm)** orchestrator right inside Antigravity on **macOS** and **Windows** — powered 100% by your own Claude Code CLI subscription while keeping normal Antigravity chats **100% Gemini**.

---

## Two ways to use it

| | Where it runs | How to install |
|---|---|---|
| **Editor extension** (recommended for Antigravity IDE) | Own icon in the left bar, next to your code. Does not use Gemini, and needs Node.js only to build it from source. | **Install from VSIX...** (see below) |
| **Antigravity plugin** | Panel inside the Antigravity app | See [Installation & Setup](#installation--setup) |

Both share the same engine and interface. The extension keeps sessions and runs per project, and shares settings between windows.

**Extension on another computer (macOS or Windows):** the `.vsix` file alone is enough. Copy `claude-teamwork.vsix`, press **Cmd/Ctrl+Shift+P**, run **Extensions: Install from VSIX...**, pick the file, then run **Developer: Reload Window**. Details are in [Exporting the Editor Extension](#exporting-the-editor-extension-to-another-computer).

**Visual Studio Code:** the double-click installers use it when Antigravity IDE is not on the computer. To choose it yourself, run `./install-extension.command --vscode` (Mac) or `install-extension.cmd --vscode` (Windows). Neither the Windows installer nor the sign-in was tried on a real Windows computer yet.

**Install and sign in:** Claude Code and the Antigravity CLI (`agy`) are not inside the VSIX. Here Claude Code means its terminal version (CLI), which is separate from the Claude Code extension of the editor: having only that extension is not enough. For each one that is missing, the panel has an install button (**Install Claude Code CLI** for Claude) that runs its official installer (needs internet), and then a **Sign in** button. The two accounts are separate, and a CLI already installed and signed in on that computer is reused. The extension never sees your password.

---

## Key Features

1. **Claude Code Panel (Single-Agent Mode)**
   - Streaming extended-thinking blocks, structured tool cards (`Read`, `Edit` with unified red/green diffs, `Write`, `Bash`, `Glob`, `Grep`), clickable workspace file links that open directly in Antigravity's side pane, permission modes (`Plan`, `Edit`, `Auto`, `Full`), and multi-turn `--resume` session continuity.
2. **Teamwork Mode (Parallel Multi-Agent Claude Swarm)**
   - **`@lead` Planner** inspects your workspace and decides how many workers it needs, up to 50, and gives each one files that no other touches (`ownedFiles`, task briefs, and verification criteria).
   - **Parallel `@worker-*` Agents** execute concurrently via your local `claude` CLI while the conversation shows what each one is doing.
   - **Split simple tasks** (in **Team options**, on by default): `@lead` uses one worker unless parts of the work are independent, and keeps the same feature with one worker. A simple, independent part that is large enough gets its own worker on a cheaper model, also with Efficiency mode off; a failed check sends its fix back to the model of **Workers**. Turned off, the team splits only to run independent parts at the same time.
   - **No shared files at once**: workers that may touch the same files (same file, folder or pattern, or no files listed) run one after the other. Workers are told not to discard changes with git, `@verifier` is told about edits outside a worker's files and can send more than one worker to fix, and you are warned when another team or a Code chat is working in the same folder.
   - **Live agent panel**: click an agent to see its text while it is written, formatted as in the Code tab, with each tool call and the red/green change of each edit. The team conversation keeps one line per agent, plus the text of `@lead` when it does the task itself or answers you.
   - **`@verifier` Auditor** inspects modified files, diffs, and tests against the briefs — automatically triggering a targeted worker fix loop if issues are found before marking `[verified]`. It also checks the code that uses what changed, looks for regressions, runs the project's checks, and ends with a summary of what each worker changed.
   - **Simple requests**: for a very simple request, `@lead` can do the work itself instead of creating workers, and it answers plain questions directly. If your prompt asks to split the work or for a team, it always splits. `@verifier` normally still checks the result; the lead skips it only when it did a trivial task itself and checked it. When workers do the work, `@verifier` always runs. In Efficiency mode, the lead can also do a very simple request on a cheaper model. If your prompt asks not to lower the model, it keeps its own. If `@verifier` finds a problem, the fix runs on the lead's selected model.
   - **One conversation**: the tab works like the **Code** tab, with the same input at the bottom. Your goal, the plan, each agent's result and the final check appear as messages.
   - **Agents at the top**: click one in the graph to see its task, files, tokens and live output, to stop it, or to write only to it. While the lead is planning, the drawing shows an animation instead of workers, until the team is decided.
   - **Live User Steering**: write while the team works. A busy agent gets the message as soon as it finishes its current step, before its work is audited.
   - **Follow-ups**: write to a finished team and it plans, works and checks again in the same conversation. If you only ask something, `@lead` answers and nothing is changed.
   - **Honest results**: a run ends as an error, with the reason, if a worker fails or `@verifier` does not confirm the result.
3. **Automatic Dynamic Discovery of New Claude Models**
   - New Anthropic Claude models appear **automatically** without manual plugin updates through a 5-layer discovery engine:
     1. **Concrete versions** — the list shows versions such as `Claude Opus 5.6`. With no choice made, the newest Opus is used, and it follows new releases automatically.
     2. **Local Claude CLI & Config Introspection** (`~/.claude/settings.json`, `~/.claude.json`, and local CLI bundle inspection).
     3. **Direct Anthropic `/v1/models` API** (optional — used automatically whenever `ANTHROPIC_API_KEY` or a key in Settings is configured).
     4. **Unauthenticated Live Public Catalog Sync** (discovers newly released `claude-*` model IDs cached for 6 hours with offline fallback).
        The list shows the 3 latest versions of each model family, without older generations. `NEW` marks models released in the last 45 days.
     5. **Custom Model IDs** — add or remove any brand-new or preview model slug directly in the UI.
4. **Zero-Dependency Cross-Platform Runtime (macOS + Windows)**
   - `dist/server.cjs` and `dist/app.html` are pre-bundled into standalone files requiring **zero `node_modules`** at runtime and complying strictly with Antigravity's `default-src 'none'` iframe CSP.

---

## Installation & Setup

The editor extension needs only the `.vsix` file: see [Exporting the Editor Extension](#exporting-the-editor-extension-to-another-computer). The prerequisites and Options A and B below are for the older **Antigravity plugin (MCP App)** only.

### Prerequisites of the plugin (macOS & Windows)

1. **Node.js 18+** (`node -v`)
2. **Claude Code CLI** signed into your Claude Pro / Max / Team / Console account:
   - **macOS / Linux**:
     ```bash
     curl -fsSL https://claude.ai/install.sh | bash
     claude
     ```
   - **Windows (PowerShell)**:
     ```powershell
     irm https://claude.ai/install.ps1 | iex
     claude
     ```
     *(Alternative via npm on either OS: `npm install -g @anthropic-ai/claude-code`)*

---

### Option A: Install on macOS

From `claude-teamwork-plugin/` (or the portable `release/claude-teamwork/` folder):

```bash
./install-mac.sh
```

*(Or directly with Node: `node install.mjs`)*

- Installs the plugin into `~/.gemini/config/plugins/claude-teamwork/`.
- Automatically pins your active Node binary path (`process.execPath`) in the installed `mcp_config.json` when Node lives in `/opt/homebrew/bin` or `~/.nvm`, preventing `spawn node ENOENT` in the macOS Antigravity Desktop GUI.

---

### Option B: Install on Windows (No Build Step Required!)

1. Generate (or copy) the prebuilt portable folder `release/claude-teamwork/`:
   ```bash
   npm run build
   node scripts/export-portable.mjs
   ```
2. Copy the `release/claude-teamwork` folder to your Windows PC (via USB, cloud drive, or zip).
3. Open **PowerShell** inside `claude-teamwork` on Windows and run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
   ```
   *(Or run `node install.mjs` in PowerShell / Command Prompt.)*

- Installs cleanly into `%USERPROFILE%\.gemini\config\plugins\claude-teamwork\`.
- Automatically handles Windows `claude.exe` / `claude.cmd` resolution, `%USERPROFILE%\.local\bin` & `%APPDATA%\npm` PATH enrichment, `file:///C:/...` side-pane file links, and `taskkill /T /F` process-tree cleanup.

---

## Opening & Using Claude Code + Teamwork in Antigravity

Once installed, Antigravity discovers `~/.gemini/config/plugins/claude-teamwork/` automatically:

- **Side Pane (`aux_pane`)**: Click **`+`** in the Antigravity side pane header and select **Claude Code**.
- **Full-Page View (`global`)**: Click **Claude Code** in the left sidebar for a wide view, with the details of an agent beside the conversation.
- **Slash Command**: Type `/claude-teamwork` in an Antigravity chat to open or refresh the panel on demand.

---

## Home Page and CLI Updates

The plugin opens on a **Home** page with your past chats and team runs, including the agents of each team. In the editor extension, that list is the side bar: **+** or a click on a session opens the full panel in a tab.

The version that is running appears on **Home** (the side bar list in the editor extension) and in **Settings**.

To update Claude Code, click the version pill at the top to open the setup window and start the update there. It runs `claude update`, only when you ask.

---

## Past Conversations

Click **Past conversations** in the **Code** tab, or type `/resume`, to find and continue older chats of the current project. The list includes chats made in the panel, in the terminal (`claude`), and in the Claude Code extension.

- Search by title or first message, then click a chat to open it. Your next message continues that same conversation.
- Removing a chat from the panel does not delete Claude Code's own history. The chat stays available in the terminal.

The list of sessions has two tabs. **Local** has the ones of this computer. **Cloud** has the ones on claude.ai, also those that other computers share through Remote Control. It shows the sessions of this project's GitHub repository first; those of other projects are in a group of their own and open in the browser. Click a session to copy its conversation here and continue it. What you write next stays on this computer, and the code of the cloud session stays in its own branch. A session that this computer already has opens without a copy. The history of a Remote Control session is only on the computer where it started, so on another one it opens in the browser. Claude Code itself reads the list with your sign-in, which this panel never sees. It is an internal feature of Claude Code, so a new version may change it.

## Sleep, lock and Resume

While an agent works, in a chat or a team, the computer is kept awake. The screen can still turn off and lock.

Closing the lid, choosing sleep yourself, shutting down or, on Windows, running `wsl --shutdown` still interrupts the work. A **Resume** button then appears above the input (or type `/continue`), and it continues the same conversation or the step where the team was, not a new one. Claude still reads the earlier conversation when it resumes, so this is not free.

---

## Remote Control (follow chats and teams from your phone)

Turn on **Show chats and teams in Remote Control** in **Settings** to follow and answer them in the Claude app or at claude.ai/code. It applies from the next turn. **Open remote** appears in the chat, the team and the agent views once there is a link. In **Teamwork**, `/remote-control` (or `/rc`) turns the setting on.

- It needs a Claude account sign-in, not an API key.
- Anyone signed in to your account can control those chats and teams.
- The computer must stay on and connected.

Without the setting, in the **Code** tab, type `/remote-control` (or `/rc`) to open the current chat in a terminal with Claude Code's Remote Control. The terminal shows a link: open it in the Claude app or at claude.ai/code to follow the chat and answer it. When you close the terminal, the messages exchanged on the phone come back to the panel.

- The terminal must stay open.
- The terminal way works for chats that Claude has already answered.
- While the terminal is open, the panel does not send messages in that chat.

## The Input Box

The same in the **Code** and **Teamwork** tabs. In Teamwork, attached files are copied to the extension's data folder, outside your project, and the agents read them from there.

- **Attachments**: paste, drop, or attach images, PDFs, and text files. You can also send an image without any text.
- **`@`** searches the files of the project and adds one to the message.
- **`/`** opens the list of commands.
- **`Shift+Tab`** changes the permission mode (`Plan`, `Edit`, `Auto`, `Full`).
- **Microphone** dictates the message (see Voice below).
- **↑** with an empty input brings back your earlier prompts, also after a reload. **↓** goes forward again.
- Each message you sent has a **Copy** button, to copy the prompt again.

| Attachment | Limit |
|---|---|
| Files per message | 10 |
| Image (PNG, JPEG, GIF, WebP) | 5 MB each. Larger ones are scaled down when possible, except GIFs |
| PDF | 20 MB each |
| Text file | 512 KB each |
| Everything together | 25 MB |

### Permission modes

| Mode | What Claude can do |
|---|---|
| Plan | Reads the project and proposes, without changing files |
| Edit | Changes the files of the project, and asks you before changing one outside it, running a command or using another tool |
| Auto | Changes files, and Claude decides which commands are safe to run. The others are blocked, or you are asked |
| Full | Does everything without asking, also outside the project |

The question appears above the input box, with the command in full. **Allow once** covers that request only. **Allow in this chat** (or **team**) also covers the next requests of the kind shown on the button, and is forgotten with the chat. After **Deny**, Claude goes on without it. While a question is open, the agent waits and spends no tokens.

In **Teamwork**, `@verifier` follows the mode too: in **Edit** it asks before each command, in **Auto** Claude decides which are safe, and in **Plan** it runs none. It never edits files. When it asks, choose **Allow in this team** to approve that kind of command for the whole team.

An Anthropic API key saved in **Settings** (optional) stays in the encrypted storage of the editor, and Claude Code keeps it, and other credentials in environment variables, out of the commands that agents run. The MCP plugin has no such storage: there the key is in a file that only your user can read.

**Auto** is the default of a new installation; a mode you already chose is kept. It needs a Claude plan and a model that support it. Without them, Claude asks you, as in **Edit**.

### Voice

The microphone button in the input box writes what you say (macOS only for now). The first use asks for **Microphone** and **Speech Recognition** permission. When on-device recognition is not available for your language, the speech may be processed by Apple.

---

## Model, effort and tokens

Click the model name to open the menu. Claude and Gemini models are in one list, each with the symbol of its AI. Older versions and custom model IDs are under **More models**.

- **Effort** sets how much the model thinks. Higher effort spends more tokens. The bar has a dot for each level and changes with the selected AI: Claude goes from Default to Max, and Gemini shows only the levels that the chosen model has. In **Teamwork** with a Gemini model, a second bar sets the effort of the lead and the verifier, which stay on Claude.
- **Context window** sets the size at which Claude summarizes the conversation: automatic, 200k, 400k, 600k or 1M tokens. A smaller size spends fewer tokens, and it is never more than the model allows. It also applies to the Claude agents of a team, but not to Gemini. **Automatic** follows Claude Code and any size you saved there.
- **Efficiency mode** saves tokens by using cheaper Claude models where it can. The model you select is the strongest one used. The button shows it, for example `Efficiency (Sonnet 5.6 - Low)`. Choosing cheaper models and efforts happens in Efficiency mode. With it off, the lead, workers and verifier use the models selected in **Team options**, except for simple tasks when **Split simple tasks** is on.
  - In the **Code** tab, the model you selected reads each message first and chooses who answers it: itself or a cheaper Claude model, and with which effort. Your model and effort are the highest it can use (**Default** effort means Medium). This takes a moment and a few hundred tokens. When it lowers them, the line with the time and the tokens says so from the start, for example `↓ Haiku 5.5 Low instead of Opus 5.6 High`, and it stays under the answer. If you ask in the message not to lower the model, it keeps yours. In a long chat the model is not lowered while the conversation is still in the cache, because sending it all to another model would cost more. Commands that start with `/` and chats with Remote Control on always use your model and effort.
  - In **Teamwork**, the selected model runs the lead. The lead gives simpler tasks to cheaper models, even inside one file. No worker or verifier runs on a stronger model than the selected one.
  - If no Claude model is selected, Opus is the limit.
  - Claude starts without connectors (MCP) and skills, except when your message starts with `/`.
  - The effort you choose is the lead's, and it is also the limit. **Default** means Medium. Agents on the lead's model use the same effort or lower. Agents on cheaper models can use up to High, or the lead's effort if that is higher. The lead picks by what the task needs first, then by cost. Example: with the lead on Opus 5.6 Medium, a worker can be Opus 5.6 Medium or Low, or Sonnet High, Medium or Low.
  - It is on by default in **Teamwork** and off in the **Code** tab. Each tab keeps its own choice.
  - Picking another Claude model keeps the mode on. Picking a Gemini model turns it off in that tab.
- **Team options**, in the **Teamwork** tab, set a model for each role and how many workers run at the same time; the others wait in line. The size of the team is decided by the lead, or by you when you write a number in the goal.
- **Tokens** appear under each answer, for the whole chat, and for each Teamwork agent. The count of an agent covers the current request only; earlier requests stay in the team total. The dollar value is the API price; with a Claude plan it counts toward your limit instead. In the **Code** tab, the same line shows the model and the effort that ran, for example `Opus 5.6 High`; without a chosen effort, only the model.
- **View Usage**, in the model menu, opens when the mouse is over it, and a click keeps it open. It shows how much is left of your Claude plan (5-hour and weekly limits) and of your Gemini quota, and when each resets. The Claude numbers are read when the panel opens, without sending a message or spending tokens, and are also updated with each answer; with an older CLI they appear after the first message. They are kept after a restart, and the panel shows when they were read. Next to **Claude plan** is the plan you have (Pro, Max 5x…); click it to open the claude.ai page where you upgrade or downgrade it.
- **Team compared with one model**: when a prompt ends, the team shows an estimate of the tokens and API price for that prompt, and also for the whole conversation when there were earlier prompts, next to what the lead's model with its effort would use alone (for example "Opus 5.6 Medium alone"). If the lead worked alone, it shows only what was spent. It is an estimate, not a measurement: it assumes the same steps done in one conversation. The team can also come out more expensive.

---

## Gemini

Open the model menu and choose a Gemini model:

- In the **Code** tab, Gemini answers the chat. You can change between Claude and Gemini in the same chat: the one that takes over gets the text of the messages it missed (the latest 16,000 characters), but not the files or tool results.
- **Orchestrator** is Google's own team of AIs. Click it to choose the Gemini that leads; that one decides which AI does each part. Google sets its effort, and the Antigravity CLI does not let you change it. In **Teamwork**, the effort slider is for the Claude lead and verifier.
- In **Teamwork**, every worker runs on Gemini. You can also set this in **Workers**, under **Team options**. With Efficiency mode on, the menu shows the Claude models only for information, since the lead chooses among them for each task. A Gemini model can still be selected there, and then it does the work of every worker.
- To use both kinds of workers, keep a Claude model and choose a Gemini one in **Mix in Gemini workers**, under **Team options**. The lead then decides who does each task.

Good to know:

- Gemini is optional. It needs the Antigravity CLI (`agy`): in the editor extension, click **Install Antigravity CLI** if it is missing, then **Sign in to Gemini** to use your Google account. You can also run `agy login` in a terminal.
- It uses the Antigravity quota of that account. The extension never reads your Google password or tokens; `agy` handles the sign-in.
- In a team, only workers can be Gemini. The lead and the verifier are always Claude.
- With mixed workers, the lead picks Gemini for self-contained tasks. You can also ask for a split in the goal, such as "use Gemini for the texts".
- The lead knows how much is left of your Claude plan and of your Gemini quota. An AI with little left gets only simple tasks, or none. With mixed workers, Gemini gets no tasks when 5% or less is left.
- The permission mode applies to Gemini too, together with the permission rules you saved in Antigravity. Gemini cannot ask you for permission in the panel. If `agy` cannot work in that mode, the chat or worker stops with an error.
- If Gemini is not available when a team starts, the team works with Claude only and says why.

---

## Shared context of the team

Teamwork agents share what is already known about the project, so they do not each explore it from zero:

- **Project map**: the source files with their main functions, classes and headings, and the line of each. It is built on this computer, without Claude. Files that may hold secrets, such as `.env`, `.pem`, `.key` and `credentials*`, are left out.
- **Notes**: short facts the agents write down for each other, also for later requests and runs. A note is marked as outdated when its file changes, and removed when its file is deleted.

It is kept on this computer, separately for each project. Only the parts useful to an agent are sent to Claude, in that agent's prompt. To see or clear it, open the **Shared context** window in the **Teamwork** tab. Clearing removes the notes; the map is built again when the team needs it.

The lead also points to the exact lines each worker needs. Code from files that the worker does not edit is already in its prompt, and a worker that depends on another one starts after it and gets its report. Large jobs are split into small tasks, because a short conversation spends fewer tokens than a long one.

- **Shared reads**: the team reuses the code it already read. Code read by the lead, or by a worker that another one depends on, goes into the next worker's prompt when its task names that file. The verifier starts with the code around the team's changes. The code is taken from disk again when the agent starts, so it is current. It is kept only in memory and uses no extra model calls. Limits: workers already running at the same time do not receive each other's reads, and an agent still has to read a file itself before editing it.

---

## Switching Back to 100% Gemini Anytime

This plugin is engineered so **Claude and Gemini never collide**:

1. **Normal Chats Stay 100% Gemini Automatically**: The bundled `/claude-teamwork` skill carries an explicit opt-in-only trigger — it **never** activates during normal coding, debugging, or general chats. Simply type in Antigravity's main chat box as usual to use 100% Gemini.
2. **Close the Panel**: Closing the **Claude Code** side pane immediately stops UI polling; zero Claude CLI tokens or background calls occur unless you explicitly start a prompt in the Claude Code / Teamwork panel.
3. **One-Click Plugin Toggle**: Open **Customizations -> Plugins -> Claude Code + Teamwork** (`customization://claude-teamwork` inside Antigravity) to disable or re-enable the entire plugin live with zero restart required.

---

## Exporting the Editor Extension to Another Computer

```bash
npm run export:extension
```

**The `.vsix` file alone is enough.** Copy `release/claude-teamwork.vsix` to the other Mac or Windows PC, then:

1. Press **Cmd/Ctrl+Shift+P** and run **Extensions: Install from VSIX...**.
2. Pick the file.
3. Run **Developer: Reload Window**.

`release/claude-teamwork-extension.zip` is only a convenience: extract it and double-click `install-extension.command` (Mac) or `install-extension.cmd` (Windows), as `LEIA-ME.txt` explains. On a Mac, if the system blocks the file, choose **Open Anyway** in **System Settings → Privacy & Security**, or run `bash install-extension.command` in Terminal.

On the other computer:

- It needs Antigravity IDE or VS Code. The extension does not need Node.js or Python.
- Claude Code and the Antigravity CLI (`agy`) are not inside the VSIX. Here Claude Code means its terminal version (CLI), which is separate from the Claude Code extension of the editor: having only that extension is not enough. The panel has install (**Install Claude Code CLI** for Claude; official installer, needs internet) and **Sign in** buttons for each. The accounts are separate, and a CLI already installed and signed in is reused.
- Teams need Claude. Gemini is optional, and Gemini-only chats work without Claude.
- Logins, settings and history are not copied.
- Voice works on macOS only, and is included only when the VSIX is built on a Mac.

---

## Releasing a New Version

Installed copies (1.26.0 or newer) update themselves to the latest [GitHub release](https://github.com/dubetezek-stack/ClaudeTeamWork/releases).

Releases come only from the `master` branch. Only the owner of the repository can push to it, merge into it, or create, move and delete `v*` tags (GitHub rulesets). Everyone else opens a pull request.

1. Raise `version` in `extension/package.json`, commit, and bring the change to `master`: `git push GitHubDev main main:master`.
2. Push a tag with the same number: `git tag v1.26.0`, then `git push GitHubDev v1.26.0`.

`.github/workflows/release.yml` then runs the tests, builds the VSIX on a Mac (needed for voice) and publishes the release. It stops if the tag and the version differ, or if the commit is not in `master`.

To do it by hand, run `npm run export:extension` and attach `release/claude-teamwork.vsix` to a new release with that tag. A draft or pre-release is not installed. Copies never go back to an older version: to undo a release, publish a newer one.

---

## Publishing to Open VSX

[Open VSX](https://open-vsx.org) is the catalog behind the Extensions panel of Antigravity. Publishing makes the extension public. Once, with your own accounts ([official guide](https://github.com/eclipse/openvsx/wiki/Publishing-Extensions)):

1. Create an [eclipse.org account](https://accounts.eclipse.org/user/register) and fill in your GitHub username.
2. Sign in to open-vsx.org with that GitHub account, choose **Log in with Eclipse** in the profile settings, and sign the **Publisher Agreement**.
3. Create an access token in **Settings → Access Tokens**. Keep it out of the repository.
4. Choose a publisher name and create its namespace. The token is read from `OVSX_PAT`:
   ```bash
   read -rs OVSX_PAT && export OVSX_PAT    # paste the token, press Enter
   npx ovsx create-namespace <name>
   ```
   To show the extension as verified, also [claim the namespace](https://github.com/eclipse/openvsx/wiki/Namespace-Access).
5. Choose a license and save its text as `extension/LICENSE`.

Then, for each version:

```bash
npm run build
node scripts/publish-extension.mjs --publisher <name>             # only creates and checks the VSIX
node scripts/publish-extension.mjs --publisher <name> --publish   # uploads it (needs OVSX_PAT)
```

The `ovsx` tool needs Node.js 22 or newer.

**A new publisher is a new extension.** The published one is `<name>.claude-teamwork`, not `local.claude-teamwork`. Uninstall the local one before installing it, or both will run. Settings and history do not carry over. The repository keeps the publisher `local`, which the installers check.

---

## Building & Verifying from Source

```bash
# Install build dependencies
npm install

# Typecheck + bundle standalone dist/server.cjs & self-contained dist/app.html
npm run build

# Install locally into ~/.gemini/config/plugins/claude-teamwork/
npm run install:plugin

# Export zero-dependency Windows/macOS portable folder to release/claude-teamwork/
npm run export:portable

# Run automated end-to-end verification suite
npm test
```
