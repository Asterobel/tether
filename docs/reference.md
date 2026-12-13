# Reference

## Commands

Run `tether --help` for usage and the installed version.

```
tether                         start sharing (runs setup the first time)
tether setup                   rerun setup
tether add [folder]            share a folder (no folder: pick one)   [--name x] [--read-only] [--description "..."]
tether add-workspace [folder]  share every folder inside it (no folder: pick one)
tether status                  hub address and pid, sessions, config and audit paths
tether remove <name>           stop sharing
tether list                    show what's shared (sorted by recent use; active sessions at the bottom)
tether sessions                show open tether terminals and their same-domain session URLs
tether use <name>              make a project the active one; every other project is read-only
tether supervise <watch|send|answer|pause|resume|status|reports|report> [--session <id>]
                               watch closed events, send notes, answer questions, pause/resume, or read Gemini's reports over loopback
tether t3code [status|enable|disable|doctor]
                               optional T3 Code compatibility (disabled by default; zero Gemini CLI requirement)
tether mcp-stdio [--session <id>] [--cwd <dir>]
                               local stdio MCP bridge for T3 Code Gateway (requires T3 Code compatibility enabled)
tether acp [--session <id>]    local ACP v1 stdio session control for T3 Code (requires T3 Code compatibility enabled; no Gemini web relay)
tether skills [list|enable <name>|disable <name>]   which skills Gemini may load
tether mode ask|auto           approval mode
tether sandbox check|remove    test the Windows sandbox; undo its access changes [--project x]
tether approvals               show approvals; or: approvals <action> ask|auto|deny [--project x]
tether commands                show the command rules; or: commands allow|deny|remove "<rule>" [--project x] [--force]
tether name <text>             the name Gemini shows for the app
tether tunnel <kind> [url]     switch tunnel: quick, tailscale, ngrok, named, none
tether revoke                  sign out every connected app
```

Flags when starting: `--project <name|folder>` (only share these this time, repeatable), `--read-only`, `--port`,
`--tunnel`, `--public-url`, `--config <file>`.

## Approvals

Actions are `edit`, `branch`, `commit`, `push`, `merge`, `task` and `command`. Each one is `ask`, `auto` or `deny`.

In `ask` mode (the default) commits, pushes, merges and tasks wait for a "y" in the tether window, and edits and
branch changes go straight through. In `auto` mode nothing waits. You can override single actions globally or per
project, e.g. `tether approvals push ask` or `tether approvals task deny --project notes`. Changes apply
to a running tether right away. Anything it doesn't recognise counts as `ask`.

Gemini has its own per-tool permission prompt on top of this. That one's controlled in Gemini.

## Tools Gemini gets

- `list_projects`, `list_dir`, `read_file`, `search`, `load_skill`, `supervisor_inbox`
- `write_file`, `edit_file`, `delete_file`
- `git_status`, `git_diff`, `git_log`, `git_branches`, `git_create_branch`, `git_switch_branch`, `git_commit`,
  `git_push`, `git_merge`
- `list_tasks`, `run_task`, `task_status`
- `run_command` (see Commands below)

Commits use your own git identity and never include blocked files. Pushes are never forced. A merge that hits
conflicts is undone and the conflicting files are listed. Switching branches never throws away uncommitted work.
Git hooks don't run.

Tasks are found automatically from package.json scripts (npm/pnpm/yarn/bun), deno.json, Maven, Gradle, Cargo, Go,
.NET, pytest (uv, poetry or plain), Composer, Makefile targets and CMake. You can also define your own (below).

## Running a command in a project

`run_command` runs one program with arguments in the project folder, for things the other tools can't do
(builds, scripts, CLIs). It never uses a shell: `&&`, `||`, `;`, `|`, `&`, `>`, `<`, backticks, `$(`, `%`, `^`,
`!` outside quotes and line breaks are rejected, so Gemini runs commands one at a time. Output is combined stdout and
stderr; the default timeout is 300 s (max 1800). The environment is passed without `TETHER_TUNNEL_TOKEN` and anything
named like `*TOKEN*`, `*SECRET*`, `*PASSWORD*` or `*API_KEY*`. Programs are found on PATH, never in the project folder
by bare name, and a program inside the project always asks, even if a rule matches it.

Each command is decided in this order:

1. Built-in deny: always refused, no prompt, no rule can override it.
2. Your deny rules.
3. Built-in read-only list: runs without asking, even in ask mode.
4. Your allow rules.
5. Anything else asks in the tether terminal: `y` run once, `a` always allow this exact command, `p` always
   allow commands starting with its first two words, `n` deny (Enter and Esc deny too; one keypress, no Enter
   needed on a terminal). No answer in 2 minutes denies. `[p]` isn't
   offered for interpreters, shells and launchers (node, python, java, npx, powershell, cmd, bash, env, ...), since
   a prefix rule there would allow any code.

