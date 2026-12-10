import { createSynthResources, createMotorVoice, setControlRate } from './audio-synthesis.js';
import { createEventResources, playEvent, createWindVoice } from './audio-events.js';
import { CityAudioSources } from './audio-sources.js';
import { CityAcoustics } from './audio-acoustics.js';
import { playRailHorn, createBellVoice } from './rail-sounds.js';
import { createRideVoice, ringBell } from './audio-ride.js';
import { TIER, XBOX } from './device-tier.js';
import { groundHeight } from './terrain.js';
// Lamp: Burton Tower's bells, self-contained (burton-bells.js)
import { BELL_REACH, playBells, BurtonBells } from './burton-bells.js';

// the Xbox, a phone and a slower computer: fewer voices, and plain stereo panning in place of HRTF convolution
const SMALL_DEVICE = XBOX || TIER.name === 'phone' || TIER.name === 'slow';
const PANNING = SMALL_DEVICE ? 'equalpower' : 'HRTF';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const smooth = (param, value, now, time = 0.035, immediate = false) => {
  param.cancelScheduledValues(now);
  if (immediate) param.setValueAtTime(value, now);
  else param.setTargetAtTime(value, now, time);
};

// A motor's voice; an electric car's falls back to what it had before (the bicycle's quiet whir in traffic, the sedan for
// the player's own) should the synthesizer in use not have one (audio-synthesis.js createMotorVoice)
function motorVoice(context, resources, kind, output, player) {
  try {
    return createMotorVoice(context, resources, kind, output);
  } catch (error) {
    if (kind !== 'electric' || !(error instanceof RangeError)) throw error;
    return createMotorVoice(context, resources, player ? 'sedan' : 'cyclist', output);
  }
}

// The sound's buffers, made while the city loads: an AudioBuffer needs no context and no click or key to make, so the
// synthesis (a few hundred ms) is not left to the first key press's handler. Made at 48 kHz, which a context at another
// rate resamples as it plays; the periodic waves (which belong to a context) are made when it is, and the reverb's
// impulse, which a convolver takes only at the context's own rate, is resampled then (fitResources).
const PREPARED_RATE = 48000;
function prepareResources() {
  if (typeof AudioBuffer !== 'function') return null;
  try {
    const shim = {
      sampleRate: PREPARED_RATE,
      createBuffer: (numberOfChannels, length, sampleRate) => new AudioBuffer({ numberOfChannels, length, sampleRate }),
      createPeriodicWave: (...args) => ({ deferredWave: args })
    };
    return createEventResources(shim, createSynthResources(shim));
  } catch (error) {
    console.warn('[audio] Unable to prepare sound ahead', error);
    return null;
  }
}

function fitResources(context, resources) {
  for (const key of Object.keys(resources)) {
    const wave = Object.getOwnPropertyDescriptor(resources, key).value?.deferredWave;
    if (wave) resources[key] = context.createPeriodicWave(...wave);
  }
  const impulse = resources.impulse;
  if (impulse.sampleRate !== context.sampleRate) {
    const ratio = impulse.sampleRate / context.sampleRate;
    const fitted = context.createBuffer(impulse.numberOfChannels, Math.floor(impulse.length / ratio), context.sampleRate);
    for (let channel = 0; channel < impulse.numberOfChannels; channel++) {
      const from = impulse.getChannelData(channel), to = fitted.getChannelData(channel);
      for (let i = 0; i < to.length; i++) {
        const at = i * ratio, j = Math.floor(at), f = at - j;
        to[i] = from[j] * (1 - f) + (from[j + 1] ?? 0) * f;
      }
    }
    resources.impulse = fitted;
  }
  return resources;
}

// [ref distance, range] (m) of each animal's call
// the Cube's clang when a car hits it (the-cube.js), heard across Regents Plaza
// and a playground swing's chain creaking on its hook (playgrounds.js), heard across the playground
// (and the screech of steel on the road, a power line's arc, a sheared pump's vapour and a fence going over)
const STEEL_REACH = { clang: [5, 140], creak: [1.5, 30], backup: [14, 160], scrape: [5, 110], arc: [8, 220], vent: [3, 50], fence: [3, 70] };
// the player's own car's pops on the overrun: a crack heard down the street, not only beside the pipes
const OWN_REACH = { pop: [3, 60] };
const ANIMAL_REACH = { chatter: [1.5, 30], quack: [3, 70], honk: [6, 150], hiss: [1.2, 18], wingbeat: [2, 40], hawk: [40, 420], snort: [4, 90], coo: [1.2, 22], caw: [6, 160], chirp: [1, 28] };

// Direct sound is muffled behind buildings; the shared reflection path keeps some diffuse sound around corners.
// All voices share one short convolution and the existing collision grid, with no mesh traversal or per-voice reverb.

class SpatialEmitter {
  constructor(context, dry, reflections, acoustics, refDistance, height = 0, directional = false) {
    this.height = height;
    this.acoustics = acoustics;
    this.nextObstruction = 0;
    this.obstruction = 0;
    this.input = context.createGain();
    this.input.gain.value = 0;
    this.filter = context.createBiquadFilter();
    setControlRate(this.filter.frequency, this.filter.detune, this.filter.Q, this.filter.gain);
    this.filter.type = 'lowpass';
    this.filter.Q.value = 0.5;
    this.panner = context.createPanner();
    setControlRate(
      this.panner.positionX, this.panner.positionY, this.panner.positionZ,
      this.panner.orientationX, this.panner.orientationY, this.panner.orientationZ
    );
    this.panner.panningModel = PANNING;
    this.panner.distanceModel = 'inverse';
    this.panner.refDistance = refDistance;
    this.panner.rolloffFactor = 1.15;
    this.panner.maxDistance = 500;
    if (directional) {
      this.panner.coneInnerAngle = 120;
      this.panner.coneOuterAngle = 260;
      this.panner.coneOuterGain = 0.6;
    }
    this.direct = context.createGain();
    this.input.connect(this.filter).connect(this.panner);
    this.panner.connect(this.direct).connect(dry);
    this.panner.connect(reflections);
  }

