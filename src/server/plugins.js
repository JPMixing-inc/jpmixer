'use strict';

// ── Plugins ────────────────────────────────────────────────────────────────
// Add-ons other people write for JPMixer. Each one is a folder in
// <userData>/plugins with a plugin.json (its name, what it asks to do, the
// settings it needs) and a JavaScript file. Settings → Plugins
// lists them; each is off until someone turns it on there.
//
// Every plugin runs in its own process (plugin-runner.js), never inside
// JPMixer: a plugin that crashes or hangs mid-service can't take the console
// connection or the pages with it. That process is JPMixer's own Electron
// run as plain Node, with Node's permission model on: it can read its own
// folder, write only to its own data folder (<userData>/plugin-data/<id>),
// and can't read config.json, start other programs or load native code.
// Network access stays open (integrations need it). Node calls the
// permission model a seat belt, not a sandbox, so a plugin is still someone
// else's code: Settings says so before one is turned on.
//
// Every plugin must declare at least one setting in plugin.json: those make
// its own tab under Plugins in Settings (settings.js), next to Smaart's
// and Shure's.
//
// A plugin with the "page" permission also has a page of its own (HTML,
// scripts and images in its folder), served at /p/<id>/ and listed with the
// Home pages. It's served sandboxed (CSP sandbox without same-origin), so it
// can't read JPMixer's own pages or their cookies, and it talks only to its
// plugin: POST /plugin-api/<id>/<name> reaches the plugin's
// jp.page.handle(name, fn) and answers with what fn returns
// (mountPluginPages, below).
//
// A plugin never gets the config. It gets its own settings, and only the
// data its plugin.json asks for (PERMISSIONS below), from the providers
// main.js hands to start(). It talks to JPMixer only through messages:
//   card      a card on FOH Home (title, a big value, rows, text, a note,
//             buttons and a text box); a plugin can have several ("cards" in
//             plugin.json), and one marked for every Home page shows on the
//             other Home pages too. A press on a card goes back to the plugin.
//   timers    its running timers, shown at the top of every Home page and
//             the Green Room screen
//   status    one line shown under it in Settings
//   request   the console's names or the Planning Center plan, once
// and JPMixer pushes 'console' / 'planningCenter' when they change.
// A plugin that exits is started again after a pause; five crashes in ten
// minutes and it stays stopped until it's turned off and on, or Reload.
//
// Where each came from is kept too: the approved list on GitHub
// (plugin-store.js), or a file or folder someone imported
// (source: 'catalog' | 'file'). An author can have a plugin
// restart by itself whenever its files change (watch).
//
// Which plugins are on, and their settings, are kept in plugins.json (not
// config.json, so a Settings save can never drop them). Each one is off until
// it's turned on in Settings → Plugins. (Up to 2.0.14 there was also an Allow
// plugins switch for all of them: see turnOffOthers.)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');
const { app } = require('electron');
const { writeFileAtomic, loadJsonObject } = require('./safe-write');
const { toNullProto } = require('./safe-object');

const ID = /^[a-z][a-z0-9-]{1,29}$/;
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const PERMISSIONS = {
  card: 'Show cards on the Home pages, with buttons that reach the plugin',
  console: 'See channel, control group and mix names, each channel’s 48V, and whether the console is connected',
  planningCenter: 'See the plan’s title, what’s live and what’s next from Planning Center',
  page: 'Show a page of its own, listed with the Home pages',
  timers: 'Show its running timers at the top of the Home pages and the Green Room screen',
  integration: 'Feed JPMixer’s own pages and Settings (official JPMixer plugins only)',
  faders: 'Move the console’s channel and control group faders and mutes (official JPMixer plugins only)',
  companion: 'Show Companion buttons through the Companion buttons plugin (official JPMixer plugins only)',
};
// Official JPMixer plugins: marked as JPMixer's own (and an integration can
// feed JPMixer's pages), as long as their files are the ones installed from
// the approved list (or from the copy that comes with JPMixer). An integration (Shure, Smaart, Companion) also has its
// on/off and settings in JPMixer's config, in its own Settings tab
// (integrations.js hands them over), not in plugins.json.
const OFFICIAL = { patch: {}, shure: { integration: true }, smaart: { integration: true }, companion: { integration: true }, 'custom-pages': { faders: true, companion: true }, propresenter: {} };
const canFaders = (id) => !!(Object.hasOwn(OFFICIAL, id) && OFFICIAL[id].faders);
const isIntegrationId = (id) => !!(Object.hasOwn(OFFICIAL, id) && OFFICIAL[id].integration);
const FIELD_TYPES = new Set(['text', 'password', 'number', 'checkbox', 'select']);
const COLORS = new Set(['green', 'yellow', 'red', 'blue', 'gray']);
const LEVELS = new Set(['ok', 'warn', 'error']);
const MAX_SETTINGS = 24, MAX_ROWS = 20, LOG_LINES = 200;
// A plugin's cards: up to MAX_CARDS, each with up to MAX_BUTTONS buttons.
// A card's id on the page is p-<plugin id> (its first or only card) or
// p-<plugin id>_<card id>, and a saved layout keeps ids of up to 32 characters.
const MAX_CARDS = 6, MAX_BUTTONS = 24, MAX_IMAGE_BYTES = 600 * 1024;
const CARD_KEY = /^[a-z][a-z0-9-]{0,11}$/;
const BUTTON_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const cardDomId = (pluginId, key) => (key ? `p-${pluginId}_${key}` : `p-${pluginId}`);
const RESTART_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];
const CRASH_WINDOW_MS = 10 * 60 * 1000, MAX_CRASHES = 5;
const STOP_GRACE_MS = 2000;
const CONSOLE_PUSH_MS = 3000, PCO_PUSH_MS = 15000, FADERS_PUSH_MS = 300;

const pluginsDir = () => path.join(app.getPath('userData'), 'plugins');
const dataDir = (id) => path.join(app.getPath('userData'), 'plugin-data', id);
const stateFile = () => path.join(app.getPath('userData'), 'plugins.json');
const RUNNER = path.join(__dirname, 'plugin-runner.js');
// The official plugins that come with JPMixer (for moving people over from
// the versions where these were built in): beside the app, or the repo's
// plugins/ folder when running from source
const bundledDir = () => (app.isPackaged && process.resourcesPath ? path.join(process.resourcesPath, 'plugins') : path.join(__dirname, '..', '..', 'plugins'));

const text = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');

// ── plugin.json ──
// A clean copy of one settings field, or null if it isn't one
function cleanField(f) {
  if (!f || typeof f !== 'object' || !KEY.test(String(f.key || '')) || !FIELD_TYPES.has(f.type)) return null;
  const out = { key: f.key, type: f.type, label: text(f.label, 60) || f.key, help: text(f.help, 240), placeholder: text(f.placeholder, 80) };
  if (f.type === 'number') {
    out.min = Number.isFinite(f.min) ? f.min : null;
    out.max = Number.isFinite(f.max) ? f.max : null;
  }
  if (f.type === 'select') {
    out.options = (Array.isArray(f.options) ? f.options : []).slice(0, 50)
      .map((o) => (o && typeof o === 'object' ? { value: text(o.value, 80), label: text(o.label, 80) || text(o.value, 80) } : { value: text(o, 80), label: text(o, 80) }))
      .filter((o) => o.value);
    if (!out.options.length) return null;
  }
  out.default = coerce(out, f.default);
  return out;
}

// A value as the field's type, or the field's default
function coerce(field, value) {
  switch (field.type) {
    case 'checkbox': return typeof value === 'boolean' ? value : field.default === true;
    case 'number': {
      let n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
      if (!Number.isFinite(n)) return Number.isFinite(field.default) ? field.default : null;
      if (field.min !== null && n < field.min) n = field.min;
      if (field.max !== null && n > field.max) n = field.max;
      return n;
    }
    case 'select': {
      const v = typeof value === 'string' ? value : '';
      if (field.options.some((o) => o.value === v)) return v;
      return field.default !== undefined && field.options.some((o) => o.value === field.default) ? field.default : field.options[0].value;
    }
    default: return typeof value === 'string' ? value.slice(0, 500) : typeof field.default === 'string' ? field.default : '';
  }
}

