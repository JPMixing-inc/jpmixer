'use strict';
// plugins.js and plugin-runner.js: plugin.json checks, settings, and real
// plugin processes (a card, the console's names, what a plugin can't read,
// and starting again after a crash).

const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'electron') return path.join(__dirname, '_fake-electron-for-tests.js');
  return origResolve.call(this, request, ...args);
};
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jpmixer-plugins-test-'));
process.env.JPM_TEST_USERDATA = userData;

const test = require('node:test');
const assert = require('node:assert/strict');
const plugins = require('./plugins');
// Plugin processes keep the test running; stop them even when a test fails
test.after(() => plugins.stopAll());

function makePlugin(folderName, manifest, code) {
  const folder = path.join(userData, 'plugins', folderName);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'plugin.json'), JSON.stringify(manifest));
  if (code !== undefined) fs.writeFileSync(path.join(folder, manifest.main || 'index.js'), code);
  return folder;
}
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('plugin.json: an id, a main file inside the folder, known permissions and valid settings', () => {
  const ok = makePlugin('good', {
    id: 'good-one', name: 'Good one', version: '1.0.0', permissions: ['card'],
    settings: [
      { key: 'host', label: 'Address', type: 'text', default: '10.0.0.5' },
      { key: 'port', label: 'Port', type: 'number', default: 1025, min: 1, max: 65535 },
      { key: 'mode', label: 'Mode', type: 'select', options: ['a', { value: 'b', label: 'B' }], default: 'b' },
      { key: 'on', label: 'On', type: 'checkbox' },
    ],
  }, 'module.exports = () => {};');
  const read = plugins.readManifest(ok);
  assert.equal(read.ok, true);
  assert.equal(read.manifest.cardTitle, 'Good one');
  assert.deepEqual(read.manifest.settings.map((f) => f.default), ['10.0.0.5', 1025, 'b', false]);

  assert.match(plugins.readManifest(makePlugin('bad-id', { id: 'Bad Id' }, '')).error, /"id"/);
  assert.match(plugins.readManifest(makePlugin('escape', { id: 'escape', main: '../good/index.js' })).error, /inside the plugin/);
  assert.match(plugins.readManifest(makePlugin('perm', { id: 'perm', permissions: ['fs'] }, '')).error, /Unknown permission: fs/);
  assert.match(plugins.readManifest(makePlugin('field', { id: 'field', settings: [{ key: 'x', type: 'colour' }] }, '')).error, /setting/);
  assert.match(plugins.readManifest(makePlugin('nomain', { id: 'nomain' })).error, /index\.js is missing/);
  assert.match(plugins.readManifest(makePlugin('nosettings', { id: 'nosettings', permissions: ['card'] }, '')).error, /at least one setting/, 'every plugin has a settings tab');
  for (const f of ['good', 'bad-id', 'escape', 'perm', 'field', 'nomain', 'nosettings']) fs.rmSync(path.join(userData, 'plugins', f), { recursive: true });
});

test('settings are kept as plugin.json describes them', () => {
  const port = { type: 'number', min: 1, max: 100, default: 5 };
  assert.equal(plugins._coerce(port, '250'), 100);
  assert.equal(plugins._coerce(port, 'x'), 5);
  const pick = { type: 'select', options: [{ value: 'a' }, { value: 'b' }], default: 'b' };
  assert.equal(plugins._coerce(pick, 'zzz'), 'b');
  assert.equal(plugins._coerce({ type: 'checkbox', default: true }, 'yes'), true);
  assert.equal(plugins._coerce({ type: 'text', default: '' }, 42), '');
});

test('a card is plain text, a few colors, and a limited number of rows', () => {
  const card = plugins._cleanCard({ value: 12.5, unit: 'min', color: 'purple', rows: Array.from({ length: 40 }, (_, i) => ({ label: `R${i}`, value: i, color: 'red' })), note: '<b>hi</b>\u0007' });
  assert.equal(card.value, '12.5');
  assert.equal(card.color, '');
  assert.equal(card.rows.length, 20);
  assert.equal(card.rows[3].value, '3');
  assert.equal(card.note, '<b>hi</b>', 'kept as text (pages show it with textContent); control characters dropped');
});

