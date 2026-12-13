'use strict';
// The one owner of the terminal's alternate screen. Everything that wants the full screen draws through paint().
// Enter once on an interactive terminal, leave exactly once on every exit path (normal quit, signals, thrown errors,
// process.exit). Never active when stdout or stdin is not a TTY, or when colour is off (NO_COLOR, TERM=dumb): those
// terminals keep the plain inline output.
const { supportsColor } = require('./ui');

const ENTER = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l'; // alternate screen, clear, home, hide the cursor
const LEAVE = '\x1b[?25h\x1b[?1049l'; // show the cursor, back to the original screen (scrollback untouched)

const RESIZE_SETTLE_MS = 20;

function shouldUse({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  if (env.TETHER_ALTSCREEN === '0') return false; // escape hatch: keep the old inline screen
  return !!(input && input.isTTY && output && output.isTTY) && supportsColor(output, env);
}

/**
 * onError(text) shows an error inside the session; every console.error made while the screen is up is also kept and
 * printed after the original screen is back, so a failure message is never lost with the alternate screen.
 */
function createFullscreen({ input = process.stdin, output = process.stdout, env = process.env, proc = process, cons = console, onError = null } = {}) {
  let entered = false;
  let left = false;
  let prev = [];
  let redraw = null;
  const deferred = [];
  const origError = cons.error;

  const rows = () => output.rows || 24;
  const cols = () => output.columns || 80;
  // Resizes settle for a moment (the last size wins), then the screen is cleared once, the home frame redraws and open
  // screens (watching 'tether-resize') lay themselves out again at the new size.
  let resizeTimer = null;
  const settle = () => {
    resizeTimer = null;
    if (left) return;
    prev = [];
    // Every overlay's cached rows become invalid, even on a same-size resize.
    output.tetherScreenEpoch = (output.tetherScreenEpoch || 0) + 1;
    output.write('\x1b[2J\x1b[H');
    if (redraw) redraw();
    output.emit('tether-resize');
  };
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(settle, RESIZE_SETTLE_MS);
    if (resizeTimer.unref) resizeTimer.unref();
  };
  const onUncaught = (e) => { leave(); cons.error(e && e.stack ? e.stack : e); proc.exit(1); };

  function leave() {
    if (!entered || left) return false;
    left = true;
    clearTimeout(resizeTimer);
    output.tetherFullscreen = false;
    if (output.off) output.off('resize', onResize);
    if (proc.off) { proc.off('exit', leave); proc.off('uncaughtException', onUncaught); proc.off('unhandledRejection', onUncaught); }
    cons.error = origError;
    try { output.write(LEAVE); } catch {}
    try { if (input && input.isTTY && input.setRawMode) input.setRawMode(false); } catch {}
    for (const t of deferred.splice(0)) cons.error(t);
    return true;
  }

  return {
    active: () => entered && !left,
    /** Switches to the alternate screen. Returns false (and does nothing) when this terminal should stay inline. */
    enter() {
      if (entered || !shouldUse({ input, output, env })) return false;
      entered = true;
      output.write(ENTER);
      output.tetherFullscreen = true; // lets lists and blocks know to follow 'tether-resize' and show the too-small notice
      if (output.on) output.on('resize', onResize);
      proc.on('exit', leave);
      proc.on('uncaughtException', onUncaught);
      proc.on('unhandledRejection', onUncaught); // Node would print it onto the alternate screen, where it is lost on exit
      cons.error = (...a) => {
        const text = a.map((x) => (x && x.stack ? x.stack : String(x))).join(' ');
        deferred.push(text);
        if (onError) onError(text);
      };
      return true;
    },
    leave,
    /** Called after a resize, once the screen is cleared: draw everything again at the new size. */
    setRedraw(fn) { redraw = fn; },
    /** Paints exactly one frame: row i of `lines` goes to terminal row i; unchanged rows are not rewritten. */
    paint(lines) {
      if (!entered || left) return;
      const n = rows();
      let frame = '';
      for (let i = 0; i < n; i++) {
        const l = lines[i] || '';
        if (prev[i] === l) continue;
        frame += `\x1b[${i + 1};1H${l}\x1b[K`;
        prev[i] = l;
      }
      if (frame) output.write(frame);
    },
    /** Clears the screen and forgets the last frame (an overlay is about to draw from the top). */
    clear() { prev = []; if (entered && !left) output.write('\x1b[2J\x1b[H'); },
    rows, cols,
  };
}

module.exports = { createFullscreen, shouldUse, ENTER, LEAVE };
