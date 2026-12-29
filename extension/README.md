# Claude Teamwork

Created by Eduardo Betezek Monteiro

A team of Claude agents inside the editor. A lead plans the work, workers build in parallel, and a verifier checks the result. The verifier also checks the code that uses what changed, looks for regressions, runs the project's checks, and ends with a summary of what each worker changed. It uses your own Claude Code account.

For a very simple request, the lead can do the work itself instead of creating workers, and it answers plain questions directly. If you ask for a team or to split the work, it always splits. The verifier normally still checks the result; the lead skips it only when it did a trivial task itself and checked it.

**Needs:** Antigravity IDE or Visual Studio Code. Node.js and Python are not needed.

- **Claude Code** (needed for teams) and the **Antigravity CLI** (`agy`, optional, for Gemini) are not inside the extension. Here Claude Code means its terminal version (CLI), which is separate from the Claude Code extension of the editor: having only that extension is not enough. The panel has an install button for each (**Install Claude Code CLI** for Claude), which runs the official installer (needs internet), and then a **Sign in** button.
- The two accounts are separate. A CLI already installed and signed in on this computer is reused.
- Gemini-only chats work without Claude.

1. Open your project folder.
2. Click the **Claude Teamwork** icon in the left bar.
3. In the **Teamwork** tab, write the goal and send it.

The plan, each agent's result and the final check appear as one conversation. Click an agent in the graph to see its text while it is written, its tool calls and the change of each edit, stop it, or write only to it. While the lead is planning, the drawing shows an animation instead of workers, until the team is decided. Write again when the team finishes, and it continues from there.

## Home page

The extension opens on the **Home** page, which lists past chats and teams with their agents. Pick one to continue it.

The version that is running appears on **Home** (the side bar list in the editor extension) and in **Settings**.

## Updating Claude Code

Click the version pill at the top to open the setup window, then start the update there. It runs `claude update`, only when you ask.

## Past conversations

**Past conversations** in the **Code** tab lists the chats of this project, including those made in the terminal or in the Claude Code extension. Open one and keep writing to continue it. Removing a chat from the panel does not delete Claude Code's own history.

The list of sessions has two tabs. **Local** has the ones of this computer. **Cloud** has the ones on claude.ai, also those that other computers share through Remote Control. It shows the sessions of this project's GitHub repository first; those of other projects are in a group of their own and open in the browser. Click a session to copy its conversation here and continue it. What you write next stays on this computer, and the code of the cloud session stays in its own branch. A session that this computer already has opens without a copy. The history of a Remote Control session is only on the computer where it started, so on another one it opens in the browser. Claude Code itself reads the list with your sign-in, which this panel never sees. It is an internal feature of Claude Code, so a new version may change it.

## Sleep, lock and Resume

While an agent works, in a chat or a team, the computer is kept awake. The screen can still turn off and lock.

Closing the lid, choosing sleep yourself, shutting down or, on Windows, running `wsl --shutdown` still interrupts the work. A **Resume** button then appears above the input (or type `/continue`), and it continues the same conversation or the step where the team was, not a new one. Claude still reads the earlier conversation when it resumes, so this is not free.

## Remote Control

Turn on **Show chats and teams in Remote Control** in **Settings** to follow and answer them in the Claude app or at claude.ai/code. It applies from the next turn, and **Open remote** appears once there is a link. In **Teamwork**, `/remote-control` (or `/rc`) turns it on. In a chat that has no link, the same command opens the chat in a terminal with Claude Code's Remote Control.

It needs a Claude account sign-in, not an API key, and the computer must stay on and connected. Anyone signed in to your account can control those chats and teams.

## Input box

In the **Code** and **Teamwork** tabs you can paste, drop, or attach images, PDFs, and text files. The limits are 10 files per message: images up to 5 MB, PDFs up to 20 MB, text files up to 512 KB, and 25 MB in total.

Type `@` to mention a file and `/` for commands. Press `Shift+Tab` to change the permission mode.

With an empty input, **↑** brings back your earlier prompts, also after a reload, and **↓** goes forward again. Each message you sent has a **Copy** button.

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

## Model, effort and tokens

Click the model name to open the menu. Claude and Gemini models are in one list, each with the symbol of its AI. Older versions and custom model IDs are under **More models**.

