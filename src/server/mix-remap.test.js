'use strict';
// mix-remap.js: dLive settings kept by mix number follow their mix when the
// console's mixes change, and come back with a mix that comes back.
const test = require('node:test');
const assert = require('node:assert/strict');
const { identities, remap, sameLayout } = require('./mix-remap');

const sunday = ['m1', 'm2', 's1', 's2'];       // 2 mono, 2 stereo: aux 3 is stereo 1
const moreMono = ['m1', 'm2', 'm3', 's1', 's2']; // a mono aux added: stereo 1 is aux 4 now
const cfg = {
  auxOverrides: { 1: { label: 'Drums' }, 3: { label: 'Vox IEM', channels: [1, 2] }, 9: { label: 'not a mix' } },
  pcoPositionMapping: { 'Vocal 1': 3, Bass: 2, Off: 0 },
  pcoAlt: { enabled: true, positionMapping: { Keys: 4 } },
  wirelessAux: { 'AB12CD34/1': 3 },
};
const scenes = { 5: { 1: { 1: 0.5 }, 3: { 2: 0.7 } } };

test('identities: what each mix is on the console, in JPMixer’s order', () => {
  assert.deepEqual(identities([{ stereo: false, n: 1 }, { stereo: false, n: 4 }, { stereo: true, n: 2 }]), ['m1', 'm4', 's2']);
  assert.deepEqual(identities(null), []);
  assert.equal(sameLayout(sunday, [...sunday]), true);
  assert.equal(sameLayout(sunday, moreMono), false);
  assert.equal(sameLayout([], sunday), false);
});

test('a mix added before the stereo ones: each setting moves with its mix', () => {
  const r = remap(cfg, scenes, sunday, moreMono);
  assert.deepEqual(r.moved, [[3, 4], [4, 5]]);
  assert.deepEqual(r.cfg.auxOverrides, { 1: { label: 'Drums' }, 4: { label: 'Vox IEM', channels: [1, 2] }, 9: { label: 'not a mix' } });
  assert.deepEqual(r.cfg.pcoPositionMapping, { 'Vocal 1': 4, Bass: 2, Off: 0 });
  assert.deepEqual(r.cfg.pcoAlt, { enabled: true, positionMapping: { Keys: 5 } });
  assert.deepEqual(r.cfg.wirelessAux, { 'AB12CD34/1': 4 });
  assert.deepEqual(r.scenes, { 5: { 1: { 1: 0.5 }, 4: { 2: 0.7 } } });
  assert.deepEqual(r.cfg.dliveMixLayout, moreMono);
  assert.deepEqual(r.parked, []);
});

test('a mix the console no longer has: its settings are set aside, and come back with it', () => {
  const wednesday = ['m1', 'm2']; // no stereo mixes
  const away = remap(cfg, scenes, sunday, wednesday);
  assert.deepEqual(away.parked, ['s1', 's2']);
  assert.deepEqual(away.cfg.auxOverrides, { 1: { label: 'Drums' }, 9: { label: 'not a mix' } });
  assert.deepEqual(away.cfg.pcoPositionMapping, { Bass: 2, Off: 0 }, 'nobody is put on a mix that isn’t theirs');
  assert.deepEqual(away.cfg.wirelessAux, {});
  assert.deepEqual(away.scenes, { 5: { 1: { 1: 0.5 } } });
  assert.deepEqual(away.cfg.dliveParked.s1.override, { label: 'Vox IEM', channels: [1, 2] });

  // Sunday's show again
  const back = remap({ ...cfg, ...away.cfg }, away.scenes, wednesday, sunday);
  assert.deepEqual(back.restored, [['s1', 3], ['s2', 4]]);
  assert.deepEqual(back.cfg.auxOverrides, cfg.auxOverrides);
  assert.deepEqual(back.cfg.pcoPositionMapping, cfg.pcoPositionMapping);
  assert.deepEqual(back.cfg.pcoAlt.positionMapping, cfg.pcoAlt.positionMapping);
  assert.deepEqual(back.cfg.wirelessAux, cfg.wirelessAux);
  assert.deepEqual(back.scenes, scenes);
  assert.deepEqual(back.cfg.dliveParked, {});
});

test('something set up on the new number meanwhile isn’t replaced by what comes back', () => {
  const away = remap(cfg, scenes, sunday, ['m1', 'm2']);
  const meanwhile = { ...cfg, ...away.cfg, auxOverrides: { ...away.cfg.auxOverrides, 3: { label: 'New mix' } }, pcoPositionMapping: { ...away.cfg.pcoPositionMapping, 'Vocal 1': 1 } };
  const back = remap(meanwhile, away.scenes, ['m1', 'm2'], sunday);
  assert.deepEqual(back.cfg.auxOverrides[3], { label: 'New mix' });
  assert.equal(back.cfg.pcoPositionMapping['Vocal 1'], 1, 'mapped again meanwhile: kept');
});

test('no second service set up: none is added', () => {
  const r = remap({ auxOverrides: {} }, {}, sunday, moreMono);
  assert.equal(Object.hasOwn(r.cfg, 'pcoAlt'), false);
});
