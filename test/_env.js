'use strict';
// Loaded first by every test file: a throwaway settings folder, so tests never touch the owner's real ~/.tether.
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.TETHER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-test-home-'));
delete process.env.NEON_BRIDGE_HOME;
