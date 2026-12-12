import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const moduleAt = async (name) => import(`data:text/javascript;base64,${Buffer.from(await readFile(new URL(`../Web/js/${name}.js`, import.meta.url))).toString('base64')}`);
const { createCarContracts, createCarContractSession, contractCarPosition } = await moduleAt('car-contracts');
const { createCarDamage } = await moduleAt('car-damage');
const candidate = (carId = 'park:target') => ({ carId, description: 'Sedan', position: { x: 100, y: 3, z: 0 } });

test('one contract at a time; only the selected logical death earns one reward', () => {
  let t = 10; const writes = [];
  const c = createCarContracts({ now: () => t, write: (s) => writes.push(s) });
  assert.equal(c.start(candidate()), true);
  assert.equal(c.start(candidate('other')), false);
  c.onHealthChanged('other', 0); c.onHealthChanged('park:target', 1);
  assert.equal(c.view().status, 'active');
  t = 30.4; c.onHealthChanged('park:target', 0);
  assert.equal(c.view().status, 'succeeded');
  assert.equal(c.view().reward, 169);
  c.onHealthChanged('park:target', 0); c.tick(); c.flushSave();
  assert.equal(writes.length, 1); assert.equal(writes[0].completed, 1);
  assert.equal(writes[0].score, 169);
});

test('clock boundary wins over hit callbacks and delayed/backgrounded frames', () => {
  for (const [at, expected] of [[89.999, 'succeeded'], [90, 'failed'], [300, 'failed']]) {
    let t = 0; const c = createCarContracts({ now: () => t }); c.start(candidate());
    t = at; c.onHealthChanged('park:target', 0);
    assert.equal(c.view().status, expected); assert.equal(c.view().progress.completed, expected === 'succeeded' ? 1 : 0);
  }
  let t = 0; const c = createCarContracts({ now: () => t }); c.start(candidate()); t = 200; c.tick();
  assert.equal(c.view().status, 'failed');
});

test('cancel, then restart gives a fresh attempt without restoring a target', () => {
  const c = createCarContracts(); c.start(candidate()); c.cancel('teleport'); c.onHealthChanged('park:target', 0);
  assert.equal(c.view().status, 'cancelled'); assert.equal(c.view().progress.score, 0);
  assert.equal(c.start(candidate('second')), true); assert.equal(c.view().attempt, 2);
});

test('only completed progress reloads; invalid saves and candidates are safe', () => {
  const c = createCarContracts({ saved: { version: 1, completed: 3, score: 450, bestSeconds: 30, status: 'active', targetId: 'old' } });
  assert.equal(c.view().status, 'idle'); assert.equal(c.view().progress.score, 450);
  assert.equal(c.start({ ...candidate(), position: { x: Infinity, y: 0, z: 0 } }), false);
  assert.equal(c.start({ ...candidate(), carId: null }), false);
  const corrupt = createCarContracts({ saved: { version: 1, completed: -1, score: '999', bestSeconds: Infinity } });
  assert.deepEqual(corrupt.view().progress, { version: 1, completed: 0, score: 0, bestSeconds: null });
});

test('failed save retries the same totals without duplicate rewards', () => {
  let t = 0, fail = true, attempts = 0;
  const c = createCarContracts({ now: () => t, write: () => { attempts++; if (fail) throw Error('full'); return true; } });
  c.start(candidate()); t = 10; c.onHealthChanged('park:target', 0);
  assert.equal(c.view().saveFailed, true); assert.equal(c.view().progress.score, 180);
  t = 14; c.tick(); assert.equal(attempts, 1);
  fail = false; t = 15; c.tick(); c.onHealthChanged('park:target', 0);
  assert.equal(attempts, 2); assert.equal(c.view().saveFailed, false); assert.equal(c.view().progress.score, 180);
});

