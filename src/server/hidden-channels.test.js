'use strict';
// shared-handlers.js: a channel hidden from a mix's phones has no mute or solo there
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'electron') return path.join(__dirname, '_fake-electron-for-tests.js');
  return origResolve.call(this, request, ...args);
};
process.env.JPM_TEST_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jpmixer-hidden-test-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const shared = require('./shared-handlers');

test('a hidden channel\'s mute and solo don\'t count; shown again, they do', () => {
  const mutes = { 1: { 2: true } }, solos = { 1: { 3: true } };
  const shown = {};
  const hidden3 = { channelOverrides: { 3: { enabled: false } } };
  // Shown: ch 2 muted, ch 3 soloed (so 1, 2, 4 silent)
  let off = shared.silencer(shown, mutes, solos, 1);
  assert.deepEqual([1, 2, 3, 4].map(off), [true, true, false, true]);
  // ch 3 hidden: its solo no longer holds the mix; ch 2's mute still does
  off = shared.silencer(hidden3, mutes, solos, 1);
  assert.deepEqual([1, 2, 3, 4].map(off), [false, true, false, false]);
  // ch 2 hidden too, on the mix's own list (ch 1 and 4 only)
  off = shared.silencer({ auxOverrides: { 1: { channels: [1, 4] } } }, mutes, solos, 1);
  assert.deepEqual([1, 2, 3, 4].map(off), [false, false, false, false]);
  // A solo past the console's count doesn't count either
  assert.equal(shared.silencer(shown, {}, { 1: { 9: true } }, 1, 8)(1), false);
});

test('the mixes a Settings change alters are found', () => {
  const mutes = { 1: { 2: true }, 2: { 5: true } }, solos = {};
  const before = shared.silencingKeys({}, mutes, solos);
  const after = shared.silencingKeys({ channelOverrides: { 2: { enabled: false } } }, mutes, solos);
  assert.deepEqual(shared.changedMixes(before, after), [1]);
  assert.deepEqual(shared.changedMixes(before, shared.silencingKeys({}, mutes, solos)), []);
});

test('phone messages: not an object, or ids and names far too long, are ignored', () => {
  const { tidyMessage } = require('./shared-handlers');
  assert.equal(tidyMessage(null), null);
  assert.equal(tidyMessage([1]), null);
  assert.equal(tidyMessage('identify'), null);
  assert.equal(tidyMessage({ type: 'identify', deviceId: 'x'.repeat(129) }), null);
  assert.equal(tidyMessage({ type: 'identify', deviceId: { a: 1 } }), null);
  assert.equal(tidyMessage({ type: 'identify', deviceId: '7f0c2d1e-uuid' }).deviceId, '7f0c2d1e-uuid');
  assert.equal(tidyMessage({ type: 'identify' }).type, 'identify', 'no id: still handled (it clears the label)');
  assert.equal(tidyMessage({ type: 'apply-preset', aux: 3, name: 'n'.repeat(5000) }).name.length, 64);
  assert.equal(tidyMessage({ type: 'apply-preset', aux: '3'.repeat(5000) }), null);
  assert.equal(tidyMessage({ type: 'delete-scene', aux: 3, snapshot: 's'.repeat(65) }), null);
  assert.equal(tidyMessage({ type: 'delete-scene', aux: { x: 1 }, snapshot: 'Verse' }), null);
  assert.equal(tidyMessage({ type: 'delete-scene', aux: '12', snapshot: 'Verse' }).snapshot, 'Verse');
  assert.equal(tidyMessage({ type: 'set-level', anything: 'x'.repeat(5000) }).type, 'set-level', 'other messages pass as they are');
});
