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

### v0.22.0 (2026-12-13)

Host run on Windows 11, Node `v24.8.0`, npm `11.6.0`, from `7a4c302` (tagged `v0.22.0`).

- Full suite (`npm test`): `531` tests, `526` passed, `4` skipped, `1` failed. The failure,
  `non-interactive: with a logon-type SID other than INTERACTIVE…`, is environmental and fails identically at
  `v0.21.1`: the test uses NTLM Authentication (`S-1-5-64-10`) as its stand-in logon SID, and a Microsoft-account
  sign-in holds Cloud Account Authentication (`S-1-5-64-36`) instead. The fail-closed test beside it passes.
- Windows sandbox check (`TETHER_HOME=<temp> node tether.js sandbox check`): passed.
- Plain and ANSI preview matrices (`--matrix --all --verify`, with and without `--color`): `729/729` each, `0` issues.
- Comparative benchmark (`node scripts/bench-tui.js --compare ca5fce4`, `%TEMP%\tether-bench-0.22.0.json`): no
  regressions. Medians vs base: `moduleLoadMs` `46.20` vs `58.11`; `helpMs` `176.75` vs `205.19`; `renderPerFrameMs`
  `0.1812` vs `0.1823`; `diffRedrawMs` `0.2311` vs `0.2159` (noise: earlier runs this session went the other way,
  render code unchanged); `diffRedrawBytes` `45` vs `45`; `noopRedrawBytes` `0` vs `0`; `memDeltaKb` `518` vs `570`;
  `rssBytes` `124.6 MB` vs `124.6 MB`; `mcpLatencyMs` `2.80` vs `2.75`; idle handles/timers/CPU `0`/`0`/`0`.
- Release packaging and verification (`pack-release.js` + `verify-release.js`): `55` entries, `300,741` bytes; local,
  reinstall, disabled, uninstall, redirected remote, Windows missing-stage recovery, live replacement and induced
  partial-install rollback all passed. Published, downloaded and matched: `tether-0.22.0.tgz` and `tether.tgz`
  (`c42875dcef84fe0278f27b02d2d0af72a34d60e69027926bd80a5b1e6dea4c01`), `SHA256SUMS.txt`
  (`7f43761e4352cef9723fd3f1013f887fdcd9d748b29133142f2e537f80465eb9`).
- Verification first failed on Node 24.8, which found two product bugs fixed before tagging (`f65fbf1`, `7a4c302`):
  on Windows, `fs.rmSync` silently keeps a non-ASCII path and `fs.cpSync` crashes on one. `verify-release.js`
  installs into a `test ü` prefix, which is how it caught them; earlier releases were verified on Node 26.
- Inside Claude Code, `verify-release.js` needs `NoDefaultCurrentDirectoryInExePath` cleared for its run: the session
  sets it, so `cmd /c tether.cmd` resolves the globally installed tether instead of the test prefix's.

### v0.21.1 (2026-12-13)

- Standalone Windows full suite (`67.74s` via Git Bash): `517` total tests, `514` passed, `0` failed, `3` expected platform skips (including Setup integration `Tab -> Enter` review transition and sharing-review regression).
- Sandbox check (`node tether.js sandbox check` with isolated `TETHER_HOME`): passed (`launcher built`, denied sandbox read on secret state, granted write in granted folder, refused write/read outside granted scope with `EPERM`, passed exit code `5`).
- Plain and ANSI preview matrices (`scripts/preview-tui.js --matrix --all --verify` and `--color --verify`): passed `729/729` each (`81` screens x `9` sizes, `0` geometry issues).
- Comparative 5-run benchmark (`node scripts/bench-tui.js --compare ca5fce4`, recorded in `%TEMP%\tether-bench-0.21.1.json`, Node `v26.8.1`, candidate `50ab122`, `"dirty": true` due to pre-commit working tree edits in `lib/prompt.js` and docs): no startup, rendering, memory, or idle regressions (`moduleLoadMs` median `21.47ms` [20.35–22.22] vs. `27.60ms` [27.28–29.01] base; `helpMs` median `76.44ms` [73.01–78.18] vs. `93.37ms` [90.01–112.00] base; `renderPerFrameMs` median `0.0549ms` [0.0532–0.0590] vs. `0.0569ms` [0.0542–0.0616] base; `diffRedrawMs` median `0.1440ms` [0.1368–0.1586] vs. `0.1453ms` [0.1337–0.1657] base; `diffRedrawBytes` median `61 B` vs. `61 B` base; `noopRedrawBytes` median `0 B` vs. `0 B` base; `memDeltaKb` median `510.93 KB` [391.52–537.88] vs. `478.47 KB` [416.72–645.55] base; `rssBytes` median `82.07 MB` [81.26–82.71] vs. `82.68 MB` [82.49–83.26] base; `mcpLatencyMs` median `1.0278 ms` vs. `1.0270 ms` base; `mcpThroughputRps` median `972.95 rps` vs. `973.75 rps` base; `idleHandleDelta` / `idleTimerDelta` `0` / `0`; `idleCpuMs` median `0 ms` vs. `0 ms` base).
- Release packaging & verification (`pack-release.js` + `verify-release.js` on commit `50ab122badfa5e8b54384666f01177b4f3b582d6`, `npm 12.2.0`): `54` entries, `297,024` bytes; local/reinstall/disabled/uninstall/redirected-remote/Windows missing stage recovery/live replacement/partial-install rollback all passed; published and downloaded `tether-0.21.1.tgz` (`722603128ecc35ddcf63f6ec5cadb1fed5dcac63119f9d780f4bf79bc2a21c93`), `tether.tgz` (`722603128ecc35ddcf63f6ec5cadb1fed5dcac63119f9d780f4bf79bc2a21c93`), and `SHA256SUMS.txt` (`ecb32da838c504126ba53c5db1968cef15babe775ec0ad830b9f62c3b502da42`) matched SHA-256 checksums.
- Virtual terminal previews and unit/integration tests do not verify physical OS font rendering in a live VS Code or Windows Terminal session after restart.
- Plain and ANSI preview matrices each passed 729/729 (81 screens x 9 terminal sizes, 0 geometry issues).
- In the restricted environment (`node --test` child spawning blocked by `spawn EPERM` and `git`/`gh` subprocesses blocked in sandbox), full standalone `npm test`, `node tether.js sandbox check` (with temporary `TETHER_HOME`), `node scripts/bench-tui.js --compare ca5fce4`, `scripts/pack-release.js`, `scripts/verify-release.js`, and Git tag/push/GitHub Release publication for `v0.21.1` are deferred to the standalone host PowerShell script.
- Virtual terminal previews and unit tests do not verify physical OS font rendering in a live VS Code or Windows Terminal session after restart.