// { ok, manifest } or { ok: false, error } for the plugin in `folder`
function readManifest(folder) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(folder, 'plugin.json'), 'utf8')); }
  catch (e) { return { ok: false, error: e.code === 'ENOENT' ? 'No plugin.json in this folder.' : 'plugin.json isn’t valid JSON.' }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'plugin.json isn’t valid.' };
  const id = String(raw.id || '');
  if (!ID.test(id)) return { ok: false, error: 'plugin.json needs an "id": 2 to 30 lowercase letters, numbers and dashes, starting with a letter.' };
  const main = String(raw.main || 'index.js');
  const entry = path.resolve(folder, main);
  if (!entry.startsWith(path.resolve(folder) + path.sep) || !/\.c?js$/.test(entry)) return { ok: false, error: '"main" must be a .js file inside the plugin’s folder.' };
  if (!fs.existsSync(entry)) return { ok: false, error: `${main} is missing.` };
  const asked = Array.isArray(raw.permissions) ? raw.permissions : [];
  const unknown = asked.filter((p) => !Object.hasOwn(PERMISSIONS, p));
  if (unknown.length) return { ok: false, error: `Unknown permission: ${unknown.map(String).join(', ')}. This version of JPMixer knows ${Object.keys(PERMISSIONS).join(', ')}.` };
  if (asked.includes('integration') && !isIntegrationId(id)) return { ok: false, error: 'Only JPMixer’s own integrations can ask for "integration".' };
  if (asked.includes('faders') && !canFaders(id)) return { ok: false, error: 'Only JPMixer’s own plugins can ask for "faders".' };
  if (asked.includes('companion') && !(Object.hasOwn(OFFICIAL, id) && OFFICIAL[id].companion)) return { ok: false, error: 'Only JPMixer’s own plugins can ask for "companion".' };
  const settings = [];
  const keys = new Set();
  for (const f of (Array.isArray(raw.settings) ? raw.settings : []).slice(0, MAX_SETTINGS)) {
    const field = cleanField(f);
    if (!field) return { ok: false, error: `A setting in plugin.json isn’t valid: ${text(JSON.stringify(f), 80)}` };
    if (keys.has(field.key)) return { ok: false, error: `Two settings use the key "${field.key}".` };
    keys.add(field.key);
    settings.push(field);
  }
  // Every plugin has its own tab under Plugins in Settings, with its settings
  if (!settings.length) return { ok: false, error: 'plugin.json needs "settings" with at least one setting. They make the plugin’s own tab in Settings, under Plugins.' };
  const name = text(raw.name, 40) || id;
  // Its cards: "cards": [{ id, title, homePages }] for several, else "card": { title, homePages }.
  // homePages "all": on every Home page, not only FOH Home.
  const cards = [];
  if (asked.includes('card')) {
    const everyPage = (c) => !!(c && c.homePages === 'all');
    // Its starting size on the pages (Arrange page can change it)
    const size = (c) => (c && ['tall', 'wide', 'large'].includes(c.size) ? c.size : 'standard');
    if (Array.isArray(raw.cards) && raw.cards.length) {
      for (const c of raw.cards.slice(0, MAX_CARDS)) {
        const key = String((c && c.id) || '');
        if (!CARD_KEY.test(key)) return { ok: false, error: `A card's "id" must be up to 12 lowercase letters, numbers and dashes, starting with a letter: ${text(key, 40) || '(none)'}.` };
        if (cards.some((x) => x.key === key)) return { ok: false, error: `Two cards use the id "${key}".` };
        if (cardDomId(id, key).length > 32) return { ok: false, error: `The card id "${key}" is too long for this plugin's id. Plugin id and card id together can be up to 29 characters.` };
        cards.push({ key, title: text(c.title, 40) || name, everyPage: everyPage(c), size: size(c) });
      }
    } else {
      cards.push({ key: '', title: text(raw.card && raw.card.title, 40) || name, everyPage: everyPage(raw.card), size: size(raw.card) });
    }
  }
  // Its page: an .html file inside its folder (page/index.html unless it says)
  let page = null;
  if (asked.includes('page')) {
    const entryRel = String((raw.page && raw.page.entry) || 'page/index.html');
    const pageEntry = path.resolve(folder, entryRel);
    if (!pageEntry.startsWith(path.resolve(folder) + path.sep) || !/\.html?$/i.test(pageEntry)) return { ok: false, error: '"page.entry" must be an .html file inside the plugin’s folder.' };
    if (!fs.existsSync(pageEntry)) return { ok: false, error: `${entryRel} (its page) is missing.` };
    // listed: false keeps it off the Home pages list (opened only from its links)
    page = { title: text(raw.page && raw.page.title, 40) || name, entry: path.relative(folder, pageEntry).split(path.sep).join('/'), listed: !(raw.page && raw.page.listed === false) };
  }
  return {
    ok: true,
    manifest: {
      id, name, main,
      version: text(raw.version, 20),
      description: text(raw.description, 300),
      author: text(raw.author, 60),
      homepage: /^https:\/\/[^\s]{1,200}$/.test(String(raw.homepage || '')) ? String(raw.homepage) : '',
      permissions: [...new Set(asked)],
      settings,
      cardTitle: cards.length ? cards[0].title : name,
      cards,
      page,
    },
  };
}

// Every plugin in the plugins folder: { id, folder, manifest } or, for one
// that can't load, { id (the folder name), folder, error }
function scan() {
  let entries = [];
  try { entries = fs.readdirSync(pluginsDir(), { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  const seen = new Set();
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const folder = path.join(pluginsDir(), e.name);
    const read = readManifest(folder);
    if (!read.ok) { out.push({ id: e.name, folder, error: read.error }); continue; }
    if (seen.has(read.manifest.id)) { out.push({ id: e.name, folder, error: `Another folder already has the id "${read.manifest.id}".` }); continue; }
    seen.add(read.manifest.id);
    out.push({ id: read.manifest.id, folder, manifest: read.manifest });
  }
  return out;
}

// ── On/off and settings (plugins.json) ──
let state = Object.create(null); // id -> { enabled, settings }
let stateLoaded = false;
function loadState() {
  if (stateLoaded) return;
  stateLoaded = true;
  const data = loadJsonObject(stateFile(), app.getPath('userData'), 'plugins', (msg) => console.error('[JPMixer] ' + msg));
  if (data) state = toNullProto(data);
}
function saveState() {
  try { writeFileAtomic(stateFile(), JSON.stringify(state, null, 2)); return true; }
  catch (e) { console.error('[JPMixer] could not save plugins.json:', e.message); return false; }
}
// A plugin's settings: what's saved, as plugin.json describes them
function settingsFor(manifest) {
  // An integration's come from JPMixer's config, as integrations.js gives them
  if (isIntegrationId(manifest.id)) return JSON.parse(JSON.stringify((integrations[manifest.id] && integrations[manifest.id].settings) || {}));
  const saved = (state[manifest.id] && state[manifest.id].settings) || {};
  const out = {};
  for (const f of manifest.settings) out[f.key] = coerce(f, Object.hasOwn(saved, f.key) ? saved[f.key] : f.default);
  return out;
}

// ── Running ──
let providers = { console: null, planningCenter: null };
const running = new Map(); // id -> run
const crashed = new Map(); // id -> { at: [times], message }
let started = false;
let pushTimers = [];

function permissionFlag() {
  const flags = process.allowedNodeEnvironmentFlags;
  if (flags && flags.has('--permission')) return '--permission';
  if (flags && flags.has('--experimental-permission')) return '--experimental-permission';
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > 23 || (major === 23 && minor >= 5) || (major === 22 && minor >= 13) ? '--permission' : '--experimental-permission';
}

// Only what a process needs to run (Windows can't open sockets without SystemRoot)
function childEnv() {
  const env = { ELECTRON_RUN_AS_NODE: '1' };
  for (const k of ['LANG', 'LC_ALL', 'TZ', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[k]) env[k] = process.env[k];
  return env;
}

function fingerprint(entry, settings) {
  return crypto.createHash('sha1').update(JSON.stringify([entry.manifest, settings, entry.folder])).digest('hex');
}
const filesPrint = (entry) => crypto.createHash('sha1').update(JSON.stringify([entry.manifest, entry.folder])).digest('hex');

// ── Official plugins ──
// Every file's SHA-256, as installed (from the approved list, which checked
// each against it, or the copy with JPMixer): { "index.js": "…", … }
function hashFiles(folder) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.DS_Store') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out[path.relative(folder, p).split(path.sep).join('/')] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  walk(folder);
  return out;
}
const officialChecks = new Map(); // id -> { stamp, ok, folder, at }
function stampOf(folder) {
  const parts = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.DS_Store') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { const st = fs.statSync(p); parts.push(`${p}:${st.size}:${st.mtimeMs}`); }
    }
  };
  walk(folder);
  return parts.sort().join('|');
}
// Installed from the approved list before JPMixer recorded the files (Patch,
// on 2.0.13): official if they're the same as the copy that comes with
// JPMixer, or as an earlier version of it (official-history.json), and
// recorded from then on
function adoptFiles(entry) {
  try {
    const read = (name) => { try { return JSON.parse(fs.readFileSync(path.join(bundledDir(), name), 'utf8')); } catch (_) { return null; } };
    const catalog = read('catalog.json') || {};
    const history = read('official-history.json') || {};
    const listed = (Array.isArray(catalog.plugins) ? catalog.plugins : []).find((p) => p && p.id === entry.id);
    const earlier = history.plugins && Array.isArray(history.plugins[entry.id]) ? history.plugins[entry.id] : [];
    const lists = [listed, ...earlier].filter((v) => v && Array.isArray(v.files)).map((v) => v.files);
    if (!lists.length) return false;
    const now = hashFiles(entry.folder);
    const matches = (files) => {
      const want = Object.fromEntries(files.map((f) => [f.path, f.sha256]));
      return Object.keys(now).length === Object.keys(want).length && Object.entries(want).every(([f, h]) => now[f] === h);
    };
    if (!lists.some(matches)) return false;
    state = toNullProto(JSON.parse(JSON.stringify(state)));
    state[entry.id] = { ...state[entry.id], files: now };
    return saveState();
  } catch (_) { return false; }
}
// Checked again only when a file's size or time changes, and those are
// looked at no more than every few seconds (pages ask for every file)
const OFFICIAL_RECHECK_MS = 5000;
// `fresh`: look at the files now (deciding whether to start it), not a few seconds ago
function isOfficial(entry, { fresh = false } = {}) {
  if (!entry || !entry.manifest || !Object.hasOwn(OFFICIAL, entry.id)) return false;
  const hit = officialChecks.get(entry.id);
  if (!fresh && hit && hit.folder === entry.folder && Date.now() - hit.at < OFFICIAL_RECHECK_MS) return hit.ok;
  let stamp;
  try { stamp = stampOf(entry.folder); } catch (_) { return false; }
  if (hit && hit.folder === entry.folder && hit.stamp === stamp) { hit.at = Date.now(); return hit.ok; }
  loadState();
  let saved = state[entry.id];
  if (saved && saved.source === 'catalog' && !saved.files && adoptFiles(entry)) saved = state[entry.id];
  let ok = false;
  if (saved && ['catalog', 'bundled'].includes(saved.source) && saved.files && typeof saved.files === 'object') {
    try {
      const now = hashFiles(entry.folder);
      const want = saved.files;
      ok = Object.keys(now).length === Object.keys(want).length && Object.entries(want).every(([f, h]) => now[f] === h);
    } catch (_) { ok = false; }
  }
  // Kept either way (a copy that doesn't match isn't hashed again until it changes)
  officialChecks.set(entry.id, { stamp, ok, folder: entry.folder, at: Date.now() });
  return ok;
}
// Should this plugin be running? An integration: when its Settings tab has it
// on (and it's the approved copy). Any other: when it's on.
// Plugins being installed (their folder about to be swapped): held stopped till it's done
const installingIds = new Set();
function wantsRun(entry, { fresh = false } = {}) {
  if (!entry || !entry.manifest || installingIds.has(entry.id)) return false;
  if (isIntegrationId(entry.id)) return !!(integrations[entry.id] && integrations[entry.id].enabled) && isOfficial(entry, { fresh });
  return !!(state[entry.id] && state[entry.id].enabled === true);
}
// An integration's on/off and settings, from JPMixer's config (integrations.js)
let integrations = Object.create(null); // id -> { enabled, settings }

