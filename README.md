# neon-bridge

Share **the project folders you choose** on your PC with **Gemini on the web** as a custom MCP app, so the model can
read, search and edit files and run builds you've approved, without opening any port on your machine. One bridge can
serve many projects. Each has its own folder jail, deny list, tasks and read-only setting, and you add the app in
Gemini only once.

```
Gemini (web) ──HTTPS──▶ Cloudflare edge ◀──outbound tunnel── cloudflared ──▶ neon-bridge (127.0.0.1:8787) ──▶ your project folders
```

- **Nothing listens on the internet.** The bridge binds to `127.0.0.1` only. `cloudflared` opens an *outbound*
  connection to Cloudflare, so there's no port forwarding and no inbound firewall rule. Your IP address is not
  revealed.
- **You approve the connection.** Signing in from Gemini opens a page that asks for a code shown only in your
  terminal. Knowing the tunnel URL is not enough. Five wrong codes lock approval for 15 minutes. Each code works
  once and is replaced after use.
- **You approve every build.** The model can only run *tasks you wrote* in the config, by name, and each run waits
  for you to type `y` in the terminal. The prompt shows which files have uncommitted changes.
- **The model can't leave the folder.** Every path is resolved through a jail that follows symlinks and junctions,
  rejects Windows alternate-stream, device-name and trailing-dot spellings, and applies a deny list (`.git`, `.env*`,
  keys, keystores, SSH/AWS/npm credentials, plus your own patterns).
- **What the model can't do:** run arbitrary shell commands, fetch URLs, commit, push or touch git internals. It can't
  read denied files, even through `search`, `list_dir` or `git_diff`.
- **Zero dependencies.** It runs on plain Node.js 20+, with nothing to `npm install`. Every line can be reviewed in a
  few minutes.
- **Everything is logged** to `~/.neon-bridge/audit.log` (JSON lines) and shown live in the terminal.

## Tools exposed

Every tool takes a `project` argument, which is required when more than one project is shared.

| Tool | What it does |
|---|---|
| `list_projects` | The shared projects, their descriptions, tasks and read-only state |
| `list_dir` | List a folder (depth ≤ 4; skips `.git`, `node_modules`, `target`, denied paths) |
| `read_file` | Read a text file with line numbers, paged by `offset`/`limit` |
| `search` | Literal or regex search across files, optional glob filter |
| `write_file` | Create or overwrite a file (atomic) |
| `edit_file` | Replace an exact, unique snippet (LF/CRLF aware) |
| `delete_file` | Delete one file |
| `git_status`, `git_diff`, `git_log` | Read-only git views, with denied files filtered out |
| `list_tasks`, `run_task`, `task_status` | Run owner-defined tasks with terminal approval; long runs return a job id |

Write tools are refused for read-only projects. With `--read-only`, or when every project is read-only, they are
not offered at all. `run_task`/`task_status` only appear when some project has tasks. Only one task runs at a time
across all projects.

## Setup (Windows)

1. Install Node.js 20+ and Cloudflare's tunnel client (once):
   ```
   winget install --id Cloudflare.cloudflared
   ```
2. **Share clean clones, not your working folders.** Local files that were never committed (tool caches, notes,
   credentials) then can't be exposed at all:
   ```
   git clone https://github.com/you/your-repo D:\neon-your-repo
   cd D:\neon-your-repo && git switch -c neon/work
   ```
   Review the model's changes there with `git diff` and commit them yourself.
3. List your projects in `%USERPROFILE%\.neon-bridge\config.json` (see `bridge.config.example.json`):
   ```json
   { "projects": { "my-app": { "path": "D:/neon/my-app", "tasks": { "test": { "command": "npm test" } } } } }
   ```
4. Start the bridge:
   ```
   node bridge.js                                   # every project in the config
   node bridge.js --project my-app                  # only this one (repeat --project for several)
   node bridge.js --project D:\some\otherolder    # share a folder ad hoc (no tasks)
   ```
   It prints a URL like `https://random-words.trycloudflare.com/mcp` and an approval code.
5. In Gemini (web): **Settings → Connected Apps → Add a custom app**, then paste the URL. When the sign-in page opens,
   type the approval code.
6. In a chat, mention the app and ask it to work in the project. Gemini asks you to confirm write actions, and the
   bridge asks you to confirm every task run.

Press **Ctrl+C** to stop sharing. The tunnel and the server close together.

### Quick tunnel vs named tunnel

- `tunnel: "quick"` (default) needs no Cloudflare account. You get a new random URL each run, so you re-add the app
  in Gemini each time. Registrations and tokens from a previous URL are discarded automatically.
