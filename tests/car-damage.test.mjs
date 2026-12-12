// Run: node tests/car-damage.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCarDamage, parkingCarId, impactDamage, isDamageableCar, baseCarHealth } from '../Web/js/car-damage.js';

function fixture(saved = null, write = () => true) {
  let clock = 0;
  const damage = createCarDamage({ saved, write, now: () => clock });
  function car(id, kind = 'sedan') {
    const c = { kind, removed: 0 };
    damage.bind(c, id, kind, () => c.removed++);
    return c;
  }
  return { damage, car, advance: (seconds = 1) => { clock += seconds; damage.tick(); } };
}

test('only cars receive health; damage increases with closing speed', () => {
  for (const kind of ['sedan', 'sports', 'taxi', 'van', 'pickup', 'buggy']) assert.ok(isDamageableCar(kind));
  for (const kind of ['person', 'bicycle', 'bus', 'semi', 'train']) assert.equal(isDamageableCar(kind), false);
  assert.equal(impactDamage(2.5), 0);
  assert.equal(impactDamage(NaN), 0);
  assert.ok(impactDamage(5) < impactDamage(10));
  assert.equal(impactDamage(100), 100);
});

test('both cars take damage once per contact; continued contact does not drain HP', () => {
  const { damage, car, advance } = fixture();
  const a = car('a'), b = car('b');
  damage.hit({ a, b, speed: 10 });
  assert.equal(damage.hp(a), 62);
  assert.equal(damage.hp(b), 62);
  for (let i = 0; i < 30; i++) {
    advance(0.1);
    damage.hit({ a: { parked: b }, b: a, speed: 10 });
  }
  assert.equal(damage.hp(a), 62);
  advance(0.7);
  damage.hit({ a, b, speed: 10 });
  assert.equal(damage.hp(a), 24);
});

test('damage follows a car through traffic, driving, parking and towing', () => {
  const { damage, car } = fixture();
  const traffic = car('traffic:street:4');
  damage.hit({ a: traffic, b: {}, speed: 10 });
  damage.claim(traffic.carId, 'taken', { kind: 'sedan' });
  const driven = car(traffic.carId);
  damage.player('1', driven, { kind: 'sedan', x: 3, z: 5, yaw: 0 });
  assert.equal(damage.hp(driven), 62);
  assert.equal(damage.playerId('1'), traffic.carId);
  assert.equal(damage.sourceAvailable(traffic.carId), false);
  damage.claim(driven.carId, 'parked', { kind: 'sedan', x: 8, z: 9, yaw: 1 });
  assert.equal(damage.parked()[0].carId, traffic.carId);
  const towed = car(traffic.carId);
  damage.hit({ a: { damageCar: towed }, b: {}, speed: 100 });
  assert.equal(damage.hp(traffic), 0);
  assert.equal(damage.claim(traffic.carId, 'parked', { kind: 'sedan' }), false);
  assert.deepEqual(damage.parked(), []);
});

test('destruction is immediate logically and removed once at the safe point', () => {
  const { damage, car } = fixture();
  const c = car('c');
  damage.hit({ a: c, b: {}, speed: 100 });
  assert.equal(damage.dead(c), true);
  assert.equal(c.removed, 0);
  damage.flushDestroyed();
  damage.hit({ a: c, b: {}, speed: 100 });
  damage.flushDestroyed();
  assert.equal(c.removed, 1);
  assert.equal(damage.sourceAvailable(c.carId), false);
});

test('a queued removal cannot delete a different car placed in the same controller', () => {
  const { damage, car } = fixture();
  const c = car('old');
  damage.hit({ a: c, b: {}, speed: 100 });
  damage.bind(c, 'new', 'sports', () => c.removed++);
  damage.flushDestroyed();
  assert.equal(c.removed, 0);
  assert.equal(damage.hp(c), 100);
  assert.equal(damage.dead('old'), true);
});

test('more than 40 destroyed cars and partial health survive serialization', () => {
  const { damage, car } = fixture();
  for (let i = 0; i < 65; i++) damage.hit({ a: car(`park:${i}`), b: {}, speed: 100 });
  const c = car('starter:1');
  damage.player('1', c, { kind: 'sports', x: 1, z: 2, yaw: 0 });
  damage.hit({ a: c, b: {}, speed: 10 });
  const restored = fixture(JSON.parse(JSON.stringify(damage.snapshot())));
  for (let i = 0; i < 65; i++) assert.equal(restored.damage.sourceAvailable(`park:${i}`), false);
  assert.equal(restored.damage.hp(restored.car('starter:1')), 62);
  assert.equal(restored.damage.playerId('1'), 'starter:1');
});

