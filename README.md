# neon-bridge

Let **Gemini on the web** work on code on your own computer: read, search and edit files, and run builds and tests.
You choose which folders it can see. Nothing on your PC is opened to the internet.

```
Gemini (web) ──HTTPS──▶ tunnel provider's edge ◀──outbound only── tunnel client ──▶ neon-bridge (127.0.0.1) ──▶ your folders
```

It works with any project, in any language and with any folder layout. You can add projects at any time without
restarting. Zero dependencies: it's plain Node.js.

## Quick start (about 5 minutes)

1. **Install Node.js 20+ and Git**, once (open a new terminal afterwards):

   | Windows | macOS | Linux |
   |---|---|---|
   | `winget install OpenJS.NodeJS.LTS Git.Git` | `brew install node git` | both from your package manager |

2. **Install neon-bridge:**
   ```
   npm install -g github:ItsMalikx/neon-bridge
   ```
   Run the same command later to update.
3. **Start it:**
   ```
   neon-bridge
   ```
   The first run opens a short **guided setup** (arrow keys and Enter):
   - **What to share:** one project folder, or a folder that holds all your projects.
   - **How Gemini reaches your PC:** four link options; move through them to see each one's upsides and downsides.
     The setup installs the tunnel program for the one you pick and configures it. For a Cloudflare link on your own
     domain, you log in to Cloudflare, click your domain in the browser, and pick a name like `gemini.yourdomain.com`.
   - **Approvals:** ask before builds, commits and pushes, or let Gemini do them on its own.

   It then prints a link and an approval code. Run `neon-bridge setup` at any time to change these choices.
