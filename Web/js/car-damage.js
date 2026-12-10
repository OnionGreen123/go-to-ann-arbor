// Logical car state. No renderer or browser dependency: a car keeps its ID when
// its parked instance, traffic record, or player-controlled body is replaced.
export const CAR_MAX_HP = 100;
export const CAR_KINDS = new Set('sedan suv wagon pickup van sports coupe muscle supercar roadster gt minivan evsedan evhatch evsuv evpickup wedgetruck taxi buggy'.split(' '));
export const isDamageableCar = (kind) => CAR_KINDS.has(kind);
export const parkingCarId = (x, z, y = 0) => `park:${Math.round(x * 100)},${Math.round(z * 100)},${Math.round(y * 100)}`;
export const impactDamage = (speed) => Number.isFinite(speed) && speed > 2.5 ? Math.min(100, Math.ceil((speed - 2.5) * 5)) : 0;

const lookFields = 'kind hex style deco rack bikeHex bike cargo cargoHex cargoOn trailer thex tyaw nos x y z yaw'.split(' ');
function copyLook(look) {
  const out = {};
  for (const key of lookFields) {
    const v = look?.[key];
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length < 80)) out[key] = v;
  }
  return out;
}
const validId = (id) => typeof id === 'string' && id.length > 0 && id.length < 160 && !['__proto__', 'constructor', 'prototype'].includes(id);

export function createCarDamage({ saved = null, write = () => true, now = () => performance.now() / 1000 } = {}) {
  const hp = new Map(), destroyed = new Set(), owned = new Map(), players = new Map();
  let serial = 0, dirty = false, saveAt = Infinity, failed = false;
  if (saved?.version === 1) {
    serial = Number.isSafeInteger(saved.serial) && saved.serial >= 0 ? saved.serial : 0;
    for (const id of Array.isArray(saved.destroyed) ? saved.destroyed : []) if (validId(id)) destroyed.add(id);
    for (const [id, value] of Object.entries(saved.hp || {})) {
      if (validId(id) && Number.isFinite(value) && value >= 0 && value < CAR_MAX_HP) {
        hp.set(id, value);
        if (value === 0) destroyed.add(id);
      }
    }
    for (const [id, entry] of Object.entries(saved.owned || {})) {
      if (validId(id) && entry && typeof entry.owner === 'string' && isDamageableCar(entry.look?.kind) && !destroyed.has(id)) {
        owned.set(id, { owner: entry.owner, look: copyLook(entry.look) });
      }
    }
    for (const [slot, id] of Object.entries(saved.players || {})) if (validId(id)) players.set(slot, id);
  }
  const recent = new Map(), pending = new Map(), contacts = new Map(), objectIds = new WeakMap();
  const listeners = new Set();
  let objectSequence = 0;
  const resolve = (obj) => obj?.damageCar || (typeof obj?.parked === 'object' ? obj.parked : obj);
  const idOf = (obj) => typeof obj === 'string' ? obj : resolve(obj)?.carId;
  const dead = (obj) => destroyed.has(idOf(obj));
  function changed(immediate = false) {
    dirty = true;
    saveAt = Math.min(saveAt, now() + (immediate ? 0 : 0.5));
  }
  function snapshot() {
    return { version: 1, serial, hp: Object.fromEntries(hp), destroyed: [...destroyed],
      owned: Object.fromEntries(owned), players: Object.fromEntries(players) };
  }
  function flushSave() {
    if (!dirty) return !failed;
    try { failed = write(snapshot()) === false; } catch { failed = true; }
    dirty = failed;
    saveAt = failed ? now() + 5 : Infinity;
    return !failed;
  }
  function bind(obj, id, kind, remove) {
    obj.carId = isDamageableCar(kind) && validId(id) ? id : null;
    obj.onCarDestroyed = remove;
    obj.destroyed = !!obj.carId && dead(obj);
    if (recent.has(obj.carId)) recent.get(obj.carId).obj = obj;
    if (obj.destroyed) queue(obj);
    return obj.carId;
  }
  function queue(obj) {
    if (!obj?.carId) return;
    let set = pending.get(obj.carId);
    if (!set) pending.set(obj.carId, set = new Set());
    set.add(obj);
  }
  function key(obj) {
    obj = resolve(obj);
    if (obj?.carId) return obj.carId;
    if (!obj || typeof obj !== 'object') return 'ground';
    if (!objectIds.has(obj)) objectIds.set(obj, `contact:${++objectSequence}`);
    return objectIds.get(obj);
  }
  function hit(event) {
    const a = resolve(event.a), b = resolve(event.b);
    if (!a?.carId && !b?.carId) return;
    const t = now(), ka = key(a), kb = key(b);
    if (ka === kb) return;
    const pair = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    const previous = contacts.get(pair);
    contacts.set(pair, t);
    if (previous !== undefined && t - previous < 0.6) return;
    const amount = impactDamage(event.speed);
    if (!amount) return;
    for (const obj of [a, b]) {
      const id = obj?.carId;
      if (!id || dead(id)) continue;
      const value = Math.max(0, (hp.get(id) ?? CAR_MAX_HP) - amount);
      hp.set(id, value);
      recent.set(id, { obj, until: t + 2 });
      if (value === 0) {
        destroyed.add(id);
        owned.delete(id);
        obj.destroyed = true;
        queue(obj);
        recent.delete(id);
      }
      changed(value === 0);
      for (const fn of listeners) fn(id, value, obj);
    }
  }
  function flushDestroyed() {
    const work = [...pending];
    pending.clear();
    for (const [id, objects] of work) for (const obj of objects) {
      if (obj.carId === id && dead(id)) obj.onCarDestroyed?.(obj);
    }
    if (dirty && now() >= saveAt) flushSave();
    return work.length;
  }
  function claim(id, owner, look) {
    if (!validId(id) || dead(id) || !isDamageableCar(look?.kind)) return false;
    owned.set(id, { owner, look: copyLook(look) });
    if (owner.startsWith('player:')) players.set(owner.slice(7), id);
    changed();
    return true;
  }
  return {
    bind, hit, dead, idOf, claim, recent, snapshot, flushSave, flushDestroyed,
    hp: (obj) => dead(obj) ? 0 : hp.get(idOf(obj)) ?? CAR_MAX_HP,
    sourceAvailable: (id) => !id || (!destroyed.has(id) && !owned.has(id)),
    playerId: (slot) => players.get(String(slot)),
    entry: (id) => owned.get(id),
    parked: () => [...owned].filter(([, e]) => e.owner === 'parked').map(([carId, e]) => ({ ...e.look, carId })),
    allocate() { changed(); return `created:${++serial}`; },
    player(slot, obj, look) {
      const id = idOf(obj);
      if (!id) return;
      players.set(String(slot), id);
      if (!dead(id)) claim(id, `player:${slot}`, look);
      changed();
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    tick() {
      const t = now();
      for (const [id, r] of recent) if (r.until <= t || r.obj.carId !== id || dead(id)) recent.delete(id);
      for (const [pair, at] of contacts) if (t - at > 2) contacts.delete(pair);
      if (dirty && t >= saveAt) flushSave();
    },
    get saveFailed() { return failed; }
  };
}
