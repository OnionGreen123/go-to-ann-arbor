// One timed objective. No renderer, DOM, or simulation-clock dependency.
export const CONTRACT_RULES = Object.freeze({ seconds: 90, minDistance: 60, maxDistance: 300, points: 100 });
const validPosition = (p) => p && [p.x, p.y, p.z].every(Number.isFinite);
const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : 0;

export function createCarContracts({ saved, now = () => performance.now() / 1000, write = () => true } = {}) {
  const progress = { version: 1, completed: 0, score: 0, bestSeconds: null };
  if (saved?.version === 1) {
    progress.completed = count(saved.completed);
    progress.score = count(saved.score);
    if (progress.completed && Number.isFinite(saved.bestSeconds) && saved.bestSeconds >= 0 && saved.bestSeconds < CONTRACT_RULES.seconds) progress.bestSeconds = saved.bestSeconds;
  }
  let state = { status: 'idle', attempt: 0 }, sequence = 0, dirty = false, failed = false, retryAt = Infinity;
  function flushSave() {
    if (!dirty) return !failed;
    try { failed = write({ ...progress }) === false; } catch { failed = true; }
    dirty = failed;
    retryAt = failed ? now() + 5 : Infinity;
    return !failed;
  }
  function expire(t = now()) {
    if (state.status === 'active' && t >= state.deadline) state = { ...state, status: 'failed', reward: 0 };
  }
  return {
    start(candidate) {
      if (state.status === 'active' || !candidate || typeof candidate.carId !== 'string' || !candidate.carId.length || !validPosition(candidate.position)) return false;
      const t = now();
      state = { status: 'active', attempt: ++sequence, targetId: candidate.carId, description: candidate.description,
        position: { ...candidate.position }, startedAt: t, deadline: t + CONTRACT_RULES.seconds, reward: 0 };
      return true;
    },
    updateTarget(position) {
      if (state.status === 'active' && validPosition(position)) state.position = { ...position };
    },
    onHealthChanged(id, hp) {
      const t = now();
      expire(t);
      if (state.status !== 'active' || id !== state.targetId || hp !== 0) return;
      const duration = Math.max(0, t - state.startedAt);
      const reward = CONTRACT_RULES.points + Math.floor(state.deadline - t);
      state = { ...state, status: 'succeeded', reward, duration };
      progress.completed = Math.min(Number.MAX_SAFE_INTEGER, progress.completed + 1);
      progress.score = Math.min(Number.MAX_SAFE_INTEGER, progress.score + reward);
      progress.bestSeconds = progress.bestSeconds == null ? duration : Math.min(progress.bestSeconds, duration);
      dirty = true;
      flushSave();
    },
    cancel(reason = 'cancelled') {
      if (state.status === 'active') state = { ...state, status: 'cancelled', reason, reward: 0 };
    },
    tick() { expire(); if (dirty && now() >= retryAt) flushSave(); },
    flushSave,
    view() {
      return { ...state, position: state.position && { ...state.position }, remaining: state.status === 'active' ? Math.max(0, state.deadline - now()) : 0,
        progress: { ...progress }, saveFailed: failed };
    }
  };
}

// The one tracked body may be a parking record, a controller, or a tow attachment.
export function contractCarPosition(obj) {
  const p = obj?.position || obj?.group?.position;
  const out = p ? { x: p.x, y: p.y, z: p.z } : { x: obj?.x, y: (obj?.g ?? obj?._gy ?? 0) + (obj?.y || 0), z: obj?.z };
  return validPosition(out) ? out : null;
}

const BODY_NAMES = { suv: 'SUV', evsuv: 'Electric SUV', evsedan: 'Electric sedan', evhatch: 'Electric hatchback', evpickup: 'Electric pickup', wedgetruck: 'Wedge truck', gt: 'GT' };
const describe = (c) => `${(c.style & 7) === 1 || (c.style & 7) === 6 ? 'Police ' : ''}${BODY_NAMES[c.kind] || c.kind.replace(/^./, (s) => s.toUpperCase())}`;

export function createCarContractSession({ damage, parked, saved, write, now, random = Math.random }) {
  // The death record must reach storage before the corresponding reward does.
  const model = createCarContracts({ saved, now, write: (progress) => damage.flushSave() && write(progress) });
  let target = null, stopWatching = null, lastId = null;
  function release() { stopWatching?.(); stopWatching = null; target = null; }
  function track() {
    const state = model.view();
    if (state.status !== 'active') { release(); return; }
    if (target?.carId === state.targetId && !target.gone && !target.unloaded) model.updateTarget(contractCarPosition(target));
  }
  const unsubscribe = damage.subscribe((id, hp) => { track(); model.onHealthChanged(id, hp); if (model.view().status !== 'active') release(); });
  return {
    canStart(cm) { return cm?.activeMode === 'car' && !!damage.idOf(cm.entities.car) && !damage.dead(cm.entities.car); },
    start(cm) {
      if (model.view().status === 'active') return { ok: false, message: 'A contract is already active.' };
      if (!this.canStart(cm)) return { ok: false, message: 'Walk up to a surviving car and get in (F on keyboard), then start a contract.' };
      const p = cm.entities.car.position;
      let candidates = parked.contractCandidates(p.x, p.z, CONTRACT_RULES);
      const alternatives = candidates.filter((c) => c.carId !== lastId);
      if (alternatives.length) candidates = alternatives;
      const c = candidates[Math.min(candidates.length - 1, Math.floor(Math.max(0, random()) * candidates.length))];
      if (!c || !parked.contractEligible(c, p.x, p.z, CONTRACT_RULES)) return { ok: false, message: 'No nearby targets - drive to another street.' };
      release();
      if (!model.start({ carId: c.carId, description: describe(c), position: contractCarPosition(c) })) return { ok: false, message: 'That target is unavailable. Try another contract.' };
      target = c; lastId = c.carId;
      stopWatching = damage.watchCar(c.carId, (next, previous) => {
        if (next) target = next;
        else if (target === previous) { model.updateTarget(contractCarPosition(previous)); target = null; }
      });
      return { ok: true };
    },
    tick() { model.tick(); track(); },
    cancel(reason) { model.cancel(reason); release(); },
    view() {
      const state = model.view();
      return { ...state, hp: state.targetId ? damage.hp(state.targetId) : null, maxHp: state.targetId ? damage.maxHp(state.targetId) : null };
    },
    flushSave: model.flushSave,
    dispose() { model.cancel('closed'); release(); unsubscribe(); model.flushSave(); }
  };
}