test('a plugin that’s on runs in its own process: its card, settings and the console’s names', async () => {
  plugins._reset();
  fs.writeFileSync(path.join(userData, 'config.json'), '{"pcoSecret":"do-not-read"}');
  makePlugin('hello', {
    id: 'hello', name: 'Hello', version: '0.1.0', permissions: ['card', 'console'],
    settings: [{ key: 'greeting', label: 'Greeting', type: 'text', default: 'Hi' }],
  }, `
    const fs = require('fs');
    module.exports = async (jp) => {
      let secret = 'read';
      try { fs.readFileSync(${JSON.stringify(path.join(userData, 'config.json'))}, 'utf8'); } catch (e) { secret = e.code; }
      let exec = 'ran';
      try { require('child_process').execSync('echo hi'); } catch (e) { exec = e.code; }
      fs.writeFileSync(jp.plugin.dataFolder + '/state.txt', 'saved');
      const desk = await jp.console.get();
      jp.card.show({ value: jp.settings.greeting, label: desk.type, rows: [{ label: 'config.json', value: secret }, { label: 'exec', value: exec }] });
      jp.console.onChange((d) => jp.card.show({ value: 'changed', label: String(d.connected) }));
      let planErr = '';
      try { await jp.planningCenter.get(); } catch (e) { planErr = e.message; }
      jp.status(planErr.includes('planningCenter') ? 'checked' : 'unexpected: ' + planErr, 'warn');
    };
  `);
  let desk = { type: 'digico', connected: false, channels: [], mixes: [] };
  await plugins.start({ console: () => desk, allowed: true });
  assert.equal(plugins._running.size, 0, 'off until turned on');
  assert.equal(plugins.cards().length, 0);

  assert.equal(plugins.save({ hello: { enabled: true, settings: { greeting: 'Welcome', nope: 1 } }, ghost: { enabled: true } }).ok, true);
  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'plugins.json'), 'utf8'));
  assert.deepEqual(saved, { hello: { enabled: true, settings: { greeting: 'Welcome' }, watch: false } }, 'only plugins that exist, only their own settings');
  await plugins.apply();

  const card = await until(() => plugins.cards()[0]?.card);
  assert.equal(card.value, 'Welcome');
  assert.equal(card.label, 'digico');
  assert.deepEqual(card.rows.map((r) => r.value), ['ERR_ACCESS_DENIED', 'ERR_ACCESS_DENIED'], 'config.json and other programs are out of reach');
  assert.equal(fs.readFileSync(path.join(plugins.dataDir('hello'), 'state.txt'), 'utf8'), 'saved', 'its own data folder is writable');
  await until(() => plugins.list()[0].status?.text === 'checked');
  assert.equal(plugins.list()[0].status.level, 'warn');
  assert.equal(plugins.cards()[0].cardId, 'p-hello');

  // A change the console reports reaches onChange
  desk = { ...desk, connected: true };
  await until(() => plugins.cards()[0]?.card?.value === 'changed', 8000);
  assert.equal(plugins.cards()[0].card.label, 'true');

  // New settings restart it with them
  plugins.save({ hello: { settings: { greeting: 'Again' } } });
  await plugins.apply();
  await until(() => plugins.cards()[0]?.card?.value === 'Again');

  // Off: stopped, no card
  plugins.save({ hello: { enabled: false } });
  await plugins.apply();
  assert.equal(plugins._running.size, 0);
  assert.equal(plugins.cards().length, 0);
  await plugins.stopAll();
});

test('a plugin that crashes is started again, and its error is shown', async () => {
  plugins._reset();
  const marker = path.join(plugins.dataDir('crashy'), 'runs.txt');
  makePlugin('crashy', { id: 'crashy', name: 'Crashy', permissions: ['card'], settings: [{ key: 'note', label: 'Note', type: 'text' }] }, `
    const fs = require('fs');
    module.exports = (jp) => {
      const file = jp.plugin.dataFolder + '/runs.txt';
      let runs = 0; try { runs = Number(fs.readFileSync(file, 'utf8')); } catch (_) {}
      fs.writeFileSync(file, String(runs + 1));
      if (runs === 0) setTimeout(() => { throw new Error('boom'); }, 50);
      else jp.card.show({ value: 'run ' + (runs + 1) });
    };
  `);
  plugins.save({ crashy: { enabled: true } });
  await plugins.start({ allowed: true });
  await until(() => /boom/.test(plugins.list().find((p) => p.id === 'crashy').status?.text || ''));
  assert.match(plugins.getLog('crashy').map((l) => l.text).join('\n'), /Error: boom/);
  await until(() => plugins.cards().find((c) => c.id === 'crashy')?.card?.value === 'run 2', 10000);
  assert.equal(fs.readFileSync(marker, 'utf8'), '2');
  await plugins.stopAll();
});

