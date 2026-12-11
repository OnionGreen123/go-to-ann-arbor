// Run browser-server.py and a separate headless Chrome on port 9223 first.
// Uses the test server's scene handles; never point this at a personal browser.
import assert from 'node:assert/strict';
import { connect, ready, freshGame, runInGame } from './browser-cdp.mjs';
const browser = await connect();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (fn) => runInGame(browser, fn);
function pass(name, result) { console.log(`PASS ${name}: ${JSON.stringify(result)}`); }
try {
  await freshGame(browser);
  const initial = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    const p = t.parkedCars.colliders.map((c) => c.parked).find((c) => c?.carId && !c.gone && !t.carDamage.dead(c));
    if (!p) throw new Error('No parked test car');
    window.__parkedTestCar = p;
    cm.reportCollision({}, p, 'vehicle', p.x, p.g, p.z, 1, 0, 0, 10);
    return { mode: cm.activeMode, hp: t.carDamage.hp(p), max: t.carDamage.maxHp(p), id: p.carId, draws: t.renderer.info.render.drawCalls };
  });
  assert.equal(initial.hp, initial.max - 38); assert.ok(initial.draws > 0);
  pass('parked collision event', initial);

  const traffic = await run(() => {
    const t = window.__carTest;
    const v = t.trafficSystem.cars.find((c) => c.carId && c.edge && !t.carDamage.dead(c));
    if (!v) throw new Error('No moving test car');
    window.__trafficTestCar = v;
    defeat(t.carDamage, v);
    return { id: v.carId, hp: t.carDamage.hp(v), edge: v.edge, source: t.carDamage.sourceAvailable(v.carId) };
  });
  assert.equal(traffic.hp, 0); assert.equal(traffic.edge, null); assert.equal(traffic.source, false);
  pass('moving car removed', traffic);

  const own = await run(() => {
    const t = window.__carTest, cm = t.controllerManager, c = cm.entities.car;
    t.carDamage.hit({ a: c, b: {}, speed: 10 });
    // SwiftShader can take longer than the two-second display timer to draw a
    // frame. Check the real overlay synchronously, without depending on its FPS.
    t.carHealthUI.update([{ index: 0, camera: t.cameraSystem.camera, cm }], t.renderer.domElement.getBoundingClientRect());
    return { id: c.carId, hp: t.carDamage.hp(c), bars: [...document.querySelectorAll('.car-health:not([hidden])')].map(el => el.textContent) };
  });
  const bars = own.bars;
  assert.equal(own.hp, 962);
  assert.ok(bars.some((text) => text.includes('962 / 1000')));
  pass('temporary health UI', bars);

  const death = await run(() => {
    const t = window.__carTest, cm = t.controllerManager, c = cm.entities.car;
    defeat(t.carDamage, c);
    t.travelBy('car');
    return { id: c.carId, mode: cm.activeMode, riding: cm.entities.person.riding, visible: c.mesh.visible,
      hp: t.carDamage.hp(c), finite: Number.isFinite(cm.entities.person.position.y) };
  });
  assert.equal(death.hp, 0); assert.equal(death.mode, 'person'); assert.equal(death.riding, null);
  assert.equal(death.visible, false); assert.ok(death.finite);
  pass('player destruction and travel guard', death);

  const many = await run(() => {
    const t = window.__carTest;
    const cars = t.parkedCars.colliders.map((c) => c.parked).filter((c) => c?.carId && !c.gone && !t.carDamage.dead(c)).slice(0, 55);
    const ids = cars.map((c) => c.carId);
    for (const c of cars) defeat(t.carDamage, c);
    const removed = cars.every((c) => c.gone && c.collider.maxY === -Infinity && !t.allColliders.includes(c.collider));
    t.resetGame(); t.savePlayerState();
    return { ids, removed, count: ids.length, mode: t.controllerManager.activeMode, hp: t.carDamage.hp(t.controllerManager.entities.car) };
  });
  assert.equal(many.count, 55); assert.ok(many.removed); assert.equal(many.mode, 'person'); assert.equal(many.hp, 0);
  pass('55 removals and reset', { count: many.count, removed: many.removed, mode: many.mode });

  const expected = [...many.ids, traffic.id, own.id];
  await browser.send('Page.reload', { ignoreCache: true });
  await wait(1000); await ready(browser);
  const restored = await browser.evaluate(`(() => {
    const t = window.__carTest, ids = ${JSON.stringify(expected)};
    return { allDead: ids.every(id => t.carDamage.dead(id)), mode: t.controllerManager.activeMode,
      visible: t.controllerManager.entities.car.mesh.visible,
      resurrected: t.parkedCars.colliders.filter(c => c.parked && ids.includes(c.parked.carId) && !c.parked.gone).length,
      lost: !!t.renderer._isDeviceLost };
  })()`);
  assert.ok(restored.allDead); assert.equal(restored.mode, 'person'); assert.equal(restored.visible, false);
  assert.equal(restored.resurrected, 0); assert.equal(restored.lost, false);
  pass('reload persistence', restored);

  const entry = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    const p = t.parkedCars.colliders.map(c => c.parked).find(c => c?.carId && !c.gone && c.y < 1 && !t.carDamage.dead(c));
    cm.entities.person.position.set(p.x - Math.cos(p.yaw) * 1.4, p.g + p.y, p.z + Math.sin(p.yaw) * 1.4);
    t.getInOrOut();
    return { expected: p.carId, id: cm.entities.car.carId, mode: cm.activeMode, visible: cm.entities.car.mesh.visible };
  });
  assert.equal(entry.id, entry.expected); assert.equal(entry.mode, 'car'); assert.ok(entry.visible);
  pass('enter a surviving car after destruction', entry);

  const chain = await run(() => {
    const t = window.__carTest;
    const make = (z) => {
      const result = t.parkedCars.take(null, { kind: 'sedan', hex: 0x224466, x: 10000, z, yaw: 0, y: 0 });
      t.addColliders([result.collider]); return result.collider.parked;
    };
    const a = make(10000), b = make(10004);
    a.vz = 10; t.parkedCars.wake(a);
    t.parkedCars.step(1 / 60);
    return [t.carDamage.hp(a), t.carDamage.hp(b)];
  });
  assert.ok(chain.every(hp => hp > 0 && hp < 100)); assert.equal(chain[0], chain[1]);
  pass('parked chain-reaction physics damages both cars', chain);
  const pool = await run(() => window.__carTest.trafficSystem.peds.every((p, i) => p.poolIndex === i));
  assert.ok(pool, 'Walking routes must not overwrite pedestrian collision-grid identities');
  pass('pedestrian pool identities survive route changes', pool);
  assert.equal(browser.errors.length, 0, browser.errors.join('\n'));
} finally { browser.close(); }
