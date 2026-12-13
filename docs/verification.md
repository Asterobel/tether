# Release verification, 0.21.0

## Candidate measurements, 2026-12-13

Five alternating runs against v0.20.1 (`d6f2f12`) on Windows with Node 26.8.1 measured
47 → 21 MCP requests (−55.3%) and 45 → 19 tool calls (−57.8%). Total serialized payload fell
from 100,836 to 39,033 bytes (−61.3%), including initialization, tool discovery and a retained
output lookup. Estimated payload tokens fell from 26,536 to 10,272 using bytes / 3.8.
These scripted results do not measure Gemini adoption, provider billing, hidden reasoning or quota.

The MCP comparison used clean candidate `708c0fe`. All workload checks passed on both sides.
Request bytes fell from 6,881 to 3,996 (−41.9%), response bytes from 93,955 to 35,037 (−62.7%).
The same 23 tools required 18,964 → 17,806 bytes for tools/list (−6.1%). Instructions used
1,838 → 1,120 bytes (−39.1%). Median summed handler time fell from 1,311.80 ms
(1,296.19–1,360.74) to 1,177.49 ms (1,175.47–1,247.46), down 10.2%.

The harness assigns 45 logical operations per side. It does not trace internal filesystem operations.
The rows below exclude the two startup requests included in the totals. Each side reuses the
first read and the original passing test response. Only the candidate needs another request
for test case 213. Test logs are synthetic. Git review checks the summary, branch and commit,
not full patch equivalence. Latency excludes network and human confirmation time.

| Workload | Calls | Bytes | Estimated tokens | Median ms |
| --- | ---: | ---: | ---: | ---: |
| 1. Read 6 source files | 6 → 1 | 9150 → 8245 | 2408 → 2170 | 4.68 → 5.15 |
| 2. Read 4 targeted ranges | 4 → 1 | 3077 → 2540 | 810 → 669 | 2.82 → 3.04 |
| 3. Multi-file bug investigation | 5 → 2 | 5247 → 1710 | 1381 → 450 | 78.58 → 41.79 |
| 4. Apply 4 edits across 3 files | 4 → 1 | 1337 → 763 | 352 → 201 | 7.17 → 11.4 |
| 5. Re-read unchanged + 1-line changed file | 2 → 1 | 5898 → 626 | 1553 → 165 | 1.79 → 1.43 |
| 6. Search 4 symbols across repo | 4 → 1 | 1373 → 450 | 362 → 119 | 149.96 → 38.76 |
| 7. List 4 directories | 4 → 1 | 1151 → 509 | 303 → 134 | 1.84 → 2 |
| 8. Review Git state (status/diff/branches/log) | 4 → 1 | 2653 → 624 | 699 → 165 | 163.48 → 161.88 |
| 9. Run passing 486-test suite | 1 → 1 | 34401 → 505 | 9053 → 133 | 384.57 → 388.9 |
| 10. Run failing 201-test suite | 1 → 1 | 8520 → 559 | 2243 → 148 | 382.19 → 386.54 |
| 11. Inspect specific line in retained output | 0 → 1 | 0 → 413 | 0 → 109 | 0 → 0.16 |
| 12. Resume interrupted task | 6 → 3 | 5489 → 1388 | 1445 → 366 | 104.95 → 104.56 |
| 13. Single-op baseline (read + search + edit + list_dir) | 4 → 4 | 1385 → 1422 | 365 → 375 | 35.02 → 37.35 |

The ordinary workload added 37 bytes (+2.7%). Its latency change was inside baseline variation.
Four related edits took 4.23 ms longer locally. The batch validates revisions and paths again
before writing and keeps rollback information. Removing those checks would weaken consistency.
Rollback is best effort and cannot guarantee atomicity across files.

## Runtime

Five alternating runs compared `d6f2f12` with clean `9547b35` (same runtime as `708c0fe`).
Values show minimum / median / maximum. Treat gaps within the larger of 5% or the baseline
range as inconclusive. RSS includes the Node runtime. Idle samples cover the benchmark window only.

| Metric | Baseline | Candidate | Median change |
| --- | ---: | ---: | ---: |
| warmUs | 3.0885 / 3.1448 / 3.2815 | 3.051 / 3.1981 / 4.5353 | 1.7% |
| browserUs | 83.3915 / 83.955 / 93.331 | 89.1025 / 90.85 / 100.093 | 8.2% |
| moduleLoadMs | 27.5435 / 28.7977 / 29.4791 | 27.3582 / 27.8356 / 29.7192 | -3.3% |
| renderPerFrameMs | 0.0536 / 0.056 / 0.0582 | 0.0543 / 0.0564 / 0.0573 | 0.8% |
| fullRedrawBytes | 3019 / 3019 / 3019 | 3019 / 3019 / 3019 | 0.0% |
| diffRedrawBytes | 45 / 45 / 45 | 45 / 45 / 45 | 0.0% |
| noopRedrawBytes | 0 / 0 / 0 | 0 / 0 / 0 | unchanged |
| idleHandleDelta | 0 / 0 / 0 | 0 / 0 / 0 | unchanged |
| idleTimerDelta | 0 / 0 / 0 | 0 / 0 / 0 | unchanged |
| mcpLatencyMs | 1.0761 / 1.1085 / 1.1573 | 1.0213 / 1.0511 / 1.1337 | -5.2% |
| mcpThroughputRps | 864.0653 / 902.1102 / 929.2868 | 882.1034 / 951.3589 / 979.1807 | 5.5% |
| idleCpuMs | 0 / 0 / 0 | 0 / 0 / 0 | unchanged |
| rssBytes | 78913536 / 79560704 / 79663104 | 79392768 / 79958016 / 80359424 | 0.5% |
| helpMs | 84.7533 / 89.5878 / 105.687 | 89.8788 / 92.4383 / 93.4788 | 3.2% |

## Verification gates

The seven affected suites passed 91/91 with an isolated Windows profile. Plain and ANSI
production previews each passed 639/639 (71 states across nine sizes). Trial packaging
included 53 entries and installed verification passed, including replacement and induced rollback.

Before the final 16-case access matrix, the full npm run had 474 passes, 25 failures and 3 skips out of 502.
Windows sandbox check failed at CreateRestrictedToken (87). A clean standalone npm run and
sandbox check remain mandatory before publication. GitHub synchronization, tag and release
availability and published asset hashes require network access.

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

