# T3 Code Integration Guide

> **Status** — T3 Code compatibility is optional and off by default (`"t3code": false`). Tether loads the integration on demand. Automated tests use local clients. Live T3 Code desktop and native provider testing remains open.

Tether lets you pair **T3 Code** with your local projects, skills, approvals, and Windows sandbox **without installing Gemini CLI** and **without wrapping Google OAuth or relaying prompts into Gemini web**.

---

## Architecture: How the Three Layers Fit Together

Each layer has one clear responsibility:

- **T3 Code** is the primary conversational and development interface.
- **T3 Code's native AI provider** (Antigravity, OpenCode, Codex, or Claude Code) is the intelligence and multi-agent orchestration layer.
- **Tether** is the lightweight local infrastructure layer providing jailed project access, read-only reference projects, enabled skills, terminal approvals, pause/cancellation, and the Windows capability-SID sandbox.

```text
+-------------------------------------------------------------------+
|  T3 Code (Primary Conversational & Development Interface)         |
|  - Native AI provider (Antigravity / OpenCode / Codex / Claude)   |
|  - Built-in multi-agent delegation (create_threads, delegate_task)|
|  - Own native tools (governed by T3 Code's permission mode)       |
+------------------------------+------------------------------------+
                               |
          +--------------------+--------------------+
          | MCP Gateway (stdio)                     | Optional Local ACP (stdio)
          | Settings -> Tools                       | Settings -> Providers
          v                                         v
+--------------------------+              +--------------------------+
|  tether mcp-stdio        |              |  tether acp              |
|  (feature-gated: -32001  |              |  (feature-gated: -32001  |
|   when t3code is off)    |              |   when t3code is off)    |
+------------+-------------+              +------------+-------------+
             |                                         |
             | Authenticated 127.0.0.1 loopback        | Authenticated 127.0.0.1 loopback
             | POST /sessions/<id>/mcp (never tunneled)| GET /status, /reports; POST /pause, /resume
             v                                         v
+-------------------------------------------------------------------+
|  Tether Hub & Worker Terminal (Lightweight Local Infrastructure)  |
|  - Path jail & BASE_DENY (.env, SSH keys, credentials, .git)      |
|  - Active project (writable) vs reference projects (read-only)    |
|  - Terminal approvals (y/a/p/n), live activity feed, pause switch |
|  - Windows capability-SID sandbox & AbortSignal process kill      |
|  - Enabled Tether skills (load_skill)                             |
+-------------------------------------------------------------------+
```

When **T3 Code Compatibility** is disabled (the default), Tether does not load `lib/t3code.js`, `lib/mcp-stdio.js`, or `lib/acp.js` at startup, exposes no T3 Code routes (`404`), keeps the compatibility preference searchable and hides setup actions, and runs no local tool probing.

---

## Step-by-Step Setup Walkthrough

### Prerequisites

- **Node.js 20+** and **Git**
- **Tether v0.19.0+**
- **T3 Code** desktop app
- **No Gemini CLI installation required**

### Step 1: Install or update Tether

