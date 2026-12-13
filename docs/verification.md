# Release verification, 0.21.0

## Completed in-environment verification (2026-12-13)

- [M] **Broad non-spawning unit, UI, font, notification/mouse, golden, CLI, server, skills, and efficiency/usage sweep** (33 test files, 272 tests): **270 passed, 0 failed, 2 expected Windows file-symlink skips** (`13.76s`).
- [M] **Workspace schema & isolation regression verification** (`test/workspace.test.js`): **8/8 non-spawning tests passed**, plus `2` child-process task tests (`workspace.test.js:126,141`) hitting Restricted Token `spawn EPERM` pending host verification. Confirmed `load_skill` wording, `read_file(path)` / `read_file(files)` mutual exclusion, empty-batch rejection, per-item jail/deny isolation, Gemini-compatible schema (no `oneOf`/`anyOf`), and preserved `required` schemas on `write_file`/`delete_file`/`task_status`.
- [M] **Production preview matrix (`scripts/preview-tui.js`)**:
  - Plain (`--all --matrix --verify`): **639/639 renders passed** (`71` states × `9` sizes `30x7` through `200x48`, `13.4s`, zero width/height overflows).
  - ANSI color (`--all --matrix --verify --color`): **639/639 renders passed** (`13.4s`, zero overflows).
  - Verified rendered 120×18 frames for `picker`, `picker-continue`, `picker-disabled`, `picker-overflow`, `picker-unsaved`, `setup-folders`, `setup-continue`, `font-install`, `palette-notice`, and `palette-usage-output`.
- [M] **Single-worker runtime benchmark (`node scripts/bench-tui.js --worker .`)**: `moduleLoadMs: 28.49 ms`, `renderPerFrameMs: 0.0700 ms`, `warmUs: 4.70 us`, `diffRedrawBytes: 61 B`, `noopRedrawBytes: 0 B`, `mcpLatencyMs: 1.14 ms`, `mcpThroughputRps: 877.7 req/s`, `idleHandleDelta: 0`, `idleTimerDelta: 0`, `idleCpuMs: 0`, `rssBytes: 80.66 MB`.
- [M] **Runtime package inventory (`lib/update.js` `REQUIRED_RUNTIME_FILES`, `scripts/pack-release.js`, `scripts/verify-release.js`)**: Updated to include `lib/fonts.js`, `lib/output.js`, `lib/usage.js`, and `lib/notify.js` (48 runtime files + 5 package metadata/doc files = 53 canonical archive entries). `scripts/verify-release.js` extended to verify installed batched `read_file`/`edit_file`, `if_rev`, `outline`, `summarizeExecution`, `task_status` output retrieval, `tether usage --json`, Settings Commands classification, isolated font detection, and notification scope isolation.

## Pending standalone host verification (outside Restricted Token sandbox)

The following operations spawn child `node`, `git`, `npm`, or sandbox launcher processes blocked by the Restricted Token sandbox (`spawn EPERM`) and must complete on the Windows host before tagging/publishing `v0.21.0`:

- [U] Full `npm.cmd test` (including `test/active.test.js`, `test/tools.test.js`, `test/hub.test.js`, `test/hub-security.test.js`, `test/workspace.test.js` task runs, `test/process-protect.test.js`, `test/non-interactive.test.js`, `test/tui-small.test.js`, `test/hotkeys.test.js`, `test/header-bug.test.js`).
- [U] `node tether.js sandbox check`.
- [U] 5-run alternating MCP efficiency benchmark (`node scripts/bench-mcp.js --base d6f2f12 --runs 5 --json-out ...`) establishing measured before/after requests, payload bytes, estimated payload tokens, schema overhead, and latency against published `v0.20.1` (`d6f2f12`).
- [U] 5-run alternating TUI/runtime benchmark (`node scripts/bench-tui.js --compare d6f2f12`).
- [U] Canonical archive packing (`node scripts/pack-release.js`), checksum verification, and installed-artifact + rollback verification (`node scripts/verify-release.js`).

---

# Release verification, 0.20.0

## Merged results

[M] Windows with Node 26.8.1 after integrating b3e6fce. The full suite ran 472 tests
in 67.21 seconds with 469 passes, zero failures and three skips. Sandbox verification
and the color preview matrix passed. The owner approved the visual review.
The 49-file release archive adds `lib/multiselect.js` to the earlier inventory below.

## Pre-merge host results

[M] Owner-provided Windows 10.0.26300.10251 host transcript, 2026-12-13.
`npm.cmd test` completed 459 tests in 66.44 seconds with 456 passes, zero failures
and three skips (Windows SIGTERM and two file-symlink tests). The separate
`node tether.js sandbox check` passed, including write isolation, protected reads,
private temporary storage and child exit status. The non-interactive token and
process protection tests also passed.

## Earlier restricted agent runs

