'use strict';
// Loaded first by every test file: a throwaway settings folder, so tests never touch the owner's real ~/.tether.
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.TETHER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-test-home-'));
delete process.env.NEON_BRIDGE_HOME;
// No test may read the owner's real skill folders: default skill sources point at a folder that does not exist.
process.env.TETHER_SKILLS_DIRS = path.join(process.env.TETHER_HOME, 'no-skills');
// Tests assert the real glyphs: a UTF-8 locale and no TERM=dumb / TETHER_ASCII from the machine running them.
// (The ASCII fallback has its own tests that pass an explicit env.)
delete process.env.TETHER_ASCII;
delete process.env.NO_COLOR;
if (process.env.TERM === 'dumb') process.env.TERM = 'xterm-256color';
if (process.platform !== 'win32') { process.env.LC_ALL = 'en_US.UTF-8'; process.env.LANG = 'en_US.UTF-8'; }
