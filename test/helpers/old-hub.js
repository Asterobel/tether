'use strict';
// Runs the hub daemon wrapped for tests. Usage: node old-hub.js <tether args...> (what the real daemon gets after --hub-daemon).
// Default: as an older tether would run it (no new-code route, no capabilities in /health).
// With HUB_COUNT_FILE set: the normal hub, but every code rotation appends a line to that file.
const fs = require('fs');
const path = require('path');
const hub = require('../../lib/hub');
const real = hub.createHub;
hub.createHub = (options = {}) => {
  const { onRotateCode, ...rest } = options;
  if (!process.env.HUB_COUNT_FILE) return real(rest);
  return real({ ...rest, onRotateCode: () => { fs.appendFileSync(process.env.HUB_COUNT_FILE, 'rotate\n'); return onRotateCode(); } });
};
process.argv = [process.argv[0], path.join(__dirname, '..', '..', 'tether.js'), '--hub-daemon', ...process.argv.slice(2)];
require('../../tether.js');
