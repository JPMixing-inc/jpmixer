'use strict';
// access.js: the limits on guessing an access code
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'electron') return path.join(__dirname, '_fake-electron-for-tests.js');
  return origResolve.call(this, request, ...args);
};
process.env.JPM_TEST_USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'jpmixer-access-test-'));
// A config with a console code, in place of the real one
const configPath = require.resolve('./config');
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: { get: (k) => (k === 'consoleAccessCode' ? '4821' : '') } };
const test = require('node:test');
const assert = require('node:assert/strict');
const access = require('./access');

function tryCode(code, address) {
  let status = 200, body = null;
  const res = { set() { return res; }, status(s) { status = s; return res; }, json(b) { body = b; } };
  access.unlock('console')({ body: { code }, socket: { remoteAddress: address }, headers: {} }, res);
  return { status, body };
}

test('a device making up new IPv6 addresses gets no more guesses than one', () => {
  access._resetGuesses();
  let refused = 0;
  for (let i = 0; i < 20; i++) if (tryCode(String(1000 + i), `fe80::${(i + 1).toString(16)}`).status === 429) refused++;
  assert.ok(refused >= 12, `only 8 guesses from that network (refused ${refused})`);
});

test('wrong guesses from everywhere together are limited, and the right code is refused while it lasts', () => {
  access._resetGuesses();
  for (let i = 0; i < 30; i++) assert.equal(tryCode(String(1000 + i), `10.0.${i}.1`).status, 403);
  assert.equal(tryCode('4821', '10.0.99.1').status, 429, 'no more guessing, even the right code, for now');
  access._resetGuesses();
  assert.equal(tryCode('4821', '10.0.99.1').status, 200, 'afterwards the right code works');
});
