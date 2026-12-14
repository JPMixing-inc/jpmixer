'use strict';
const path = require('path');
const Module = require('module');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'electron') return path.join(__dirname, '_fake-electron-for-tests.js');
  return origResolve.call(this, request, ...args);
};
const fs = require('fs');
const os = require('os');
process.env.JPM_TEST_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jpmixer-unsent-test-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const { unsentReleases, KEEP_MS } = require('./unsent-releases');

const file = (name) => path.join(process.env.JPM_TEST_USERDATA, `${name}-unsent-releases.json`);

test('releases kept at a stop are handed over once at the next connect, then the file is gone', () => {
  const kept = unsentReleases('wing');
  kept.load();
  assert.equal(kept.save(['1:3', '2:3', 'junk', '__proto__']), 2, 'only real keys');
  assert.ok(fs.existsSync(file('wing')));
  const again = unsentReleases('wing');
  assert.equal(again.load(), 2);
  assert.ok(!fs.existsSync(file('wing')), 'read once');
  assert.deepEqual(again.take().sort(), ['1:3', '2:3']);
  assert.deepEqual(again.take(), [], 'only once');
  assert.equal(again.save([]), 0, 'nothing left: no file');
  assert.ok(!fs.existsSync(file('wing')));
});

test('ones not sent yet are kept through another stop with their first time, and dropped after 12 hours', () => {
  const kept = unsentReleases('klang');
  kept.load();
  kept.save(['mute:4:2']);
  const data = JSON.parse(fs.readFileSync(file('klang'), 'utf8'));
  data.releases['mute:4:2'] = Date.now() - KEEP_MS + 60000; // released 11 h 59 min ago
  data.releases['solo:1:1'] = Date.now() - KEEP_MS - 1; // too old
  fs.writeFileSync(file('klang'), JSON.stringify(data));
  const next = unsentReleases('klang');
  assert.equal(next.load(), 1);
  next.save([]); // stopped again before the console came back
  const kept2 = JSON.parse(fs.readFileSync(file('klang'), 'utf8'));
  assert.deepEqual(Object.keys(kept2.releases), ['mute:4:2']);
  assert.equal(kept2.releases['mute:4:2'], data.releases['mute:4:2'], 'its first time, not reset');
});

test('a broken file is ignored', () => {
  fs.writeFileSync(file('m32'), '{not json');
  const kept = unsentReleases('m32');
  assert.equal(kept.load(), 0);
  assert.deepEqual(kept.take(), []);
});
