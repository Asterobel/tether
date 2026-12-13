'use strict';
// Raw-terminal key parser: bytes in, key objects out. Handles escape sequences split across chunks, SS3 (ESC O) arrows,
// modified arrows (ESC [ 1 ; 5 A), Alt+key, bracketed paste (ESC [ 200 ~ ... ESC [ 201 ~), SGR/X10 mouse sequences,
// and lone Esc (resolved by flush() after a short timeout, not 500 ms).

const CSI_NAMES = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'tab' };
const TILDE_NAMES = { 1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end' };
const ESCAPE = { name: 'escape', str: '\x1b' };
const PASTE_END = '\x1b[201~';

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

function decodeMouse(b, col, row, release) {
  const shift = !!(b & 4);
  const meta = !!(b & 8);
  const ctrl = !!(b & 16);
  const base = b & 3;
  let action;
  let button = base;
  if (b & 64) {
    action = base === 0 ? 'wheelup' : base === 1 ? 'wheeldown' : 'wheel';
  } else if (b & 32) {
    action = 'move';
  } else if (release || base === 3) {
    action = 'up';
    if (base === 3) button = 0;
  } else {
    action = 'down';
  }
  return { name: 'mouse', str: '', action, button, col, row, shift, meta, ctrl };
}

function csiKey(kind, params, final) {
  if (kind === '[' && params.startsWith('<') && (final === 'M' || final === 'm')) {
    const parts = params.slice(1).split(';').map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) {
      return decodeMouse(parts[0], parts[1], parts[2], final === 'm');
    }
    return null;
  }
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
  let inPaste = false;
  let pasteBuf = '';
  return {
    /** Feeds a chunk; returns the complete keys. An incomplete trailing sequence stays buffered. */
    feed(data) {
      buf += data;
      const keys = [];
      let i = 0;
      while (i < buf.length) {
        if (inPaste) {
          const end = buf.indexOf(PASTE_END, i);
          if (end >= 0) {
            pasteBuf += buf.slice(i, end);
            keys.push({ name: 'paste', str: pasteBuf, pasted: true });
            pasteBuf = '';
            inPaste = false;
            i = end + PASTE_END.length;
            continue;
          }
          // Keep up to PASTE_END.length - 1 trailing bytes in case the end marker is split across chunks.
          const safeEnd = Math.max(i, buf.length - (PASTE_END.length - 1));
          if (safeEnd > i) { pasteBuf += buf.slice(i, safeEnd); i = safeEnd; }
          break;
        }
        const ch = buf[i];
        if (ch !== '\x1b') { keys.push(charKey(ch)); i++; continue; }
        if (i + 1 >= buf.length) break;
        const n = buf[i + 1];
        if (n === '[' || n === 'O') {
          // Legacy X10 / VT200 mouse: ESC [ M <cb> <cx> <cy>
          if (n === '[' && buf[i + 2] === 'M') {
            if (i + 5 >= buf.length) break;
            keys.push(decodeMouse(buf.charCodeAt(i + 3) - 32, buf.charCodeAt(i + 4) - 32, buf.charCodeAt(i + 5) - 32, false));
            i += 6;
            continue;
          }
          let j = i + 2;
          while (j < buf.length && buf.charCodeAt(j) >= 0x20 && buf.charCodeAt(j) <= 0x3f) j++;
          if (j >= buf.length) break;
          const params = buf.slice(i + 2, j);
          const final = buf[j];
          if (n === '[' && final === '~' && params === '200') {
            inPaste = true;
            pasteBuf = '';
            i = j + 1;
            continue;
          }
          const k = csiKey(n, params, final);
          if (k) keys.push(k);
          i = j + 1;
        } else if (n === '\x1b') { keys.push({ ...ESCAPE }); i++; }
        else { keys.push({ ...charKey(n), meta: true }); i += 2; }
      }
      buf = buf.slice(i);
      return keys;
    },
    /** True while bytes wait for the rest of a sequence. */
    pending: () => buf.length > 0 && !inPaste,
    /** Gives up waiting: a lone ESC is the Esc key; a half sequence is dropped. Active bracketed paste stays intact. */
    flush() {
      if (inPaste) return [];
      const lone = buf === '\x1b';
      buf = '';
      return lone ? [{ ...ESCAPE }] : [];
    },
  };
}

module.exports = { createKeyParser, charKey, decodeMouse };
