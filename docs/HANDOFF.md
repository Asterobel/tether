# Tether handoff

2026-12-13 · 0.21.1 in progress · Published baseline: **v0.21.0** (`ca5fce4`)

Start with [agent rules](AGENTS.md). The [reference](reference.md) covers the CLI,
security boundaries and Windows recovery. See [verification](verification.md)
for measurements and [release notes](releases/v0.21.1.md) for user changes.

## Current status (v0.21.1)

- **Published baseline:** `v0.21.0` was published at `ca5fce4` with 507 passing tests,
  zero failures, 3 expected skips, and verified GitHub Release asset checksums.
  Do not modify or republish `v0.21.0`.
- **Completed in working tree:** Focused `v0.21.1` implementation across `lib/fonts.js`,
  `lib/font-workflow.js`, `lib/file-icons.js`, `lib/config.js`, `lib/palette.js`,
  `lib/setup-draft.js`, `lib/update.js`, and `tether.js`, plus `.gitignore` (`0.21.1`
  version bump, `docs/releases/v0.21.1.md`, `docs/verification.md`, and regression/preview updates).
  The abandoned `.test-icons-88f4ef4e-5a1f-4457-b042-21fdd82d7311/` folder (containing
  reparse points such as `tether-skills-GJB5zB\alpha\out`) is removed on the host by the
  reparse-safe cleanup step in the PowerShell release script before running `npm test`.

- **Published release:** `v0.21.1` was published at commit `50ab122badfa5e8b54384666f01177b4f3b582d6` (`https://github.com/Asterobel/tether/releases/tag/v0.21.1`) with verified `tether-0.21.1.tgz` (`722603128ecc35ddcf63f6ec5cadb1fed5dcac63119f9d780f4bf79bc2a21c93`), `tether.tgz` (`722603128ecc35ddcf63f6ec5cadb1fed5dcac63119f9d780f4bf79bc2a21c93`), and `SHA256SUMS.txt` (`ecb32da838c504126ba53c5db1968cef15babe775ec0ad830b9f62c3b502da42`). `v0.21.0` (`ca5fce4`) and earlier releases remain preserved.
- **Post-publication bookkeeping:** The benchmark (`%TEMP%\tether-bench-0.21.1.json`) reported `"dirty": true` because uncommitted edits (`lib/prompt.js` for expanded detail suppression during selection/confirmation plus `docs/HANDOFF.md` and `docs/verification.md`) existed in the working tree when the benchmark ran. Those edits were not part of published commit `50ab122badfa5e8b54384666f01177b4f3b582d6` or the `v0.21.1` release archive; keeping `v0.21.1` untouched preserves exact archive/tag integrity.
- **Residual host note:** `C:\Users\Malik\AppData\Local\Temp\tether-rel-0.21.1-905d8b766c214309a0358682a13ecc2b` (outside repo cleanup guard) and `.test-icons-88f4ef4e-5a1f-4457-b042-21fdd82d7311\tether-sup-NhFEHj\supervisor.json` (`UnauthorizedAccessException` during cleanup) were left over after publication and do not affect the published release.

## Open items

- Real physical terminal glyph rendering in VS Code / Windows Terminal after restart must be visually confirmed by the owner on the host desktop (virtual terminal output proves codepoint emission and layout geometry, not host font glyph rendering).
- Recheck the reference's Google's terms section against Google's Prohibited Use
  Policy update announced for 2027-01-05.

## History

- Added a skills master switch: `skillsOn` config key, `tether skills on|off`, K on Home and a Settings row,
  plus Settings > Choose Skills to select or deselect skills after setup.
  Off sends no skill text and drops `load_skill` from the tool list; the selection is kept.
- Checked Tether against Google's Gemini terms. Retired the live E6 prompt-injection
  experiment (`e6-offtask` refuses, no forged fixtures). README, reference and
  AGENTS cover chat review, training and keeping a person in the supervisor loop.
- **0.21.0** (`ca5fce4`) published: batching and revisions, retained output, local usage
  counters, shared file browser, scoped notifications, Windows staging recovery, and
  optional icon fallback. Verified 507/507 passing (3 expected skips) with matching
  release asset checksums.
- **0.20.1** (`d6f2f12`) earlier comparison baseline. Earlier behavior is recorded in
  [release notes](releases/) and Git history.

## Where to change behavior

| Area | Start here |
| --- | --- |
| Setup, Connect, Home | `tether.js`, `lib/picker.js`, `lib/palette.js`, `lib/font-workflow.js`, [terminal design](design/tui.md) |
| Fonts and Icons | `lib/fonts.js`, `lib/file-icons.js`, `lib/font-workflow.js` |
| Access and routing | `lib/config.js`, `lib/workspace.js`, `lib/server.js` |
| Tool contracts and accounting | `lib/tools.js`, `lib/mcp.js`, `lib/output.js`, `lib/usage.js` |
| Process protection | `lib/commands.js`, `lib/sandbox.js`, `lib/sandbox/TetherSandbox.cs` |
| Distribution | `lib/update.js`, `scripts/pack-release.js`, `scripts/verify-release.js` |

## Owner decisions

- Terminal setup only. Preserve the approved browser controls. No runtime npm dependencies.
- Never replace the user's primary terminal typeface, size, weight, line height, or ligatures.
- Never assume terminal identity, disk files, or saved config proves live glyph rendering;
  use fingerprint-scoped visual confirmation.
- Each owner signs in separately. Only the active project can be writable. With
  several projects and no active choice, fail closed. Skills start disabled.
- Keep accurate tool annotations and separate provider confirmations. Commits,
  pushes and merges follow local policy. Supervisor notes cannot grant access.
- Built-in command denials take precedence. Without an active sandbox, command
  automation falls back to asking. Protect state and descriptors even during
  replacement. Never weaken token or ACL checks to make tests pass.
- Follow Google's terms: no prompt injection against live Gemini, no training
  models on Gemini output, a person stays in the supervisor loop.
- The updater uses the latest stable GitHub Release. Verify the exact versioned
  tarball before replacement. If npm succeeds without a Windows staging folder,
  retry once locally with scripts disabled. Never search unrelated installations.
- Keep README short. Leave the MIT license in LICENSE. Preserve the default
  subdomain order `tether`, `neon`, `mcp`, `ai`.

## Release checks

Run the full suite, Windows sandbox check, both preview matrices and comparative
benchmarks against `ca5fce4`. Pack once from the final clean commit. Verify
installation, update and rollback. Publish the versioned archive, identical
`tether.tgz` and `SHA256SUMS.txt`. Download all three and compare them with the
verified copies.
