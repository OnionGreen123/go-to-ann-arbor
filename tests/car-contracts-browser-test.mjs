// Run with browser-server.py and an isolated Chrome on port 9223.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connect, ready, freshGame, runInGame } from './browser-cdp.mjs';
const browser = await connect(), run = (fn) => runInGame(browser, fn);
const pass = (name, value) => console.log(`PASS ${name}: ${JSON.stringify(value)}`);
try {
  await freshGame(browser);
  const entry = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    const views = [{ index: 0, camera: t.cameraSystem.camera, cm }], rect = t.renderer.domElement.getBoundingClientRect();
    cm.setMode('person'); t.carContractUI.update(views, rect);
    const toolbar = document.getElementById('btn-contract');
    const enabledOnFoot = !toolbar.disabled;
    toolbar.click();
    const help = document.querySelector('.contract-sr').textContent, status = t.carContracts.view().status;
    t.carDamage.recent.clear(); // Simulate the initial entry bar having expired.
    cm.setMode('car'); t.carHealthUI.update(views, rect); t.carContractUI.update(views, rect);
    return { enabledOnFoot, help, status, health: document.querySelector('.car-health-own:not([hidden])')?.textContent,
      ready: !document.querySelector('.contract-action').disabled, max: t.carDamage.maxHp(cm.entities.car) };
  });
  assert.ok(entry.enabledOnFoot && entry.help.includes('F on keyboard'));
  assert.equal(entry.status, 'idle'); assert.equal(entry.max, 1000); assert.ok(entry.ready);
  assert.ok(entry.health.includes('1000 / 1000 HP') && entry.health.includes('10× boost'));
  pass('on-foot instructions and visible health on re-entry', entry);
  const started = await run(() => {
    const t = window.__carTest, cm = t.controllerManager, p = cm.entities.car.position;
    const candidates = t.parkedCars.contractCandidates(p.x, p.z);
    if (!candidates.length) throw Error('No nearby street target');
    const before = t.carDamage.snapshot().serial;
    document.querySelector('.contract-action').click();
    const state = t.carContracts.view();
    const target = candidates.find(c => c.carId === state.targetId);
    window.__contractTarget = target;
    window.__contractDraw = (views = [{ index: 0, camera: t.cameraSystem.camera, cm }]) => t.carContractUI.update(views, t.renderer.domElement.getBoundingClientRect());
    window.__contractDraw();
    t.mapSystem.waypoint = { x: 999, z: 100, name: 'Keep my route' };
    return { status: state.status, candidates: candidates.length, street: target.street, deck: target.deck,
      distance: Math.hypot(target.x - p.x, target.z - p.z), hp: state.hp, max: state.maxHp,
      added: t.carDamage.snapshot().serial - before, text: document.querySelector('.car-contract-card').textContent };
  });
  assert.equal(started.status, 'active'); assert.ok(started.street); assert.ok(!started.deck);
  assert.ok(started.distance >= 60 && started.distance <= 300); assert.equal(started.added, 0); assert.ok(started.text.includes('Cancel contract'));
  pass('HUD starts a nearby existing street target', started);
  await new Promise(r => setTimeout(r, 1000));
  const map = await run(() => {
    const t = window.__carTest;
    t.mapSystem.renderMinimap(); t.mapSystem.renderFullMap();
    return { pin: t.mapSystem.contractTarget, target: t.carContracts.view().position, waypoint: t.mapSystem.waypoint };
  });
  assert.ok(map.pin); assert.equal(map.waypoint.name, 'Keep my route'); pass('map pin preserves GPS route', map);
  const shot = await browser.send('Page.captureScreenshot', { format: 'png' });
  const shotPath = join(tmpdir(), 'ann-arbor-contract.png'); await writeFile(shotPath, Buffer.from(shot.data, 'base64')); console.log(`SCREENSHOT ${shotPath}`);

  const transfers = await run(async () => {
    const t = window.__carTest, cm = t.controllerManager, p = window.__contractTarget;
    const { liftCar, lowerCar, reseatLift, liftStep } = await import('/js/special-vehicles.js');
    const id = p.carId, base = t.carDamage.maxHp(p);
    t.carDamage.hit({ a: p, b: {}, speed: 8 });
    const damaged = t.carDamage.hp(p);
    const got = t.parkedCars.take(p, cm.savedCarLook()); t.addColliders([got.collider]); cm.restyleCar(got.look);
    cm.entities.car.position.set(p.x, p.g + p.y, p.z); cm.stopCar();
    t.carContracts.tick(); const entered = t.carContracts.view();
    const dropped = t.parkedCars.take(null, cm.savedCarLook()); t.addColliders([dropped.collider]);
    cm.restyleCar({ kind: 'wrecker', hex: 0x324355 });
    liftStep(cm.entities.car, 0, cm); // Initialize the lift as the first normal frame does.
    liftCar(cm.entities.car, cm, { p: dropped.collider.parked, end: 1 });
    cm.entities.car.position.x += 20; reseatLift(cm.entities.car, cm); t.carContracts.tick();
    const lifted = t.carContracts.view(), liftedActual = { ...cm.entities.car.lifted.entity.position };
    const lower = lowerCar(cm.entities.car, cm); t.addColliders([lower.collider]); t.carContracts.tick();
    const target = lower.collider.parked;
    const view = t.cameraSystem.camera.clone(); view.position.set(target.x, target.g + 15, target.z + 40); view.lookAt(target.x, target.g + 3, target.z); view.updateMatrixWorld(true);
    window.__contractDraw([{ index: 0, camera: view, cm }]);
    const onScreen = !document.querySelector('.car-contract-marker').classList.contains('offscreen');
    view.lookAt(target.x, target.g + 15, target.z + 100); view.updateMatrixWorld(true);
    window.__contractDraw([{ index: 0, camera: view, cm }]);
    const marker = document.querySelector('.car-contract-marker');
    const offScreen = marker.classList.contains('offscreen'), finite = !/NaN|Infinity/.test(marker.style.cssText);
    const unrelated = t.trafficSystem.cars.find(c => c.carId && c.edge && !t.carDamage.dead(c));
    defeat(t.carDamage, unrelated);
    const afterOther = t.carContracts.view().status;
    defeat(t.carDamage, target); t.savePlayerState(); window.__contractDraw();
    const result = t.carContracts.view();
    // Return to a real surviving parked car for the next contract.
    const next = t.parkedCars.nearest(cm.entities.car.position.x, cm.entities.car.position.z, 400, c => c.carId && !c.deck ? 1 : Infinity);
    const taken = t.parkedCars.take(next, null); cm.restyleCar(taken.look); cm.setMode('car'); cm.stopCar();
    return { id, damaged, base, entered: { id: entered.targetId, hp: entered.hp, max: entered.maxHp },
      lifted: { id: lifted.targetId, position: lifted.position, actual: liftedActual }, onScreen, offScreen, finite, afterOther,
      result: result.status, reward: result.reward, completed: result.progress.completed, dead: t.carDamage.dead(id), watched: t.carDamage.isWatched(id) };
  });
  assert.equal(transfers.entered.id, transfers.id); assert.equal(transfers.entered.hp, transfers.damaged * 10); assert.equal(transfers.entered.max, transfers.base * 10);
  assert.equal(transfers.lifted.id, transfers.id); assert.deepEqual(transfers.lifted.position, transfers.lifted.actual); assert.ok(transfers.onScreen && transfers.offScreen && transfers.finite);
  assert.equal(transfers.afterOther, 'active'); assert.equal(transfers.result, 'succeeded'); assert.equal(transfers.completed, 1); assert.ok(transfers.reward >= 100);
  assert.ok(transfers.dead); assert.equal(transfers.watched, false); pass('entry/tow tracking, marker direction, and one completion', transfers);

  const streamed = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    const result = t.carContracts.start(cm); if (!result.ok) throw Error(result.message);
    const id = t.carContracts.view().targetId;
    const target = () => t.parkedCars.colliders.map(c => c.parked).find(c => c?.carId === id && !c.gone && !c.unloaded);
    const p = target(), original = { x: p.x, z: p.z };
    const far = { position: { x: 20000, y: 0, z: 20000 } }, home = { position: { x: p.x, y: p.g, z: p.z } };
    t.parkedCars.update(far); t.carContracts.tick(); const unloaded = p.unloaded;
    t.parkedCars.update(home); t.carContracts.tick(); const again = target();
    const reacquired = again !== p && t.carContracts.view().position.x === again.x;
    again.x += 8; again.collider.obb.cx += 8; again.dirty = true;
    t.parkedCars.update(far); t.carContracts.tick();
    const kept = t.carContracts.view().position.x === original.x + 8 && t.carDamage.entry(id)?.owner === 'parked';
    t.parkedCars.update(home); t.carContracts.tick();
    const copies = t.parkedCars.colliders.filter(c => c.parked?.carId === id && !c.parked.gone && !c.parked.unloaded).length;
    t.carContracts.cancel();
    return { unloaded, reacquired, kept, copies, status: t.carContracts.view().status };
  });
  assert.ok(streamed.unloaded && streamed.reacquired && streamed.kept); assert.equal(streamed.copies, 1); pass('streaming reacquires a target and preserves its displaced position', streamed);

  const split = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    t.joinSecondPlayer(); const cm2 = t.split.second.cm; cm2.setMode('car');
    t.carContracts.start(cm2);
    const id = t.carContracts.view().targetId;
    const views = [{ index: 0, camera: t.cameraSystem.camera, cm }, { index: 1, camera: t.split.second.camera, cm: cm2 }];
    window.__contractDraw(views);
    const markers = [...document.querySelectorAll('.car-contract-marker:not([hidden])')].map(el => Number.parseFloat(el.style.left));
    const texts = [...document.querySelectorAll('.car-contract-card:not([hidden])')].map(el => el.textContent);
    const p = t.parkedCars.colliders.map(c => c.parked).find(c => c?.carId === id && !c.gone);
    for (let i = 0; i < 60 && !t.carDamage.dead(p); i++) cm2.reportCollision({}, p, 'vehicle', p.x, p.g, p.z, 1, 0, 0, 30);
    t.carDamage.flushDestroyed(); t.carContracts.tick(); window.__contractDraw(views);
    const completed = t.carContracts.view().progress.completed;
    for (let i = 0; i < 20; i++) { t.carContracts.start(cm); t.carContracts.cancel(); }
    window.__contractDraw(views);
    return { markers, width: t.renderer.domElement.getBoundingClientRect().width, texts, completed,
      cards: document.querySelectorAll('.car-contract-card').length, lastWatched: t.carDamage.isWatched(t.carContracts.view().targetId) };
  });
  assert.equal(split.markers.length, 2); assert.ok(split.markers[0] < split.width / 2 && split.markers[1] > split.width / 2);
  assert.ok(split.texts.every(s => s.includes('Cancel contract'))); assert.equal(split.completed, 2); assert.equal(split.cards, 2); assert.equal(split.lastWatched, false);
  pass('shared split-screen objective and bounded UI across repeated attempts', split);

  const cancelled = await run(() => {
    const t = window.__carTest, cm = t.controllerManager;
    t.carContracts.start(cm); t.teleportTo(cm.entities.car.position.x + 10, cm.entities.car.position.z);
    const teleported = t.carContracts.view().status;
    t.carContracts.start(cm); t.resetGame(); const reset = t.carContracts.view().status;
    const start = t.carContracts.start(cm); if (!start.ok) throw Error(start.message);
    const id = t.carContracts.view().targetId;
    const target = t.parkedCars.colliders.map(c => c.parked).find(c => c?.carId === id && !c.gone);
    t.carDamage.hit({ a: target, b: {}, speed: 8 }); t.savePlayerState();
    return { teleported, reset, id, hp: t.carDamage.hp(id), progress: t.carContracts.view().progress };
  });
  assert.equal(cancelled.teleported, 'cancelled'); assert.equal(cancelled.reset, 'cancelled'); pass('teleport and reset cancel without reward', cancelled);
  await browser.send('Page.reload', { ignoreCache: true }); await new Promise(r => setTimeout(r, 1000)); await ready(browser);
  const reloaded = await browser.evaluate(`(() => { const t = window.__carTest; return { state: t.carContracts.view(), hp: t.carDamage.hp(${JSON.stringify(cancelled.id)}), pin: t.mapSystem.contractTarget }; })()`);
  assert.equal(reloaded.state.status, 'idle'); assert.equal(reloaded.hp, cancelled.hp); assert.deepEqual(reloaded.state.progress, cancelled.progress); assert.equal(reloaded.pin, null);
  pass('reload keeps results and damage but cancels the unfinished attempt', reloaded);
  // Real viewport changes exercise the responsive HUD and screen-edge marker.
  for (const [width, height] of [[390, 844], [820, 420], [1100, 800]]) {
    await browser.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await new Promise(r => setTimeout(r, 1000));
    const layout = await run(() => {
      const t = window.__carTest, cm = t.controllerManager;
      if (t.carContracts.view().status !== 'active') t.carContracts.start(cm);
      t.carContractUI.update([{ index: 0, camera: t.cameraSystem.camera, cm }], t.renderer.domElement.getBoundingClientRect());
      const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
      const card = rect(document.querySelector('.car-contract-card'));
      const toolbar = rect(document.getElementById('hud-toolbar'));
      const marker = rect(document.querySelector('.car-contract-marker'));
      return { card, toolbar, marker, width: innerWidth, height: innerHeight };
    });
    assert.ok(layout.card.left >= 0 && layout.card.right <= width && layout.card.bottom <= height);
    assert.ok(layout.card.top >= layout.toolbar.bottom);
    assert.ok(layout.marker.left >= 0 && layout.marker.right <= width);
    pass(`layout ${width}x${height}`, layout);
    const capture = await browser.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(tmpdir(), `ann-arbor-contract-${width}.png`), Buffer.from(capture.data, 'base64'));
  }
  await browser.send('Emulation.clearDeviceMetricsOverride');
  assert.deepEqual(browser.errors, []);
} finally { browser.close(); }