test('a destroyed player car stays selected as destroyed, even with a stale appearance save', () => {
  const { damage, car } = fixture();
  const c = car('starter:1');
  damage.player('1', c, { kind: 'sports' });
  damage.hit({ a: c, b: {}, speed: 100 });
  const restored = fixture(damage.snapshot());
  assert.equal(restored.damage.playerId('1'), 'starter:1');
  const stale = restored.car('starter:1');
  restored.damage.player('1', stale, { kind: 'sports' });
  restored.damage.flushDestroyed();
  assert.equal(stale.removed, 1);
  assert.equal(restored.damage.entry('starter:1'), undefined);
});

test('parking identities include height and do not change with a car moving', () => {
  assert.notEqual(parkingCarId(10, 20, 0), parkingCarId(10, 20, 4));
  const { damage, car } = fixture();
  const c = car(parkingCarId(10, 20));
  c.x = 400; c.z = 500;
  damage.claim(c.carId, 'parked', { kind: 'sedan', x: c.x, z: c.z, yaw: 0 });
  assert.equal(damage.parked()[0].carId, parkingCarId(10, 20));
});

test('save failures keep destruction in memory and retry without clearing it', () => {
  let available = false, written;
  const { damage, car, advance } = fixture(null, (state) => { if (!available) return false; written = state; return true; });
  damage.hit({ a: car('c'), b: {}, speed: 100 });
  damage.flushDestroyed();
  assert.equal(damage.saveFailed, true);
  assert.equal(damage.dead('c'), true);
  available = true;
  advance(6);
  assert.equal(damage.saveFailed, false);
  assert.ok(written.destroyed.includes('c'));
});

test('recent UI entries expire and follow a transferred representation', () => {
  const { damage, car, advance } = fixture();
  damage.hit({ a: car('c'), b: {}, speed: 5 });
  const next = car('c');
  assert.equal(damage.recent.get('c').obj, next);
  advance(2.1);
  assert.equal(damage.recent.size, 0);
});

test('malformed saved entries cannot introduce invalid HP or non-car ownership', () => {
  const { damage } = fixture({ version: 1, hp: { negative: -1, nan: NaN, high: 120, zero: 0 },
    destroyed: [null, 3, 'dead'], owned: { boat: { owner: 'parked', look: { kind: 'boat' } } }, players: { 1: 12 } });
  assert.equal(damage.hp('negative'), 100);
  assert.equal(damage.hp('nan'), 100);
  assert.equal(damage.hp('high'), 100);
  assert.equal(damage.dead('zero'), true);
  assert.equal(damage.dead('dead'), true);
  assert.equal(damage.playerId('1'), undefined);
  assert.deepEqual(damage.parked(), []);
});

test('a towed car recovers parked at its saved location with the same damage', () => {
  const { damage, car } = fixture();
  const c = car('park:1,2,0');
  damage.hit({ a: c, b: {}, speed: 10 });
  damage.claim(c.carId, 'mounted', { kind: 'sedan', x: 50, y: 2, z: 80, yaw: 1 });
  assert.deepEqual(damage.parked(), []);
  const next = fixture(damage.snapshot()).damage;
  assert.equal(next.hp(c.carId), 62);
  assert.equal(next.parked()[0].x, 50);
  assert.equal(next.parked()[0].carId, c.carId);
  assert.equal(next.sourceAvailable(c.carId), false);
});

test('a non-car mode cannot reclaim a previously parked car on reload', () => {
  const { damage, car } = fixture();
  const c = car('starter:1');
  damage.player('1', c, { kind: 'sedan' });
  damage.claim(c.carId, 'parked', { kind: 'sedan', x: 5, z: 10, yaw: 0 });
  damage.player('1', car('wrecker', 'wrecker'), { kind: 'wrecker' });
  assert.equal(fixture(damage.snapshot()).damage.playerId('1'), undefined);
});

test('an outdated allocation counter cannot reuse a saved identity', () => {
  const { damage } = fixture({ version: 1, serial: 0, destroyed: ['created:1'], hp: { 'created:2': 80 },
    owned: { 'created:3': { owner: 'parked', look: { kind: 'sedan' } } }, players: { 1: 'created:4' } });
  assert.equal(damage.allocate(), 'created:5');
});

test('a corrupt overflowing counter still allocates a unique finite ID', () => {
  const { damage } = fixture({ version: 1, serial: Number.MAX_SAFE_INTEGER, destroyed: ['created:1'] });
  assert.equal(damage.allocate(), 'created:2');
});

test('truck bodies and both police liveries have the requested base health', () => {
  for (const kind of ['pickup', 'evpickup', 'wedgetruck']) assert.equal(baseCarHealth(kind), 200);
  for (const style of [1, 6, (9 << 8) | 6]) assert.equal(baseCarHealth('suv', { style }), 300);
  assert.equal(baseCarHealth('suv', { cruiser: true, isPolice: false }), 300);
  assert.equal(baseCarHealth('van', { style: 5 }), 100); // ambulance, not police
  assert.equal(baseCarHealth('pickup', { style: 1 }), 600);
});

