# Rules for agents working on tether

Read [HANDOFF.md](HANDOFF.md) first: it has the current state, the owner's decisions and the gotchas.

## Before you change anything

- Grep first, then read files by line range. The code is small; don't re-derive what HANDOFF.md already records.
- Don't relitigate the decisions listed in HANDOFF.md.

## Code

- Zero npm dependencies. Node 20+, `node:test`. Windows-native pieces use what ships with Windows (the sandbox
  launcher is C# 5 compiled by the in-box `csc.exe`).
- Never pass model input to a shell. New tools that run programs go through `lib/commands.js` and the sandbox.
- Security changes need tests that prove the refusal, not only the happy path.
- Edit code with an editor tool, not shell heredocs or inline scripts with escapes. Keep files LF.
- Keep user-facing text short and plain. README stays short; details go in `docs/reference.md`.

## Testing

- `npm test` must pass with zero failures before anything is handed back.
- Every test file starts with `require('./_env')`. Never read or write the real `~/.tether`; if you run the CLI by hand,
  set `TETHER_HOME` to a temp folder.
- On Windows, `TETHER_HOME=<temp> node tether.js sandbox check` must pass after any sandbox change.

## Git and releases

- Commits use the owner's git identity. No AI co-author trailers or "generated with" lines anywhere.
- Subagents don't commit, push or tag; the coordinating session reviews the diff, reruns the checks, then commits.
- Release steps are in HANDOFF.md (bump version, tag `vX.Y.Z`, push tags).

## Google's terms

- Never send prompt injection or adversarial prompts to live Gemini, even to test tether's defences. Test those
  offline (`test/supervisor.test.js`). Experiments against Gemini stay benign and low-volume.
- Never use Gemini's output (chat transcripts, logged tool results, reports) to train or tune a model, or as a
  dataset for comparing models. Using it to fix and improve tether's own code is fine.

## Privacy

- No personal details, email addresses, IPs, hostnames of the owner's machines or servers, or tokens in code, docs,
  commits or tests. Use `example.com` style placeholders.
- Never print, log or commit tunnel tokens, OAuth secrets or anything from `~/.tether`.

## After your work

- Update HANDOFF.md: the version line, History, and Open items.
