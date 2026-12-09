'use strict';
// A tiny virtual terminal: replays an ANSI byte stream (text, \n, \r, cursor-up, erase, auto-wrap, scroll) so tests can
// assert what is actually on screen instead of raw bytes.
class VScreen {
  constructor({ rows = 24, columns = 80 } = {}) {
    this.rows = rows; this.columns = columns;
    this.scrollback = []; this.grid = Array.from({ length: rows }, () => ''); this.r = 0; this.c = 0;
    this.maxWidth = 0; this.tooWide = [];
    this.alt = false; this.enters = 0; this.leaves = 0; this.saved = null; this.cursorHidden = false;
  }
  write(s) {
    s = String(s);
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\x1b') {
        const m = /^\x1b\[([0-9;?]*)([ -/]*)([@-~])/.exec(s.slice(i));
        if (!m) { continue; }
        i += m[0].length - 1;
        this.csi(m[1], m[3]);
      } else if (ch === '\n') this.newline();
      else if (ch === '\r') this.c = 0;
      else if (ch === '\b') this.c = Math.max(0, this.c - 1);
      else this.put(ch);
    }
  }
  csi(params, final) {
    const n = Number(params.split(';')[0]) || 0;
    if (params.startsWith('?')) return this.mode(params.slice(1), final);
    if (final === 'H' || final === 'f') { this.r = Math.min(this.rows - 1, Math.max(0, (n || 1) - 1)); this.c = Math.max(0, (Number(params.split(';')[1]) || 1) - 1); return; }
    if (final === 'A') this.r = Math.max(0, this.r - (n || 1)); // clamps at the top row: the cause of stacked blocks
    else if (final === 'B') this.r = Math.min(this.rows - 1, this.r + (n || 1));
    else if (final === 'J') { if (n === 0 || params === '') { this.grid[this.r] = this.grid[this.r].slice(0, this.c); for (let k = this.r + 1; k < this.rows; k++) this.grid[k] = ''; } else if (n === 2) this.grid = this.grid.map(() => ''); }
    else if (final === 'K') { if (n === 2) this.grid[this.r] = ''; else this.grid[this.r] = this.grid[this.r].slice(0, this.c); }
  }
  /** The window was resized: rows are cropped or added, the cursor is kept inside. (tether clears the screen itself.) */
  resize(rows, columns) {
    this.rows = rows; this.columns = columns;
    this.grid = Array.from({ length: rows }, (_, i) => (this.grid[i] || '').slice(0, columns));
    this.r = Math.min(this.r, rows - 1); this.c = Math.min(this.c, columns);
  }
  /** Private modes: 1049 is the alternate screen (the main screen is saved and restored untouched), 25 the cursor. */
  mode(param, final) {
    const on = final === 'h';
    if (param === '1049') {
      if (on && !this.alt) {
        this.enters++; this.alt = true;
        this.saved = { grid: this.grid, scrollback: this.scrollback, r: this.r, c: this.c };
        this.grid = Array.from({ length: this.rows }, () => ''); this.scrollback = []; this.r = 0; this.c = 0;
      } else if (!on && this.alt) {
        this.leaves++; this.alt = false;
        ({ grid: this.grid, scrollback: this.scrollback, r: this.r, c: this.c } = this.saved); this.saved = null;
      }
    } else if (param === '25') this.cursorHidden = !on;
  }
  put(ch) {
    if (this.c >= this.columns) { this.tooWide.push(this.grid[this.r]); this.newline(); }
    const row = this.grid[this.r].padEnd(this.c, ' ');
    this.grid[this.r] = row.slice(0, this.c) + ch + row.slice(this.c + 1);
    this.c++;
  }
  newline() {
    this.c = 0;
    if (this.r >= this.rows - 1) { this.scrollback.push(this.grid.shift()); this.grid.push(''); } else this.r++;
  }
  /** Everything that ever reached the screen, then the visible rows (trailing blank rows trimmed). */
  all() { return [...this.scrollback, ...this.visible()]; }
  visible() { const g = this.grid.map((l) => l.replace(/\s+$/, '')); while (g.length && g[g.length - 1] === '') g.pop(); return g; }
}
module.exports = { VScreen };
