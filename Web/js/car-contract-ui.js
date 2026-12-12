import * as THREE from 'three/webgpu';

const text = (el, value) => { if (el.textContent !== value) el.textContent = value; };
const time = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

export function createCarContractUI(session, { primary, notice = () => {} }) {
  const root = document.createElement('div');
  root.className = 'car-contract-overlay';
  const status = document.createElement('div');
  status.className = 'contract-sr'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  root.append(status); document.body.append(root);
  const toolbar = document.getElementById('btn-contract');
  const panels = [], point = new THREE.Vector3(), cameraPoint = new THREE.Vector3();
  let announcement = '', lastSaveFailed = false, layoutDirty = true, safeTop = 80;
  const layout = () => { layoutDirty = true; };
  const observer = new ResizeObserver(layout);
  for (const el of document.querySelectorAll('#hud-toolbar, #hud-location')) observer.observe(el);
  window.addEventListener('resize', layout);

  function action(cm) {
    if (session.view().status === 'active') session.cancel('cancelled');
    else {
      const result = session.start(cm);
      if (!result.ok) { notice(result.message, 4); text(status, result.message); }
    }
  }
  const toolbarAction = () => action(primary);
  const actionKey = (e) => { if (e.code === 'Space' || e.key === 'Enter') e.stopPropagation(); };
  toolbar?.addEventListener('click', toolbarAction);
  toolbar?.addEventListener('keydown', actionKey);
  function panel(i) {
    if (panels[i]) return panels[i];
    const el = document.createElement('section'); el.className = 'car-contract-card panel'; el.setAttribute('aria-label', `Car contract${i ? ' player 2' : ''}`);
    const heading = document.createElement('div'); heading.className = 'contract-heading';
    const title = document.createElement('strong'), timer = document.createElement('span'); timer.className = 'contract-timer'; heading.append(title, timer);
    const detail = document.createElement('div'); detail.className = 'contract-detail';
    const stats = document.createElement('div'); stats.className = 'contract-stats';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'contract-action';
    const marker = document.createElement('div'); marker.className = 'car-contract-marker'; marker.setAttribute('aria-hidden', 'true');
    const arrow = document.createElement('span'); arrow.className = 'contract-arrow'; arrow.textContent = '▲';
    const label = document.createElement('span'); marker.append(arrow, label);
    el.append(heading, detail, stats, button); root.append(el, marker);
    const p = { el, title, timer, detail, stats, button, marker, arrow, label, cm: null };
    button.addEventListener('click', () => action(p.cm));
    // Space/Enter activate the button, not the car's jump or the map shortcuts.
    el.addEventListener('keydown', actionKey);
    panels.push(p);
    return p;
  }
  return {
    update(views, rect, mapOpen = false) {
      const s = session.view(), active = s.status === 'active';
      const seconds = Math.ceil(s.remaining);
      const title = active ? 'Marked car' : s.status === 'succeeded' ? 'Contract complete' : s.status === 'failed' ? 'Time expired' : s.status === 'cancelled' ? 'Contract cancelled' : 'Marked-car contracts';
      const announcementKey = `${s.attempt}:${s.status}`;
      if (announcementKey !== announcement) {
        announcement = announcementKey;
        text(status, active ? `Contract started. Destroy the marked ${s.description}. 90 seconds.` : s.status === 'idle' ? '' : `${title}.${s.reward ? ` ${s.reward} points earned.` : ''}`);
      }
      if (s.saveFailed && !lastSaveFailed) notice('Contract progress could not be saved. Retrying when browser storage is available.', 6);
      lastSaveFailed = s.saveFailed;
      if (toolbar) {
        // Keep the toolbar useful on foot: clicking explains how to become ready.
        toolbar.disabled = false;
        toolbar.title = active ? 'Cancel the active car contract' : !session.canStart(primary) ? 'Enter a surviving car first (F on keyboard)' : 'Start a 90-second marked-car contract';
        toolbar.setAttribute('aria-label', toolbar.title);
        toolbar.classList.toggle('active', active);
      }
      if (layoutDirty) {
        safeTop = 16;
        for (const el of document.querySelectorAll('#hud-toolbar, #hud-location')) {
          const box = el.getBoundingClientRect();
          if (box.height) safeTop = Math.max(safeTop, box.bottom + 12);
        }
        layoutDirty = false;
      }
      root.classList.toggle('contract-map-open', mapOpen);
      root.classList.toggle('contract-split', views.length > 1);
      for (const view of views) {
        const p = panel(view.index), width = rect.width / views.length, left = rect.left + view.index * width;
        p.cm = view.cm; p.el.hidden = false;
        const cardWidth = Math.min(260, width - 24);
        p.el.style.width = `${cardWidth}px`; p.el.style.left = `${left + width - cardWidth - 12}px`; p.el.style.top = `${safeTop}px`;
        const distance = s.position ? Math.round(Math.hypot(s.position.x - view.cm.getActiveEntity().position.x, s.position.z - view.cm.getActiveEntity().position.z)) : 0;
        text(p.title, title); text(p.timer, active ? time(seconds) : s.reward ? `+${s.reward}` : '');
        p.timer.classList.toggle('urgent', active && seconds <= 15);
        text(p.detail, active ? `${s.description} · ${Math.ceil(s.hp)} / ${s.maxHp} HP · ${distance} m` : s.status === 'succeeded' ? 'Target destroyed. Ready for another?' : s.status === 'failed' ? 'The target survived. Try another car.' : !session.canStart(view.cm) ? 'Enter a nearby surviving car to begin (F on keyboard).' : 'Find and destroy one target in 90 seconds.');
        text(p.stats, `${s.progress.completed} completed · ${s.progress.score} points${s.saveFailed ? ' · not saved' : ''}`);
        text(p.button, active ? 'Cancel contract' : s.status === 'idle' ? 'Start contract' : 'Next contract');
        p.button.disabled = !active && !session.canStart(view.cm);
        p.marker.hidden = !active || mapOpen;
        if (!active) continue;
        point.set(s.position.x, s.position.y + 3, s.position.z);
        cameraPoint.copy(point).applyMatrix4(view.camera.matrixWorldInverse);
        point.project(view.camera);
        const ahead = cameraPoint.z < 0;
        const inView = ahead && point.z > -1 && point.z < 1 && Math.abs(point.x) < 0.78 && Math.abs(point.y) < 0.7;
        let x = point.x * width / 2, y = -point.y * rect.height / 2;
        if (!inView) {
          // Camera space preserves left/right when the target is behind us.
          x = cameraPoint.x * view.camera.projectionMatrix.elements[0] * width / 2;
          y = -cameraPoint.y * view.camera.projectionMatrix.elements[5] * rect.height / 2;
          if (!ahead && Math.abs(x) < 0.01 && Math.abs(y) < 0.01) y = 1;
          const rx = Math.max(20, width / 2 - 64), ry = Math.max(20, rect.height / 2 - 86);
          const scale = 1 / Math.max(Math.abs(x) / rx, Math.abs(y) / ry, 1e-6);
          x *= scale; y *= scale;
        }
        p.marker.classList.toggle('offscreen', !inView);
        p.arrow.style.transform = `rotate(${inView ? 180 : Math.atan2(y, x) * 180 / Math.PI + 90}deg)`;
        text(p.label, `Target · ${distance} m`);
        p.marker.style.left = `${left + width / 2 + x}px`; p.marker.style.top = `${rect.top + rect.height / 2 + y}px`;
      }
      for (let i = views.length; i < panels.length; i++) { panels[i].el.hidden = true; panels[i].marker.hidden = true; }
    },
    dispose() { toolbar?.removeEventListener('click', toolbarAction); toolbar?.removeEventListener('keydown', actionKey); observer.disconnect(); window.removeEventListener('resize', layout); root.remove(); }
  };
}