test('entering a damaged car multiplies current and maximum HP just once', () => {
  const { damage, car } = fixture();
  const c = car('entered');
  damage.hit({ a: c, b: {}, speed: 10 });
  damage.entered(c);
  assert.equal(damage.hp(c), 620);
  assert.equal(damage.maxHp(c), 1000);
  damage.hit({ a: c, b: {}, speed: 10 });
  for (let i = 0; i < 10; i++) damage.entered(c);
  assert.equal(damage.hp(c), 582);
  assert.equal(damage.maxHp(c), 1000);
  assert.equal(damage.recent.get(c.carId).obj, c);
});

test('ownership bookkeeping alone does not give a player entry bonus', () => {
  const { damage, car } = fixture();
  const c = car('waiting');
  damage.player('2', c, { kind: 'sedan' });
  assert.equal(damage.hp(c), 100);
  damage.entered(c);
  assert.equal(damage.hp(c), 1000);
});

test('re-entry reveals saved boosted health without healing it', () => {
  const { damage, car, advance } = fixture({ version: 2, maxHp: { saved: 1000 }, hp: { saved: 620 } });
  const c = car('saved');
  damage.entered(c);
  advance(4);
  assert.equal(damage.recent.has(c.carId), false);
  damage.entered(c);
  assert.equal(damage.recent.get(c.carId).obj, c);
  assert.equal(damage.recent.get(c.carId).until, 8);
  assert.equal(damage.hp(c), 620);
  assert.equal(damage.maxHp(c), 1000);
});

test('player, police and truck bonuses multiply and survive transfers and reloads', () => {
  const { damage } = fixture();
  const c = { style: 6 };
  damage.bind(c, 'cop', 'suv', () => {});
  assert.equal(damage.hp(c), 300);
  damage.hit({ a: c, b: {}, speed: 10 });
  damage.entered(c);
  assert.equal(damage.hp(c), 2620);
  assert.equal(damage.maxHp(c), 3000);
  damage.claim(c.carId, 'parked', { kind: 'suv', style: 6, x: 3, z: 4, yaw: 0 });
  const next = fixture(JSON.parse(JSON.stringify(damage.snapshot())));
  const restored = next.car('cop', 'suv'); // missing livery cannot downgrade it
  next.damage.entered(restored);
  assert.equal(next.damage.hp(restored), 2620);
  assert.equal(next.damage.maxHp(restored), 3000);
  for (const kind of ['pickup', 'evpickup', 'wedgetruck']) {
    const truck = next.car(kind, kind);
    assert.equal(next.damage.hp(truck), 200);
    next.damage.entered(truck);
    assert.equal(next.damage.hp(truck), 2000);
  }
});

test('legacy saves upgrade damaged vehicles without reviving destroyed cars', () => {
  const { damage } = fixture({ version: 1, hp: { truck: 62, cop: 62 }, destroyed: ['dead'] });
  const truck = {}, cop = { style: 1 }, dead = { style: 1 };
  damage.bind(truck, 'truck', 'pickup', () => {});
  damage.bind(cop, 'cop', 'suv', () => {});
  damage.bind(dead, 'dead', 'pickup', () => {});
  assert.equal(damage.hp(truck), 124);
  assert.equal(damage.hp(cop), 186);
  damage.entered(truck); damage.entered(cop); damage.entered(dead);
  assert.equal(damage.hp(truck), 1240);
  assert.equal(damage.hp(cop), 1860);
  assert.equal(damage.hp(dead), 0);
  assert.equal(damage.sourceAvailable('dead'), false);
});

test('boosted cars still take ordinary impact damage and eventually disappear', () => {
  const { damage, car } = fixture();
  const c = car('strong'); damage.entered(c);
  for (let i = 0; i < 9; i++) damage.hit({ a: c, b: {}, speed: 30 });
  assert.equal(damage.hp(c), 100);
  assert.equal(damage.dead(c), false);
  damage.hit({ a: c, b: {}, speed: 30 }); damage.flushDestroyed();
  assert.equal(damage.hp(c), 0);
  assert.equal(c.removed, 1);
  damage.entered(c);
  assert.equal(damage.hp(c), 0);
});

test('a malformed bonus flag cannot apply the player multiplier twice on load', () => {
  const { damage, car } = fixture({ version: 2, maxHp: { c: 1000, bad: 1e9 }, hp: { c: 400, bad: 500 }, boosted: [] });
  const c = car('c'); damage.entered(c);
  assert.equal(damage.hp(c), 400);
  assert.equal(damage.maxHp(c), 1000);
  assert.equal(damage.hp('bad'), 100);
});
