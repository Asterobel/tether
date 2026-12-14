# Tether handoff

2026-12-13 · 0.22.0 ready for publication · Published baseline: **v0.21.1** (`50ab122`)

Start with [agent rules](AGENTS.md). The [reference](reference.md) covers the CLI,
security boundaries and Windows recovery. See [verification](verification.md)
for measurements and [release notes](releases/v0.22.0.md) for user changes.

## Current status (v0.22.0)

- **Published baseline:** `v0.21.1` was published at `50ab122` (`tether-0.21.1.tgz` / `tether.tgz` SHA-256 `722603128ecc35ddcf63f6ec5cadb1fed5dcac63119f9d780f4bf79bc2a21c93`). Earlier releases (`v0.21.0`, `v0.21.1`) remain preserved.
- **Prepared for v0.22.0:** Bumped `package.json` to `0.22.0`, added `docs/releases/v0.22.0.md`, and verified both plain and ANSI TUI preview matrices (`729/729` each) plus the test suite (`517/523` passed in-sandbox; the 3 failures are nested Windows sandbox tests in `test/non-interactive.test.js` and `test/process-protect.test.js` that require running outside a restricted sandbox token).
- **Pending owner host step:** Run standalone `npm test` outside the Tether sandbox to confirm the 3 nested-sandbox tests pass on the host, then publish the GitHub Release for `v0.22.0` with `gh release create` using the verified release artifacts.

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
