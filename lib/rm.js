'use strict';
// fs.rmSync replacement. Since Node 23.3 (nodejs/node#56049) the native rmSync on Windows does nothing for a path that
// holds a non-ASCII character, and reports no error: a user profile such as C:\Users\José keeps stale locks, the
// logged-out oauth.json and npm's tether.ps1 shim. Async fs.rm, unlinkSync and rmdirSync are not affected. Paths that
// are plain ASCII, and every path off Windows, go to fs.rmSync unchanged; the rest are removed here with the same
// options (force, recursive, maxRetries, retryDelay) and the same errors.
const fs = require('fs');
const path = require('path');

const RETRY_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };

function removeTree(p, recursive, force) {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) {
    // A link is removed itself, never what it points at. A directory link or junction on Windows needs rmdir.
    try { return fs.unlinkSync(p); } catch (e) { if (e.code !== 'EPERM' && e.code !== 'EISDIR') throw e; }
    return fs.rmdirSync(p);
  }
  if (!st.isDirectory()) return fs.unlinkSync(p);
  if (!recursive) {
    const e = new Error(`Path is a directory: rm returned EISDIR (is a directory) ${p}`);
    e.code = 'ERR_FS_EISDIR';
    throw e;
  }
  for (const name of fs.readdirSync(p)) {
    try { removeTree(path.join(p, name), true, force); } catch (e) { if (!(force && e.code === 'ENOENT')) throw e; }
  }
  fs.rmdirSync(p);
}

function rmSync(p, options = {}, platform = process.platform) {
  const target = String(p);
  if (platform !== 'win32' || !/[^\x00-\x7f]/.test(target)) return fs.rmSync(p, options);
  const { force = false, recursive = false, maxRetries = 0, retryDelay = 100 } = options || {};
  for (let attempt = 0; ; attempt++) {
    try {
      return removeTree(target, recursive, force);
    } catch (e) {
      if (e.code === 'ENOENT' && force) return;
      if (!RETRY_CODES.has(e.code) || attempt >= maxRetries) throw e;
      sleep(retryDelay * (attempt + 1));
    }
  }
}

module.exports = { rmSync };
