'use strict';
// Replacements for fs.rmSync and fs.cpSync on Windows. In recent Node versions (seen on 24.8; rmSync is
// nodejs/node#56049) both are native, and for a path that holds a non-ASCII character rmSync does nothing and reports
// no error, while cpSync crashes the process (0xC0000409). A
// user profile such as C:\Users\José then keeps stale locks, the logged-out oauth.json and npm's tether.ps1 shim, and
// `tether update` dies while backing up. The other sync calls tether uses (unlink, rmdir, copyFile, mkdir, readdir,
// lstat, readlink, symlink) are not affected. Plain ASCII paths, and every path off Windows, go to fs unchanged; the
// rest are handled here with the options tether passes and the same errors.
const fs = require('fs');
const path = require('path');

const RETRY_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

const nonAscii = (p) => /[^\x00-\x7f]/.test(String(p));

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
  if (platform !== 'win32' || !nonAscii(target)) return fs.rmSync(p, options);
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

function copyTree(src, dest) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) return fs.symlinkSync(fs.readlinkSync(src), dest); // verbatimSymlinks: copy the link as-is
  if (!st.isDirectory()) return fs.copyFileSync(src, dest);
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dest, name));
}

/** fs.cpSync for tether's use: a recursive copy into a destination that does not exist yet, links kept verbatim. */
function cpSync(src, dest, options = {}, platform = process.platform) {
  if (platform !== 'win32' || (!nonAscii(src) && !nonAscii(dest))) return fs.cpSync(src, dest, options);
  const { recursive = false } = options || {};
  if (!recursive && fs.lstatSync(src).isDirectory()) {
    const e = new Error(`Recursive option is required to copy a directory: ${src}`);
    e.code = 'ERR_FS_EISDIR';
    throw e;
  }
  copyTree(String(src), String(dest));
}

module.exports = { rmSync, cpSync };