// The real path (macOS's temp and /var folders are symlinks), which is what
// Node's permission checks compare against
const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return p; } };

function startOne(entry) {
  const { manifest } = entry;
  const folder = real(entry.folder);
  const settings = settingsFor(manifest);
  const data = dataDir(manifest.id);
  try { fs.mkdirSync(data, { recursive: true }); } catch (_) {}
  const flag = permissionFlag();
  const execArgv = [
    flag,
    `--allow-fs-read=${RUNNER}`,
    `--allow-fs-read=${path.join(folder, '*')}`,
    `--allow-fs-read=${path.join(real(data), '*')}`,
    `--allow-fs-write=${path.join(real(data), '*')}`,
  ];
  // Network access stays open (integrations need it): newer Node's permission
  // model closes it unless asked (Node 20, inside JPMixer today, doesn't)
  if (process.allowedNodeEnvironmentFlags && process.allowedNodeEnvironmentFlags.has('--allow-net')) execArgv.push('--allow-net');
  // Packaged, the runner is inside app.asar, which Electron reads as a file
  if (RUNNER.includes(`.asar${path.sep}`)) execArgv.push(`--allow-fs-read=${RUNNER.slice(0, RUNNER.indexOf(`.asar${path.sep}`) + 5)}`);
  const run = {
    id: manifest.id, entry, settings, fp: fingerprint(entry, settings), files: filesPrint(entry), live: false,
    official: isOfficial(entry, { fresh: true }), // checked as it starts: the code it runs is what it loaded then
    child: null, cards: new Map(), images: new Map(), cardAt: null, timers: [], status: { level: 'ok', text: 'Starting…' },
    log: [], stopping: false, restartTimer: null, startedAt: Date.now(), lastPush: { console: '', planningCenter: '', faders: '' },
  };
  running.set(manifest.id, run);
  // A new run of an integration: JPMixer forgets what the last one shared
  for (const fn of shareListeners.get(manifest.id) || []) { try { fn('started', null); } catch (_) {} }
  let child;
  try {
    child = fork(RUNNER, [], { execPath: process.execPath, execArgv, env: childEnv(), cwd: folder, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json' });
  } catch (e) {
    run.status = { level: 'error', text: `Couldn’t start: ${e.message}` };
    return run;
  }
  run.child = child;
  const addLog = (level, line) => {
    if (!line) return;
    run.log.push({ at: new Date().toISOString(), level, text: line.slice(0, 1000) });
    if (run.log.length > LOG_LINES) run.log.splice(0, run.log.length - LOG_LINES);
  };
  const lines = (level) => {
    let buffer = '';
    return (chunk) => {
      buffer += String(chunk);
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop().slice(-2000);
      for (const p of parts) if (!/ExperimentalWarning: Permission|--trace-warnings/.test(p)) addLog(level, p);
    };
  };
  child.stdout.on('data', lines('info'));
  child.stderr.on('data', lines('error'));
  child.on('message', (msg) => onMessage(run, msg, addLog));
  child.on('error', (e) => addLog('error', e.message));
  child.on('exit', (code, signal) => onExit(run, code, signal));
  send(run, { type: 'start', plugin: { id: manifest.id, name: manifest.name, version: manifest.version, folder, dataFolder: real(data) }, entry: path.resolve(folder, manifest.main), settings, permissions: manifest.permissions });
  return run;
}

function send(run, msg) {
  if (!run.child || !run.child.connected) return false;
  try { run.child.send(msg); return true; } catch (_) { return false; }
}

// Line breaks kept (a slide's lyrics), other control characters dropped
const longText = (v, max) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');
// A card: a big value with its label, then its parts — text, rows (each can
// have up to 3 small buttons: a timer's Start and Reset), pictures, a text
// box and buttons — then up to 6 sections, each a heading with the same
// parts (a controller: On screen, Controls, Timers…), and a note at the bottom.
const IMAGE_NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;
function cleanCard(card) {
  if (!card || typeof card !== 'object') return null;
  const color = (c) => (COLORS.has(c) ? c : '');
  const buttonId = (v) => (BUTTON_ID.test(String(v ?? '')) ? String(v) : '');
  const cleanButtons = (list, max) => (Array.isArray(list) ? list : []).slice(0, max)
    .filter((b) => b && typeof b === 'object' && buttonId(b.id))
    .map((b) => ({ id: buttonId(b.id), label: text(b.label, 30) || buttonId(b.id), color: color(b.color), active: b.active === true, disabled: b.disabled === true, ...(b.page === true ? { page: true } : {}) }));
  const part = (p) => ({
    rows: (Array.isArray(p.rows) ? p.rows : []).slice(0, MAX_ROWS)
      .filter((r) => r && typeof r === 'object')
      .map((r) => ({ label: text(r.label, 40), value: text(r.value, 40), color: color(r.color), ...(Array.isArray(r.buttons) && r.buttons.length ? { buttons: cleanButtons(r.buttons, 3) } : {}) })),
    text: longText(p.text, 600),
    // Pictures the plugin sends with jp.card.image(name, …); src is added when the card is read
    images: (Array.isArray(p.images) ? p.images : []).slice(0, 4)
      .filter((i) => i && typeof i === 'object' && IMAGE_NAME.test(String(i.name || '')))
      .map((i) => ({ name: String(i.name), label: text(i.label, 24), caption: longText(i.caption, 160) })),
    buttons: cleanButtons(p.buttons, MAX_BUTTONS),
    input: p.input && typeof p.input === 'object' && buttonId(p.input.id) ? {
      id: buttonId(p.input.id),
      placeholder: text(p.input.placeholder, 60),
      value: text(p.input.value, 200),
      button: text(p.input.button, 20) || 'Send',
    } : null,
  });
  return {
    title: text(card.title, 40),
    value: text(card.value, 24),
    unit: text(card.unit, 12),
    label: text(card.label, 80),
    color: color(card.color),
    ...part(card),
    sections: (Array.isArray(card.sections) ? card.sections : []).slice(0, 6)
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({ title: text(x.title, 40), ...part(x) })),
    note: text(card.note, 200),
  };
}
// Everything on a card that can be pressed: its buttons, its rows' buttons
// and its text boxes, in it and in its sections
function pressables(card) {
  const out = [];
  for (const p of [card, ...(card.sections || [])]) {
    out.push(...p.buttons, ...p.rows.flatMap((r) => r.buttons || []));
    if (p.input) out.push({ ...p.input, isInput: true });
  }
  return out;
}
// A card as the pages get it: each picture with its address, if the plugin has sent it
function withImages(run, cardId, card) {
  if (!card) return null;
  const fill = (list) => list.map((i) => {
    const img = run && run.images.get(`${cardId}/${i.name}`);
    // By what's in it: Next becoming Now is a picture the browser already has
    return img ? { ...i, src: `/plugin-cards/image/${cardId}/${img.hash}` } : i;
  });
  return { ...card, images: fill(card.images), sections: card.sections.map((x) => ({ ...x, images: fill(x.images) })) };
}
// Running timers for the top of the pages: up to 8, each { name, time, over }
// (over: past zero, shown in red). time is shown as the plugin writes it.
function cleanTimers(list) {
  return (Array.isArray(list) ? list : []).slice(0, 8)
    .filter((t) => t && typeof t === 'object' && text(t.time, 16))
    .map((t) => ({ name: text(t.name, 40), time: text(t.time, 16), over: t.over === true }));
}
// Which of its cards a message is about: its id, or the first card
function cardKeyOf(run, key) {
  const list = run.entry.manifest.cards || [];
  if (key === undefined || key === null || key === '') return list.length ? list[0].key : null;
  return list.some((c) => c.key === key) ? key : null;
}

async function onMessage(run, msg, addLog) {
  if (!msg || typeof msg !== 'object' || running.get(run.id) !== run) return;
  const can = (p) => run.entry.manifest.permissions.includes(p);
  switch (msg.type) {
    case 'card': case 'card-clear': {
      if (!can('card')) { addLog('error', 'card.show: plugin.json doesn’t ask for the "card" permission.'); return; }
      const key = cardKeyOf(run, msg.key);
      if (key === null) { addLog('error', `card.show: plugin.json has no card with the id "${text(String(msg.key), 40)}".`); return; }
      if (msg.type === 'card') run.cards.set(key, cleanCard(msg.card)); else run.cards.delete(key);
      run.cardAt = new Date().toISOString();
      return;
    }
    // A picture for a card (jp.card.image): kept here, and fetched by the
    // pages once per change from /plugin-cards/image/…, not sent every second
    case 'card-image': {
      if (!can('card')) return;
      const key = cardKeyOf(run, msg.key);
      const name = String(msg.name || '');
      if (key === null || !IMAGE_NAME.test(name)) { addLog('error', `card.image: no card "${text(String(msg.key), 40)}", or a name that isn't lowercase letters, numbers and dashes.`); return; }
      const slot = `${cardDomId(run.id, key)}/${name}`;
      if (msg.data === null) { run.images.delete(slot); return; }
      const type = ['image/jpeg', 'image/png', 'image/webp'].includes(msg.mime) ? msg.mime : null;
      const buf = typeof msg.data === 'string' ? Buffer.from(msg.data, 'base64') : null;
      if (!type || !buf || !buf.length || buf.length > MAX_IMAGE_BYTES) { addLog('error', 'card.image: a JPEG, PNG or WebP of up to 600 kB.'); return; }
      if (!run.images.has(slot) && run.images.size >= 16) { addLog('error', 'card.image: up to 16 pictures at once.'); return; }
      run.images.set(slot, { type, buf, hash: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) });
      return;
    }
    case 'timers':
      if (!can('timers')) { addLog('error', 'timers.show: plugin.json doesn’t ask for the "timers" permission.'); return; }
      run.timers = cleanTimers(msg.list);
      return;
    case 'status':
      run.status = { level: LEVELS.has(msg.level) ? msg.level : 'ok', text: text(msg.text, 160) };
      return;
    case 'settings-live': // it takes new settings without a restart
      run.live = true;
      return;
    case 'shares': {
      // Only an official integration feeds JPMixer's own pages
      if (!can('integration') || !isIntegrationId(run.id) || !run.official) { addLog('error', 'jp.integration.share: only official JPMixer integrations can use it.'); return; }
      for (const one of (Array.isArray(msg.list) ? msg.list : []).slice(0, 500)) {
        const event = String((one && one.event) || '');
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(event)) continue;
        for (const fn of shareListeners.get(run.id) || []) { try { fn(event, one.data); } catch (e) { console.error(`[JPMixer] ${run.id} share:`, e.message); } }
      }
      return;
    }
    case 'integration-reply': {
      const call = run.integrationCalls && run.integrationCalls.get(msg.id);
      if (!call) return;
      run.integrationCalls.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.error) call.reject(Object.assign(new Error(text(msg.error, 300) || 'The plugin couldn’t do that.'), { fromPlugin: true }));
      else call.resolve(msg.result === undefined ? null : msg.result);
      return;
    }
    case 'page-reply': {
      const call = run.pageCalls && run.pageCalls.get(msg.id);
      if (!call) return;
      run.pageCalls.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.error) call.reject(Object.assign(new Error(text(msg.error, 300) || 'The plugin couldn’t do that.'), { fromPlugin: true }));
      else call.resolve(msg.result === undefined ? null : msg.result);
      return;
    }
    case 'request': {
      const what = msg.what;
      if (!['console', 'planningCenter', 'faders'].includes(what) || !can(what)) { send(run, { type: 'reply', id: msg.id, error: `plugin.json doesn’t ask for the "${String(what)}" permission.` }); return; }
      if (what === 'faders' && !run.official) { send(run, { type: 'reply', id: msg.id, error: 'Only an official copy of a JPMixer plugin can use the faders.' }); return; }
      try { send(run, { type: 'reply', id: msg.id, result: what === 'faders' ? provideFaders(msg.want) : await provide(what) }); }
      catch (e) { send(run, { type: 'reply', id: msg.id, error: e.message || 'Not available right now.' }); }
      return;
    }
    // Companion buttons through the Companion buttons plugin (jp.companion):
    // JPMixer's own plugins only, with their approved files
    case 'companion-call': {
      const reply = (out) => send(run, { type: 'reply', id: msg.id, ...out });
      if (!can('companion') || !(OFFICIAL[run.id] && OFFICIAL[run.id].companion) || !run.official) { reply({ error: 'Only an official copy of a JPMixer plugin can use Companion buttons.' }); return; }
      if (!['surfaces', 'view', 'press', 'status'].includes(msg.op) || typeof providers.companion !== 'function') { reply({ error: 'Companion buttons aren’t available here.' }); return; }
      try { reply({ result: JSON.parse(JSON.stringify((await providers.companion(msg.op, msg.body && typeof msg.body === 'object' ? msg.body : {})) ?? null)) }); }
      catch (e) { reply({ error: e.message || 'Companion buttons aren’t available right now.' }); }
      return;
    }
    // A fader or mute move (jp.faders.set): JPMixer's own plugins only, with
    // their approved files; the plugin keeps its own limits (the level caps)
    case 'fader-set': {
      const reply = (out) => send(run, { type: 'reply', id: msg.id, ...out });
      if (!can('faders') || !canFaders(run.id) || !run.official) { reply({ error: 'Only an official copy of a JPMixer plugin can move the faders.' }); return; }
      const c = msg.change && typeof msg.change === 'object' ? msg.change : {};
      const kind = c.kind === 'ch' || c.kind === 'cg' ? c.kind : null;
      const n = Number.isInteger(c.number) ? c.number : NaN;
      const what = c.what === 'fader' || c.what === 'mute' ? c.what : null;
      if (!kind || !(n >= 1 && n <= 256) || !what) { reply({ error: 'jp.faders.set() needs { kind: "ch" | "cg", number, level } or { kind, number, muted }.' }); return; }
      const value = what === 'fader' ? Number(c.value) : c.value === true;
      if (what === 'fader' && !Number.isFinite(value)) { reply({ error: 'The level must be a number of dB.' }); return; }
      try { reply({ result: !!(providers.setFader && providers.setFader(kind, n, what, value)) }); }
      catch (e) { reply({ error: e.message || 'The console isn’t available right now.' }); }
      return;
    }
    default:
  }
}

