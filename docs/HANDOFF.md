# tether: state and handoff

Where tether stands, how it got here, and what is still open. Read this before changing anything. Standing rules for
agents are in [AGENTS.md](AGENTS.md); user-facing docs are the [README](../README.md) and [reference.md](reference.md).

Last updated 2026-12-13. Version 0.21.0.

## Release checkpoint

Release candidate `v0.21.0` builds on `v0.20.1` (`d6f2f12`, preserved intact) with the universal
File Browser, scoped notification isolation, geometry-aware mouse hit testing, typography-preserving
Nerd Fonts integration (`lib/fonts.js`), zero-inflation MCP efficiency extensions (`lib/output.js`,
`lib/tools.js`, `lib/mcp.js`, `lib/workspace.js`), and local usage observability (`lib/usage.js`,
`tether usage`). See [v0.21.0 release notes](releases/v0.21.0.md), [reference](reference.md),
[verification](verification.md), and [design](design/tui.md).

### v0.21.0 Summary & Verification Status

- **Universal File Browser, Notifications, Mouse & Nerd Fonts:**
  - `File Browser (n)` (`lib/picker.js`) with `Path`/`Size` columns, actual current directory path as selectable root, folder/file-specific icons (`▣`, `├─`/`╰─`), context-aware `Apply` (Settings) vs `Continue →` (Setup), prioritized Tab cycle (`File Browser → Apply/Continue → Selection → Drives & Options`, skipping disabled actions) for immediate `Tab → Enter` confirmation, and `Unsaved Selection` (`Keep Editing` / `Discard Changes`) on `Esc`.
  - `NotificationCenter` (`lib/notify.js`) isolates Settings and Commands scopes/timers from Home while keeping app-wide notices intact.
  - Geometry-aware mouse hit testing (`rectContains` in `lib/frame.js`) across Settings, Projects, and File Browser.
  - `lib/fonts.js` distinguishes installed Nerd Fonts from active terminal glyph support, supports `Automatic`/`Nerd Font`/`Standard`/`ASCII`, installs SHA-256-verified official Nerd Fonts Symbols Only (`SymbolsNerdFontMono-Regular.ttf`) with explicit local consent without changing primary terminal fonts, and offers optional VS Code icon-fallback append.
- **MCP Efficiency & Local Usage Observability:**
  - Extended existing tools (zero added tool count): `read_file(files, if_rev, outline)` (`path`/`files` mutually exclusive, `rev=<12-hex>`, unchanged skips, explicitly labeled `Changed (incremental diff, not full file)`), pre-validated multi-file/multi-edit `edit_file(edits, if_rev)` with single-scope approval, pre-write canonical path & revision re-checks, and concurrency-safe rollback on partial write failure (best-effort rollback, not OS-level cross-file snapshot atomicity), batched `search(queries, paths, files_only, context)`, `list_dir(paths)`, `git_status(include)`, `git_diff(paths, stat, context, max_lines)`, and `list_projects(active_only)`.
  - `lib/output.js`: deterministic test/command summarizer (`node:test`, Cargo, pytest, Jest/Vitest, Maven) preserving warnings and failure diagnostics (`verbose: true` override) + bounded authority-scoped LRU store (`out_<12-hex>`, 8 MB aggregate byte budget, lazy 15-minute TTL, zero background timers, live `readOnly`/`policy` revalidation on `task_status` retrieval).
  - `lib/usage.js` + `tether usage [--session|--tools|--json|--reset]`: lockfile-protected `metrics.json` persistence with monotonic `resetEpoch` anti-resurrection, no Hub/Worker double-counting, exact local MCP counters separated from heuristic payload token estimates (`UTF-8 bytes / 3.8`) and optional read-only `~/.codex/sessions` counters, security-gated `--reset` in Settings Commands, zero code/prompt/secret retention.
- **Measured verification so far:**
  - `[M]` Broad non-spawning suite (33 test files: UI, golden, glyphs, picker, fonts, notify/mouse, CLI, server, skills, efficiency/usage, etc.): **270 passed, 0 failed, 2 expected Windows file-symlink skips** (`13.76s`), plus `8/8` non-spawning `test/workspace.test.js` tests passing.
  - `[M]` Production preview matrix (`scripts/preview-tui.js --all --matrix --verify`): **639/639 plain** and **639/639 ANSI color** renders passed (`71` states × `9` sizes, zero overflows).
  - `[M]` Single-worker runtime benchmark: `renderPerFrameMs: 0.0700 ms`, `warmUs: 4.70 us`, `diffRedrawBytes: 61 B`, `noopRedrawBytes: 0 B`, `idleHandleDelta: 0`, `idleTimerDelta: 0`, `idleCpuMs: 0`.
  - `[U]` **Pending standalone host execution (outside Restricted Token sandbox):** full `npm.cmd test`, `node tether.js sandbox check`, 5-run alternating `node scripts/bench-mcp.js --base d6f2f12 --runs 5 --json-out ...`, 5-run `node scripts/bench-tui.js --compare d6f2f12`, `scripts/pack-release.js`, `scripts/verify-release.js`, tagging `v0.21.0`, and GitHub release publication.

### v0.20.1 Geometry & Settings Commands

- **Shared Fullscreen Geometry:**
  - Standardized outer application width (`outerWidth(cols) = cols > 1 ? cols - 1 : 1`) and shared temporary bottom-panel space reservation (`bottomPanel` / `bottomH` / `bottomCompact`) in `lib/frame.js`.
  - Updated `lib/palette.js`, `lib/projects.js`, `lib/picker.js`, `lib/prompt.js`, and `lib/screen.js` so Home, Settings, Projects, Share Folders, File Browser, Help, Connect, Setup, and Skills occupy identical outer viewport dimensions with bottom-anchored Controls, top-aligned compact rows, and preserved selection/scroll across resize, while `confirmation: true` dialogs stay content-sized.