4. **Connect Gemini:** at [gemini.google.com](https://gemini.google.com), go to **Settings → Connected Apps → Add a
   custom app** and paste the link. A sign-in page opens: type the approval code from your terminal.
5. **Use it:** in a chat, mention the app and ask it to work on your project. Gemini asks the first time it uses each
   tool that changes things (choose **Always allow** to stop that).

Press **Ctrl+C** to stop sharing.

> Gemini's custom apps currently need a personal Google account, age 18+, the US, and Gemini Apps Activity turned on.
> Google sets these rules and may change them.

## Sharing more projects

```
neon-bridge add D:\code\my-game                 share one folder (works while the bridge is running)
neon-bridge add D:\code\notes --read-only       Gemini can read but not change it
neon-bridge add-workspace D:\code               share every folder inside D:\code, including ones you create later
neon-bridge remove my-game                      stop sharing
neon-bridge list                                what is shared
```

Gemini sees the projects by name, through the `list_projects` tool, and picks one in each call. It never sees your
folder paths. With a workspace, a new project is just a new folder: create it or `git clone` into it, and Gemini can
use it a few seconds later.

Gemini works directly in the folders you share; there are no copies and no extra folders. Keep projects in git so
you can review its changes with `git diff` and undo anything with `git restore`.

## A permanent link (add the app in Gemini only once)

The default Cloudflare quick tunnel needs no account, but its address changes on every start, so you'd re-add the
app in Gemini each time. To keep the same address, run `neon-bridge setup` and pick another option. The setup
explains each one, as summarised here:

| Provider | Cost / account | Command | Address |
|---|---|---|---|
| Cloudflare quick *(default)* | free, no account | `neon-bridge tunnel quick` | new random `*.trycloudflare.com` each run |
| **Tailscale Funnel** *(recommended)* | free account | `neon-bridge tunnel tailscale` | fixed `https://<pc>.<tailnet>.ts.net` |
| ngrok | free account (one static domain) | `neon-bridge tunnel ngrok https://<your-domain>.ngrok-free.app` | fixed |
| **Cloudflare on your own domain** *(recommended if you have one)* | free; needs a domain on Cloudflare | `neon-bridge setup` → option 2 | fixed, e.g. `https://gemini.yourdomain.com` |
| Cloudflare named tunnel (manual) | free; needs your own domain on Cloudflare | `neon-bridge tunnel named https://mcp.example.com` | fixed, on your domain |

- **Tailscale:** install Tailscale and sign in. The first run prints a link to enable Funnel for your account. The
  funnel runs only while neon-bridge runs. neon-bridge doesn't use Tailscale's background (`--bg`) mode, so nothing
  stays exposed after you stop it.
- **ngrok:** install it, then run `ngrok config add-authtoken <token>` once. Free accounts show a one-time warning
  page in the browser during sign-in. Click through it.
- **Cloudflare on your own domain (automated):** the setup opens Cloudflare's login in your browser, which lists every
  domain on your account. Click the one to use, then choose the link name: `gemini.`, `neon.`, `mcp.`, `ai.` or
  your own. The link isn't tied to one model. The setup then creates the tunnel and its DNS record. If that name
  already exists in your DNS, it's replaced only after you type the full hostname to confirm. Afterwards the setup
  deletes Cloudflare's login certificate, which could manage every tunnel and DNS record on that domain. Only the
  credential for this one tunnel stays, in `~/.neon-bridge/cloudflare/`. Only that hostname reaches the bridge;
  any other request through the tunnel gets a 404.
- **Cloudflare named (manual):** create a tunnel in the Cloudflare dashboard with a public hostname pointing at
  `http://127.0.0.1:8787`. Put its token in the `NEON_BRIDGE_TUNNEL_TOKEN` environment variable, never in a file.

With a fixed address, Gemini stays connected across restarts with no new approval code. `neon-bridge revoke`
signs every app out.

## What Gemini can do

| Tool | What it does |
|---|---|
| `list_projects` | The shared projects: names, descriptions, tasks, read-only state |
| `list_dir` | List a folder (depth ≤ 4). Generated folders like `node_modules` or `target` are shown but not expanded |
| `read_file` | Read a text file with line numbers, page by page |
| `search` | Literal or regex search. In git repos, files ignored by `.gitignore` are skipped |
| `write_file`, `edit_file`, `delete_file` | Change files (atomic writes; exact-match edits) |
| `git_status`, `git_diff`, `git_log`, `git_branches` | Read-only git views |
| `git_create_branch`, `git_switch_branch` | Make and switch branches (never discards uncommitted work) |
| `git_commit`, `git_push`, `git_merge` | Commit with your git identity (denied files are never included), push (never forced), merge (a conflicted merge is undone automatically) |
| `list_tasks`, `run_task`, `task_status` | Build/test tasks. **You approve each run in your terminal** |

**Tasks are detected automatically** from the project's own files: `package.json` scripts (npm, pnpm, yarn or bun,
chosen by lockfile), `deno.json`, Maven (`mvnw`), Gradle (`gradlew`), Cargo, Go, .NET, pytest (uv, poetry or plain),
Composer, Makefile targets and CMake. A project needs no setup to be built and tested. The approval prompt shows the
exact command, and for scripts the script text itself, plus which files have uncommitted changes.

### Approvals: ask or auto

Like Claude Code's permission modes, you choose how much Gemini may do without asking:

| Mode | What happens |
|---|---|
| `ask` *(default)* | You confirm builds/tests, commits, pushes and merges with **y** in the neon-bridge window. File edits and branch changes go through (Gemini itself asks before each write) |
| `auto` | Nothing is asked. Gemini can build, commit, push and merge on its own; git is your undo |

```
neon-bridge mode auto                         # or: ask
neon-bridge approvals push ask                # fine-tune one action: edit, branch, commit, push, merge, task
neon-bridge approvals task deny --project app # per project; deny turns the action off
neon-bridge approvals                         # show what applies
```
Changes apply to a running bridge immediately. Unknown values fall back to `ask`. Git hooks never run from the bridge,
because a hook is code the model could have written.

**What Gemini can't do:** run arbitrary commands, browse the web, force-push, delete branches, read files outside the shared folders,
or read secrets. `.env*`, keys, keystores and SSH, AWS, npm, PyPI, Docker and Terraform credentials are blocked by
default. It can't change neon-bridge's settings either. Only you can add projects, from your terminal.

## Settings file

`~/.neon-bridge/config.json` (on Windows `%USERPROFILE%\.neon-bridge\config.json`). The commands above edit it for
you, and a running bridge picks up changes immediately. If an entry is broken, that project is skipped with a
warning and the rest keep working.