Rules are strings. `git log` matches exactly those words; `git log *` matches any command starting with them. The
program name ignores case, directory and `.exe`/`.cmd`/`.bat` (`C:\x\mvn.cmd` matches `mvn`); arguments are
compared exactly. A quoted `"*"` is a literal asterisk. Rules are saved in the settings file, globally and per
project (a project adds to the global list):

```json
{ "commands": { "allow": ["git log *"], "deny": ["mvn deploy *"] },
  "projects": { "game": { "path": "D:/code/game", "commands": { "allow": ["mvn test *"] } } } }
```

Manage them with `tether commands`, `tether commands allow "<rule>" [--project x]`, `deny` and `remove`. The CLI
refuses a prefix rule for an interpreter or launcher (e.g. `node *`) unless you add `--force`.

Built-in read-only: `git status *`, `git log *`, `git diff *`, `git show *`, `git branch` (only with no arguments,
`-a`, `-v` or `--list`), `git remote -v`, `git rev-parse *`, `node --version`, `npm --version`, `java -version`,
`java --version`, `mvn -v`, `mvn --version`, `python --version`, `where *`, `which *`. The git ones refuse
`--output`, `--ext-diff`, `--textconv` and `--no-index`. In a read-only project only these can run.

Built-in deny: `cmd`, `wsl`, `powershell`/`pwsh` unless run with `-File`, `bash`/`sh`/`zsh` unless given a script
file, `node -e/-p`, `python -c`, `perl -e`, `ruby -e`, `php -r`, `git push --force/-f/--force-with-lease`,
`git reset --hard`, `git clean`, `git checkout -- / -f / .`, `git restore`, `rm -r`/`rm -f`, `rmdir /s`, `del /s`/`/f`, browsers or `explorer` with a web address, `format`,
`diskpart`, `shutdown`, `reg`, `netsh`, `curl`, `wget`, `Invoke-WebRequest`, and wrappers like `env` or `xargs` around
any of these. Running a script file (`node build.js`, `powershell -File build.ps1`) isn't denied; it asks.

Auto mode (`tether mode auto`, or `tether approvals command auto`) doesn't prompt for commands, but only while the
sandbox is on (see Sandbox below). A command that passes the built-in deny list and your deny rules runs without asking
unless it is on the auto-blocked list; your allow rules still win over that list, and the built-in deny list can never be
overridden. Without the sandbox (not Windows, or `"sandbox": "off"`) auto mode falls back to asking, except for commands
your allow rules or the read-only list already cover. `tether approvals` and the startup banner show which one applies:
`command  auto (sandboxed, no prompts; risky commands blocked)` or `command  ask (sandbox unavailable)`.

Gemini sees the mode in each tool's hints: a write or command tool is marked destructive only when it asks you
first, so in auto mode (with the sandbox on) none is, and in ask mode commit, push, merge, run_task and run_command
are. Read tools are never destructive. Gemini caches these hints and re-syncs on its own (its app page shows "Last synced"); restart tether after `tether mode ...` takes effect there on the next sync, and Disconnect then reconnect in Gemini forces one.

Auto-blocked (refused in auto mode with "Blocked in auto mode: ...", a yellow `⊘ blocked` line in the terminal, and the
exact `tether commands allow "<rule>"` to run it anyway; ask mode prompts for these as usual):

- remote access and copying off the computer: `ssh`, `scp`, `sftp`, `rsync`, `plink`, `pscp`, `putty`, `telnet`, `nc`/`ncat`/`netcat`, `socat`, `ftp`, `tftp`
- publishing and deploying: `npm`/`pnpm`/`yarn publish`, `mvn deploy`, `gradle publish*`, `cargo publish`, `twine upload`,
  `gem push`, `dotnet nuget push`, any `gh`, `docker push`/`login`, `kubectl apply/delete/edit/patch/scale/drain/exec/port-forward`,
  `helm install/upgrade/uninstall`, `terraform`/`pulumi`/`cdk`/`terragrunt apply/destroy/deploy`, `az`, `aws`, `gcloud`
- git network and history operations: `git push`, `git remote add/set-url/remove`, `git commit --amend`,
  `git stash drop/clear`, `git config --global/--system` (use the `git_*` tools for normal git work)
- tunnels: `cloudflared`, `ngrok`, `tailscale funnel/serve`
- credential locations outside the project (any argument, resolved against the project folder): `.ssh`, `.aws`, `.azure`,
  `.config/gcloud`, `.kube`, `.gnupg`, `.docker/config.json`, `.git-credentials`, `.netrc`, `.npmrc`, `.pypirc`, tether's own
  settings folder, the Windows credential stores, browser profiles, and `.env` files
- flags that switch off safety checks: `--insecure`, `--no-verify`, `--dangerously*`, `--yes-always`, `--unsafe*`,
  `--allow-root`, `--disable-sandbox`, `--no-sandbox`
- deleting (`rm`, `rmdir`, `del`, `erase`, `rd`, `shred`, `srm`) anything outside the project, the project folder itself, or a bare `*`

If 3 commands in a row, or 20 in one tether run, are auto-blocked, auto mode for commands pauses (the terminal says so) and
commands ask until you approve one, which resumes it.