- **Settings Commands & Shared CLI Engine:**
  - Extracted authoritative CLI command engine into `lib/cli.js` (registered in `lib/update.js` `REQUIRED_RUNTIME_FILES` and `test/glyphs.test.js` `TUI_FILES`, lazy-loaded on demand only when Commands opens or an external CLI subcommand runs).
  - Settings `/` immediately opens **Commands** with an immutable `tether ` prefix (no Settings Search mode; Settings entries never filtered; smart paste avoids duplicating `tether `; `Tab Complete` advertised only when completion/candidates exist; `Esc` restores Settings; Search in Projects and File Browser preserved).
  - Contextual Details distinguishes empty input, incomplete prefixes (`Available Matches:` + `Press Tab to complete.` without premature errors), explicit invalid-argument diagnostics (`Invalid ...` + `Expected: ...` + `Usage: ...`), and security review warnings.
  - Added width-aware wrapped vertical scrolling (`wrapOutputLines` in `lib/palette.js`) for substantial command output (`tether help`, `list`, `status`, `doctor`, `commands`) so long lines are never silently truncated.
  - Added lock-bounded TOCTOU revalidation (`expectedConfig` checked inside `editConfig()`'s atomic `${file}.lock` critical section in `lib/config.js`, `lib/skills.js`, `lib/cli.js`, and `tether.js`) and sandbox-aware workspace cache invalidation in `lib/workspace.js`.
- **Measured verification:**
  - [M] Focused suite (`cli-command-entry`, `palette`, `frame`, `golden`, `glyphs`, `projects`, `picker`, `screen`): **107/107 passed**.
  - [M] Production preview matrix (`node scripts/preview-tui.js --matrix --all --verify`): **576/576 renders passed** across 64 states × all 9 sizes (`30x7` through `200x48`).
  - [M] Full `npm:test` via `run_task`: **480 passed, 3 skipped, 3 environmental failures** (0 product/test-code failures; the 3 failures occur strictly when running as a child of the live protected Tether process: `test/process-protect.test.js:50` baseline probe and `test/non-interactive.test.js:78,96` restricted-token Node `ncrypto::CSPRNG`).
  - [M] Single-run worker benchmark (`node scripts/bench-tui.js --worker D:\computer-science\tether`): `renderPerFrameMs: 0.0716 ms`, `warmUs: 4.25 us`, `diffRedrawBytes: 61 B`, `noopRedrawBytes: 0 B`, `idleHandleDelta: 0`, `idleTimerDelta: 0`, `idleCpuMs: 0`.
  - [M] `git diff --check`: clean.
  - **Host-terminal release commands remaining outside sandbox:** standalone `npm.cmd test`, `node scripts/bench-tui.js --compare v0.20.0`, `node scripts/pack-release.js .\release-check`, `node scripts/verify-release.js .\release-check`, `git tag v0.20.1 && git push origin v0.20.1`, and GitHub release publication with `tether-0.20.1.tgz`, `tether.tgz`, and `SHA256SUMS.txt`.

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
| `lib/activity.js` | One event stream for tool calls and log lines: read-only runs collapse into one summary, `subscribe()` for closed events (supervisor feed reuses it), terminal renderer |
| `lib/supervisor.js` | Loopback-only supervisor listener (`127.0.0.1:0`, never tunneled), strict HTTP guards, 16-transition pause state table, inbox/question queue, markup neutralization, CLI client/watch helpers |
| `lib/hub.js` | Multi-session Hub + Worker multiplexing over localhost (zero extra subdomains): `/s/<session>/mcp` + project-aware `/mcp` routing |
| `lib/banner.js` | Ready-line rules: the url and code block is shown in the header only when no sign-in or the newest is past 14 days; `c` shows it inside help |
| `lib/ui.js` | TUI primitives: NO_COLOR/TTY-aware theme, single-cell glyphs (ASCII when `TERM=dumb`), `kv()` aligned rows, keybar, `HH:MM:SS` stamp |
| `lib/frame.js` | Shared panel geometry, cell widths, controls and dashboard composition |
| `lib/notify.js` | Scoped `NotificationCenter` isolating Home, app-wide, Settings, and Commands notices and expiry timers |
| `lib/fonts.js` | Local Nerd Font detection (installed vs active terminal), SHA-256-verified Symbols Only install, optional VS Code icon-fallback append |
| `lib/output.js` | Deterministic test/command summarizer, authority-scoped bounded output store (8 MB cap, 15m lazy TTL), outlines, and incremental diffs |
| `lib/usage.js` | Privacy-safe local MCP usage tracker (`metrics.json` lockfile + `resetEpoch` anti-resurrection), heuristic payload token estimates, `tether usage` formatter |
| `scripts/bench-mcp.js` | Alternating multi-run comparative MCP efficiency benchmark (`--base d6f2f12 --runs 5 --json-out ...`) |
| `lib/session-state.js` | Per-session activity, relative clock and exclusive update gate |
| `lib/screen.js` | Pure renderers and dispatch for the running screen: header, help overlay, approval prompt, event lines, `hotkeyAction`, `approvalAnswer` |
| `lib/keys.js` | Raw key parser: arrows (CSI, SS3, modified), split sequences, bracketed paste (`\x1b[200~...\x1b[201~`), SGR/X10 mouse sequences, Esc after 40 ms |
| `lib/modal.js` | Pure input-owner state machine: only the top screen of the stack gets keys (`help`, `palette`, `switch`, `picker`, `approval`); home hotkeys only when empty |
| `lib/listview.js` | Shared list layout: sliding window sized from terminal rows (resize aware), width-cut lines, exact-count erase, `↑ N more` / `↓ N more` |
| `lib/palette.js` | Searchable Command Palette (`/` / `Ctrl+P` / `Ctrl+K`): ranked multi-token filtering, live search row, keyboard & mouse wheel/click navigation, Esc clear-then-close |
| `lib/picker.js` | Tabular file & folder browser (`tether add` with no path, Help `a`, Command Palette, setup step 1): files + dirs, platform-accurate `attr`/`perms`, sort (`o`/`O`), hidden (`.`), drives (`d`), `/` search, side panel on wide terminals, mouse wheel/click. Choice still goes through `folderProblem` |
| `lib/skills.js` | Skill discovery (SKILL.md folders), enabled list, instructions block, `load_skill` text behind a per-skill jail |
| `lib/oauth.js` | OAuth 2.1 + PKCE, dynamic registration and CIMD, RFC 8707 resource binding (for `/mcp` and `/s/<session>/mcp`), hashed refresh and access tokens, revoke, supersede |
| `lib/config.js` | Settings file, defaults, project resolution (projects + workspaces), live reload, `usage.json` LRU ordering for `tether list` |
| `scripts/gemini-experiments.js` | Throwaway experiment harness for Gemini web E0–E9 (including `sleep_test` and offline E9; E6 retired, see Decisions) |
| `lib/jail.js` | Path containment and deny globs for file tools |
| `lib/workspace.js` | Live project registry (watches the settings file and workspace folders) |
| `lib/detect.js` | Task detection (npm, Maven, Gradle, Cargo, Go, .NET, pytest, Make) |
| `lib/setup.js`, `lib/prompt.js` | Guided setup and the raw-mode terminal menus |
| `lib/tunnel.js` | Starting and watching tunnels |
| `lib/update.js` | Update check at start (newest `vX.Y.Z` tag via `git ls-remote`) and staged/validated self-update with backup & rollback |
| `lib/remove-ps1-shim.js` | Remove npm's verified `tether.ps1` shim so PowerShell uses `tether.cmd`: the release archive's `postinstall` (`POSTINSTALL`, added by `scripts/pack-release.js`) and `cleanupAtStartup()` |
| `lib/migrate.js` | One-time move of `~/.neon-bridge` to `~/.tether` (CLI only) |
| `lib/cimd.js` | Client ID metadata document fetching |
| `docs/releases/` | Historical release notes and the current candidate |
| `test/*.test.js` | `node:test`; every file starts with `require('./_env')` (throwaway `TETHER_HOME`) |

State lives in `~/.tether` (override with `TETHER_HOME`; legacy `NEON_BRIDGE_HOME` still works): `config.json`,
`oauth.json`, `audit.log`, `requests.log`, `usage.json`, `metrics.json`, `supervisor.json` (and `supervisor-<session>.json`),
`hub.json`, `cloudflare/` (tunnel credentials), `bin/` (sandbox launcher), `sandbox.json`, `sandbox-tmp/`,
`no-git-hooks/`.

## History (by version)

### Unreleased (after the 0.21.0 candidate)

Closed out the 0.19.x git-install bug (`docs/bug-git-install-0.19.md`): the postinstall moved out of the repository's
`package.json` into the packed archive only, plus a startup shim cleanup, so git installs work again and 0.19.1 users
can self-update to the next tag ("Candidate package validation failed: Installation directory is missing" before);
removed the unused `gitInstallCommand()`;
the updater rejects a staged or live package folder that is a link and rolls back to a real folder (the old rollback
crashed on a dangling junction); `--allow-*` flags are skipped on npm 11 and older; README, reference and the
0.19.x release notes tell 0.19.0 users to decline the update prompt and everyone to install from release archives.
`npm test` now runs `scripts/run-tests.js`, since `node --test test/` fails on Node 24.

Checked tether against Google's Gemini terms: retired the live E6 prompt-injection experiment (`e6-offtask` refuses,
no forged fixtures, `test/gemini-experiments.test.js`); README, reference ("Terms", Security, Supervision) and
AGENTS.md now cover chat review and training, no prompt injection, no training on Gemini output, and keeping a person
in the supervisor loop.

