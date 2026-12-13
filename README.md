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

Open a new terminal and install tether.

On Windows PowerShell, use `npm.cmd`; `npm` can resolve to an unsigned `npm.ps1` and fail under a restricted execution policy:

```powershell
npm.cmd install -g --allow-git=root --allow-scripts=github:Asterobel/tether github:Asterobel/tether
```

macOS/Linux:

```sh
npm install -g --allow-git=root --allow-scripts=github:Asterobel/tether github:Asterobel/tether
```

`--allow-scripts` is for npm 12 and later, which block install scripts by default (npm 11 and earlier accept it with a warning). Tether's only install script removes npm's PowerShell launcher shim on Windows, so `tether` works in Windows PowerShell under a restricted execution policy; it has no other effect.

To install a specific release, append its tag (`github:Asterobel/tether#v0.19.0`) or allow the downloaded tarball's absolute path (`npm.cmd install -g --allow-scripts="C:\Downloads\tether-0.19.0.tgz" ./tether-0.19.0.tgz`). If install scripts were disabled, remove the shim once in Windows PowerShell: `node "$(npm.cmd root -g)/tether/scripts/remove-ps1-shim.js"`. Until then, `tether.cmd` works.

By default, an installed copy checks for newer release tags at startup and offers to update (set `TETHER_NO_UPDATE_CHECK=1` or `"updateCheck": false` to skip).

## Getting started

Run:

```sh
tether
```

On your first launch, an interactive setup will walk you through three things:

1. **Projects:** Choose an individual project or a directory containing multiple projects.
2. **Connection:** Choose how Gemini connects to your machine. If you have a domain on Cloudflare, tether can automatically configure a permanent address such as `tether.yourdomain.com`. Tailscale is another option. You can also use a quick tunnel without an account, though its URL changes each time you start tether.
3. **Permissions:** Decide whether Gemini needs your approval before running builds, committing changes, or pushing to Git.

You can revisit these settings at any time with `tether setup`.

## Connecting to Gemini

Once tether is running, it'll display a connection URL and an approval code.

1. Open Gemini.
2. Navigate to **Settings → Personal Intelligence → Connected Apps → Add a custom app**.
3. Paste your connection URL.
4. Enter the approval code when prompted.

That's it. Mention the app in a conversation and start working on your projects.

Gemini will ask for permission the first time it uses a tool that makes changes. Select **Always allow** if you'd rather not approve each subsequent use.

## Terminal interface

On a normal terminal Tether uses the alternate screen and restores the shell on exit. Set `TETHER_ALTSCREEN=0` for inline output.

