'use strict';

// Refresh only the named production frames, retaining the review sequence and commands.
const fs = require('node:fs');
const path = require('node:path');
const { buildFixtures, createRenderers } = require('./preview-tui');
const { createTheme, plain } = require('../lib/ui');

async function refresh() {
  const file = path.join(__dirname, '../docs/design/preview-0.20.md');
  let doc = fs.readFileSync(file, 'utf8').replace(/\r/g, '');
  const views = createRenderers(buildFixtures());
  const theme = createTheme(false);
  const blocks = [...doc.matchAll(/^### ([\w-]+) \((\d+)x(\d+)\)\n\n~~~text\n[\s\S]*?^~~~/gm)];
  if (!blocks.length || blocks.length !== doc.match(/^### /gm).length) throw Error('Unexpected preview format');
  for (const [block, name, cols, rows] of blocks) {
    const lines = await views[name](+cols, +rows, theme, false);
    const frame = lines.map(line => plain(line).trimEnd()).join('\n');
    doc = doc.replace(block, () => block.slice(0, block.indexOf('~~~text')) + '~~~text\n' + frame + '\n~~~');
  }
  fs.writeFileSync(file, doc);
  console.log('Rendered %d frames', blocks.length);
}
refresh().catch(error => { console.error(error); process.exitCode = 1; });
