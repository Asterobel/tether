'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const { needsFullSteps, readyLine, addSteps, ago } = require('../lib/banner');

const H = 3600_000;
const DAY = 24 * H;
const now = 1_000 * DAY;
const plain = { bold: (s) => s, dim: (s) => s, cyan: (s) => s, green: (s) => s };

test('full steps only without a sign-in or when the newest one is past 14 days', () => {
  assert.strictEqual(needsFullSteps([], now), true);
  assert.strictEqual(needsFullSteps([{ name: 'Gemini', since: now - 2 * H, used: now - 2 * H }], now), false);
  assert.strictEqual(needsFullSteps([{ name: 'Gemini', since: now - 13 * DAY, used: now - 13 * DAY }], now), false);
  assert.strictEqual(needsFullSteps([{ name: 'Gemini', since: now - 15 * DAY, used: now - 15 * DAY }], now), true);
  assert.strictEqual(needsFullSteps([{ name: 'a', since: now - 40 * DAY, used: now - 40 * DAY }, { name: 'b', since: now - 1 * DAY, used: now - 1 * DAY }], now), false, 'the newest decides');
});

test('the quiet line is one line and points at h', () => {
  const line = readyLine([{ name: 'Gemini', since: now - 2 * H, used: now - 2 * H }], now);
  assert.strictEqual(line, 'Ready. Waiting for Gemini (last active 2 h ago). Not connecting? Type h for the add steps.');
  assert.ok(!line.includes('\n'));
});

test('the add steps keep the URL, the approval code and the revoke tip', () => {
  const text = addSteps({ publicUrl: 'https://tether.example.com', code: 'ABCD-1234', tunnel: 'cloudflare', c: plain }).join('\n');
  assert.match(text, /https:\/\/tether\.example\.com\/mcp/);
  assert.match(text, /approval code: ABCD-1234/);
  assert.match(text, /tether revoke/);
  assert.doesNotMatch(text, /Still added/);
  assert.match(addSteps({ publicUrl: 'https://x.example.com', code: 'C', tunnel: 'quick', known: [{}], c: plain }).join('\n'), /Still added in Gemini/);
});

test('ago wording', () => {
  assert.strictEqual(ago(now - 20_000, now), 'just now');
  assert.strictEqual(ago(now - 5 * 60_000, now), '5 min ago');
  assert.strictEqual(ago(now - 3 * DAY, now), '3 days ago');
});
