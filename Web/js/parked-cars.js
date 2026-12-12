import * as THREE from 'three/webgpu';
import { log } from '../lamp-game.js';
import { carDamage, isDamageableCar, parkingCarId } from './car-state.js';
import { curbCuts } from './yards.js';
import { PARKING_LOTS } from './city-config.js';
import { GEO } from './city-geodata.js';
import { BODY_SPECS, buildCarGeometry, buildCarProxyGeometry, buildSteerableWheelGeo, createLoftedCarMaterial, createCarWheelMaterial, annArborCar, kindNow } from './cars.js';
import { MOTO_SPECS, buildMotoGeometry, createMotoMaterial } from './motorcycles.js';
import { groundHeight, groundTilt } from './terrain.js';
import { curbStalls } from './curb-parking.js';
import { vehicleContact, resolveVehicleContact } from './vehicle-physics.js';
import { TIER } from './device-tier.js';
import { decoOf, createCarDecor } from './holidays.js';
import { rackOf, bikeHexOf, createCarBikes } from './car-bikes.js';
import { cargoOf, cargoHexOf, createCarCargo } from './car-cargo.js';
import { OTHER_TUMBLE_DV, createTumble, kickTumble, pushTumble, stepTumble, poseOf, tumbleMatrix } from './car-tumble.js';

// Parked cars: about two in five stalls of a small surface parking lot and one in four of a big one (in the stalls parking-stripes.js paints: rows
// off the lot's longest edge, back to back every 18 m), and the curb lanes of the main streets downtown, around campus
// and in Kerrytown where the street is wide enough beside its traffic lanes. Each is a solid box to the player, a body
// of its own weight that a car hitting it shoves along and spins (handbrake on, so it slides to a stop: step()), drawn with the traffic's car models, in full near the camera and as the light stand-in further off,
// re-sorted a few times a second around wherever the camera is. Streamed (a phone, a Mac with less memory:
// device-tier.js), only the cars within STREAM_R of the camera are made, in cells filled in and let go as it moves, their
// boxes handed to the player's colliders then (`onColliders`); the cars the player takes or leaves are remembered by
// where they stood.

const STALL_W = 2.7, MODULE = 18;
const NEAR = 55, FAR = Math.round(320 * (TIER.farCut || 1));
const CELL = 250, STREAM_R = 550, LET_GO = 750;
const LAWN_Y = LIFT.lawn + 0.004; // Lamp: the driveways' height (city-grid.js, LAWN_Y + 0.004)
import { LIFT } from './ground-lifts.js';

const MASS = { muscle: 1600, supercar: 1500, roadster: 1050, coupe: 1450, gt: 1800, sedan: 1600, suv: 2100, minivan: 2000, pickup: 2400, van: 2700, sports: 1450, evsedan: 1850, evhatch: 2100, wedgetruck: 3100, evsuv: 2700, evpickup: 3000 };
// (Lamp: three electric sedans, two electric hatchbacks and the odd wedge truck in every 40)
const RARE = ['muscle', 'roadster', 'muscle', 'roadster', 'supercar', 'gt'];
const KINDS = ['sedan', 'evsedan', 'suv', 'sedan', 'suv', 'minivan', 'evhatch', 'pickup', 'sedan', 'suv', 'van', 'sedan', 'suv', 'pickup', 'sports',
  'sedan', 'suv', 'evsedan', 'coupe', 'suv', 'minivan', 'suv', 'pickup', 'sedan', 'evhatch', 'van', 'sedan', 'suv', 'pickup', 'sedan',
  'evsedan', 'suv', 'sedan', 'evsuv', 'wedgetruck', 'sedan', 'suv', 'minivan', 'evpickup', 'sedan'];
// a car's body, or a two-wheeler's (a bike the player rode, left standing where they got off it)
const specOf = (kind) => BODY_SPECS[kind] || MOTO_SPECS[kind];
const hash = (x, z, k = 0) => { const v = Math.sin(x * 12.9898 + z * 78.233 + k * 37.719) * 43758.5453; return v - Math.floor(v); };

function inside(ring, x, z) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) c = !c;
  }
  return c;
}
const inLot = (rings, x, z) => inside(rings[0], x, z) && !rings.slice(1).some((h) => inside(h, x, z));

// The lot's frame, as parking-stripes.js draws its stalls: its longest edge's start, along it, and into the lot
function lotFrame(ring) {
  let best = 0, ox = 0, oz = 0, ax = 1, az = 0, cx = 0, cz = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    cx += p.x; cz += p.z;
    const L = Math.hypot(q.x - p.x, q.z - p.z);
    if (L > best) { best = L; ox = p.x; oz = p.z; ax = (q.x - p.x) / L; az = (q.z - p.z) / L; }
  }
  cx /= ring.length; cz /= ring.length;
  const s = (cx - ox) * -az + (cz - oz) * ax >= 0 ? 1 : -1;
  return { ox, oz, ax, az, nx: -az * s, nz: ax * s };
}

function lotCars(out) {
  // a stall is taken once, where lots mapped over each other share it
  const used = new Set();
  // and none stands on a light pole (the lots' post-top lamps: GEO.streetlights, which street-details.js puts up)
  const poles = new Map(), L = GEO.streetlights || [];
  for (let i = 0; i + 3 < L.length; i += 4) {
    const k = Math.floor(L[i] / 10) * 100000 + Math.floor(L[i + 1] / 10);
    if (!poles.has(k)) poles.set(k, []);
    poles.get(k).push(L[i], L[i + 1]);
  }
  const onPole = (x, z, f) => {
    const gx = Math.floor(x / 10), gz = Math.floor(z / 10);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const c = poles.get((gx + i) * 100000 + gz + j);
      if (c) for (let k = 0; k < c.length; k += 2) {
        const dx = c[k] - x, dz = c[k + 1] - z;
        if (Math.abs(dx * f.ax + dz * f.az) < 1.05 + 0.35 && Math.abs(dx * f.nx + dz * f.nz) < 2.5 + 0.35) return true;
      }
    }
    return false;
  };
  for (const rings of PARKING_LOTS) {
    const ring = rings[0];
    if (ring.length < 3) continue;
    const f = lotFrame(ring);
    // about two in five stalls of a small lot are taken, and one in four of a big one (a mall's, a stadium's)
    let area = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) area += ring[j].x * ring[i].z - ring[i].x * ring[j].z;
    area = Math.abs(area) / 2;
    const fill = area > 20000 ? 0.25 : area > 6000 ? 0.32 : 0.42;
    let uMax = 0, vMax = 0, uMin = 0;
    for (const p of ring) {
      const u = (p.x - f.ox) * f.ax + (p.z - f.oz) * f.az, v = (p.x - f.ox) * f.nx + (p.z - f.oz) * f.nz;
      uMin = Math.min(uMin, u); uMax = Math.max(uMax, u); vMax = Math.max(vMax, v);
    }
    for (let m = 0; m * MODULE < vMax; m++) {
      // a row facing in off each module's start, and one backed onto the next module's
      for (const [vc, facing] of [[m * MODULE + 2.9, -1], [m * MODULE + 15.25, 1]]) {
        for (let u = Math.floor(uMin / STALL_W) * STALL_W + STALL_W / 2; u < uMax; u += STALL_W) {
          const x = f.ox + f.ax * u + f.nx * vc, z = f.oz + f.az * u + f.nz * vc;
          if (hash(x, z, 1) > fill) continue;
          const key = `${Math.round(x / 2.2)},${Math.round(z / 2.2)}`;
          if (used.has(key)) continue;
          let ok = true;
          for (const [du, dv] of [[-1.05, -2.5], [1.05, -2.5], [1.05, 2.5], [-1.05, 2.5]]) {
            if (!inLot(rings, x + f.ax * du + f.nx * dv, z + f.az * du + f.nz * dv)) { ok = false; break; }
          }
          if (!ok || onPole(x, z, f)) continue;
          // most pull in nose first, some back in
          used.add(key);
          const way = hash(x, z, 2) < 0.8 ? facing : -facing;
          out.push({ x, z, yaw: Math.atan2(f.nx * way, f.nz * way), y: LAWN_Y });
        }
      }
    }
  }
}