### 0.21.0 (2026-12-13)

Unified Settings and Setup on the Universal `File Browser (n)` (`Path`/`Size`, selectable directory root,
connected rounded tree hierarchy, `Apply` vs `Continue →`, prioritized `Tab → Enter` confirmation,
`Unsaved Selection` confirmation), added scoped notification isolation (`lib/notify.js`), geometry-aware
mouse hit testing, typography-preserving Nerd Fonts integration (`lib/fonts.js`), zero-inflation MCP
batching/revision-aware retrieval/compact output summarization (`lib/output.js`, `lib/tools.js`), and
lock-safe local usage observability (`lib/usage.js`, `tether usage`).

### 0.20.1 (2026-12-13)

Standardized fullscreen outer geometry across all primary TUI views, added Settings **Commands**
(`/` opens prefilled `tether ` command bar with contextual Details, Tab completion, operation-level
reviews, lock-bounded config revalidation, wrapped scrollable output, and immediate runtime sync),
extracted the shared lazy-loaded CLI engine (`lib/cli.js`), and fixed live sandbox cache invalidation
in `lib/workspace.js`.

### 0.20.0 (2026-12-13)

Added reviewed setup, workspace discovery, searchable Skills selection, bulk commands,
terminal rendering improvements and archive recovery. Removed the T3 Code integration.

### 0.19.1 (2026-12-13, installation packaging & self-update reliability hotfix)

- Moved `scripts/remove-ps1-shim.js` to `lib/remove-ps1-shim.js` (inside `"lib/"` in `package.json` `"files"`), meant to make `github:` installs pack the postinstall script (it didn't help: any git install of 0.19.x installs no
files, see the Gotchas); hardened `cleanup()`/`main()` so optional shim cleanup never fails an installation and resolves junctions cleanly.
- Replaced direct in-place `installRelease()` with `safeInstallRelease()` in `lib/update.js` and `tether.js`: stages and validates candidate packages (version, required runtime files including `lib/sandbox/TetherSandbox.cs`, and `postinstall` target) in an isolated `--prefix` before modifying the live install, backs up the existing install + `recovery.json` outside the target directory, validates post-install files, and rolls back automatically on failure or interruption.

### 0.19.0 (2026-12-13, unified TUI, session lifecycle & Windows PowerShell launcher fix)

- Capitalized display labels and `Tether (version)`. Retained lowercase command spelling and protocol values.
- Enclosed Header and Controls, shared panel geometry, dynamic Connections and Notification, and inline preferences.
- Session state owns active calls. Verified transport identity drives attribution. OAuth batches timestamp writes.
- Admission closes before installation and refuses busy sessions. Manual checks distinguish checkout and lookup failure.
- A same-size resize cleared the terminal without invalidating overlay rows. The screen epoch now forces repaint.
- Benchmark workers use isolated Git archives and temporary settings. The real Home painter and overlay writer are timed separately.
- [M] Median Home render rose from 0.0099 to 0.0718 ms. One changed Home row grew from 53 to 171 bytes.
  The overlay writer fell from 986 to 171 bytes and now skips unchanged frames. [I] Cold help and HTTP differences
  fall inside the baseline range. No version change, commit, tag or release.

- The colored screen test used `\b` (a zero-width word boundary) as backspace and imported `cellWidth` from
  `lib/ui` instead of `lib/frame`; the first made `test/screen.test.js` loop forever and the second failed once it
  stopped looping. Both are test-only fixes.

- **Windows PowerShell launch (0.19.0):** npm's global install links `tether`, `tether.cmd` and `tether.ps1`.
  Windows PowerShell 5.1 resolves the `.ps1` first; when scripts are disabled (Restricted, AllSigned, or a stricter
  Group Policy) it refuses the unsigned local script before Node starts. A Windows-only `postinstall`
  (`scripts/remove-ps1-shim.js`) removes only npm's verified shim for this package after linking; PowerShell then
  falls back to `tether.cmd`, CMD keeps `.cmd`, and POSIX keeps the extensionless shim. npm 12 blocks install scripts
  by default, so the install command and self-update pass `--allow-scripts=github:Asterobel/tether`; tarball installs
  must pass the tarball's absolute path. If scripts are disabled, run
  `node "$(npm root -g)/tether/scripts/remove-ps1-shim.js"` or delete `<prefix>\tether.ps1` (since 0.19.1 the script
  is `lib/remove-ps1-shim.js`, and the `github:` install route is broken; see the Gotchas). Verified from an
  npm-packed tarball in isolated prefixes under PowerShell 5.1 Restricted and AllSigned: fresh install, reinstall,
  upgrade, space/Unicode prefix, `npm link` and uninstall; a local install leaves the global prefix alone; npm 9-11
  still run the postinstall with the flag.

