# Bug: GitHub installs of 0.19.x install no files (self-update breaks the install)

Status: fixed. Found 2026-12-13 on Windows 11, Node 24.8.0, npm 11.6.0, updating 0.19.0 → 0.19.1.

Resolution: 0.20.0 moved installs and self-update to release archives (fix A, #1, #2, #4). The follow-up after 0.20.1
removed `gitInstallCommand()`, added link checks and tests for staging, post-install and rollback (#5), skipped the
`--allow-*` flags on npm ≤ 11 (#6), warned 0.19.0 users in the README, reference and 0.19.x release notes (#3), and
corrected HANDOFF (#7). Fix B was taken in a form that keeps the Windows hook: the repository's `package.json` has
no install scripts, `scripts/pack-release.js` adds the postinstall to the archive only, and Tether removes the shim at
startup. That makes git installs work again, so 0.19.1's updater (and 0.19.0's) can install the next tag. Verified
with a real `npm install -g git+file://...`: 50 files, a real folder. The same install with the old `package.json`:
0 files and a junction. Still unverified: npm 12 and Linux/macOS. Needs a release to reach 0.19.x users.

## Symptom

```
C:\> tether
Tether (0.19.1) is available (you have 0.19.0). Update now? [Y/n] y
npm warn Unknown cli config "--allow-git". ...
npm warn Unknown cli config "--allow-scripts". ...
npm error command C:\Windows\system32\cmd.exe /d /s /c node lib/remove-ps1-shim.js
npm error Error: Cannot find module '...\node_modules\tether\lib\remove-ps1-shim.js'
The update did not finish; starting the current version.
  ! ENOENT: no such file or directory, open '...\node_modules\tether\lib\sandbox\TetherSandbox.cs'
Error: Tether hub daemon exited before starting.
```

After this, `node_modules\tether` is a dangling junction and Tether is gone. Only the `tether`/`tether.cmd`
shims remain.

## Root cause (verified)

1. **0.19.0 added `scripts.postinstall`.** For a git dependency, pacote (npm's fetcher) runs a "prepare" step when
   the package has any of `postinstall`, `install`, `preinstall`, `build`, `prepack` or `prepare`
   (`npm/node_modules/pacote/lib/git.js`, `#prepareDir`). It spawns `npm install --force` inside the temporary clone
   (`npm-cache/_cacache/tmp/git-cloneXXXX`).
2. **That nested npm inherits the outer `-g` and `--prefix`.** `@npmcli/config` exports the outer config into
   `process.env` as `npm_config_*` (`set-envs.js`), and pacote passes `process.env` to the child. The nested
   `npm install` is therefore a *global install of the clone folder*, so npm links the folder:
   `<prefix>/node_modules/tether` becomes a **junction to the temp clone**.
3. The outer install extracts into that junction. pacote then deletes the temp clone, which empties the target
   in the middle of extraction. The last tar entries fail (`TAR_ENTRY_ERROR ENOENT` on `docs/releases/*.md` and
   `docs/verification.md`, the last four entries in the packed tarball). `postinstall` then can't find
   `lib/remove-ps1-shim.js`.

Evidence (all in an isolated `--prefix`, `--ignore-scripts` so the postinstall isn't the cause):

| Install spec | Exit | Files installed |
|---|---|---|
| `github:Asterobel/tether#v0.18.0` (no postinstall) | 0 | 47 |
| `github:Asterobel/tether#v0.19.0` | 0 | **0** |
| `github:Asterobel/tether#v0.19.1` | 0 | **0** (4 tar warnings) |
| `github:sindresorhus/is-plain-obj` (no scripts) | 0 | 5 |
| `https://github.com/Asterobel/tether/releases/download/v0.19.1/tether-0.19.1.tgz` (scripts on) | 0 | 54, postinstall ran |
| `npm pack github:...#v0.19.1`, then install the `.tgz` | 0 | 54 |

Polling `<prefix>\node_modules\tether` during the v0.19.1 git install showed it turn into
`Junction → ...\npm-cache\_cacache\tmp\git-clone09VroN`, a target that no longer existed when npm exited 0.

The trigger is "git dependency + install-type lifecycle script + global install". It's npm behaviour, but Tether
hits it on every git install since 0.19.0. The GitHub release tarball is unaffected.

## Problems to fix

### 1. Every documented git install of 0.19.x is broken (critical)

`README.md`, `docs/releases/v0.19.*.md`, `docs/t3code.md` and `installCommand()` all use
`npm install -g ... github:Asterobel/tether[#vX.Y.Z]`. That installs nothing: with `--ignore-scripts` it exits 0
with an empty folder; otherwise it fails in `postinstall`.

Fix options (pick one):
- **A. Install from the release tarball URL** (verified working on npm 11.6):
  `npm install -g https://github.com/Asterobel/tether/releases/download/vX.Y.Z/tether-X.Y.Z.tgz`.
  This also drops the need for `--allow-git`. Needs the release asset published for every tag (v0.19.1 has
  `tether-0.19.1.tgz` and `SHA256SUMS.txt`). Not verified: how npm 12's `--allow-scripts` matches a URL spec. Test
  before relying on it.
- **B. Remove `scripts.postinstall`** so git installs stop triggering pacote's prepare. Do the `tether.ps1` shim
  removal at runtime instead, e.g. on first run of `tether.cmd`/`tether.js` on Windows. Keep the manual
  `node .../lib/remove-ps1-shim.js` instructions. Git installs keep working, and npm 12's `--allow-scripts`
  stops mattering.

B fixes the cause for every install route. A also avoids git and is faster. Doing both is the safest.

### 2. Self-update from 0.19.1 will always fail (high)

`lib/update.js` `stageInstallCommand()` and `installCommand()` use the git spec. The staging install hits the same
bug (the stage prefix gets a dangling junction), so `validateInstallDir` rejects it with "Candidate package
validation failed". The live install is left untouched, so it is safe, but no 0.19.1 user can ever self-update.
Fixing #1 fixes this. Update `test/update.test.js` (lines 42-46), which asserts the git command text.

### 3. 0.19.0's updater destroys the install (high, can't be patched retroactively)

0.19.0's `installRelease()` runs the git install straight onto the live prefix, with no staging, validation or
rollback, so every 0.19.0 user who accepts an update loses Tether (the report above). The 0.19.1 staged/rollback
updater exists, but 0.19.0 users never get it. Mitigations:
- Release notes and README: tell 0.19.0 users to **decline the update prompt** and install manually from the
  release tarball, e.g.
  `npm install -g https://github.com/Asterobel/tether/releases/download/v0.19.2/tether-0.19.2.tgz`.
- Note the recovery for already-broken installs: run the same command. npm replaces the dangling junction.

### 4. The recovery command shown on failure repeats the broken command (medium)

`safeInstallRelease` returns `recoveryCommand = installCommand(latest)`, the git install, which fails the same
way. Point it at the working install route from #1.

### 5. Rollback and validation against a junction are untested (medium)

`validateInstallDir` correctly fails on a dangling junction (`fs.existsSync` → false). The rollback path then calls
`fs.rmSync(currentRoot, { recursive: true })` on the junction and copies the backup back. That should remove the
link, not its target, but nothing tests it. Add a test that makes `currentRoot` a junction/symlink to a deleted
folder and checks the rollback restores a real directory. Also consider a post-install check that the package
folder is not a link (`fs.lstatSync(dir).isSymbolicLink()`; on Windows junctions report as symlinks via lstat).

### 6. "Unknown cli config" warnings on npm ≤ 11 (low, cosmetic)

`--allow-git` and `--allow-scripts` print two warnings on every update for npm 11 users, which makes real errors
look like noise. Either detect `npm --version` and pass them only on npm ≥ 12, or document the warnings as
expected. (Not a cause of this bug: the warnings are harmless, and npm still resolved one spec.)

### 7. Docs say different things about where the shim script lives (low)

`docs/HANDOFF.md` (lines ~95-99), `docs/releases/v0.19.0.md` and the 0.19.0 notes refer to
`scripts/remove-ps1-shim.js`. Since 0.19.1 it is `lib/remove-ps1-shim.js`. Make HANDOFF current, and keep the
old path only where it describes 0.19.0.

## Not verified

- Linux/macOS: pacote's prepare logic is platform-independent, so the same failure (a symlink instead of a junction)
  is likely but untested.
- npm 12 behaviour for any of the fixes above.

## Suggested checks for the patch

- Fresh `npm install -g --prefix <tmp>` with the new documented command: package dir is a real folder, contains
  `lib/remove-ps1-shim.js` and `lib/sandbox/TetherSandbox.cs`, and `tether.ps1` is removed on Windows.
- If the postinstall is kept, check that a git install still has the problem (it should), so the docs never offer
  that route again.
- Self-update test from 0.19.1 → new version in an isolated prefix, including the failure → rollback path.