// Whether (x, z) is within `r` of a curb cut (a driveway's or an alley's mouth)
function curbCutTest() {
  const cutGrid = new Map();
  const C = curbCuts();
  for (let i = 0; i < C.length; i += 5) {
    const k = `${Math.floor(C[i] / 20)},${Math.floor(C[i + 1] / 20)}`;
    if (!cutGrid.has(k)) cutGrid.set(k, []);
    cutGrid.get(k).push(C[i], C[i + 1]);
  }
  return (x, z, r = 4.5) => {
    const gx = Math.floor(x / 20), gz = Math.floor(z / 20);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const c = cutGrid.get(`${gx + i},${gz + j}`);
      if (c) for (let k = 0; k < c.length; k += 2) if (Math.hypot(c[k] - x, c[k + 1] - z) < r) return true;
    }
    return false;
  };
}

function streetCars(out, nearCut = curbCutTest()) {
  // about seven in ten of the stalls marked along the parking lanes (curb-parking.js), facing the way traffic goes;
  // on a residential street's unmarked curb about half, most driveways having room for the household's cars
  for (const st of curbStalls()) {
    if (hash(st.x, st.z, 3) > (st.marked === false ? 0.5 : 0.72) || nearCut(st.x, st.z)) continue;
    const yaw = st.side > 0 ? Math.atan2(st.tx, st.tz) : Math.atan2(-st.tx, -st.tz);
    out.push({ x: st.x, z: st.z, yaw, y: 0, street: true });
  }
}

// Lamp: a car in the driveway of about two in five homes with a garage (GEO.garageDoors, the wall a driveway meets),
// nose in a metre short of the door, and a second beside it at a double door now and then. Ann Arbor plugs in: about
// two in five are electric, and most of those are charging from a box on the wall beside the door, the cable run to
// the port on its side nearest it (`charge`: the box's place and facing, the port's place on the car)
const EVS = ['evsedan', 'evhatch', 'evsedan', 'evsuv', 'evhatch', 'evsedan', 'evpickup', 'wedgetruck'];
function drivewayCars(out) {
  const D = GEO.garageDoors || [], C = curbCuts();
  const cutGrid = new Map();
  for (let i = 0; i < C.length; i += 5) {
    const k = Math.floor(C[i] / 40) * 100000 + Math.floor(C[i + 1] / 40);
    if (!cutGrid.has(k)) cutGrid.set(k, []);
    cutGrid.get(k).push(C[i], C[i + 1]);
  }
  const nearestCut = (x, z) => {
    let best = null, bd = 45;
    const gx = Math.floor(x / 40), gz = Math.floor(z / 40);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const c = cutGrid.get((gx + a) * 100000 + gz + b);
      if (c) for (let k = 0; k < c.length; k += 2) { const d = Math.hypot(c[k] - x, c[k + 1] - z); if (d < bd) { bd = d; best = [c[k], c[k + 1], d]; } }
    }
    return best;
  };
  for (let i = 0; i < D.length; i += 4) {
    const ax = D[i], az = D[i + 1], bx = D[i + 2], bz = D[i + 3];
    const mx = (ax + bx) / 2, mz = (az + bz) / 2;
    if (hash(mx, mz, 21) > 0.4) continue;
    const W = Math.hypot(bx - ax, bz - az);
    if (W < 2.2 || W > 9) continue;
    const ux = (bx - ax) / W, uz = (bz - az) / W;
    // out from the wall: toward the curb cut its driveway runs to, with room for a car before it
    const cut = nearestCut(mx, mz);
    if (!cut || cut[2] < 8) continue;
    let nx = -uz, nz = ux;
    if ((cut[0] - mx) * nx + (cut[1] - mz) * nz < 0) { nx = -nx; nz = -nz; }
    // (only a door that faces down its driveway to the street: one on a wall the drive runs along, or a house's side
    // where the map's driveway happens to touch it, isn't where a car pulls up)
    const tx = (cut[0] - mx) / cut[2], tz = (cut[1] - mz) / cut[2];
    if (tx * nx + tz * nz < 0.8) continue;
    const yaw = Math.atan2(-nx, -nz);
    const two = W > 4.6 && hash(mx, mz, 22) < 0.35;
    // the wall box at the door's end on one side or the other
    const end = hash(mx, mz, 23) < 0.5 ? -1 : 1;
    const ex = (end < 0 ? ax : bx) + ux * end * 0.45 + nx * 0.08, ez = (end < 0 ? az : bz) + uz * end * 0.45 + nz * 0.08;
    let charger = false;
    for (const o of two ? [-1, 1] : [0]) {
      // (and in about one driveway in fifty a rare one, kept in the garage for fine weekends)
      const kind = hash(mx + o, mz, 27) < 0.03 ? RARE[Math.floor(hash(mx + o, mz, 28) * RARE.length)] : hash(mx + o, mz, 24) < 0.4 ? EVS[Math.floor(hash(mx + o, mz, 25) * EVS.length)] : KINDS[Math.floor(hash(mx + o, mz, 26) * KINDS.length)];
      const spec = BODY_SPECS[kind];
      if (!spec) continue;
      const back = spec.zFront + 1.0, side = o * W / 4;
      const s = { x: mx + nx * back + ux * side, z: mz + nz * back + uz * side, yaw, y: 0, kind, driveway: true };
      // the one on the box's side plugged in (if it's electric, and most nights)
      if (EVS.includes(kind) && !charger && (o === 0 || o === end) && hash(mx + o, mz, 27) < 0.8) {
        charger = true;
        const hw = 0.92, pz = spec.zFront - 0.95;
        // the car heads -n: its side toward the box is along u * end
        s.charge = { x: ex, z: ez, yaw: Math.atan2(nx, nz),
          px: s.x - nx * pz + ux * end * hw, pz: s.z - nz * pz + uz * end * hw };
      }
      out.push(s);
    }
  }
}