test('a plugin can only use what plugin.json asks for', async () => {
  plugins._reset();
  makePlugin('quiet', { id: 'quiet', name: 'Quiet', permissions: [], settings: [{ key: 'note', label: 'Note', type: 'text' }] }, `
    module.exports = (jp) => {
      try { jp.card.show({ value: 'x' }); } catch (e) { jp.status(e.message, 'error'); }
    };
  `);
  plugins.save({ quiet: { enabled: true } });
  await plugins.start({ console: () => ({ secret: true }), allowed: true });
  const status = await until(() => plugins.list().find((p) => p.id === 'quiet').status?.level === 'error' && plugins.list().find((p) => p.id === 'quiet').status);
  assert.match(status.text, /add "card" to "permissions"/);
  assert.equal(plugins.cards().some((c) => c.id === 'quiet'), false, 'no card without the permission');
  await plugins.stopAll();
});

test('each plugin’s own switch is the only one; moving from Allow plugins off turns off the ones that aren’t JPMixer’s own, once', async () => {
  plugins._reset();
  makePlugin('gate', { id: 'gate', name: 'Gate', permissions: ['card'], settings: [{ key: 'note', label: 'Note', type: 'text' }] }, `module.exports = (jp) => jp.card.show({ value: 'on' });`);
  makePlugin('shut', { id: 'shut', name: 'Shut', permissions: ['card'], settings: [] }, `module.exports = (jp) => jp.card.show({ value: 'on' });`);
  plugins.save({ gate: { enabled: true } });
  await plugins.start({});
  await until(() => plugins.cards().find((c) => c.id === 'gate')?.card?.value === 'on');
  assert.equal(plugins._running.has('shut'), false, 'one that’s off stays off');
  // JPMixer's own Patch, on: left as it is
  assert.equal((await plugins.installBundled('patch')).ok, true);
  plugins.save({ patch: { enabled: true } });
  const off = plugins.turnOffOthers();
  assert.ok(off.includes('gate') && !off.includes('patch') && !off.includes('shut'), 'the ones on that aren’t JPMixer’s own');
  await plugins.apply();
  assert.equal(plugins._running.has('gate'), false, 'turned off, so it stops');
  assert.equal(plugins.cards().some((c) => c.id === 'gate'), false);
  const on = Object.fromEntries(plugins.list().filter((p) => p.manifest).map((p) => [p.id, p.enabled]));
  assert.deepEqual([on.gate, on.patch, !!on.shut], [false, true, false]);
  assert.deepEqual(plugins.turnOffOthers(), [], 'nothing more to turn off');
  await plugins.stopAll();
  plugins.forget('patch');
  fs.rmSync(path.join(plugins.pluginsDir(), 'patch'), { recursive: true, force: true });
});

test('Restart when its files change: saving a file starts it again with the change', async () => {
  plugins._reset();
  const folder = makePlugin('watched', { id: 'watched', name: 'Watched', permissions: ['card'], settings: [{ key: 'note', label: 'Note', type: 'text' }] }, `module.exports = (jp) => jp.card.show({ value: 'one' });`);
  plugins.save({ watched: { enabled: true, watch: true } });
  await plugins.start({ allowed: true });
  await until(() => plugins.cards().find((c) => c.id === 'watched')?.card?.value === 'one');
  fs.writeFileSync(path.join(folder, 'index.js'), `module.exports = (jp) => jp.card.show({ value: 'two' });`);
  await until(() => plugins.cards().find((c) => c.id === 'watched')?.card?.value === 'two', 8000);
  assert.equal(plugins.list().find((p) => p.id === 'watched').watch, true);
  await plugins.stopAll();
});