Every `git` run through `run_command` starts with `core.fsmonitor`, hooks, the pager and external diff/textconv helpers
switched off. A repository whose own config defines something that can run programs (`core.fsmonitor`, `core.pager`,
`core.sshCommand`, `pager.*`, `diff.*`, `filter.*`, `alias.*`, `include.*`, `merge.*`, `gpg.*`, `credential.*`, ...) is never
auto-allowed: even `git status` asks, and the prompt says which key it found.

## Sandbox

On Windows, every `run_command` child runs in a sandbox ported from OpenAI Codex's unelevated Windows sandbox (see
`NOTICE`). Each project gets a random capability SID (`S-1-5-21-...`, kept in `~/.tether/sandbox.json`). The child gets a
write-restricted token whose restricting SIDs are that SID, your logon SID and Everyone, runs on a private desktop in a job
object that kills the whole process tree, and can write only where the SID has been granted access: the project folder,
a private temp folder (`TEMP`/`TMP` point at it), and any folders in `"sandboxWritable"` (for example your Maven or npm
cache, which builds need). It also cannot write `.git/config` or `.git/hooks`. The launcher is C# built on first use with
the compiler that ships with Windows (`csc.exe`) into `~/.tether/bin/`, named by the hash of its source and checked against
a recorded hash before every start.

`"sandbox": "auto"` (default) turns it on for Windows; `"off"` runs commands normally. If setup or the build fails,
`run_command` refuses to run (it never silently runs unsandboxed): run `tether sandbox check`, which builds the launcher and
proves that a write into a granted folder works and a write into another folder is refused. On other systems the sandbox is
not available yet.

