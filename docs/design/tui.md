# tether TUI design

Short version: copy the calm of Claude Code. Little colour, lots of whitespace discipline, one
obvious thing selected at a time, and a dim hint line that always tells you what the keys do.

## 1. Principles

- One screen, one job. Each screen has a title, a body and a hint line. If you need a second
  job, it is a second screen.
- Dim is the default for anything that is not the thing you act on. Bold is for names and titles only.
- Colour never carries meaning alone. Every colour is paired with a glyph or a word (`✓ ready`, not just green).
- Esc always goes back exactly one level. The hint line says so every time.
- Never wrap a list row. Truncate with `…` so rows stay one line and columns stay aligned.
- Content flows from the top. No vertical centring, no top padding, no boxes around the whole screen.
- Everything works with `NO_COLOR`, `TERM=dumb` and a 60-column window. Fancy is a bonus, not a dependency.

## 2. Tokens

### Glyphs

Width notes are from Unicode East Asian Width classes plus how terminals treat them; "ok" means
single cell in a non-CJK locale on Windows Terminal, VS Code and mintty. Check on real
terminals before release. Ambiguous (A) characters are narrow everywhere we target; only a CJK
locale widens them, and we do not support that.

| Glyph | Use | Width | ASCII fallback |
|---|---|---|---|
| ❯ | selection pointer, prompt | ok (neutral) | `>` |
| ✓ | done, ready, approved | ok (neutral) | `+` |
| ✗ | failed, declined | ok (neutral) | `x` |
| ● | live / connected | ok (A, narrow) | `*` |
| ○ | idle / off | ok (A, narrow) | `o` |
| ↑ ↓ | scroll, "more" | ok (A, narrow) | `^` `v` |
| ← → | switch tab | ok (A, narrow) | `<` `>` |
| ⎿ | result under an entry | ok (neutral), font-dependent | `\` |
| ▔ | full-width rule, top-aligned (U+2594) | ok (A, narrow) | `-` |
| ╌ | dashed rule | ok, rarer font coverage | `-` |
| │ | quote/code gutter | ok (A, narrow) | `\|` |
| · | hint separator | ok (A, narrow) | `-` |
| … | truncation | ok (A, narrow) | `...` |
| ⌕ | search row | patchy font coverage (Consolas) | `/` |
| ⏸ | do not use | emoji-capable, can render 2 cells | the word `paused` |

Never use anything with emoji presentation (⏸ ⚠ ✅ ❌ 🔌 and friends) or a U+FE0F selector:
the app counts one cell, the terminal draws two, and every column to the right shifts. Spell
state with words (`paused`) instead. Ambiguous-width disagreement is the same bug class, which
is why we stay inside the table above.

Fallback switch: use ASCII when `TERM=dumb`, when `TETHER_ASCII=1`, or when the locale is not
UTF-8. `NO_COLOR` alone removes colour only; it does not change glyphs.

### Colour roles (16-colour ANSI only, no 256 or truecolor)

| Role | Code | Used for |
|---|---|---|
| accent | cyan (36) | pointer, selected tab text, URLs |
| success | green (32) | ✓ |
| warning | yellow (33) | approvals waiting, paused |
| error | red (31) | ✗, error text |
| dim | SGR 2 (faint), not grey | metadata, hints, rules |
| selected bg | inverse (SGR 7) | active tab, highlighted transcript row |

Use faint and inverse, not hard-coded greys, so light and dark themes both work. Bold (SGR 1)
for titles and item names. No underline, no italics, no blink.

With `NO_COLOR` (any non-empty value), `TERM=dumb`, or output that is not a TTY: no colour, no
faint. Keep bold and inverse (they are not colour), unless `TERM=dumb`, which gets plain text.
This follows clig.dev and no-color.org.

## 3. Layout grammar

Screen anatomy, top to bottom, with exactly one blank line between blocks:

1. Header: small mark and bold `tether` plus dim version on line one; a dim context line
   (account · host); a dim path. Then one blank line and a full-width `▔` rule; the rule sits at the top of its cell, so the cell itself is the gap below it and no blank line follows.
2. Body: title (bold) with a dim count line under it, then content.
3. Hint line: last line, dim, always present.

Rules:

- No blank line at the very top and none above the header. Content starts on row 1.
- Section headers are bold, followed directly by their rows, with one blank line between sections.
- A rule is full terminal width, dim. Use it under the header, and around the prompt/approval
  block. Do not draw rules between list rows.
- A list row is `pointer · status · name · metadata`, left to right:
  - pointer column: 2 cells, `❯ ` on the selected row, spaces otherwise;
  - status column: 2 cells, one glyph and a space, or blank;
  - name column: bold, padded to the longest name in view (max 28), then truncated with `…`;
  - metadata column: dim, starts at a fixed column so all rows line up, truncated first.
- Detail line: dim, indented to the name column, directly under the selected item only.
- Overflow: show a dim `↓ N more` under the last visible row (and `↑ N more` above when scrolled).
  Add a right-edge scrollbar (`↑`, track `│`, thumb `┃`, `↓`) only when the list is longer than
  twice the visible rows; otherwise the "more" line is enough.
- Width: measure by terminal cells, not string length. Truncate from the right, and on narrow
  terminals drop the metadata column before shortening names. Below 60 columns, drop the
  scrollbar and detail lines.
- Height: lists use the rows left after header and footer. Never scroll the whole screen; scroll
  the list. Redraw by diffing lines so nothing flickers.
- Redraw on resize. Respect the alternate screen: restore the cursor and the main screen on
  every exit path, including crashes.

## 4. Patterns (80 columns)

### Home

```
tether 0.17.0  session germanium
project  germanium  D:\computer-science\minecraft-server-core  +23 read-only
mode     auto · sandbox on
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
● ready · last active 15 min ago