[M] On Windows with Node 26.8.1 and npm 12.2.0, npm test took 61.68 seconds.
459 tests, 431 passed, 25 failed, 3 skipped. All 117 tests in the requested focused
command passed. Syntax checks covered 50 modified or new JavaScript files. git diff --check passed.
The profile path was inaccessible in this sandbox. HOME and USERPROFILE pointed to
TEMP and TETHER_HOME to a fresh temporary path for these runs.

[M] Two runs from an archive of 37c4575 used the same profile isolation. The first
ran active, non-interactive, process-protect, sandbox and workspace (34/49 passed).
The second ran adversarial-supervisor, descriptor-acl, e2e-real-path, hub,
state-protect-keep, supervisor, tools and pause-inflight (42/52 passed).
All 25 candidate failures had matching baseline test names. Failures included ACL,
protected-process, Git, Hub startup, command cancellation and supervisor paths.
Sandbox check passed the owner-read probe and failed to launch the restricted child
at CreateRestrictedToken with error 87. The historical CSPRNG and proc=ERR5 symptoms
were not established here. [I] Shared failures suggest host constraints or existing
defects. The owner host run above reproduced none of those failures.

## Pre-merge package checks

[M] The two candidate archives were identical, 236533 bytes each. The local
v0.19.1 tag repack was 263694 bytes. SHA-256 for the candidate is
`18747071012e3cb867907aec5feba50c891f9abb5ee7cceb4492996c2e0f8a09`.
These bytes are for review only. Build again from the eventual release commit.

[M] npm 11.6.2 and 12.2.0 installed, reinstalled and removed the same archive in
isolated prefixes including spaces and Unicode. Verified enabled and disabled
lifecycle behavior, version flags, help, Windows launcher presence and a loopback
HTTP redirect. The README local command reported 0.20.0. npm 12 also warned about
script coverage when invoked in the archive directory. The generated ps1 was absent
and both launchers worked. Keep the explicit source authorization and use tether.cmd
when hooks are blocked. No global policy changes were made.

[M] npm 12 installed over local tag repacks of 0.17.0, 0.18.0, 0.19.0 and 0.19.1
initially installed with scripts disabled. Each reported 0.20.0 after migration.
Real same-version updater replacement and rollback passed with local download
fixtures. The failure probe removed screen.js and the command launcher after npm
replacement and verified both were restored. This does not establish recovery after
a power loss or failed process restart. GitHub delivery, live provider operations,
npm 10, other Node versions, Restricted and AllSigned policy hosts, npm link and
cross-platform installs remain unverified.

<details><summary>Validated package inventory</summary>

~~~text
package/LICENSE
package/NOTICE
package/lib/sandbox/TetherSandbox.cs
package/lib/activity.js
package/lib/banner.js
package/lib/cimd.js
package/lib/commands.js
package/lib/config.js
package/lib/detect.js
package/lib/discovery.js
package/lib/file-icons.js
package/lib/format.js
package/lib/frame.js
package/lib/fullscreen.js
package/lib/hub.js
package/lib/jail.js
package/lib/keys.js
package/lib/listview.js
package/lib/mcp.js
package/lib/migrate.js
package/lib/modal.js
package/lib/notify.js
package/lib/oauth.js
package/lib/palette.js
package/lib/picker.js
package/lib/policy.js
package/lib/projects.js
package/lib/prompt.js
package/lib/remove-ps1-shim.js
package/lib/sandbox.js
package/lib/screen.js
package/lib/server.js
package/lib/session-state.js
package/lib/setup-draft.js
package/lib/setup.js
package/lib/skills.js
package/lib/supervisor.js
package/lib/termsafe.js
package/tether.js
package/lib/tools.js
package/lib/tunnel.js
package/lib/ui.js
package/lib/update.js
package/lib/workspace.js
package/package.json
package/tether.config.example.json
package/README.md
package/docs/reference.md
~~~

</details>

## Interface

[M] 61 [production frames](design/preview-0.20.md) and 53 views at nine sizes
passed geometry checks in plain, color, NO_COLOR and ASCII runs. A Windows PTY
ran createFullscreen with production fixtures at 72 by 16 through Home, Settings,
File Browser, sharing, setup, Skills, cancellation and Home. After entry and before
exit, 15 transitions emitted 15 synchronized starts and ends, zero full clears,
alternate screen exits or cursor shows. Immediately repeating each frame wrote
nothing. This measured writes, without physical flicker, mouse or font inspection.

Drafts restart cleanly after process exit. Resume Setup dismisses cancellation.
Finish Setup commits local configuration before app approval. Leaving Connect after
that point does not undo sharing. Same-process return to every provider editor and
live credential and DNS reconciliation still require verification. No live Cloudflare
resources were created or removed for these tests.

See [five-run measurements](benchmark-0.20.md) for the remaining differential CPU
and browser rendering costs. To repeat the checks from a host terminal, use a new
empty directory for the archive.

~~~powershell
npm.cmd test
node tether.js sandbox check
node scripts/preview-tui.js --all --matrix --verify --color
node scripts/bench-tui.js --compare-head
$out = Join-Path $env:TEMP ("tether-rc-" + [guid]::NewGuid())
node scripts/pack-release.js "$out"
node scripts/verify-release.js "$out"
~~~

