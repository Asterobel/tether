'use strict';
// Drive the real setup state machine with fake registration and tunnel data.
// Never finish, read a user configuration or contact a provider.
const path = require('node:path');
const { runDraft } = require('../lib/setup-draft');
const { choiceFrame } = require('../lib/prompt');

async function setupPreviews({ cols, rows, theme }) {
  const steps = [
    ['setup-tunnel', 'Tunnel', 1],
    ['setup-review', 'Review Setup', 2],
    ['setup-edit', 'Tunnel', 0],
    ['setup-return', 'Review Setup', -2],
    ['setup-cancel', 'Cancel Setup', 0],
    ['setup-resume', 'Review Setup', 4],
    ['setup-error', 'Setup Error', 0],
    ['setup-discard', 'Cancel Setup', 1],
  ];
  const frames = {};
  const project = { name: 'tether', path: 'D:\\computer-science\\tether' };
  let attempts = 0;
  await runDraft({
    availableSkills: () => [],
    configFile: path.join(__filename, 'no-config'),
    browser: async () => [project.path],
    reviewFolders: async () => [project],
    applyFolders: () => {},
    previewProjects: () => ({ projects: [project] }),
    configure: async (_, { cancel }) => {
      if (attempts++) throw cancel;
      throw new Error('Unable to start the tunnel. Check the network and retry.');
    },
    io: {
      choose: async (title, items, { initial, setup }) => {
        const step = steps.shift();
        if (!step || title !== step[1]) throw new Error(`Unexpected preview transition: ${title}`);
        const [name, , choice] = step;
        frames[name] = choiceFrame({ title, items, index: name === 'setup-review' ? choice : initial, rows, cols, theme, setup });
        return choice;
      }
    }
  });
  return frames;
}

module.exports = { setupPreviews };
