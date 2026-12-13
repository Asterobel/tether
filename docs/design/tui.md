# Tether terminal design

This is the interaction and layout reference for Home, Commands & Settings, Help, Connect,
the project chooser, File Browser, approvals, T3 Code setup and updates.

## Composition

`lib/frame.js` computes the dashboard metrics before callers choose which content fits.
Use the same metrics for viewports, hit testing and painting. Compose independent panels with
`renderPanel`, `hstack`, `vstack` and `renderDashboard`. Each top edge carries the title and
optional count or metadata. Each panel owns all four edges. Adjacent panels share no rules.
Use one cell between columns, no extra rows between panels, one cell inside each vertical
edge and no vertical padding. Align labels to the widest visible label in their group.

Reserve the last terminal column to avoid wrapping. At 84 usable columns and six body rows,
a screen with a side panel can split. The side gets 34% rounded down, bounded to 28–40 cells.
The main panel gets the remainder after the gutter. Enclose Header and Controls separately.
At 9–12 rows compact the header. At eight or fewer use a single borderless line. Controls can
collapse to one row to keep the decision or selection visible. Below 30×7 fullscreen shows
the resize message. Inline operation (`TETHER_ALTSCREEN=0`) shares the actions and uses
flowing text and erasable lists.

## Tokens and type

Use `lib/ui.js` for glyphs and theme roles. Thin rounded corners are `╭ ╮ ╰ ╯` with `─ │`
edges. ASCII uses `+ - |` (`TETHER_ASCII=1` or `TERM=dumb`). Use subdued borders, cyan
for emphasis, green for success, yellow for warnings and red for errors. Preserve meaning
without colour. Measure and clip terminal cells with frame helpers, ignoring ANSI escapes,
accounting for wide and combining characters, and preserving styling. Avoid JS string length
for display geometry.

Write `Tether (version)`, capitalize field labels such as Session, Project and Mode, and
preserve acronyms such as URL and ID. Keep shortcuts and commands lowercase. Preserve the
spelling of user data. Show session, project, path, reference count, approval mode, sandbox
and live status. Before connection, show the URL and code where space permits.

## Interaction

Home orders `/ commands`, `u switch project`, `p pause`, `h help`, optional `esc dismiss`
and `ctrl+c quit`. Substitute `r resume` while paused. Omit unavailable actions. Drop
dismiss, help, pause and switch in that order as width shrinks. Keep the remaining order.

The palette searches actions and individual preferences. Details shows the current value,
default, scope and guidance when space permits. Enter changes a preference in place.
Esc clears a query before closing. In the File Browser, / searches the directory.
See [preferences and session status](../reference.md#preferences-and-session-status).

Keep the rejection or cancellation choice visible on decision screens. Reduce explanatory
text first. On an approval, Enter and Esc deny. An update needs confirmation and exclusive
request admission after confirmation. A busy session must refuse installation.

## Activity and notifications

`lib/session-state.js` tracks calls by handle per session. Paused takes precedence over
awaiting approval, working, ready and disconnected. Display concurrent counts and refresh
relative time at its next boundary. A passive supervisor wait does not keep the session
working. Hiding the feed leaves status tracking active. Use verified transport identity
for attribution. OAuth activity timestamps are coalesced and flushed on shutdown.

`lib/notify.js` owns one expiring message. Repeats increase its count. Routine messages
last 3 seconds, warnings and errors 7, and updates 8. Dismiss on Home with Esc. With enough
space, split Connections vertically without moving Header, Activity or Controls. Restore the
whole side on dismissal or expiry. In one column stack the notice below Activity if it fits.
A very short layout can omit the panel. There is no permanent notice area or idle expiry timer.

## Rendering and verification

`lib/fullscreen.js` paints Home and `lib/listview.js` paints interactive blocks. Compare
fitted rows with the previous frame. Position and clear only changed rows. Identical
fullscreen frames emit nothing. A resize clears the screen and invalidates both caches,
including when the final dimensions are unchanged. Restore raw mode, cursor and the
original buffer on exit.

Run `node scripts/preview-tui.js --matrix --all --verify` for fixture bounds and
`node scripts/preview-tui.js --screen home-notification,approval --size 100x18` to inspect
the examples below. Run `node scripts/bench-tui.js --compare-head` for five fresh-process
pairs against a Git archive of HEAD. [Measurements and limits](../verification.md)
separate Home from block rendering. Review goldens and exercise input separately.

## Renderer examples

These deterministic fixtures use the production renderers with colour disabled.

```text
=== HOME-NOTIFICATION (100x18) OK ===
╭─ Tether (0.19.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                                  ● ready · last active just now │
│ Project  tether  D:\code\tether            +22 read-only                                      │
│ Mode     auto · sandbox on                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Activity (4) ────────────────────────────────────────────────╮ ╭─ Connections (1) ─────────────╮
│ 22:01:12  ✓ read_file  lib/frame.js  4ms                      │ │ Google      connected         │
│ 22:01:14  ✓ edit_file  lib/screen.js  11ms                    │ │ Tunnel      cloudflare        │
│ 22:01:15  ✓ read_file ×3                                      │ │ Supervisor  enabled           │
│ 22:01:18  ✓ run_command  node --test  420ms                   │ │ T3 Code     off               │
│                                                               │ │ Skills      2 enabled         │
│                                                               │ ╰───────────────────────────────╯
│                                                               │ ╭─ Notification ────────────────╮
│                                                               │ │ ✓ Approval mode set to auto   │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ / commands   u switch project   p pause   h help   esc dismiss   ctrl+c quit                    │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯

=== APPROVAL (100x18) OK ===
╭─ Tether (0.19.0) ───────────────────────────────────────────────────────────────────────────────╮
│ Session  tether                                               ● awaiting approval · run_command │
│ Project  tether  D:\code\tether            +22 read-only                                      │
│ Mode     auto · sandbox on                                                                      │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
╭─ Run command [tether] ────────────────────────────────────────╮ ╭─ Details ─────────────────────╮
│ Asks to run a command in D:\code\tether                     │ │ Project   tether              │
│   │ npm test                                                  │ │ CWD       D:\code\tether      │
│ Allow this?                                                   │ │ Exact     npm test            │
│   y  Yes, run once                                            │ │ Prefix    npm *               │
│   a  Yes, and always allow "npm test"                         │ │                               │
│   p  Yes, and always allow "npm *"                            │ │                               │
│ ❯ n  No                                                       │ │                               │
│                                                               │ │                               │
╰───────────────────────────────────────────────────────────────╯ ╰───────────────────────────────╯
╭─ Controls ──────────────────────────────────────────────────────────────────────────────────────╮
│ y run once   a always allow   p allow prefix   n / esc decline                                  │
╰─────────────────────────────────────────────────────────────────────────────────────────────────╯
```