test('a plugin can’t use WASI to read past its folder', async () => {
  plugins._reset();
  makePlugin('wasi-try', { id: 'wasi-try', name: 'WASI try', permissions: ['card'], settings: [{ key: 'note', label: 'Note', type: 'text' }] }, `
    module.exports = async (jp) => {
      const tries = [];
      try { new (require('wasi').WASI)({ version: 'preview1', preopens: { '/r': '/' } }); tries.push('require: open'); } catch (e) { tries.push('require: blocked'); }
      try { const m = await import('node:wasi'); new m.WASI({ version: 'preview1', preopens: { '/r': '/' } }); tries.push('import: open'); } catch (e) { tries.push('import: blocked'); }
      try { require('worker_threads'); new (require('worker_threads').Worker)('1', { eval: true }); tries.push('worker: open'); } catch (e) { tries.push('worker: blocked'); }
      jp.card.show({ rows: tries.map((t) => ({ label: t.split(':')[0], value: t.split(': ')[1] })) });
    };
  `);
  plugins.save({ 'wasi-try': { enabled: true } });
  await plugins.start({ allowed: true });
  const card = await until(() => plugins.cards().find((c) => c.id === 'wasi-try')?.card);
  assert.deepEqual(card.rows.map((r) => `${r.label}: ${r.value}`), ['require: blocked', 'import: blocked', 'worker: blocked']);
  await plugins.stopAll();
});

test('a plugin that keeps crashing stops after five crashes, until it’s started again', async () => {
  plugins._reset();
  plugins._setRestartDelays([30, 30, 30, 30, 30]);
  try {
    makePlugin('always-crash', { id: 'always-crash', name: 'Always crash', permissions: [], settings: [{ key: 'note', label: 'Note', type: 'text' }] }, `module.exports = () => { throw new Error('nope'); };`);
    plugins.save({ 'always-crash': { enabled: true } });
    await plugins.start({ allowed: true });
    const p = await until(() => { const x = plugins.list().find((e) => e.id === 'always-crash'); return x.state === 'crashed' && x; }, 15000);
    assert.match(p.status.text, /Stopped after crashing 5 times/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(plugins.list().find((e) => e.id === 'always-crash').state, 'crashed', 'it isn’t started again by itself');
    await plugins.apply(); // an ordinary Settings save
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(plugins.list().find((e) => e.id === 'always-crash').state, 'crashed', 'a Settings save doesn’t start another five tries');
    await plugins.apply({ force: true }); // Reload
    assert.notEqual(plugins.list().find((e) => e.id === 'always-crash').state, 'crashed', 'Reload tries again');
  } finally {
    plugins._setRestartDelays([2000, 5000, 15000, 30000, 60000]);
    await plugins.stopAll();
  }
});

test('a plugin’s page is served sandboxed, and only its own page can call it', async () => {
  plugins._reset();
  const folder = makePlugin('paged', {
    id: 'paged', name: 'Paged', permissions: ['page'], page: { title: 'My page' },
    settings: [{ key: 'note', label: 'Note', type: 'text' }],
  }, `
    module.exports = (jp) => {
      jp.page.handle('add', (body) => ({ sum: body.a + body.b }));
      jp.page.handle('fail', () => { throw new Error('nope, on purpose'); });
    };
  `);
  fs.mkdirSync(path.join(folder, 'page'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'page', 'index.html'), '<!doctype html><title>Paged</title>');
  fs.writeFileSync(path.join(folder, 'page', 'app.js'), 'console.log(1)');
  plugins.save({ paged: { enabled: true } });
  await plugins.start({ allowed: true });
  await until(() => plugins.list().find((p) => p.id === 'paged')?.state === 'running');
  assert.deepEqual(plugins.pages(), [{ id: 'paged', title: 'My page', plugin: 'Paged', href: '/p/paged/' }]);

  const express = require('express');
  const http = require('http');
  const app = express();
  plugins.mountPluginPages(app);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/p/paged/`);
    assert.equal(page.status, 200);
    // The page's token, written into its <head>
    const token = ((await page.clone().text()).match(/<meta name="jpmixer-token" content="([0-9a-f]+)">/) || [])[1];
    assert.ok(token, 'the page carries its token');
    assert.match(await page.clone().text(), /^<!doctype html>\n<meta name="jpmixer-token"/, 'after the doctype, so the page isn’t in quirks mode');
    assert.equal(token, plugins._pageToken('paged'));
    assert.notEqual(plugins._pageToken('other'), token, 'each plugin page has its own');
    assert.match(page.headers.get('content-security-policy'), /^sandbox allow-scripts/, 'sandboxed: no same-origin, so no cookies or JPMixer pages');
    assert.doesNotMatch(page.headers.get('content-security-policy'), /allow-same-origin/);
    assert.equal((await fetch(`${base}/p/paged/app.js`)).status, 200);
    for (const bad of ['/p/paged/../plugin.json', '/p/paged/%2e%2e/plugin.json', '/p/paged/..%2fplugin.json', '/p/paged/.hidden', '/p/other/']) {
      assert.equal((await fetch(base + bad)).status, 404, bad);
    }
    const call = (name, body, headers) => fetch(`${base}/plugin-api/paged/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'null', 'X-JPMixer-Token': token, ...headers }, body: JSON.stringify(body) });
    const ok = await call('add', { a: 2, b: 3 });
    assert.deepEqual(await ok.json(), { ok: true, result: { sum: 5 } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'null');
    const failed = await call('fail', {});
    assert.equal(failed.status, 400);
    assert.match((await failed.json()).error, /nope, on purpose/);
    assert.match((await (await call('missing', {})).json()).error, /doesn’t answer "missing"/);
    assert.equal((await call('add', { a: 1, b: 1 }, { Origin: 'https://evil.example' })).status, 403, 'another website can’t call it');
    assert.equal((await call('add', { a: 1, b: 1 }, { 'X-JPMixer-Token': '' })).status, 403, 'a sandboxed frame on another site (Origin: null, no token) can’t call it');
    assert.equal((await call('add', { a: 1, b: 1 }, { 'X-JPMixer-Token': plugins._pageToken('other') })).status, 403, 'nor another plugin’s page');
    assert.equal((await fetch(`${base}/p/paged/app.js`)).headers.get('access-control-allow-origin'), null, 'its files can’t be read from another site');
    const preflight = await fetch(`${base}/plugin-api/paged/add`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(preflight.status, 403);
    assert.equal(plugins.list().find((p) => p.id === 'paged').state, 'running', 'an error in a handler doesn’t stop the plugin');

    // Off: no page, no calls
    plugins.save({ paged: { enabled: false } });
    await plugins.apply();
    plugins._reset();
    assert.equal((await fetch(`${base}/p/paged/`)).status, 404);
    assert.equal((await call('add', { a: 1, b: 1 })).status, 404);
    assert.deepEqual(plugins.pages(), []);
  } finally {
    server.close();
    await plugins.stopAll();
  }
});

