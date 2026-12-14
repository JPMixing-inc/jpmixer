'use strict';
// Releases (a send switched back on, or a mute/solo taken off) that couldn't
// reach the console before JPMixer stopped: a quit, or a Save & Apply restart,
// while the console was away. start() forgets every mute, so without this
// those sends stayed off on the console with nothing on any phone to show it.
// Kept in a small file per console type and sent the next time JPMixer
// connects to it, within 12 hours of the release. LV1 keeps its own (it also
// holds levels); M32, WING and KLANG only need which sends to release.
//
// A key is the backend's own: "ch:aux" (M32, WING) or "mute:ch:aux" /
// "solo:ch:aux" (KLANG).
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const KEEP_MS = 12 * 60 * 60 * 1000;
const MAX_KEYS = 20000;
const KEY = /^(?:(?:mute|solo):)?\d{1,4}:\d{1,4}$/;

function unsentReleases(name, logEvent = () => {}) {
  const file = () => path.join(app.getPath('userData'), `${name}-unsent-releases.json`);
  // key -> when it was released, from the file: sent on connect
  let carried = new Map();
  return {
    // At start(): what the last stop kept. The file is removed once read; a
    // stop before they're sent saves them again with their first time.
    load() {
      carried = new Map();
      try {
        const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
        fs.rmSync(file(), { force: true });
        const now = Date.now();
        for (const [key, at] of Object.entries((data && data.releases) || {})) {
          if (carried.size >= MAX_KEYS) break;
          if (KEY.test(key) && Number.isFinite(at) && now - at < KEEP_MS && at <= now) carried.set(key, at);
        }
      } catch (_) { /* none kept */ }
      return carried.size;
    },
    // On connect: the kept ones, handed over once (the caller sends those
    // not held by a mute or solo again since)
    take() {
      const keys = [...carried.keys()];
      if (keys.length) logEvent('releases-sent', `${keys.length} unmute(s) kept from before JPMixer last stopped`);
      carried = new Map();
      return keys;
    },
    // At stop(): `keys` are the releases that may not have arrived (only
    // pass them when the console wasn't connected). The carried ones that
    // haven't been sent yet are kept too.
    save(keys) {
      const now = Date.now();
      const releases = Object.create(null);
      let count = 0;
      for (const [key, at] of carried) { releases[key] = at; count++; }
      for (const key of keys) if (count < MAX_KEYS && KEY.test(key) && !(key in releases)) { releases[key] = now; count++; }
      try {
        if (count) {
          fs.writeFileSync(file(), JSON.stringify({ savedAt: now, releases }));
          logEvent('releases-kept', `${count} unmute(s) the console couldn't be sent, kept for when it's back`);
        } else fs.rmSync(file(), { force: true });
      } catch (_) { /* best effort */ }
      carried = new Map();
      return count;
    },
  };
}

module.exports = { unsentReleases, KEEP_MS };
