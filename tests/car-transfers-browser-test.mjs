// Same isolated browser/server setup as car-browser-test.mjs.
import assert from 'node:assert/strict';
import { connect, ready, freshGame, runInGame } from './browser-cdp.mjs';
const browser = await connect();
const run = (fn) => runInGame(browser, fn);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function pass(name, value) { console.log(`PASS ${name}: ${JSON.stringify(value)}`); }
try {
  await freshGame(browser);
  const swap = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    const cars = t.parkedCars.colliders.map(c => c.parked).filter(c => c?.carId && !c.gone);
    if (new Set(cars.map(c => c.carId)).size !== cars.length) throw new Error('Duplicate parked IDs');
    const p = cars.find(c => c.kind === 'pickup' && c.y < 1);
    if (!p) throw new Error('No pickup for the truck-health check');
    const base = t.carDamage.maxHp(p), starter = t.carDamage.maxHp(cm.entities.car);
    t.carDamage.hit({ a: p, b: {}, speed: 8 });
    const hp = t.carDamage.hp(p), id = p.carId, old = cm.entities.car.carId;
    const got = t.parkedCars.take(p, cm.savedCarLook());
    t.addColliders([got.collider]);
    cm.restyleCar(got.look);
    cm.entities.car.position.set(p.x, p.g + p.y, p.z);
    cm.entities.car.heading = p.yaw;
    t.savePlayerState();
    return { id, old, hp, base, starter, max: t.carDamage.maxHp(cm.entities.car), controlledHP: t.carDamage.hp(cm.entities.car), gone: p.gone,
      oldParked: t.carDamage.entry(old)?.owner, source: t.carDamage.sourceAvailable(id) };
  });
  assert.equal(swap.hp * 10, swap.controlledHP); assert.equal(swap.oldParked, 'parked');
  assert.equal(swap.base, 200); assert.equal(swap.starter, 1000); assert.equal(swap.max, 2000);
  assert.equal(swap.source, false); assert.ok(swap.gone); pass('parked to controlled transfer', swap);

  const moving = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    const v = t.trafficSystem.cars.find(v => v.carId && v.cruiser && v.edge && !t.carDamage.dead(v));
    if (!v) throw new Error('No police car for the police-health check');
    const base = t.carDamage.maxHp(v);
    t.carDamage.hit({ a: v, b: {}, speed: 8 });
    const id = v.carId, hp = t.carDamage.hp(v);
    const look = t.trafficSystem.takeCar(v.x, v.z, 1, () => cm.carLook, v);
    const drop = t.parkedCars.take(null, cm.savedCarLook()); t.addColliders([drop.collider]);
    cm.restyleCar(look);
    cm.entities.car.position.set(look.x, t.groundHeight(look.x, look.z), look.z);
    cm.entities.car.heading = look.yaw;
    cm.stopCar(); t.savePlayerState();
    for (let i = 0; i < 3; i++) { cm.setMode('person'); cm.setMode('car'); }
    t.carHealthUI.update([{ index: 0, camera: t.cameraSystem.camera, cm }], t.renderer.domElement.getBoundingClientRect());
    const bar = document.querySelector('.car-health-own:not([hidden])');
    return { id, hp, base, max: t.carDamage.maxHp(cm.entities.car), controlledHP: t.carDamage.hp(cm.entities.car),
      bar: bar?.textContent, fill: bar?.querySelector('i').style.transform, oldHP: t.carDamage.hp(drop.collider.parked), edge: v.edge };
  });
  assert.equal(moving.hp * 10, moving.controlledHP); assert.equal(moving.oldHP, swap.controlledHP);
  assert.equal(moving.base, 300); assert.equal(moving.max, 3000);
  assert.ok(moving.bar.includes('2720 / 3000'));
  assert.ok(Math.abs(Number(moving.fill.match(/[\d.]+/)[0]) - 2720 / 3000) < 0.001);
  assert.equal(moving.edge, null); pass('traffic transfer preserves both cars', moving);

  const tow = await run(async () => {
    const { liftCar, lowerCar, saveLiftedCar, reseatLift } = await import('/js/special-vehicles.js');
    const t = window.__carTest, cm = t.controllerManager;
    const dropped = t.parkedCars.take(null, cm.savedCarLook()); t.addColliders([dropped.collider]);
    cm.restyleCar({ kind: 'wrecker', hex: 0x324355 });
    const p = dropped.collider.parked, id = p.carId, hp = t.carDamage.hp(p);
    liftCar(cm.entities.car, cm, { p, end: 1 });
    const mounted = t.carDamage.entry(id)?.owner;
    cm.entities.car.position.x += 20; reseatLift(cm.entities.car, cm);
    saveLiftedCar(cm.entities.car, cm);
    const at = t.carDamage.entry(id).look;
    const lowered = lowerCar(cm.entities.car, cm); t.addColliders([lowered.collider]);
    const preserved = lowered.collider.parked.carId === id && t.carDamage.hp(lowered.collider.parked) === hp;
    // Lift it again and save. A reload recovers this car parked at this location.
    liftCar(cm.entities.car, cm, { p: lowered.collider.parked, end: 1 });
    t.savePlayerState();
    return { id, hp, mounted, preserved, x: at.x, z: at.z, playerId: t.carDamage.playerId('1') ?? null };
  });
  assert.equal(tow.mounted, 'mounted'); assert.ok(tow.preserved); assert.equal(tow.playerId, null);
  pass('lift, move, lower and save', tow);

  await browser.send('Page.reload', { ignoreCache: true }); await wait(1000); await ready(browser);
  const recovered = await browser.evaluate(`(() => {
    const t = window.__carTest, id = ${JSON.stringify(tow.id)};
    const cars = t.parkedCars.colliders.map(c => c.parked).filter(c => c?.carId === id && !c.gone);
    return { count: cars.length, hp: t.carDamage.hp(id), x: cars[0]?.x, z: cars[0]?.z,
      owner: t.carDamage.entry(id)?.owner, kind: t.controllerManager.carLook.kind };
  })()`);
  assert.equal(recovered.count, 1); assert.equal(recovered.hp, tow.hp);
  assert.equal(recovered.kind, 'wrecker'); assert.equal(recovered.owner, 'parked');
  assert.ok(Math.hypot(recovered.x - tow.x, recovered.z - tow.z) < 0.1);
  pass('mounted reload has one surviving representation', recovered);

  const pair = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    t.joinSecondPlayer(); const cm2 = t.split.second.cm;
    // Use controlled bodies, not synthetic collision events, to exercise contact.
    cm.restyleCar({ kind: 'sedan', hex: 0x224466 }); cm.setMode('car');
    cm2.setMode('car');
    const a = cm.entities.car, b = cm2.entities.car;
    a.position.set(500, t.groundHeight(500, 500), 500); a.heading = 0;
    b.position.copy(a.position); b.position.z += 4; b.heading = 0;
    a.speed = 10; a.vx = a.vz = a.angularVel = 0;
    b.speed = b.vx = b.vz = b.angularVel = 0;
    cm.meetCars(a.position, a);
    const hp = [t.carDamage.hp(a), t.carDamage.hp(b)];
    // First-person HUD feedback uses the correct half for each player.
    t.carHealthUI.update([{ index: 0, camera: t.cameraSystem.camera, cm },
      { index: 1, camera: t.split.second.camera, cm: cm2 }], { left: 0, top: 0, width: 1000, height: 600 });
    const bars = [...document.querySelectorAll('.car-health-own:not([hidden])')].map(el => ({ text: el.textContent, left: el.style.left }));
    defeat(t.carDamage, b);
    t.savePlayerState();
    return { hp, bars, id: b.carId, mode: cm2.activeMode, visible: b.mesh.visible, firstMode: cm.activeMode };
  });
  assert.deepEqual(pair.hp, [962, 962]);
  assert.deepEqual(pair.bars.map(b => b.left), ['250px', '750px']);
  assert.equal(pair.mode, 'person'); assert.equal(pair.firstMode, 'car'); assert.equal(pair.visible, false);
  pass('physical split-screen contact, bars and second-player death', pair);

  const special = await run(async () => {
    const { liftCar } = await import('/js/special-vehicles.js');
    const t = window.__carTest, cm = t.controllerManager;
    const drop = t.parkedCars.take(null, cm.savedCarLook()); t.addColliders([drop.collider]);
    cm.restyleCar({ kind: 'wrecker', hex: 0x324355 });
    liftCar(cm.entities.car, cm, { p: drop.collider.parked, end: 1 });
    const lifted = cm.entities.car.lifted, id = lifted.entity.carId;
    defeat(t.carDamage, lifted.body);
    const gone = !cm.entities.car.lifted && !lifted.mesh.parent;
    const buggy = t.specials.parked.find(v => v.kind === 'buggy' && !v.gone);
    const buggyId = buggy.carId;
    defeat(t.carDamage, buggy.collider);
    t.specials.home();
    const targets = t.trafficSystem.cars.filter(v => v.carId && (v.freewayCar || v.cruiser));
    const ids = targets.map(v => v.carId);
    for (const v of targets) defeat(t.carDamage, v);
    t.carDamage.flushDestroyed(); t.savePlayerState();
    const fleet = t.trafficSystem.cars.filter(v => v.carId).map(v => [v.carId, v.bodyType]);
    return { id, gone, buggyId, buggyGone: buggy.gone, ids, fleet };
  });
  assert.ok(special.gone && special.buggyGone); assert.ok(special.ids.length > 20);
  pass('mounted car, buggy, freeway and police destruction', { gone: special.gone, buggyGone: special.buggyGone, fleet: special.ids.length });

  const origin = await browser.evaluate('location.origin');
  await browser.send('Page.navigate', { url: `${origin}/?tier=slow` }); await wait(1000); await ready(browser);
  const tier = await browser.evaluate(`(() => {
    const t = window.__carTest, ids = ${JSON.stringify([special.id, special.buggyId, pair.id, ...special.ids])};
    t.joinSecondPlayer();
    return { dead: ids.every(id => t.carDamage.dead(id)), activeDead: t.trafficSystem.cars.filter(v => v.edge && t.carDamage.dead(v)).length,
      secondMode: t.split.second.cm.activeMode, secondVisible: t.split.second.cm.entities.car.mesh.visible,
      fleet: t.trafficSystem.cars.filter(v => v.carId).map(v => [v.carId, v.bodyType]), lost: !!t.renderer._isDeviceLost };
  })()`);
  assert.ok(tier.dead); assert.equal(tier.activeDead, 0); assert.equal(tier.secondMode, 'person');
  assert.equal(tier.secondVisible, false); assert.equal(tier.lost, false); assert.deepEqual(tier.fleet, special.fleet);
  pass('quality change keeps fleet identities and destruction', { dead: tier.dead, activeDead: tier.activeDead, secondMode: tier.secondMode });
  assert.equal(browser.errors.length, 0, browser.errors.join('\n'));
} finally { browser.close(); }