// Shared by every plugin and the push timers, and asked for at most every
// PROVIDE_EVERY_MS: a plugin asking in a loop can't hammer Planning Center
const PROVIDE_EVERY_MS = 2000;
const provided = new Map(); // what -> { at, promise }
function provide(what) {
  const hit = provided.get(what);
  if (hit && (hit.pending || Date.now() - hit.at < PROVIDE_EVERY_MS)) return hit.promise; // still being fetched: joined
  const fn = providers[what];
  const promise = (async () => {
    if (typeof fn !== 'function') return null;
    const value = await fn();
    return value === undefined ? null : JSON.parse(JSON.stringify(value));
  })();
  const entry = { at: Date.now(), promise, pending: true };
  provided.set(what, entry);
  promise.then(() => { entry.pending = false; entry.at = Date.now(); }, () => { if (provided.get(what) === entry) provided.delete(what); });
  return promise;
}

function onExit(run, code, signal) {
  run.child = null;
  // An integration's pages stop showing what it last shared
  for (const fn of shareListeners.get(run.id) || []) { try { fn('stopped', null); } catch (_) {} }
  for (const calls of [run.pageCalls, run.integrationCalls]) {
    for (const call of (calls || new Map()).values()) { clearTimeout(call.timer); call.reject(new Error('The plugin stopped.')); }
    if (calls) calls.clear();
  }
  if (running.get(run.id) !== run) return;
  if (run.stopping) { running.delete(run.id); return; }
  // An unexpected exit: start it again after a pause, unless it keeps crashing
  const now = Date.now();
  const record = crashed.get(run.id) || { at: [] };
  record.at = record.at.filter((t) => now - t < CRASH_WINDOW_MS).concat(now);
  const why = run.status.level === 'error' && run.status.text ? run.status.text : signal ? `Stopped (${signal}).` : `Stopped (exit code ${code}).`;
  record.message = why;
  crashed.set(run.id, record);
  if (record.at.length >= MAX_CRASHES) {
    run.status = { level: 'error', text: `Stopped after crashing ${MAX_CRASHES} times. ${why} Turn it off and on, or Reload, to try again.` };
    run.gaveUp = true;
    return;
  }
  const delay = RESTART_DELAYS_MS[Math.min(record.at.length - 1, RESTART_DELAYS_MS.length - 1)];
  run.status = { level: 'error', text: `${why} Starting again in ${Math.round(delay / 1000)} s.` };
  run.restartTimer = setTimeout(() => {
    if (running.get(run.id) !== run || run.stopping) return;
    running.delete(run.id);
    const entry = scan().find((e) => e.id === run.id && e.manifest);
    loadState();
    if (entry && wantsRun(entry, { fresh: true })) startOne(entry);
  }, delay);
  if (run.restartTimer.unref) run.restartTimer.unref();
}

function stopOne(id) {
  const run = running.get(id);
  if (!run) return Promise.resolve();
  run.stopping = true;
  clearTimeout(run.restartTimer);
  if (!run.child) { running.delete(id); return Promise.resolve(); }
  const child = run.child;
  return new Promise((resolve) => {
    const done = () => { clearTimeout(kill); if (running.get(id) === run) running.delete(id); resolve(); };
    const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, STOP_GRACE_MS);
    child.once('exit', done);
    if (!send(run, { type: 'stop' })) { try { child.kill(); } catch (_) {} }
  });
}

// Starts what's on, stops what's off or gone, and restarts any whose
// settings or files changed. `force` restarts every one that's on (Reload).
async function apply({ force = false } = {}) {
  loadState();
  const entries = scan().filter((e) => e.manifest);
  const wanted = new Map(entries.filter((e) => wantsRun(e, { fresh: true })).map((e) => [e.id, e]));
  const stops = [];
  for (const [id, run] of running) {
    const entry = wanted.get(id);
    const settings = entry ? settingsFor(entry.manifest) : null;
    // Only its settings changed, and it takes them live: no restart
    if (entry && !force && !run.gaveUp && run.live && run.child && filesPrint(entry) === run.files && fingerprint(entry, settings) !== run.fp) {
      if (send(run, { type: 'settings', settings })) { run.settings = settings; run.fp = fingerprint(entry, settings); continue; }
    }
    // One that gave up after crashing stays stopped through an ordinary save
    // (every Settings save, and a phone changing a card's options, ran this):
    // only Reload, off and on, or new settings or files try it again
    const changed = !entry || force || fingerprint(entry, settings) !== run.fp;
    if (changed) stops.push(stopOne(id));
  }
  await Promise.all(stops);
  for (const [id, entry] of wanted) {
    if (force || !running.has(id)) crashed.delete(id);
    if (!running.has(id)) startOne(entry);
  }
  updateWatchers(wanted);
}