# Tether Verification & Benchmarks (0.19.0)

## Host Windows Verification (2026-12-12)

- **Sandbox check:** Passed all checks (`tether sandbox check`).
- **Full test suite:** `403` tests run — **`400` passed, `0` failed, `3` expected skips** (Windows symlink/privilege skips). All `26` previous environment-dependent failures resolved.
- **Full test suite after the PowerShell shim change (2026-12-13):** `412` tests run — **`409` passed, `0` failed, `3` expected skips** (Windows symlink/privilege skips).
- **Five-run comparative benchmarks:** Completed across CLI startup, MCP throughput/latency, Home rendering, differential redraws, idle handles/timers, and disabled T3 Code state:
  - **CLI startup:** `72.87 ms` → `63.30 ms`
  - **MCP throughput:** `982.61 req/s` → `1031.66 req/s`
  - **MCP latency:** `1.018 ms` → `0.969 ms`
  - **Home rendering:** `0.00958 ms` → `0.07263 ms`
  - **Changed overlay output:** `986 B` → `171 B`
  - **Identical overlay output:** `986 B` → `0 B`
  - **Resource / feature-gate overhead:** `0` additional residual handles or timers; `0` T3 Code modules loaded when disabled.

## Reproducible Verification & Preview Commands

```powershell
# Full test suite
npm test

# Responsive preview & cell-geometry verification (plain & colored)
node scripts/preview-tui.js --matrix --all --verify
node scripts/preview-tui.js --screen chooser --size 135x18 --color --verify
node scripts/preview-tui.js --screen update --size 135x18 --color --verify
node scripts/preview-tui.js --all --size 135x18 --color --verify

# 5-iteration alternating comparative benchmark (host terminal)
node scripts/bench-tui.js --compare-head
```

## Windows PowerShell Launcher Verification (2026-12-13)

Environment: Windows, Node 26.8.1, npm 12.2.0, Windows PowerShell 5.1.26100.10248. Before the fix, an installed
`tether` failed with `File ...\tether.ps1 cannot be loaded because running scripts is disabled on this system.`

- `npm pack` produced `tether-0.18.0.tgz`. Installing it with `npm install -g --prefix <isolated> --allow-scripts=file:<absolute tgz>`
  linked `tether`, `tether.cmd` and `tether.ps1`; the postinstall removed only `tether.ps1`.
- `Get-Command tether` under `-ExecutionPolicy Restricted` and `-ExecutionPolicy AllSigned` resolved `<prefix>\tether.cmd`;
  `tether help` exited 0 and an unknown command exited 2, matching `node tether.js`.
- Arguments and Unicode survive the `.cmd` shim: `café-日本 two words`, `üñî`, and `tether add "...\proj café-日本"` reached
  the CLI and config unchanged.
- Reinstalling recreated `tether.ps1` and the postinstall removed it again. Upgrading 0.18.0 to 0.18.1 reported 0.18.1
  with no `.ps1`. Uninstalling removed `tether`, `tether.cmd` and the package, leaving only an empty `node_modules`.
- A prefix containing a space and Unicode (`prefix ünïcode space`) installed, ran under Restricted and uninstalled cleanly.
- `npm link` (npm 11) from the extracted tarball into an isolated prefix created the link and removed `tether.ps1`;
  Restricted PowerShell resolved `tether.cmd`, and unlink left the prefix clean.
- A local install with `npm_config_prefix` pointing at a global prefix left that prefix's `tether.ps1` untouched; a
  global install into the same prefix removed it.
- npm 12 without `--allow-scripts` warned that the postinstall was blocked and left `tether.ps1`; Restricted PowerShell
  still failed. Running `node <prefix>\node_modules\tether\scripts\remove-ps1-shim.js` removed it, after which Restricted
  PowerShell resolved `tether.cmd` and ran. Deleting the shim inside the same failed session also took effect at once;
  no new terminal was needed.
- npm 12 matching: `--allow-scripts=tether`, a relative tarball path, and `file:<relative>` did not allow the script; the
  absolute tarball path and `file:<absolute>` did. `github:Asterobel/tether` matches every tag of the repository (the
  git matcher compares host/repo and ignores the tag); this was exercised with a tagged local git spec. npm 9.9.4,
  10.9.4 and 11.6.2 ran the postinstall with the same flag.
- Unit coverage: `test/install-shim.test.js` (only npm's shim removed, foreign and local `.ps1` kept, idempotent,
  non-Windows no-op, a local install leaves the global prefix alone, npm-link repair, manual repair derives the
  prefix) and the self-update command assertion in `test/update.test.js`.
- `test/screen.test.js` needed two test-only fixes before the full suite could finish: the color tokenizer used `\b`
  (a zero-width word boundary) where it meant backspace (`\x08`), and `cellWidth` is exported by `lib/frame`, not
  `lib/ui`.