function world({ candidates = true, canSave = () => true } = {}) {
  let t = 0; const writes = [];
  const damage = createCarDamage({ now: () => t, write: (s) => { writes.push(['cars', s]); return canSave(); } });
  const car = { position: { x: 0, y: 0, z: 0 } }; damage.bind(car, 'player', 'sedan'); damage.entered(car);
  const target = { x: 100, z: 0, g: 5, y: 0.2, kind: 'pickup', style: 0 }; damage.bind(target, 'park:target', 'pickup');
  const alternative = { ...target, x: 150 }; damage.bind(alternative, 'park:other', 'pickup');
  const cm = { activeMode: 'car', entities: { car } };
  const parked = { contractCandidates: () => candidates ? [target, alternative] : [], contractEligible: (c) => !c.gone && !damage.dead(c) };
  const session = createCarContractSession({ damage, parked, now: () => t, random: () => 0, write: (s) => { writes.push(['contracts', s]); return true; } });
  return { session, damage, target, alternative, cm, writes, advance: (n) => t += n };
}
function defeat(damage, obj) { for (let i = 0; i < 60 && !damage.dead(obj); i++) damage.hit({ a: obj, b: {}, speed: 30 }); }

test('session rejects non-driving/no-target starts without consuming time', () => {
  const a = world({ candidates: false }); assert.equal(a.session.start(a.cm).ok, false); assert.equal(a.session.view().status, 'idle');
  const b = world(); b.cm.activeMode = 'person'; assert.equal(b.session.start(b.cm).ok, false);
  b.cm.activeMode = 'car'; defeat(b.damage, b.cm.entities.car); assert.equal(b.session.start(b.cm).ok, false);
});

test('entry and towing follow the same target ID and its boosted health', () => {
  const w = world(); w.session.start(w.cm); w.target.gone = true;
  const driven = { position: { x: 130, y: 4, z: 20 } }; w.damage.bind(driven, w.target.carId, 'pickup'); w.damage.entered(driven);
  w.session.tick(); assert.deepEqual(w.session.view().position, driven.position); assert.equal(w.session.view().maxHp, 2000);
  const towed = { group: { position: { x: 180, y: 5, z: 40 } } }; w.damage.bind(towed, w.target.carId, 'pickup');
  w.damage.bind(driven, 'new-car', 'sedan'); driven.position.x = -1000;
  w.session.tick(); assert.deepEqual(w.session.view().position, towed.group.position); assert.equal(w.session.view().status, 'active');
  defeat(w.damage, towed); assert.equal(w.session.view().status, 'succeeded'); assert.equal(w.damage.isWatched(towed), false);
});

test('streaming retains last position, then reacquires the same ID without completion', () => {
  const w = world(); w.session.start(w.cm); w.target.x = 120;
  w.damage.unbind(w.target); w.target.unloaded = true; w.target.x = -1000; w.session.tick();
  assert.equal(w.session.view().position.x, 120); assert.equal(w.session.view().status, 'active');
  const reloaded = { ...w.target, unloaded: false, x: 125 }; w.damage.bind(reloaded, w.target.carId, 'pickup'); w.session.tick();
  assert.equal(w.session.view().position.x, 125);
});

test('player death leaves the objective active; next attempt avoids previous target', () => {
  const w = world(); w.session.start(w.cm); defeat(w.damage, w.cm.entities.car);
  assert.equal(w.session.view().status, 'active');
  w.session.cancel(); assert.equal(w.damage.isWatched(w.target), false);
  const next = { position: { x: 0, y: 0, z: 0 } }; w.damage.bind(next, 'player-next', 'sedan'); w.cm.entities.car = next;
  w.session.start(w.cm); assert.equal(w.session.view().targetId, w.alternative.carId);
  w.session.dispose(); assert.equal(w.damage.isWatched(w.alternative), false);
  defeat(w.damage, w.alternative); assert.equal(w.session.view().progress.completed, 0);
});

test('a reward waits for destruction to save, then retries in the right order', () => {
  let saved = false; const w = world({ canSave: () => saved }); w.session.start(w.cm);
  defeat(w.damage, w.target);
  assert.equal(w.session.view().status, 'succeeded'); assert.equal(w.session.view().saveFailed, true);
  assert.equal(w.writes.some(([key]) => key === 'contracts'), false);
  saved = true; w.advance(5); w.session.tick();
  assert.deepEqual(w.writes.slice(-2).map(([key]) => key), ['cars', 'contracts']);
  assert.ok(w.writes.at(-2)[1].destroyed.includes(w.target.carId)); assert.equal(w.writes.at(-1)[1].completed, 1);
});

test('position adapters include parking height and reject invalid coordinates', () => {
  assert.deepEqual(contractCarPosition({ x: 1, z: 2, g: 10, y: 0.2 }), { x: 1, y: 10.2, z: 2 });
  assert.equal(contractCarPosition({ x: NaN, z: 2 }), null);
});
