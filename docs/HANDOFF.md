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

## Open items

- Standalone Git Bash test run succeeded (`517` total, `514` passed, `0` failed, `3` skipped in `67.74s`). Run the consolidated Windows PowerShell 5.1 release script on the host to complete `sandbox check`, `bench-tui.js --compare ca5fce4`, `pack-release.js` + `verify-release.js`, commit, tag `v0.21.1`, push to `origin/main`, and upload/verify `tether-0.21.1.tgz`, `tether.tgz`, and `SHA256SUMS.txt`.
- Real physical terminal glyph rendering in VS Code / Windows Terminal after restart must be visually confirmed by the owner on the host desktop (virtual terminal output proves codepoint emission and layout geometry, not host font glyph rendering).

## History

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