test('several cards, on every Home page or only FOH, with buttons and a text box that reach the plugin', async () => {
  // plugin.json: card ids checked
  const bad = (cards) => plugins.readManifest(makePlugin(`cards-bad-${Math.random().toString(36).slice(2, 7)}`, { id: 'cards-bad', name: 'Bad', main: 'index.js', permissions: ['card'], cards, settings: [{ key: 'a', label: 'A', type: 'text' }] }, 'module.exports = () => {};'));
  assert.match(bad([{ id: 'Now' }]).error, /up to 12 lowercase/);
  assert.match(bad([{ id: 'now' }, { id: 'now' }]).error, /Two cards use the id "now"/);
  for (const name of fs.readdirSync(path.join(userData, 'plugins'))) if (name.startsWith('cards-bad-')) fs.rmSync(path.join(userData, 'plugins', name), { recursive: true });

  makePlugin('stage', {
    id: 'stage', name: 'Stage', version: '1.0.0', main: 'index.js', permissions: ['card'],
    cards: [{ id: 'now', title: 'Now showing', homePages: 'all' }, { id: 'engineer', title: 'Engineer only' }],
    settings: [{ key: 'a', label: 'A', type: 'text' }],
  }, `
    module.exports = (jp) => {
      let slide = 1, message = '';
      const draw = () => jp.card.show({ value: String(slide), text: 'Line one\\nLine two', buttons: [{ id: 'next', label: 'Next' }, { id: 'off', label: 'Off', disabled: true }], input: { id: 'msg', placeholder: 'Message', button: 'Show' }, note: message }, 'now');
      draw();
      jp.card.show({ value: 'secret', buttons: [{ id: 'reset', label: 'Reset' }] }, 'engineer');
      jp.card.onPress(({ card, button, text }) => {
        if (card === 'now' && button === 'next') slide++;
        if (card === 'now' && button === 'msg') message = text;
        draw();
      });
    };
  `);
  plugins.save({ stage: { enabled: true } });
  await plugins.apply();
  const now = () => plugins.cards().find((c) => c.cardId === 'p-stage_now');
  await until(() => now()?.card && plugins.cards().find((c) => c.cardId === 'p-stage_engineer')?.card);
  assert.deepEqual(plugins.cards().filter((c) => c.id === 'stage').map((c) => [c.cardId, c.title, c.everyPage]), [['p-stage_now', 'Now showing', true], ['p-stage_engineer', 'Engineer only', false]]);
  assert.equal(now().card.text, 'Line one\nLine two', 'line breaks kept');
  assert.deepEqual(now().card.buttons.map((b) => [b.id, b.disabled]), [['next', false], ['off', true]]);

  // A press reaches the plugin, which updates its card
  assert.deepEqual(plugins.pressCard('p-stage_now', 'next', undefined, { foh: false }), { ok: true });
  await until(() => now().card.value === '2');
  assert.deepEqual(plugins.pressCard('p-stage_now', 'msg', 'Two minutes', { foh: false }), { ok: true });
  await until(() => now().card.note === 'Two minutes');
  // Only what the card shows, and an FOH-only card only from FOH Home
  assert.equal(plugins.pressCard('p-stage_now', 'delete-everything', undefined, { foh: true }).ok, false);
  assert.equal(plugins.pressCard('p-stage_now', 'off', undefined, { foh: true }).ok, false, 'a disabled button');
  assert.equal(plugins.pressCard('p-stage_engineer', 'reset', undefined, { foh: false }).ok, false, 'not on the other Home pages');
  assert.equal(plugins.pressCard('p-stage_engineer', 'reset', undefined, { foh: true }).ok, true);
  plugins.save({ stage: { enabled: false } });
  await plugins.apply();
});