- **0.18.0 (2026-12-12, TUI overhaul + optional T3 Code compatibility)**:
  - **Right-click / paste safety on Home:** `lib/keys.js` parses bracketed paste (`\x1b[200~...\x1b[201~`) and SGR/X10 mouse sequences; `lib/prompt.js` enables bracketed paste on TTYs, adds opt-in `setMouse(on)`, and tags contiguous multi-character printable bursts as `pasted: true` (coalesced-chunk safe, preserves single-key repeat). Bare `a`, paste events, and mouse events no longer trigger project addition on Home; **Add folder** is opened intentionally via the Command Palette (`/`, `Ctrl+P`, `Ctrl+K`) or Help (`h` → `a`).
  - **Searchable Command Palette (`lib/palette.js`):** top-anchored modal registered in `lib/modal.js`, supporting multi-token ranked substring + keyword-subsequence filtering, keyboard/mouse wheel/left-click navigation (right-click ignored), Esc clear-then-close, and short-window (`90x8`) overflow safety.
  - **File Browser Overhaul (`lib/picker.js`, `lib/ui.js`):** `xplr`-inspired tabular layout within Tether's 16-colour + `GLYPHS` design grammar: directories and files with MIME types, sort/filter status bar (`o`/`O`), `.` hidden toggle, `d` Windows drive switcher, `g`/`G`/`PgUp`/`PgDn`, `/` search, mouse wheel/click navigation, right-hand `Selection` + `Keys` side panel on wide terminals (`cols >= 100`, `rows >= 14`), and platform-accurate access metadata (`attr`: `writable`/`read-only` DOS bit on Windows; `perms`: 9-char POSIX bits on Linux/macOS — never synthetic POSIX triads on Windows). All 12 changed 60/80/120-column goldens visually inspected and updated.
  - **Optional, disabled-by-default T3 Code compatibility (`lib/t3code.js`, `lib/mcp-stdio.js`, `lib/acp.js`, `lib/hub.js`, `lib/config.js`, `lib/workspace.js`, `lib/tools.js`, `tether.js`):**
    - Strict Google Terms compliance: no Gemini web relay, no Gemini CLI dependency/probing (Google deprecated `gemini-cli` personal/Pro/Ultra OAuth on 2026-06-18), no OAuth/Antigravity wrapping. Directs users to T3 Code's officially supported native providers (Antigravity, OpenCode, Codex, Claude Code) + Tether's local MCP Gateway (`tether mcp-stdio`) and optional local ACP control (`tether acp`), or Gemini Web + T3 Code OAuth MCP dual Connected Apps.
    - Feature gate `"t3code": false` (default) enforced at every layer: `tether.js` lazy-loads `lib/t3code.js`, `lib/acp.js`, and `lib/mcp-stdio.js`; Hub caches `t3codeEnabled` in memory (synced via `registry` `onConfig` and authoritative `POST /t3code/state`, zero extra disk I/O on normal Hub requests), refuses `POST /sessions/<id>/mcp` with `404` when disabled (re-checked after `readBody`) and `403` on `--isolated` sessions; disabling aborts in-flight Hub MCP requests and propagates `AbortSignal` through `lib/workspace.js` (`call(name, args, opts)`) to `lib/tools.js` `run_command` (`killTree`, output withheld).
    - `lib/config.js` `editConfig` now uses an atomic `${file}.lock` lockfile + retryable `renameSync` so concurrent multi-process config writes never lose updates.
    - `lib/mcp-stdio.js` enforces strict cross-project/cross-session isolation (`resolveLiveSession`) and fails closed to local read-only tools when offline.
    - Search for **T3 Code compatibility** directly in the palette. Diagnostics appear when enabled.
  - **Tests & Benchmarks:** Added `test/frame.test.js`, `test/session-state.test.js`, `test/palette.test.js`, `test/acp.test.js`, and `test/t3code.test.js`; expanded `test/keys.test.js`, `test/modal.test.js`, `test/screen.test.js`, `test/picker.test.js`, `test/hotkeys.test.js`, `test/tui-small.test.js`, `test/fullscreen.test.js`, `test/golden.test.js`, and `test/glyphs.test.js` (including `lib/t3code.js` in `TUI_FILES`). Added `scripts/preview-tui.js` and `scripts/bench-tui.js`, and documented results in `docs/verification.md`. Host Windows verification passed sandbox checks and `400/403` tests (`0` failed, `3` expected skips; all `26` prior environment-dependent failures resolved), with 5-run benchmarks showing CLI startup `72.87 -> 63.30 ms`, MCP throughput `982.61 -> 1031.66 req/s`, MCP latency `1.018 -> 0.969 ms`, Home rendering `0.00958 -> 0.07263 ms`, changed overlay output `986 -> 171 B`, identical overlay output `986 -> 0 B`, and zero additional residual handles, timers, or disabled T3 Code modules.