14:44:51  ✓ Google approved
14:46:47  ● supervisor  m1 Loop test 1/3: read .java-version in the active pro…
14:48:43  ✓ read_file  .java-version                                       6ms

h for help · p to pause · a to add a folder · u to switch project · ctrl+c to quit
```

Top-anchored: header, one blank line, rule, status, one blank line, the feed, one blank line, the hint line
directly after the content. The hint line only reaches the last row once the feed fills the
screen; then the feed scrolls above it. There is no text input on Home: tether is driven by
single keys. Keys are the existing ones (h, p/r, a, u, ctrl+c); connect lives inside help (c).
The feed is newest at the bottom; repeated identical lines collapse into one line with ×N.

### Project chooser

```
tether 0.9.2
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔

Switch project
3 projects

 ⌕ Search projects…

  Recent
❯ ✓ minecraft-server-core   D:\computer-science\minecraft-server-core   2m ago
    last: build finished
  ✓ limbus-news-pipeline    D:\computer-science\limbus-news-pipeline    9m ago
  ● tether                  D:\computer-science\tether                  running

  Other
  ○ old-experiments         D:\scratch\old-experiments                  3w ago
  ↓ 4 more

↑/↓ to navigate · enter to select · / to search · esc to go back
```

### Help

```
Help
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔

Navigate
  ↑/↓        move
  enter      select
  esc        go back one level

Anywhere
  ?          this help
  p          switch project
  c          connect another device
  ctrl+c     quit

esc to close
```

Help is a screen, not a floating box. It replaces the body and returns to where you were.

### Connect

```
Connect
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔

Open this on the other device:

  │ https://tether.example/c
  │
  │ Code   4F7K-92QD

Waiting for it to connect…  expires in 9:41

esc to go back · r for a new code · enter when done
```

The code is bold accent. When connected the waiting line becomes `✓ connected` in green and
the footer becomes `enter to continue · esc to go back`.

### Approval prompt

```
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
Run command · from project tether
Asks to run a shell command in D:\computer-science\tether
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  │ npm run build && npm test

Allow this?
❯ 1. Yes
  2. Yes, and don't ask again for npm run
  3. No

esc to decline
```

Tasks use the same block with the task summary in the quote area. y, n and the digits work as
shortcuts, enter picks the highlighted option. The safe choice (No) is never the default for
anything destructive; for everything else the first option is highlighted. An unanswered
approval stays on screen; it never times out into a yes.

### Tabs

tether does not need tabs. Home, projects, connect and help are separate screens with a clear
way back, and there are fewer than five of them. Add tabs only if a single screen grows peer
sections the user flips between constantly (for example Activity / Devices / Log). If it
happens: tab labels in one line, active one inverse, `←/→ to switch` in the hint line.

## 5. Key-hint wording

Format: `key to verb`, joined by ` · `, dim, one line, at most five hints, most important first.

- `↑/↓ to navigate · enter to select · esc to go back`
- Use `esc to close` for overlays and `esc to decline` for approvals. Never `esc to cancel`.
- Say `to` always; do not abbreviate to `Esc:Back`.
- Lowercase key names, `ctrl+c` not `Ctrl-C`. Arrows as ↑/↓/←/→.

Keys mean the same everywhere:

- esc goes back exactly one level. On Home it does nothing except clear the prompt.
- enter confirms the highlighted thing.
- ↑/↓ move, ←/→ switch tabs or move the cursor in text.
- `?` opens help from anywhere except while typing.
- q never quits silently. Where a screen has no text input, q may mean "back" but never "exit".
- ctrl+c quits from anywhere, immediately, after restoring the terminal. If something is
  mid-cleanup, say what a second ctrl+c does (clig.dev).
- Anything destructive asks first. No key deletes or disconnects in one press.

Non-TTY: no TUI at all. Print plain lines, fail with the flag that supplies the missing input
(clig.dev), and respect `--no-input`.

## 6. What not to do

- Do not use emoji or emoji-presentation symbols. Words beat icons when a glyph is risky.
- Do not draw a box border around the screen or around lists. One rule under the header is enough.
- Do not rely on colour alone, and do not use 256-colour or truecolor values or hard greys.
- Do not animate beyond a single spinner, and do not animate at all when not a TTY. Print something
  within 100 ms so it never looks hung.
- Do not shift layout when state changes. A `✓` replaces a `●` in the same column; nothing reflows.

## Sources

- clig.dev, Command Line Interface Guidelines: https://clig.dev/
- NO_COLOR convention: https://no-color.org/
- Unicode East Asian Width (UAX 11): https://www.unicode.org/reports/tr11/tr11-38.html
- Emoji width in terminals (Unicode L2/16-027): https://www.unicode.org/L2/L2016/16027-emoji-terminals-eaw.pdf
- Windows Terminal ambiguous-width discussion: https://github.com/microsoft/terminal/issues/2066
- Owner's screenshots of Claude Code's TUI (layout, glyphs, hint wording).

Not consulted this round: Bubble Tea, Textual, Ink and Codex write-ups. Worth a pass if the spec
needs more backing.
