# Tether handoff

2026-12-13 · 0.21.0 candidate · **Unpublished**

Start with [agent rules](AGENTS.md). The [reference](reference.md) covers the CLI,
security boundaries and Windows recovery. See [verification](verification.md)
for measurements and [release notes](releases/v0.21.0.md) for user changes.

## Open items

- Full Windows tests and `node tether.js sandbox check` must pass outside the
  restricted environment. Use a temporary TETHER_HOME. Do not disable the sandbox.
- The main checkout at `3a2af9e` cannot write its Git index here. Use the final
  candidate bundle and host script from the release handoff. Check origin/main
  and release availability, verify the exact archive and publish via GitHub Releases.
- Live Gemini batching, confirmations and physical terminal behavior remain untested.
  Older Gemini tests did not expose initialization instructions. Preserve essential
  operational guidance in tool descriptions.
- For 0.19.x, see [manual recovery](reference.md#recovery) and the
  [Git install diagnosis](bug-git-install-0.19.md). Keep install scripts out of
  the source package. The packer adds the Windows hook to release archives only.
- Recheck the reference's Google's terms section against Google's Prohibited Use
  Policy update announced for 2027-01-05.

## History

- Merged upstream through `40c2bbd`. Updater and launcher tests passed 28/28.
  Reject linked stages, including dangling junctions. Only retry absent folders.
- Checked Tether against Google's Gemini terms. Retired the live E6 prompt-injection
  experiment (`e6-offtask` refuses, no forged fixtures). README, reference and
  AGENTS cover chat review, training and keeping a person in the supervisor loop.


- **0.21.0** adds batching and revisions, retained output, local usage counters,
  the shared file browser, scoped notifications and optional icon fallback.
  Restored supervisor reporting and continuation instructions. Output access now
  requires the same session, project and canonical root. Inactivity alone permits
  reading prior results. Explicit restrictions still apply.
- **0.20.1** (`d6f2f12`) is the published comparison baseline. Earlier behavior
  is recorded in [release notes](releases/) and Git history.

## Where to change behavior

| Area | Start here |
| --- | --- |
| Setup, Connect, Home | `tether.js`, `lib/picker.js`, `lib/palette.js`, [terminal design](design/tui.md) |
| Access and routing | `lib/config.js`, `lib/workspace.js`, `lib/server.js` |
| Tool contracts and accounting | `lib/tools.js`, `lib/mcp.js`, `lib/output.js`, `lib/usage.js` |
| Process protection | `lib/commands.js`, `lib/sandbox.js`, `lib/sandbox/TetherSandbox.cs` |
| Distribution | `lib/update.js`, `scripts/pack-release.js`, `scripts/verify-release.js` |

## Owner decisions

- Terminal setup only. Preserve the approved browser controls. No runtime npm dependencies.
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
benchmarks. Measure against a distinct revision and include startup and follow-up
calls. Pack once from the final clean commit. Verify installation, update and rollback.
Publish the versioned archive, identical `tether.tgz` and `SHA256SUMS.txt`.
Download all three and compare them with the verified copies.
