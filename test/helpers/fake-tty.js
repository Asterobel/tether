'use strict';
// Runs tether.js as if stdin/stdout were a terminal (the pipes stay real), so raw single-key hotkeys can be driven by tests.
// Usage: node fake-tty.js <tether args...>
process.stdin.isTTY = true;
process.stdin.setRawMode = () => process.stdin;
process.stdout.isTTY = true;
process.stdout.columns = Number(process.env.FAKE_TTY_COLUMNS) || 100;
process.stdout.rows = Number(process.env.FAKE_TTY_ROWS) || 30;
// A test resizes the window by writing "\x1b]resize;<columns>;<rows>\x07" to stdin: it is consumed here and emitted as 'resize'.
const realEmit = process.stdin.emit.bind(process.stdin);
process.stdin.emit = (ev, chunk, ...rest) => {
  if (ev !== 'data') return realEmit(ev, chunk, ...rest);
  let text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
  text = text.replace(/\x1b\]resize;(\d+);(\d+)\x07/g, (_, c, r) => {
    process.stdout.columns = Number(c); process.stdout.rows = Number(r);
    process.stdout.emit('resize');
    return '';
  });
  return text ? realEmit(ev, text, ...rest) : true;
};
process.argv = [process.argv[0], require('path').join(__dirname, '..', '..', 'tether.js'), ...process.argv.slice(2)];
require('../../tether.js');
