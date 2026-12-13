# Tether terminal design

See the [production frames and commands](preview-0.20.md). Run
`node scripts/review-tui.js` in a UTF-8 terminal to refresh the examples.

## Composition

Use one independently enclosed rounded panel per functional region. Allow one horizontal
cell inside the border and between neighbors. Stack without blank rows. Put titles
in the border and align metadata values. Keep spare viewport height in Activity.
Budget for the longest label, the value and the one-cell gap in compact Status.
Use the available width for paths in Diagnostics after allocating Shortcuts.

## Tokens and type

Use the glyph registry in lib/ui.js and the file registry in lib/file-icons.js.
Standard, Nerd Font and ASCII icons use the selected font convention. Private-use
icons assume a mono font. Use TETHER_ASCII=1 for terminals without compatible glyphs.
Use Title Case for known labels, natural case for prose and exact spelling for paths,
commands and identifiers. Highlight focus across the row and distinguish persistent
selection in green. Use cyan foreground for keys. Preserve rejection controls on approvals.

## Interaction

Home uses / for Settings, U for Projects and H for Help. Settings pairs a flat list
with Details. Inside lists / starts search and Esc clears it before going back.
Projects opens registered workspaces and switches authorized projects. Search includes
eligible children. File Browser alone navigates the filesystem. Tab cycles through
Browser, Selection, Continue and Drives & Options, skipping disabled regions.
Enter toggles a folder or removes a provisional selection. Right opens a directory.

Setup retains a draft through sharing review and connection choices. Back restores the
prior editor. Q opens cancellation outside text input. Resume Setup keeps the draft.
In Skills, Enter or Space toggles in place, Select All becomes Clear All, and Tab
returns to Done. Finish Setup saves local choices before connection completion.
Persistent provider operations and previously saved configuration survive cancellation.
Restart after interruption uses committed data. There is no persisted editor draft.

## Activity and notifications

Home keeps identity, project, mode and version in the header. Status owns readiness
and relative time. Activity begins with a muted one-line invitation only when usable.
Real events replace it. Transient operational notices occupy space below Status.
Schedule Last Active relative to the newest qualifying event. Preserve exact timestamps
even when the visible value stays Now. Connection information belongs in Connect.

## Rendering and verification

Build a complete frame before painting. Compare rows before segmenting graphemes.
Only emit a short text replacement when the cursor column and active style are known.
Use the grapheme path for complex spans. Balance synchronized writes, restore the
terminal on exit and retain the alternate screen during ordinary transitions.
Check [visual examples](preview-0.20.md), [benchmarks](../benchmark-0.20.md) and
[verification limits](../verification.md) separately.
