'use strict';
// Runs every test/*.test.js with node:test. `node --test test/` stopped accepting a folder in newer Node versions,
// and Node 20 doesn't expand globs itself, so list the files here. Extra arguments are passed to node --test.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = path.join(__dirname, '..', 'test');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('test', f));
const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files],
  { stdio: 'inherit', cwd: path.join(__dirname, '..') });
process.exit(r.status === null ? 1 : r.status);
