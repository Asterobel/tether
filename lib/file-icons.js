'use strict';
// Nerd Fonts code points, keyed by filename before extension as in nvim-web-devicons.
const path = require('node:path');
const { GLYPHS, makeGlyphs } = require('./ui');
const { resolveIconStyle } = require('./fonts');
const ascii = makeGlyphs(true);
const names = new Map();
const extensions = new Map();
function register(keys, glyph, tone, fallback, table = extensions) {
  const spec = [glyph, tone, fallback];
  for (const key of keys.split(' ')) table.set(key, spec);
}
register('.git .gitignore .gitattributes .gitmodules', '\ue702', 'yellow', 'config', names);
register('readme readme.md readme.txt readme.rst', '\uf02d', 'cyan', 'doc', names);
register('license license.md license.txt copying', '\uf0a3', 'yellow', 'doc', names);
register('makefile dockerfile cmakelists.txt build.gradle', '\uf085', 'magenta', 'config', names);
register('package-lock.json yarn.lock pnpm-lock.yaml cargo.lock', '\uf023', 'yellow', 'config', names);
register('js jsx cjs mjs', '\ue60c', 'yellow', 'code');
register('ts tsx mts cts', '\ue628', 'cyan', 'code');
register('py pyw', '\ue606', 'yellow', 'code');
register('java jar', '\ue738', 'red', 'code');
register('c h', '\ue61e', 'blue', 'code');
register('cpp hpp cxx cc', '\ue61d', 'cyan', 'code');
register('rs', '\ue7a8', 'yellow', 'code');
register('cs csproj', '\u{f031b}', 'magenta', 'code');
register('html htm', '\ue736', 'red', 'code');
register('css scss', '\ue6b8', 'cyan', 'code');
register('json jsonc', '\ue60b', 'yellow', 'config');
register('yaml yml', '\ue615', 'magenta', 'config');
register('toml ini cfg', '\ue6b2', 'cyan', 'config');
register('md markdown', '\ue609', 'cyan', 'doc');
register('lock', '\uf023', 'yellow', 'config');
register('zip gz tgz tar bz2 7z rar xz', '\uf1c6', 'yellow', 'file');
register('png jpg jpeg bmp gif svg webp ico', '\uf1c5', 'magenta', 'file');
register('mp3 wav flac ogg', '\uf1c7', 'magenta', 'file');
register('mp4 mov mkv avi webm', '\uf1c8', 'magenta', 'file');
register('exe msi bat cmd ps1 sh', '\uf489', 'green', 'exec');

const drive = ['\uf0a0', 'cyan', 'drive'];
const folder = ['\uf07b', 'cyan', 'dir'];
const workspace = ['\uf414', 'cyan', 'drive'];
const file = ['\uf15b', 'dim', 'file'];
const link = ['\uf0c1', 'magenta', 'link'];

function iconFor(entry, style = 'standard', theme, detectOpts) {
  const name = (entry.name || '').toLowerCase();
  const [glyph, tone, fallback] = entry.drive ? drive : entry.workspace ? workspace : entry.isLink ? link
    : entry.isDir && name !== '.git' ? folder : names.get(name) || extensions.get(path.extname(name).slice(1)) || file;
  const effective = style === 'auto' ? resolveIconStyle('auto', detectOpts) : style;
  const token = effective === 'ascii' || GLYPHS.dir === ascii.dir ? ascii[fallback] : effective === 'nerd' ? glyph : GLYPHS[fallback];
  return theme ? theme[tone](token) : token;
}

module.exports = { iconFor };