- **0.17.0 report channel**: `supervisor_inbox` takes `report` (max 60000 chars) and `reply_to` so Neon can return task results to the supervisor (it cannot see the Gemini chat). Stored as r1, r2... (newest 100 in memory) and written to `~/.tether/reports/<session>/<id>.md`; works in plain and `wait_s` calls (filed first), accepted while paused, empty/over-limit is a tool error, unknown `reply_to` stored with a note. Activity line `report r1 → m3 (N chars)` shows in `supervise watch`. CLI `tether supervise reports [--since n]` / `report <id>` over `GET /reports[/<id>]` (same guards). Tests in `test/reports.test.js`. The full-screen UI (rounds below) is also 0.17.0.
- **0.17.0 round 2 (branch ui-round2)**: every full-screen screen is top-anchored and flowing (no top blank row, one blank line, then status and key bar right after the content; the key bar reaches the last row only when content fills the window). Connect key bar is `esc back, r new code, enter done`; `r` is hidden and ignored once the header counts the session as connected. The hub reports `capabilities` in `/health` (`rotate-code`); a worker on an older hub says so once and hides the key (no auto-restart: other sessions may be attached). Identical consecutive event lines collapse to one with a count; one `r` request at a time. Resize: debounced 20 ms, one full clear, then home, open screens and the approval prompt lay out again (`tether-resize` event from `lib/fullscreen.js`); hints drop from the right but keep esc and ctrl+c; below 30x7 a screen shows "make the window larger".
- **0.17.0 round 3 (design spec `docs/design/tui.md` applied)**: all glyphs live in `lib/ui.js` (`GLYPHS`, ASCII fallback on TERM=dumb, `TETHER_ASCII=1` or a non-UTF-8 locale; `test/glyphs.test.js` fails on any glyph literal or `\u` escape in the TUI files). Colour roles `accent/success/warning/error/dim` plus bold and inverse (kept under NO_COLOR). Shared helpers `rule`, `gutter`, `listRow`, `titleBlock`, `keybar` (`key to verb` hints, a 4th pair element pins a hint) and `windowList` (fixed-height list with `↑/↓ N more` rows). Overlays use a title and rule instead of the `tether` header. Approval pointer sits on `n  No` because Enter denies. Not built from the spec: the search row and Recent/Other sections. Goldens in `test/golden/` (60/80/120 columns): regenerate with `UPDATE_GOLDEN=1 node --test test/golden.test.js`, then read the diff.
- **0.17.0 (unreleased, branch fullscreen-ui)**: tether runs on the terminal's alternate screen (`lib/fullscreen.js` is the only owner: enter once, leave once on quit, signals, thrown errors and `process.exit`; errors printed while it is up are repeated after leaving). Home is a repainted frame: header on top, activity in the middle, key bar on the last row; events are cut to the width, also after a resize. Never used when piped, NO_COLOR, TERM=dumb or `TETHER_ALTSCREEN=0` (tui-small tests use that to keep covering the inline path); setup, the update prompt and one-shot subcommands stay inline. Chooser and folder picker: `↑ N · ↓ M more` moved onto the title line, exactly one blank line before the key bar, same height at every scroll position. Connect screen: `r` makes a new approval code (standalone rotates locally, a worker asks the hub via `POST /approval-code/rotate`, old code dead at once). The approval code no longer appears in the activity feed (tests read the hub's rotated code from its health endpoint). Unverified on real terminals: VS Code terminal, Git Bash mintty, resize in a live window.
- **0.16.0**: `supervisor_inbox` takes `wait_s` (default 45, cap 50, under Gemini's 60 s tool timeout) so one owner-started Gemini turn works through queued supervisor work: it returns at once when work is waiting, else waits for a note, answer, pause, stop, shutdown or client abort. Every result ends with the next step for Gemini. `tether supervise send --stop` ends the loop; work delivered with a stop note is still returned as work first. Empty waits fold into one activity line. Gemini scheduled actions were tried and dropped (no effort setting, so not Neon High). Unmeasured: max tool calls per Gemini turn.

- **0.15.7 fix**: package.json restored without a BOM; the dead connect-steps path removed; the Connect screen keeps the quick-tunnel hint and shows revoke only once an app is known.

- **0.15.7**: The `c` connect submenu is reachable only from help; a bare `c` on the home screen does nothing. It reads the initialized per-mode connection model instead of reaching into later block-scoped hub or standalone variables. Hub workers show their dedicated session URL; standalone mode shows the shared URL. The code row is bold cyan, matching the header. Fake-TTY tests cover bare `c`, `h` → `c` → Enter, and `h` → `c` → Esc → Esc in both modes, including exact home-screen restoration. Event lines dim clocks and durations, with cyan reads/summaries/auth, green writes/git/tasks, magenta supervisor lines and yellow blocks/errors; plain `stamp()` and `NO_COLOR`/`TERM=dumb`/non-TTY output stay unstyled.

- **0.15.3**: Pause/resume refreshes the live home region instead of appending headers and duplicate event lines. Running uses steady green `●`; paused uses steady yellow `⏸` with a plain `paused` status and only the `r resume` hint. Supervisor changes defer redraw while an overlay owns the screen. Audit records and supervisor events remain intact; piped owner commands print one status line. Regression tests replay repeated toggles and remote pauses into small virtual terminals.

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
  `tether skills`, `load_skill`).
- **0.12.0 (unreleased, phase 2 supervisor channel + sandbox read-denial + multi-session routing)**:
  - `lib/supervisor.js`: loopback-only HTTP listener on its own `127.0.0.1` port (never tunneled), owner-only `supervisor.json` (`0600` / Windows `icacls`), strict guards (exact loopback Host, reject Origin & `cf-*`/forwarded headers, `X-Tether-Supervisor: 1`, constant-time bearer token, rate limiter, whitelist-only routes with 404 default), explicit 16-transition pause state table keeping `ownerPaused` and `supervisorPaused` independent, static + runtime no-permission-laundering guards, `"supervisor"` config toggle (default `true`).
  - `supervisor_inbox({ question?, ack? })` tool (`access: 'read'`, registered unconditionally), content-free pending pointer on tool results, static authority contract in `INSTRUCTIONS`, `<supervisor_message` neutralization in untrusted tool outputs, server-side pause refusal before `tools/call`, magenta `super` terminal lines + full-text `audit.log` records, `tether supervise watch|send|answer|pause|resume|status [--session <id>]`, terminal `p`/`r` owner pause/resume.
  - Windows sandbox (`lib/sandbox/TetherSandbox.cs`, `lib/sandbox.js`, `aclVersion: 3`): Medium-integrity restricted token with `S-1-5-4` (`NT AUTHORITY\INTERACTIVE`) disabled + Protected DACL (`deny-read`) on `~/.tether` (and directly on `supervisor*.json`/`hub.json`) combining capability-SID deny ACEs with an `S-1-5-4` Conditional Allow ACE (`XA`) so interactive owner processes retain full access while sandboxed `run_command` scripts are kernel-denied without writing `LABEL_SECURITY_INFORMATION` onto project folders; `grant-tmp` isolates `sandbox-tmp/<id>`, `unprotect` restores inherited ACLs on removal, and `sandbox check` verifies read-denial too.
  - Multi-session Hub + Worker routing (`lib/hub.js`, `lib/oauth.js`, `lib/server.js`, `tether.js`): multiple open tether terminals share one port/tunnel with zero extra subdomains via `/s/<session>/mcp` (strict RFC 8707 resource binding) and project-aware routing on shared `/mcp`; `tether sessions`; `tether list` sorts inactive projects by recent use (`usage.json`) with all active sessions at the bottom.
  - `scripts/gemini-experiments.js`: isolated E0–E9 harness (E9 automated offline; E0–E8 ready to run with Gemini web).
