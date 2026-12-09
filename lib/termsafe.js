'use strict';
// Text that came from Gemini (or from a client's registration) and is printed to the owner's terminal must not be able
// to drive the terminal: no cursor moves, no screen clears, no title or hyperlink (OSC) sequences, no fake lines.
// Pure functions, no imports (lib/supervisor.js may load this file and nothing privileged).

const ESC_SEQUENCES = [
  /\u001b\[[0-?]*[ -/]*[@-~]/g,                    // CSI ... final byte
  /\u001b[\]PX^_][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, // OSC, DCS, SOS, PM, APC up to BEL or ST
  /\u001b[ -/]*[0-~]/g,                            // any other two-byte escape
];
// The 8-bit C1 forms of CSI/OSC (0x9b, 0x9d ...) are C1 controls; they are removed with the rest below.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const LINE_BREAKS = new RegExp('[\\r\\n\\t\\u2028\\u2029]+', 'g'); // from a string: a literal U+2028 would end a regex literal

/** Removes ESC sequences and every C0/C1 control character, turning line breaks and tabs into single spaces. */
function stripControl(value) {
  let s = String(value === undefined || value === null ? '' : value);
  for (const re of ESC_SEQUENCES) s = s.replace(re, '');
  return s.replace(LINE_BREAKS, ' ').replace(CONTROL, '');
}

module.exports = { stripControl };
