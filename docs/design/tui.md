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

Use the glyph registry in lib/ui.js, the file registry in lib/file-icons.js, local font
lifecycle detection in lib/fonts.js, and the shared fullscreen font workflow in
lib/font-workflow.js. Icon Style supports Automatic, Nerd Font, Standard, and ASCII.
Automatic uses Nerd Font only when visual glyph confirmation matches the active terminal
and font-configuration fingerprint, falling back to Standard otherwise; optional Symbols
Only installation and JSONC fallback configuration preserve the user's primary terminal
typeface. Use TETHER_ASCII=1 for terminals without compatible glyphs. Use Title Case for
known labels, natural case for prose, and exact spelling for paths, commands and identifiers.
Highlight focus across the row and distinguish persistent selection in green. Use cyan
foreground for keys. Preserve rejection controls on approvals.

## Interaction

Home uses / for Settings, U for Projects and H for Help. Settings pairs a flat list
with Details; / inside Settings opens Commands (`tether ` prefilled) without filtering Settings.
Inside Projects and File Browser, / starts search and Esc clears it before going back.
Projects opens registered workspaces and switches authorized projects. Search includes
eligible children. File Browser (n) alone navigates the filesystem, showing Path and Size
columns, the actual browsed directory path as the selectable root row, folder/file-specific
icons, and rounded terminating connectors (╰─). Settings shows Apply and Setup shows Continue →.
Tab cycles in prioritized order through File Browser, Confirmation Action (Apply / Continue →),
Selection, and Drives & Options, skipping disabled actions so Tab → Enter confirms immediately.
Enter toggles a folder or removes a provisional selection. Right opens a directory. Esc with
unsaved provisional changes opens Unsaved Selection (Keep Editing / Discard Changes). Mouse hit
testing uses exact rendered panel rectangles and ignores borders, gaps, and empty selection space.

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
lib/notify.js NotificationCenter isolates Settings and Commands notification scopes from Home
and disposes child scopes and timers on exit so overlay notices never leak onto Home while
app-wide notices remain intact. Schedule Last Active relative to the newest qualifying event.
Preserve exact timestamps even when the visible value stays Now. Connection information belongs in Connect.

## Rendering and verification

Build a complete frame before painting. Compare rows before segmenting graphemes.
Only emit a short text replacement when the cursor column and active style are known.
Use the grapheme path for complex spans. Balance synchronized writes, restore the
terminal on exit and retain the alternate screen during ordinary transitions.
Check [visual examples](preview-0.20.md), [benchmarks](../benchmark-0.20.md) and
[verification limits](../verification.md) separately.