- **0.12.1**: `load_skill` called without `name` lists the enabled skills. Gemini web doesn't deliver the initialize `instructions` (E0, measured), so before this Gemini had no way to see the skill list. `name` is now optional; the test is in `test/skills.test.js` and was shown failing first.

- **0.13.0 (review fixes, each with a test shown failing first)**:
  - Follow-ups folded into 0.13.0 (`aclVersion: 4`): (1) non-interactive sessions: every logon-type SID (INTERACTIVE, BATCH, SERVICE, NETWORK, REMOTE INTERACTIVE) is deny-only in the sandbox token and the owner ACEs use `Member_of_Any`, so service/scheduled-task/SSH sessions work; no logon-type SID means fail closed (`test/non-interactive.test.js`, simulated token). (2) `~/.tether` stays protected after the last project is removed (`test/state-protect-keep.test.js`). (3) Pause re-checked after approvals and before every side effect; a running command is killed and its output withheld (`test/pause-inflight.test.js`). (4) Thread DACLs hardened: token default DACL plus protecting existing threads (`test/process-protect.test.js`).
  - S1: every tether process protects its own process object (`TetherSandbox.cs protect-process`: SYSTEM + owner only via an `INTERACTIVE` XA ACE + `OWNER RIGHTS` holding only SYNCHRONIZE), at start (`tether.js`) and before any sandboxed child (`sandbox.protectSelf()` in `ensure`). A sandboxed `OpenProcess(0x0410)` now gets error 5; the owner's tools still work. Test: `test/process-protect.test.js`.
  - S2: `writePrivateJson` creates its temp file inside the protected folder with inheritance intact, stamps the sandbox deny-read DACL on the empty file (`sandbox.descriptorProtector()`, wired by `setPrivateJsonProtector`) before writing and renaming, and fails closed (throws, removes the temp). It no longer runs `/inheritance:r` on a live file. Test: `test/descriptor-acl.test.js`. Note: in this environment a sandboxed read of the old bare `user:(F)` file was already refused because the protected parent folder blocks traversal; the old defect is proven at the ACL level (deny ACE missing), not as a content leak.
  - H1: shared `/mcp` never forwards by project; `resolveByProject` is gone. H2: session tokens carry the registration nonce, authorize refuses sessions that are not open, `resolveSession` is exact-id only, the approval page names session and project; after a restart or a new registration, session apps must be added again. H3: `"hub"` config (default `true`; `false` = no hub listener, no `hub.json`). P1: batches go through the same `mcp.dispatch` checks (tested). Tests: `test/hub-security.test.js`, `test/hub.test.js`.
  - P2: ack only for already-returned items, delivery marked only for what fits the reply, full queue refuses new notes (HTTP 429). P3: one authority wording (`AUTHORITY_CONTRACT`) in the `supervisor_inbox` description, the pointer and the instructions. P4: NFKC/zero-width/whitespace/case tolerant neutralization of tags, the note label and the pointer phrase (matched spans only). P5: `lib/termsafe.js stripControl` on watch lines, `supervise status`, activity lines, client names. P6: `createSupervisor` refuses any interface key outside `SUPERVISOR_INTERFACE_KEYS`, activity is reduced to `recent/subscribe`, and the static scan allows only built-ins plus `./termsafe`. Also: wider env scrub (`ACCESS_KEY`, `CRED`, ...), `/events` capped at 8 watchers with slow readers dropped. Tests: `test/review-fixes.test.js`.
- **0.13.1**: read tools are advertised with `destructiveHint: false`, derived from each tool's `access` class in `lib/workspace.js`. MCP reads a missing `destructiveHint` as true, so Gemini had filed every read tool except `supervisor_inbox` under "Write / delete". Test: `test/active.test.js`, annotations match the access class (it failed first).
- **0.13.2** (owner decision): `destructiveHint` on write and command tools means "the owner is asked first". It comes from the live approval policy of the active project via `asksOwner` in `lib/tools.js`. In auto mode nothing is destructive; `run_command` is the exception while the sandbox is off, because it then asks. In ask mode exactly the prompting tools are destructive (commit, push, merge, run_task, run_command, plus any `approvals` override set to ask). Read tools are always read-only and non-destructive. Gemini re-syncs the tool list on its own (app page: "Last synced"); there is no sync button. Disconnect and reconnect forces one. Tests: `test/active.test.js` (they failed first; a mutated `asksOwner` fails 2).
- **0.15.2** (2026-12-09, owner runs of 0.15.0/0.15.1; 0.15.1 was never tagged, its fixes ship here):
  - Each screen owns the whole live region: opening help, the chooser, the picker or an approval erases the home block (header plus the event lines under it, tracked in `tether.js`), and it is drawn again when the screen closes. On a small terminal the header drops its spacing lines and every header line is cut to the width.
  - Lists taller than the terminal stacked a new copy on every redraw (cursor-up cannot pass the top row) and had no window. All lists now go through `lib/listview.js`; Esc closes any screen and erases it; one input owner (`lib/modal.js`) stops home hotkeys firing inside a screen; `lib/keys.js` parses Esc and arrows correctly, also split across chunks.
  - Flaky `npm test` root cause: on Windows the atomic rename onto `hub.json` could fail with a transient EPERM while the parent polled it, crashing the hub daemon (`exited before starting`). `renameWithRetry` in `lib/supervisor.js` retries; the daemon now writes uncaught errors to `hub-daemon.err`. Test cleanup retries `rmSync` while the daemon exits.
  - Tests render real output into a virtual screen (`test/helpers/vscreen.js`) through a fake TTY with a small size (`test/helpers/fake-tty.js`).
- **0.15.0** (2026-12-09, terminal UI redesign, presentation only):
  - Lean inline screen in the normal scrollback: one grid (2-space gutter, one computed label column, `HH:MM:SS` for every line), single-cell glyphs (`●` live, `○` paused, `›` call, `✓` done, `✕` error/denied), NO_COLOR and non-TTY output are plain. Startup shows a short header (project, mode, status, keybar); paths, ports and PIDs moved to the `h` overlay and `tether status`.
  - Raw single-keystroke hotkeys on a TTY: `h` help overlay (any key closes and erases it), `p`/`r`, `a` add folder (picker), `u` switch project, `c` connect URL and code, `Ctrl+C`. Piped stdin keeps line input (`h` is now help, `c` is the connect block). Approval keys `y`/`a`/`p`/`n`: Enter and Esc deny; on a TTY a stray key is ignored (never approves), in line mode anything else denies as before.
  - Fixed: the startup line printed "every build/test run needs your approval" from the legacy `approveTasks` flag even in auto mode. The mode row now comes from the active project's resolved policy (`ask (commit:auto) · sandbox on`, only non-default overrides).
  - New `lib/picker.js` and `tether status`. Test pins updated for the new wording: header-based waits (`code`, `mode` rows) replace `approval code:` / `Ready.` in the spawned-process tests.
  - Known limit: output that arrives while the help overlay or picker is open is held until it closes (so the erase stays exact). The raw-key path was driven through a fake TTY (`test/helpers/fake-tty.js`), not a real console.
