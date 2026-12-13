# Tether 0.20.0 visual review

These plain-text frames come from the production renderers with synthetic data. Each group gives the PowerShell command for its color version. Static text omits foreground colors, focus backgrounds and physical terminal timing. The setup and connection fixtures use separate drafts and fake credentials. Resume Setup here dismisses a cancellation prompt. Process restart and live cloud recovery are outside this preview.

Run from the repository root in a UTF-8 terminal. The matrix checks dimensions. It cannot establish that a physical display is free of flashing.

~~~powershell
node scripts/preview-tui.js --list
node scripts/preview-tui.js --all --matrix --verify
node scripts/preview-tui.js --all --matrix --verify --color
~~~

## Home

Compare the empty, first-event and working frames. The minute frame shows the first elapsed minute.

~~~powershell
node scripts/preview-tui.js --screen home,home-empty,home-first,home-disabled,home-starting,home-notification,home-working,home-concurrent,home-awaiting,home-minute,home-paused,home-paused-empty,home-disconnected --size 100x20 --verify --color
~~~

### home (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ● Ready          │
│ 01:34:19  ✓  Listed projects                                  │ │ Last Active  Now              │
│ 01:34:20  ✓  Read package.json                                │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-empty (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ No activity yet. Send a message to get started.               │ │ Session      ● Ready          │
│                                                               │ │ Last Active  ─                │
│                                                               │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-first (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ● Ready          │
│                                                               │ │ Last Active  Now              │
│                                                               │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-disabled (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ Activity feed is off.                                         │ │ Session      ● Ready          │
│                                                               │ │ Last Active  ─                │
│                                                               │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-starting (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ Starting session…                                             │ │ Session      ○ Starting       │
│                                                               │ │ Last Active  ─                │
│                                                               │ │ Google       Disconnected     │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ ╰───────────────────────────────╯
│                                                               │ ╭─ Notification ────────────────╮
│                                                               │ │ ● Starting Cloudflare tunnel. │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Esc Dismiss   Ctrl + C Quit                        │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-notification (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ● Ready          │
│ 01:34:19  ✓  Listed projects                                  │ │ Last Active  Now              │
│ 01:34:20  ✓  Read package.json                                │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ ╰───────────────────────────────╯
│                                                               │ ╭─ Notification ────────────────╮
│                                                               │ │ ✓ Tunnel established.         │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Esc Dismiss   Ctrl + C Quit                        │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-working (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ● Working        │
│ 01:34:19  ✓  Listed projects                                  │ │ Last Active  Now              │
│ 01:34:20  ✓  Read package.json                                │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-concurrent (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ● Working        │
│ 01:34:19  ✓  Listed projects                                  │ │ Last Active  Now              │
│ 01:34:20  ✓  Read package.json                                │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-awaiting (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ● Awaiting Appr… │
│ 01:34:19  ✓  Listed projects                                  │ │ Last Active  Now              │
│ 01:34:20  ✓  Read package.json                                │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-minute (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ● Ready          │
│ 01:34:19  ✓  Listed projects                                  │ │ Last Active  1m Ago           │
│ 01:34:20  ✓  Read package.json                                │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-paused (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ○ Paused         │
│ 01:34:19  ✓  Listed projects                                  │ │ Last Active  Now              │
│ 01:34:20  ✓  Read package.json                                │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Paused           │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   R Resume   H Help   Ctrl + C Quit                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-paused-empty (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ Session is paused.                                            │ │ Session      ○ Paused         │
│                                                               │ │ Last Active  ─                │
│                                                               │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Paused           │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   R Resume   H Help   Ctrl + C Quit                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home-disconnected (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ Waiting for a connection.                                     │ │ Session      ○ Disconnected   │
│                                                               │ │ Last Active  ─                │
│                                                               │ │ Google       Disconnected     │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

## Settings

The selected options are Add Folders, Approval Mode and Windows Sandbox.

~~~powershell
node scripts/preview-tui.js --screen palette,palette-setting,palette-filtered --size 100x20 --verify --color
~~~

### palette (100x20)

~~~text
╭─ Settings ───────────────╮ ╭─ Details ──────────────────────────────────────────────────────────╮
│ Add Folders              │ │ Add Folders                                                        │
│ Projects                 │ │                                                                    │
│ Connect an App           │ │ Open the file browser to share a project folder.                   │
│ Pause Session            │ │                                                                    │
│ Approval Mode            │ │ Group      Projects                                                │
│ Windows Sandbox          │ │ Shortcut   H > A                                                   │
│ Activity Feed            │ │                                                                    │
│ Auto-Detect Tasks        │ │                                                                    │
│ Automatic Update Checks  │ │                                                                    │
│ Icon Style               │ │                                                                    │
│ Check for Updates        │ │                                                                    │
│ Help                     │ │                                                                    │
│ Quit                     │ │                                                                    │
╰──────────────────────────╯ ╰────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select   / Search   Esc Close                                               │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### palette-setting (100x20)

~~~text
╭─ Settings ───────────────╮ ╭─ Details ──────────────────────────────────────────────────────────╮
│ Add Folders              │ │ Approval Mode                                                      │
│ Projects                 │ │                                                                    │
│ Connect an App           │ │ Ask confirms commits, pushes, merges, tasks, and commands; auto    │
│ Pause Session            │ │ approves inside the sandbox.                                       │
│ Approval Mode            │ │                                                                    │
│ Windows Sandbox          │ │ Current    Auto                                                    │
│ Activity Feed            │ │ Default    Ask                                                     │
│ Auto-Detect Tasks        │ │ Scope      Global                                                  │
│ Automatic Update Checks  │ │                                                                    │
│ Icon Style               │ │                                                                    │
│ Check for Updates        │ │                                                                    │
│ Help                     │ │                                                                    │
│ Quit                     │ │                                                                    │
╰──────────────────────────╯ ╰────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select   ←→ Adjust   / Search   Esc Close                                   │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### palette-filtered (100x20)

~~~text
╭─ Settings (2/13) ────────╮ ╭─ Details ──────────────────────────────────────────────────────────╮
│ Windows Sandbox          │ │ Windows Sandbox                                                    │
│ Approval Mode            │ │                                                                    │
│                          │ │ Run commands inside the Windows capability-SID sandbox (writes     │
│                          │ │ restricted to active project).                                     │
│                          │ │                                                                    │
│                          │ │ Current    On                                                      │
│                          │ │ Default    Auto (On)                                               │
│                          │ │ Scope      Global                                                  │
│                          │ │                                                                    │
│                          │ │                                                                    │
│                          │ │                                                                    │
│                          │ │                                                                    │
╰──────────────────────────╯ ╰────────────────────────────────────────────────────────────────────╯
╭─ Search ────────────────────────────────────────────────────────────────────────────────────────╮
│ sand_                                                                                           │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select   ←→ Adjust   Esc Clear                                              │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

## Setup Skills

Select All, then toggle one exception. The focus background is visible in color.

~~~powershell
node scripts/preview-tui.js --screen skills,skills-all,skills-exception --size 80x15 --verify --color
~~~

### skills (80x15)

~~~text
╭─ Skills ───────────╮ ╭─ Details ────────────────────────────────────────────╮
│ Done               │ │ Select All                                           │
│ Select All         │ │ 0 of 4 enabled.                                      │
│ [ ] format         │ │ Review the selection before finishing.               │
│ [ ] review         │ │                                                      │
│ [ ] test-plan      │ │                                                      │
│ [ ] write-docs     │ │                                                      │
╰────────────────────╯ ╰──────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select All   Tab Done   Esc Back   Q Cancel Setup       │
╰─────────────────────────────────────────────────────────────────────────────╯
~~~

### skills-all (80x15)

~~~text
╭─ Skills ───────────╮ ╭─ Details ────────────────────────────────────────────╮
│ Done               │ │ Clear All                                            │
│ Clear All          │ │ 4 of 4 enabled.                                      │
│ [x] format         │ │ Review the selection before finishing.               │
│ [x] review         │ │                                                      │
│ [x] test-plan      │ │                                                      │
│ [x] write-docs     │ │                                                      │
╰────────────────────╯ ╰──────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Clear All   Tab Done   Esc Back   Q Cancel Setup        │
╰─────────────────────────────────────────────────────────────────────────────╯
~~~

### skills-exception (80x15)

~~~text
╭─ Skills ───────────╮ ╭─ Details ────────────────────────────────────────────╮
│ Done               │ │ [ ] review                                           │
│ Select All         │ │ Disabled                                             │
│ [x] format         │ │ Example project skill.                               │
│ [ ] review         │ │                                                      │
│ [x] test-plan      │ │                                                      │
│ [x] write-docs     │ │                                                      │
╰────────────────────╯ ╰──────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Toggle   Tab Done   Esc Back   Q Cancel Setup           │
╰─────────────────────────────────────────────────────────────────────────────╯
~~~

## File Browser

Tab moves from Browser to Selection, Continue and Drives. The drive switch uses Enter on C: and preserves all three folders. The final two frames use Nerd Font and ASCII icons. Use a Nerd Font Mono face to see the private-use glyphs.

~~~powershell
node scripts/preview-tui.js --screen picker,picker-selection,picker-continue,picker-drives,picker-drive-switch,picker-nerd,picker-ascii --size 100x20 --verify --color
~~~

### picker (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ ◈ C:\   ◈ D:\   ◈ E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │ ▸ Roblox-Game                  │
│   ├─ ▸ ./                                                    │ │   C:\Projects                  │
│   ├─ ▸ assets/                                               │ │ ▸ germanium                    │
│ ✓ ├─ ▸ germanium/                                            │ │   D:\code                      │
│   ├─ ▸ minecraft-server/                                     │ │ ▸ tether                       │
│ ✓ ├─ ▸ tether/                                               │ │   D:\code                      │
│   ├─ ▸ tools/                                                │ │                                │
│   ├─ ◦ backup.zip                                   12.40 MB │ │                                │
│   ├─ ⊙ config.json                                   2.13 KB │ │                                │
│   ├─ ◇ index.js                                      3.60 KB │ │                                │
│   └─ ≡ README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   ←→ Browse   Enter Select   Tab Focus   / Search   Esc Back                        │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### picker-selection (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ ◈ C:\   ◈ D:\   ◈ E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │ ▸ Roblox-Game                  │
│   ├─ ▸ ./                                                    │ │   C:\Projects                  │
│   ├─ ▸ assets/                                               │ │ ▸ germanium                    │
│ ✓ ├─ ▸ germanium/                                            │ │   D:\code                      │
│   ├─ ▸ minecraft-server/                                     │ │ ▸ tether                       │
│ ✓ ├─ ▸ tether/                                               │ │   D:\code                      │
│   ├─ ▸ tools/                                                │ │                                │
│   ├─ ◦ backup.zip                                   12.40 MB │ │                                │
│   ├─ ⊙ config.json                                   2.13 KB │ │                                │
│   ├─ ◇ index.js                                      3.60 KB │ │                                │
│   └─ ≡ README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Remove   Tab Focus   Esc Back                                               │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### picker-continue (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ ◈ C:\   ◈ D:\   ◈ E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │ ▸ Roblox-Game                  │
│   ├─ ▸ ./                                                    │ │   C:\Projects                  │
│   ├─ ▸ assets/                                               │ │ ▸ germanium                    │
│ ✓ ├─ ▸ germanium/                                            │ │   D:\code                      │
│   ├─ ▸ minecraft-server/                                     │ │ ▸ tether                       │
│ ✓ ├─ ▸ tether/                                               │ │   D:\code                      │
│   ├─ ▸ tools/                                                │ │                                │
│   ├─ ◦ backup.zip                                   12.40 MB │ │                                │
│   ├─ ⊙ config.json                                   2.13 KB │ │                                │
│   ├─ ◇ index.js                                      3.60 KB │ │                                │
│   └─ ≡ README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ Enter Continue   Tab Focus   Esc Back                                                           │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### picker-drives (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ ◈ C:\   ◈ D:\   ◈ E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │ ▸ Roblox-Game                  │
│   ├─ ▸ ./                                                    │ │   C:\Projects                  │
│   ├─ ▸ assets/                                               │ │ ▸ germanium                    │
│ ✓ ├─ ▸ germanium/                                            │ │   D:\code                      │
│   ├─ ▸ minecraft-server/                                     │ │ ▸ tether                       │
│ ✓ ├─ ▸ tether/                                               │ │   D:\code                      │
│   ├─ ▸ tools/                                                │ │                                │
│   ├─ ◦ backup.zip                                   12.40 MB │ │                                │
│   ├─ ⊙ config.json                                   2.13 KB │ │                                │
│   ├─ ◇ index.js                                      3.60 KB │ │                                │
│   └─ ≡ README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ←→ Navigate   Enter Select   Tab Browser   Esc Back                                             │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### picker-drive-switch (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ ◈ C:\   ◈ D:\   ◈ E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ C:\ (0) ────────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │ ▸ Roblox-Game                  │
│   └─ ▸ ./                                                    │ │   C:\Projects                  │
│                                                              │ │ ▸ germanium                    │
│                                                              │ │   D:\code                      │
│                                                              │ │ ▸ tether                       │
│                                                              │ │   D:\code                      │
│                                                              │ │                                │
│                                                              │ │                                │
│                                                              │ │                                │
│                                                              │ │                                │
│                                                              │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   ←→ Browse   Enter Select   Tab Focus   / Search   Esc Back                        │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### picker-nerd (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│  C:\    D:\    E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │  Roblox-Game                  │
│   ├─  ./                                                    │ │   C:\Projects                  │
│   ├─  assets/                                               │ │  germanium                    │
│ ✓ ├─  germanium/                                            │ │   D:\code                      │
│   ├─  minecraft-server/                                     │ │  tether                       │
│ ✓ ├─  tether/                                               │ │   D:\code                      │
│   ├─  tools/                                                │ │                                │
│   ├─  backup.zip                                   12.40 MB │ │                                │
│   ├─  config.json                                   2.13 KB │ │                                │
│   ├─  index.js                                      3.60 KB │ │                                │
│   └─  README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   ←→ Browse   Enter Select   Tab Focus   / Search   Esc Back                        │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### picker-ascii (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ = C:\   = D:\   = E:\   Name ^   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │ d Roblox-Game                  │
│   |- d ./                                                    │ │   C:\Projects                  │
│   |- d assets/                                               │ │ d germanium                    │
│ + |- d germanium/                                            │ │   D:\code                      │
│   |- d minecraft-server/                                     │ │ d tether                       │
│ + |- d tether/                                               │ │   D:\code                      │
│   |- d tools/                                                │ │                                │
│   |- - backup.zip                                   12.40 MB │ │                                │
│   |- * config.json                                   2.13 KB │ │                                │
│   |- # index.js                                      3.60 KB │ │                                │
│   \- ~ README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue > │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ^v Navigate   <> Browse   Enter Select   Tab Focus   / Search   Esc Back                        │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

## Sharing and Projects

Sharing shows the scope of a detected workspace. Projects opens code, highlights a standalone project and searches both code and web.

~~~powershell
node scripts/preview-tui.js --screen sharing,projects,projects-workspace,projects-standalone,projects-search --size 100x20 --verify --color
~~~

### sharing (100x20)

~~~text
╭─ Share Folders ──────────╮ ╭─ Details ───────────────────────────────────────────────────────────╮
│ ◈ code (3)               │ │ code                                                                │
│ ▸ Roblox-Game            │ │ Path      D:/code                                                   │
│ ▸ personal-website       │ │ Type      Workspace                                                 │
│                          │ │ Projects  3                                                         │
│                          │ │ Current and future child projects with recognized markers.          │
│                          │ │                                                                     │
│                          │ │                                                                     │
│                          │ │ Confirm Sharing →                                                   │
╰──────────────────────────╯ ╰─────────────────────────────────────────────────────────────────────╯
╭─ Controls ───────────────────────────────────────────────────────────────────────────────────────╮
│ Enter Confirm Sharing   Tab Folders   Esc Back                                                   │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### projects (100x20)

~~~text
╭─ Projects ───────────────╮ ╭─ Details ───────────────────────────────────────────────────────────╮
│ ◈ code (3)               │ │ code                                                                │
│ ◈ web (2)                │ │ Path      D:/code                                                   │
│ ▸ Roblox-Game            │ │ Type      Workspace                                                 │
│ ▸ personal-website       │ │ Projects  3                                                         │
│                          │ │ Active    tether                                                    │
│                          │ │                                                                     │
╰──────────────────────────╯ ╰─────────────────────────────────────────────────────────────────────╯
╭─ Controls ───────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Open   / Search   Esc Back                                                   │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### projects-workspace (100x20)

~~~text
╭─ Projects / code ────────╮ ╭─ Details ───────────────────────────────────────────────────────────╮
│ ▸ germanium              │ │ tether                                                              │
│ ▸ minecraft-server       │ │ Workspace  code                                                     │
│ ▸ tether                 │ │ Path       D:/code/tether                                           │
│                          │ │ Type       Project                                                  │
│                          │ │ Access     Read-Write                                               │
│                          │ │ Status     Active                                                   │
╰──────────────────────────╯ ╰─────────────────────────────────────────────────────────────────────╯
╭─ Controls ───────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Switch   / Search   Esc Back                                                 │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### projects-standalone (100x20)

~~~text
╭─ Projects ───────────────╮ ╭─ Details ───────────────────────────────────────────────────────────╮
│ ◈ code (3)               │ │ Roblox-Game                                                         │
│ ◈ web (2)                │ │ Path    C:/Projects/Roblox-Game                                     │
│ ▸ Roblox-Game            │ │ Type    Project                                                     │
│ ▸ personal-website       │ │ Access  Read-Only                                                   │
│                          │ │ Status  Inactive                                                    │
│                          │ │                                                                     │
╰──────────────────────────╯ ╰─────────────────────────────────────────────────────────────────────╯
╭─ Controls ───────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Switch   / Search   Esc Back                                                 │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### projects-search (100x20)

~~~text
╭─ Projects ───────────────╮ ╭─ Details ───────────────────────────────────────────────────────────╮
│ ▸ germanium              │ │ germanium                                                           │
│ ▸ germanium-api          │ │ Workspace  code                                                     │
│                          │ │ Path       D:/code/germanium                                        │
│                          │ │ Type       Project                                                  │
│                          │ │ Access     Read-Only                                                │
│                          │ │ Status     Inactive                                                 │
╰──────────────────────────╯ ╰─────────────────────────────────────────────────────────────────────╯
╭─ Search ─────────────────────────────────────────────────────────────────────────────────────────╮
│ germanium_                                                                                       │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Controls ───────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Switch   Esc Clear                                                           │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

## Selecting and replacing folders

The restored fixture contains the three reviewed selections. Two Enter presses on different rows remove germanium and add minecraft-server. The other selections remain.

~~~powershell
node scripts/preview-tui.js --screen setup-folders,setup-sharing,setup-restored,setup-replaced,setup-revised --size 100x20 --verify --color
~~~

### setup-folders (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ ◈ C:\   ◈ D:\   ◈ E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (0) ────────────────╮
│ Name                                                    Size │ │                                │
│   ├─ ▸ ./                                                    │ │                                │
│   ├─ ▸ assets/                                               │ │                                │
│   ├─ ▸ germanium/                                            │ │                                │
│   ├─ ▸ minecraft-server/                                     │ │                                │
│   ├─ ▸ tether/                                               │ │                                │
│   ├─ ▸ tools/                                                │ │                                │
│   ├─ ◦ backup.zip                                   12.40 MB │ │                                │
│   ├─ ⊙ config.json                                   2.13 KB │ │                                │
│   ├─ ◇ index.js                                      3.60 KB │ │                                │
│   └─ ≡ README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   ←→ Browse   Enter Select   Tab Focus   / Search   Esc Cancel   Q Cancel Setup     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-sharing (100x20)

~~~text
╭─ Share Folders ──────────╮ ╭─ Details ───────────────────────────────────────────────────────────╮
│ ▸ Roblox-Game            │ │ Roblox-Game                                                         │
│ ▸ germanium              │ │ Path  C:/Projects/Roblox-Game                                       │
│ ▸ tether                 │ │ Type  Project                                                       │
│                          │ │ Entire project folder.                                              │
│                          │ │                                                                     │
│                          │ │                                                                     │
│                          │ │                                                                     │
│                          │ │ Continue →                                                          │
╰──────────────────────────╯ ╰─────────────────────────────────────────────────────────────────────╯
╭─ Controls ───────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Tab Continue   Esc Back   Q Cancel Setup                                           │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-restored (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ ◈ C:\   ◈ D:\   ◈ E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │ ▸ Roblox-Game                  │
│   ├─ ▸ ./                                                    │ │   C:\Projects                  │
│   ├─ ▸ assets/                                               │ │ ▸ germanium                    │
│ ✓ ├─ ▸ germanium/                                            │ │   D:\code                      │
│   ├─ ▸ minecraft-server/                                     │ │ ▸ tether                       │
│ ✓ ├─ ▸ tether/                                               │ │   D:\code                      │
│   ├─ ▸ tools/                                                │ │                                │
│   ├─ ◦ backup.zip                                   12.40 MB │ │                                │
│   ├─ ⊙ config.json                                   2.13 KB │ │                                │
│   ├─ ◇ index.js                                      3.60 KB │ │                                │
│   └─ ≡ README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   ←→ Browse   Enter Select   Tab Focus   / Search   Esc Cancel   Q Cancel Setup     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-replaced (100x20)

~~~text
╭─ Drives ────────────────────────────────────────────────────────────────────────────────────────╮
│ ◈ C:\   ◈ D:\   ◈ E:\   Name ↑   Hidden Off                                                     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ D:\code (9) ────────────────────────────────────────────────╮ ╭─ Selection (3) ────────────────╮
│ Name                                                    Size │ │ ▸ Roblox-Game                  │
│   ├─ ▸ ./                                                    │ │   C:\Projects                  │
│   ├─ ▸ assets/                                               │ │ ▸ tether                       │
│   ├─ ▸ germanium/                                            │ │   D:\code                      │
│ ✓ ├─ ▸ minecraft-server/                                     │ │ ▸ minecraft-server             │
│ ✓ ├─ ▸ tether/                                               │ │   D:\code                      │
│   ├─ ▸ tools/                                                │ │                                │
│   ├─ ◦ backup.zip                                   12.40 MB │ │                                │
│   ├─ ⊙ config.json                                   2.13 KB │ │                                │
│   ├─ ◇ index.js                                      3.60 KB │ │                                │
│   └─ ≡ README.md                                     4.80 KB │ │                                │
│                                                              │ │                     Continue → │
╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   ←→ Browse   Enter Select   Tab Focus   / Search   Esc Cancel   Q Cancel Setup     │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-revised (100x20)

~~~text
╭─ Share Folders ──────────╮ ╭─ Details ───────────────────────────────────────────────────────────╮
│ ▸ Roblox-Game            │ │ Roblox-Game                                                         │
│ ▸ tether                 │ │ Path  C:/Projects/Roblox-Game                                       │
│ ▸ minecraft-server       │ │ Type  Project                                                       │
│                          │ │ Entire project folder.                                              │
│                          │ │                                                                     │
│                          │ │                                                                     │
│                          │ │                                                                     │
│                          │ │ Continue →                                                          │
╰──────────────────────────╯ ╰─────────────────────────────────────────────────────────────────────╯
╭─ Controls ───────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Tab Continue   Esc Back   Q Cancel Setup                                           │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

## Editing setup and handling an error

The setup driver edits the tunnel from Cloudflare to Cloudflare Quick, opens Cancel Setup and resumes. A simulated configuration failure offers Retry. The retry returns to cancellation and exits without saving. The discard frame shows the safe default before choosing Discard and Exit.

~~~powershell
node scripts/preview-tui.js --screen setup-tunnel,setup-review,setup-edit,setup-return,setup-cancel,setup-resume,setup-error,setup-discard --size 100x20 --verify --color
~~~

### setup-tunnel (100x20)

~~~text
╭─ Tunnel ───────────╮ ╭─ Details ────────────────────────────────────────────────────────────────╮
│ Cloudflare Quick   │ │ Cloudflare Quick                                                         │
│ Cloudflare Domain  │ │ Instant                                                                  │
│ Tailscale Funnel   │ │ No account                                                               │
│ ngrok              │ │ Temporary URL each run                                                   │
│ Local Only         │ │                                                                          │
╰────────────────────╯ ╰──────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select   Esc Back   Q Cancel Setup                                          │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-review (100x20)

~~~text
╭─ Review Setup ─────╮ ╭─ Details ────────────────────────────────────────────────────────────────╮
│ Shared Folders     │ │ Tunnel                                                                   │
│ Active Project     │ │ Cloudflare                                                               │
│ Tunnel             │ │                                                                          │
│ Approval Mode      │ │                                                                          │
│ Finish Setup       │ │                                                                          │
╰────────────────────╯ ╰──────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Edit   Esc Back   Q Cancel Setup                                            │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-edit (100x20)

~~~text
╭─ Tunnel ───────────╮ ╭─ Details ────────────────────────────────────────────────────────────────╮
│ Cloudflare Quick   │ │ Cloudflare Domain                                                        │
│ Cloudflare Domain  │ │ Permanent URL                                                            │
│ Tailscale Funnel   │ │ Auto DNS setup                                                           │
│ ngrok              │ │ Requires domain on Cloudflare                                            │
│ Local Only         │ │                                                                          │
╰────────────────────╯ ╰──────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select   Esc Back   Q Cancel Setup                                          │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-return (100x20)

~~~text
╭─ Review Setup ─────╮ ╭─ Details ────────────────────────────────────────────────────────────────╮
│ Shared Folders     │ │ Tunnel                                                                   │
│ Active Project     │ │ Cloudflare Quick                                                         │
│ Tunnel             │ │                                                                          │
│ Approval Mode      │ │                                                                          │
│ Finish Setup       │ │                                                                          │
╰────────────────────╯ ╰──────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Edit   Esc Back   Q Cancel Setup                                            │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-cancel (100x20)

~~~text
╭─ Cancel Setup ─────╮ ╭─ Details ────────────────────────────────────────────────────────────────╮
│ Resume Setup       │ │ Resume Setup                                                             │
│ Discard and Exit   │ │ Unconfirmed changes will be discarded.                                   │
│                    │ │ Installed tools, cloud resources and credentials remain.                 │
│                    │ │                                                                          │
│                    │ │                                                                          │
╰────────────────────╯ ╰──────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select   Esc Back                                                           │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-resume (100x20)

~~~text
╭─ Review Setup ─────╮ ╭─ Details ────────────────────────────────────────────────────────────────╮
│ Shared Folders     │ │ Tunnel                                                                   │
│ Active Project     │ │ Cloudflare Quick                                                         │
│ Tunnel             │ │                                                                          │
│ Approval Mode      │ │                                                                          │
│ Finish Setup       │ │                                                                          │
╰────────────────────╯ ╰──────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Edit   Esc Back   Q Cancel Setup                                            │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-error (100x20)

~~~text
╭─ Setup Error ──────╮ ╭─ Details ────────────────────────────────────────────────────────────────╮
│ Retry              │ │ Retry                                                                    │
│ Edit Folders       │ │ Unable to start the tunnel. Check the network and retry.                 │
│ Change Tunnel      │ │                                                                          │
│ Cancel Setup       │ │                                                                          │
│                    │ │                                                                          │
╰────────────────────╯ ╰──────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select   Esc Back   Q Cancel Setup                                          │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-discard (100x20)

~~~text
╭─ Cancel Setup ─────╮ ╭─ Details ────────────────────────────────────────────────────────────────╮
│ Resume Setup       │ │ Resume Setup                                                             │
│ Discard and Exit   │ │ Unconfirmed changes will be discarded.                                   │
│                    │ │ Installed tools, cloud resources and credentials remain.                 │
│                    │ │                                                                          │
│                    │ │                                                                          │
╰────────────────────╯ ╰──────────────────────────────────────────────────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ Navigate   Enter Select   Esc Back                                                           │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

## Connection states

Independent fixtures show waiting, a replacement endpoint, a connected app and Home. They do not exercise a live authorization exchange.

~~~powershell
node scripts/preview-tui.js --screen connect,setup-connect,connect-replaced,connect-ready,home --size 100x20 --verify --color
~~~

### connect (100x20)

~~~text
╭─ Connect ─────────────────────────────────────────────────────╮ ╭─ Steps ───────────────────────╮
│ URL   https://tether.example.test/mcp                         │ │ 1. Open Gemini Web            │
│ Code  ABCDE-FGHIJ                                             │ │ 2. Open Connected Apps        │
│ Waiting for App                                               │ │ 3. Add a Custom App           │
│ Solo  https://tether.example.test/s/tether/mcp                │ │ 4. Enter URL and Code         │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ R New Code   Esc Back                                                                           │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### setup-connect (100x20)

~~~text
╭─ Connect ─────────────────────────────────────────────────────╮ ╭─ Steps ───────────────────────╮
│ URL   https://tether.example.test/mcp                         │ │ 1. Open Gemini Web            │
│ Code  ABCDE-FGHIJ                                             │ │ 2. Open Connected Apps        │
│ Waiting for App                                               │ │ 3. Add a Custom App           │
│ Solo  https://tether.example.test/s/tether/mcp                │ │ 4. Enter URL and Code         │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ R New Code   Esc Back   Q Cancel Setup                                                          │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### connect-replaced (100x20)

~~~text
╭─ Connect ─────────────────────────────────────────────────────╮ ╭─ Steps ───────────────────────╮
│ URL   https://replacement.example.test/mcp                    │ │ 1. Open Gemini Web            │
│ Code  KLMNO-PQRST                                             │ │ 2. Open Connected Apps        │
│ Waiting for App                                               │ │ 3. Add a Custom App           │
│                                                               │ │ 4. Enter URL and Code         │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ R New Code   Esc Back   Q Cancel Setup                                                          │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### connect-ready (100x20)

~~~text
╭─ Connect ─────────────────────────────────────────────────────╮ ╭─ Steps ───────────────────────╮
│ URL   https://tether.example.test/mcp                         │ │ 1. Open Gemini Web            │
│ Connected                                                     │ │ 2. Open Connected Apps        │
│ Solo  https://tether.example.test/s/tether/mcp                │ │ 3. Add a Custom App           │
│                                                               │ │ 4. Enter URL and Code         │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ Enter Close   Esc Back                                                                          │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### home (100x20)

~~~text
╭─ Tether (0.20.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                 │
│ Project  tether  D:\code\tether  +23 Read-Only                                                  │
│ Mode     Auto · Sandbox On                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity ────────────────────────────────────────────────────╮ ╭─ Status ──────────────────────╮
│ 01:34:18  ✓  Read README.md                                   │ │ Session      ● Ready          │
│ 01:34:19  ✓  Listed projects                                  │ │ Last Active  Now              │
│ 01:34:20  ✓  Read package.json                                │ │ Google       Connected        │
│                                                               │ │ Tunnel       Cloudflare       │
│                                                               │ │ Supervisor   Enabled          │
│                                                               │ │ Skills       1 Enabled        │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / Settings   U Projects   P Pause   H Help   Ctrl + C Quit                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

## Help, approval and update

The update prompt shows a previous installation considering this candidate.

~~~powershell
node scripts/preview-tui.js --screen help,approval,update --size 110x20 --verify --color
~~~

### help (110x20)

~~~text
╭─ Tether (0.20.0) ─────────────────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                           │
│ Project  tether  D:\code\tether  +23 Read-Only                                                            │
│ Mode     Auto · Sandbox On                                                                                │
╰───────────────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Shortcuts ─────────────────╮ ╭─ Diagnostics ─────────────────────────────────────────────────────────────╮
│ /         Settings          │ │ ID          tether                                                        │
│ U         Projects          │ │ Hub         127.0.0.1:8787  pid 42                                        │
│ P / R     Pause / Resume    │ │ Supervisor  127.0.0.1:9001                                                │
│ A         Add Folders       │ │ Config      ~/.tether/config.json                                         │
│ C         Connect an App    │ │ Audit       ~/.tether/audit.log                                           │
│ H         Help              │ │                                                                           │
│ Ctrl + C  Quit              │ │                                                                           │
│                             │ │                                                                           │
│                             │ │                                                                           │
│                             │ │                                                                           │
╰─────────────────────────────╯ ╰───────────────────────────────────────────────────────────────────────────╯
╭─ Controls ────────────────────────────────────────────────────────────────────────────────────────────────╮
│ Esc Close   / Settings   A Add Folders   C Connect                                                        │
╰───────────────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### approval (110x20)

~~~text
╭─ Tether (0.20.0) ─────────────────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                           │
│ Project  tether  D:\code\tether  +23 Read-Only                                                            │
│ Mode     Auto · Sandbox On                                                                                │
╰───────────────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Run Command [tether] ──────────────────────────────────────────────╮ ╭─ Details ─────────────────────────╮
│ Asks to run a command in D:\code\tether                             │ │ Project   tether                  │
│                                                                     │ │ CWD       D:\code\tether          │
│   │ npm test                                                        │ │ Exact     npm test                │
│                                                                     │ │ Prefix    npm *                   │
│ Allow this?                                                         │ │                                   │
│ Y  Yes, run once                                                    │ │                                   │
│ A  Yes, and always allow "npm test"                                 │ │                                   │
│ P  Yes, and always allow "npm *"                                    │ │                                   │
│ N  No (Default)                                                     │ │                                   │
│                                                                     │ │                                   │
╰─────────────────────────────────────────────────────────────────────╯ ╰───────────────────────────────────╯
╭─ Controls ────────────────────────────────────────────────────────────────────────────────────────────────╮
│ Y Run Once   A Always Allow   P Allow Prefix   N / Esc Decline                                            │
╰───────────────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

### update (110x20)

~~~text
╭─ Tether (0.19.1) ─────────────────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                                                           │
│ Project  tether  D:\code\tether  +23 Read-Only                                                            │
│ Mode     Auto · Sandbox On                                                                                │
╰───────────────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Install Tether (0.20.0) (current v0.19.1) ─────────────────────────╮ ╭─ Selection ───────────────────────╮
│ ✓ 1. Install v0.20.0 now  runs npm install -g and restarts tether   │ │ Cancel                            │
│ 2. Cancel               stay on current version                     │ │                                   │
│                                                                     │ │ stay on current version           │
│                                                                     │ │                                   │
│                                                                     │ │                                   │
│                                                                     │ │                                   │
│                                                                     │ │                                   │
│                                                                     │ │                                   │
│                                                                     │ │                                   │
│                                                                     │ │                                   │
╰─────────────────────────────────────────────────────────────────────╯ ╰───────────────────────────────────╯
╭─ Controls ────────────────────────────────────────────────────────────────────────────────────────────────╮
│ ↑↓ navigate   Enter select   Esc go back                                                                  │
╰───────────────────────────────────────────────────────────────────────────────────────────────────────────╯
~~~

## Short viewport

The last Settings option is focused.

~~~powershell
node scripts/preview-tui.js --screen palette-scroll --size 90x8 --verify --color
~~~

### palette-scroll (90x8)

~~~text
╭─ Settings ───────────────╮ ╭─ Details ────────────────────────────────────────────────╮
│   ↑ 9 more               │ │ Quit                                                     │
│ Icon Style               │ │ Stop sharing and exit cleanly.                           │
│ Check for Updates        │ │                                                          │
│ Help                     │ │ Group      Session                                       │
│ Quit                     │ │ Shortcut   Ctrl + C                                      │
╰──────────────────────────╯ ╰──────────────────────────────────────────────────────────╯
↑↓ Navigate   Enter Select   / Search   Esc Close
~~~

## Narrow terminal

The empty message uses the short form.

~~~powershell
node scripts/preview-tui.js --screen home-empty,projects-search,setup-folders,setup-review,approval --size 40x10 --verify --color
~~~

### home-empty (40x10)

~~~text
╭─ Tether (0.20.0) ───────────────────╮
│ Session tether  ·  tether  ·  Auto… │
╰─────────────────────────────────────╯
╭─ Activity ──────────────────────────╮
│ No activity yet.                    │
│                                     │
╰─────────────────────────────────────╯
╭─ Controls ──────────────────────────╮
│ / Settings   Ctrl + C Quit          │
╰─────────────────────────────────────╯
~~~

### projects-search (40x10)

~~~text
╭─ Projects ───────────────────────────╮
│ ▸ germanium                          │
│ ▸ germanium-api                      │
│                                      │
╰──────────────────────────────────────╯
╭─ Search ─────────────────────────────╮
│ germanium_                           │
╰──────────────────────────────────────╯
↑↓ Navigate Enter Switch ←→ Details
Esc Clear
~~~

### setup-folders (40x10)

~~~text
  ◈ C:\   ◈ D:\   ◈ E:\   Name ↑
╭─ D:\code (9) ───────────────────────╮
│ Name                           Size │
│   ├─ ▸ ./                           │
│   ├─ ▸ assets/                      │
│   ├─ ▸ germanium/                   │
│ ↓ 7 more                            │
╰─────────────────────────────────────╯
↑↓ Navigate Enter Select Tab Focus
Esc Cancel Q Cancel Setup
~~~

### setup-review (40x10)

~~~text
╭─ Review Setup ──────────────────────╮
│ Shared Folders                      │
│ Active Project                      │
│ Tunnel                              │
│ Cloudflare                          │
╰─────────────────────────────────────╯
╭─ Controls ──────────────────────────╮
│ Enter Edit Esc Back Q Cancel Setup  │
╰─────────────────────────────────────╯
~~~

### approval (40x10)

~~~text
╭─ Tether (0.20.0) ───────────────────╮
│ Session tether  ·  tether  ·  Auto… │
╰─────────────────────────────────────╯
╭─ Run Command [tether] ──────────────╮
│   │ npm test                        │
│ Y/A/P Allow · N/Esc No              │
╰─────────────────────────────────────╯
╭─ Controls ──────────────────────────╮
│ Y/A/P Allow   N/Esc Decline         │
╰─────────────────────────────────────╯
~~~

## Minimum viewport

Check the available cancellation and refusal controls.

~~~powershell
node scripts/preview-tui.js --screen setup-folders,setup-cancel,approval --size 30x7 --verify --color
~~~

### setup-folders (30x7)

~~~text
  ◈ C:\   ◈ D:\   ◈ E:\
╭─ D:\code (9) ─────────────╮
│   ├─ ▸ ./                 │
│   ├─ ▸ assets/            │
╰───────────────────────────╯
Enter Select Tab Focus
Esc Cancel Q Cancel Setup
~~~

### setup-cancel (30x7)

~~~text
╭─ Cancel Setup ────────────╮
│ Resume Setup              │
│ Unconfirmed changes will  │
╰───────────────────────────╯
╭─ Controls ────────────────╮
│ Enter Select Esc Back     │
╰───────────────────────────╯
~~~

### approval (30x7)

~~~text
Tether (0.20.0) · tether · A…
╭─ Run Command [tether] ────╮
│ Run in D:\code\tether     │
│   │ npm test              │
│ Y/A/P Allow · N/Esc No    │
╰───────────────────────────╯
Y/A/P Allow   N/Esc Decline
~~~
