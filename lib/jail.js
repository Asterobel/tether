'use strict';
// Folder jail: every path the model supplies is resolved here. A path is usable only if it (and, after resolving
// symlinks/junctions, its real location) lies inside the project root and is not matched by the deny list.
const fs = require('fs');
const path = require('path');

const WIN = process.platform === 'win32';
const CASE_INSENSITIVE = WIN || process.platform === 'darwin';
const WIN_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;

class JailError extends Error {}

/** Glob to RegExp over '/'-separated relative paths: `**` any depth, `*` within a segment, `?` one character. */
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', CASE_INSENSITIVE ? 'i' : '');
}

function createJail(root, denyPatterns = []) {
  const realRoot = fs.realpathSync.native(path.resolve(root));
  if (!fs.statSync(realRoot).isDirectory()) throw new JailError('Project root is not a directory');
  const deny = denyPatterns.map(globToRegExp);

  const inside = (p) => {
    const r = path.relative(realRoot, p);
    return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
  };
  const toRel = (abs) => path.relative(realRoot, abs).split(path.sep).join('/') || '.';

  /** Real path of `abs`, resolving the deepest existing ancestor (so not-yet-existing files can be checked too). */
  function realish(abs) {
    let cur = abs;
    const rest = [];
    for (;;) {
      try {
        const real = fs.realpathSync.native(cur);
        return rest.length ? path.join(real, ...rest.reverse()) : real;
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
        const parent = path.dirname(cur);
        if (parent === cur) throw new JailError('Path does not exist');
        rest.push(path.basename(cur));
        cur = parent;
      }
    }
  }

  /** True when the path or any ancestor directory matches a deny pattern. */
  function isDenied(rel) {
    if (rel === '.') return false;
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      if (deny.some((r) => r.test(prefix))) return true;
    }
    return false;
  }

  function checkSyntax(input) {
    if (typeof input !== 'string' || input.length === 0 || input.length > 1024 || input.includes('\0')) {
      throw new JailError('Invalid path');
    }
    if (WIN) {
      // Alternate data streams ("file:stream") and Win32 name normalisation (trailing dots/spaces, device names) could
      // otherwise reach a denied file under a different spelling.
      const body = /^[a-zA-Z]:[\\/]/.test(input) ? input.slice(2) : input;
      if (body.includes(':')) throw new JailError('":" is not allowed in paths');
      for (const seg of input.split(/[\\/]/)) {
        if (seg === '' || seg === '.' || seg === '..') continue;
        if (/[. ]$/.test(seg)) throw new JailError('Path segments may not end with "." or a space');
        if (WIN_DEVICE.test(seg)) throw new JailError('Windows device names are not allowed');
      }
    }
  }

  /** Resolve a model-supplied path. Returns { abs, rel } or throws JailError. */
  function resolve(input) {
    checkSyntax(input);
    const abs = path.resolve(realRoot, input);
    if (!inside(abs)) throw new JailError('Path is outside the project folder');
    const real = realish(abs);
    if (!inside(real)) throw new JailError('Path resolves outside the project folder');
    const rel = toRel(real);
    if (isDenied(rel)) throw new JailError(`"${rel}" is blocked by the deny list`);
    return { abs: real, rel };
  }

  return { root: realRoot, resolve, isDenied, toRel, inside };
}

module.exports = { createJail, globToRegExp, JailError };
