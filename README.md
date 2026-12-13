# Tether

Work on your local projects directly from Gemini's web app. Tether gives Gemini access to your files, lets it search your codebase, use Git, and run builds and tests without having to leave your browser.

You control which folders Gemini can access, and there's no need to open any inbound ports on your PC.

Built with Node.js, zero dependencies, and no project-specific setup.

## Installation

You'll need Node.js 20+ and Git.

**Windows:**

```sh
winget install OpenJS.NodeJS.LTS Git.Git
```

**macOS:**

```sh
brew install node git
```

Download [tether-0.21.0.tgz and SHA256SUMS.txt](https://github.com/Asterobel/tether/releases/tag/v0.21.0).
Verify the archive checksum, then open PowerShell in the download directory. Close other
Tether sessions before upgrading.

```powershell
$a = (Resolve-Path .\tether-0.21.0.tgz).Path
npm.cmd install -g --allow-file=root "--allow-scripts=$a" "$a"
tether.cmd --version
```

On 0.19.0, answer **n** if Tether offers to update and install with the commands above. On
0.19.1, use them if the update says "Candidate package validation failed". They also repair
an install that an update broke. Use a release archive, not `github:Asterobel/tether`.

Use `npm.cmd` to avoid PowerShell blocking npm's own script. The install hook removes
Tether's generated PowerShell shim when it can confirm ownership. If scripts are disabled,
launch with `tether.cmd`. Keep your execution policy unchanged. See the
[installation and recovery guide](docs/reference.md#installation-updates-and-development).

## Getting started

Run `tether` to open the File Browser. Select folders with Enter (including the current
directory path at the top of the tree), then press Tab and Enter to continue to sharing
review. Esc prompts before discarding unsaved selections, or steps back to an earlier choice.
When skills are available, open **Skills** in Review Setup. Choose **Select All** or **Clear All**,
then toggle individual skills with Space or Enter. Focus stays on that row. Tab jumps to **Done**.
Esc cancels the edit. **Finish Setup** saves the accepted choices.

Pick a tunnel and review the active project and approval mode before **Finish Setup**.
Only the active project can be writable. Explicit read-only restrictions still apply.

Q requests cancellation outside text input. Unconfirmed choices stay in memory.
Restarting after an interruption starts a fresh draft. Saved configuration and any
external resources already created remain. Run `tether setup` to reconfigure.

## Connecting to Gemini

Use the URL and code on **Connect**. In Gemini Web, open **Settings → Connected Apps**
(under **Personal Intelligence** on some accounts). Add a custom app, enter the MCP
URL and follow the prompts. Keep the approval code private.
[Google's custom app guide](https://support.google.com/gemini/answer/17209137).

## Terminal interface

- **/** opens Settings. Press **/** inside Settings to open **Commands** (`tether ` prefilled). Details shows the selected option or command.
- **U** opens Projects. Search by name across workspaces or open a workspace with Enter.
- **P** pauses and **R** resumes when supervision is available. **H** opens Shortcuts and Diagnostics.
- **Ctrl + C** exits. In an approval prompt, Enter and Esc decline.

## Commands

| Command | Description |
|---|---|
| `tether` | Start tether |
| `tether setup` | Reconfigure your settings |
| `tether add D:\code\my-game` | Share another project, even while tether is running (no path opens a folder picker) |
| `tether add-workspace D:\code` | Share all projects within a directory, including newly added ones |
| `tether remove my-game` | Stop sharing a project |
| `tether list` | List shared projects (sorted by recent use, active sessions at the bottom) |
| `tether status` | Show the running hub, active sessions, install diagnostics, config, and audit paths |
| `tether usage` | Show local MCP requests, exact payload bytes, batch savings, and estimated payload tokens (`--session`, `--tools`, `--json`, `--reset`) |
| `tether doctor` | Run installation, launcher, sandbox, and update-recovery diagnostics |
| `tether --version`, `-v` | Print the installed version and exit |
| `tether sessions` | Show open tether terminals and their same-domain session URLs |
| `tether use my-game` | Choose the active project: the only one Gemini can change. The others stay readable but read-only |
| `tether supervise watch` | Watch closed activity events from a running tether over loopback (also `send`, `answer`, `pause`, `resume`, `status`, `reports`, `report <id>`) |
| `tether skills` | Choose which skills (SKILL.md folders) Gemini may load; none by default |
| `tether mode auto` | Automatically approve builds, commits, and pushes |
| `tether mode ask` | Require approval for builds, commits, and pushes |
| `tether commands` | Show which commands Gemini may run, and your saved rules |
| `tether sandbox check` | Test the Windows sandbox that commands run in |
| `tether revoke` | Revoke all Gemini sessions |

Gemini works directly with your local files, so keeping your projects under version control is recommended. You can review changes with `git diff` and revert unstaged changes with `git restore`.

## Supervising Gemini and running multiple sessions

Claude Code (or any local agent) can watch and steer Gemini over a loopback-only supervisor channel: run `tether supervise watch`, `send <text>`, `answer <id> <text>`, `pause [reason]`, `resume`, `status`, `reports` or `report <id>`. Gemini sends task results back with `supervisor_inbox`'s `report` input; `reports` lists them and `report <id>` prints one in full. In Claude Code, a single permission rule — `Bash(tether supervise *)` — covers the CLI without extra MCP configuration or tokens in project files. The supervisor listener never passes through the tunnel and cannot approve actions or change tether's config. Keep an eye on the loop yourself: Google asks you to supervise Gemini's tasks, and neither tether nor a supervisor answers Gemini's own confirmation prompts for you.

To keep Gemini busy through a queue in one chat turn, tell it to call `supervisor_inbox` with `wait_s 45`. The call returns as soon as you `send` something, or after 45 seconds with a "no work yet, call again" note, so Gemini keeps looping without you typing in between. `tether supervise send --stop` ends the loop, and `pause` does too. Repeated empty waits show up as a single line in the tether window.

You can open more than one tether terminal at the same time using the **same** Gemini custom app (`https://<your-domain>/mcp`). This is on by default; set `"hub": false` in the settings file to turn it off (then a second terminal fails on the busy port, as before 0.12). A hidden background hub daemon owns port `8787` and the tunnel, and every terminal attaches as an equal session with its own active project, approvals, and supervisor channel. Gemini calls `list_sessions` to see each open session's handle, active project, and folder name, and passes `session` on every tool call. Closing any terminal — including the first one — leaves other terminals running with zero downtime, and the daemon exits automatically after the last terminal closes. If you want a terminal reachable only via its own dedicated `/s/<session>/mcp` link (never through `/mcp`), start it with `--isolated`.

## Security and limitations

Gemini only has access to the projects you explicitly share with tether.

It cannot:

- Run commands you haven't approved. Read-only commands like `git status` run freely; anything else asks you in the tether terminal, and you can choose to always allow it. In auto mode, commands run without asking inside the sandbox, and risky ones (deploys, remote access, credential files, force pushes) are blocked. On Windows, commands run in a sandbox: they can write inside the project but not elsewhere.
- Access files outside shared directories.
- Browse the web through tether.
- Force-push or delete Git branches.
- Modify tether's own configuration.

Sensitive files, including `.env` files, SSH keys, and cloud credentials, are blocked by default.

Whatever Gemini reads through tether goes to Google as part of your chat. Google says some chats are reviewed by
people and can be used to improve its models ([Gemini Apps Privacy Hub](https://support.google.com/gemini/answer/13594961)).
Don't share folders holding secrets or code you aren't allowed to show others: the default blocks catch secret files,
not secrets written inside ordinary ones.

Build and test commands are limited to project-specific tooling such as npm, Maven, Gradle, Cargo, Go, .NET, pytest, and Make. When running in ask mode, you'll approve these operations directly from your terminal.

## Troubleshooting

Tether logs incoming requests directly in your terminal, so you can see what Gemini is doing as it happens.

If Gemini gets stuck on "Connecting…" without any activity appearing in your terminal, the issue is likely on Gemini's side. Starting a new conversation usually helps, particularly after working with large files or lengthy conversations.

If tether displays a yellow `failed` message, the accompanying error should explain what went wrong.

For more detailed logs, check:

- `~/.tether/requests.log`
- `~/.tether/audit.log`

## Documentation

- [Reference documentation](docs/reference.md) — complete CLI, settings, TUI controls, approvals, sandbox, and security model.

Each user should run their own instance of tether and connect using their own Google account. Keep your connection URL and approval code private.