Install from a downloaded GitHub Release tarball (npm 12+: allow the tarball's absolute path; on Windows PowerShell use `npm.cmd`):

```powershell
npm.cmd install -g --allow-scripts="C:\Downloads\tether-0.19.0.tgz" ./tether-0.19.0.tgz
```

Or install directly from the GitHub release tag:

```powershell
npm.cmd install -g --allow-git=root --allow-scripts=github:Asterobel/tether github:Asterobel/tether#v0.19.0
```

On macOS/Linux, replace `npm.cmd` with `npm`.

Start Tether inside a project folder (first launch runs the guided setup to share your folder):

```sh
cd /path/to/your-project
tether
```

### Step 2: Enable T3 Code Compatibility in Tether

Inside the running Tether terminal:

1. Press `/` (or `Ctrl+P` / `Ctrl+K`) to open the **Command Palette**.
2. Search for **T3 Code compatibility**.
3. Press Enter to switch it on. Clear the search with Esc to find the diagnostics action.
4. Select **T3 Code setup & diagnostics** (or press `h` then `t` from Home) to view copy-ready commands and on-demand local tool detection (`t3`, `agy`, `opencode`, `claude`, `codex`).

CLI equivalent (can be run from any terminal):

```sh
tether t3code enable
tether t3code doctor
```

Enabling persists `"t3code": true` in `~/.tether/config.json` and activates the Hub's local loopback MCP route immediately without restarting Tether.

### Step 3: Register Tether in T3 Code's MCP Gateway

This gives **every** T3 Code provider (Antigravity, OpenCode, Codex, Claude Code) access to your Tether tools and skills:

1. Open T3 Code and go to **Settings → Tools** (MCP Gateway).
2. Add a **stdio** MCP server:
   - **Name:** `tether`
   - **Command:** `tether`
   - **Arguments:** `mcp-stdio`
3. *(Optional, for multiple open Tether terminals)* Pin a specific terminal session by setting **Arguments** to:
   - `mcp-stdio`, `--session`, `<session-id>`
   - Run `tether sessions` in a terminal to see active session IDs. You can also pass `--cwd <path>` to target a specific project directory.

### Step 4: (Optional) Add Local ACP Session Control in T3 Code

If you want to check Tether status, read reports, or pause/resume Tether directly from a T3 Code thread:

1. Go to **Settings → Providers → Add provider → Show more → Local ACP command**.
2. Set:
   - **Name:** `Tether (Local Control)`
   - **Executable:** `tether`
   - **Arguments:** `acp` (or `acp`, `--session`, `<session-id>`)
3. Available slash commands inside that thread:
   - `/status` — show linked session, active project, pause state, and open questions
   - `/reports` or `/reports r1` — list or read stored reports
   - `/pause [reason]` / `/resume` — toggle supervisor pause
   - `/session [id]` — inspect or switch the linked Tether session

> `tether acp` is strictly a local session control plane over `127.0.0.1`. It does **not** relay regular chat prompts into Gemini web.

### Step 5: Select an Officially Supported AI Provider in T3 Code

Choose any native T3 Code provider that fits your account and data-privacy needs (none requires Gemini CLI):

#### Option A: Native Google Antigravity (`Settings → Providers → Antigravity`)
- **Best for:** Using your existing Google account (Google AI Pro / Ultra), Enterprise account, or API key directly in T3 Code.
- **Why it works:** T3 Code is officially recognized (`t3-code`) by Antigravity's runtime.
- **Data note:** Under consumer Google Antigravity terms, interactions may be used to improve Google products unless telemetry is disabled in settings (or you use Gemini for Business/Enterprise).

#### Option B: Native OpenCode (`Settings → Providers → OpenCode`)
- **Paid API credits (recommended for private/commercial code):** Claim your monthly Google AI Studio API credits (Google AI Pro: $10/mo; Google AI Ultra: $40/mo Ultra 5x or $100/mo Ultra 20x; requires a $5 initial Prepay deposit with a positive paid balance; credits are valid for 12 months) and configure `GEMINI_API_KEY` under Paid Services terms.
- **Temporary 30-day AI Ultra Pilot (through Jan 9, 2027):** Personal `@gmail.com` Google AI Ultra primary subscribers (paying family manager only — not AI Pro/Plus, not shared family members, not Google Workspace) can use OpenCode under Google's Eligible Coding Agents pilot (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite`). Pilot usage is governed by **Unpaid Services** terms (do not use for confidential or enterprise code).

#### Option C: Codex or Claude Code
- Any Codex or Claude Code provider configured in T3 Code can also call Tether's MCP Gateway directly.

#### Option D: Gemini Web + T3 Code OAuth MCP (Dual Connected Apps)
- If you prefer driving conversations from the **Gemini web app** while still delegating into T3 Code threads:
  1. In T3 Code, press `Ctrl+K` → **Use T3 Code in another app (MCP)** (`Settings → Sharing & access`) and choose **Supervised** or **Full access**.
  2. In Gemini web (**Settings → Personal Intelligence → Connected Apps → Add a custom app**), add both Tether and T3 Code's OAuth MCP URL as separate Connected Apps.
  3. Every turn is initiated by you in Gemini web; Gemini can inspect your repos via Tether and launch/read T3 Code threads (`t3_thread_list`, `t3_thread_launch`, `t3_thread_wait`, `t3_thread_read`).

---

## Configuring a Neon-Style Orchestrator (Without Prohibited Prompt Injection)

Tether never injects system prompts into Google's authentication flow or wraps provider credentials. Instead, reproduce Neon's working methodology using **officially supported** instructions and skills:

1. **Repository instructions (`AGENTS.md`):** Place your project rules, architecture notes, and working methodology in the repo's `AGENTS.md` so T3 Code's native agent reads them automatically.
2. **Native provider skills:** For T3 Code's Antigravity provider, place reusable skill folders in `.gemini/skills`, `.agents/skills`, or `.agent/skills` (project-scoped) or `~/.gemini/config/skills` / `~/.gemini/antigravity-cli/skills` (global).
3. **Tether skills (`load_skill`):** Enable skills once in Tether so **any** provider connected through Tether's MCP Gateway can load them on demand:
   ```sh
   tether skills list
   tether skills enable deterministic-agent-engineering
   ```
   Tether automatically advertises enabled skills in its MCP `INSTRUCTIONS` block and serves their `SKILL.md` (and bundled files inside the skill folder) through `load_skill`.

### Multi-Agent Delegation (Parallel & Sequential Coordination)

Inside a T3 Code thread, your chosen orchestrator (for example, Antigravity or OpenCode) uses T3 Code's native orchestration tools (`create_threads`, `delegate_task`, `task_status`, `task_cancel`, `t3_worktree_status`, `t3_worktree_handoff`) to coordinate Codex, Claude Code, and other available providers while using Tether for shared project inspection, skills, and sandboxed execution:

- **Parallel investigation:** Launch separate threads in T3 Code for independent read-only research, test diagnosis, or subsystem exploration, then synthesize findings in the main orchestrator thread.
- **Sequential implement → review → validate:** Delegate an implementation patch to Codex or Claude Code in a worktree, inspect the resulting diff and cross-check against reference projects via Tether (`read_file`, `search`, `git_diff`), and run tests through Tether (`run_task` / `run_command`) behind your approvals and sandbox.

### Example Prompts to Try in T3 Code

**1. Verify the integration (read-only):**
> Discover the available Tether MCP tools, call `list_projects` to identify the active writable project and read-only reference projects, and call `load_skill` for `deterministic-agent-engineering`. Inspect `README.md` and `git_status` without modifying any files or running privileged commands.

**2. Cross-project reference lookup + scoped edit:**
> Read the relevant API contract from our read-only reference project `<ref-project>` using Tether's `read_file` and `search`, then propose a minimal patch for the active project `<active-project>`. Explain the risk level and verification plan before making edits.

**3. Parallel multi-agent delegation with review:**
> Break this task into two independent subtasks: delegate the backend test audit to Codex and the UI regression check to Claude Code using T3 Code's delegation tools. Track both with `task_status`, review their diffs against our `AGENTS.md` rules, consolidate any conflicts, and verify with `run_task`.

---

## Tether Capabilities, Security & Permission Boundaries

### What Tether Enforces vs. What T3 Code Enforces

Connecting Tether via MCP does **not** restrict a T3 Code agent's own built-in tools. Keep this boundary clear:

| Capability / Control | Calls Routed Through Tether MCP (`tether mcp-stdio`) | Native T3 Code Agent Tools (built-in file/terminal) |
|---|---|---|
| **Path jail & `BASE_DENY`** (`.env*`, SSH keys, `.git`, credentials) | Enforced by Tether | Governed by T3 Code |
| **Active project vs. read-only reference projects** | Enforced by Tether (`tether use <name>` or `u`) | Governed by T3 Code |
| **Approval prompts (`y`/`a`/`p`/`n`)** | Enforced in Tether terminal | Governed by T3 Code's permission mode |
| **Windows capability-SID command sandbox** | Enforced by Tether on `run_command` | Governed by T3 Code |
| **Pause kill-switch & `AbortSignal` cancel** | Enforced by Tether (kills running `run_command` trees) | Governed by T3 Code |
| **Audit logging (`~/.tether/audit.log`)** | Recorded by Tether | Recorded by T3 Code |

> **Recommendation:** T3 Code defaults to `Full access` for native agent tools. Switch T3 Code's permission mode to **Supervised** or **Auto** if you want confirmation prompts on native T3 Code edits and shell commands alongside Tether's approvals.

### Session Isolation & Offline Fallback

- **Live Tether running:** `tether mcp-stdio` routes over authenticated `127.0.0.1` Hub loopback (`POST /sessions/<id>/mcp`, never exposed on the public/tunneled port).
  - Multiple open Tether terminals match by `cwd` or require `--session <id>` (ambiguous matches fail closed with `-32002`).
  - Terminals started with `--isolated` return `403` and cannot be reached through `mcp-stdio`.
  - A `cwd` inside a registered project different from the only active Tether terminal refuses cross-project routing (`-32002`).
- **Offline fallback (no live Tether Hub and no `--session` pinned):** `tether mcp-stdio` fails closed to local **read-only** Tether tools over registered projects only. All write tools (`write_file`, `edit_file`, `delete_file`, git mutations) are omitted, and `.env`/secret `BASE_DENY` and path jails remain enforced.

---

## Google Terms Compliance & Subscription Reference

Tether never automates `gemini.google.com`, never extracts cookies, never wraps personal Google OAuth tokens, and never requires Gemini CLI.

| Integration Surface | Eligibility & Billing | Policy / Source (Dec 2026) |
|---|---|---|
| **T3 Code Antigravity Provider** | Personal Google account (AI Pro / Ultra), Enterprise, or API key | [T3 Code Antigravity Docs](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md) (Dec 9, 2026); [Google Antigravity Terms](https://antigravity.google/terms/) |
| **OpenCode + Claimed AI Studio Credits** | Personal `@gmail.com` AI Pro ($10/mo) or AI Ultra ($40–$100/mo) primary subscriber; $5 Prepay deposit required; Paid Services terms | [Google AI Plans](https://aistudio.google.com/docs/google-ai-plans); [Credits Guide](https://aistudio.google.com/learn/use-google-ai-plan-credits-in-ai-studio) (Dec 9, 2026) |
| **OpenCode + AI Ultra Eligible Coding Agents Pilot** | Temporary 30-day pilot through Jan 9, 2027; personal `@gmail.com` AI Ultra primary subscriber only; Unpaid Services terms | [Google Blog](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/) (Dec 9, 2026); [AI Studio Guide](https://aistudio.google.com/learn/use-google-ai-ultra-in-coding-tools) |
| **T3 Code OAuth MCP + Gemini Web** | Personal Google account with Gemini Connected Apps; human-driven turns | [T3 Code Outside Agents Docs](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) (Dec 11, 2026) |
| **Standalone `gemini-cli` (`oauth-personal`)** | Deprecated for individuals, AI Pro, and AI Ultra on June 18, 2026; not used by Tether | [Gemini Code Assist Individuals Deprecation](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals) |

---

## Troubleshooting

- **JSON-RPC error `-32001` (`T3 Code compatibility is disabled`):** Enable compatibility in Tether (`/` → **T3 Code compatibility**) or run `tether t3code enable`.
- **JSON-RPC error `-32002` (multiple sessions or cross-project refusal):** Start `tether` inside the same project folder T3 Code opened, or pass `--session <id>` in T3 Code's MCP server arguments (check IDs with `tether sessions`).
- **Write tool missing or refused (`read-only`):**
  - If Tether is not running, `tether mcp-stdio` falls back to read-only mode — start `tether` in your project folder for writable access.
  - If Tether is running on a different project, press `u` in Tether (or run `tether use <name>`) to make the target project active.
- **Check setup & detected tools:** Open `/` → **T3 Code setup & diagnostics**, or run `tether t3code doctor`.
- **Inspect logs:** Check `~/.tether/audit.log` and `~/.tether/requests.log`.

---

## Disabling T3 Code Compatibility Completely

Press `/` (or `Ctrl+P`) → **T3 Code compatibility** → switch **off**, or run:

```sh
tether t3code disable
```

Disabling immediately:
1. Persists `"t3code": false` in `~/.tether/config.json`.
2. Syncs the running Hub against `config.json` so `POST /sessions/<id>/mcp` returns `404`.
3. Aborts all in-flight T3 Code loopback MCP requests and terminates any active `run_command` subprocess trees started by them (withholding output).
4. Rejects any further `tether mcp-stdio` or `tether acp` calls with `-32001` and closes their sessions.
5. Hides setup actions while keeping the compatibility preference searchable while leaving regular Tether / Gemini web sessions running untouched.
