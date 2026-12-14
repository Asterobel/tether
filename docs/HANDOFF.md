# Tether handoff

2026-12-13 · Published: **v0.22.0** (`7a4c302`)

Start with [agent rules](AGENTS.md). The [reference](reference.md) covers the CLI,
security boundaries and Windows recovery. See [verification](verification.md)
for measurements and [release notes](releases/v0.22.0.md) for user changes.

## Current status (v0.22.0)

- **Published:** `v0.22.0` at `7a4c302`, marked Latest (`tether-0.22.0.tgz` / `tether.tgz` SHA-256
  `c42875dcef84fe0278f27b02d2d0af72a34d60e69027926bd80a5b1e6dea4c01`). All gates in [verification](verification.md)
  passed except one environmental test (see Open items).
- **Windows non-ASCII paths:** `lib/winfs.js` replaces `fs.rmSync` and `fs.cpSync`, which on Node 24.8 silently
  keep (rmSync) or crash on (cpSync) a Windows path with a non-ASCII character (nodejs/node#56049). Use it, not
  `fs.rmSync`/`fs.cpSync`, in product code. `lib/supervisor.js` (built-ins only, P6) and `lib/remove-ps1-shim.js`
  (runs standalone) use `fs.unlinkSync` instead.

## Open items

- `test/non-interactive.test.js` (logon-type SID other than INTERACTIVE) fails on Microsoft-account sign-ins:
  its stand-in SID `S-1-5-64-10` (NTLM Authentication) is absent; the token holds `S-1-5-64-36`. Pick the stand-in
  from the SIDs the token actually holds.
- Real physical terminal glyph rendering in VS Code / Windows Terminal after restart must be visually confirmed by the owner on the host desktop (virtual terminal output proves codepoint emission and layout geometry, not host font glyph rendering).
- Recheck the reference's Google's terms section against Google's Prohibited Use
  Policy update announced for 2027-01-05.

## History

- **0.22.0** (`7a4c302`) published: skills master switch and Choose Skills, detail-pane prompt fix, Gemini terms
  alignment, and Windows non-ASCII path fixes (`lib/winfs.js`).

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