Limits: general reads outside tether's own state folder are not restricted and there is no network restriction, so a
process can still use anything it can reach without writing (GUI, other users' files you can read, the clipboard). On Windows, tether's state folder (`~/.tether`, including `supervisor.json` and `hub.json`) is protected from sandboxed reads with a Protected DACL carrying capability-SID deny ACEs and a Conditional Allow ACE (`XA`) on the logon-type SIDs (`INTERACTIVE`, `BATCH`, `SERVICE`, `NETWORK`, `REMOTE INTERACTIVE`) while sandboxed children run at normal Medium integrity with all of them disabled (so project folders never need Mandatory Integrity Labels or `WRITE_OWNER`). On macOS/Linux there is no sandbox, so local process isolation relies on the supervisor API whitelist and audit log. It changes
the ACL of the project folder: the SID gets an inheritable modify entry, and that can take a while on a very large tree the
first time. Undo it with `tether sandbox remove [--project <name>]`, which revokes the entries, deletes the sandbox temp
folders and forgets the SIDs. `run_task` (your own configured tasks) is not sandboxed.

Every tether process (the hub and each worker terminal) also gives its own process object a protected DACL at start: SYSTEM,
plus you only through a Conditional ACE that needs one of the logon-type SIDs (`INTERACTIVE`, `BATCH`, `SERVICE`, `NETWORK`,
`REMOTE INTERACTIVE`), with an `OWNER RIGHTS` ACE that holds only `SYNCHRONIZE`. A sandboxed command has every one of them
disabled, so it cannot `OpenProcess` tether to read its memory (tokens included) or `OpenThread` any of its threads (the
process's default DACL gives threads created later the same protection); Task Manager, `tasklist` and your own tools still work. Descriptor files (`supervisor*.json`, `hub.json`) are created
inside the protected folder with the deny-read ACEs already on them, before their content is written. This works in a service, scheduled-task or SSH session as well as at the console. Only a token with none of those SIDs
cannot apply it; `run_command` is refused there, never run unsandboxed. The `~/.tether` protection is never removed once
applied (it only denies sandboxed commands), so removing the last project does not expose it to other running tether windows.

A command can read any file you can read, including the ones tether blocks for Gemini's file tools, and a script or
build tool runs whatever code the project contains. Approving a command, or a rule, means approving what it does.
Even the read-only git commands show tracked files without the blocked-file filter that `git_diff` has.

## Settings file

`~/.tether/config.json`. The commands edit it for you, and a running tether picks up changes. A broken entry
only skips that project.

```json
{
  "projects": {
    "my-game": {
      "path": "D:/code/my-game",
      "description": "Godot game; work on branch ai/work",
      "deny": ["assets/private/**"],
      "tasks": { "export": { "command": "godot --headless --export-release Web build/web", "timeoutSec": 600 } }
    },
    "notes": { "path": "D:/code/notes", "readOnly": true }
  },
  "workspaces": ["D:/code/experiments"],
  "deny": ["**/*.sqlite"],
  "mode": "ask"
}
```

Other keys:

- `projects.<name>`: `path`, `description`, `deny`, `tasks`, `readOnly`, `autoTasks`, `approvals`
- `workspaces`: folders whose subfolders each become a project (dot-folders skipped)
- `deny`: glob patterns blocked everywhere (`**` any depth, `*` within a name)
- `tunnel`, `publicUrl`: how Gemini reaches you; setup fills these in
- `mode`, `approvals`: see above
- `readOnly`: make everything read-only
- `active`: the remembered active project (setup, `tether use`). The folder you start tether in wins for that run when
  it is inside a shared project (deepest match); a `tether use` while running wins until restart. Every other project is read-only (reads,
  search, `git_status`/`git_diff`/`git_log`, `list_dir` still work; writes, git changes, `run_task` and non-read-only
  `run_command` are refused with a hint to run `tether use <name>`). With neither a start folder nor `active`: a single shared
  project is active, with several none is, so all are read-only until you run `tether use`. A read-only project
  nested inside the active one cannot be written through the active one's file tools
- `skills`: names of skills Gemini may load (default none). `skillSources`: folders that hold skill folders (default
  `~/.tether/skills`, `~/.claude/skills`, `~/.claude/plugins/**/skills`). A skill is a folder with `SKILL.md`
  (`name`, `description` in its frontmatter); Gemini sees only enabled ones, listed in the server instructions, and
  reads them with `load_skill` (files inside the skill folder only)
- `appName`: name shown in Gemini. Defaults to your domain (`gemini.example.com` gives `example`), or the PC name
- `activity`: print a line per action in the tether window (default on)
- `supervisor`: enable the loopback-only supervisor listener on its own `127.0.0.1` port (default on; `false` disables the listener while keeping `supervisor_inbox` registered so Gemini's schema does not shift)
- `hub`: let more than one tether terminal share one port and link (default `true`). `false`: no hub listener, no `hub.json`, and a second terminal on the same port fails with "port is busy", as before 0.12. See Supervision and multi-session routing
- `t3code`: optional T3 Code compatibility layer (default `false`). When `false`, T3 Code modules are not loaded at startup, the local integration is unavailable and its setup action is hidden, and no local tool probing runs. Toggle via `/` → **T3 Code compatibility** or `tether t3code enable|disable`
- `autoTasks`: detect tasks from project files (default on)
- `port`: local port, default 8787
- `allowedOrigins`: browser origins allowed on `/mcp`, default Gemini's
- `maxFileBytes`: largest file it will read or write, default 2 MB
- `cloudflared`, `tailscale`, `ngrok`: full path to the program if it isn't on PATH
- `sandbox`: `auto` (default) or `off`; `sandboxWritable`: extra folders the sandbox may write to (see Sandbox)
- `updateCheck`: look for a newer release at start (default on; `TETHER_NO_UPDATE_CHECK=1` also turns it off)

## Supervision and multi-session routing

- **Supervisor channel:** binds a second HTTP server on `127.0.0.1` (ephemeral port, never tunneled). Its port and a 32-byte random bearer token live in `~/.tether/supervisor.json` (or `supervisor-<session>.json` for worker terminals), restricted to the owner (`0600` on POSIX, `icacls` owner-only on Windows). Requests require an exact loopback `Host`, `X-Tether-Supervisor: 1`, valid bearer token, no `Origin`, and no `cf-*`/forwarded headers; any non-whitelisted path returns `404`. The API can only stream closed events (`GET /events`), check status (`GET /status`), send notes (`POST /message`), answer questions (`POST /answer`), and toggle supervisor pause (`POST /pause`, `POST /resume`). It cannot approve prompts, edit config or command rules, read OAuth state, or execute tools.
- **Pause:** owner pause (`p` / `r` in the tether window) and supervisor pause (`tether supervise pause` / `resume`) are separate flags; a supervisor resume never clears an owner pause. While paused, every tool except `supervisor_inbox` returns a fixed refusal before running. A call already in flight is covered too: pause is re-checked after each approval and right before every write, delete, commit, push, merge and spawn, and a command that is running when the pause arrives is killed and its output withheld (the refusal says it may have partly run).
- **Reports:** `supervisor_inbox` also takes `report` (the result text, 1 to 60000 characters) and optional `reply_to` (the note id it answers, e.g. `m3`). Send it in the same call that waits for the next task (`report` + `wait_s`): the report is filed first, then the wait runs as usual, and the result starts with "report r1 received". Each report gets an id (`r1`, `r2`, ...), is kept in memory (newest 100) and written to `~/.tether/reports/<session>/<id>.md` (header line with id, reply_to and time, then the text), which is the durable copy; numbering continues after a restart. A `reply_to` that names no known note or ticket is still stored, with a note in the result. Empty or over-limit text is a tool error and nothing is stored. Reports are accepted while paused (the loop text still says paused). Each report is a supervisor activity line `report r1 → m3 (N chars)`, shown by `tether supervise watch`. Read them with `tether supervise reports [--since <n>] [--json]` (id, reply_to, time, size, first line) and `tether supervise report <id>` (full text), via loopback `GET /reports` and `GET /reports/<id>` behind the same guards as the other supervise routes.
- **Claude Code usage:** add `Bash(tether supervise *)` to Claude Code's allowed bash patterns and run `tether supervise watch` under its Monitor tool.
- **Pause indicator** — Home switches from `p pause` to `r resume` and shows `○ paused`. Owner resume leaves a supervisor pause in effect.
- **Waiting for work:** `supervisor_inbox` with `wait_s` (45 if the value is not a number, capped at 50 so it stays under Gemini web's 60 s tool timeout) returns at once when a note or answer is waiting, otherwise holds the call open until one arrives. Pause, a stop note, tether shutting down and the client dropping the request all release it. Every result ends with a bracketed line saying what to do next: call again after finishing the task, stop on a stop note or pause. `tether supervise send --stop [text]` queues a stop note; it stays in force until the next ordinary note. Empty waits are folded into one "waiting for supervisor work ×N" activity line. Without `wait_s` the inbox is read once, as before.
- **Authority wording:** supervisor notes are guidance from a delegate of the owner, labelled "Supervisor note (not from the owner)". They cannot grant approvals or override tether rules, and everything else in a tool result is data. That sentence is in the `supervisor_inbox` tool description and on the "supervisor messages waiting" pointer, because Gemini web does not show the server instructions. Text in tool results that imitates a note, the label, the pointer or a `<supervisor_message>` tag is rewritten before Gemini sees it. A note can only be acknowledged after it was returned; when the inbox holds 200 unread notes new ones are refused (the supervisor gets an error) rather than dropping unread ones.
- **Multiple terminals, one Gemini app (on by default; `"hub": false` turns it off):** the first `tether` terminal spawns a hidden detached hub daemon (`tether --hub-daemon`, `windowsHide: true`, no console window flash) behind an atomic `~/.tether/hub.lock`. The daemon owns port `8787`, OAuth, the tunnel, and `~/.tether/hub.json` (and has no workspace of its own). Every terminal attaches as an equal loopback worker session with its own active project, folder name (`path.basename(cwd)`), approvals, `--read-only` flag, and supervisor port.
  - **Single-app routing (`SEP-2567`):** on shared `/mcp`, `tools/list` advertises `list_sessions` (read-only) and requires `session` on every other tool (even when one terminal is open). Each call (single or batch) routes by exact `args.session` match to that terminal; missing, unknown, or wrong-case session ids fail closed, and `--isolated` terminals are refused on `/mcp`.
  - **Dedicated session URLs (optional):** every worker also gets `https://<host>/s/<session>/mcp` with its own nonce-bound OAuth token (authorizing a closed session is refused, restarting invalidates old tokens, and cross-session `args.session` is refused). Use `--isolated` to make a terminal reachable only through its dedicated URL.
  - **Zero-downtime close & auto-exit:** closing Terminal 1 does not bounce the tunnel or strand other terminals; `tether supervise` automatically falls back to the sole remaining session. After the last worker closes (or all worker PIDs die), the daemon stops the tunnel, removes `hub.json`, and exits automatically after its grace window (`10 s` for tunnels; `250 ms` for `--tunnel none`, overridable via `TETHER_HUB_GRACE_MS`). If the daemon itself dies unexpectedly, open workers spawn a replacement and re-attach. `tether sessions` lists open terminals (`id`, `project`, `folder`, `pid`, flags, URL), and `tether list` sorts inactive projects by recent use with active sessions at the bottom.

## Terminal UI, Command Palette, File Browser, and preferences

- **Home** — `/` opens commands, `u` switches projects, `p` pauses, `r` resumes, `h` opens Help and `Ctrl+C` quits. `Esc` dismisses a notification. The header shows live activity even when the feed is off.
- **Command Palette (`/`, `Ctrl+P`, `Ctrl+K`):** top-anchored searchable overlay filtering across labels, categories, shortcuts, descriptions, and keywords. Supports arrow/`Tab`/`PgUp`/`PgDn`/`Home`/`End`/mouse-wheel/left-click (double-click runs; right-click ignored), `Ctrl+U` clear query, and `Esc` clear-then-close. Safely fits short windows (`90×8`).

| Palette Action | Category | Shortcut | Shown when |
|---|---|---|---|
| **Add folder** | Projects | `h > a` | Always |
| **Switch project** | Projects | `u` | Always |
| **Connect an app** | Apps | `h > c` | Always |
| **Refresh approval code** | Apps | `r` | Hub supports rotation and session is not yet connected |
| **Pause session** / **Resume session** | Supervisor | `p` / `r` | Supervisor is enabled |
| **Check for updates** / **Install update** | Updates | — | Install appears when a newer release is available |
| **T3 Code compatibility** | Integrations | — | Always, off by default |
| **T3 Code setup & diagnostics** | Integrations | `h > t` | Only when T3 Code Compatibility is enabled |
| **Help & session info** | Help | `h` | Always |
| **Quit tether** | Session | `ctrl+c` | Always |

### Preferences and session status

Type a preference name in the palette. Enter toggles it in place. Space also toggles when the search is empty.
The Details panel shows the current value, default and scope when space permits. Changes apply globally and persist in the settings file.

| Preference | Config key | Default |
|---|---|---|
| Approval mode | `mode` | ask |
| Windows sandbox | `sandbox` | auto (on) |
| Activity feed | `activity` | on |
| Auto-detect tasks | `autoTasks` | on |
| Automatic update checks | `updateCheck` | on |
| T3 Code compatibility | `t3code` | off |

Home shows working (including concurrent calls), awaiting approval, paused, ready or waiting for an app.
The last-active clock advances independently of the Activity feed. A passive supervisor wait does not count as work.
Routine notifications last about 3 seconds, warnings and errors 7 seconds, and update offers 8 seconds.
Repeated messages share a count. Esc dismisses the current notification on Home. Connections regains its space immediately.

### File Browser

- **File Browser (`h` → `a`, Command Palette → Add folder, or `tether add` with no path):** tabular explorer showing directories (first) and files with MIME-style types, human-readable sizes, and platform-accurate access metadata (`Attr`: `writable` or `read-only` from the DOS bit on Windows; `Perms`: 9-character POSIX mode bits on Linux/macOS — never synthetic POSIX triads on Windows).
  - **Controls:** `↑`/`↓`/`j`/`k`/`PgUp`/`PgDn`/`g`/`G`/mouse wheel to move; `Enter`/`→`/`l`/double-click to open directory; `←`/`h`/`Backspace` for parent directory; `d` for Windows drives; `Space`/`s` to select highlighted folder (or current folder when a file is highlighted, validated by `folderProblem`); `/` live search (`Enter` apply, `Esc` clear); `.` toggle hidden entries; `o`/`O` cycle/reverse sort (`name`, `size`, `type`, `mtime`); `Esc`/`q` to cancel.
  - **Adaptive columns:** `cols < 52` shows path + badges; `>= 52` adds `Size`; `>= 68` adds tree connectors + MIME `Type`; `>= 74` adds relative/absolute `Idx`; `>= 76` adds `Attr`/`Perms`; `>= 100` (with `rows >= 14`) adds a right-hand `Selection` and `Keys` panel.

## Optional T3 Code Compatibility (MCP Gateway, ACP Control & Compliance)

See the dedicated **[T3 Code Integration Guide](t3code.md)** for the full architecture diagram, beginner walkthrough, native provider options, Neon-style orchestration prompts, and troubleshooting. Live external T3 Code desktop testing is currently pending UAT.

T3 Code compatibility is an **optional, provider-agnostic extension** that is **disabled by default** (`"t3code": false`). Tether does not require, detect, or install Gemini CLI, never wraps Google OAuth credentials, never automates `gemini.google.com`, and never relays IDE chat prompts into Gemini web.

### Lifecycle & Measured Disabled-State Overhead

- **When disabled (default):** `tether.js` does not load `lib/t3code.js`, `lib/acp.js`, or `lib/mcp-stdio.js` at startup; no dependency probing runs; no extra timers, listeners, subprocesses, or files are created; Help hides `t` and Command Palette hides T3 Code setup; Hub returns `404` on `POST /sessions/<id>/mcp` via an in-memory flag (zero disk I/O on normal Hub requests); `tether mcp-stdio`, `tether acp`, and `tether t3code doctor` fail closed before activating.
- **Measured 5-run disabled-state benchmark:** `0` T3 Code modules in `require.cache`, `0` extra active handles/timers, `0` Hub hot-path `fs.readFileSync` calls across `2,000` requests, `0 ms` idle CPU over `200 ms`, and Hub throughput indistinguishable from baseline (`8,578 req/s` vs `8,330 req/s`).
- **Enabling:** Open Command Palette (`/` / `Ctrl+P` / `Ctrl+K`) → **T3 Code compatibility** → switch on (or run `tether t3code enable`). Persists `"t3code": true` atomically in `config.json` and syncs the running Hub immediately.
- **Disabling (authoritative revocation):** Toggle **T3 Code Compatibility** off in the Command Palette (or run `tether t3code disable`). Persists `"t3code": false`, syncs the running Hub to `false` (authoritatively verified against `config.json`), rejects mid-body races (`404`), immediately aborts all in-flight T3 Code loopback MCP requests (propagating `AbortSignal` through `lib/workspace.js` to kill any active `run_command` subprocess tree and withhold output), rejects further ACP/MCP-stdio requests with JSON-RPC error `-32001`, releases tracked handles, and leaves unrelated Tether / Gemini web sessions undisturbed.

### Registering Tether in T3 Code

1. **T3 Code MCP Gateway (`Settings → Tools`):** Add a stdio MCP server with command `tether` and arguments `mcp-stdio` (optionally `--session <id>` to pin a specific terminal or `--cwd <path>`). Works identically with **any** T3 Code provider (Antigravity, OpenCode, Codex, Claude Code).
   - **Live Tether running:** Forwards MCP requests over authenticated `127.0.0.1` Hub loopback (`POST /sessions/<id>/mcp`, never exposed on the public/tunneled port) into the matching Tether worker terminal so calls appear in Tether's live TUI feed and obey active-vs-reference read-only rules, approvals, pause, and the Windows sandbox. Multiple open terminals match by `cwd` or require `--session`; isolated terminals (`--isolated`) and mismatched cross-project `cwd`s fail closed.
   - **Offline fallback (no Hub running and no `--session` pinned):** Fails closed to local **read-only** Tether tools over registered projects only (all write tools omitted; `.env`/credential `BASE_DENY` and path jail enforced).
2. **Optional Local ACP Session Control (`Settings → Providers → Add provider → Show more → Local ACP command`):** `Executable: tether`, `Arguments: acp` (or `acp, --session, <id>`). Exposes local loopback `/status`, `/reports [id]`, `/pause [reason]`, `/resume`, and `/session [id]`. Sending a regular chat prompt explains the compliance boundary and never queues anything to Gemini web.

### Officially Supported Gemini & Multi-Agent Workflows (No Gemini CLI Required)

- **Native T3 Code Antigravity provider (`Settings → Providers → Antigravity`):** Officially recognizes `t3-code` and supports personal Google accounts (Google AI Pro / Ultra), Enterprise, or API keys without installing Gemini CLI. Loads project skills from `.gemini/skills`, `.agents/skills`, or `.agent/skills` and global skills from `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills` ([T3 Code Antigravity docs](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md), Dec 9, 2026; [Google Antigravity Terms](https://antigravity.google/terms/)).
- **Native T3 Code OpenCode provider (`Settings → Providers → OpenCode`):** Supports paid Gemini API keys (including claimed monthly API credits on Google AI Pro [$10/mo] and AI Ultra [$40–$100/mo] under Paid Services terms; requires $5 initial Prepay deposit with positive balance — [Google AI Plans](https://aistudio.google.com/docs/google-ai-plans), [Credits Guide](https://aistudio.google.com/learn/use-google-ai-plan-credits-in-ai-studio)), or the temporary 30-day **Google AI Ultra Eligible Coding Agents Pilot** through Jan 9, 2027 for personal `@gmail.com` AI Ultra primary subscribers (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`; Unpaid Services data terms — not for confidential/enterprise code; [Google Blog](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/), [AI Studio Guide](https://aistudio.google.com/learn/use-google-ai-ultra-in-coding-tools), Dec 9, 2026).
- **Neon-style orchestration & skills:** Place methodology rules (such as `deterministic-agent-engineering`) in project `AGENTS.md` / `.gemini/skills` and enable Tether skills (`tether skills enable <name>`) so any T3 Code agent can inspect them via Tether's `load_skill`. Inside T3 Code threads, native agents delegate parallel or sequential subtasks to Codex, Claude Code, or other configured providers using T3 Code's built-in orchestration tools (`create_threads`, `delegate_task`, `task_status`, `task_cancel`, `t3_worktree_status`, `t3_worktree_handoff`).
- **Gemini Web + T3 Code OAuth MCP (Dual Connected Apps):** In T3 Code, run `Ctrl+K → Use T3 Code in another app (MCP)` (Supervised or Full access) and connect that OAuth MCP server alongside Tether in Gemini web Connected Apps for human-driven Gemini web turns ([T3 Code Outside Agents docs](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md), Dec 11, 2026).
- **Why Gemini CLI is not used:** Google deprecated standalone `gemini-cli` personal/Pro/Ultra OAuth (`oauth-personal`) on June 18, 2026 in favor of Antigravity / Enterprise / API keys ([Gemini Code Assist Individuals Deprecation](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)).

### Security & Permission Boundaries

- **What Tether enforces:** Every tool call routed through Tether MCP (`tether mcp-stdio` or `/mcp`) enforces Tether's path jail, `BASE_DENY`/project deny globs, active-vs-reference read-only isolation, `y`/`a`/`p`/`n` approval prompts, pause kill-switch, audit logging, and Windows capability-SID command sandbox.
- **What Tether does NOT control:** Native filesystem, terminal, and web tools built directly into T3 Code agents (Antigravity, OpenCode, Codex, Claude Code) execute outside Tether and are governed solely by T3 Code's own permission mode (`Supervised` / `Auto` / `Full access`). T3 Code defaults to `Full access`; switch T3 Code to `Supervised` or `Auto` if you want confirmations on native agent tools.
- **Troubleshooting:** If T3 Code reports `-32001`, enable compatibility using `/` → **T3 Code compatibility**. If it reports a cross-project or multi-session refusal (`-32002`), start `tether` inside that project folder or pass `--session <id>` in T3 Code's MCP Gateway args. Run `tether t3code doctor` (or `/` → **T3 Code setup & diagnostics**) for on-demand local tool checks.

## Tunnels

All of them connect outward from your PC, so there's no port forwarding and your IP stays hidden.

- Quick (Cloudflare): no account. New random link every start.
- Cloudflare on your own domain: permanent link. Setup logs you in, you click the domain, and it creates the tunnel
  and DNS record. If the name already exists in your DNS it only replaces it after you type the hostname. When you replace an older link it offers to delete the old DNS record and tunnel. Afterwards
  it deletes Cloudflare's login certificate, so only this one tunnel's credential stays on your PC.
- Tailscale Funnel: permanent `…ts.net` link, free account. Runs in the foreground, so nothing stays exposed after
  you stop tether.
- ngrok: permanent link with the free static domain. Free accounts see a warning page once during sign-in.
- Named Cloudflare tunnel (manual): make one in the dashboard pointing at `http://127.0.0.1:8787` and put its token
  in the `TETHER_TUNNEL_TOKEN` environment variable.

## Security

- tether only listens on 127.0.0.1. The Host header is checked against your link.
- Signing in needs the one-time code from your terminal, so knowing the link isn't enough. Five wrong codes lock it
  for 15 minutes. It's OAuth 2.1 with PKCE, and tokens are bound to your link.
- Access tokens last an hour, sign-ins last 14 days without use and renew while you use them. They're stored hashed
  in `~/.tether/oauth.json`.
- Each project is jailed: paths are resolved through symlinks and junctions and have to stay inside. Drive roots,
  your home folder and the settings folder can't be shared.
- Settings live outside every shared folder, so Gemini can't give itself more access. Config edits (`editConfig`) serialize behind an atomic `~/.tether/config.json.lock` with stale-PID recovery and retryable rename so concurrent processes do not lose updates.
- Request cancellation (`AbortSignal`) propagates from HTTP/Hub disconnects and T3 Code revocation through `lib/workspace.js` into `run_command`, terminating the child process tree (`killTree`) and withholding partial output.
- Every sign-in, write, commit and task is logged to `~/.tether/audit.log`. `requests.log` has one metadata line
  per request (never file contents or tokens).
- The tunnel provider decrypts traffic at its edge, like any site behind it. Tailscale is the exception.

## Terms

This uses Gemini's own custom-app feature. Gemini signs in to tether, not the other way round, and no Google
credentials are touched. Each person runs their own copy with their own account. Not legal advice; Google's terms
win.

## Troubleshooting

- Gemini stuck on "Connecting…" with no new line in the tether window: Gemini's side. Start a new chat.
- Yellow "failed" line: tether's error, with the reason.
- `requests.log` shows rejected requests (401 sign-in expired, 413 too big, 429 too many) and requests Gemini gave
  up on.
- Cloudflare's own counters: `curl http://127.0.0.1:20241/metrics`.
- T3 Code errors: `-32001` means T3 Code Compatibility is disabled (`/` → **T3 Code compatibility** or `tether t3code enable`); `-32002` means multiple sessions are open or `cwd` belongs to a different project (start `tether` in that project folder or pass `--session <id>`). Run `tether t3code doctor` for on-demand diagnostics, or see [`docs/t3code.md`](t3code.md#troubleshooting).
- Windows PowerShell says `tether.ps1 cannot be loaded because running scripts is disabled`: npm's launcher shim predates the fix or install scripts were blocked. Run `node "$(npm.cmd root -g)/tether/lib/remove-ps1-shim.js"` (or delete `<npm prefix -g>\tether.ps1`) and retry; `tether.cmd` also works. New installs pass `--allow-scripts=...`.

## Installation, updates, and development

- **Install:** Windows PowerShell uses `npm.cmd install -g --allow-git=root --allow-scripts=github:Asterobel/tether github:Asterobel/tether` (or `#vX.Y.Z` for a specific tag); `npm` can resolve to an unsigned `npm.ps1` and fail under a restricted execution policy. macOS/Linux use `npm` instead. npm 12+ blocks install scripts by default; the flag allows Tether's `postinstall` (`lib/remove-ps1-shim.js`), whose only job on Windows is removing npm's PowerShell launcher shim so `tether` works under a restricted execution policy. PowerShell then uses npm's `.cmd` shim; CMD and POSIX shells are unchanged. npm 11 and earlier warn about the unknown flag but still run the postinstall. For a GitHub Release tarball, allow its absolute path instead (`--allow-scripts="C:\path\tether-X.Y.Z.tgz"`); a relative path or the package name does not match. If install scripts were disabled anyway, remove the shim once on Windows with `node "$(npm.cmd root -g)/tether/lib/remove-ps1-shim.js"` (or delete `<npm prefix -g>\tether.ps1`); `tether.cmd` works meanwhile.
Installed copies check release tags on startup unless `updateCheck` is false or `TETHER_NO_UPDATE_CHECK=1`. Press `/` and choose **Check for updates** for a manual check. Git checkouts use Git for updates. If the check cannot read tags, verify Git and network access. Self-updates stage and validate the candidate release (including version, required runtime files, and lifecycle scripts) in an isolated prefix before modifying the live installation, back up the existing package outside the target directory, and roll back automatically if the live install fails or leaves a partial directory. A busy session refuses installation, even with Supervisor off. If installation fails, follow the printed recovery command.
- **Tests:** `npm test`. Uses `node:test`, zero dependencies.
- **Releases:** bump `version` in `package.json`, update `docs/HANDOFF.md` and `docs/releases/vX.Y.Z.md`, commit, push `main`, tag `vX.Y.Z`, push tags, and publish the GitHub Release (`npm pack` + `gh release create`).