// `keepOut(x, z)`: where none is parked (a parked trailer rig stands there, trailers.js); `rigs`: the spots of the
// pickups that tow the parked trailers, a pickup in each
// `blocked(x, z)`: whether a building stands there (main.js, from the player's colliders), asked of a driveway's car
// when its cell is made: the map's garage doors aren't all where a car can pull up, so one that would stand in a house
// isn't parked
function buildParkedCars(group, nearTrack = null, decks = [], keepOut = null, rigs = [], blocked = null) {
  let spots = [];
  lotCars(spots);
  streetCars(spots);
  drivewayCars(spots);
  if (keepOut) spots = spots.filter((s) => !keepOut(s.x, s.z));
  for (const s of rigs) spots.push(s);
  // and the stalls up in the parking structures (parking-structures.js), level on their decks
  for (const s of decks) spots.push(s);
  // none parked across a railroad track (its middle and both ends of the car kept 3 m clear of the rails' middle)
  if (nearTrack) spots = spots.filter((s) => {
    const sn = Math.sin(s.yaw), cs = Math.cos(s.yaw);
    return ![0, 2.2, -2.2].some((d) => nearTrack(s.x + sn * d, s.z + cs * d, 3.2));
  });
  const streamed = TIER.stream > 0;
  const colliders = [];
  const byKind = {};
  // (a parking structure's floors stand stall over stall: each floor's car is picked by its height too, so a stack of them
  // isn't one car repeated)
  const lift = (s) => (s.deck || (s.y || 0) > 2 ? Math.round(s.y || 0) * 7.31 : 0);
  // (one parked car in about 100 a rare one: a muscle coupe, a supercar, a roadster or a grand tourer)
  const kindAt = (s) => s.kind || (hash(s.x + lift(s), s.z, 41) < 0.01 ? RARE[Math.floor(hash(s.x, s.z, 42) * RARE.length)]
    : KINDS[Math.floor(hash(s.x + lift(s), s.z, 4) * KINDS.length)]);
  const euler = new THREE.Euler(), quat = new THREE.Quaternion(), wpos = new THREE.Vector3(), wscale = new THREE.Vector3();
  const matrixOf = (c, m = new THREE.Matrix4()) => m.makeRotationFromEuler(euler.set(-c.pitch, c.yaw, -c.roll, 'YXZ'))
    .setPosition(c.x, c.g + c.y, c.z);
  // the full model's wheels are drawn on their own, as the traffic's are: the sedan's wheel scaled to this kind's
  const wheelsOf = (c, out = null) => {
    const spec = BODY_SPECS[c.kind];
    const r = spec.wheelRadius, sc = r / 0.35, cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
    const fresh = !out;
    if (fresh) out = [];
    let i = 0;
    for (const side of [-1, 1]) {
      for (const wz of [spec.wheelZ, -spec.wheelZ]) {
        const x = c.x + side * spec.wheelX * cs + wz * sn, z = c.z - side * spec.wheelX * sn + wz * cs;
        // each wheel keeps the turn it was parked at (shoved sideways, it slides rather than rolls)
        c.spins ??= [];
        c.spins[i] ??= hash(x, z, 9) * 6;
        const m = fresh ? new THREE.Matrix4() : out[i];
        m.compose(wpos.set(x, (c.deck ? c.g : groundHeight(x, z)) + c.y + r, z), quat.setFromEuler(euler.set(c.spins[i], c.yaw, -c.roll, 'YXZ')),
          wscale.set(sc, sc, sc));
        if (fresh) out.push(m);
        i++;
      }
    }
    return out;
  };
  // One parked car: where it stands, how it's tilted on the ground and the box it is to the player
  const record = (s, kind, hex, style) => {
    const col = new THREE.Color(hex);
    const g = groundHeight(s.x, s.z);
    // one up on a parking structure's deck stands level on it, however the ground under it slopes
    const deck = s.deck || (s.y || 0) > 2;
    const [pitch, roll] = deck ? [0, 0] : groundTilt(s.x, s.z, s.yaw);
    // `home`: the spot it was parked in, which stays its own after a crash shoves it (taking it empties that spot)
    const car = { x: s.x, z: s.z, home: deck ? [s.x, s.z, s.y || 0] : [s.x, s.z], yaw: s.yaw, y: s.y || 0, street: s.street, kind, hex, deco: s.deco || 0, rack: s.rack || 0, bikeHex: s.bikeHex ?? 0x1f5fa8, bike: s.bike !== false, cargo: s.cargo || 0, cargoHex: s.cargoHex ?? 0xd9342b, cargoOn: s.cargoOn !== false, paint: [col.r, col.g, col.b], style, g, pitch, roll, deck, charge: s.charge, driveway: s.driveway };
    const spec = specOf(kind);
    const hz = (spec.zFront - spec.zRear) / 2, hx = spec.moto ? spec.halfWidth : 0.95, mid = (spec.zFront + spec.zRear) / 2;
    const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
    const cx = s.x + sn * mid, cz = s.z + cs * mid;
    const ex = Math.abs(cs) * hx + Math.abs(sn) * hz, ez = Math.abs(sn) * hx + Math.abs(cs) * hz;
    car.collider = { minX: cx - ex, maxX: cx + ex, minZ: cz - ez, maxZ: cz + ez, minY: g + car.y, maxY: g + car.y + 1.6,
      obb: { cx, cz, hx, hz, cs, sn }, parked: car };
    Object.assign(car, { mid, halfL: hz, halfW: hx, mass: MASS[kind] ?? spec.mass ?? 1600, vx: 0, vz: 0, w: 0 });
    car.mat = matrixOf(car);
    car.wheelMats = spec.moto ? null : wheelsOf(car); // (a bike's wheels are part of its model)
    carDamage.bind(car, s.carId || parkingCarId(s.x, s.z, s.y || 0), kind, forget);
    return car;
  };
  // (its middle, its nose and its tail, and a metre past each end: a car nosed into a wall stands in it)
  const inHouse = (s) => {
    const sn = Math.sin(s.yaw), cs = Math.cos(s.yaw);
    try { return [0, 2.4, -2.4, 3.2, -3.2].some((d) => blocked(s.x + sn * d, s.z + cs * d)); } catch { return false; }
  };
  // Lamp: a car in a lot or at the curb with a building over it (a lot's outline in the map that runs under the garages
  // or carports beside it): its middle and a little toward each end, not past them, as a lot's stalls run up to walls
  const underRoof = (s) => {
    if (s.deck || (s.y || 0) > 0.5) return false;
    const sn = Math.sin(s.yaw || 0), cs = Math.cos(s.yaw || 0);
    try { return [0, 1.6, -1.6].some((d) => blocked(s.x + sn * d, s.z + cs * d)); } catch { return false; }
  };
  const carOf = (s) => {
    const kind = kindAt(s);
    const look = annArborCar(kind, Math.floor(hash(s.x + lift(s), s.z, 5) * 1000));
    // (a Christmas tree or antlers in their weeks: holidays.js)
    // (and now and then a bike on a roof rack or a hitch rack: car-bikes.js)
    return record({ ...s, deco: decoOf(kind, hash(s.x + lift(s), s.z, 12), true), rack: s.deck ? 0 : rackOf(kind, hash(s.x + lift(s), s.z, 13), true),
      bikeHex: bikeHexOf(hash(s.x, s.z, 14)),
      // (or a kayak or a canoe on its roof, or lumber, a ladder or boxes on a pickup's bed: car-cargo.js)
      // (none on a pickup with a trailer hitched behind its tailgate: trailers.js)
      cargo: s.deck || s.rig ? 0 : cargoOf(kind, hash(s.x + lift(s), s.z, 15)), cargoHex: cargoHexOf(hash(s.x, s.z, 16)) }, kind, look.hex, look.style);
  };
  // streamed: the spots by cell, and the most cars of each kind there are ever within reach, for the meshes' room
  const cellKey = (x, z) => Math.floor(x / CELL) * 100000 + Math.floor(z / CELL);
  const spotIds = new Map();
  for (const s of spots) if (isDamageableCar(kindAt(s))) {
    const id = parkingCarId(s.x, s.z, s.y || 0), n = (spotIds.get(id) || 0) + 1;
    spotIds.set(id, n);
    s.carId = n === 1 ? id : `${id}:${n}`;
  }
  spots = spots.filter((s) => carDamage.sourceAvailable(s.carId));
  const spotCells = new Map();
  const most = {};
  if (streamed) {
    const counts = new Map();
    for (const s of spots) {
      const k = cellKey(s.x, s.z);
      let list = spotCells.get(k);
      if (!list) { spotCells.set(k, (list = [])); counts.set(k, {}); }
      list.push(s);
      const kind = kindAt(s), c = counts.get(k);
      c[kind] = (c[kind] || 0) + 1;
    }
    const reach = Math.ceil(LET_GO / CELL) + 1;
    for (const k of counts.keys()) {
      const cx = Math.floor(k / 100000 + 0.5), cz = k - cx * 100000;
      const sum = {};
      for (let ix = -reach; ix <= reach; ix++) for (let iz = -reach; iz <= reach; iz++) {
        const c = counts.get((cx + ix) * 100000 + cz + iz);
        if (c) for (const kind in c) sum[kind] = (sum[kind] || 0) + c[kind];
      }
      for (const kind in sum) most[kind] = Math.max(most[kind] || 0, sum[kind]);
    }
    for (const kind of Object.keys(most)) byKind[kind] = [];
  } else {
    for (const s of spots) {
      const car = carOf(s);
      colliders.push(car.collider);
      (byKind[car.kind] ||= []).push(car);
    }
  }


  // per kind: the full model near the camera and the stand-in further off, with room for every car of the kind and a
  // few more (the cars the player leaves where they took another, made for a kind as it's first left); streamed, room
  // for two neighborhoods, since in split screen the cells round each player are made
  const SPARE = 12;
  const setFor = (kind, cars = []) => {
    const spec = specOf(kind);
    // traffic's material; each car's state turns its lamps off (put)
    const mat = spec.moto ? createMotoMaterial() : createLoftedCarMaterial(spec, null);
    const capacity = (streamed ? (most[kind] || 0) * 2 : cars.length) + SPARE;
    const make = (geo, shadow = true) => {
      geo.setAttribute('paintColor', new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3));
      geo.setAttribute('carState', new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4));
      const m = new THREE.InstancedMesh(geo, mat, capacity);
      m.count = 0;
      m.frustumCulled = false;
      m.castShadow = shadow;
      m.receiveShadow = true;
      m.userData.terrain = 'set';
      group.add(m);
      return m;
    };
    return { kind, capacity, cars, left: [], moto: !!spec.moto,
      near: make(spec.moto ? buildMotoGeometry(spec, true) : buildCarGeometry(spec, false), true),
      far: make(spec.moto ? buildMotoGeometry(spec, false) : buildCarProxyGeometry(spec), false) };
  };
  const sets = Object.entries(byKind).map(([kind, cars]) => setFor(kind, cars));
  // the traffic's own wheel material (traffic.js), each wheel in its car's style (wheel design, blackout trim): the
  // same wheels as the stand-in's further off, and no shader of their own
  const wheelMat = createCarWheelMaterial({ instanced: true });
  const wheelRoom = Math.max(1, (streamed ? Math.min(1600, spots.length * 2) : spots.length * 2) + SPARE * 4);
  const wheelStyles = new THREE.InstancedBufferAttribute(new Float32Array(wheelRoom), 1);
  const wheelMesh = (side) => {
    const geo = buildSteerableWheelGeo(BODY_SPECS.sedan, side);
    geo.setAttribute('wheelStyle', wheelStyles);
    const m = new THREE.InstancedMesh(geo, wheelMat, wheelRoom);
    m.count = 0;
    m.frustumCulled = false;
    m.castShadow = false;
    group.add(m);
    return m;
  };
  const wheelL = wheelMesh(-1), wheelR = wheelMesh(1);
  const decor = createCarDecor(group, 120), DECOR_FAR = 200;
  const carBikes = createCarBikes(group, 60);
  const carCargo = createCarCargo(group, 40);
  let onCargo = null;
  // the colliders round a point (controllers.js nearColliders), for the cars beside one rolling: else every car's looked at
  let near = null;
  const beside = [];
  // the driveways' wall chargers, each with its green light, and the cables run from them to the cars plugged in
  // (a cable 8 lengths of cord hanging between them, drawn while the car is where it was parked)
  const CHARGE_FAR = 160, CORD = 8, CHARGERS = 80;
  const chargerMesh = (geo, mat, n) => {
    const m = new THREE.InstancedMesh(geo, mat, n);
    m.count = 0; m.frustumCulled = false; m.castShadow = false;
    group.add(m);
    return m;
  };
  const boxes = chargerMesh(new THREE.BoxGeometry(0.26, 0.36, 0.12).translate(0, 0, 0.06),
    new THREE.MeshStandardNodeMaterial({ color: 0x2a2d31, roughness: 0.5, metalness: 0.2 }), CHARGERS);
  const lamps = chargerMesh(new THREE.BoxGeometry(0.12, 0.025, 0.02).translate(0, 0.1, 0.125),
    new THREE.MeshBasicNodeMaterial({ color: 0x3dff7a }), CHARGERS);
  const cords = chargerMesh(new THREE.CylinderGeometry(0.014, 0.014, 1, 5).rotateX(Math.PI / 2).translate(0, 0, 0.5),
    new THREE.MeshStandardNodeMaterial({ color: 0x141414, roughness: 0.6 }), CHARGERS * CORD);
  const cm4 = new THREE.Matrix4(), cv = new THREE.Vector3(), cq = new THREE.Quaternion(), cs3 = new THREE.Vector3(), cA = new THREE.Vector3(), cB = new THREE.Vector3();
  const zAxis = new THREE.Vector3(0, 0, 1);
  function drawCharge(c) {
    const ch = c.charge, n = boxes.count;
    if (n >= CHARGERS) return;
    const gy = groundHeight(ch.x, ch.z) + 1.15;
    cm4.makeRotationY(ch.yaw).setPosition(ch.x, gy, ch.z);
    boxes.setMatrixAt(n, cm4); lamps.setMatrixAt(n, cm4);
    boxes.count++; lamps.count++;
    if (c.gone || Math.hypot(c.x - c.home[0], c.z - c.home[1]) > 0.05) return;
    // from under the box to the port, sagging to just off the ground between
    const ox = ch.x + Math.sin(ch.yaw) * 0.12, oz = ch.z + Math.cos(ch.yaw) * 0.12, oy = gy - 0.18;
    const g0 = groundHeight(ch.px, ch.pz), py = c.g + 0.85;
    const sag = Math.max(0, (oy + py) / 2 - (Math.min(g0, gy - 1.15) + 0.12));
    const at = (t, v) => v.set(ox + (ch.px - ox) * t, oy + (py - oy) * t - 4 * t * (1 - t) * sag, oz + (ch.pz - oz) * t);
    for (let k = 0; k < CORD; k++) {
      at(k / CORD, cA); at((k + 1) / CORD, cB);
      cv.subVectors(cB, cA);
      const L = cv.length();
      cq.setFromUnitVectors(zAxis, cv.normalize());
      cm4.compose(cA, cq, cs3.set(1, 1, L));
      cords.setMatrixAt(cords.count++, cm4);
    }
  }
  group.name = 'ParkedCars';
  group.userData.terrain = 'set';

  const put = (mesh, i, set, k) => {
    const n = mesh.count++;
    const c = set.cars[k];
    c.slot = mesh; c.n = n;
    mesh.setMatrixAt(n, c.mat);
    mesh.geometry.attributes.paintColor.array.set(c.paint, n * 3);
    const st = mesh.geometry.attributes.carState.array;
    // -1: engine off, lamps dark (a bike's tail lamp just unlit: its material reads the brake as a brightness); a
    // wreck knocked out of traffic (`lit`) keeps the lamps it was driving with
    st[n * 4] = set.moto || c.lit ? 0 : -1; st[n * 4 + 1] = 0; st[n * 4 + 2] = 0; st[n * 4 + 3] = c.style;
  };
  // streamed: the cells within reach made, those well out of it let go; each set's cars are then its cells' and the ones
  // left by the player. `onColliders(added, removed)` hands the boxes to the player's colliders.
  const builtCells = new Map();
  const goneAt = new Set();
  // (a spot up on a parking structure's floor is that floor's: `y` its height, as `home` keeps it)
  const spotKey = (x, z, y = null) => `${Math.round(x * 2)},${Math.round(z * 2)}${y == null ? '' : `,${Math.round(y)}`}`;
  let onColliders = null;
  // `at`: the cameras' [x, z] (two in split screen); a cell is near or far by the nearer of them
  function streamCells(at) {
    let changed = false;
    const cellDist = (k) => {
      const cx = Math.floor(k / 100000 + 0.5), cz = k - cx * 100000;
      let d = Infinity;
      for (const [px, pz] of at) d = Math.min(d, Math.hypot(Math.max(cx * CELL - px, 0, px - (cx + 1) * CELL), Math.max(cz * CELL - pz, 0, pz - (cz + 1) * CELL)));
      return d;
    };
    for (const [k, cars] of builtCells) {
      if (cellDist(k) < LET_GO) continue;
      for (const c of cars) {
        // Keep a moved contract target at its actual position as a relocated car.
        // This retains one body, not the parking cell; its ID reserves its source.
        if (!c.gone && !carDamage.dead(c) && carDamage.isWatched(c) && Math.hypot(c.x - c.home[0], c.z - c.home[1]) > 0.05) {
          const set = sets.find((s) => s.kind === c.kind);
          if (set && !set.left.includes(c)) set.left.push(c);
          carDamage.claim(c.carId, 'parked', c);
          continue;
        }
        c.unloaded = true;
        carDamage.unbind(c);
        rolling.delete(c);
      }
      builtCells.delete(k);
      changed = true;
    }
    for (const [k, list] of spotCells) {
      if (builtCells.has(k) || cellDist(k) > STREAM_R) continue;
      const cars = [];
      for (const s of list) {
        if (!carDamage.sourceAvailable(s.carId)) continue;
        if (goneAt.has(spotKey(s.x, s.z)) || goneAt.has(spotKey(s.x, s.z, s.y || 0))) continue;
        if (blocked && (s.driveway ? inHouse(s) : underRoof(s))) continue;
        cars.push(carOf(s));
      }
      builtCells.set(k, cars);
      changed = true;
    }
    if (!changed) return;
    for (const set of sets) set.cars = [...set.left];
    for (const cars of builtCells.values()) {
      for (const c of cars) {
        const set = sets.find((t) => t.kind === c.kind);
        if (set && set.cars.length < set.capacity) set.cars.push(c);
      }
    }
    // only the cars that are drawn are solid: what's handed on is what changed in that list
    const before = new Set(colliders);
    colliders.length = 0;
    for (const set of sets) for (const c of set.cars) colliders.push(c.collider);
    const now = new Set(colliders), added = [], removed = new Set();
    for (const c of colliders) if (!before.has(c)) added.push(c);
    for (const c of before) if (!now.has(c)) removed.add(c);
    if (added.length || removed.size) onColliders?.(added, removed);
  }

  // upload only the first `n` items of an attribute (as traffic.js does)
  function flagRange(attr, n) {
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, n * attr.itemSize);
    attr.needsUpdate = true;
  }

  // `camera2`: the second player's in split screen, whose half shows the cars near them too
  let lastX = Infinity, lastZ = Infinity, last2X = Infinity, last2Z = Infinity;
  // Lamp: made all at once (not streamed), the cars are made before the buildings are solid to ask: the first time
  // they can be asked, the ones standing in a house's garage or under a building (a lot's outline running under the
  // garages beside it) are taken away, as the streamed cells leave them out when they're made
  let roofsCleared = streamed || !blocked;
  function clearRoofs() {
    try { blocked(0, 0); } catch { return; }
    roofsCleared = true;
    let n = 0;
    for (const set of sets) for (const c of set.cars) {
      if (c.gone || set.left.includes(c)) continue;
      const s = { x: c.home[0], z: c.home[1], y: c.home[2] ?? c.y, yaw: c.yaw, deck: c.deck };
      if (!(c.driveway ? inHouse(s) : underRoof(s))) continue;
      c.gone = true;
      c.collider.maxY = -Infinity;
      n++;
    }
    if (n) log(`[parked] ${n} cars that stood in a building taken away`);
  }

  function update(camera, camera2 = null) {
    if (!roofsCleared) clearRoofs();
    const px = camera.position.x, pz = camera.position.z;
    const qx = camera2 ? camera2.position.x : Infinity, qz = camera2 ? camera2.position.z : Infinity;
    const moved2 = camera2 ? !(Math.hypot(qx - last2X, qz - last2Z) < 12) : last2X !== Infinity;
    if (Math.hypot(px - lastX, pz - lastZ) < 12 && !moved2) return;
    lastX = px; lastZ = pz; last2X = qx; last2Z = qz;
    const at = camera2 ? [[px, pz], [qx, qz]] : [[px, pz]];
    if (streamed) streamCells(at);
    const far2 = FAR * FAR, near2 = NEAR * NEAR;
    wheelL.count = 0; wheelR.count = 0;
    decor.begin();
    carBikes.begin();
    carCargo.begin();
    boxes.count = lamps.count = cords.count = 0;
    for (const set of sets) {
      set.near.count = 0; set.far.count = 0;
      for (let k = 0; k < set.cars.length; k++) {
        const c = set.cars[k];
        c.slot = null; c.wn = -1; c.set = set; c.k = k;
        // (the box stays on the wall when the car's taken)
        if (c.charge && Math.min((c.charge.x - px) ** 2 + (c.charge.z - pz) ** 2, (c.charge.x - qx) ** 2 + (c.charge.z - qz) ** 2) < CHARGE_FAR * CHARGE_FAR) drawCharge(c);
        if (c.gone || carDamage.dead(c)) continue;
        const d2 = camera2 ? Math.min((c.x - px) ** 2 + (c.z - pz) ** 2, (c.x - qx) ** 2 + (c.z - qz) ** 2) : (c.x - px) ** 2 + (c.z - pz) ** 2;
        if (d2 > far2) continue;
        put(d2 < near2 ? set.near : set.far, 0, set, k);
        if (c.deco && d2 < DECOR_FAR * DECOR_FAR) decor.add(c.kind, c.deco, c.mat);
        if (c.rack && d2 < near2) carBikes.add(c.kind, c.rack, c.bikeHex, c.mat, c.bike);
        if (c.cargo && !c.rack && !c.deco && d2 < near2) carCargo.add(c.kind, c.cargo, c.cargoHex, c.mat, c.cargoOn);
        if (d2 < near2 && c.wheelMats && wheelL.count + 2 <= wheelL.instanceMatrix.count) {
          const w = c.wheelMats;
          c.wn = wheelL.count;
          wheelStyles.array[c.wn] = wheelStyles.array[c.wn + 1] = c.style;
          wheelL.setMatrixAt(wheelL.count++, w[0]); wheelL.setMatrixAt(wheelL.count++, w[1]);
          wheelR.setMatrixAt(wheelR.count++, w[2]); wheelR.setMatrixAt(wheelR.count++, w[3]);
        }
      }
      for (const m of [set.near, set.far]) {
        // an empty one isn't set up for a draw at all (most are, where few cars are within reach)
        // and only the cars drawn are sent again, none for an empty one
        m.visible = m.count > 0;
        if (!m.count) continue;
        flagRange(m.instanceMatrix, m.count);
        flagRange(m.geometry.attributes.paintColor, m.count);
        flagRange(m.geometry.attributes.carState, m.count);
      }
    }
    decor.end();
    carBikes.end();
    carCargo.end();
    for (const m of [boxes, lamps, cords]) { m.visible = m.count > 0; if (m.count) m.instanceMatrix.needsUpdate = true; }
    wheelL.visible = wheelR.visible = wheelL.count > 0;
    if (wheelL.count) {
      flagRange(wheelL.instanceMatrix, wheelL.count);
      flagRange(wheelR.instanceMatrix, wheelR.count);
      flagRange(wheelStyles, wheelL.count);
    }
  }

  // The parked car nearest (x, z) within `reach` metres, or null
  // the nearest car within reach; `weigh(car)` scales how near each one counts (the player prefers the one they face)
  // `y`: the height of whoever's reaching, so only a car on their own floor of a parking structure is found, not the one
  // in the same stall a floor or more above or below
  function nearest(x, z, reach, weigh = null, y = null) {
    let best = null, bestD = reach * reach, bestS = Infinity;
    for (const set of sets) {
      for (const c of set.cars) {
        if (c.gone || carDamage.dead(c)) continue;
        if (y != null && Math.abs(c.g + c.y - y) > 2.2) continue;
        const d = (c.x - x) ** 2 + (c.z - z) ** 2;
        if (!weigh) { if (d < bestD) { bestD = d; best = c; } continue; }
        const sc = d < reach * reach ? d * weigh(c) ** 2 : Infinity;
        if (sc < bestS) { bestS = sc; best = c; }
      }
    }
    return best;
  }

  function contractEligible(c, x, z, { minDistance = 60, maxDistance = 300 } = {}) {
    if (!c?.carId || c.gone || c.unloaded || !c.street || c.deck || Math.abs(c.y || 0) > 0.5 ||
        !carDamage.sourceAvailable(c.carId) || carDamage.maxHp(c) >= 1000 || !c.set) return false;
    const d = Math.hypot(c.x - x, c.z - z);
    return d >= minDistance && d <= maxDistance;
  }
  function contractCandidates(x, z, rules) {
    const candidates = [];
    for (const set of sets) for (const c of set.cars) if (contractEligible(c, x, z, rules)) candidates.push(c);
    return candidates.sort((a, b) => Math.hypot(a.x - x, a.z - z) - Math.hypot(b.x - x, b.z - z)).slice(0, 64);
  }

  // Cars shoved by a crash: each slides on its locked wheels (about 0.45 g: in park, not braked) and its spin dies down, knocks the parked cars
  // it runs into the same way, and is drawn where it is now. `wake` sets one going (its vx, vz and w already set);
  // `solid(car)` pushes it out of the buildings and posts around it. Says the boxes that moved, for the player's
  // colliders.
  const rolling = new Set(), moved = [];
  const bodyA = {}, bodyB = {}, hit = {};
  const readBody = (c, b) => {
    const o = c.collider.obb;
    b.x = o.cx; b.z = o.cz; b.sin = o.sn; b.cos = o.cs;
    b.halfW = c.halfW; b.halfL = c.halfL; b.mass = c.mass;
    b.vx = c.vx; b.vz = c.vz; b.angularVel = c.w;
  };
  // move the box's centre by (dx, dz) and turn it by dYaw, keeping the car's pose, box and drawing together
  function place(c, dx, dz, dYaw) {
    const o = c.collider.obb;
    o.cx += dx; o.cz += dz;
    c.yaw += dYaw;
    o.cs = Math.cos(c.yaw); o.sn = Math.sin(c.yaw);
    c.x = o.cx - o.sn * c.mid; c.z = o.cz - o.cs * c.mid;
    const ex = Math.abs(o.cs) * o.hx + Math.abs(o.sn) * o.hz, ez = Math.abs(o.sn) * o.hx + Math.abs(o.cs) * o.hz;
    const col = c.collider;
    col.minX = o.cx - ex; col.maxX = o.cx + ex; col.minZ = o.cz - ez; col.maxZ = o.cz + ez;
    c.dirty = true;
  }
  function wake(c) {
    if (!c.gone) rolling.add(c);
  }
  // A car left by take() kept out of what's saved for the next play (a wreck: main.js); and one let go altogether
  function unsave(c) {
    const i = history.findIndex((h) => h.drop && Math.abs(h.drop.x - c.home[0]) < 1e-3 && Math.abs(h.drop.z - c.home[1]) < 1e-3);
    if (i >= 0) history.splice(i, 1);
  }
  function forget(c) {
    c.gone = true;
    c.tumble = null;
    c.collider.maxY = -Infinity;
    rolling.delete(c);
    lastX = Infinity;
    if (carDamage.dead(c)) onColliders?.([], new Set([c.collider]));
  }
  // Its tree knocked off its roof (holidays.js): no longer drawn on it; answers its matrix as it was, or null
  function dropDeco(c) {
    if (c.deco !== 1) return null;
    c.deco = 0;
    lastX = Infinity;
    return c.mat.clone();
  }
  // Its bike knocked off its rack (car-bikes.js): no longer drawn on it, the rack left; answers its matrix, or null
  function dropBike(c) {
    if (!c.rack || !c.bike) return null;
    c.bike = false;
    lastX = Infinity;
    return c.mat.clone();
  }
  // Its cargo thrown off (car-cargo.js), going (vx, vy, vz): handed to `onCargo` as it was drawn; answers whether it was
  function spill(c, vx, vy, vz) {
    if (!c.cargo || !c.cargoOn || c.rack || c.deco || c.gone) return false;
    c.cargoOn = false;
    lastX = Infinity;
    onCargo?.(c.kind, c.cargo, c.cargoHex, c.mat.clone(), vx, vy, vz);
    return true;
  }
  // Hit hard (a change of speed `dv` along (nx, nz) at (hx, hz)), a car rides it out as a rigid body (car-tumble.js):
  // its tail or nose lifted, up on two wheels or over, then still where it comes to rest. Answers whether it does.
  // (`atY`: the height of the bumper that hit it)
  function tumble(c, nx, nz, dv, hx, hz, atY = null) {
    if (c.gone || c.deck || (c.tumble && !c.tumble.rested) || !BODY_SPECS[c.kind]) return false;
    // (one lying on its side or roof, hit again: knocked on from as it lies)
    if (c.tumble) { c.tumble.rested = false; c.tumble.still = 0; c.tumble.t = 0; c.tumble.v.set(c.vx, 0, c.vz); }
    else c.tumble = createTumble(c.kind, { x: c.x, y: c.g + c.y, z: c.z, yaw: c.yaw, pitch: c.pitch, roll: c.roll, vx: c.vx, vz: c.vz, w: c.w });
    c.tumble.shoved = true;
    c.neutral = false;
    spill(c, c.vx + nx * dv * 0.7, 1.5 + dv * 0.12, c.vz + nz * dv * 0.7);
    kickTumble(c.tumble, nx, nz, dv, hx, hz, atY);
    rolling.add(c);
    return true;
  }
  const tumblePose = {};
  function stepTumbling(c, dt, solid) {
    const T = c.tumble;
    // (no one's in it: come to rest on its side or roof, it lies there)
    const state = stepTumble(T, dt, groundHeight, null, false);
    const pose = poseOf(T, tumblePose);
    place(c, pose.x - c.x, pose.z - c.z, pose.yaw - c.yaw);
    c.vx = T.v.x; c.vz = T.v.z; c.w = T.w.y;
    // kept out of the buildings, walls and posts round it, the speed into them gone (and what it knocks over as it
    // goes, slowing it: controllers.js settleParked)
    if (solid) {
      const bx = c.x, bz = c.z, vx = c.vx, vz = c.vz;
      solid(c); place(c, 0, 0, 0);
      if (c.vx !== vx || c.vz !== vz) { T.v.x = c.vx; T.v.z = c.vz; }
      pushTumble(T, c.x - bx, c.z - bz);
    }
    // and the parked cars it comes down on or slides into, shoved and spun, or set tumbling themselves
    bump(c);
    c.vx = T.v.x; c.vz = T.v.z;
    if (state === 'resting') rolling.delete(c); // (still where it lies, drawn as it lies)
    else if (state !== 'moving') { c.tumble = null; c.dirty = true; }
  }
  // its wheels, turned with it
  const tumbleWheels = (c) => {
    const spec = BODY_SPECS[c.kind], r = spec.wheelRadius, sc = r / 0.35;
    let i = 0;
    for (const side of [-1, 1]) for (const wz of [spec.wheelZ, -spec.wheelZ]) {
      wpos.set(side * spec.wheelX, r, wz).applyMatrix4(c.mat);
      quat.setFromEuler(euler.set(c.spins?.[i] || 0, 0, 0)).premultiply(c.tumble.q);
      c.wheelMats[i++].compose(wpos, quat, wscale.set(sc, sc, sc));
    }
  };
  // The parked cars `c` (rolling, or tumbling: its body in `c.tumble`) runs into: the two pushed apart and the impulse
  // between them shared, the other set going; one tumbling goes on as its body says, the other taking all the push,
  // and one hit hard enough rides it out as a rigid body too (tumble)
  function bump(c) {
    const T = c.tumble;
    readBody(c, bodyA);
    const reach = c.halfL * 2 + 1;
    beside.length = 0;
    if (near) { for (const col of near(c.x, c.z, reach)) if (col.parked) beside.push(col.parked); }
    else for (const set of sets) for (const o of set.cars) beside.push(o);
    for (const o of beside) {
      if (o === c || o.gone || Math.abs(o.x - c.x) > reach || Math.abs(o.z - c.z) > reach) continue;
      // (one a tumbling car is over or under, not beside: a car flying over the row; or one on another floor of a
      // parking structure)
      if (Math.abs((T ? T.p.y - T.body.h : c.g + c.y) - (o.g + o.y)) > 1.2) continue;
      readBody(o, bodyB);
      if (!vehicleContact(bodyA, bodyB, hit)) continue;
      const share = T ? 0 : o.mass / (c.mass + o.mass);
      if (share) place(c, hit.nx * hit.depth * share, hit.nz * hit.depth * share, 0);
      place(o, -hit.nx * hit.depth * (1 - share), -hit.nz * hit.depth * (1 - share), 0);
      readBody(c, bodyA);
      readBody(o, bodyB);
      const bvx = o.vx, bvz = o.vz;
      const impact = resolveVehicleContact(bodyA, bodyB, hit);
      carDamage.hit({ a: c, b: o, speed: impact });
      if (impact > 0) {
        c.vx = bodyA.vx; c.vz = bodyA.vz; c.w = bodyA.angularVel;
        if (T) { T.v.x = bodyA.vx; T.v.z = bodyA.vz; }
        o.vx = bodyB.vx; o.vz = bodyB.vz; o.w = bodyB.angularVel;
        rolling.add(o);
        // (the change in its velocity, not only its speed: a car moving already, knocked sideways)
        const dv = Math.hypot(o.vx - bvx, o.vz - bvz);
        // (a wreck lying still is knocked on from as it lies)
        if (dv > OTHER_TUMBLE_DV && (!o.tumble || o.tumble.rested)) tumble(o, -hit.nx, -hit.nz, dv, hit.x, hit.z);
      }
      moved.push(o.collider);
    }
  }
  function step(dt, solid) {
    moved.length = 0;
    if (!rolling.size) return moved;
    for (const c of rolling) {
      if (c.gone) { rolling.delete(c); continue; }
      if (c.tumble) { stepTumbling(c, dt, solid); moved.push(c.collider); continue; }
      let downhill = 0;
      if (c.neutral) {
        // pushed by someone on foot (controllers.js pushParked): out of gear, rolling on its wheels along its length,
        // slowed by its tyres' rolling resistance (about 0.012 g) and the slope, which can keep it going downhill
        const sn = Math.sin(c.yaw), cs = Math.cos(c.yaw);
        downhill = -9.8 * (groundHeight(c.x + sn, c.z + cs) - groundHeight(c.x - sn, c.z - cs)) / 2;
        c.pushed -= dt; // (still being pushed: not let stand, however slowly it's getting going)
        let v = c.vx * sn + c.vz * cs + downhill * dt;
        v = Math.sign(v) * Math.max(0, Math.abs(v) - 0.12 * dt);
        c.vx = sn * v; c.vz = cs * v; c.w = 0;
        place(c, c.vx * dt, c.vz * dt, 0);
      } else {
        const sp = Math.hypot(c.vx, c.vz);
        const slow = Math.max(0, sp - 4.5 * dt) / (sp || 1);
        c.vx *= slow; c.vz *= slow;
        c.w = Math.sign(c.w) * Math.max(0, Math.abs(c.w) - 3.2 * dt) * Math.exp(-1.5 * dt);
        place(c, c.vx * dt, c.vz * dt, c.w * dt);
      }
      // the parked cars beside it
      bump(c);
      if (solid) { solid(c); place(c, 0, 0, 0); }
      moved.push(c.collider);
      if (Math.abs(c.vx) < 0.03 && Math.abs(c.vz) < 0.03 && Math.abs(c.w) < 0.03 && Math.abs(downhill) <= 0.12 && !(c.pushed > 0)) {
        c.vx = c.vz = c.w = 0;
        c.neutral = false;
        rolling.delete(c);
      }
    }
    // drawn where they are now, on the ground there
    for (const col of moved) {
      const c = col.parked;
      if (!c.dirty) continue;
      c.dirty = false;
      if (c.deck) {
        const at = c.g + c.y;
        c.g = groundHeight(c.x, c.z);
        c.y = at - c.g;
      } else {
        c.g = groundHeight(c.x, c.z);
        [c.pitch, c.roll] = groundTilt(c.x, c.z, c.yaw);
        // Lamp: shoved off its spot (one in a yard's lot stands on it, a little over the ground), down on the ground as
        // a car driving there is: pushed out into the street it hovered there at the lot's height
        if (c.y && Math.hypot(c.x - c.home[0], c.z - c.home[1]) > 1) c.y = 0;
      }
      col.minY = c.g + c.y; col.maxY = c.g + c.y + 1.6;
      if (!c.set) continue;
      matrixOf(c, c.mat);
      // its tree or antlers, bike or cargo drawn again with it, or its cable let go
      if (c.deco || c.charge || c.rack || (c.cargo && c.cargoOn)) lastX = Infinity;
      if (c.tumble) { tumbleMatrix(c.tumble, c.mat); c.dirty = true; }
      if (c.wheelMats) (c.tumble ? tumbleWheels(c) : wheelsOf(c, c.wheelMats));
      if (c.slot) {
        c.slot.setMatrixAt(c.n, c.mat);
        c.slot.instanceMatrix.needsUpdate = true;
      }
      if (c.wn >= 0) {
        const w = c.wheelMats;
        wheelL.setMatrixAt(c.wn, w[0]); wheelL.setMatrixAt(c.wn + 1, w[1]);
        wheelR.setMatrixAt(c.wn, w[2]); wheelR.setMatrixAt(c.wn + 1, w[3]);
        wheelL.instanceMatrix.needsUpdate = true;
        wheelR.instanceMatrix.needsUpdate = true;
      }
    }
    return moved;
  }

  // The player takes `car` and leaves their own (`drop`: { kind, hex, style, x, z, yaw, y }) parked where it stood (a
  // bike or scooter they rode, standing there, as solid and as takeable again as a car). Says
  // what the taken car looks like, and the box of the one left, for the player's colliders.
  const history = [];
  // (car null: only `drop` is left, when the player took a car out of traffic instead)
  function take(car, drop) {
    if (car?.gone || carDamage.dead(car) || (!car && !drop)) return null;
    if (drop && carDamage.dead(drop.carId)) drop = null;
    if (car) {
      car.gone = true;
      car.collider.maxY = -Infinity;
      goneAt.add(spotKey(car.home[0], car.home[1], car.home[2]));
      if (car.carId) carDamage.claim(car.carId, 'taken', car);
    }
    let left = null;
    if (drop && specOf(drop.kind)) {
      if (isDamageableCar(drop.kind) && !drop.carId) drop = { ...drop, carId: carDamage.allocate() };
      let set = sets.find((s) => s.kind === drop.kind);
      if (!set) sets.push(set = setFor(drop.kind));
      if (set.cars.length >= set.capacity) sets.push(set = setFor(drop.kind));
      if (set.cars.length < set.capacity) {
        left = record(drop, drop.kind, drop.hex, drop.style ?? 0);
        if (drop.lit) left.lit = true;
        set.cars.push(left);
        set.left.push(left);
        colliders.push(left.collider);
        if (left.carId) carDamage.claim(left.carId, 'parked', { ...drop, carId: left.carId });
      }
    }
    lastX = Infinity;
    history.push({ take: car ? [...car.home] : null, drop: drop ? { kind: drop.kind, hex: drop.hex, style: drop.style ?? 0, deco: drop.deco || 0, ...(drop.rack ? { rack: drop.rack, bikeHex: drop.bikeHex, bike: drop.bike !== false } : {}), ...(drop.cargo ? { cargo: drop.cargo, cargoHex: drop.cargoHex, cargoOn: drop.cargoOn !== false } : {}), x: drop.x, z: drop.z, yaw: drop.yaw, y: drop.y || 0 } : null });
    if (history.length > 40) history.shift();
    // (what's on its roof or bed goes with it, as drawn: car-cargo.js)
    const cargo = car && car.cargo && car.cargoOn && !car.rack && !car.deco ? { cargo: car.cargo, cargoHex: car.cargoHex } : {};
    return { look: car ? { carId: car.carId, kind: car.kind, hex: car.hex, style: car.style, deco: car.deco || 0, ...(car.rack ? { rack: car.rack, bikeHex: car.bikeHex, bike: car.bike } : {}), ...cargo } : null, collider: left?.collider ?? null };
  }

  // The cars taken and left in an earlier play, again
  function replay(list) {
    const added = [];
    for (const step of Array.isArray(list) ? list : []) {
      if (!step || typeof step !== 'object') continue;
      const [x, z, y] = Array.isArray(step.take) ? step.take : [];
      const floor = Number.isFinite(y) ? y : null;
      const car = Number.isFinite(x) && Number.isFinite(z) ? nearest(x, z, 0.6, null, floor == null ? null : groundHeight(x, z) + floor) : null;
      // streamed, a car taken where no cell is made yet stays gone once one is
      if (step.take && !car && streamed) {
        goneAt.add(spotKey(x, z, floor));
        // Migrate even an unloaded source into the durable ownership record.
        for (const s of spots) if (Math.hypot(s.x - x, s.z - z) < 0.6 && (floor == null || Math.abs((s.y || 0) - floor) < 0.6)) {
          if (s.carId) carDamage.claim(s.carId, 'taken', { ...s, kind: kindAt(s) });
        }
      }
      if (step.take && !car && !streamed) continue;
      if (step.drop?.kind) step.drop.kind = kindNow(step.drop.kind);
      const done = take(car, step.drop);
      // a car taken that isn't made yet stays in the list: on the step take() just wrote, or on its own when there was
      // nothing for take() to do (no car left behind, as when the player stepped off a road-work machine)
      if (done && !car && step.take) history[history.length - 1].take = step.take;
      else if (!done && step.take) {
        history.push({ take: step.take, drop: null });
        if (history.length > 40) history.shift();
      }
      if (done?.collider) added.push(done.collider);
    }
    return added;
  }

  // The cars that may stand where traffic drives: the ones the player left, and the ones a crash has set rolling
  function loose(out = []) {
    out.length = 0;
    for (const set of sets) for (const c of set.left) if (!c.gone) out.push(c);
    for (const c of rolling) if (!c.gone && !out.includes(c)) out.push(c);
    return out;
  }

  // A travel/time reset preserves this saved world's cars and their identities.
  function reset() {
    // Resetting travel/time is not a new world. Preserve cars and their identities.
    saveCarLocations();
    lastX = Infinity;
  }

  function saveCarLocations() {
    for (const set of sets) for (const c of set.left) {
      if (c.carId && !c.gone && !carDamage.dead(c)) carDamage.claim(c.carId, 'parked', c);
    }
  }
  function restoreCars() {
    const added = [];
    const present = new Set(sets.flatMap((s) => s.left.filter((c) => !c.gone).map((c) => c.carId)));
    for (const look of carDamage.parked()) {
      if (present.has(look.carId) || ![look.x, look.z, look.yaw].every(Number.isFinite)) continue;
      const result = take(null, look);
      if (result?.collider) added.push(result.collider);
    }
    return added;
  }

  console.info(`[parked] ${spots.length} parked cars, ${spots.filter((s) => s.street).length} on the streets`);
  return { group, colliders, update, step, wake, tumble, spill, dropDeco, dropBike, unsave, forget, saveCarLocations, restoreCars, contractCandidates, contractEligible, count: spots.length, nearest, take, replay, reset, loose, history,
    set onColliders(fn) { onColliders = fn; }, set onCargo(fn) { onCargo = fn; }, set near(fn) { near = fn; } };
}

// The curb stalls that hold a parked car, and the curb-cut test, for the curb carts to keep out of (curb-carts.js)
function curbParking() {
  const nearCut = curbCutTest(), spots = [];
  streetCars(spots, nearCut);
  return { spots, nearCut };
}

export { buildParkedCars, curbParking };