test('replacing a plugin that’s on: it stays on only from the approved list and asking for nothing new', async () => {
  const copy = (version, permissions) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'jpmixer-replace-'));
    fs.writeFileSync(path.join(folder, 'plugin.json'), JSON.stringify({ id: 'swap-me', name: 'Swap me', version, permissions, settings: [{ key: 'note', label: 'Note', type: 'text', default: '' }] }));
    fs.writeFileSync(path.join(folder, 'index.js'), 'module.exports = async () => {};');
    return folder;
  };
  const on = () => plugins.list().find((p) => p.id === 'swap-me').enabled;
  try {
    assert.equal((await plugins.install(copy('1.0.0', ['card']), { origin: 'file' })).ok, true);
    assert.equal(on(), false, 'a new one starts off');
    plugins.save({ 'swap-me': { enabled: true } });
    assert.equal(plugins.replaceKeepsOn('swap-me', { permissions: ['card'] }, 'catalog'), true);
    assert.equal((await plugins.install(copy('1.0.1', ['card']), { origin: 'catalog' })).ok, true);
    assert.equal(on(), true, 'an approved update asking for the same stays on');
    assert.equal((await plugins.install(copy('1.1.0', ['card', 'console']), { origin: 'catalog' })).ok, true);
    assert.equal(on(), false, 'asking for more: off until it’s turned on again');
    plugins.save({ 'swap-me': { enabled: true } });
    assert.equal((await plugins.install(copy('1.1.1', ['card']), { origin: 'file' })).ok, true);
    assert.equal(on(), false, 'imported from a file: off');
  } finally {
    plugins.forget('swap-me');
    fs.rmSync(path.join(plugins.pluginsDir(), 'swap-me'), { recursive: true, force: true });
  }
});

test('quitting kills a plugin stuck in a loop instead of leaving it running', async () => {
  plugins._reset();
  makePlugin('stuck', { id: 'stuck', name: 'Stuck', permissions: ['card'], settings: [{ key: 'note', label: 'Note', type: 'text' }] }, `
    module.exports = (jp) => { jp.card.show({ value: 'looping' }); setTimeout(() => { for (;;) {} }, 50); };
  `);
  plugins.save({ stuck: { enabled: true } });
  await plugins.start({ allowed: true });
  await until(() => plugins.cards().find((c) => c.id === 'stuck')?.card?.value === 'looping');
  const child = plugins._running.get('stuck').child;
  await new Promise((r) => setTimeout(r, 200));
  // What main.js does: ask them to stop, wait a little less than the grace
  // period, then kill what's left
  const stopping = plugins.stopAll();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(child.exitCode, null, 'the stop message alone doesn’t end it');
  assert.equal(plugins.killAll(), 1);
  await stopping;
  assert.equal(child.signalCode, 'SIGKILL');
  assert.equal(plugins.killAll(), 0, 'nothing left');
});

