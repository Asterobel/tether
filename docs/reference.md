# Reference

## Commands

Run `tether --help` for usage and the installed version.

```
tether                         start sharing (runs setup the first time)
tether setup                   rerun setup
tether add [folder]            share a folder (no folder: pick one)   [--name x] [--read-only] [--description "..."]
tether add-workspace [folder]  share every folder inside it (no folder: pick one)
tether status                  hub address and pid, sessions, install diagnostics, config and audit paths
tether usage [--session|--tools|--json|--reset]
                               local MCP requests, exact payload bytes, batch savings and heuristic payload token estimates
tether doctor                  installation, launcher, sandbox and update-recovery diagnostics
tether --version, -v           print the installed version and exit
tether remove <name>           stop sharing
tether list                    show what's shared (sorted by recent use; active sessions at the bottom)
tether sessions                show open tether terminals and their same-domain session URLs
tether use <name>              make a project the active one; every other project is read-only
tether supervise <watch|send|answer|pause|resume|status|reports|report> [--session <id>]
                               watch closed events, send notes, answer questions, pause/resume, or read Gemini's reports over loopback
tether skills [list|select|enable <name|--all>|disable <name|--all>|on|off]   choose skills Gemini may load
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

Start with `tether --read-only` if you only want Gemini to inspect files.
In default `ask` mode, edits and branch changes can proceed immediately.
Commits, pushes, merges and tasks wait for local approval. Check
`tether approvals` before changing modes. For example, to block task execution
in one project, run `tether approvals task deny --project notes`.

Gemini controls its own confirmations. A related batch can reduce separate
write calls, but Gemini may still ask. Tether applies its own checks on each call.

## Tools Gemini gets

### Efficient tool usage, guarantees, and limits

| Goal | One request |
| --- | --- |
| Read related files | `read_file` with `{"files":[{"path":"src/a.js"},{"path":"src/b.js","offset":40,"limit":20}]}` |
| Locate definitions | Use `outline: true` for structure or search several `queries` across `paths`. Use `files_only` for filenames. |
| Check for changes | Pass back the file’s `rev` as `if_rev`. An incremental diff needs the earlier text. Omit the revision for a full copy. |
| Edit related files | Send `edit_file` an `edits` array with `path`, `old_text`, `new_text` and optional `if_rev` per edit. |
| Inspect a repository | Use `list_dir(paths)`, `git_status(include)` or limit `git_diff` with `paths`, `stat`, `context` and `max_lines`. |
| Investigate a failure | Use `task_status` with the returned `job_id` and `query`, `tail` or a 1-based `offset` and `limit`. |

Batch edits validate paths and revisions before writing. A failure triggers
best-effort rollback. Concurrent edits or filesystem errors can prevent complete
restoration. Inspect the reported files before retrying.

Tasks and commands summarize long output. Request `verbose: true` for more detail.
A retained slice may be truncated. The output cache holds up to 24 entries and
8 MB total, with lazy expiration after 15 minutes. A job ID alone grants no access.
The session, project name and canonical folder must match. After switching projects,
you may read prior results from a still-shared reference. New write tasks remain
blocked. Removing the share, replacing its folder, explicitly restricting writes
or denying the relevant action blocks access to earlier write results.

### Local usage observability

`tether usage --tools` breaks down invocations and operations. Use `--session`
for session detail, `--json` for export and `--reset` to clear local counters.
Protocol bytes are measured. Payload token estimates divide UTF-8 bytes by 3.8.
Optional local Codex counters are separate. Tether cannot see Gemini’s hidden
reasoning, subscription usage or remaining quota.

## Running a command in a project

`run_command` accepts one program and arguments. Shell pipelines, redirection
and chained commands are refused. It combines stdout and stderr. The default
timeout is 300 seconds, with a maximum of 1,800. See `tether commands` for
rules. Built-in denials take precedence. Prefer exact rules, particularly for
interpreters that can run arbitrary code. Treat project scripts as executable code.

## Sandbox

Run `tether sandbox check` on Windows to test the restricted token and folder
permissions. If setup fails, sandboxed commands stop. Keep protection enabled
and run `tether doctor`. The Windows sandbox restricts writes and protects
Tether state. It does not isolate the network or prevent all reads outside a
project. macOS and Linux lack this Windows protection. Review commands before
approving them. Keep sensitive folders outside shared workspaces.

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

A workspace shares immediate subfolders, including future additions. A project
shares just its configured folder. Check `tether list` after changing either.
Use `tether use my-game` to activate a project. Explicit read-only settings
continue to apply. Skills are opt-in through `tether skills select`.
A master switch, `skillsOn` (default true), hides all skills from Gemini without changing the selection and
saves tokens: `tether skills off` / `tether skills on`, the K key on Home, or Settings > Skills for Gemini.
A running tether applies it at once. To pick skills while tether runs, open Settings > Choose Skills
(Space toggles one, A selects or deselects all, Enter saves).

## Supervision and multi-session routing

Use `tether sessions` to find the correct terminal, then
`tether supervise watch --session <id>`. The Hub routes requests to the
corresponding Worker. Use the session-specific URL when working across projects.
Supervisor notes cannot authorize actions. The supervisor cannot see chat.
Agents should report results through `supervisor_inbox` with `reply_to` set
to the note ID and repeat `wait_s: 45` until paused or told to stop.
Keep a person watching a supervised loop and press P to step in. Google asks
users to supervise Gemini's tasks; nothing in Tether answers Gemini's own
confirmation prompts, and automation shouldn't click through them.

## Terminal interface

| Key | Action |
| --- | --- |
| / | Settings, then / again for Commands |
| U | Switch projects |
| P / R | Pause or resume when supervision is available |
| H | Shortcuts and diagnostics |
| Ctrl+C | Exit |

### File Browser

Enter selects the highlighted folder, including the current directory at the top.
Tab moves to **Continue** in Setup or **Apply** in Settings when a selection
is valid. Esc offers **Keep Editing** or **Discard Changes**. Setup saves only
at **Finish Setup**. **Icon Style** supports Automatic, Nerd Font, Standard,
and ASCII. Automatic uses Nerd Font only after visual glyph confirmation for
the current terminal and font configuration, and otherwise uses Standard (or
ASCII when required). Installing the optional Symbols Only font preserves your
primary terminal typeface, font size, weight, ligatures, and settings comments.
If glyphs appear as boxes after installing or updating fallback settings,
restart the terminal app and verify again.

## Tunnels

Choose Quick for a temporary Cloudflare link. Restarting changes the URL.
For a stable URL use your Cloudflare domain, Tailscale Funnel or ngrok.
A manually managed Cloudflare tunnel needs `TETHER_TUNNEL_TOKEN` and a route
to the local listener (default `http://127.0.0.1:8787`). Keep credentials private.

