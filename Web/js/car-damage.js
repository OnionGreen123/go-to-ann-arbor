// Logical car state. No renderer or browser dependency: a car keeps its ID when
// its parked instance, traffic record, or player-controlled body is replaced.
export const CAR_MAX_HP = 100;
export const CAR_KINDS = new Set('sedan suv wagon pickup van sports coupe muscle supercar roadster gt minivan evsedan evhatch evsuv evpickup wedgetruck taxi buggy'.split(' '));
export const isDamageableCar = (kind) => CAR_KINDS.has(kind);
const TRUCK_KINDS = new Set(['pickup', 'evpickup', 'wedgetruck']);
const VALID_MAX_HP = new Set([100, 200, 300, 600, 1000, 2000, 3000, 6000]);
export function baseCarHealth(kind, look = {}) {
  const livery = (look.style || 0) & 7;
  const police = look.cruiser === true || livery === 1 || livery === 6;
  return CAR_MAX_HP * (police ? 3 : 1) * (TRUCK_KINDS.has(kind) ? 2 : 1);
}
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
  const hp = new Map(), maximums = new Map(), boosted = new Set(), destroyed = new Set(), owned = new Map(), players = new Map();
  let serial = 0, dirty = false, saveAt = Infinity, failed = false;
  if (saved?.version === 1 || saved?.version === 2) {
    serial = Number.isSafeInteger(saved.serial) && saved.serial >= 0 ? saved.serial : 0;
    if (saved.version === 2) {
      for (const [id, value] of Object.entries(saved.maxHp || {})) {
        if (validId(id) && VALID_MAX_HP.has(value)) {
          maximums.set(id, value);
          // Every supported capacity of 1000+ already includes the player bonus.
          if (value >= 1000) boosted.add(id);
        }
      }
    }
    for (const id of Array.isArray(saved.destroyed) ? saved.destroyed : []) if (validId(id)) destroyed.add(id);
    for (const [id, value] of Object.entries(saved.hp || {})) {
      if (validId(id) && Number.isFinite(value) && value >= 0 && value < (maximums.get(id) || CAR_MAX_HP)) {
        hp.set(id, value);
        if (value === 0) destroyed.add(id);
      }
    }
    for (const [id, entry] of Object.entries(saved.owned || {})) {
      if (validId(id) && entry && typeof entry.owner === 'string' && isDamageableCar(entry.look?.kind) && !destroyed.has(id)) {
        // A tow attachment is transient. On a fresh load leave its car at the
        // last saved position; the same ID keeps its damage and source reserved.
        owned.set(id, { owner: entry.owner === 'mounted' ? 'parked' : entry.owner, look: copyLook(entry.look) });
      }
    }
    for (const [slot, id] of Object.entries(saved.players || {})) if (validId(id)) players.set(slot, id);
  }
  const recent = new Map(), pending = new Map(), contacts = new Map(), objectIds = new WeakMap();
  const listeners = new Set(), watchers = new Map();
  let objectSequence = 0;
  const resolve = (obj) => obj?.damageCar || (typeof obj?.parked === 'object' ? obj.parked : obj);
  const idOf = (obj) => typeof obj === 'string' ? obj : resolve(obj)?.carId;
  const dead = (obj) => destroyed.has(idOf(obj));
  const maxHp = (obj) => maximums.get(idOf(obj)) || CAR_MAX_HP;
  function raiseMaximum(obj, value) {
    const id = idOf(obj), old = maxHp(obj);
    if (!id || dead(id) || value <= old) return;
    // Scale current HP with its capacity: damage percentage survives the upgrade.
    if (hp.has(id)) hp.set(id, hp.get(id) * value / old);
    maximums.set(id, value);
    changed();
  }
  function entered(obj) {
    const id = idOf(obj);
    if (!id || dead(id)) return;
    if (!boosted.has(id)) {
      boosted.add(id);
      raiseMaximum(obj, maxHp(obj) * 10);
    }
    // Re-entry shows the saved health again, without healing or stacking bonuses.
    recent.set(id, { obj: resolve(obj), until: now() + 4 });
  }
  function changed(immediate = false) {
    dirty = true;
    saveAt = Math.min(saveAt, now() + (immediate ? 0 : 0.5));
  }
  function snapshot() {
    return { version: 2, serial, hp: Object.fromEntries(hp), maxHp: Object.fromEntries(maximums), boosted: [...boosted], destroyed: [...destroyed],
      owned: Object.fromEntries(owned), players: Object.fromEntries(players) };
  }
  function flushSave() {
    if (!dirty) return !failed;
    try { failed = write(snapshot()) === false; } catch { failed = true; }
    dirty = failed;
    saveAt = failed ? now() + 5 : Infinity;
    return !failed;
  }
  function bind(obj, id, kind, remove, look = obj) {
    obj.carId = isDamageableCar(kind) && validId(id) ? id : null;
    raiseMaximum(obj, baseCarHealth(kind, look) * (boosted.has(obj.carId) ? 10 : 1));
    obj.onCarDestroyed = remove;
    obj.destroyed = !!obj.carId && dead(obj);
    if (recent.has(obj.carId)) recent.get(obj.carId).obj = obj;
    if (obj.destroyed) queue(obj);
    for (const fn of watchers.get(obj.carId) || []) fn(obj, null);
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
      const value = Math.max(0, (hp.get(id) ?? maxHp(id)) - amount);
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
    bind, hit, dead, idOf, claim, entered, maxHp, recent, snapshot, flushSave, flushDestroyed,
    hp: (obj) => dead(obj) ? 0 : hp.get(idOf(obj)) ?? maxHp(obj),
    sourceAvailable: (id) => !id || (!destroyed.has(id) && !owned.has(id)),
    playerId: (slot) => players.get(String(slot)),
    entry: (id) => owned.get(id),
    parked: () => [...owned].filter(([, e]) => e.owner === 'parked').map(([carId, e]) => ({ ...e.look, carId })),
    allocate() {
      let id;
      do {
        if (serial >= Number.MAX_SAFE_INTEGER) serial = 0;
        id = `created:${++serial}`;
      } while (hp.has(id) || maximums.has(id) || destroyed.has(id) || owned.has(id) || [...players.values()].includes(id));
      changed();
      return id;
    },
    player(slot, obj, look) {
      const id = idOf(obj);
      if (!id) { if (players.delete(String(slot))) changed(); return; }
      players.set(String(slot), id);
      if (!dead(id)) claim(id, `player:${slot}`, look);
      changed();
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    // Only explicitly watched IDs are retained, never a registry of the city.
    watchCar(id, fn) {
      if (!watchers.has(id)) watchers.set(id, new Set());
      const set = watchers.get(id); set.add(fn);
      return () => { set.delete(fn); if (!set.size) watchers.delete(id); };
    },
    isWatched: (obj) => watchers.has(idOf(obj)),
    unbind(obj) { for (const fn of watchers.get(idOf(obj)) || []) fn(null, obj); },
    tick() {
      const t = now();
      for (const [id, r] of recent) if (r.until <= t || r.obj.carId !== id || dead(id)) recent.delete(id);
      for (const [pair, at] of contacts) if (t - at > 2) contacts.delete(pair);
      if (dirty && t >= saveAt) flushSave();
    },
    get saveFailed() { return failed; }
  };
}
