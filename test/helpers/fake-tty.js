'use strict';
// Runs tether.js as if stdin/stdout were a terminal (the pipes stay real), so raw single-key hotkeys can be driven by tests.
// Usage: node fake-tty.js <tether args...>
process.stdin.isTTY = true;
process.stdin.setRawMode = () => process.stdin;
process.stdout.isTTY = true;
process.stdout.columns = Number(process.env.FAKE_TTY_COLUMNS) || 100;
process.stdout.rows = Number(process.env.FAKE_TTY_ROWS) || 30;
process.argv = [process.argv[0], require('path').join(__dirname, '..', '..', 'tether.js'), ...process.argv.slice(2)];
require('../../tether.js');