- **Effort** sets how much the model thinks. Higher effort spends more tokens. The bar has a dot for each level and changes with the selected AI: Claude goes from Default to Max, and Gemini shows only the levels that the chosen model has. In **Teamwork** with a Gemini model, a second bar sets the effort of the lead and the verifier, which stay on Claude.
- **Context window** sets the size at which Claude summarizes the conversation: automatic, 200k, 400k, 600k or 1M tokens. A smaller size spends fewer tokens, and it is never more than the model allows. It also applies to the Claude agents of a team, but not to Gemini. **Automatic** follows Claude Code and any size you saved there.
- **Efficiency mode** saves tokens by using cheaper Claude models where it can. The model you select is the strongest one used. The button shows it, for example `Efficiency (Sonnet 5.6 - Low)`.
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

## Gemini

Open the model menu and choose a Gemini model:

- In the **Code** tab, Gemini answers the chat. You can change between Claude and Gemini in the same chat: the one that takes over gets the text of the messages it missed (the latest 16,000 characters), but not the files or tool results.
- **Orchestrator** is Google's own team of AIs. Click it to choose the Gemini that leads; that one decides which AI does each part. Google sets its effort, and the Antigravity CLI does not let you change it. In **Teamwork**, the effort slider is for the Claude lead and verifier.
- In **Teamwork**, every worker runs on Gemini. You can also set this in **Workers**, under **Team options**, and it works together with Efficiency mode.
- To use both kinds of workers, keep a Claude model and choose a Gemini one in **Mix in Gemini workers**, under **Team options**. The lead then decides who does each task.

Good to know:

- It needs the Antigravity CLI (`agy`). Click **Install Antigravity CLI** if it is missing, then **Sign in to Gemini** to use your Google account. You can also run `agy login` in a terminal.
- It uses the Antigravity quota of that account. The extension never reads your Google password or tokens; `agy` handles the sign-in.
- In a team, only workers can be Gemini. The lead and the verifier are always Claude.
- With mixed workers, the lead picks Gemini for self-contained tasks. You can also ask for a split in the goal, such as "use Gemini for the texts".
- The lead knows how much is left of your Claude plan and of your Gemini quota. An AI with little left gets only simple tasks, or none. With mixed workers, Gemini gets no tasks when 5% or less is left.
- The permission mode applies to Gemini too, together with the permission rules you saved in Antigravity. Gemini cannot ask you for permission in the panel. If `agy` cannot work in that mode, the chat or worker stops with an error.
- If Gemini is not available when a team starts, the team works with Claude only and says why.

## Shared context of the team

Teamwork agents share what is already known about the project, so they do not each explore it from zero:

- **Project map**: the source files with their main functions, classes and headings, and the line of each. It is built on this computer, without Claude. Files that may hold secrets, such as `.env`, `.pem`, `.key` and `credentials*`, are left out.
- **Notes**: short facts the agents write down for each other, also for later requests and runs. A note is marked as outdated when its file changes, and removed when its file is deleted.

It is kept on this computer, separately for each project. Only the parts useful to an agent are sent to Claude, in that agent's prompt. To see or clear it, open the **Shared context** window in the **Teamwork** tab. Clearing removes the notes; the map is built again when the team needs it.

The lead also points to the exact lines each worker needs. Code from files that the worker does not edit is already in its prompt, and a worker that depends on another one starts after it and gets its report. Large jobs are split into small tasks, because a short conversation spends fewer tokens than a long one.

Code that the team already read is shared too: the next agent gets the relevant parts from disk, fresh, without extra model calls. Workers already running at the same time do not receive each other's reads.

## Updates

When the editor opens, the extension looks for a newer release on [GitHub](https://github.com/dubetezek-stack/ClaudeTeamWork/releases) and installs it. A message then offers **Reload Window**; until you reload, the current version keeps working. If agents are working, the message waits for them. No GitHub account is needed.

The **Updates** card in the **Settings** tab of the side bar shows the current state. There you can:

- check now, or reload when a new version is installed;
- turn automatic updates off with **Install new versions automatically**;
- open the releases on GitHub.

The same check is in the Command Palette, as **Claude Teamwork: Check for Updates**.

## Tips

To give the panel more room, drag it to the other side bar or use **Open in Editor Tab** at the top of the panel.

To use this extension on another computer, the `.vsix` file alone is enough: press **Cmd/Ctrl+Shift+P**, run **Extensions: Install from VSIX...**, pick the file, then run **Developer: Reload Window**. The ZIP with double-click installers (`.command` on a Mac, `.cmd` on Windows) is only a convenience. Logins, settings and history are not copied. Voice works on macOS only.