- `tunnel: "named"` gives you a stable hostname on your own Cloudflare domain. Create a tunnel in the Cloudflare
  dashboard (Zero Trust → Networks → Tunnels) with a public hostname pointing at `http://127.0.0.1:8787`. Then set
  `"publicUrl": "https://mcp.example.com"` and put the tunnel token in the `NEON_BRIDGE_TUNNEL_TOKEN` environment
  variable, never in the config file.
- `tunnel: "none"` serves on loopback only, for local testing.

## Config reference

| Key | Default | Meaning |
|---|---|---|
| `projects` | `{}` | `name → { path, description, deny, tasks, readOnly }` (or `name → "path"`). Drive roots, your home folder and duplicate folders are refused. Names use letters, digits, `_ . -`. |
| `project` | — | Shorthand for a single project at this path, using the top-level `tasks`. |
| `port` | `8787` | Local port (loopback only). |
| `readOnly` | `false` | Make every project read-only (per project: `projects.<name>.readOnly`). |
| `tunnel` | `"quick"` | `quick`, `named` or `none`. |
| `publicUrl` | — | Required for `named`. |
| `cloudflared` | `"cloudflared"` | Path to the binary if it isn't on PATH. |
| `deny` | `[]` | Extra glob patterns for **every** project (relative to each root; `**` any depth, `*` one segment). A folder pattern blocks everything inside. Per project: `projects.<name>.deny`. |
| `projects.<name>.tasks` | `{}` | `name → { command, description, cwd, timeoutSec }`. Commands are yours. The model only picks a name. |
| `approveTasks` | `true` | Ask in the terminal before each run. |
| `allowedOrigins` | `["https://gemini.google.com"]` | Browser origins accepted on `/mcp`. Requests with no Origin header (server-to-server) are accepted. |
| `maxFileBytes` | `2097152` | Largest file the tools read or write. |

CLI flags override the config: `--project` (name or folder, repeatable), `--config`, `--port`, `--read-only`, `--tunnel`, `--public-url`.

## Terms and policy notes

This tool is meant to stay within Google's terms for Gemini and Antigravity, and those terms come first. It's not
legal advice. Read the current terms yourself.

- **It uses Gemini's own custom-app feature.** Gemini on the web lets you add a remote MCP server by URL. The bridge is
  such a server, and Gemini is the client. Antigravity's terms likewise allow connecting MCP servers.
- **No Google credentials are touched.** The bridge never sees, stores or reuses your Google or Antigravity OAuth
  tokens. Gemini signs in to *the bridge* with the bridge's own OAuth server.
- **No proxying or modification of the model or the client.** There's no browser automation, no request
  interception and no calls to Google APIs. The model is used only through Google's interface.
- **No sharing or reselling.** It's one owner, your own folders, one approval code in your own terminal. Don't hand the URL
  and code to others.
- **You stay responsible for what the agent does.** That's why sign-in, every write (confirmed in Gemini) and every
  build (confirmed in the terminal) need you. The audit log keeps a reviewable record.
- **Keep secrets out of reach.** Share only the projects you mean to, use clean clones, keep the deny list, and never paste credentials into the chat.

## Security model and limits

- The approval code (about 50 bits) and refresh tokens protect access. Access tokens live only in memory and expire
  after 1 hour. Refresh tokens rotate on every use, last 30 days, and are stored hashed in `~/.neon-bridge/oauth.json`.
  Delete that file to revoke every client.
- **Approving a task means trusting the code in the folder.** A build runs project code (tests, build plugins) that
  the model may have edited. Read the change summary in the prompt and run `git diff` when unsure.
- File edits happen immediately (after Gemini's own confirmation). Use a clone on a branch so `git` can undo
  anything.
- Cloudflare terminates TLS for the tunnel, so it can see the traffic, the same as for any site behind Cloudflare.

## Development

```
npm test
```

Tests use only `node:test`. They cover multi-project routing and isolation, config loading, the path jail (traversal, symlinks and junctions, Windows aliases), every tool,
and the full OAuth + MCP flow over real HTTP (both legacy `initialize` and 2026-07-28 `server/discover`).

## Credits

Inspired by [mrkaylabs/easy-mcp](https://github.com/mrkaylabs/easy-mcp) (MIT), which showed that Gemini's web app
could use a local MCP server through a tunnel. neon-bridge is a separate, smaller implementation. It adds owner
approval for sign-in and builds, a symlink-safe path jail and deny list, and no free-form shell.

## License

MIT. See `LICENSE`.
