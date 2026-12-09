'use strict';
// Raw-terminal key parser: bytes in, key objects out. Handles escape sequences split across chunks, SS3 (ESC O) arrows,
// modified arrows (ESC [ 1 ; 5 A), Alt+key and lone Esc (resolved by flush() after a short timeout, not 500 ms).

const CSI_NAMES = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'tab' };
const TILDE_NAMES = { 1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end' };
const ESCAPE = { name: 'escape', str: '\x1b' };

function charKey(ch) {
  switch (ch) {
    case '\r': return { name: 'return', str: '\r' };
    case '\n': return { name: 'enter', str: '\n' };
    case '\t': return { name: 'tab', str: '\t' };
    case '\x7f': case '\b': return { name: 'backspace', str: '' };
    case ' ': return { name: 'space', str: ' ' };
    default: break;
  }
  const code = ch.charCodeAt(0);
  if (code >= 1 && code <= 26) return { name: String.fromCharCode(code + 96), str: '', ctrl: true };
  if (code < 32 || code === 127) return { name: undefined, str: '' };
  const lower = ch.toLowerCase();
  return { name: lower, str: ch, shift: ch !== lower };
}

function csiKey(kind, params, final) {
  const mods = Number((params.split(';')[1] || 1)) - 1;
  const mod = mods > 0 ? { shift: !!(mods & 1), meta: !!(mods & 2), ctrl: !!(mods & 4) } : {};
  let name;
  if (final === '~') name = TILDE_NAMES[Number(params.split(';')[0])];
  else if (kind === 'O' && 'PQRS'.includes(final)) name = `f${'PQRS'.indexOf(final) + 1}`;
  else name = CSI_NAMES[final];
  return name ? { name, str: '', ...mod } : null; // unknown sequences are swallowed, never mistaken for Esc
}

function createKeyParser() {
  let buf = '';
  return {
    /** Feeds a chunk; returns the complete keys. An incomplete trailing sequence stays buffered. */
    feed(data) {
      buf += data;
      const keys = [];
      let i = 0;
      while (i < buf.length) {
        const ch = buf[i];
        if (ch !== '\x1b') { keys.push(charKey(ch)); i++; continue; }
        if (i + 1 >= buf.length) break;
        const n = buf[i + 1];
        if (n === '[' || n === 'O') {
          let j = i + 2;
          while (j < buf.length && buf.charCodeAt(j) >= 0x20 && buf.charCodeAt(j) <= 0x3f) j++;
          if (j >= buf.length) break;
          const k = csiKey(n, buf.slice(i + 2, j), buf[j]);
          if (k) keys.push(k);
          i = j + 1;
        } else if (n === '\x1b') { keys.push({ ...ESCAPE }); i++; }
        else { keys.push({ ...charKey(n), meta: true }); i += 2; }
      }
      buf = buf.slice(i);
      return keys;
    },
    /** True while bytes wait for the rest of a sequence. */
    pending: () => buf.length > 0,
    /** Gives up waiting: a lone ESC is the Esc key; a half sequence is dropped. */
    flush() { const lone = buf === '\x1b'; buf = ''; return lone ? [{ ...ESCAPE }] : []; },
  };
}

module.exports = { createKeyParser, charKey };
