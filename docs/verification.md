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