// ── Restart when its files change (for plugin authors) ──
// One watcher per plugin that's on and has it ticked; a burst of saves
// restarts it once, half a second after the last
const watchers = new Map(); // id -> { watcher, folder, timer }
function updateWatchers(wanted) {
  for (const [id, w] of watchers) {
    const entry = wanted.get(id);
    if (!entry || !(state[id] && state[id].watch === true) || entry.folder !== w.folder) { clearTimeout(w.timer); try { w.watcher.close(); } catch (_) {} watchers.delete(id); }
  }
  for (const [id, entry] of wanted) {
    if (watchers.has(id) || !(state[id] && state[id].watch === true)) continue;
    let watcher;
    try { watcher = fs.watch(entry.folder, { recursive: true }); } catch (_) {
      try { watcher = fs.watch(entry.folder); } catch (_) { continue; } // no recursive watching on this system
    }
    const w = { watcher, folder: entry.folder, timer: null };
    watcher.on('change', (_type, file) => {
      if (file && /(^|[\\/])(\.|node_modules[\\/]\.cache)/.test(String(file))) return; // .DS_Store, editor swap files
      clearTimeout(w.timer);
      w.timer = setTimeout(() => restart(id).catch(() => {}), 500);
    });
    watcher.on('error', () => {});
    watchers.set(id, w);
  }
}

// The faders: straight from the backend's memory (no Planning Center behind
// it), so no shared cache. `want` [{ kind, n }]: strips to ask the console for
function provideFaders(want) {
  const fn = providers.faders;
  if (typeof fn !== 'function') return { supported: false, connected: false, ch: {}, cg: {} };
  return JSON.parse(JSON.stringify(fn(Array.isArray(want) ? want : null) || { supported: false, ch: {}, cg: {} }));
}
function pushFaders() {
  const runs = [...running.values()].filter((r) => r.child && r.official && r.entry.manifest.permissions.includes('faders'));
  if (!runs.length) return;
  let value;
  try { value = provideFaders(null); } catch (_) { return; }
  const key = JSON.stringify(value);
  for (const run of runs) {
    if (run.lastPush.faders === key) continue;
    if (send(run, { type: 'faders', data: value })) run.lastPush.faders = key;
  }
}

// Sends the console's names / the plan to plugins that asked, when they change
async function push(what) {
  const runs = [...running.values()].filter((r) => r.child && r.entry.manifest.permissions.includes(what));
  if (!runs.length) return;
  let value;
  try { value = await provide(what); } catch (_) { return; }
  const key = JSON.stringify(value);
  for (const run of runs) {
    if (run.lastPush[what] === key) continue;
    if (send(run, { type: what, data: value })) run.lastPush[what] = key;
  }
}

function start(given = {}) {
  providers = { console: given.console || null, planningCenter: given.planningCenter || null, faders: given.faders || null, setFader: given.setFader || null, pageBase: given.pageBase || null, companion: given.companion || null };
  provided.clear();
  if (started) return apply();
  started = true;
  removeLeftovers();
  pushTimers = [
    setInterval(() => push('console'), CONSOLE_PUSH_MS),
    setInterval(() => push('planningCenter'), PCO_PUSH_MS),
    setInterval(pushFaders, FADERS_PUSH_MS),
  ];
  for (const t of pushTimers) if (t.unref) t.unref();
  return apply();
}

// Allow plugins is gone (2.0.15): each plugin's own switch is the only one.
// For anyone who had it off, each plugin that isn't JPMixer's own is turned
// off once, so none starts by itself just because the switch went. The ids
// turned off.
function turnOffOthers() {
  const off = list().filter((p) => p.manifest && p.enabled && !p.official && !isIntegrationId(p.id)).map((p) => p.id);
  if (off.length) save(Object.fromEntries(off.map((id) => [id, { enabled: false }])));
  return off;
}

// ── Official integrations (integrations.js) ──
// Their on/off and settings from JPMixer's config: { shure: { enabled, settings }, … }
function setIntegrations(next) {
  const clean = Object.create(null);
  for (const [id, v] of Object.entries(next || {})) {
    if (!isIntegrationId(id) || !v || typeof v !== 'object') continue;
    clean[id] = { enabled: v.enabled === true, settings: v.settings && typeof v.settings === 'object' ? JSON.parse(JSON.stringify(v.settings)) : {} };
  }
  integrations = clean;
  return started ? apply() : Promise.resolve();
}
// What an integration learned and JPMixer saved (Shure's receivers): its
// settings become that, without sending them back to it (it has them), so a
// restart starts from there and a later apply() doesn't see a change
function noteIntegrationSettings(id, settings) {
  if (!isIntegrationId(id) || !integrations[id] || !settings || typeof settings !== 'object') return;
  const clean = JSON.parse(JSON.stringify(settings));
  integrations[id] = { ...integrations[id], settings: clean };
  const run = running.get(id);
  if (run) { run.settings = clean; run.fp = fingerprint(run.entry, clean); }
}
// Something an integration shares with JPMixer: fn(event, data). 'started'
// (data null) comes first each time a new process starts, before anything it
// shares, and 'stopped' when one ends (stopped, crashed or turned off)
const shareListeners = new Map(); // id -> Set(fn)
function onShare(id, fn) {
  if (!shareListeners.has(id)) shareListeners.set(id, new Set());
  shareListeners.get(id).add(fn);
  return () => shareListeners.get(id).delete(fn);
}
// JPMixer's own call to an integration (a Companion press, the Smaart card's options)
const INTEGRATION_CALL_TIMEOUT_MS = 5000;
let integrationCallId = 0;
function callIntegration(id, name, body, timeoutMs = INTEGRATION_CALL_TIMEOUT_MS) {
  const run = running.get(id);
  if (!run || !run.child || !isIntegrationId(id) || !run.entry.manifest.permissions.includes('integration')) return Promise.reject(Object.assign(new Error('not running'), { notRunning: true }));
  run.integrationCalls = run.integrationCalls || new Map();
  if (run.integrationCalls.size >= 50) return Promise.reject(new Error('busy'));
  return new Promise((resolve, reject) => {
    const callId = ++integrationCallId;
    const timer = setTimeout(() => { run.integrationCalls.delete(callId); reject(new Error('The plugin didn’t answer in time.')); }, timeoutMs);
    run.integrationCalls.set(callId, { resolve, reject, timer });
    if (!send(run, { type: 'integration-call', id: callId, name, body })) { clearTimeout(timer); run.integrationCalls.delete(callId); reject(Object.assign(new Error('not running'), { notRunning: true })); }
  });
}
// An official plugin as it is here: installed? official? running? its status
function officialState(id) {
  const entry = scanSoon().find((e) => e.id === id && e.manifest);
  const run = running.get(id);
  return {
    installed: !!entry, official: !!entry && isOfficial(entry), version: entry ? entry.manifest.version : null,
    running: !!(run && run.child), state: run ? (run.gaveUp ? 'crashed' : run.child ? 'running' : 'restarting') : 'off',
    status: run ? run.status : null,
  };
}
// The version of the copy that comes with JPMixer (null if there's none)
function bundledVersion(id) {
  try {
    const catalog = JSON.parse(fs.readFileSync(path.join(bundledDir(), 'catalog.json'), 'utf8'));
    const listed = (Array.isArray(catalog.plugins) ? catalog.plugins : []).find((p) => p && p.id === id);
    return listed && typeof listed.version === 'string' ? listed.version : null;
  } catch (_) { return null; }
}
// The official plugins that come with JPMixer, as their catalog lists them
// (for Find plugins: installable with no internet, or before they're on the
// approved list on GitHub)
function bundledCatalog() {
  try {
    const catalog = JSON.parse(fs.readFileSync(path.join(bundledDir(), 'catalog.json'), 'utf8'));
    return (Array.isArray(catalog.plugins) ? catalog.plugins : []).filter((p) => p && Object.hasOwn(OFFICIAL, p.id));
  } catch (_) { return []; }
}
// The copy of an official plugin that comes with JPMixer, after checking each
// file against that copy's catalog: { ok, folder } or { ok: false, error }
function checkBundled(id) {
  if (!Object.hasOwn(OFFICIAL, id)) return { ok: false, error: 'Not an official plugin.' };
  const listed = bundledCatalog().find((p) => p.id === id);
  if (!listed || !Array.isArray(listed.files)) return { ok: false, error: 'The copy of this plugin that comes with JPMixer is missing.' };
  const folder = path.join(bundledDir(), String(listed.path || id));
  try {
    const now = hashFiles(folder);
    const want = Object.fromEntries(listed.files.map((f) => [f.path, f.sha256]));
    if (Object.keys(now).length !== Object.keys(want).length || !Object.entries(want).every(([f, h]) => now[f] === h)) return { ok: false, error: 'The copy of this plugin that comes with JPMixer doesn’t match its list.' };
  } catch (e) { return { ok: false, error: `Couldn’t read the copy that comes with JPMixer: ${e.message}` }; }
  return { ok: true, folder };
}
// Installs an official plugin from the copy that comes with JPMixer (moving
// someone over from a version where it was built in, or with no internet)
async function installBundled(id) {
  const check = checkBundled(id);
  return check.ok ? install(check.folder, { origin: 'bundled' }) : check;
}

// > 0 when version a is newer than b (x.y.z)
function versionNewer(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0), pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

// After JPMixer updates: each of JPMixer's own plugins that's installed,
// unchanged since it was installed, and older than the copy that comes with
// this JPMixer is replaced by that copy (installing a plugin never updated it
// when the app did, so Macs kept old versions). Its settings and data are
// kept; one that's on stays on unless the new version asks for more
// (install()). A copy changed by hand, or a newer one from the approved list,
// is left as it is. The integrations (Shure, Smaart, Companion) are done by
// integrations.js. { id: { ok, from, to } or { ok: false, error } }
async function updateOfficialFromBundled(log = () => {}) {
  const out = {};
  for (const id of Object.keys(OFFICIAL)) {
    if (isIntegrationId(id) || installingIds.has(id)) continue;
    const entry = scan().find((e) => e.id === id && e.manifest);
    if (!entry) continue;
    const bundled = bundledVersion(id), from = entry.manifest.version;
    if (!bundled || versionNewer(bundled, from) <= 0) continue;
    if (!isOfficial(entry, { fresh: true })) { log(`${entry.manifest.name} ${from} isn’t updated to ${bundled}: it was changed after it was installed.`); continue; }
    const result = await installBundled(id);
    out[id] = result.ok ? { ok: true, from, to: bundled } : { ok: false, error: result.error };
    log(result.ok ? `Updated ${entry.manifest.name} from ${from} to ${bundled} (the copy that comes with JPMixer).` : `Couldn’t update ${entry.manifest.name} to ${bundled}: ${result.error}`);
  }
  return out;
}