  update(source, listener, now, range = 160, snap = false, immediate = false) {
    const y = source.y + this.height;
    const distance = Math.hypot(source.x - listener.x, y - listener.y, source.z - listener.z);
    smooth(this.panner.positionX, source.x, now, 0.035, snap);
    smooth(this.panner.positionY, y, now, 0.035, snap);
    smooth(this.panner.positionZ, source.z, now, 0.035, snap);
    if (this.panner.coneOuterAngle < 360 && Number.isFinite(source.heading)) {
      smooth(this.panner.orientationX, Math.sin(source.heading), now);
      smooth(this.panner.orientationZ, Math.cos(source.heading), now);
    }
    if (snap || now >= this.nextObstruction) {
      this.obstruction = this.acoustics.obstruction(source, listener, this.height);
      this.nextObstruction = now + 0.28 + (Math.abs(source.seed || 0) % 1) * 0.12;
    }
    const fade = clamp((range - distance) / (range * 0.3), 0, 1);
    smooth(this.input.gain, (source.gain ?? 1) * fade * fade * (3 - 2 * fade), now, 0.035, immediate);
    smooth(this.direct.gain, 1 - this.obstruction * 0.78, now, 0.12, immediate);
    const airCutoff = 1800 + 14000 * Math.exp(-distance / 70);
    smooth(this.filter.frequency, airCutoff * Math.pow(0.065, this.obstruction), now, 0.12, immediate);
    return distance;
  }

  dispose() {
    this.input.disconnect();
    this.filter.disconnect();
    this.panner.disconnect();
    this.direct.disconnect();
  }
}

