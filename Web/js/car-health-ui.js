import * as THREE from 'three/webgpu';

// HTML bars cost no GPU materials, draw calls, or new shader compilations.
export function createCarHealthUI(damage) {
  const root = document.createElement('div');
  root.className = 'car-health-overlay';
  root.setAttribute('aria-label', 'Car health');
  document.body.append(root);
  const bars = [], point = new THREE.Vector3();
  function bar(index) {
    if (bars[index]) return bars[index];
    const el = document.createElement('div');
    el.className = 'car-health';
    const text = document.createElement('span');
    const track = document.createElement('div');
    const fill = document.createElement('i');
    track.append(fill); el.append(text, track); root.append(el);
    bars[index] = { el, text, fill };
    return bars[index];
  }
  function position(obj) {
    if (obj.position || obj.group) { point.copy(obj.position || obj.group.position); point.y += 2.4; return point; }
    return point.set(obj.x, (obj._gy ?? obj.g ?? 0) + (obj.y || 0) + 2.4, obj.z);
  }
  return {
    update(views, rect) {
      let count = 0;
      for (const view of views) {
        const width = rect.width / views.length, left = rect.left + view.index * width;
        const candidates = [...damage.recent].filter(([id, r]) => !damage.dead(id) && r.obj.carId === id && !r.obj.gone)
          .map(([id, r]) => ({ id, obj: r.obj, distance: position(r.obj).distanceToSquared(view.camera.position) }))
          .sort((a, b) => a.distance - b.distance);
        let shown = 0;
        for (const entry of candidates) {
          const own = entry.id === view.cm.entities.car.carId && view.cm.activeMode === 'car';
          if (!own && (entry.distance > 150 * 150 || shown >= 12)) continue;
          position(entry.obj).project(view.camera);
          const onScreen = point.z > -1 && point.z < 1 && Math.abs(point.x) < 0.93 && Math.abs(point.y) < 0.9;
          if (!own && !onScreen) continue;
          const b = bar(count++), hp = Math.ceil(damage.hp(entry.id)), max = damage.maxHp(entry.id);
          const fraction = Math.max(0, Math.min(1, hp / max));
          b.el.hidden = false;
          b.el.classList.toggle('car-health-own', own);
          b.text.textContent = `${own ? 'Your car · ' : ''}${hp} / ${max} HP${own && max >= 1000 ? ' · 10× boost' : ''}`;
          b.fill.style.transform = `scaleX(${fraction})`;
          b.fill.style.background = fraction <= 0.25 ? '#ff6b6b' : fraction <= 0.5 ? '#ffd166' : '#70e0a1';
          b.el.style.left = `${own ? left + width / 2 : left + (point.x + 1) * width / 2}px`;
          b.el.style.top = `${own ? rect.top + rect.height - 110 : rect.top + (1 - point.y) * rect.height / 2}px`;
          shown++;
        }
      }
      for (let i = count; i < bars.length; i++) bars[i].el.hidden = true;
    },
    dispose() { root.remove(); }
  };
}