// Quitting: ask each to stop, and don't wait (each also exits when JPMixer's
// end of the channel closes)
function stopAll() {
  for (const w of watchers.values()) { clearTimeout(w.timer); try { w.watcher.close(); } catch (_) {} }
  watchers.clear();
  for (const t of pushTimers) clearInterval(t);
  pushTimers = [];
  started = false;
  const all = [...running.keys()].map(stopOne);
  return Promise.all(all);
}

// The last step of quitting: a plugin that hasn't exited by now (stuck in a
// loop, so it never reads the stop message or notices the channel closing)
// would be left running with no JPMixer. Kill whatever is still there.
function killAll() {
  let killed = 0;
  for (const run of running.values()) {
    const child = run.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) continue;
    try { child.kill('SIGKILL'); killed++; } catch (_) {}
  }
  return killed;
}

// ── For Settings ──
function list() {
  loadState();
  return scan().map((e) => {
    const run = running.get(e.id);
    const on = !!(state[e.id] && state[e.id].enabled === true);
    const saved = state[e.id] || {};
    const base = { id: e.id, folder: e.folder, enabled: isIntegrationId(e.id) ? !!(integrations[e.id] && integrations[e.id].enabled) : on, source: saved.source || 'file', watch: saved.watch === true,
      official: isOfficial(e), integration: isIntegrationId(e.id) };
    if (!e.manifest) return { ...base, error: e.error, state: 'invalid' };
    return {
      ...base,
      manifest: e.manifest,
      // A page kept off the Home pages list says so, not "listed with the Home pages"
      permissions: e.manifest.permissions.map((p) => ({ id: p, text: p === 'page' && e.manifest.page && e.manifest.page.listed === false ? 'Show a page of its own, opened only from its links' : PERMISSIONS[p] })),
      settings: settingsFor(e.manifest),
      state: run ? (run.gaveUp ? 'crashed' : run.child ? 'running' : 'restarting') : base.enabled ? (base.official || !isIntegrationId(e.id) ? 'starting' : 'crashed') : 'off',
      // An integration that's on but whose files changed doesn't run: said so, not "starting"
      status: run ? run.status : base.enabled && isIntegrationId(e.id) && !base.official ? { level: 'error', text: 'Its files have changed, so it isn’t running. Save & Apply puts the approved copy back.' } : null,
      hasCard: e.manifest.permissions.includes('card'),
    };
  });
}

function getLog(id) {
  const run = running.get(id);
  return run ? run.log.slice() : [];
}

// { [id]: { enabled, settings } } from Settings' Save & Apply. Only plugins
// that exist, and only the settings each declares.
function save(changes) {
  loadState();
  if (!changes || typeof changes !== 'object') return { ok: false, error: 'Nothing to save.' };
  const entries = new Map(scan().filter((e) => e.manifest).map((e) => [e.id, e]));
  const next = toNullProto(JSON.parse(JSON.stringify(state)));
  for (const [id, change] of Object.entries(changes)) {
    const entry = entries.get(id);
    if (!entry || !change || typeof change !== 'object') continue;
    const current = next[id] || { enabled: false, settings: {} };
    const settings = { ...(current.settings || {}) };
    if (change.settings && typeof change.settings === 'object') {
      for (const f of entry.manifest.settings) if (Object.hasOwn(change.settings, f.key)) settings[f.key] = coerce(f, change.settings[f.key]);
    }
    next[id] = {
      ...current,
      enabled: typeof change.enabled === 'boolean' ? change.enabled : current.enabled === true,
      settings,
      watch: typeof change.watch === 'boolean' ? change.watch : current.watch === true,
    };
  }
  const previous = state;
  state = next;
  if (!saveState()) { state = previous; return { ok: false, error: 'Couldn’t save the plugin settings.' }; }
  return { ok: true };
}

// Stops one and starts it again if it's on (after its files change)
async function restart(id) {
  await stopOne(id);
  crashed.delete(id);
  return apply();
}

// ── Adding one (Settings → Add plugin…) ──
// Copies a plugin's folder into the plugins folder: plain files and folders
// only (no links that could point elsewhere), at most MAX_INSTALL_BYTES.
// Replacing one already there swaps the folder in one step. Returns
// { ok, manifest, replaced } or { ok: false, error }.
const MAX_INSTALL_BYTES = 100 * 1024 * 1024;
function measure(folder) {
  let bytes = 0, files = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) throw new Error(`It contains a link (${path.relative(folder, p)}). Copy the real files into the folder instead.`);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { bytes += fs.statSync(p).size; files++; }
      if (bytes > MAX_INSTALL_BYTES) throw new Error('It’s over 100 MB.');
    }
  };
  walk(folder);
  return { bytes, files };
}
function previewInstall(source) {
  const read = readManifest(source);
  if (!read.ok) return read;
  const from = real(source);
  if (from === real(pluginsDir()) || from.startsWith(real(pluginsDir()) + path.sep)) return { ok: false, error: 'That folder is already in JPMixer’s plugins folder.' };
  try { measure(source); } catch (e) { return { ok: false, error: e.message }; }
  const existing = scan().find((e) => e.manifest && e.manifest.id === read.manifest.id);
  return { ok: true, manifest: read.manifest, existing: existing ? existing.manifest : null };
}
// Replacing a plugin that's on: it stays on only when the new copy is from
// the approved list (or the copy that comes with JPMixer) and asks for
// nothing the old one didn't. Imported from a file, or asking for more, it's
// turned off, so its permissions are shown before it runs. It used to stay
// on with whatever it asked for, while the prompt said it stays off.
function replaceKeepsOn(id, manifest, origin) {
  loadState();
  if (!Object.hasOwn(state, id) || state[id].enabled !== true || origin === 'file') return false;
  const old = scan().find((e) => e.manifest && e.manifest.id === id);
  if (!old) return false;
  const had = new Set(old.manifest.permissions || []);
  return (manifest.permissions || []).every((p) => had.has(p));
}
// `origin`: 'catalog' (the approved list) or 'file' (imported)
// Deletes a replaced copy; a file Windows still holds open can stop that, so
// what's left (its name starts with a dot, so it's never loaded) is tried
// again the next time JPMixer starts
function removeLeftover(folder) {
  try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (_) {}
}
function removeLeftovers() {
  let names = [];
  try { names = fs.readdirSync(pluginsDir()); } catch (_) { return; }
  for (const name of names) if (/^\.(?:adding|removing)-/.test(name) && !installingIds.size) removeLeftover(path.join(pluginsDir(), name));
}

async function install(source, { origin = 'file' } = {}) {
  const check = previewInstall(source);
  if (!check.ok) return check;
  const id = check.manifest.id;
  if (installingIds.has(id)) return { ok: false, error: 'It’s being installed already.' };
  const keepOn = check.existing ? replaceKeepsOn(id, check.manifest, origin) : false; // before the old copy goes
  installingIds.add(id); // nothing starts the old copy while its folder is swapped
  const target = path.join(pluginsDir(), id);
  const stamp = Date.now();
  const temp = path.join(pluginsDir(), `.adding-${id}-${stamp}`);
  // The old copy is moved aside, not deleted, until the new one is in place:
  // deleting first (on Windows a file still held open makes it fail half way)
  // could leave neither copy. If anything fails, the old one is put back.
  const aside = []; // [where it was, where it went]
  try {
    fs.mkdirSync(pluginsDir(), { recursive: true });
    fs.cpSync(source, temp, { recursive: true, verbatimSymlinks: true });
    await stopOne(id);
    const found = check.existing ? scan().find((e) => e.manifest && e.manifest.id === id) : null;
    const old = found ? found.folder : null; // gone in the meantime: nothing to replace
    for (const folder of new Set([old, target].filter((f) => f && fs.existsSync(f)))) {
      const to = path.join(pluginsDir(), `.removing-${id}-${stamp}-${aside.length}`);
      fs.renameSync(folder, to);
      aside.push([folder, to]);
    }
    fs.renameSync(temp, target);
  } catch (e) {
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch (_) {}
    for (const [was, to] of aside.reverse()) { try { if (!fs.existsSync(was)) fs.renameSync(to, was); } catch (_) {} }
    installingIds.delete(id);
    await apply();
    return { ok: false, error: `Couldn’t copy it: ${e.message}` };
  }
  for (const [, to] of aside) removeLeftover(to);
  installingIds.delete(id);
  crashed.delete(id);
  loadState();
  state = toNullProto(JSON.parse(JSON.stringify(state)));
  // An official plugin's files, as installed, so it can be told apart from a copy changed since
  let files = null;
  if ((origin === 'catalog' || origin === 'bundled') && Object.hasOwn(OFFICIAL, id)) { try { files = hashFiles(target); } catch (_) { files = null; } }
  state[id] = { enabled: false, settings: {}, ...(state[id] || {}), source: origin, ...(files ? { files } : {}) };
  if (!keepOn) state[id].enabled = false;
  if (!files) delete state[id].files;
  officialChecks.delete(id);
  scanned = { at: 0, list: [] }; // the folder changed: read it again next time
  saveState();
  await apply();
  return { ok: true, manifest: check.manifest, replaced: !!check.existing };
}

// Forgets a plugin's on/off and settings (after its folder is removed)
function forget(id) {
  loadState();
  if (!Object.hasOwn(state, id)) return true;
  const previous = state;
  state = toNullProto(JSON.parse(JSON.stringify(state)));
  delete state[id];
  scanned = { at: 0, list: [] };
  if (!saveState()) { state = previous; return false; }
  return true;
}

