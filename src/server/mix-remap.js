'use strict';

// dLive: JPMixer numbers the console's aux mixes 1, 2, 3… (mono ones, then
// stereo ones: see dlive-server.js's mix layout). When the console's mixes
// change (a new show, a changed bus config) those numbers mean other mixes,
// and everything JPMixer keeps by mix number went with the number, not the
// mix: a mix's name, colour and own channel list (auxOverrides), its Ear
// Scenes, the Planning Center position mapped to it, a wireless mic's mix.
//
// Each mix is known by what it is on the console ("m3" mono aux 3, "s1"
// stereo aux 1). The layout the settings were made under is saved
// (dliveMixLayout); on a change, each setting moves to the mix's new number.
// One for a mix the console no longer has is set aside (dliveParked) and put
// back if that mix comes back (Sunday's show loaded again after Wednesday's).
// Settings for a number that wasn't a mix are left where they are.

const identities = (mixMap) => (Array.isArray(mixMap) ? mixMap.map((m) => `${m.stereo ? 's' : 'm'}${m.n}`) : []);

const plain = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const copy = (v) => JSON.parse(JSON.stringify(v));

// cfg: the config; allScenes: { snapshot: { aux: values } }; before/after:
// identities in aux order. → { cfg: the changed fields, scenes, moved, parked, restored }
function remap(cfg, allScenes, before, after) {
  const oldAux = new Map(before.map((id, i) => [String(i + 1), id])); // aux -> identity
  const newAux = new Map(after.map((id, i) => [id, String(i + 1)]));  // identity -> aux
  const parked = copy(plain(cfg.dliveParked));
  const park = (id) => (parked[id] ||= {});
  // Where a mix number goes: its new number, null when that mix is gone
  // (set aside), or itself when it wasn't one of the old mixes
  const target = (aux) => {
    const id = oldAux.get(String(aux));
    if (!id) return { to: String(aux) };
    return newAux.has(id) ? { to: newAux.get(id), id } : { to: null, id };
  };
  const moved = [], gone = new Set();
  for (const [aux, id] of oldAux) {
    const to = newAux.get(id);
    if (!to) gone.add(id); else if (to !== aux) moved.push([Number(aux), Number(to)]);
  }

  // A mix's own settings, by key
  const overrides = {}, kept = {};
  for (const [aux, value] of Object.entries(plain(cfg.auxOverrides))) {
    const t = target(aux);
    if (t.to === null) { park(t.id).override = value; continue; }
    (t.id ? overrides : kept)[t.to] = value;
  }
  const auxOverrides = { ...kept, ...overrides }; // a moved mix wins its new number

  // Values that are mix numbers: { name: aux }
  const mapValues = (map, field) => {
    const out = {};
    for (const [key, aux] of Object.entries(plain(map))) {
      const n = Number(aux);
      if (!Number.isInteger(n) || n < 1) { out[key] = aux; continue; } // 0 = not on a mix
      const t = target(n);
      if (t.to === null) { (park(t.id)[field] ||= {})[key] = n; continue; }
      out[key] = Number(t.to);
    }
    return out;
  };
  const pcoPositionMapping = mapValues(cfg.pcoPositionMapping, 'positions');
  const pcoAlt = cfg.pcoAlt && typeof cfg.pcoAlt === 'object' ? { ...cfg.pcoAlt, positionMapping: mapValues(cfg.pcoAlt.positionMapping, 'altPositions') } : cfg.pcoAlt;
  const wirelessAux = mapValues(cfg.wirelessAux, 'wireless');

  // Ear Scenes: { snapshot: { aux: values } }
  const scenes = {};
  for (const [snapshot, byAux] of Object.entries(plain(allScenes))) {
    const out = {}, own = {};
    for (const [aux, values] of Object.entries(plain(byAux))) {
      const t = target(aux);
      if (t.to === null) { (park(t.id).scenes ||= {})[snapshot] = values; continue; }
      (t.id ? out : own)[t.to] = values;
    }
    const merged = { ...own, ...out };
    if (Object.keys(merged).length) scenes[snapshot] = merged;
  }

  // Back from being set aside: a mix the console has again
  const restored = [];
  for (const id of Object.keys(parked)) {
    if (!newAux.has(id) || gone.has(id)) continue;
    const to = newAux.get(id), p = parked[id];
    if (p.override && !auxOverrides[to]) auxOverrides[to] = p.override;
    for (const [key, map] of [['positions', pcoPositionMapping], ['altPositions', pcoAlt && pcoAlt.positionMapping], ['wireless', wirelessAux]]) {
      if (!p[key] || !map) continue;
      for (const name of Object.keys(p[key])) if (!Object.hasOwn(map, name)) map[name] = Number(to);
    }
    for (const [snapshot, values] of Object.entries(plain(p.scenes))) {
      scenes[snapshot] ||= {};
      if (!scenes[snapshot][to]) scenes[snapshot][to] = values;
    }
    delete parked[id];
    restored.push([id, Number(to)]);
  }

  const fields = { auxOverrides, pcoPositionMapping, wirelessAux, dliveParked: parked, dliveMixLayout: [...after] };
  if (pcoAlt && typeof pcoAlt === 'object') fields.pcoAlt = pcoAlt;
  return {
    cfg: fields,
    scenes, moved, parked: [...gone], restored,
  };
}

const sameLayout = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((id, i) => id === b[i]);

module.exports = { identities, remap, sameLayout };