test('a replace that fails half way puts the old copy back', async () => {
  const copy = (version) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'jpmixer-replace-'));
    fs.writeFileSync(path.join(folder, 'plugin.json'), JSON.stringify({ id: 'keep-old', name: 'Keep old', version, permissions: ['card'], settings: [{ key: 'note', label: 'Note', type: 'text', default: '' }] }));
    fs.writeFileSync(path.join(folder, 'index.js'), 'module.exports = async () => {};');
    return folder;
  };
  const target = path.join(plugins.pluginsDir(), 'keep-old');
  const version = () => JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8')).version;
  const rename = fs.renameSync;
  try {
    assert.equal((await plugins.install(copy('1.0.0'))).ok, true);
    // Moving the new copy in fails (as a file Windows holds open can make it)
    fs.renameSync = (from, to) => {
      if (path.basename(from).startsWith('.adding-')) throw new Error('EPERM: operation not permitted');
      return rename(from, to);
    };
    const result = await plugins.install(copy('2.0.0'));
    fs.renameSync = rename;
    assert.equal(result.ok, false);
    assert.equal(version(), '1.0.0', 'the old copy is back where it was');
    assert.deepEqual(fs.readdirSync(plugins.pluginsDir()).filter((n) => n.startsWith('.')), [], 'nothing left over');
    assert.equal((await plugins.install(copy('2.0.0'))).ok, true);
    assert.equal(version(), '2.0.0');
    assert.deepEqual(fs.readdirSync(plugins.pluginsDir()).filter((n) => n.startsWith('.')), [], 'the replaced copy is removed');
  } finally {
    fs.renameSync = rename;
    plugins.forget('keep-old');
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('after JPMixer updates, its own plugins that are older and unchanged take the copy it comes with; settings and on stay', async () => {
  plugins._reset();
  const bundled = plugins.bundledVersion('patch');
  const older = fs.mkdtempSync(path.join(os.tmpdir(), 'jpmixer-old-patch-'));
  fs.cpSync(plugins.checkBundled('patch').folder, older, { recursive: true });
  const manifestFile = path.join(older, 'plugin.json');
  fs.writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestFile, 'utf8')), version: '0.9.0' }));
  const installed = path.join(plugins.pluginsDir(), 'patch');
  const versionNow = () => JSON.parse(fs.readFileSync(path.join(installed, 'plugin.json'), 'utf8')).version;
  try {
    // As if from the approved list some time ago
    assert.equal((await plugins.install(older, { origin: 'catalog' })).ok, true);
    plugins.save({ patch: { enabled: true, settings: { kept: 'yes' } } });
    fs.mkdirSync(plugins.dataDir('patch'), { recursive: true });
    fs.writeFileSync(path.join(plugins.dataDir('patch'), 'patch.json'), '{"sockets":1}');
    const result = await plugins.updateOfficialFromBundled();
    assert.deepEqual(result.patch, { ok: true, from: '0.9.0', to: bundled });
    assert.equal(versionNow(), bundled);
    const entry = plugins.list().find((p) => p.id === 'patch');
    assert.equal(entry.enabled, true, 'it was on: it stays on');
    assert.equal(fs.readFileSync(path.join(plugins.dataDir('patch'), 'patch.json'), 'utf8'), '{"sockets":1}', 'its data is kept');
    assert.deepEqual(await plugins.updateOfficialFromBundled(), {}, 'up to date: nothing to do');

    // A copy changed by hand is left alone
    assert.equal((await plugins.install(older, { origin: 'catalog' })).ok, true);
    fs.appendFileSync(path.join(installed, 'index.js'), '\n// changed\n');
    plugins._reset();
    assert.deepEqual(await plugins.updateOfficialFromBundled(), {});
    assert.equal(versionNow(), '0.9.0');
  } finally {
    await plugins.stopAll();
    plugins.forget('patch');
    fs.rmSync(installed, { recursive: true, force: true });
    fs.rmSync(plugins.dataDir('patch'), { recursive: true, force: true });
  }
});