class CityAudioSystem {
  constructor(simulation, { onStateChange = () => {} } = {}) {
    this.sources = new CityAudioSources(simulation);
    this.acoustics = new CityAcoustics(simulation.controllerManager);
    this.onStateChange = onStateChange;
    this.context = null;
    this.ready = false;
    this.disposed = false;
    this.supported = !!(globalThis.AudioContext || globalThis.webkitAudioContext);
    this.enabled = true;
    try { this.enabled = localStorage.getItem('nyc-sound') !== 'off'; } catch { /* Private browsing. */ }
    // fewer voices where the processor is the limit: the Xbox fewest, a phone or slower computer fewer
    const smallDevice = SMALL_DEVICE || navigator.hardwareConcurrency <= 4 || matchMedia('(pointer: coarse)').matches;
    this.limits = XBOX ? { motors: 4, sirens: 1, events: 4 } : smallDevice ? { motors: 6, sirens: 1, events: 5 } : { motors: 8, sirens: 2, events: 8 };
    // the buffers made while the city loads, not at the first key (prepareResources)
    this.prepared = null;
    if (this.supported && this.enabled) setTimeout(() => { if (!this.context && !this.disposed) this.prepared ??= prepareResources(); }, 0);
    this.motors = new Map();
    this.sirens = new Map();
    this.events = [];
    this.states = new WeakMap();
    this.conversations = new WeakMap();
    this.listener = { x: 0, y: 0, z: 0 };
    this.haveListener = false;
    this.accumulator = 0;
    this.lastHorn = -Infinity;
    this.collisionPairs = new WeakMap();
    this.collisionSequence = 0;
    this.collisionSystems = [simulation.controllerManager, simulation.trafficSystem];
    this.onCollision = (impact) => this.crash(impact);
    this.collisionUnsubscribes = this.collisionSystems.map((system) => system.addCollisionListener(this.onCollision));
    this.motorParams = { speed: 0, load: 0, verticalSpeed: 0, doppler: 1, seed: 0 };
    this.windParams = { speed: 0, altitude: 0, night: 0, traffic: 0, enclosure: 0 };
    this.footPosition = { x: 0, y: 0, z: 0, seed: 0 };
    this.onGesture = (event) => {
      if (event.type === 'keydown' && (event.repeat || event.metaKey || event.ctrlKey || /INPUT|TEXTAREA|SELECT/.test(event.target?.tagName))) return;
      if (this.enabled) this.unlock();
    };
    this.onVisibility = () => {
      this.reset();
      if (document.hidden) this.suspend();
      else if (this.enabled && this.context) this.unlock();
    };
    // Keep gesture handlers: iOS can interrupt a previously running context, and resuming may need another tap.
    // (a touch grants the page sound as it ends, not as it begins: a stick held from the first touch would otherwise
    // wait for another finger)
    document.addEventListener('pointerdown', this.onGesture, { passive: true });
    document.addEventListener('pointerup', this.onGesture, { passive: true });
    document.addEventListener('touchend', this.onGesture, { passive: true });
    document.addEventListener('keydown', this.onGesture);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  unlock() {
    if (!this.supported || !this.enabled || this.disposed || document.hidden) return;
    // a browser lets sound start only after the player has clicked or pressed a key on the page: until then, wait,
    // rather than make a context it refuses (and warns about in its console). The Mac app lets the page play sound
    // unasked, so there it starts at once, for a player with only a controller too
    if (!window.LampNative?.available && navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    try {
      if (!this.context) this.initialize();
      if (this.context.state !== 'running') {
        this.context.resume().then(() => {
          if (!this.enabled || document.hidden || this.disposed) return this.suspend();
          this.onStateChange();
        }).catch(() => {}); // A later user gesture can retry autoplay/interruption failures.
      }
    } catch (error) {
      console.warn('[audio] Unable to initialize sound', error);
      this.supported = false;
      this.context?.close().catch(() => {});
      this.onStateChange();
    }
  }

  initialize() {
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
    const context = this.context = new Context({ latencyHint: 'interactive' });
    const listener = context.listener;
    setControlRate(
      listener.positionX, listener.positionY, listener.positionZ,
      listener.forwardX, listener.forwardY, listener.forwardZ,
      listener.upX, listener.upY, listener.upZ
    );
    const prepared = this.prepared ?? prepareResources();
    this.prepared = null;
    this.resources = prepared ? fitResources(context, prepared) : createEventResources(context, createSynthResources(context));
    this.mix = context.createGain();
    this.compressor = context.createDynamicsCompressor();
    this.compressor.threshold.value = -16;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = 6;
    this.compressor.attack.value = 0.005;
    this.compressor.release.value = 0.22;
    this.master = context.createGain();
    this.master.gain.value = 0;
    this.mix.connect(this.compressor).connect(this.master).connect(context.destination);
    this.reflections = context.createGain();
    this.reflections.gain.value = 0.02;
    this.reverb = context.createConvolver();
    this.reverb.normalize = false;
    this.reverb.buffer = this.resources.impulse;
    this.reflectionFilter = context.createBiquadFilter();
    setControlRate(this.reflectionFilter.frequency, this.reflectionFilter.detune, this.reflectionFilter.Q, this.reflectionFilter.gain);
    this.reflectionFilter.type = 'lowpass';
    this.reflectionFilter.frequency.value = 2400;
    this.reflectionFilter.Q.value = 0.5;
    this.reflections.connect(this.reverb).connect(this.reflectionFilter).connect(this.mix);
    this.wind = createWindVoice(context, this.resources, this.mix);
    context.onstatechange = () => this.onStateChange();
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
    try { localStorage.setItem('nyc-sound', this.enabled ? 'on' : 'off'); } catch { /* Storage is optional. */ }
    if (this.enabled) this.unlock();
    else {
      this.reset();
      this.suspend();
    }
    this.onStateChange();
  }

  suspend() {
    if (!this.context || this.context.state === 'closed') return;
    // Visibility/mute can change again while suspend is pending. Reconcile after it settles so a rapid unmute
    // cannot leave an enabled system suspended merely because resume saw the old 'running' state.
    return this.context.suspend().then(() => {
      if (this.enabled && !document.hidden && !this.disposed) this.unlock();
    }).catch(() => {});
  }

  reset() {
    for (const pool of [this.motors, this.sirens]) {
      for (const slot of pool.values()) { slot.voice.dispose(); slot.emitter.dispose(); }
      pool.clear();
    }
    for (const event of this.events) { event.voice.dispose(true); event.emitter.dispose(); }
    this.events.length = 0;
    if (this.nosVoice) { this.nosVoice.noise.stop(); for (const n of this.nosVoice.nodes) n.disconnect(); this.nosVoice = null; }
    this.conversations = new WeakMap();
    this.states = new WeakMap();
    this.collisionPairs = new WeakMap();
    this.haveListener = false;
    this.jumping = false;
    this.accumulator = 0;
    if (this.master) {
      this.master.gain.cancelScheduledValues(this.context.currentTime);
      this.master.gain.setValueAtTime(0, this.context.currentTime);
    }
  }

  state(source, now) {
    let state = this.states.get(source.id);
    if (!state) {
      const hash = Math.sin(source.seed * 127.1 + 311.7) * 43758.5453;
      const variation = hash - Math.floor(hash);
      state = { variation, phase: source.phase, grounded: source.grounded, x: source.x, z: source.z,
        signal: now + variation, horn: now + 8 + variation * 13, stopped: 0, stepSequence: 0, warning: false, warned: -Infinity };
      this.states.set(source.id, state);
    }
    return state;
  }

  updateConversations(people, now) {
    // Only the nearby pair's first member schedules speech. Shared turn state prevents overlapping replies.
    for (const source of people) {
      const pair = source.conversation;
      if (!pair || pair.a !== source.id || pair.a.conversation !== pair || pair.b.conversation !== pair) continue;
      const partner = people.find(person => person.id === pair.b && person.conversation === pair);
      if (!partner || source.speed > 0.15 || partner.speed > 0.15) continue;
      let state = this.conversations.get(pair);
      if (!state) {
        state = { reply: false, sequence: 0, next: now + 0.3 };
        this.conversations.set(pair, state);
      }
      if (now < state.next) continue;
      const speaker = state.reply ? partner : source;
      if (this.emit('talk', speaker, { intensity: 0.3, seed: speaker.seed + state.sequence, voiceSeed: speaker.seed })) {
        const voice = this.events[this.events.length - 1].voice;
        const pause = 0.35 + (Math.sin(speaker.seed * 53 + state.sequence * 17.13) * 0.5 + 0.5) * 0.75;
        state.next = voice.endTime + pause;
        state.reply = !state.reply;
        state.sequence++;
      } else {
        state.next = now + 0.5;
      }
    }
  }

  updatePool(pool, candidates, limit, now, dt, siren = false) {
    for (const slot of pool.values()) slot.selected = false;
    let count = 0;
    for (const source of candidates) {
      if (++count > limit) break;
      let slot = pool.get(source.id);
      // the player got into another kind of car (the slot is the car, kept as they change it): a voice of its own
      if (slot && slot.kind !== (siren ? 'siren' : source.kind)) {
        slot.voice.dispose(); slot.emitter.dispose(); pool.delete(source.id);
        slot = null;
      }
      if (!slot) {
        // Retiring voices count against the budget, so rapid source changes cannot temporarily double the graph.
        if (pool.size >= limit) continue;
        const emitter = new SpatialEmitter(this.context, this.mix, this.reflections, this.acoustics,
          siren ? 9 : source.kind === 'helicopter' ? 12 : 4, siren ? 0.9 : 0, siren);
        const kind = siren ? 'siren' : source.kind;
        slot = { emitter, voice: motorVoice(this.context, this.resources, kind, emitter.input, source.player), kind,
          distance: 0, x: source.x, y: source.y, z: source.z, fresh: true };
        pool.set(source.id, slot);
      }
      slot.selected = true;
      slot.retire = 0;
      const jumped = Math.hypot(source.x - slot.x, source.y - slot.y, source.z - slot.z) > 35;
      const range = source.range;
      const distance = slot.emitter.update(source, this.listener, now, range, slot.fresh || jumped);
      const radial = slot.fresh || jumped ? 0 : clamp((distance - slot.distance) / dt, -60, 60);
      const params = this.motorParams;
      params.speed = source.speed;
      params.load = source.load;
      params.verticalSpeed = source.verticalSpeed;
      params.seed = source.seed;
      params.cabin = Boolean(source.cabin);
      // (none for the player's own: its siren rides with them)
      params.doppler = source.player ? 1 : clamp(343 / (343 + radial), 0.85, 1.18);
      slot.voice.update(params, now);
      slot.distance = distance;
      slot.x = source.x; slot.y = source.y; slot.z = source.z;
      slot.fresh = false;
    }
    for (const [id, slot] of pool) {
      if (slot.selected) continue;
      if (!slot.retire) {
        smooth(slot.emitter.input.gain, 0, now, 0.025);
        slot.retire = now + 0.12;
      } else if (now >= slot.retire) {
        slot.voice.dispose(); slot.emitter.dispose(); pool.delete(id);
      }
    }
  }

  removeEvent(index) {
    const event = this.events[index];
    event.voice.dispose(true);
    event.emitter.dispose();
    this.events.splice(index, 1);
  }

  emit(kind, source, options = {}) {
    const now = this.context.currentTime;
    const crash = kind === 'crash';
    const severity = clamp(options.severity ?? options.intensity ?? 1, 0, 1);
    const ref0 = crash ? 4 + severity * 8 : kind === 'trainhorn' ? 60 : kind === 'horn' ? 8 : kind === 'talk' || kind === 'shout' ? 2 : 1.8;
    const range0 = crash ? 50 + severity * 110 : kind === 'trainhorn' ? 1200 : kind === 'horn' ? 140 : kind === 'talk' ? 30 : kind === 'shout' ? 55 : kind === 'footstep' ? 22 : 35;
    // the animals (animals.js): a hawk is heard across the Arb, a goose across the pond, a squirrel only near
    const animal = ANIMAL_REACH[kind] || STEEL_REACH[kind] || BELL_REACH[kind] || OWN_REACH[kind];
    const ref = animal ? animal[0] : ref0, range = animal ? animal[1] : range0;
    if (Math.hypot(source.x - this.listener.x, source.y - this.listener.y, source.z - this.listener.z) > range) return false;
    if (crash || options.priority) {
      // Impacts are immediate, between the 10 Hz ambience updates. Reclaim finished events first, then let
      // a strong impact displace a quieter crash or background event without increasing the voice budget.
      for (let i = this.events.length - 1; i >= 0; i--) {
        if (now >= this.events[i].voice.endTime) this.removeEvent(i);
      }
      let crashes = 0, weakest = -1;
      for (let i = 0; i < this.events.length; i++) {
        const event = this.events[i];
        if (event.kind !== 'crash') continue;
        crashes++;
        if (weakest < 0 || event.severity < this.events[weakest].severity) weakest = i;
      }
      if (crash && crashes >= Math.min(3, this.limits.events)) {
        if (severity <= this.events[weakest].severity) return false;
        this.removeEvent(weakest);
      }
      if (this.events.length >= this.limits.events) {
        let background = this.events.findIndex(event => event.kind !== 'crash' && event.kind !== 'horn' && event.kind !== 'bells');
        // A struck driver's reaction must still play when the ambience or a pile-up fills the pool.
        if (background < 0 && options.priority) background = 0;
        if (background < 0) return false;
        this.removeEvent(background);
      }
    }
    if (this.events.length >= this.limits.events) return false;
    const emitter = new SpatialEmitter(this.context, this.mix, this.reflections, this.acoustics,
      ref, kind === 'talk' || kind === 'shout' ? 1.5 : 0, kind === 'horn');
    // Do not fade away the first few milliseconds of an event (a heel strike, a latch's click, a crash): nothing is
    // sounding through the new emitter yet, so its spatial gain and filtering can be ready at onset without a click.
    emitter.update(source, this.listener, now, range, true, true);
    const voice = kind === 'bells' ? playBells(this.context, emitter.input, { seed: source.seed, ...options })
      : playEvent(this.context, this.resources, kind, emitter.input, { seed: source.seed, ...options });
    this.events.push({ kind, voice, emitter, id: source.id, range, severity, position: { ...source }, follow: kind === 'talk' || kind === 'shout' || kind === 'horn' });
    return true;
  }

  crash(impact) {
    if (!this.ready || !this.enabled || !this.haveListener || this.context?.state !== 'running' || document.hidden) return false;
    const { a, b, x, y, z, speed } = impact;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || a === b
      || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(speed) || speed <= 0.5) return false;
    if (Math.hypot(x - this.listener.x, y - this.listener.y, z - this.listener.z) > 160) return false;
    const now = this.context.currentTime;
    let contacts = this.collisionPairs.get(a);
    if (!contacts) this.collisionPairs.set(a, contacts = new WeakMap());
    let contact = contacts.get(b);
    if (!contact) {
      contact = { last: -Infinity, played: -Infinity, horn: -Infinity, speed: 0 };
      contacts.set(b, contact);
      let reverse = this.collisionPairs.get(b);
      if (!reverse) this.collisionPairs.set(b, reverse = new WeakMap());
      reverse.set(a, contact);
    }
    const separated = now - contact.last > 0.3;
    contact.last = now;
    const player = this.sources.controllers.getActiveEntity();
    const vehicle = impact.kind === 'vehicle' ? a === player ? b : b === player ? a : null : null;
    let honked = false;
    if (vehicle && separated && now - contact.horn > 1.5) {
      honked = this.emit('horn', { id: vehicle, x: vehicle.x, y: (vehicle._gy ?? 0) + 0.7, z: vehicle.z,
        heading: vehicle.yaw + vehicle.yawOffset, seed: ++this.collisionSequence },
      { intensity: 0.8, when: now + 0.12, priority: true });
      if (honked) contact.horn = this.lastHorn = now;
    }
    // Both pair orders share the gate. Sustained rubbing stays quiet, but a substantially stronger second hit
    // or a new impact after separation can sound again; muting/reset discards this history rather than queuing it.
    if (speed < 0.8 || now - contact.played < 0.18
      || (!separated && contact.speed > 0 && speed <= Math.max(4, contact.speed * 1.8))) return honked;
    const light = a.type === 'cyclist' || b.type === 'cyclist';
    const severity = clamp((speed - 0.8) / 22, 0, 1) * (light ? 0.65 : 1);
    const intensity = (0.12 + 0.88 * Math.sqrt(severity)) * (light ? 0.7 : 1);
    // The physics record is reused. emit() copies this position so the crash remains at the contact point.
    if (!this.emit('crash', { id: a, x, y, z, seed: ++this.collisionSequence }, { severity, intensity })) return honked;
    contact.played = now;
    contact.speed = speed;
    return true;
  }

  // --- The railroad (rail-sounds.js, cued by railways.js) ---------------------------------------------------------
  // A train's horn at its lead locomotive: `at` is the train's own horn position, which it keeps up to date, so the
  // sound rides along with the train; `kind` 'crossing' (long, long, short, long, the last held `hold` seconds),
  // 'long' or 'start' (two short). One of the events' voices, heard to 1200 m, taking a background event's place
  // when they're all in use.
  trainHorn(at, hold = 0, kind = 'crossing') {
    if (!this.ready || !this.enabled || !this.haveListener || this.context?.state !== 'running' || document.hidden) return false;
    const range = 1200;
    if (Math.hypot(at.x - this.listener.x, at.y - this.listener.y, at.z - this.listener.z) > range) return false;
    const now = this.context.currentTime;
    for (let i = this.events.length - 1; i >= 0; i--) if (now >= this.events[i].voice.endTime) this.removeEvent(i);
    if (this.events.length >= this.limits.events) {
      const background = this.events.findIndex(event => event.kind !== 'crash' && event.kind !== 'trainhorn');
      if (background < 0) return false;
      this.removeEvent(background);
    }
    const emitter = new SpatialEmitter(this.context, this.mix, this.reflections, this.acoustics, 60, 4);
    emitter.update(at, this.listener, now, range, true, true);
    const voice = playRailHorn(this.context, emitter.input, kind, hold);
    // (position: the train's live point, which the events' update reads at its 10 Hz)
    this.events.push({ kind: 'trainhorn', voice, emitter, id: at, range, severity: 0, position: at, follow: false });
    return true;
  }

  // The crossing bells: one voice, at the nearest crossing whose lamps are flashing (railways.js crossings, `on`)
  // within 150 m of the listener; silent when there's none, the sound is off or the page is hidden
  crossingBells(crossings) {
    if (!this.ready || !this.context || !crossings?.length) return;
    const now = this.context.currentTime;
    if (now < (this.bellNext ?? 0)) return;
    this.bellNext = now + 0.1;
    const live = this.enabled && this.haveListener && this.context.state === 'running' && !document.hidden;
    let best = null, bd = 150;
    if (live) {
      for (const c of crossings) {
        if (!c.on) continue;
        const d = Math.hypot(c.x - this.listener.x, c.z - this.listener.z);
        if (d < bd) { bd = d; best = c; }
      }
    }
    const b = this.bell;
    if (!best) {
      if (b?.at) { b.voice.set(0, now); b.at = null; console.log('[rail] bell stops'); }
      return;
    }
    if (!this.bell) {
      const emitter = new SpatialEmitter(this.context, this.mix, this.reflections, this.acoustics, 6, 3.2);
      this.bell = { emitter, voice: createBellVoice(this.context, emitter.input), at: null, position: { x: 0, y: 0, z: 0, seed: 0.5 } };
    }
    const bell = this.bell, p = bell.position, fresh = !bell.at;
    if (bell.at !== best) console.log(`[rail] bell rings at the crossing (${best.x.toFixed(0)}, ${best.z.toFixed(0)}), ${bd.toFixed(0)} m away`);
    p.x = best.x; p.z = best.z; p.y = best.y;
    bell.emitter.update(p, this.listener, now, 150, fresh, fresh);
    bell.at = best;
    bell.voice.set(0.5, now);
  }

  // One sound where the player is: a paddle's splash or a car door (main.js)
  cue(kind, at, intensity = 1) {
    if (!this.ready || !this.enabled || this.context?.state !== 'running' || document.hidden) return;
    this.emit(kind, { id: kind, x: at.x, y: at.y + 0.3, z: at.z, seed: ++this.collisionSequence }, { intensity, priority: true });
  }

  // Lamp: a cyclist on the Border to Border Trail ringing to pass (traffic.js, b2b-riders.js): the player's own bell's
  // sound (audio-ride.js ringBell), from where they are, heard within about 35 m
  trailBell(at) {
    if (!this.ready || !this.enabled || !this.haveListener || this.context?.state !== 'running' || document.hidden) return;
    if (Math.hypot(at.x - this.listener.x, at.z - this.listener.z) > 35 || this.events.length >= this.limits.events) return;
    const now = this.context.currentTime, source = { id: 'trailbell', x: at.x, y: at.y + 1, z: at.z, seed: ++this.collisionSequence };
    const emitter = new SpatialEmitter(this.context, this.mix, this.reflections, this.acoustics, 2.5);
    emitter.update(source, this.listener, now, 35, true, true);
    ringBell(this.context, emitter.input, now);
    this.events.push({ kind: 'bell', voice: { endTime: now + 3, dispose() {} }, emitter, id: source.id, range: 35, severity: 0.3, position: { ...source }, follow: false });
  }

  honk(entity) {
    if (!this.ready || !this.enabled || this.context?.state !== 'running') return;
    const now = this.context.currentTime;
    // on the bicycle (the player's own, or a bicycle or scooter taken from the bike lane): its bell (audio-ride.js)
    if (entity?.type === 'cyclist' || (entity?.type === 'car' && entity.quiet)) {
      if (now - (this.lastBell ?? -Infinity) < 0.45) return;
      this.lastBell = now;
      ringBell(this.context, this.mix, now);
      return;
    }
    if (entity?.type !== 'car') return;
    // in a train's cab (controllers.js driveTrain): its air horn, one long blast at a time (trainHorn)
    if (entity.train) {
      if (now - (this.lastTrainHorn ?? -Infinity) < 1.7) return;
      if (this.trainHorn(entity.train.hornAt, 0, 'long')) this.lastTrainHorn = now;
      return;
    }
    if (now - this.lastHorn < 0.8) return;
    if (this.emit('horn', { id: entity, ...entity.position, heading: entity.heading, seed: 4 }, { intensity: 0.7, priority: true })) this.lastHorn = now;
  }

  // The player's tires sliding (handbrake, hard braking, a drifting tail): a rubbery squeal that rises with how hard
  // they slide and brightens with speed. `level` is the car's skid 0 to 1, `speed` its road speed in m/s.
  tireSkid(level, speed) {
    if (!this.ready || !this.context) return;
    const ctx = this.context, now = ctx.currentTime;
    let v = this.skidVoice;
    if (!v) {
      if (level < 0.05) return;
      const noise = ctx.createBufferSource();
      noise.buffer = this.resources.noise;
      noise.loop = true;
      const squeal = ctx.createBiquadFilter();
      squeal.type = 'bandpass'; squeal.frequency.value = 1100; squeal.Q.value = 9;
      const body = ctx.createBiquadFilter();
      body.type = 'bandpass'; body.frequency.value = 2300; body.Q.value = 5;
      const bodyGain = ctx.createGain(); bodyGain.gain.value = 0.5;
      // a slow wobble on the squeal's pitch, as rubber grips and lets go
      const lfo = ctx.createOscillator(); lfo.frequency.value = 11;
      const lfoDepth = ctx.createGain(); lfoDepth.gain.value = 90;
      lfo.connect(lfoDepth).connect(squeal.frequency);
      const gain = ctx.createGain(); gain.gain.value = 0;
      noise.connect(squeal).connect(gain);
      noise.connect(body).connect(bodyGain).connect(gain);
      gain.connect(this.mix);
      noise.start(now); lfo.start(now);
      v = this.skidVoice = { noise, lfo, squeal, body, gain, nodes: [noise, lfo, squeal, body, bodyGain, lfoDepth, gain] };
    }
    const on = this.enabled && this.context.state === 'running' ? level : 0;
    // silent and already told so: nothing to schedule (this is called every frame)
    if (on <= 0.02 && v.quiet) return;
    v.quiet = on <= 0.02;
    const loud = Math.min(1, speed / 10);
    smooth(v.gain.gain,on > 0.02 ? 0.55 * Math.min(1, on * 1.4) * (0.35 + 0.65 * loud) : 0, now, on > 0.02 ? 0.05 : 0.12);
    smooth(v.squeal.frequency, 850 + Math.min(speed, 35) * 28 + on * 250, now, 0.08);
    smooth(v.body.frequency, 1800 + Math.min(speed, 35) * 40, now, 0.08);
  }

  // The player's own car, each frame (main.js; null when they aren't driving one): its nitrous (below), and the pops
  // from its exhaust on the overrun (controllers.js overrun counts them in `pops`), each a crackle from its tail, and
  // a motorbike's front landing from a wheelie
  ownCar(car) {
    const nos = car?.nos, speed = car ? Math.abs(car.speed) : 0;
    // (the counts are only ever heard rising on the one car: out of it, or into another or a car made over as another
    // (controllers.js restyleCar), they're taken in as they stand, with no pop, thud or sigh for them)
    if (!car) { this.nitrous(0, 0, 0, this.lastVented); return; }
    if (car !== this.ownCarSeen || nos !== this.ownNosSeen) {
      this.ownCarSeen = car; this.ownNosSeen = nos;
      this.lastPops = car.pops || 0; this.lastThumps = car.thumps || 0; this.lastVented = nos?.vented || 0;
    }
    this.nitrous(nos?.on || 0, speed, nos?.filling ? 1 : 0, nos?.vented || 0);
    const pops = car.pops || 0;
    if (pops > this.lastPops && this.ready && this.enabled && this.haveListener
      && this.context?.state === 'running' && !document.hidden) {
      const back = (car.boxL || 2.2) + 0.1;
      // (`back`: the events' update keeps it at the car's tail as the car goes on, at 150 mph as at 30)
      this.emit('pop', { id: car, x: car.position.x - Math.sin(car.heading) * back, y: car.position.y + 0.4,
        z: car.position.z - Math.cos(car.heading) * back, back, seed: ++this.collisionSequence },
      { intensity: 0.7 + Math.random() * 0.3, rowdy: car.popRowdy, priority: true });
    }
    this.lastPops = pops;
    // a motorbike's front coming down from a wheelie (controllers.js wheelie counts them in `thumps`)
    const thumps = car.thumps || 0;
    if (thumps > this.lastThumps && this.ready && this.enabled && this.haveListener
      && this.context?.state === 'running' && !document.hidden) {
      this.emit('thud', { id: car, x: car.position.x, y: car.position.y + 0.3, z: car.position.z, seed: ++this.collisionSequence },
        { intensity: 0.35, priority: true });
    }
    this.lastThumps = thumps;
  }

  // A car's nitrous, open (`on` 0..1, controllers.js updateCar): the gas's hiss through the lines, under a deeper,
  // heavier note from the engine as it takes the extra charge; and the bottle filling under a gas station's canopy
  // (`filling`), a soft hiss of gas under pressure, then a short sigh of vapour as it's full (`vented` counts them).
  // Made the first time it's used
  nitrous(on, speed, filling = 0, vented = 0) {
    if (!this.ready || !this.context) return;
    const ctx = this.context, now = ctx.currentTime;
    const ventedNow = vented > (this.lastVented ?? vented);
    this.lastVented = vented;
    let v = this.nosVoice;
    if (!v) {
      if (on < 0.02 && !filling) return;
      const noise = ctx.createBufferSource();
      noise.buffer = this.resources.noise;
      noise.loop = true;
      const hissHigh = ctx.createBiquadFilter();
      hissHigh.type = 'highpass'; hissHigh.frequency.value = 2600; hissHigh.Q.value = 0.5;
      const hissBand = ctx.createBiquadFilter();
      hissBand.type = 'peaking'; hissBand.frequency.value = 5200; hissBand.Q.value = 0.8; hissBand.gain.value = 6;
      const hiss = ctx.createGain(); hiss.gain.value = 0;
      const low = ctx.createBiquadFilter();
      low.type = 'lowpass'; low.frequency.value = 95; low.Q.value = 1.4;
      const rumble = ctx.createGain(); rumble.gain.value = 0;
      noise.connect(hissHigh).connect(hissBand).connect(hiss).connect(this.mix);
      noise.connect(low).connect(rumble).connect(this.mix);
      // the fill: a narrower, softer hiss, a little lower, and a slow flutter in it as the valve meters the gas
      const fillBand = ctx.createBiquadFilter();
      fillBand.type = 'bandpass'; fillBand.frequency.value = 3400; fillBand.Q.value = 1.6;
      const fill = ctx.createGain(); fill.gain.value = 0;
      noise.connect(fillBand).connect(fill).connect(this.mix);
      noise.start(now);
      v = this.nosVoice = { noise, hiss, rumble, low, fill, fillBand, nodes: [noise, hissHigh, hissBand, hiss, low, rumble, fillBand, fill] };
    }
    const live = this.enabled && this.context.state === 'running' && !document.hidden;
    const level = live ? on : 0, fillLevel = live ? filling : 0;
    if (ventedNow && live) {
      // the sigh as it's full: the fill's hiss opening up brighter and louder for a moment, then falling away
      v.fill.gain.cancelScheduledValues(now);
      v.fill.gain.setTargetAtTime(0.09, now, 0.012);
      v.fill.gain.setTargetAtTime(0, now + 0.06, 0.09);
      v.fillBand.frequency.cancelScheduledValues(now);
      v.fillBand.frequency.setTargetAtTime(5200, now, 0.015);
      v.fillBand.frequency.setTargetAtTime(2600, now + 0.06, 0.12);
      v.venting = now + 0.45;
    }
    const venting = now < (v.venting || 0);
    if (level <= 0.02 && fillLevel <= 0 && !venting && v.quiet) return;
    v.quiet = level <= 0.02 && fillLevel <= 0 && !venting;
    if (!venting) {
      smooth(v.fill.gain, fillLevel * (0.032 + 0.006 * Math.sin(now * 19)), now, fillLevel ? 0.08 : 0.06);
      smooth(v.fillBand.frequency, 3400, now, 0.1);
    }
    smooth(v.hiss.gain, level * 0.07, now, level > 0.02 ? 0.06 : 0.18);
    smooth(v.rumble.gain, level * (1.1 + Math.min(1, speed / 40) * 0.6), now, level > 0.02 ? 0.1 : 0.25);
    smooth(v.low.frequency, 80 + Math.min(speed, 60) * 0.9, now, 0.2);
  }

  // The road under the player's own wheels and the bicycle's gear changes (audio-ride.js): brick's drumming, gravel's
  // crunch, a boardwalk's planks, a wet road's hiss (from `surface` and `roadWet`, controllers.js feelRoad), and a
  // derailleur's click at each of the bicycle's shifts (`shifts`, updateCyclist). Made the first time there's any to hear
  ride(entity, mode) {
    if (!this.ready || !this.context) return;
    const now = this.context.currentTime;
    const on = this.enabled && this.context.state === 'running' && !document.hidden;
    const rolling = on && entity && (mode === 'car' || mode === 'cyclist') && !entity.airborne && !entity.machine;
    const surface = rolling ? entity.surface || 0 : 0, wet = rolling ? entity.roadWet || 0 : 0;
    if (!this.rideVoice && (surface || wet > 0)) this.rideVoice = createRideVoice(this.context, this.resources.noise, this.mix);
    this.rideVoice?.update(surface, rolling ? Math.abs(entity.speed) : 0, wet, mode === 'cyclist' || Boolean(entity?.bike), now);
    const shifts = mode === 'cyclist' ? entity.shifts || 0 : null;
    if (shifts !== null && this.lastShifts != null && shifts !== this.lastShifts && on) {
      (this.rideVoice ??= createRideVoice(this.context, this.resources.noise, this.mix)).click(now);
    }
    this.lastShifts = shifts;
  }

  // The roar of water from broken hydrants (hydrant-spray.js): one voice each where it gushes, at its pressure
  gush(list) {
    if (!this.ready || !this.context) return;
    const ctx = this.context, now = ctx.currentTime;
    this.gushVoices ??= [];
    for (let i = 0; i < Math.max(list.length, this.gushVoices.length); i++) {
      const g = list[i];
      let v = this.gushVoices[i];
      if (!v && g) {
        const noise = ctx.createBufferSource();
        noise.buffer = this.resources.noise;
        noise.loop = true;
        noise.playbackRate.value = 0.85 + i * 0.07;
        const band = ctx.createBiquadFilter();
        band.type = 'bandpass'; band.frequency.value = 1300; band.Q.value = 0.45;
        const low = ctx.createBiquadFilter();
        low.type = 'lowpass'; low.frequency.value = 260; low.Q.value = 0.6;
        const lowGain = ctx.createGain(); lowGain.gain.value = 1.4;
        const gain = ctx.createGain(); gain.gain.value = 0;
        const panner = ctx.createPanner();
        panner.panningModel = PANNING; panner.distanceModel = 'inverse';
        panner.refDistance = 6; panner.rolloffFactor = 1.1; panner.maxDistance = 400;
        noise.connect(band).connect(gain);
        noise.connect(low).connect(lowGain).connect(gain);
        gain.connect(panner).connect(this.mix);
        noise.start(now, i * 0.37);
        v = this.gushVoices[i] = { noise, gain, panner, nodes: [noise, band, low, lowGain, gain, panner] };
      }
      if (!v) continue;
      if (g) {
        smooth(v.panner.positionX, g.x, now, 0.05); smooth(v.panner.positionY, g.y, now, 0.05); smooth(v.panner.positionZ, g.z, now, 0.05);
        smooth(v.gain.gain, this.enabled ? 0.5 * g.level : 0, now, 0.25);
      } else {
        smooth(v.gain.gain, 0, now, 0.3);
        if (!v.stopping) {
          v.stopping = true;
          v.noise.stop(now + 2);
          v.noise.onended = () => { for (const node of v.nodes) node.disconnect(); };
          this.gushVoices[i] = null;
        }
      }
    }
    while (this.gushVoices.length && !this.gushVoices[this.gushVoices.length - 1]) this.gushVoices.pop();
  }

  // The Cube turning on its pivot (the-cube.js): a low grinding rumble from its bearing, louder and a little higher the
  // faster it turns, with the scrape catching once a turn or so. `spin` is its turn rate in radians a second.
  cubeGrind(spin, at) {
    if (!this.ready || !this.context) return;
    const ctx = this.context, now = ctx.currentTime;
    let v = this.grindVoice;
    const rate = Math.abs(spin);
    if (!v) {
      if (rate < 0.04) return;
      const noise = ctx.createBufferSource();
      noise.buffer = this.resources.noise;
      noise.loop = true;
      noise.playbackRate.value = 0.6;
      const low = ctx.createBiquadFilter();
      low.type = 'lowpass'; low.frequency.value = 110; low.Q.value = 1.6;
      const scrape = ctx.createBiquadFilter();
      scrape.type = 'bandpass'; scrape.frequency.value = 380; scrape.Q.value = 4;
      const scrapeGain = ctx.createGain(); scrapeGain.gain.value = 0.18;
      // the bearing's grit: a slow, uneven swell in the rumble
      const lfo = ctx.createOscillator(); lfo.type = 'triangle'; lfo.frequency.value = 0.5;
      const lfoDepth = ctx.createGain(); lfoDepth.gain.value = 0.35;
      const swell = ctx.createGain(); swell.gain.value = 0.65;
      lfo.connect(lfoDepth).connect(swell.gain);
      const gain = ctx.createGain(); gain.gain.value = 0;
      const panner = ctx.createPanner();
      panner.panningModel = PANNING; panner.distanceModel = 'inverse';
      panner.refDistance = 3; panner.rolloffFactor = 1.4; panner.maxDistance = 120;
      noise.connect(low).connect(swell);
      noise.connect(scrape).connect(scrapeGain).connect(swell);
      swell.connect(gain).connect(panner).connect(this.mix);
      noise.start(now); lfo.start(now);
      v = this.grindVoice = { noise, lfo, low, scrape, gain, panner, nodes: [noise, low, scrape, scrapeGain, lfo, lfoDepth, swell, gain, panner] };
    }
    const on = this.enabled && ctx.state === 'running' && !document.hidden ? Math.min(1, rate / 1.6) : 0;
    smooth(v.panner.positionX, at.x, now, 0.05); smooth(v.panner.positionY, at.y, now, 0.05); smooth(v.panner.positionZ, at.z, now, 0.05);
    smooth(v.gain.gain, on > 0.02 ? 0.9 * Math.sqrt(on) : 0, now, 0.2);
    smooth(v.low.frequency, 80 + on * 90, now, 0.2);
    smooth(v.scrape.frequency, 300 + on * 260, now, 0.2);
    smooth(v.lfo.frequency, 0.3 + rate * 0.5, now, 0.2);
  }

  update(dt, elapsed, camera, night = false) {
    // not playing yet, or stopped by the system: asked again about once a second, since a controller's buttons reach
    // the page as no event the gesture handlers hear (it's cheap while the browser still waits for a click or key)
    if (this.ready && this.enabled && !document.hidden && this.context?.state !== 'running' && (this.unlockWait = (this.unlockWait ?? 0) - dt) <= 0) {
      this.unlockWait = 1;
      this.unlock();
    }
    if (!this.ready || !this.enabled || this.context?.state !== 'running' || document.hidden) return;
    this.accumulator += dt;
    if (this.accumulator < 0.1) return;
    dt = Math.min(this.accumulator, 0.25);
    this.accumulator %= 0.1;
    const now = this.context.currentTime;
    const position = camera.position;
    // a teleport or a far camera cut: everything playing fades out over a few ms (cut off at full level it clicks), and
    // the voices go on the next update, when it's silent; the new place's voices then fade in
    if (this.jumping) this.reset();
    else if (this.haveListener && Math.hypot(position.x - this.listener.x, position.y - this.listener.y, position.z - this.listener.z) > 60) {
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setTargetAtTime(0, now, 0.005);
      this.jumping = true;
      return;
    }
    this.listener.x = position.x; this.listener.y = position.y; this.listener.z = position.z;
    camera.updateMatrixWorld();
    const m = camera.matrixWorld.elements;
    const listener = this.context.listener;
    if (listener.positionX) {
      const values = [position.x, position.y, position.z, -m[8], -m[9], -m[10], m[4], m[5], m[6]];
      const params = [listener.positionX, listener.positionY, listener.positionZ, listener.forwardX, listener.forwardY,
        listener.forwardZ, listener.upX, listener.upY, listener.upZ];
      for (let i = 0; i < params.length; i++) {
        if (this.haveListener) smooth(params[i], values[i], now, 0.025);
        else params[i].setValueAtTime(values[i], now);
      }
    } else {
      listener.setPosition(position.x, position.y, position.z);
      listener.setOrientation(-m[8], -m[9], -m[10], m[4], m[5], m[6]);
    }
    this.haveListener = true;
    this.acoustics.update(this.listener, now);
    const enclosure = this.acoustics.enclosure;
    smooth(this.reflections.gain, 0.02 + enclosure * 0.22, now, 0.4);
    smooth(this.reflectionFilter.frequency, 2400 + enclosure * 3400, now, 0.4);
    smooth(this.master.gain, 0.65, now, 0.12);
    const sources = this.sources.collect(this.listener, elapsed);
    for (let i = this.events.length - 1; i >= 0; i--) {
      const event = this.events[i];
      if (now >= event.voice.endTime) {
        this.removeEvent(i);
      } else {
        const pair = event.position.conversation;
        if (pair && (pair.a.conversation !== pair || pair.b.conversation !== pair)) {
          event.voice.dispose();
          event.follow = false; // Fade at the old position if the meeting ended or a pedestrian was recycled.
        }
        const source = event.follow && (sources.motors.find(s => s.id === event.id) || sources.people.find(s => s.id === event.id));
        if (source) Object.assign(event.position, source);
        else if (event.kind === 'pop' && event.position.back && event.id?.position) {
          // the pops follow the pipes they came from
          const car = event.id, back = event.position.back;
          event.position.x = car.position.x - Math.sin(car.heading) * back;
          event.position.y = car.position.y + 0.4;
          event.position.z = car.position.z - Math.cos(car.heading) * back;
        } else if (event.kind === 'horn' && event.id.edge) {
          // Collision horns can belong to traffic outside the nearest motor voices.
          event.position.x = event.id.x;
          event.position.z = event.id.z;
          event.position.heading = event.id.yaw + event.id.yawOffset;
        }
        event.emitter.update(event.position, this.listener, now, event.range);
      }
    }
    // the quarter hours from Burton Tower (burton-bells.js)
    (this.bells ??= new BurtonBells()).update(this);
    this.updatePool(this.motors, sources.motors, this.limits.motors, now, dt);
    this.updatePool(this.sirens, sources.sirens, this.limits.sirens, now, dt, true);
    for (const source of sources.people) {
      const state = this.state(source, now);
      // a shout when a car comes at them (the pedestrian marks when; heard once)
      if (state.shout === undefined) state.shout = source.shout;
      else if (source.shout !== state.shout) {
        state.shout = source.shout;
        this.emit('shout', source, { intensity: 0.9, seed: source.seed + source.shout, voiceSeed: source.seed, priority: true });
      }
      const moved = Math.hypot(source.x - state.x, source.z - state.z);
      if (source.grounded && moved < 3 && Number.isFinite(state.phase)) {
        for (let foot = 0; foot < 2; foot++) {
          // The rig plants each foot when its phase wraps, including different stride lengths and running gaits.
          const offset = foot * 0.5;
          const planted = (source.phase + offset) % 1 < (state.phase + offset) % 1;
          if ((planted && source.speed > 0.2) || (!state.grounded && foot === 0)) {
            const position = this.footPosition;
            position.x = foot ? source.rightX : source.leftX;
            position.y = foot ? source.rightY : source.leftY;
            position.z = foot ? source.rightZ : source.leftZ;
            position.seed = source.seed;
            this.emit('footstep', position, { intensity: source.speed > 3 ? 0.65 : 0.4,
              seed: source.seed + state.stepSequence++, speed: source.speed });
          }
        }
      }
      state.phase = source.phase; state.grounded = source.grounded;
      state.x = source.x; state.z = source.z;
    }
    this.updateConversations(sources.people, now);
    for (const source of sources.signals) {
      const state = this.state(source, now);
      if (state.walk !== source.walk) {
        if (state.walk !== undefined) {
          for (let i = this.events.length - 1; i >= 0; i--) {
            const event = this.events[i];
            if (event.kind !== 'signal' || event.id !== source.id) continue;
            this.removeEvent(i);
          }
        }
        state.walk = source.walk;
        state.signal = now;
      }
      if (now + 0.12 >= state.signal) {
        const when = Math.max(now, state.signal);
        this.emit('signal', source, { walk: source.walk, intensity: 0.28, when });
        state.signal = when + (source.walk ? 0.5 : 1);
      }
    }
    for (const source of sources.motors) {
      if (source.player || source.kind === 'helicopter' || source.kind === 'cyclist') continue;
      const state = this.state(source, now);
      // a driver who sees the player about to hit it sounds its horn as it reacts
      if (source.warning && !state.warning && now - state.warned > 2) {
        if (this.emit('horn', source, { intensity: 0.8, priority: true })) state.warned = this.lastHorn = now;
      }
      state.warning = source.warning;
      state.stopped = source.blocked ? state.stopped + dt : 0;
      // Ann Arbor drivers wait: a short tap only after a long hold-up, not New York's leaning on the horn
      if (state.stopped > 12 && now > state.horn && now - this.lastHorn > 15) {
        if (this.emit('horn', source, { intensity: 0.35 })) {
          state.horn = now + 60 + state.variation * 40;
          this.lastHorn = now;
        }
      }
    }
    // (the wind by the height over the ground there: the town's hills reach 100 m over its river)
    Object.assign(this.windParams, { speed: Math.min(sources.motion, 50), altitude: Math.max(0, position.y - groundHeight(position.x, position.z)), traffic: sources.traffic * (this.muffle ?? 1), night: night ? 1 : 0, enclosure });
    this.wind.update(this.windParams, now);
  }

  dispose() {
    this.disposed = true;
    for (const unsubscribe of this.collisionUnsubscribes) unsubscribe();
    document.removeEventListener('pointerdown', this.onGesture);
    document.removeEventListener('pointerup', this.onGesture);
    document.removeEventListener('touchend', this.onGesture);
    document.removeEventListener('keydown', this.onGesture);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.reset();
    this.wind?.dispose(true);
    for (const node of [this.mix, this.compressor, this.master, this.reflections, this.reverb, this.reflectionFilter]) node?.disconnect();
    if (this.context) {
      this.context.onstatechange = null;
      this.context.close().catch(() => {});
    }
  }
}

export { CityAudioSystem };
