'use strict';
// Terminal prompts for the setup wizard: arrow-key menus, line input and "wait while a key can do something".
// Interactive terminals only (raw mode); piped input uses the plain line reader in tether.js instead.
const readline = require('readline');

const ESC = '\x1b[';
const bold = (s) => `${ESC}1m${s}${ESC}0m`;
const dim = (s) => `${ESC}2m${s}${ESC}0m`;
const cyan = (s) => `${ESC}36m${s}${ESC}0m`;
const green = (s) => `${ESC}32m${s}${ESC}0m`;
const plain = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

function createTerminalIO({ input = process.stdin, output = process.stdout } = {}) {
  readline.emitKeypressEvents(input);
  let handler = null;
  const onKey = (str, key = {}) => {
    if (key.ctrl && key.name === 'c') { close(); output.write('\n'); process.exit(130); }
    if (handler) handler(str, key);
  };
  input.on('keypress', onKey);
  if (input.isTTY) input.setRawMode(true);
  input.resume();

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    input.off('keypress', onKey);
    try { if (input.isTTY) input.setRawMode(false); } catch {}
    input.pause();
  }

  // Keep every drawn line within the terminal width, so redraws can move the cursor up by a known count.
  const fit = (line) => {
    const width = Math.max(20, (output.columns || 100) - 1);
    if (plain(line).length <= width) return line;
    return plain(line).slice(0, width - 1) + '…';
  };

  const say = (text) => output.write(`${text}\n`);

  /** One line of text. Typing, pasting and Backspace work; Enter submits. */
  function ask(question) {
    return new Promise((resolve) => {
      let buf = '';
      output.write(question);
      handler = (str, key) => {
        if (key.name === 'return' || key.name === 'enter') { handler = null; output.write('\n'); resolve(buf); return; }
        if (key.name === 'backspace') { if (buf) { buf = buf.slice(0, -1); output.write('\b \b'); } return; }
        if (key.ctrl || key.meta) return;
        if (str && !/[\x00-\x1f\x7f]/.test(str)) { buf += str; output.write(str); }
      };
    });
  }

  /**
   * Arrow-key menu. items: [{ label, note?, detail?: string[] }]. Only the highlighted item's detail is shown.
   * Number keys pick directly. Resolves with the chosen index.
   */
  function choose(title, items, { initial = 0 } = {}) {
    return new Promise((resolve) => {
      let i = Math.min(Math.max(initial, 0), items.length - 1);
      let drawn = 0;
      const render = (final) => {
        if (drawn) output.write(`${ESC}${drawn}A${ESC}0J`);
        const lines = [];
        if (final) {
          lines.push(`${bold(title)} ${green('✔')} ${items[i].label}`);
        } else {
          lines.push(bold(title));
          items.forEach((it, k) => {
            const label = `${k + 1}. ${it.label}`;
            lines.push(fit(k === i ? cyan(`❯ ${label}`) + (it.note ? dim(`  ${it.note}`) : '') : `  ${label}${it.note ? dim(`  ${it.note}`) : ''}`));
          });
          for (const d of items[i].detail || []) lines.push(fit(`     ${d}`));
          lines.push(dim(`  ↑/↓ move · Enter choose${items.length < 10 ? ` · 1-${items.length} pick` : ''}`));
        }
        output.write(lines.join('\n') + '\n');
        drawn = final ? 0 : lines.length;
      };
      render(false);
      handler = (str, key) => {
        if (key.name === 'up' || key.name === 'k') { i = (i + items.length - 1) % items.length; render(false); return; }
        if (key.name === 'down' || key.name === 'j' || key.name === 'tab') { i = (i + 1) % items.length; render(false); return; }
        const n = Number(str);
        if (Number.isInteger(n) && n >= 1 && n <= items.length && items.length < 10) i = n - 1;
        else if (key.name !== 'return' && key.name !== 'enter') return;
        handler = null;
        render(true);
        resolve(i);
      };
    });
  }

  /** Waits for `promise`; meanwhile pressing a key in `keys` ({ r: fn }) runs it. */
  async function waitWithKeys(promise, keys) {
    handler = (str, key) => { const fn = keys[(key.name || str || '').toLowerCase()]; if (fn) fn(); };
    try { return await promise; } finally { handler = null; }
  }

  return { ask, say, choose, waitWithKeys, close, interactive: true };
}

module.exports = { createTerminalIO, plain };
