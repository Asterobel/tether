'use strict';
// Loaded first by every test file: a throwaway settings folder, so tests never touch the owner's real ~/.tether.
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.TETHER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-test-home-'));
delete process.env.NEON_BRIDGE_HOME;
// No test may read the owner's real skill folders: default skill sources point at a folder that does not exist.
process.env.TETHER_SKILLS_DIRS = path.join(process.env.TETHER_HOME, 'no-skills');