## Security

Tether listens on loopback. Remote sign-in needs the terminal’s one-time code.
Use `tether revoke` if access may have been exposed. The tunnel provider may
terminate TLS. Keep secrets out of shared files. Paths are resolved through
symlinks and junctions. Drive roots, home and Tether state cannot be shared.
Run `tether status` to locate the configuration and audit log.

Everything Gemini reads through Tether becomes part of your Gemini chat.
Google says a subset of chats is reviewed by people (kept up to three years)
and chats can be used to improve its models; see the
[Gemini Apps Privacy Hub](https://support.google.com/gemini/answer/13594961).
Deny globs block secret files, not secrets inside ordinary files.

### Google’s terms

Not legal advice; Google’s terms win. These clauses matter when you run or work
on Tether ([Terms of Service](https://policies.google.com/terms),
[Generative AI Prohibited Use Policy](https://policies.google.com/terms/generative-ai/use-policy)):

- No “jailbreaking, adversarial prompting, or prompt injection, except as part
  of our safety and bug testing programs”. Test Tether’s defences offline and
  report Gemini issues through [Bug Hunters](https://bughunters.google.com).
- No “using AI-generated content from our services to develop machine learning
  models or related AI technology”. Don’t train or tune models on Gemini output.
- No reverse engineering Gemini’s models and no disrupting the service. Keep
  experiments such as timeout measurements benign and low-volume.
- Logging your own tool calls locally is not restricted; secure those files.

Google announced a Prohibited Use Policy update for 2027-01-05; recheck then.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Connection stopped | Keep the terminal open and compare the Connect URL with Gemini’s saved link. |
| No writable project | Run `tether list`, then `tether use <name>`. Check explicit read-only flags. |
| PowerShell blocks tether.ps1 | Use `tether.cmd`. Leave the execution policy unchanged. |
| Update reports a missing installation directory | Follow the manual repair below. Check `where.exe tether.cmd` for conflicting installations. |

## Installation, updates, and development

Interactive startup checks the latest stable [GitHub Release](https://github.com/Asterobel/tether/releases/latest).
An update requires a versioned archive and SHA256SUMS.txt. After you approve,
Tether verifies the archive, stages it, checks the CLI version and backs up the
package and launchers before replacement. Windows retries a missing global stage
in an isolated local directory. Set `TETHER_NO_UPDATE_CHECK=1` to skip startup
checks. Git checkouts use Git for updates.

### Recovery

On 0.19.0, decline the update prompt. On 0.19.1, use these steps if npm
reports success but the installation directory is missing. Old Git installs
can leave a link to a deleted temporary clone. Close all Tether sessions. Keep your settings and
any recovery folder reported by `tether doctor`. Download **SHA256SUMS.txt**
and the **versioned .tgz** from the same release into an empty directory.
Open PowerShell there. This also works for a fresh Windows installation.

```powershell
$files = @(Get-ChildItem -File -Filter 'tether-*.tgz')
if ($files.Count -ne 1) { throw 'Expected one versioned archive' }
$file = $files[0]
$expected = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
if ((Get-Content .\SHA256SUMS.txt) -notcontains "$expected  $($file.Name)") { throw 'Checksum mismatch' }
npm.cmd install -g --allow-file=root "--allow-scripts=$($file.FullName)" "$($file.FullName)"
if ($LASTEXITCODE -ne 0) { throw 'Installation failed' }
tether.cmd --version
tether.cmd doctor
```

For a custom installation, add `--prefix "D:\your-prefix"` to npm and use
that directory’s launcher. On macOS or Linux, verify the versioned archive
against the same manifest with `shasum -a 256`, then run
`npm install -g --allow-file=root ./tether-X.Y.Z.tgz` with the downloaded filename.
Check `tether --version` before reopening a session.