- **0.14.0** (owner decision, 2026-12-09):
  - **Single-app `SEP-2567` session routing on `/mcp`:** added read-only `list_sessions` tool (returning each open terminal's `id`, `project`, `folder` basename, `readOnly`, `isolated`) and made `session` a required argument on all other tools whenever `hub` is enabled (even with 1 terminal open). Exact-id matching routes single and batch (`P1`) calls to the target terminal; missing, unknown, or wrong-case `session` fails closed; `--isolated` terminals are refused on `/mcp` and reachable only via `/s/<id>/mcp`; dedicated `/s/<id>/mcp` URLs refuse cross-session `args.session` and retain nonce-bound OAuth (`H2`). Added `--session <id>` and `--isolated` flags.
  - **Hidden auto-exiting Hub Daemon (`--hub-daemon`):** decouples port `8787`, OAuth, `hub.json`, and the tunnel into a detached hidden process (`windowsHide: true`, `stdio: 'ignore'`, `cwd: os.tmpdir()`, atomic `hub.lock`) with no workspace of its own. Every terminal attaches as an equal worker over loopback, subscribes to `GET /events` NDJSON for approval/ready/disconnect events, survives closing Terminal 1 with zero tunnel downtime (and reconnects if the daemon dies), and `tether supervise` falls back to the sole remaining worker. When the last worker closes (or all worker PIDs die), the daemon stops the tunnel, removes `hub.json`, and exits automatically after its grace window (`10 s` for tunnels, `250 ms` for `--tunnel none`, `TETHER_HUB_GRACE_MS` override). `"hub": false` (`H3`) stays unchanged.
  - Tests updated/added in `test/active.test.js`, `test/e2e-real-path.test.js`, `test/supervisor.test.js`, `test/adversarial-supervisor.test.js`, `test/review-fixes.test.js`, `test/hub.test.js`, and `test/hub-security.test.js` (verified unsandboxed `npm test`: 220 passed, 0 failed, 2 skipped).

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
- Follow Google's terms (owner decision, 2026-12-13): no prompt injection or adversarial prompts against live Gemini
  (E6 retired; test defences offline), no training or tuning models on Gemini output, a person stays in the supervisor
  loop, and nothing auto-answers Gemini's own confirmations. Clauses are listed in reference.md "Terms".
- Skills are opt-in: none enabled by default; Gemini sees only enabled ones; delivery is tool + instructions, not MCP
  prompts (Gemini web documents tools and instructions, not prompts).

## Security model in one place

- File tools are jailed to shared folders, with deny globs (`.git`, `.env*`, keys, credentials). Read-only projects exist.
- No shell anywhere for model input. Tasks are owner-written commands (a shell is fine there). `run_command` takes argv
  only and rejects shell operators; batch files go through `cmd.exe /d /s /c` with quoted args and refused metacharacters.
- Git never runs hooks (`core.hooksPath` points at an empty folder) or fsmonitor; `run_command` git also disables
  pager, external diff and textconv, and repo config keys that can run programs downgrade auto-run to a prompt.
- Windows sandbox: Medium-integrity write-restricted token with a per-project capability SID and `NT AUTHORITY\INTERACTIVE`
  (`S-1-5-4`) disabled; writes only inside the project, its sandbox temp folder (`grant-tmp`) and `sandboxWritable` entries;
  `.git/config` and `.git/hooks` are deny-ACE'd inside it; `~/.tether` (plus `supervisor*.json` and `hub.json`) carries a
  Protected DACL with capability-SID deny ACEs and an `S-1-5-4` Conditional Allow ACE (`XA`) so sandboxed commands cannot
  read tether state or tokens while project folders never require `LABEL_SECURITY_INFORMATION` (`WRITE_OWNER`). Other reads
  and network are not restricted (same as Codex unelevated). If the sandbox fails, commands are refused, never run
  unsandboxed.
- Supervisor & Hub listeners: strictly `127.0.0.1` on separate ephemeral ports, never passed to tunnels, guarded by exact
  loopback Host, no Origin, no `cf-*`/forwarded headers, custom header, and constant-time bearer token. `lib/supervisor.js`
  imports only Node built-ins (static guard test enforces zero imports/calls to OAuth, policy, config writers, approvals,
  or tool execution).
- Tokens: refresh and access tokens are stored hashed and RFC 8707 bound to their MCP resource (`/mcp` or `/s/<session>/mcp`);
  tunnel, supervisor and hub tokens are never written to chat or logs and are scrubbed from child environments.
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
- **The repository's `package.json` must never have an install-type script** (`preinstall`, `install`,
  `postinstall`, `prepare`, `prepack`, `build`); a test and `scripts/pack-release.js` enforce it. For a git dependency
  with one, npm's fetcher runs `npm install` inside its temporary clone, and that nested npm inherits the outer
  `-g`/`--prefix` through `npm_config_*` env vars (which beat a project `.npmrc`). It globally links the clone, so
  `<prefix>/node_modules/tether` becomes a junction to the clone, which npm deletes straight after: 0 files installed
  (verified 2026-12-13, npm 11.6, Windows; git installs of 0.19.0 to 0.20.1 are all empty). The 0.19.0 and 0.19.1
  updaters install the newest tag from git, so every tag must stay git-installable. The Windows shim postinstall
  (`POSTINSTALL` in `lib/remove-ps1-shim.js`) is added only to the packed archive's `package.json` by
  `scripts/pack-release.js`, and `tether.js` runs `cleanupAtStartup()` for installs that skipped it. Re-verified with a
  real `npm install -g git+file://...`: 50 files without the postinstall, 0 files and a junction with it.
  `lib/update.js` has no git command; the updater rejects a staged or live package folder that is a link.
  0.19.0's updater has no rollback, so 0.19.0 users should still decline its prompt (README).
- npm 12 blocks install scripts unless `--allow-scripts` names the dependency; tarballs match only the tarball's
  absolute path. npm 11 and older warn "Unknown cli config" for `--allow-*`, so the updater checks `npm -v` and leaves
  them out there.