// ── For FOH Home ──
// The cards of plugins that are on and ask for one, in plugin order
// FOH Home asks every 2 seconds from every screen: the folder is read again
// at most that often
let scanned = { at: 0, list: [] };
function scanSoon() {
  if (Date.now() - scanned.at > 2000) scanned = { at: Date.now(), list: scan() };
  return scanned.list;
}
// Every card of each one (a plugin can have several): { id (the plugin),
// key (the card's own id, '' for a plugin's only card), cardId (its id on
// the page), title, card, state, everyPage (on every Home page, not only FOH) }
function cards() {
  loadState();
  return scanSoon()
    .filter((e) => e.manifest && e.manifest.permissions.includes('card') && !isIntegrationId(e.id) && wantsRun(e))
    .flatMap((e) => {
      const run = running.get(e.id);
      const stateName = run ? (run.gaveUp ? 'crashed' : run.child ? 'running' : 'restarting') : 'starting';
      return (e.manifest.cards || []).map((c) => {
        const cardId = cardDomId(e.id, c.key);
        return { id: e.id, key: c.key, cardId, title: c.title, card: withPageLinks(e, withImages(run, cardId, (run && run.cards.get(c.key)) || null)), state: stateName, everyPage: c.everyPage, size: c.size || 'standard' };
      });
    });
}

// A button with page: true opens the plugin's own page (2.0.21): its address
// is filled in here, only for a plugin with a page that's on, so a card can
// never send a phone anywhere else. Without one, the button isn't shown.
function withPageLinks(e, card) {
  if (!card) return card;
  const href = e.manifest.permissions.includes('page') && e.manifest.page ? `/p/${e.id}/` : null;
  const fix = (list) => (list || []).flatMap((b) => (!b.page ? [b] : href ? [{ ...b, href }] : []));
  const part = (p) => ({ ...p, buttons: fix(p.buttons), rows: (p.rows || []).map((r) => (r.buttons ? { ...r, buttons: fix(r.buttons) } : r)) });
  return { ...part(card), sections: (card.sections || []).map(part) };
}

// A card's picture for the pages (GET /plugin-cards/image/<card>/<hash>, or
// by its name): only for a card shown on that page (FOH Home: any; the
// others: every-page cards)
function cardImage(cardId, nameOrHash, { foh = true } = {}) {
  const card = cards().find((c) => c.cardId === cardId && (foh || c.everyPage));
  const run = card && running.get(card.id);
  if (!run) return null;
  const want = String(nameOrHash);
  const byName = run.images.get(`${cardId}/${want}`);
  if (byName) return byName;
  for (const [slot, img] of run.images) if (slot.startsWith(`${cardId}/`) && img.hash === want) return img;
  return null;
}

// Every running plugin's running timers, for the top of the Home pages and
// the Green Room: [{ plugin, name, time, over }]
function runningTimers() {
  const out = [];
  for (const run of running.values()) {
    if (!run.child || !run.entry.manifest.permissions.includes('timers')) continue;
    for (const t of run.timers) out.push({ plugin: run.id, ...t });
  }
  return out.slice(0, 12);
}

// A button or text box pressed on a card (POST /plugin-cards/press): only
// one the card is showing now, sent on to the plugin's jp.card.onPress
function pressCard(cardId, button, value, { foh = true } = {}) {
  const card = cards().find((c) => c.cardId === cardId && (foh || c.everyPage));
  const run = card && running.get(card.id);
  if (!card || !card.card || !run || !run.child) return { ok: false, status: 404, error: 'That card isn’t available right now.' };
  const id = String(button || '');
  const target = pressables(card.card).find((b) => b.id === id && !b.page);
  if (!target || target.disabled) return { ok: false, status: 400, error: 'That button isn’t on the card.' };
  const msg = { type: 'card-press', key: card.key, button: id };
  if (target.isInput) msg.text = longText(String(value ?? ''), 200);
  return send(run, msg) ? { ok: true } : { ok: false, status: 503, error: 'The plugin isn’t running right now.' };
}

// ── Plugin pages ──
// A plugin that's on and has the "page" permission: its folder and page
const pageEntry = (id) => {
  if (!ID.test(String(id || ''))) return null;
  loadState();
  const entry = scanSoon().find((e) => e.manifest && e.manifest.id === id && e.manifest.permissions.includes('page') && e.manifest.page);
  if (!entry || !wantsRun(entry)) return null;
  const folder = real(entry.folder);
  const file = path.join(folder, ...entry.manifest.page.entry.split('/'));
  return { folder, dir: path.dirname(file), index: path.basename(file), title: entry.manifest.page.title };
};
// For the Home pages list: every plugin page that can be opened now (with
// { all: true }, also those kept off the list, for Settings' Open button)
function pages({ all = false } = {}) {
  loadState();
  return scanSoon()
    .filter((e) => e.manifest && e.manifest.page && e.manifest.permissions.includes('page') && wantsRun(e) && (all || e.manifest.page.listed !== false))
    .map((e) => ({ id: e.id, title: e.manifest.page.title, plugin: e.manifest.name, href: `/p/${e.id}/` }));
}

// A call from a plugin's page to the plugin's jp.page.handle(name, fn)
const PAGE_CALL_TIMEOUT_MS = 10000;
let pageCallId = 0;
// `from`: { local } true when the page was opened on this computer, from
// JPMixer or Settings (access.js), for a plugin's editing tools
function callPage(id, name, body, from = { local: false }) {
  const run = running.get(id);
  if (!run || !run.child || !run.entry.manifest.permissions.includes('page')) return Promise.reject(Object.assign(new Error('The plugin isn’t running right now.'), { status: 503 }));
  run.pageCalls = run.pageCalls || new Map();
  if (run.pageCalls.size >= 20) return Promise.reject(Object.assign(new Error('The plugin is busy. Try again.'), { status: 429 }));
  return new Promise((resolve, reject) => {
    const callId = ++pageCallId;
    const timer = setTimeout(() => { run.pageCalls.delete(callId); reject(Object.assign(new Error('The plugin didn’t answer in time.'), { status: 504 })); }, PAGE_CALL_TIMEOUT_MS);
    run.pageCalls.set(callId, { resolve, reject, timer });
    if (!send(run, { type: 'page-call', id: callId, name, body, from: { local: from.local === true, ...(from.local === true && from.base ? { base: text(from.base, 200) } : {}) } })) { clearTimeout(timer); run.pageCalls.delete(callId); reject(Object.assign(new Error('The plugin isn’t running right now.'), { status: 503 })); }
  });
}

// GET /p/<id>/…        the plugin's page and its files, sandboxed
// POST /plugin-api/<id>/<name>   { …JSON } → the plugin → JSON
// A sandboxed page has an opaque origin, so its calls arrive with
// Origin: null, the same as a sandboxed frame on any other website. So each
// call also carries the page's token (X-JPMixer-Token), which JPMixer writes
// into the page's HTML as it serves it (<meta name="jpmixer-token">). Another
// site can't read that HTML (no CORS) or frame the page (frame-ancestors),
// and another plugin's page gets its own plugin's token, not this one's.
const PAGE_CSP = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads; frame-ancestors 'self'";
// Kept across restarts (in userData), so an open page still works after JPMixer restarts
let pageSecret = null;
function secret() {
  if (pageSecret) return pageSecret;
  const file = path.join(app.getPath('userData'), 'plugin-pages.key');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(saved)) return (pageSecret = saved);
  } catch (_) { /* made below */ }
  pageSecret = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(file, pageSecret, { mode: 0o600 }); } catch (e) { console.error('[JPMixer] Couldn’t save the plugin page key:', e.message); }
  return pageSecret;
}
const pageToken = (id) => crypto.createHmac('sha256', secret()).update(`plugin-page:${id}`).digest('hex').slice(0, 40);
// Written into the page only when it's opened on this computer (JPMixer's own
// window, or a browser opened from Settings), and sent back with its calls:
// a sandboxed page's calls carry no cookies, so this says where it was opened
const localToken = (id) => crypto.createHmac('sha256', secret()).update(`plugin-page-local:${id}:${require('./access').localPass()}`).digest('hex').slice(0, 40);
const sameToken = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
function mountPluginPages(app) {
  const express = require('express');
  app.get(/^\/p\/([a-z][a-z0-9-]{1,29})(\/.*)?$/, (req, res) => {
    const id = req.params[0];
    if (!req.params[1]) { res.redirect(301, `/p/${id}/`); return; }
    const page = pageEntry(id);
    res.set('Cache-Control', 'no-cache');
    if (!page) { res.status(404).type('text/plain').send('This plugin page isn’t available. Its plugin may be off (Settings → Plugins).'); return; }
    // Express has already decoded the path once
    let rel = req.params[1].slice(1);
    if (!rel) rel = page.index;
    const parts = rel.split('/');
    if (parts.some((x) => !x || x === '..' || x.startsWith('.')) || rel.includes('\\')) { res.status(404).end(); return; }
    const file = path.resolve(page.dir, ...parts);
    if (!file.startsWith(page.dir + path.sep)) { res.status(404).end(); return; }
    let stat;
    try { stat = fs.statSync(file); } catch (_) { res.status(404).end(); return; }
    if (!stat.isFile()) { res.status(404).end(); return; }
    res.set('Content-Security-Policy', PAGE_CSP);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    // An HTML page gets its token, as the first thing in its <head>
    if (/\.html?$/i.test(file)) {
      let html;
      try { html = fs.readFileSync(file, 'utf8'); } catch (_) { res.status(404).end(); return; }
      let meta = `<meta name="jpmixer-token" content="${pageToken(id)}">`;
      if (require('./access').fromThisComputer(req)) meta += `\n<meta name="jpmixer-local" content="${localToken(id)}">`;
      // In its <head>; with none, after the doctype (before it would put the page in quirks mode)
      if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (m) => `${m}\n${meta}`);
      else if (/^\s*<!doctype[^>]*>/i.test(html)) html = html.replace(/^\s*<!doctype[^>]*>/i, (m) => `${m}\n${meta}`);
      else html = `${meta}\n${html}`;
      res.type('html').send(html);
      return;
    }
    res.sendFile(file);
  });
  const allowOrigin = (req) => {
    const origin = req.headers.origin;
    return origin === 'null' || origin === `http://${req.headers.host}` || origin === undefined;
  };
  app.options('/plugin-api/:id/:name', (req, res) => {
    if (!allowOrigin(req)) { res.status(403).end(); return; }
    res.set('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.set('Access-Control-Allow-Methods', 'POST');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-JPMixer-Plugin, X-JPMixer-Token, X-JPMixer-Local');
    res.set('Access-Control-Max-Age', '600');
    res.status(204).end();
  });
  app.post('/plugin-api/:id/:name', express.json({ limit: '512kb' }), async (req, res) => {
    const { id, name } = req.params;
    res.set('Cache-Control', 'no-store');
    const ok = allowOrigin(req) && ID.test(id) && sameToken(req.headers['x-jpmixer-token'], pageToken(id)) && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(name);
    if (!ok) { res.status(403).json({ ok: false, error: 'Not allowed. Reload the page.' }); return; }
    if (req.headers.origin) res.set('Access-Control-Allow-Origin', req.headers.origin);
    if (!pageEntry(id)) { res.status(404).json({ ok: false, error: 'This plugin isn’t on.' }); return; }
    const local = sameToken(req.headers['x-jpmixer-local'], localToken(id));
    // Opened on this computer: also the address phones use (as Settings shows it)
    const from = { local };
    if (local && typeof providers.pageBase === 'function') { try { from.base = String((await providers.pageBase()) || ''); } catch (_) { /* left out */ } }
    try { res.json({ ok: true, result: await callPage(id, name, req.body === undefined ? null : req.body, from) }); }
    catch (e) { res.status(e.status || (e.fromPlugin ? 400 : 500)).json({ ok: false, error: e.message || 'The plugin couldn’t do that.' }); }
  });
}