The [Home screen](docs/design/tui.md#renderer-examples) shows the current session, active project and approval mode. Here is the header at 60 columns.

```text
╭─ Tether (0.19.0) ───────────────────────────────────────╮
│ Session  tether          ● ready · last active just now │
│ Project  tether  D:\code\tether  +22 read-…             │
│ Mode     auto · sandbox on                              │
╰─────────────────────────────────────────────────────────╯
```

- **Home** — `/` opens commands, `u` switches projects, `p` pauses, `r` resumes, `h` opens Help and `Ctrl+C` quits. `Esc` dismisses a notification. The header shows live activity even when the feed is off.
- **Input safety:** Right-clicks, bracketed paste, multi-character pastes, and bare `a` / `c` on Home are ignored so accidental clicks or clipboard pastes never open folder pickers or connect screens.
- **Preferences** — Press `/`, search for a setting such as **Activity feed**, then press Enter to change it. Search for **Check for updates** to check manually. If a release is available, choose **Install update** and confirm.
- **File Browser (`h` → `a`, Command Palette → Add folder, or `tether add`):** Tabular directory and file explorer with `/` live search, `.` hidden files, `o`/`O` sort/reverse, `d` Windows drives, mouse wheel/click navigation, platform-accurate access metadata, and a side panel on wide terminals.
- **Connect screen (`h`, then `c`):** Shows your MCP URL and one-time approval code; press `r` to generate a new code when eligible.

## Optional T3 Code compatibility

Press `/`, search for **T3 Code compatibility** and press Enter, or run `tether t3code enable`. This optional integration loads on demand and works without Gemini CLI. Only requests routed through Tether use its project restrictions and approvals. Native provider tools run independently.

Read the full step-by-step walkthrough, Neon-style orchestration setup, and permission boundaries in the **[T3 Code Integration Guide](docs/t3code.md)**. *(Live external T3 Code desktop testing is currently pending UAT.)*

> Gemini's custom apps currently require a personal Google account, a US location, Gemini Apps Activity enabled, and users to be at least 18 years old. These are requirements imposed by Google.

## Commands

| Command | Description |
|---|---|
| `tether` | Start tether |
| `tether setup` | Reconfigure your settings |
| `tether add D:\code\my-game` | Share another project, even while tether is running (no path opens a folder picker) |
| `tether add-workspace D:\code` | Share all projects within a directory, including newly added ones |
| `tether remove my-game` | Stop sharing a project |
| `tether list` | List shared projects (sorted by recent use, active sessions at the bottom) |
| `tether status` | Show the running hub, active sessions, config, and audit paths |
| `tether sessions` | Show open tether terminals and their same-domain session URLs |
| `tether use my-game` | Choose the active project: the only one Gemini can change. The others stay readable but read-only |
| `tether supervise watch` | Watch closed activity events from a running tether over loopback (also `send`, `answer`, `pause`, `resume`, `status`, `reports`, `report <id>`) |
| `tether t3code` | Optional T3 Code compatibility (`status`, `enable`, `disable`, `doctor`); off by default, zero Gemini CLI requirement |
| `tether skills` | Choose which skills (SKILL.md folders) Gemini may load; none by default |
| `tether mode auto` | Automatically approve builds, commits, and pushes |
| `tether mode ask` | Require approval for builds, commits, and pushes |
| `tether commands` | Show which commands Gemini may run, and your saved rules |
| `tether sandbox check` | Test the Windows sandbox that commands run in |
| `tether revoke` | Revoke all Gemini sessions |

Gemini works directly with your local files, so keeping your projects under version control is recommended. You can review changes with `git diff` and revert unstaged changes with `git restore`.

## Supervising Gemini and running multiple sessions

Claude Code (or any local agent) can watch and steer Gemini over a loopback-only supervisor channel: run `tether supervise watch`, `send <text>`, `answer <id> <text>`, `pause [reason]`, `resume`, `status`, `reports` or `report <id>`. Gemini sends task results back with `supervisor_inbox`'s `report` input; `reports` lists them and `report <id>` prints one in full. In Claude Code, a single permission rule — `Bash(tether supervise *)` — covers the CLI without extra MCP configuration or tokens in project files. The supervisor listener never passes through the tunnel and cannot approve actions or change tether's config.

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

Build and test commands are limited to project-specific tooling such as npm, Maven, Gradle, Cargo, Go, .NET, pytest, and Make. When running in ask mode, you'll approve these operations directly from your terminal.

## Troubleshooting

Tether logs incoming requests directly in your terminal, so you can see what Gemini is doing as it happens.

If Gemini gets stuck on "Connecting…" without any activity appearing in your terminal, the issue is likely on Gemini's side. Starting a new conversation usually helps, particularly after working with large files or lengthy conversations.

If tether displays a yellow `failed` message, the accompanying error should explain what went wrong.

For more detailed logs, check:

- `~/.tether/requests.log`
- `~/.tether/audit.log`

For T3 Code errors (`-32001` disabled, `-32002` session/project mismatch, or read-only fallback), run `tether t3code doctor` or see [docs/t3code.md](docs/t3code.md#troubleshooting).

## Documentation

- [Reference documentation](docs/reference.md) — complete CLI, settings, TUI controls, approvals, sandbox, and security model.
- [T3 Code Integration Guide](docs/t3code.md) — optional MCP Gateway, ACP control, native providers, orchestration, and troubleshooting.

Each user should run their own instance of tether and connect using their own Google account. Keep your connection URL and approval code private.