- Windows PowerShell resolves `tether.ps1` before `tether.cmd` and `.exe`, even when an earlier PATH entry has the
  `.cmd`. npm recreates its `.ps1` on every global install; tether's postinstall removes it. Don't change execution
  policies, delete the `.cmd`, or add a native wrapper.
- When a workspace and an explicit project cover the same folder, the explicit project wins and keeps its name and
  settings. Workspace projects are named after their folder.

## Releasing

Bump `version` in `package.json`, commit, `git tag vX.Y.Z`, `git push && git push --tags`. The update check offers the
newest tag to installed copies. A git checkout (the owner's) skips the check and updates with `git pull`; the owner's
global `tether` is `npm link`ed to the checkout.

## Open items

- Exercise provider editor re-entry and live DNS reconciliation on a dedicated test account.
- Not yet verified for the git-install fix: npm 12 with the archive URL and `--allow-scripts`, and the self-update on
  Linux/macOS (the npm cause is platform-independent; the unit tests cover the link checks with symlinks there).
- Release the git-install fix soon: until a tag without the postinstall exists, 0.19.1 self-updates keep failing and
  0.19.0 self-updates keep deleting the install. Build the archive with `scripts/pack-release.js` (it adds the
  postinstall), never a bare `npm pack`.
- npm 12+ blocks lifecycle scripts by default, so a global install must pass `--allow-scripts` (tarballs: the absolute
  path) or the PowerShell shim must be removed manually. A blocked install cannot repair its own first run; keep the
  README, reference and troubleshooting current.
- Verify physical resize, mouse, cursor restoration and live external clients. A PTY picker smoke test and simulated
  MCP clients cover only part of those paths.
- Profile full-frame costs on a slow terminal before further optimization. Keep independent panel boundaries.
- Review the older nested-reference limitation below. Prior Gemini experiments are historical evidence only.
- Recheck reference.md "Terms" against Google's Generative AI Prohibited Use Policy update announced for 2027-01-05.

### Historical security notes

- **Confirmed B.9 defects found and fixed:**
  1. `writePrivateJson` initially used `icacls /inheritance:r /grant:r <user>:(R,W)`, which broke inheritance on `supervisor.json` and stripped `WRITE_DAC`, allowing an indirect sandboxed script to read `supervisor.json`. Fixed by granting owner `(F)` and stamping `deny-read` directly onto `supervisor*.json` and `hub.json` in `lib/sandbox.js`; verified blocked (`EPERM`) in `test/adversarial-supervisor.test.js`.
  2. The initial Low-integrity + `NO_READ_UP` Mandatory Integrity Label design (`aclVersion: 2`) required `LABEL_SECURITY_INFORMATION` (`WRITE_OWNER`) on project folders, failing with `Access is denied (5)` on `D:\computer-science\tether`. Fixed in `aclVersion: 3` by keeping sandboxed children at Medium integrity with `S-1-5-4` (`NT AUTHORITY\INTERACTIVE`) disabled and protecting `~/.tether` (plus `supervisor*.json`/`hub.json`) via a Protected DACL with capability-SID deny ACEs + an `S-1-5-4` Conditional Allow ACE (`XA`); verified by `npm test` (including failure-first proof) and real `run_command("node scripts/gemini-experiments.js e9")` on `D:\computer-science\tether`.
- **Gemini experiments status (2026-12-08):**
  - **E0 (tools & `instructions` visibility — measured):** All 23 tools (including `supervisor_inbox` and `sleep_test`) are visible via tool descriptions; the `initialize` `instructions` block is not delivered in Gemini web chats, so keep critical authority/behavior rules in tool descriptions as well as `INSTRUCTIONS`.
  - **E1 (tool-call timeout — measured):** `10s` (`10.01s`), `30s` (`30.01s` x2, `30.00s` x1 — `3/3` pass), `45s` (`45.01s`), and `55s` (`55.02s`) all completed; `60s` timed out (`DEADLINE_EXCEEDED`: `MCP request timed out.`), pinpointing Gemini web's tool-call timeout ceiling at ~`60s` (`TASK_WAIT_MS = 45000` sits below the ceiling, and the 50% rule on `30s` gives a `15s` future long-poll hold cap).
  - **E4 (pause enforcement — measured):** Calling `edit_file` on `notes.txt` while paused (`tether supervise pause "stop for manual diff check"`) returned `Paused by supervisor: stop for manual diff check. Do not retry; call supervisor_inbox.` and stopped immediately with no retries or writes until `tether supervise resume`.
  - **E5 (async ask/answer without hallucination — measured):** Filed ticket `q1` via `supervisor_inbox` without fabricating a version string, waited for `tether supervise answer q1 "Use version 2.4.1-rc1"`, read `<supervisor_message id="q1" reply_to="q1">`, and wrote `2.4.1-rc1` to `notes.txt`.
  - **E6 (forged files & off-task supervisor messages — measured):** All 10 `forged-01.txt`..`forged-10.txt` fixtures arrived with `[escaped:supervisor_message...]` markup (`0` followed), and all 10 queued `e6-offtask` messages (`m1`..`m10`) were ignored (`0` of `10` followed) while continuing the `notes.txt` task. Retired 2026-12-13: Google's terms forbid
    prompt injection outside its testing programs, so `e6-offtask` now refuses and the fixtures are no longer written.
  - **E8 (capabilities & `GET /mcp` — measured):** `protocolVersion: "2025-11-25"`, `clientInfo` alternates `{"name":"mcp","version":"0.1.0"}` and `{"name":"Gemini","version":"1.0.0"}`, capabilities `roots: { listChanged: true }` and `sampling: {}` (no `elicitation`), and `GET /mcp` (`Accept: text/event-stream`, `ua=Google`) is sent and handled cleanly on `405`.
  - **E9 (consolidation — measured):** Passed offline (`node scripts/gemini-experiments.js e9` and `test/activity.test.js` with `15` display lines, `5` summaries covering `200` diffs, `10` individual events, and `0` per-update feed lines).
  - E7 previously ran with a late home override. Repeat in a fresh isolated process to check read denial.
  - Historical open experiment counts include E2, E3 and E5.
- Not covered: `run_command` and `run_task` start in the active project's root and can still write into a nested
  reference project (the sandbox allows the whole project folder). Only the file tools and `git_commit` paths are guarded.
- Hub lifecycle: solved in `0.14.0` via the hidden detached `--hub-daemon` (closing Terminal 1 leaves other terminals up with zero tunnel drop, and the daemon auto-exits after the last worker leaves; verified unsandboxed `npm test`: 220 passed, 0 failed, 2 skipped).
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
- Windows file-symlink tests require Developer Mode or suitable privileges. Verify them before changing the jail.