```json
{
  "projects": {
    "my-game": {
      "path": "D:/code/my-game",
      "description": "Godot game; work on branch neon/work",
      "deny": ["assets/private/**"],
      "tasks": { "export": { "command": "godot --headless --export-release Web build/web", "timeoutSec": 600 } }
    },
    "notes": { "path": "D:/code/notes", "readOnly": true }
  },
  "workspaces": ["D:/code/experiments"],
  "deny": ["**/*.sqlite"],
  "tunnel": "tailscale"
}
```

| Key | Default | Meaning |
|---|---|---|
| `projects.<name>` | — | `path` (required), `description`, `deny` (extra glob patterns), `tasks` (`name → command` or `{ command, description, cwd, timeoutSec }`), `readOnly`, `autoTasks` (default `true`), `approvals` |
| `workspaces` | `[]` | Folders whose subfolders are each a project (folders starting with `.` are skipped). Entries are a path or `{ path, readOnly, deny, autoTasks }` |
| `deny` | `[]` | Glob patterns blocked in every project (`**` any depth, `*` within a name). A blocked folder blocks everything inside it |
| `tunnel` / `publicUrl` | `quick` | See [A permanent link](#a-permanent-link-add-the-app-in-gemini-only-once) |
| `readOnly` | `false` | Make every project read-only |
| `mode` | `ask` | Approval mode, `ask` or `auto` (see [Approvals](#approvals-ask-or-auto)) |
| `approvals` | `{}` | Per-action overrides: `{ "push": "ask", "task": "deny" }`. Also allowed inside a project |
| `activity` | `true` | Print one line per action in the bridge window |
| `appName` | your domain's name | Name Gemini shows for the app (`gemini.example.com` → `example`; tunnel links → this PC's name). Set with `neon-bridge name <text>` |
| `autoTasks` | `true` | Detect tasks from project files |
| `port` | `8787` | Local port (loopback only) |
| `allowedOrigins` | `["https://gemini.google.com"]` | Browser origins accepted on `/mcp` |
| `maxFileBytes` | `2097152` | Largest file read or written |
| `cloudflared`, `tailscale`, `ngrok` | program name | Full path, if the program isn't on PATH |

Start-time flags: `--project <name|folder>` (repeatable; share only these this time), `--read-only`, `--port`,
`--tunnel`, `--public-url`, `--config <file>`.

## Security model

- **No inbound connections.** The bridge listens on `127.0.0.1` only, and the tunnel client dials out. There's no port
  forwarding or firewall change, and your IP isn't revealed. The Host header is checked, which blocks DNS rebinding.
- **You approve every connection.** Sign-in is OAuth 2.1 with PKCE (S256), `iss` and resource binding, and audience
  checks on every request. It's gated by a one-time code shown only in your terminal, so knowing the URL isn't
  enough. Five wrong codes lock approval for 15 minutes. Access tokens last 1 hour and live in memory. Refresh tokens
  rotate on every use, expire after 30 days, and are stored hashed. Apps can identify themselves by dynamic
  registration or by a client metadata document. Metadata fetches are https-only, public-address-only (checked at
  connect time), 16 KB and 5 s at most, with no redirects.
- **You approve every build.** A build runs project code that Gemini may have edited, so the prompt shows what will
  run and what changed. Unanswered prompts are declined after 2 minutes. Only one task runs at a time.
- **Each project has its own jail.** Paths are resolved through symlinks and junctions and must stay inside the
  project. Windows aliases (`file::$DATA`, trailing dots, `CON`) are refused. The deny list applies to reads, writes,
  search, listings and diffs. Drive roots, your home folder and neon-bridge's own settings folder can't be shared.
- **Settings live outside every shared folder**, so Gemini can't widen its own access. Some MCP servers let the model
  change its allowed folders; neon-bridge deliberately doesn't.
- **Audit log:** every connection, write, approval and task run goes to `~/.neon-bridge/audit.log` (JSON lines).
- **Limits:** file edits apply as soon as you confirm them in Gemini, so use git. The tunnel provider terminates TLS
  and can see the traffic, as with any site behind it.

## Terms and policies

This section isn't legal advice. Google's current terms come first; read them.

- It uses **Gemini's own custom-app feature**: Gemini is the MCP client and neon-bridge is a remote MCP server.
  Antigravity's terms also allow connecting MCP servers.
- **No Google credentials are touched or reused.** Gemini signs in to *neon-bridge's* own OAuth server.
- **No automation, interception or proxying** of Gemini or Google's services. The model is used only through
  Google's own interface.
- **One person, one bridge.** Each friend runs their own copy on their own PC with their own Google account. Don't
  share your link or approval code, and don't run one bridge for several people.
- **You're responsible for what the agent does.** That's why sign-in, file changes and builds all wait for you, and
  the audit log keeps a record.

## How it was designed

neon-bridge borrows established patterns from tools that solve parts of this problem:

- **Owner-registered roots**, as in the MCP filesystem server's
  [allowed directories](https://unpkg.com/@modelcontextprotocol/server-filesystem@2.3.0/README.md) and Serena's
  [registered projects](https://glama.ai/mcp/servers/oraios/serena/tools/activate_project). MCP's own client "roots"
  mechanism is [deprecated in the 2026-07-28 protocol](https://ruby.sdk.modelcontextprotocol.io/server/roots/), so
  the server keeps its allow-list itself. Unlike Desktop Commander's
  [runtime-editable `allowedDirectories`](https://instagit.com/wonderwhy-er/DesktopCommanderMCP/desktop-commander-mcp-alloweddirectories-security/),
  the model can't change it.
- **Task providers**, as in [VS Code's task auto-detection](https://code.visualstudio.com/api/extension-guides/task-provider):
  build and test commands are found from marker files, so no folder layout is assumed.
- **MCP security guidance**, following the [MCP security best practices](https://modelcontextprotocol.io/specification/2025-11-25/basic/security_best_practices.md)
  and the [OWASP MCP cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html): per-client
  consent, audience-checked tokens with no token passthrough, least privilege, and no sessions.
- **Client ID Metadata Documents**, the [MCP-preferred client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration),
  with dynamic registration kept as a fallback.
- **Tunnels.** For stable URLs without a domain, it follows the published comparisons of
  [Tailscale Funnel, ngrok and Cloudflare Tunnel](https://dev.to/mechcloud_academy/cloudflare-tunnel-vs-ngrok-vs-tailscale-choosing-the-right-secure-tunneling-solution-4inm),
  using Funnel in [foreground mode](https://tailscale.com/kb/1311/funnel) so the exposure ends with the process.
- **Prior art:** [mrkaylabs/easy-mcp](https://github.com/mrkaylabs/easy-mcp) (MIT) showed that Gemini's web app can use
  a local MCP server through a tunnel. neon-bridge is a separate implementation. It adds owner approval for sign-in
  and builds, a symlink-safe jail and deny list, multiple live projects, and no free-form shell.

## Development

```
npm test
```

`node:test` only, with no dependencies. Tests cover the jail, every tool, task detection, live project
registration, workspaces, the CLI, and the full OAuth (DCR + CIMD) and MCP flows over real HTTP.

## License

MIT. See `LICENSE`.

## Troubleshooting: Gemini says "Connecting…" and nothing happens

1. **Watch the bridge window.** Every action Gemini takes prints a line (`· 19:11:14 edit_file [germanium] src/Rules.java 4 ms`).
   No new line while Gemini spins means Gemini sent nothing: the stall is on Gemini's side. Start a new Gemini chat
   (very long chats with large files tend to stall) and ask it to check `git_status` and continue.
2. **A yellow `failed:` line** is an error the bridge returned; the reason is shown.
3. **`~/.neon-bridge/requests.log`** has one line per HTTP request (metadata only, never contents or tokens),
   including rejected ones (401 expired sign-in, 413 too large, 429 too many) and `client closed before the answer`
   when Gemini gave up waiting.
4. **The tunnel's own counters:** `curl http://127.0.0.1:20241/metrics` (Cloudflare) shows total requests and errors
   at Cloudflare's end, independent of the bridge.