// For Settings → Performance: each running plugin's process
function processes() {
  return [...running.values()].filter((r) => r.child && r.child.pid).map((r) => ({ id: r.id, name: r.entry.manifest.name, pid: r.child.pid }));
}

// ── Backups (auto-backup.js, backup-restore.js) ──
// Which plugins are on and their settings, as plugins.json keeps them. Not
// how each was installed: a restore never installs a plugin, so one that isn't
// on this Mac yet takes its settings once it's installed. JPMixer's own
// integrations (Shure, Smaart, Companion) are in the config's backup instead.
// Without passwords: a plugin's password settings are left out, and every
// setting of one that isn't installed (its fields aren't known).
function backupAll({ includeCredentials = true } = {}) {
  loadState();
  const manifests = new Map(scan().filter((e) => e.manifest).map((e) => [e.id, e.manifest]));
  const out = {};
  for (const [id, saved] of Object.entries(state)) {
    if (!ID.test(id) || isIntegrationId(id) || !saved || typeof saved !== 'object') continue;
    let settings = saved.settings && typeof saved.settings === 'object' ? { ...saved.settings } : {};
    if (!includeCredentials) {
      const m = manifests.get(id);
      if (!m) settings = {};
      else for (const f of m.settings) if (f.type === 'password') delete settings[f.key];
    }
    out[id] = { enabled: saved.enabled === true, settings };
  }
  return out;
}
// A backup's plugins, kept to what plugins.json can hold: an id, on or off,
// and settings of plain values (text, numbers, true/false)
function cleanBackup(data) {
  const out = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const [id, v] of Object.entries(data).slice(0, 64)) {
    if (!ID.test(id) || isIntegrationId(id) || !v || typeof v !== 'object') continue;
    const settings = {};
    for (const [k, x] of Object.entries(v.settings && typeof v.settings === 'object' ? v.settings : {}).slice(0, MAX_SETTINGS)) {
      if (!KEY.test(k)) continue;
      if (typeof x === 'string') settings[k] = x.slice(0, 2000);
      else if ((typeof x === 'number' && Number.isFinite(x)) || typeof x === 'boolean') settings[k] = x;
    }
    out[id] = { enabled: v.enabled === true, settings };
  }
  return out;
}
const countBackup = (data) => ({ plugins: Object.keys(data || {}).length, on: Object.values(data || {}).filter((v) => v.enabled).length });
// Restored over what's here, plugin by plugin (its other settings and how
// it was installed are kept). The whole plugins.json before is returned, for
// putting back if the rest of the restore fails.
function restoreBackup(data) {
  loadState();
  const before = JSON.parse(JSON.stringify(state));
  const previous = state;
  // Built on a copy, kept only once it's saved: a failed write leaves the
  // plugins as they were, in memory too (the next save would have written it)
  state = toNullProto(JSON.parse(JSON.stringify(state)));
  for (const [id, v] of Object.entries(cleanBackup(data))) {
    const was = state[id] && typeof state[id] === 'object' ? state[id] : {};
    state[id] = { ...was, enabled: v.enabled, settings: { ...(was.settings || {}), ...v.settings } };
  }
  if (saveState()) return before;
  state = previous;
  return null;
}
// ── Plugin data in backups ──
// JPMixer's own plugins whose work is in a file of their own: Patch's patch
// and Custom Pages' pages (which plugins.json, above, doesn't hold). Each
// plugin reads its file as it starts, so a restore stops it, writes the file
// and starts it again. A Custom Pages link's key opens the page: like a
// password, it's left out of an export without them, and a restore of one
// keeps this Mac's key for the same page (a page new here gets a new link).
const BACKUP_DATA = { patch: 'patch.json', 'custom-pages': 'pages.json' };
const MAX_DATA_BYTES = 5 * 1024 * 1024;
const PAGE_KEY = /^[A-Za-z0-9_-]{24}$/;
function readDataFile(id) {
  const file = path.join(dataDir(id), BACKUP_DATA[id]);
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > MAX_DATA_BYTES) throw new Error('too big');
  return fs.readFileSync(file, 'utf8');
}
function backupData({ includeCredentials = true } = {}) {
  const out = {};
  for (const id of Object.keys(BACKUP_DATA)) {
    let value;
    try { value = JSON.parse(readDataFile(id)); } catch (_) { continue; } // none yet, or unreadable: left out
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (!includeCredentials && id === 'custom-pages' && Array.isArray(value.pages)) {
      value = { ...value, pages: value.pages.map((p) => { const rest = { ...(p || {}) }; delete rest.key; return rest; }) };
    }
    out[id] = value;
  }
  return out;
}
function cleanBackupData(data) {
  const out = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const id of Object.keys(BACKUP_DATA)) {
    const v = Object.hasOwn(data, id) ? data[id] : null;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    let text;
    try { text = JSON.stringify(v); } catch (_) { continue; }
    if (text.length > MAX_DATA_BYTES) continue;
    if (id === 'patch' && !Array.isArray(v.boxes)) continue;
    if (id === 'custom-pages' && !Array.isArray(v.pages)) continue;
    out[id] = JSON.parse(text);
  }
  return out;
}
const countBackupData = (data) => {
  const clean = cleanBackupData(data);
  return { patch: clean.patch ? clean.patch.boxes.length : null, pages: clean['custom-pages'] ? clean['custom-pages'].pages.length : null };
};
// Writes each plugin's file while it's stopped, then starts what's on again.
// → { id: the file's text before (null: there was none) }, for putBackData
async function writeDataFiles(files) {
  const ids = Object.keys(files);
  for (const id of ids) installingIds.add(id); // not started again mid-write
  const before = {};
  try {
    for (const id of ids) {
      await stopOne(id);
      const file = path.join(dataDir(id), BACKUP_DATA[id]);
      try { before[id] = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; before[id] = null; }
      if (files[id] === null) { fs.rmSync(file, { force: true }); continue; }
      fs.mkdirSync(dataDir(id), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, files[id]);
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    // Back as they were, for those already written
    for (const [id, text] of Object.entries(before)) {
      const file = path.join(dataDir(id), BACKUP_DATA[id]);
      try { if (text === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, text); } catch (_) {}
    }
    for (const id of ids) installingIds.delete(id);
    await apply();
    throw e;
  }
  for (const id of ids) installingIds.delete(id);
  await apply();
  return before;
}
async function restoreData(data) {
  const clean = cleanBackupData(data);
  const files = {};
  for (const [id, value] of Object.entries(clean)) {
    if (id === 'custom-pages') {
      let keys = new Map();
      try { keys = new Map((JSON.parse(readDataFile(id)).pages || []).filter((p) => p && PAGE_KEY.test(String(p.key))).map((p) => [p.id, p.key])); } catch (_) {}
      value.pages = value.pages.map((p) => (p && typeof p === 'object' && !PAGE_KEY.test(String(p.key))
        ? { ...p, key: keys.get(p.id) || crypto.randomBytes(18).toString('base64url') }
        : p));
    }
    files[id] = JSON.stringify(value);
  }
  if (!Object.keys(files).length) return {};
  return writeDataFiles(files);
}
const putBackData = (before) => writeDataFiles(before || {});

function replaceState(saved) {
  state = toNullProto(JSON.parse(JSON.stringify(saved || {})));
  return saveState();
}

module.exports = {
  backupAll, cleanBackup, countBackup, restoreBackup, replaceState,
  backupData, cleanBackupData, countBackupData, restoreData, putBackData,
  processes, pages, callPage, mountPluginPages, _pageToken: (id) => pageToken(id),
  setIntegrations, noteIntegrationSettings, bundledVersion, versionNewer, updateOfficialFromBundled, onShare, callIntegration, officialState, installBundled, checkBundled, bundledCatalog, isIntegrationId, OFFICIAL, bundledDir,
  isRunning: (id) => { const run = running.get(id); return !!(run && run.child); },
  isInstalled: (id) => scanSoon().some((e) => e.id === id && e.manifest),
  start, turnOffOthers, apply, restart, stopAll, killAll, stopOne, list, getLog, save, forget, cards, pressCard, cardImage, runningTimers, readManifest, scan, previewInstall, install, replaceKeepsOn,
  pluginsDir, dataDir, PERMISSIONS,
  _cleanCard: cleanCard, _coerce: coerce, _running: running,
  _setRestartDelays: (list) => { RESTART_DELAYS_MS.splice(0, RESTART_DELAYS_MS.length, ...list); },
  _reset: () => { state = Object.create(null); stateLoaded = false; crashed.clear(); provided.clear(); scanned = { at: 0, list: [] }; officialChecks.clear(); },
};
