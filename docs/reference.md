# Reference

## Commands

```
tether                         start sharing (runs setup the first time)
tether setup                   rerun setup
tether add <folder>            share a folder   [--name x] [--read-only] [--description "..."]
tether add-workspace <folder>  share every folder inside it
tether remove <name>           stop sharing
tether list                    show what's shared and the current link
tether mode ask|auto           approval mode
tether approvals               show approvals; or: approvals <action> ask|auto|deny [--project x]
tether name <text>             the name Gemini shows for the app
tether tunnel <kind> [url]     switch tunnel: quick, tailscale, ngrok, named, none
tether revoke                  sign out every connected app
```

Flags when starting: `--project <name|folder>` (only share these this time, repeatable), `--read-only`, `--port`,
`--tunnel`, `--public-url`, `--config <file>`.

## Approvals

Actions are `edit`, `branch`, `commit`, `push`, `merge` and `task`. Each one is `ask`, `auto` or `deny`.

In `ask` mode (the default) commits, pushes, merges and tasks wait for a "y" in the tether window, and edits and
branch changes go straight through. In `auto` mode nothing waits. You can override single actions globally or per
project, e.g. `tether approvals push ask` or `tether approvals task deny --project notes`. Changes apply
to a running tether right away. Anything it doesn't recognise counts as `ask`.

Gemini has its own per-tool permission prompt on top of this. That one's controlled in Gemini.

## Tools Gemini gets

- `list_projects`, `list_dir`, `read_file`, `search`
- `write_file`, `edit_file`, `delete_file`
- `git_status`, `git_diff`, `git_log`, `git_branches`, `git_create_branch`, `git_switch_branch`, `git_commit`,
  `git_push`, `git_merge`
- `list_tasks`, `run_task`, `task_status`

Commits use your own git identity and never include blocked files. Pushes are never forced. A merge that hits
conflicts is undone and the conflicting files are listed. Switching branches never throws away uncommitted work.
Git hooks don't run.

Tasks are found automatically from package.json scripts (npm/pnpm/yarn/bun), deno.json, Maven, Gradle, Cargo, Go,
.NET, pytest (uv, poetry or plain), Composer, Makefile targets and CMake. You can also define your own (below).

## Settings file

`~/.tether/config.json`. The commands edit it for you, and a running tether picks up changes. A broken entry
only skips that project.

```json
{
  "projects": {
    "my-game": {
      "path": "D:/code/my-game",
      "description": "Godot game; work on branch ai/work",
      "deny": ["assets/private/**"],
      "tasks": { "export": { "command": "godot --headless --export-release Web build/web", "timeoutSec": 600 } }
    },
    "notes": { "path": "D:/code/notes", "readOnly": true }
  },
  "workspaces": ["D:/code/experiments"],
  "deny": ["**/*.sqlite"],
  "mode": "ask"
}
```

Other keys:

- `projects.<name>`: `path`, `description`, `deny`, `tasks`, `readOnly`, `autoTasks`, `approvals`
- `workspaces`: folders whose subfolders each become a project (dot-folders skipped)
- `deny`: glob patterns blocked everywhere (`**` any depth, `*` within a name)
- `tunnel`, `publicUrl`: how Gemini reaches you; setup fills these in
- `mode`, `approvals`: see above
- `readOnly`: make everything read-only
- `appName`: name shown in Gemini. Defaults to your domain (`gemini.example.com` gives `example`), or the PC name
- `activity`: print a line per action in the tether window (default on)
- `autoTasks`: detect tasks from project files (default on)
- `port`: local port, default 8787
- `allowedOrigins`: browser origins allowed on `/mcp`, default Gemini's
- `maxFileBytes`: largest file it will read or write, default 2 MB
- `cloudflared`, `tailscale`, `ngrok`: full path to the program if it isn't on PATH
- `updateCheck`: look for a newer release at start (default on; `TETHER_NO_UPDATE_CHECK=1` also turns it off)

## Tunnels

All of them connect outward from your PC, so there's no port forwarding and your IP stays hidden.

- Quick (Cloudflare): no account. New random link every start.
- Cloudflare on your own domain: permanent link. Setup logs you in, you click the domain, and it creates the tunnel
  and DNS record. If the name already exists in your DNS it only replaces it after you type the hostname. When you replace an older link it offers to delete the old DNS record and tunnel. Afterwards
  it deletes Cloudflare's login certificate, so only this one tunnel's credential stays on your PC.
- Tailscale Funnel: permanent `…ts.net` link, free account. Runs in the foreground, so nothing stays exposed after
  you stop tether.
- ngrok: permanent link with the free static domain. Free accounts see a warning page once during sign-in.
- Named Cloudflare tunnel (manual): make one in the dashboard pointing at `http://127.0.0.1:8787` and put its token
  in the `TETHER_TUNNEL_TOKEN` environment variable.

## Security

- tether only listens on 127.0.0.1. The Host header is checked against your link.
- Signing in needs the one-time code from your terminal, so knowing the link isn't enough. Five wrong codes lock it
  for 15 minutes. It's OAuth 2.1 with PKCE, and tokens are bound to your link.
- Access tokens last an hour, sign-ins last 14 days without use and renew while you use them. They're stored hashed
  in `~/.tether/oauth.json`.
- Each project is jailed: paths are resolved through symlinks and junctions and have to stay inside. Drive roots,
  your home folder and the settings folder can't be shared.
- Settings live outside every shared folder, so Gemini can't give itself more access.
- Every sign-in, write, commit and task is logged to `~/.tether/audit.log`. `requests.log` has one metadata line
  per request (never file contents or tokens).
- The tunnel provider decrypts traffic at its edge, like any site behind it. Tailscale is the exception.

## Terms

This uses Gemini's own custom-app feature. Gemini signs in to tether, not the other way round, and no Google
credentials are touched. Each person runs their own copy with their own account. Not legal advice; Google's terms
win.

## Troubleshooting

- Gemini stuck on "Connecting…" with no new line in the tether window: Gemini's side. Start a new chat.
- Yellow "failed" line: tether's error, with the reason.
- `requests.log` shows rejected requests (401 sign-in expired, 413 too big, 429 too many) and requests Gemini gave
  up on.
- Cloudflare's own counters: `curl http://127.0.0.1:20241/metrics`.

## Development

`npm test`. Uses `node:test`, no dependencies.

Releases: bump `version` in package.json, commit, then `git tag vX.Y.Z` and `git push --tags`. The update check offers the newest `vX.Y.Z` tag. Running from a git checkout skips the check.
