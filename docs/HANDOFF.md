# tether: state and handoff

Where tether stands, how it got here, and what is still open. Read this before changing anything. Standing rules for
agents are in [AGENTS.md](AGENTS.md); user-facing docs are the [README](../README.md) and [reference.md](reference.md).

Last updated: 2026-12-08, at 0.11.0 (tag `v0.11.0`).

## What tether is

A zero-dependency Node 20+ program that lets Gemini web (and any client that supports MCP custom apps) work on folders
on the owner's PC. Gemini reaches it over an outbound tunnel (Cloudflare, Tailscale, ngrok, or a Cloudflare quick
tunnel), signs in with OAuth, and gets tools for files, search, git, owner-defined tasks and commands.

It started as `neon-bridge` (Neon is the owner's name for their Gemini assistant). It was renamed to tether in 0.7.0
because it isn't tied to one model. The repo is `github.com/Asterobel/tether`, private, readable by Asterobel members;
the plan is to make it public later (nothing in the update or install path assumes private).

## Layout

| File | What it does |
|---|---|
| `tether.js` | CLI entry: subcommands, first-run setup, the running server's terminal UI (approval prompts, activity lines, banner) |
| `lib/server.js` | HTTP server: MCP endpoint, OAuth endpoints, approval page, request log, `defaultAppName` |
| `lib/mcp.js` | MCP JSON-RPC handling and the INSTRUCTIONS sent to the model |
| `lib/tools.js` | Every tool the model gets, the `gate()` approval helper, git runner, tasks, `run_command` |
| `lib/commands.js` | Command parsing (no shell), rule matching, built-in read-only / deny / auto-blocked lists, env scrubbing, PATH lookup |
| `lib/sandbox.js`, `lib/sandbox/TetherSandbox.cs` | Windows sandbox: state, grants, launcher build (in-box `csc.exe`) and wrapping |
| `lib/policy.js` | Approval actions (edit, branch, commit, push, merge, task, command), modes (ask, auto), values (ask, auto, deny) |
| `lib/activity.js` | One event stream for tool calls and log lines: read-only runs collapse into one summary, `subscribe()` for closed events (phase 2 supervisor feed reuses it), terminal renderer |
| `lib/banner.js` | Ready-line rules: full add steps only when no sign-in or the newest is past 14 days; `h` prints them |
| `lib/skills.js` | Skill discovery (SKILL.md folders), enabled list, instructions block, `load_skill` text behind a per-skill jail |
| `lib/oauth.js` | OAuth 2.1 + PKCE, dynamic registration and CIMD, hashed refresh and access tokens, revoke, supersede |
| `lib/config.js` | Settings file, defaults, project resolution (projects + workspaces), live reload |
| `lib/jail.js` | Path containment and deny globs for file tools |
| `lib/workspace.js` | Live project registry (watches the settings file and workspace folders) |
| `lib/detect.js` | Task detection (npm, Maven, Gradle, Cargo, Go, .NET, pytest, Make) |
| `lib/setup.js`, `lib/prompt.js` | Guided setup and the raw-mode terminal menus |
| `lib/tunnel.js` | Starting and watching tunnels |
| `lib/update.js` | Update check at start (newest `vX.Y.Z` tag via `git ls-remote`) and self-update |
| `lib/migrate.js` | One-time move of `~/.neon-bridge` to `~/.tether` (CLI only) |
| `lib/cimd.js` | Client ID metadata document fetching |
| `test/*.test.js` | `node:test`; every file starts with `require('./_env')` (throwaway `TETHER_HOME`) |

State lives in `~/.tether` (override with `TETHER_HOME`; legacy `NEON_BRIDGE_HOME` still works): `config.json`,
`oauth.json`, `audit.log`, `requests.log`, `cloudflare/` (tunnel credentials), `bin/` (sandbox launcher),
`sandbox.json`, `sandbox-tmp/`, `no-git-hooks/`.

## History (by version)

- **0.1 to 0.4**: one project, then many; workspaces (every subfolder is a project, live); task detection; stable
  tunnels; CIMD; guided setup with a Cloudflare tunnel on the owner's own domain.
- **0.5.0**: git tools (branches, commit, push, merge; never force, never discard); ask/auto approval modes; app name
  from the link's domain (falls back to the computer name for tunnel hosts).
- **0.5.1 to 0.5.8**: connection status wording; RFC 7009 revoke and 14-day sliding sign-in; audit log (handshakes,
  failed and slow tools); request log; live activity line per action; access tokens persisted so a restart doesn't
  sign Gemini out (Gemini doesn't refresh on 401; we also send `error="invalid_token"`).
- **0.6.0**: setup 2.0: arrow-key menus, Cloudflare log-in first with reopen key, domain detected from `cert.pem`;
  install with `npm install -g github:...`.
- **0.7.x**: renamed to tether; moved to Asterobel; `tether.` suggested first; setup offers to remove the old link
  (DNS record only if it points at the old tunnel, then the tunnel); tests isolated from the real settings folder;
  setup step 1 moves straight on after adding a folder.
- **0.8.x**: update check at start and self-update; install needs `--allow-git=root` (npm 12 defaults `allow-git` to
  `none`).
- **0.10.0**: `run_command` with Claude Code-style permissions; Windows sandbox ported from OpenAI Codex's unelevated
  design (credited in NOTICE); git hardening; auto mode runs sandboxed commands without prompts and blocks risky
  categories.
- **0.10.1**: the MCP instructions still said builds and tests only ran through `run_task`, so Gemini refused to try
  `run_command` (e.g. `python scripts/...`). They now point it at `run_command` for anything without a task. Program
  lookup also accepts Windows App Execution Aliases (Microsoft Store Python, winget): `stat()` fails on them with
  EACCES, so they were reported as not found.

- **0.11.0 (phase 1 of agent supervision)**: active project (`active` in config, `tether use`; every other project
  read-only through one access-class gate in `createTools`; `run_task` was missing from the read-only check before);
  active project resolution: start folder inside a project (deepest) > remembered `active` > single project > none; a live
  `tether use` (stamps `activeSetAt`) beats the start folder until restart; nested reference projects are protected from
  writes through the active project (`protectedRoots`); quieter ready line with `h`; activity consolidation (`lib/activity.js`); skills for Gemini (`skills`, `skillSources`,
  `tether skills`, `load_skill`). The supervisor channel itself is phase 2 and not built.

## Decisions the owner made (don't relitigate)

- Gemini may commit, push and merge. Approval modes control whether it asks first.
- Auto mode means no prompts, like Claude Code's auto mode. For commands that is only safe because of the sandbox: with
  the sandbox off or unavailable, commands fall back to asking. Risky categories are blocked, not prompted.
- Tether must not falsely mark tools read-only to suppress Gemini's own confirmation prompts. The owner uses Gemini's
  "Always allow" instead.
- No browser-based setup page (a mockup was shown and rejected). Setup stays in the terminal.
- No Codex install: its sandbox design was re-implemented from the open-source repo instead.
- The name is tether; the default subdomain suggestion is `tether.`, then `neon.`, `mcp.`, `ai.`.
- README is short and plain, written like a person wrote it. Details go in reference.md. No License section in the
  README (LICENSE file stays, MIT).
- Every user runs their own tether with their own Google account.
- Only the active project is writable; the rest are read-only references (owner decision, 2026-12). No `active` key: a
  single project is active, several means none (fail closed). Switching needs `tether use`.
- Skills are opt-in: none enabled by default; Gemini sees only enabled ones; delivery is tool + instructions, not MCP
  prompts (Gemini web documents tools and instructions, not prompts).

## Security model in one place

- File tools are jailed to shared folders, with deny globs (`.git`, `.env*`, keys, credentials). Read-only projects exist.
- No shell anywhere for model input. Tasks are owner-written commands (a shell is fine there). `run_command` takes argv
  only and rejects shell operators; batch files go through `cmd.exe /d /s /c` with quoted args and refused metacharacters.
- Git never runs hooks (`core.hooksPath` points at an empty folder) or fsmonitor; `run_command` git also disables
  pager, external diff and textconv, and repo config keys that can run programs downgrade auto-run to a prompt.
- Windows sandbox: write-restricted token with a per-project capability SID; writes only inside the project, its
  sandbox temp folder and `sandboxWritable` entries; `.git/config` and `.git/hooks` are deny-ACE'd inside it. Reads and
  network are not restricted (same as Codex unelevated). If the sandbox fails, commands are refused, never run
  unsandboxed.
- Tokens: refresh and access tokens are stored hashed; the tunnel token is never written to chat or logs and is
  scrubbed from child environments.
- The approval page has no CSP `form-action`: Chromium applies it to every redirect hop and that broke the return to
  Gemini.

## Gotchas learned the hard way

- Running `tether` once moves `~/.neon-bridge` to `~/.tether`. Doing that while an old copy is running made the old
  copy lose its projects (2026-12-05). It's one-time per machine, but keep it in mind for anyone still on neon-bridge.
- Tests must never touch the real settings folder: `test/_env.js` sets a temp `TETHER_HOME`. An earlier version wrote
  fake tunnel credentials into the real one.
- Microsoft Store programs on PATH are App Execution Aliases: 0-byte reparse points where `fs.statSync` throws EACCES
  but `lstatSync` works and spawning them works. `resolveProgram` relies on that.
- Shell heredocs and inline node patch scripts in this repo have mangled `\n` and regex escapes several times. Use an
  editor tool for code edits.
- Some agents saved files with CRLF; keep everything LF.
- Gemini is stateless over MCP: it re-initializes before calls and never tells tether when an app is removed, so
  "connected" can only mean "a stored sign-in exists / it called recently".
- npm 12 refuses git installs unless `--allow-git=root` (or `all`) is passed.
- When a workspace and an explicit project cover the same folder, the explicit project wins and keeps its name and
  settings. Workspace projects are named after their folder.

## Releasing

Bump `version` in `package.json`, commit, `git tag vX.Y.Z`, `git push && git push --tags`. The update check offers the
newest tag to installed copies. A git checkout (the owner's) skips the check and updates with `git pull`; the owner's
global `tether` is `npm link`ed to the checkout.

## Open items

- **Status (2026-12-08): phase 1 released as 0.11.0 (tag `v0.11.0`).** **Phase 2 (supervisor channel, planned 0.12.0) is next**: loopback
  listener, `supervise watch|send|answer|pause|resume|status`, `supervisor_inbox` tool, pause enforcement, reuse
  `activity.subscribe()`, Windows sandbox deny-read ACE on `~/.tether`, and multi-session routing without extra subdomains; design in the research report "Tether agent supervision architecture".
- Not covered: `run_command` and `run_task` start in the active project's root and can still write into a nested
  reference project (the sandbox allows the whole project folder). Only the file tools and `git_commit` paths are guarded.

- Phase 1 is unverified on Gemini's side: whether it follows the instructions block and calls `load_skill`, and how it
  reacts to the `tether use` refusals. The in-place summary line was tested with a fake terminal stream, not on a real TTY.
- Phase 2: supervisor channel (loopback listener, `supervise watch|send|...`), reusing `activity.subscribe()`.
- Every new tool must declare `access: read|write|command` in `lib/tools.js` (construction fails otherwise) and get
  arguments in `WRITE_ARGS` in `test/active.test.js` if it writes.
- Existing configs with several projects and no `active` are read-only until `tether use <name>` (setup also asks).

- Sandbox first-run grant on very large project trees can be slow (it sets an inheritable ACE). Consider a progress
  line or granting lazily.
- Sandbox is Windows-only. On macOS/Linux, auto mode asks for commands. Anthropic's `sandbox-runtime` or Codex's
  Landlock/Seatbelt approach could fill this.
- Auto-mode command checks are fixed rules, not a model classifier. An optional model-based check (owner's own API
  key) was discussed, not built.
- Possible: a VS Code extension that streams editor diagnostics to tether so edits return problems. The owner declined
  for now (pastes them instead).
- The 1 skipped test is the jail's file-symlink test (`test/jail.test.js`): Windows only allows creating file
  symlinks with Developer Mode or admin rights, so it skips on the owner's PC. Symlink escapes are still covered by the
  directory-link test; run the full suite with Developer Mode on before changing the jail.
