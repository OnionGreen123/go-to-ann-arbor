import * as THREE from 'three/webgpu';
import { carDamage } from './car-state.js';
import { attribute, float, mix, smoothstep, positionGeometry, normalWorld, vec3 } from 'three/tsl';
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { asset, log } from '../lamp-game.js';
import { groundHeight, groundTilt, waterLevel, riverDepth, riverbedHeight } from './terrain.js';
import { inCascades } from './cascades.js';
import { PARKING_LOTS } from './city-config.js';
import { GEO } from './city-geodata.js';
import { curbParking, linkOf } from './curb-parking.js';
import { polygonContains } from './building-collision.js';

// Trucks with trailers: semis (a long-nosed sleeper tractor pulling a 53 ft box trailer, or a 48 ft flatbed with
// lumber on it) and pickups towing a boat on its trailer or an enclosed V-nose cargo trailer. In traffic (traffic.js:
// a few on the main roads and freeways), parked (semis backed up to the loading docks of the big stores and
// warehouses, data/truck-docks.json from Assets/Tools/build-truck-docks.py; pickups with their boats in the lots by the
// boat launches, boat-docks.json's slips, and with cargo trailers in a few big lots), and driven by the player
// (controllers.js): the trailer is a second body pinned at the hitch, its axle rolling where it's pulled or pushed and
// never sideways, so it cuts in on a turn and, backed up, swings the other way and folds unless it's steered.
//
// The models, each facing +z with x across: the tractor's origin is the ground under the middle of its length; a
// trailer's is the ground under its kingpin or coupler, the trailer reaching back from it along -z.

// ---------------------------------------------------------------------------------------------------------------------
// The rigs' measures (metres): where each hitches, how far its axle is behind the hitch (`axle`, which is all the
// pinned body needs), how tall it stands (`top`, its roof or load), its box against walls and cars (`mid`, the box's middle from the hitch; halfL, halfW), how far
// it folds at the hitch before the trailer's nose meets the tractor, and its weight
// ---------------------------------------------------------------------------------------------------------------------
const TRACTOR = {
  halfL: 3.5, halfW: 1.28, kingpin: -2.3, fifthY: 1.22, steerZ: 2.45, driveZ: [-1.85, -3.15], tyre: 0.52,
  wheelbase: 4.95, mass: 9000,
  // as traffic.js and vehicle-lights.js read a car's: the headlamps and the front
  headlight: [0.86, 1.22], zFront: 3.5, wheelRadius: 0.52
};
const TRAILERS = {
  van: { top: 4.1, axle: 12.4, axles: [-11.75, -13.05], front: 0.9, rear: -15.25, halfW: 1.3, tyre: 0.5, dual: true, mass: 14000, fold: 1.25, name: 'Semi' },
  flatbed: { top: 3.05, axle: 11.6, axles: [-10.95, -12.25], front: 0.9, rear: -13.73, halfW: 1.3, tyre: 0.5, dual: true, mass: 13000, fold: 1.25, name: 'Flatbed Semi' },
  boat: { top: 2.4, axle: 4.8, axles: [-4.8], front: 0, rear: -7.95, halfW: 1.22, tyre: 0.33, mass: 1700, fold: 1.3, name: 'Pickup and Boat' },
  // (the boat's trailer with its boat launched off it)
  boattrailer: { top: 1.3, axle: 4.8, axles: [-4.8], front: 0, rear: -7.1, halfW: 1.22, tyre: 0.33, mass: 500, fold: 1.3, name: 'Pickup and Boat Trailer' },
  cargo: { top: 2.55, axle: 3.95, axles: [-3.95], front: 0, rear: -5.72, halfW: 1.22, tyre: 0.34, mass: 1300, fold: 1.3, name: 'Pickup and Trailer' }
};
for (const t of Object.values(TRAILERS)) {
  t.mid = (t.front + t.rear) / 2;
  t.halfL = (t.front - t.rear) / 2;
}
// The boat on its trailer: its middle behind the hitch, its waterline over the ground, half its length and beam
const RUNABOUT = { mid: -4.75, waterline: 1.02, halfL: 3, halfW: 1.1 };
// The pickup's ball, behind its bumper (cars.js BODY_SPECS.pickup: zRear -2.94)
const PICKUP_HITCH = -3.22;
// A tow vehicle's hitch, from the middle of the vehicle (its position), along it
const hitchOf = (kind) => kind === 'semi' ? TRACTOR.kingpin : PICKUP_HITCH;

// The pinned trailer, one step: the hitch has moved to (hx, hz); the axle rolls straight along the trailer, never
// sideways, so the trailer turns to point at the hitch from where its axle now is. Forwards it trails in behind (cutting
// the corner of a turn); backwards the push swings it further off line the more it's off, the fold that a driver
// backing a trailer steers against. `t` holds { yaw, ax, az } (the trailer's heading and its axle's middle).
function towStep(t, hx, hz, L) {
  const dx = hx - t.ax, dz = hz - t.az, d = Math.hypot(dx, dz);
  if (d < 1e-6) return;
  t.yaw = Math.atan2(dx, dz);
  t.ax = hx - (dx / d) * L;
  t.az = hz - (dz / d) * L;
}
// ...and set straight behind a hitch at (hx, hz) heading `yaw`
function towStraight(t, hx, hz, yaw, L) {
  t.yaw = yaw;
  t.ax = hx - Math.sin(yaw) * L;
  t.az = hz - Math.cos(yaw) * L;
}
const wrap = (a) => a - Math.round(a / (Math.PI * 2)) * Math.PI * 2;

// ---------------------------------------------------------------------------------------------------------------------
// Models: boxes and cylinders, a colour each, merged per kind. `paint` marks the parts that take the rig's own colour
// (the instance's tint, or the player's); `shine` the chrome, glass and gloss
// ---------------------------------------------------------------------------------------------------------------------
const C = new THREE.Color();
function piece(geo, hex, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, opt = 0) {
  if (rx) geo.rotateX(rx);
  if (rz) geo.rotateZ(rz);
  if (ry) geo.rotateY(ry);
  geo.translate(x, y, z);
  geo.deleteAttribute('uv');
  if (geo.index) geo = geo.toNonIndexed();
  C.setHex(hex);
  const n = geo.attributes.position.count, a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { a[i * 3] = C.r; a[i * 3 + 1] = C.g; a[i * 3 + 2] = C.b; }
  geo.setAttribute('color', new THREE.BufferAttribute(a, 3));
  geo.setAttribute('shine', new THREE.BufferAttribute(new Float32Array(n).fill(opt & 1 ? 1 : opt & 4 ? 0.45 : 0), 1));
  geo.setAttribute('paint', new THREE.BufferAttribute(new Float32Array(n).fill(opt & 2 ? 1 : 0), 1));
  return geo;
}
const SHINE = 1, PAINT = 2, GLOSS = 4;
const box = (w, h, d, hex, x, y, z, rx, ry, rz, opt) => piece(new THREE.BoxGeometry(w, h, d), hex, x, y, z, rx, ry, rz, opt);
const cyl = (rt, rb, h, hex, x, y, z, seg = 10, rx, ry, rz, opt) => piece(new THREE.CylinderGeometry(rt, rb, h, seg), hex, x, y, z, rx, ry, rz, opt);
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _m = new THREE.Matrix4(), _u = new THREE.Vector3();
function rod(a, b, r, hex, opt = 0, seg = 6) {
  _a.set(...a); _b.set(...b);
  const len = _a.distanceTo(_b);
  const g = new THREE.CylinderGeometry(r, r, len, seg).rotateX(Math.PI / 2);
  _u.set(0, 1, 0);
  if (Math.abs(_b.clone().sub(_a).normalize().y) > 0.95) _u.set(0, 0, 1);
  _m.lookAt(_b, _a, _u).setPosition(_a.add(_b).multiplyScalar(0.5));
  g.applyMatrix4(_m);
  return piece(g, hex, 0, 0, 0, 0, 0, 0, opt);
}
// a fender arching over a wheel (axis x), open underneath
function fender(parts, x, y, z, r, w, hex, opt = 0, from = -0.2, to = Math.PI + 0.2) {
  const g = new THREE.CylinderGeometry(r, r, w, 12, 1, true, from, to - from);
  g.rotateZ(Math.PI / 2);
  parts.push(piece(g, hex, x, y, z, 0, 0, 0, opt));
}
const merge = (parts) => { const g = mergeGeometries(parts); g.computeBoundingSphere(); g.computeBoundingBox(); return g; };

const TYRE = 0x151516, RIM = 0xc4c7ca, DK = 0x26282a, CH = 0xdfe2e5, GL = 0x1b2329, STEEL = 0x55595d, GALV = 0x9a9ea2;
const RED = 0xb3141b, AMBER = 0xf09018, LAMP = 0xf3efe0;
// a tyre on the x axis, its wheel facing outward: tread, the wheel's face and hub
function tyreAt(parts, x, y, z, r, w, outward, rim = RIM) {
  parts.push(cyl(r, r, w, TYRE, x, y, z, 14, 0, 0, Math.PI / 2));
  const face = x + outward * (w / 2);
  parts.push(cyl(r * 0.62, r * 0.62, 0.04, rim, face, y, z, 14, 0, 0, Math.PI / 2, SHINE));
  parts.push(cyl(r * 0.22, r * 0.28, 0.1, 0x6a6d70, face + outward * 0.03, y, z, 8, 0, 0, Math.PI / 2, GLOSS));
}
// a wheel set for the player's rigs, about its axle: one tyre, or a pair of duals, on the side `side`
function wheelGeo(r, w, dual, side) {
  const parts = [];
  if (dual) { tyreAt(parts, -side * (w / 2 + 0.02), 0, 0, r, w, -side); tyreAt(parts, side * (w / 2 + 0.02), 0, 0, r, w, side); }
  else tyreAt(parts, 0, 0, 0, r, w, side);
  return merge(parts);
}

// A long-nosed sleeper tractor, the kind the freight lines run on I-94: a sloped hood over a tall chrome grille, a
// raked two-piece windshield, the sleeper behind the day cab with its roof fairing, chrome tanks and twin stacks, a
// fifth wheel over the tandem drive axles. About 7 m long and 4 m tall to its fairing.
function tractorGeo(withTyres = true) {
  const parts = [];
  const P = 0xffffff; // painted parts take the tint
  // frame, bumper, grille
  for (const x of [-0.48, 0.48]) parts.push(box(0.2, 0.32, 6.9, DK, x, 0.95, -0.15));
  parts.push(box(2.5, 0.4, 0.3, CH, 0, 0.72, 3.36, 0, 0, 0, SHINE));
  parts.push(box(2.2, 0.12, 0.25, DK, 0, 0.47, 3.3));
  parts.push(box(1.18, 1.1, 0.08, CH, 0, 1.58, 3.26, -0.06, 0, 0, SHINE));
  for (let i = 0; i < 9; i++) parts.push(box(1.02, 0.05, 0.06, 0x16181a, 0, 1.12 + i * 0.11, 3.3, -0.06));
  parts.push(box(0.28, 0.12, 0.04, CH, 0, 2.16, 3.28, 0, 0, 0, SHINE));
  // the hood, sloping to the grille, its fenders flared over the steer axle, the headlamps in them
  parts.push(box(1.36, 0.9, 2.15, P, 0, 1.72, 2.2, 0.07, 0, 0, PAINT | GLOSS));
  parts.push(box(1.24, 0.12, 2.05, P, 0, 2.2, 2.12, 0.07, 0, 0, PAINT | GLOSS));
  for (const sx of [-1, 1]) {
    fender(parts, sx * 0.98, 0.56, TRACTOR.steerZ, 0.66, 0.5, P, PAINT | GLOSS, -0.25, Math.PI * 0.85);
    parts.push(box(0.52, 0.62, 1.4, P, sx * 0.94, 1.18, 2.5, 0.08, 0, 0, PAINT | GLOSS));
    parts.push(box(0.36, 0.22, 0.1, LAMP, sx * TRACTOR.headlight[0], TRACTOR.headlight[1], 3.18, 0, 0, 0, SHINE));
    parts.push(box(0.12, 0.08, 0.06, AMBER, sx * 1.2, 1.2, 3.12));
    parts.push(box(0.1, 0.06, 0.06, AMBER, sx * 0.3, 2.28, 3.12));
  }
  // the cab: shell, raked windshield in two panes, the side glass, doors and their handles, steps, mirrors, visor
  parts.push(box(2.42, 2.1, 1.38, P, 0, 2.2, 0.58, 0, 0, 0, PAINT | GLOSS));
  parts.push(box(2.3, 0.4, 1.3, DK, 0, 1.25, 0.6));
  for (const sx of [-1, 1]) {
    parts.push(box(1.08, 0.82, 0.05, GL, sx * 0.57, 2.74, 1.29, -0.16, 0, 0, SHINE));
    parts.push(box(0.05, 0.7, 0.95, GL, sx * 1.215, 2.72, 0.6, 0, 0, 0, SHINE));
    parts.push(box(0.02, 1.45, 0.02, 0x101112, sx * 1.215, 2.05, 0.03));
    parts.push(box(0.03, 0.04, 0.24, CH, sx * 1.23, 2.25, 0.2, 0, 0, 0, SHINE));
    parts.push(rod([sx * 1.22, 1.6, 0.06], [sx * 1.22, 2.9, 0.06], 0.02, CH, SHINE));
    for (const y of [0.72, 1.08]) parts.push(box(0.36, 0.05, 0.42, CH, sx * 1.08, y, 0.62, 0, 0, 0, SHINE));
    parts.push(rod([sx * 1.21, 2.95, 1.12], [sx * 1.5, 2.85, 1.18], 0.02, DK));
    parts.push(rod([sx * 1.21, 2.25, 1.12], [sx * 1.5, 2.35, 1.18], 0.02, DK));
    parts.push(box(0.1, 0.62, 0.22, DK, sx * 1.52, 2.6, 1.18));
    parts.push(box(0.11, 0.18, 0.2, DK, sx * 1.05, 2.55, 2.0));
  }
  parts.push(box(0.05, 0.82, 0.07, DK, 0, 2.74, 1.3, -0.16));
  parts.push(box(2.3, 0.07, 0.32, DK, 0, 3.24, 1.3, 0.28));
  for (const x of [-0.6, -0.3, 0, 0.3, 0.6]) parts.push(box(0.12, 0.06, 0.06, AMBER, x, 3.3, 1.18));
  // the sleeper, and the fairing from the cab's roof up to the sleeper's, the side extenders along to the trailer
  parts.push(box(2.44, 2.82, 1.8, P, 0, 2.56, -1.0, 0, 0, 0, PAINT | GLOSS)); // (a touch wider than the cab, not sharing its sides)
  parts.push(box(2.36, 0.12, 1.5, P, 0, 3.55, 0.48, 0.42, 0, 0, PAINT | GLOSS));
  parts.push(box(2.3, 0.35, 1.0, P, 0, 3.42, 0.15, 0, 0, 0, PAINT | GLOSS));
  for (const sx of [-1, 1]) {
    parts.push(box(0.05, 2.5, 0.55, P, sx * 1.2, 2.7, -2.15, 0, sx * 0.12, 0, PAINT | GLOSS));
    parts.push(box(0.05, 0.4, 0.5, GL, sx * 1.215, 2.6, -0.55, 0, 0, 0, SHINE));
    // the chassis fairing over the tanks, the chrome fuel tank, the battery box
    parts.push(cyl(0.33, 0.33, 1.3, CH, sx * 1.0, 0.86, -0.55, 16, Math.PI / 2, 0, 0, SHINE));
    for (const z of [-1.18, 0.08]) parts.push(cyl(0.34, 0.34, 0.05, 0x9da1a5, sx * 1.0, 0.86, z, 16, Math.PI / 2, 0, 0, SHINE));
    parts.push(box(0.12, 0.55, 1.5, P, sx * 1.2, 0.9, -1.0, 0, 0, 0, PAINT | GLOSS));
    // the stacks behind the sleeper
    parts.push(rod([sx * 1.1, 1.3, -1.98], [sx * 1.1, 4.3, -1.98], 0.09, CH, SHINE, 10));
    parts.push(cyl(0.11, 0.11, 0.25, CH, sx * 1.1, 4.32, -1.98, 10, 0, 0, 0, SHINE));
    // quarter fenders and mud flaps over the drive tandem, the tail lamps
    parts.push(box(0.7, 0.05, 2.2, DK, sx * 0.93, 1.16, -2.5));
    parts.push(box(0.62, 0.7, 0.03, 0x0d0d0e, sx * 0.93, 0.76, -3.75));
    parts.push(box(0.16, 0.1, 0.05, RED, sx * 0.7, 1.0, -3.55, 0, 0, 0, SHINE));
  }
  // the deck plate behind the cab, the air and electric lines, the fifth wheel's plate and its jaws
  parts.push(box(1.3, 0.04, 0.6, 0x7b7f83, 0, 1.15, -2.0, 0, 0, 0, GLOSS));
  parts.push(rod([0.15, 1.4, -1.92], [0.2, 1.0, -2.3], 0.025, 0x2a5bd0));
  parts.push(rod([-0.15, 1.4, -1.92], [-0.2, 1.0, -2.3], 0.025, RED));
  parts.push(box(1.12, 0.12, 1.05, 0x2d2f31, 0, TRACTOR.fifthY - 0.06, TRACTOR.kingpin));
  parts.push(box(0.3, 0.13, 0.5, 0x111111, 0, TRACTOR.fifthY - 0.05, TRACTOR.kingpin - 0.35));
  parts.push(box(1.9, 0.12, 0.14, DK, 0, 0.6, -3.48));
  if (withTyres) {
    for (const sx of [-1, 1]) {
      tyreAt(parts, sx * 1.03, TRACTOR.tyre, TRACTOR.steerZ, TRACTOR.tyre, 0.3, sx);
      for (const z of TRACTOR.driveZ) { tyreAt(parts, sx * 0.74, TRACTOR.tyre, z, TRACTOR.tyre, 0.28, -sx); tyreAt(parts, sx * 1.06, TRACTOR.tyre, z, TRACTOR.tyre, 0.28, sx); }
    }
  }
  return merge(parts);
}
// the player's tractor's wheels: where each set goes (the steer pair turns)
const TRACTOR_WHEELS = [
  { x: -1.03, z: TRACTOR.steerZ, front: true, dual: false }, { x: 1.03, z: TRACTOR.steerZ, front: true, dual: false },
  ...TRACTOR.driveZ.flatMap((z) => [{ x: -0.9, z, dual: true }, { x: 0.9, z, dual: true }])
];

// the tandem of a semi trailer: the slider's rails, the axles, the duals, the mud flaps
function trailerTandem(parts, spec, withTyres, floorY) {
  const [a0, a1] = spec.axles;
  for (const x of [-0.5, 0.5]) parts.push(box(0.16, 0.3, a0 - a1 + 1.6, DK, x, floorY - 0.24, (a0 + a1) / 2));
  for (const z of spec.axles) {
    parts.push(rod([-0.9, spec.tyre, z], [0.9, spec.tyre, z], 0.07, DK));
    if (withTyres) for (const sx of [-1, 1]) { tyreAt(parts, sx * 0.72, spec.tyre, z, spec.tyre, 0.28, -sx); tyreAt(parts, sx * 1.02, spec.tyre, z, spec.tyre, 0.28, sx); }
  }
  for (const sx of [-1, 1]) parts.push(box(0.6, 0.62, 0.03, 0x0d0d0e, sx * 0.88, 0.6, a1 - 0.75));
}
// the landing gear, the ICC bumper, the lamps at the back, the kingpin plate
function trailerCommon(parts, spec, floorY) {
  for (const sx of [-1, 1]) {
    parts.push(box(0.13, floorY - 0.2, 0.13, 0x3a3c3e, sx * 0.62, (floorY + 0.2) / 2 + 0.02, -2.0));
    parts.push(box(0.3, 0.04, 0.3, 0x2a2c2e, sx * 0.62, 0.04, -2.0));
    parts.push(box(0.09, 0.62, 0.09, 0x6b6e71, sx * 0.88, floorY - 0.45, spec.rear + 0.45, 0.4));
    parts.push(box(0.2, 0.1, 0.05, RED, sx * 1.12, floorY - 0.1, spec.rear - 0.02, 0, 0, 0, SHINE));
    parts.push(box(0.08, 0.08, 0.05, AMBER, sx * 1.25, floorY - 0.12, spec.front - 0.2));
  }
  parts.push(rod([-0.62, floorY - 0.7, -2.0], [0.62, floorY - 0.7, -2.0], 0.03, 0x3a3c3e));
  parts.push(box(2.3, 0.14, 0.12, 0x6b6e71, 0, 0.58, spec.rear + 0.25));
  parts.push(box(1.6, 0.05, 1.4, 0x3a3c3e, 0, floorY - 0.1, 0));
}

// A 53 ft dry van: the box in the fleet's white (or its colour), the logistics posts down its sides, the top and
// bottom rails, the swing doors at the back with their lock rods and hinges, the side skirts between the landing gear
// and the tandem, marker lamps down the sides
function vanGeo(withTyres = true) {
  const s = TRAILERS.van, parts = [], P = 0xffffff, floorY = 1.28, top = 4.1, L = s.front - s.rear, zc = s.mid;
  parts.push(box(2.58, top - floorY, L, P, 0, (top + floorY) / 2, zc, 0, 0, 0, PAINT));
  // (the rails stand a centimetre proud of the box all round, roof and underside too: no face of theirs lies in one of
  // the box's, which flickered as the two fought over the same depth)
  parts.push(box(2.6, 0.14, L + 0.02, 0xc2c6ca, 0, top - 0.06, zc, 0, 0, 0, SHINE));
  parts.push(box(2.6, 0.18, L + 0.02, 0xb3b7bb, 0, floorY + 0.08, zc, 0, 0, 0, SHINE));
  for (const sx of [-1, 1]) {
    for (let z = s.front - 0.6; z > s.rear + 0.4; z -= 1.22) parts.push(box(0.03, top - floorY - 0.3, 0.07, 0xdadde0, sx * 1.3, (top + floorY) / 2, z, 0, 0, 0, GLOSS));
    parts.push(box(0.025, 0.72, 7.4, 0xcfd2d5, sx * 1.24, floorY - 0.42, -6.9));
    for (const z of [-3.5, -7.5, -11.0]) parts.push(box(0.04, 0.07, 0.07, AMBER, sx * 1.31, floorY + 0.3, z, 0, 0, 0, SHINE));
  }
  // the crossmembers under the floor
  parts.push(box(2.4, 0.2, L - 0.4, 0x2e3032, 0, floorY - 0.12, zc));
  // the doors: their seam, the four lock rods with their handles, the hinges, the frame
  parts.push(box(2.6, top - floorY - 0.2, 0.05, 0xe9ebed, 0, (top + floorY) / 2, s.rear - 0.035, 0, 0, 0, PAINT));
  parts.push(box(0.03, top - floorY - 0.2, 0.06, 0x8a8e92, 0, (top + floorY) / 2, s.rear - 0.05));
  for (const x of [-0.95, -0.35, 0.35, 0.95]) {
    parts.push(rod([x, floorY + 0.15, s.rear - 0.08], [x, top - 0.15, s.rear - 0.08], 0.022, CH, SHINE));
    parts.push(box(0.05, 0.3, 0.05, 0x8a8e92, x + 0.08, floorY + 1.2, s.rear - 0.09));
  }
  for (const sx of [-1, 1]) for (const y of [floorY + 0.4, (floorY + top) / 2, top - 0.4]) parts.push(box(0.14, 0.1, 0.06, 0x8a8e92, sx * 1.24, y, s.rear - 0.06));
  for (const x of [-0.9, 0, 0.9]) parts.push(box(0.1, 0.06, 0.05, RED, x, top - 0.08, s.rear - 0.04, 0, 0, 0, SHINE));
  trailerTandem(parts, s, withTyres, floorY);
  trailerCommon(parts, s, floorY);
  return merge(parts);
}

// A 48 ft flatbed hauling lumber to the yards: the deck of oak planks on steel I-beams, the rub rails with their
// stake pockets, a load of wrapped bundles of studs strapped down with yellow straps
function flatbedGeo(withTyres = true) {
  return merge([...flatbedParts(withTyres), ...lumberParts()]);
}
// the load: three stacks of bundles, two high, the wrap's white and printed bands, the straps over them
function lumberParts(floorY = 1.48) {
  const parts = [];
  const bundles = [[-1.6, 4.2], [-6.3, 4.2], [-11.0, 3.9]];
  for (const [z, len] of bundles) {
    for (const [y, h] of [[floorY + 0.12, 0.62], [floorY + 0.82, 0.62]]) {
      parts.push(box(2.36, 0.08, len, 0x5e5e5e, 0, y - 0.04, z));
      parts.push(box(2.34, h, len, 0xd9b98a, 0, y + h / 2, z));
      parts.push(box(2.36, h + 0.01, len * 0.5, 0xf1efe9, 0, y + h / 2, z));
      parts.push(box(2.38, 0.12, len * 0.5 + 0.04, 0x2a5b9a, 0, y + h * 0.6, z));
    }
    for (const dz of [-len / 2 + 0.5, 0, len / 2 - 0.5]) {
      const zz = z + dz, yt = floorY + 0.82 + 0.62 + 0.025;
      parts.push(box(2.42, 0.02, 0.06, 0xf0c419, 0, yt, zz));
      for (const sx of [-1, 1]) parts.push(box(0.01, 1.6, 0.06, 0xf0c419, sx * 1.21, floorY + 0.78, zz));
    }
  }
  return parts;
}
function flatbedParts(withTyres, ramp = false) {
  const s = TRAILERS.flatbed, parts = [], floorY = 1.48, L = s.front - s.rear, zc = s.mid;
  parts.push(box(2.56, 0.06, L, 0x7b5a3a, 0, floorY - 0.03, zc));
  for (let z = s.front - 0.3; z > s.rear; z -= 0.6) parts.push(box(2.5, 0.012, 0.025, 0x4a3522, 0, floorY + 0.004, z));
  for (const sx of [-1, 1]) {
    parts.push(box(0.08, 0.2, L, 0x2f3236, sx * 1.27, floorY - 0.12, zc, 0, 0, 0, GLOSS));
    for (let z = s.front - 0.6; z > s.rear + 0.3; z -= 0.61) parts.push(box(0.05, 0.12, 0.08, 0x1f2124, sx * 1.31, floorY - 0.12, z));
    parts.push(box(0.12, 0.5, L - 1.5, 0x2f3236, sx * 0.45, floorY - 0.38, zc - 0.5));
  }
  parts.push(box(2.4, 0.06, L - 0.3, 0x2e3032, 0, floorY - 0.14, zc));
  if (!ramp) {
    // the bulkhead at the front
    parts.push(box(2.5, 1.5, 0.08, 0x9a9ea2, 0, floorY + 0.75, s.front - 0.1, 0, 0, 0, SHINE));
    for (const x of [-0.8, -0.4, 0, 0.4, 0.8]) parts.push(box(0.04, 1.45, 0.1, 0x7e8286, x, floorY + 0.75, s.front - 0.13));
  }
  trailerTandem(parts, s, withTyres, floorY - 0.18);
  trailerCommon(parts, s, floorY - 0.12);
  return parts;
}

// A 20 ft bowrider on a galvanized bunk trailer: the tongue and coupler, the winch post with its strap and bow stop,
// the carpeted bunks, single axle under fenders; the boat's deep-V hull lofted station by station (white topsides
// with a stripe in its colour), the deck, the cockpit and its seats, the split windshield, the bow rail and the
// outboard tilted up on the transom
function boatGeo(withTyres = true) {
  return merge([...boatTrailerParts(withTyres), ...runaboutParts(), ...outboardParts(true)]);
}
const boatTrailerGeo = (withTyres = true) => merge(boatTrailerParts(withTyres));
// the boat afloat, its outboard down; its middle at z = 0, its waterline at RUNABOUT.waterline
const runaboutGeo = () => merge([...runaboutParts(), ...outboardParts(false)]).translate(0, 0, -RUNABOUT.mid);
const runaboutHullGeo = () => merge(runaboutParts()).translate(0, 0, -RUNABOUT.mid);
// the outboard down, about the pin it steers on (OUTBOARD, in the boat's frame)
const OUTBOARD = [0, 0, -7.85 - RUNABOUT.mid];
const outboardGeo = () => merge(outboardParts(false)).translate(0, 0, 7.85);
// (`ramp`: unhitched, its winch post down and a deck of planks over its bunks)
function boatTrailerParts(withTyres, ramp = false) {
  const s = TRAILERS.boat, parts = [];
  parts.push(box(0.12, 0.12, 2.3, GALV, 0, 0.44, -1.15, 0, 0, 0, GLOSS));
  parts.push(box(0.2, 0.12, 0.34, 0x2c2e30, 0, 0.5, 0.05));
  parts.push(cyl(0.05, 0.05, 0.08, CH, 0, 0.57, 0.05, 10, 0, 0, 0, SHINE));
  for (const sx of [-1, 1]) {
    parts.push(rod([0, 0.44, -1.2], [sx * 0.55, 0.42, -2.5], 0.05, GALV, GLOSS));
    parts.push(box(0.1, 0.14, 4.4, GALV, sx * 0.55, 0.4, -4.7, 0, 0, 0, GLOSS));
    parts.push(box(0.12, 0.08, 4.0, 0x3b3f44, sx * 0.42, 0.58, -4.9, 0, 0, sx * 0.35));
    fender(parts, sx * 1.04, s.tyre + 0.02, s.axles[0], s.tyre + 0.08, 0.26, GALV, GLOSS, -0.2, Math.PI + 0.2);
    parts.push(box(0.05, 0.3, 0.95, GALV, sx * 0.9, 0.5, s.axles[0], 0, 0, 0, GLOSS));
    parts.push(box(0.18, 0.1, 0.06, RED, sx * 0.98, 0.55, -6.85, 0, 0, 0, SHINE));
  }
  for (const z of [-2.6, -4.1, -5.5, -6.85]) parts.push(box(1.26, 0.1, 0.08, GALV, 0, 0.4, z, 0, 0, 0, GLOSS));
  parts.push(rod([-1.0, s.tyre, s.axles[0]], [1.0, s.tyre, s.axles[0]], 0.04, DK));
  if (ramp) {
    for (let z = -1.2; z > -7.5; z -= 0.3) parts.push(box(1.8, 0.05, 0.28, Math.round(z * 10) % 2 ? 0x8d6b47 : 0x7d5d3d, 0, 0.68, z - 0.15));
    for (const sx of [-1, 1]) parts.push(box(0.06, 0.1, 6.4, GALV, sx * 0.9, 0.66, -4.35, 0, 0, 0, GLOSS));
  } else {
    parts.push(box(0.1, 0.85, 0.1, GALV, 0, 0.86, -1.42, 0, 0, 0, GLOSS));
    parts.push(box(0.22, 0.2, 0.24, 0x2d2f31, 0, 0.95, -1.32));
    parts.push(cyl(0.07, 0.07, 0.28, 0x2d2f31, 0, 1.22, -1.5, 10, 0, 0, Math.PI / 2));
    parts.push(rod([0, 1.0, -1.45], [0, 1.1, -1.9], 0.012, 0x1e4c9a));
  }
  // the jack, swung up
  parts.push(rod([0.16, 0.5, -0.5], [0.16, 0.5, -0.9], 0.04, 0x333333));
  if (withTyres) for (const sx of [-1, 1]) tyreAt(parts, sx * 1.04, s.tyre, s.axles[0], s.tyre, 0.2, sx, 0xd7d9db);
  return parts;
}
function runaboutParts() {
  const parts = [];
  // the hull, lofted from transom (t = 0, z -7.75) to bow (t = 1, z -1.75): keel, chine, stripe, sheer
  const N = 16, z0 = -7.75, z1 = -1.75, hullColor = new THREE.Color(0xf6f6f2), stripe = new THREE.Color(1, 1, 1), bottom = new THREE.Color(0xe6e6e0);
  const sect = (t) => {
    const b = 1.18 * Math.sqrt(Math.max(0, 1 - t ** 2.6)), yk = 0.78 + 0.42 * t ** 2.4, yg = 1.62 + 0.24 * t ** 2;
    return [[0, yk], [b * 0.82, yk + 0.24 + 0.32 * t], [b, yg - 0.26], [b * 1.0, yg - 0.12], [b, yg]];
  };
  const pos = [], col = [], pnt = [];
  const band = [bottom, hullColor, stripe, hullColor];
  const paintBand = [0, 0, 1, 0];
  for (let i = 0; i < N; i++) {
    const ta = i / N, tb = (i + 1) / N;
    const A = sect(ta), B = sect(tb), za = z0 + (z1 - z0) * ta, zb = z0 + (z1 - z0) * tb;
    for (const sx of [-1, 1]) {
      for (let k = 0; k < 4; k++) {
        const p = [[sx * A[k][0], A[k][1], za], [sx * B[k][0], B[k][1], zb], [sx * B[k + 1][0], B[k + 1][1], zb], [sx * A[k + 1][0], A[k + 1][1], za]];
        const tri = sx > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2];
        for (const j of tri) { pos.push(...p[j]); col.push(band[k].r, band[k].g, band[k].b); pnt.push(paintBand[k]); }
      }
    }
  }
  // the transom
  {
    const T = sect(0);
    for (let k = 0; k < 4; k++) {
      for (const sx of [-1, 1]) {
        const p = [[0, T[k][1], z0], [sx * T[k][0], T[k][1], z0], [sx * T[k + 1][0], T[k + 1][1], z0], [0, T[k + 1][1], z0]];
        const tri = sx > 0 ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3];
        for (const j of tri) { pos.push(...p[j]); col.push(band[k].r, band[k].g, band[k].b); pnt.push(paintBand[k]); }
      }
    }
  }
  const hull = new THREE.BufferGeometry();
  hull.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  hull.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  hull.setAttribute('shine', new THREE.Float32BufferAttribute(new Float32Array(pos.length / 3).fill(0.45), 1));
  hull.setAttribute('paint', new THREE.Float32BufferAttribute(pnt, 1));
  hull.computeVertexNormals();
  parts.push(hull);
  // the deck: the bow's and the stern's, the side decks between them, the cockpit sunk inside those down to its sole
  const quad = (A, B, C, D, hex, opt = 0) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([...A, ...B, ...C, ...A, ...C, ...D], 3));
    g.computeVertexNormals();
    parts.push(piece(g, hex, 0, 0.005, 0, 0, 0, 0, opt));
  };
  const t0 = 0.06, t1 = 0.76, SOLE = 1.12, SIDE = 0.17, WHITE = 0xeeeee8, LINER = 0xd9d5c8;
  const rim = (t) => { const g = sect(t)[4]; return { b: g[0], y: g[1], z: z0 + (z1 - z0) * t, in: Math.max(0.1, g[0] - SIDE) }; };
  const stations = [...new Set([...Array.from({ length: N + 1 }, (_, i) => i / N), t0, t1])].sort((p, q) => p - q);
  for (let i = 0; i + 1 < stations.length; i++) {
    const A = rim(stations[i]), B = rim(stations[i + 1]), open = stations[i] >= t0 - 1e-6 && stations[i + 1] <= t1 + 1e-6;
    if (!open) { quad([-A.b, A.y, A.z], [A.b, A.y, A.z], [B.b, B.y, B.z], [-B.b, B.y, B.z], WHITE, GLOSS); continue; }
    for (const sx of [-1, 1]) {
      quad([sx * A.b, A.y, A.z], [sx * B.b, B.y, B.z], [sx * B.in, B.y, B.z], [sx * A.in, A.y, A.z], WHITE, GLOSS);
      quad([sx * A.in, A.y, A.z], [sx * B.in, B.y, B.z], [sx * B.in * 0.92, SOLE, B.z], [sx * A.in * 0.92, SOLE, A.z], LINER);
    }
    quad([-A.in * 0.92, SOLE, A.z], [A.in * 0.92, SOLE, A.z], [B.in * 0.92, SOLE, B.z], [-B.in * 0.92, SOLE, B.z], 0x77746c);
  }
  for (const t of [t0, t1]) { const A = rim(t); quad([-A.in, A.y, A.z], [A.in, A.y, A.z], [A.in * 0.92, SOLE, A.z], [-A.in * 0.92, SOLE, A.z], LINER); }
  // the bench across the stern, the two seats, the consoles, the split windshield, the bow rail
  parts.push(box(1.7, 0.36, 0.62, 0xe2dccb, 0, 1.3, -6.85));
  parts.push(box(1.7, 0.42, 0.14, 0xe2dccb, 0, 1.62, -7.2));
  for (const sx of [-1, 1]) {
    parts.push(box(0.52, 0.3, 0.52, 0xe2dccb, sx * 0.52, 1.27, -5.1));
    parts.push(box(0.52, 0.56, 0.12, 0xe2dccb, sx * 0.52, 1.62, -5.38));
    parts.push(box(0.6, 0.78, 0.6, 0xf1f1ec, sx * 0.56, 1.5, -4.05, 0, 0, 0, GLOSS));
    parts.push(box(0.04, 0.34, 0.7, GL, sx * 0.9, 2.0, -3.95, 0, 0, sx * 0.3, SHINE));
    parts.push(box(0.62, 0.36, 0.04, GL, sx * 0.45, 2.02, -3.62, -0.5, 0, 0, SHINE));
    parts.push(rod([sx * 0.7, 1.95, -3.2], [sx * 0.42, 1.98, -2.0], 0.016, CH, SHINE));
    parts.push(rod([sx * 0.7, 1.75, -3.2], [sx * 0.7, 1.95, -3.2], 0.016, CH, SHINE));
  }
  parts.push(rod([-0.42, 1.98, -2.0], [0.42, 1.98, -2.0], 0.016, CH, SHINE));
  // the wheel, at the starboard console
  parts.push(piece(new THREE.TorusGeometry(0.17, 0.018, 6, 20), 0x1a1b1d, -0.53, 1.78, -4.45, 0.5));
  parts.push(rod([-0.53, 1.78, -4.45], [-0.53, 1.72, -4.34], 0.02, 0x1a1b1d));
  return parts;
}
// the outboard, tilted up for the road or down in the water: the cowling, the midsection, the leg and its prop
function outboardParts(up) {
  if (up) return [
    box(0.52, 0.62, 0.68, 0x1a1b1d, 0, 1.95, -7.98, 0.35, 0, 0, GLOSS),
    box(0.28, 0.62, 0.36, 0x1a1b1d, 0, 1.35, -8.12, 0.35),
    box(0.12, 0.3, 0.42, 0x2a2b2d, 0, 1.02, -8.2, 0.35),
    box(0.04, 0.42, 0.12, 0x6b6e71, 0, 0.96, -8.38, 0.35, 0, 0, GLOSS)
  ];
  return [
    box(0.48, 0.58, 0.66, 0x1a1b1d, 0, 1.86, -8.08, 0, 0, 0, GLOSS),
    box(0.3, 0.16, 0.5, 0x2a2b2d, 0, 1.5, -8.05),
    box(0.24, 0.7, 0.3, 0x1a1b1d, 0, 1.15, -8.05),
    box(0.1, 0.4, 0.34, 0x2a2b2d, 0, 0.66, -8.05),
    cyl(0.06, 0.06, 0.5, 0x2a2b2d, 0, 0.5, -8.08, 8, Math.PI / 2)
  ];
}

// A 6 x 12 ft enclosed cargo trailer with a V-nose: the A-frame tongue with its coupler and jack, the box on a
// steel floor frame, aluminium trim at the corners, the ramp door's hinges, the side door, fenders over the single
// axle, marker lamps
function cargoGeo(withTyres = true) {
  const s = TRAILERS.cargo, parts = [], P = 0xffffff, floorY = 0.62, top = 2.5, w = 2.04, zb = -2.05, ze = s.rear;
  for (const sx of [-1, 1]) parts.push(rod([0, 0.45, 0], [sx * 0.85, 0.45, -1.6], 0.05, DK));
  parts.push(box(0.2, 0.12, 0.34, 0x2c2e30, 0, 0.5, 0.05));
  parts.push(cyl(0.05, 0.05, 0.08, CH, 0, 0.57, 0.05, 10, 0, 0, 0, SHINE));
  parts.push(cyl(0.05, 0.05, 0.55, 0x333333, 0.2, 0.62, -0.55));
  parts.push(box(0.8, 0.3, 0.3, 0x1f1f20, 0, 0.62, -1.15));
  // the box, and its V-nose in two angled panels and a cap
  parts.push(box(w, top - floorY, zb - ze, P, 0, (top + floorY) / 2, (zb + ze) / 2, 0, 0, 0, PAINT | GLOSS));
  const vLen = 0.72, vAng = Math.atan2(w / 2, vLen), vSide = Math.hypot(w / 2, vLen);
  for (const sx of [-1, 1]) {
    parts.push(box(0.04, top - floorY, vSide, P, sx * w / 4, (top + floorY) / 2, zb + vLen / 2, 0, -sx * vAng, 0, PAINT | GLOSS));
    parts.push(box(0.05, top - floorY, 0.06, 0xc8ccd0, sx * (w / 2), (top + floorY) / 2, zb, 0, 0, 0, SHINE));
  }
  parts.push(box(0.06, top - floorY, 0.06, 0xc8ccd0, 0, (top + floorY) / 2, zb + vLen, 0, 0, 0, SHINE));
  {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-w / 2, top + 0.01, zb, 0, top + 0.01, zb + vLen, w / 2, top + 0.01, zb], 3));
    g.computeVertexNormals();
    parts.push(piece(g, 0xffffff, 0, 0, 0, 0, 0, 0, PAINT | GLOSS));
  }
  parts.push(box(w + 0.04, 0.08, zb - ze + 0.04, 0xc8ccd0, 0, top, (zb + ze) / 2, 0, 0, 0, SHINE));
  parts.push(box(w + 0.04, 0.14, zb - ze + 0.04, 0xc8ccd0, 0, floorY + 0.06, (zb + ze) / 2, 0, 0, 0, SHINE));
  parts.push(box(w - 0.1, 0.16, zb - ze, DK, 0, floorY - 0.1, (zb + ze) / 2));
  for (const sx of [-1, 1]) {
    parts.push(box(0.06, top - floorY, 0.06, 0xc8ccd0, sx * (w / 2), (top + floorY) / 2, ze + 0.02, 0, 0, 0, SHINE));
    fender(parts, sx * 1.1, s.tyre + 0.03, s.axles[0], s.tyre + 0.08, 0.24, 0xc8ccd0, SHINE, -0.15, Math.PI + 0.15);
    parts.push(box(0.2, 0.08, 0.04, RED, sx * 0.85, floorY + 0.12, ze - 0.02, 0, 0, 0, SHINE));
    parts.push(box(0.04, 0.06, 0.06, AMBER, sx * (w / 2 + 0.01), top - 0.1, zb + 0.2, 0, 0, 0, SHINE));
    parts.push(box(0.04, 0.06, 0.06, RED, sx * (w / 2 + 0.01), top - 0.1, ze + 0.15, 0, 0, 0, SHINE));
  }
  // the ramp door: its seam, hinges at the bottom, the spring-loaded latches
  parts.push(box(w - 0.1, top - floorY - 0.1, 0.03, 0xf4f4f4, 0, (top + floorY) / 2, ze - 0.025, 0, 0, 0, PAINT | GLOSS));
  for (const x of [-0.6, 0, 0.6]) parts.push(box(0.16, 0.06, 0.05, 0x8a8e92, x, floorY + 0.12, ze - 0.03));
  for (const sx of [-1, 1]) parts.push(box(0.06, 0.25, 0.05, 0x8a8e92, sx * 0.82, (top + floorY) / 2, ze - 0.03));
  // the side door, curb side, near the front
  parts.push(box(0.02, 1.7, 0.8, 0xe8e8e8, w / 2 + 0.005, floorY + 0.95, zb - 0.7, 0, 0, 0, PAINT | GLOSS));
  parts.push(box(0.03, 0.1, 0.16, 0x8a8e92, w / 2 + 0.02, floorY + 0.95, zb - 1.0));
  parts.push(rod([-0.9, s.tyre, s.axles[0]], [0.9, s.tyre, s.axles[0]], 0.04, DK));
  if (withTyres) for (const sx of [-1, 1]) tyreAt(parts, sx * 1.1, s.tyre, s.axles[0], s.tyre, 0.2, sx);
  return merge(parts);
}
// ---------------------------------------------------------------------------------------------------------------------
// Unhitched (`loose`, below), a trailer is a ramp. An open one, the boat's with its boat off or the flatbed with its
// lumber set down beside it, drops its nose to the ground (`nose`, the angle it tips about its axle, `axleY`) with a
// plate up onto it, and its deck rises to its end; a closed one lets a long ramp down from its roof (`len`), at its back
// or, with no room there, its front. `deck` the height of what's driven on, `half` half its width.
// ---------------------------------------------------------------------------------------------------------------------
const RAMPS = {
  boattrailer: { nose: 0.14, axleY: 0.33, deck: 0.705, half: 1.1, from: -1.2, to: -7.5, lead: 0.9 },
  flatbed: { nose: 0.104, axleY: 0.5, deck: 1.49, half: 1.28, from: 0.85, to: -13.73, lead: 2.6 },
  cargo: { len: 7.2, deck: 2.55, half: 1.1, front: -1.9, rear: -5.72 },
  van: { len: 12.4, deck: 4.12, half: 1.28, front: 0.9, rear: -15.25 }
};
const noseDown = (R, axle, z) => R.axleY + (R.deck - R.axleY) * Math.cos(R.nose) - (z + axle) * Math.sin(R.nose);
function tippedGeo(kind, parts) {
  const R = RAMPS[kind], L = TRAILERS[kind].axle;
  const g = merge(parts).translate(0, -R.axleY, L).rotateX(R.nose).translate(0, R.axleY, -L);
  const h = noseDown(R, L, R.from), run = R.lead - R.from;
  const lead = box(R.half * 2 - 0.3, 0.04, Math.hypot(h, run), 0x8f9498, 0, h / 2 + 0.005, (R.lead + R.from) / 2, Math.atan2(h, run), 0, 0, GLOSS);
  return merge([g, lead]);
}
// a ramp hung from z = 0, reaching back along -z, level; its top at y = 0: two tracks of steel with rungs, a yellow edge
function boxRampGeo(kind) {
  const R = RAMPS[kind], parts = [], L = R.len, w = R.half * 2;
  for (const sx of [-1, 1]) {
    parts.push(box(0.08, 0.16, L, 0x6d7276, sx * (w / 2 - 0.04), -0.08, -L / 2, 0, 0, 0, GLOSS));
    parts.push(box(w * 0.36, 0.04, L, 0x9a9fa3, sx * w * 0.28, -0.02, -L / 2, 0, 0, 0, GLOSS));
  }
  for (let z = -0.2; z > -L; z -= 0.4) parts.push(box(w - 0.1, 0.03, 0.06, 0x585d61, 0, -0.012, z));
  for (let i = 0; i < 8; i++) parts.push(box(w / 8, 0.05, 0.22, i % 2 ? 0x17181a : 0xf0c419, -w / 2 + (i + 0.5) * w / 8, -0.015, -L + 0.11));
  return merge(parts);
}
const RAMP_GEO = {
  boatramp: () => tippedGeo('boattrailer', boatTrailerParts(true, true)),
  flatramp: () => tippedGeo('flatbed', flatbedParts(true, true)),
  cargoramp: () => boxRampGeo('cargo'), vanramp: () => boxRampGeo('van'),
  // the flatbed's lumber, set down on the ground on its blocks
  lumber: () => merge(lumberParts(0))
};
const TIPPED = { boattrailer: 'boatramp', flatbed: 'flatramp' };

// ---------------------------------------------------------------------------------------------------------------------
// A rollback: a medium-duty tow truck's conventional cab on a tandem chassis with a 28 ft steel car-carrier bed, slid
// back and tilted so its tail touches the road and its head stands over the cab's roof: a ramp to drive up from behind
// and fly off over the cab. Parked at the curb of the main streets (below) and out on the main roads and freeways
// (traffic.js, a few of its trucks) with the bed tilted. Its origin is the ground under the middle of its whole length,
// +z forward. `deck(lz)` is the bed's top at lz along it; `profile` what's driven on, front to back as rampTop reads a
// loose trailer's: up the bed, over the cab's roof, down onto the hood.
// ---------------------------------------------------------------------------------------------------------------------
const ROLLBACK = {
  half: 5.75, halfW: 1.25, tail: -5.75, tailY: 0.16, head: 2.42, headY: 3.02, bedW: 2.44, cabBack: 2.3, cabFront: 4.12,
  roof: 2.78, hoodY: 1.86, nose: 5.75, steerZ: 4.62, driveZ: [-0.55, -1.9], tyre: 0.5, mass: 11500,
  // as traffic.js and vehicle-lights.js read a car's: the headlamps and the front
  headlight: [0.82, 1.3], zFront: 5.75, wheelRadius: 0.5
};
ROLLBACK.slope = (ROLLBACK.headY - ROLLBACK.tailY) / (ROLLBACK.head - ROLLBACK.tail);
ROLLBACK.tilt = Math.atan(ROLLBACK.slope);
const rollbackDeck = (lz) => ROLLBACK.tailY + (lz - ROLLBACK.tail) * ROLLBACK.slope;
// (driven on: [lz, height], back to front)
ROLLBACK.profile = [[ROLLBACK.tail - 0.25, 0.02], [ROLLBACK.tail, ROLLBACK.tailY], [ROLLBACK.head, ROLLBACK.headY],
  [ROLLBACK.head + 0.02, ROLLBACK.roof + 0.06], [ROLLBACK.cabFront - 0.25, ROLLBACK.roof + 0.06], [ROLLBACK.cabFront, ROLLBACK.hoodY], [ROLLBACK.nose - 0.15, ROLLBACK.hoodY - 0.25]];
// the paints a rollback comes in: wrecker white, red, a deep blue, school-bus yellow, black
const ROLLBACK_PAINTS = ['#e9e9e4', '#a31d1b', '#1d3566', '#e0a815', '#1b1c1e', '#e9e9e4'];
// the top of the rollbacks' beds, cabs and hoods at (x, z) (-Infinity off them): each { x, z, yaw, y? (its ground),
// pitch? (as it's drawn: up toward its front when positive) };
// not a bed far above y (on an overpass over them); `wide`, how far out past its sides counts
function rollbackTop(list, x, z, y, wide = 0) {
  let top = -Infinity;
  if (!list) return top;
  const R = ROLLBACK, p = R.profile;
  for (const r of list) {
    const dx = x - r.x, dz = z - r.z;
    if (r.gone || dx * dx + dz * dz > 50) continue;
    const sn = Math.sin(r.yaw), cs = Math.cos(r.yaw), lz = dx * sn + dz * cs;
    if (Math.abs(dx * cs - dz * sn) > R.bedW / 2 + wide || lz < p[0][0] || lz > p[p.length - 1][0]) continue;
    const g = r.y ?? groundHeight(r.x, r.z);
    for (let i = 0; i + 1 < p.length; i++) {
      if (lz > p[i + 1][0]) continue;
      const h = g + p[i][1] + (p[i + 1][1] - p[i][1]) * (lz - p[i][0]) / (p[i + 1][0] - p[i][0]) + lz * Math.sin(r.pitch || 0);
      // (nothing goes under a rollback's bed: only something far below it, under an overpass it's on, isn't lifted)
      if (!(h > y + 4)) top = Math.max(top, h);
      break;
    }
  }
  return top;
}
// a tyre with a rounded tread and sidewalls (lathed), its wheel: a steel disc with its hand holes and lug nuts, the hub
function truckTyre(parts, x, y, z, r, w, outward, inner = false) {
  const prof = [];
  for (let i = 0; i <= 12; i++) {
    const a = -Math.PI / 2 + (i / 12) * Math.PI;
    prof.push(new THREE.Vector2(r * 0.66 + (r * 0.34) * (0.86 + 0.14 * Math.cos(a)) + (Math.cos(a) > 0.3 ? 0 : -0.01), (w / 2) * Math.sin(a)));
  }
  prof.unshift(new THREE.Vector2(r * 0.64, -w / 2)); prof.push(new THREE.Vector2(r * 0.64, w / 2));
  parts.push(piece(new THREE.LatheGeometry(prof, 28).rotateZ(Math.PI / 2), TYRE, x, y, z));
  // the tread's grooves round it
  for (const t of [-0.22, 0.22]) parts.push(piece(new THREE.TorusGeometry(r * 0.995, 0.012, 4, 36).rotateY(Math.PI / 2), 0x0b0b0c, x + t * w, y, z));
  if (inner) return;
  const face = x + outward * (w / 2 - 0.02);
  parts.push(cyl(r * 0.6, r * 0.6, 0.05, 0xd0d3d6, face, y, z, 28, 0, 0, Math.PI / 2, SHINE));
  parts.push(cyl(r * 0.3, r * 0.42, 0.08, 0xb8bcc0, face + outward * 0.04, y, z, 24, 0, 0, Math.PI / 2, SHINE));
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    parts.push(cyl(0.022, 0.022, 0.05, 0x8a8e92, face + outward * 0.09, y + Math.cos(a) * r * 0.22, z + Math.sin(a) * r * 0.22, 6, 0, 0, Math.PI / 2, SHINE));
    const b = a + Math.PI / 8;
    parts.push(cyl(0.05, 0.05, 0.06, 0x2a2c2e, face + outward * 0.01, y + Math.cos(b) * r * 0.46, z + Math.sin(b) * r * 0.46, 10, 0, 0, Math.PI / 2));
  }
  parts.push(cyl(0.09, 0.11, 0.12, 0x9ea2a6, face + outward * 0.1, y, z, 16, 0, 0, Math.PI / 2, SHINE));
}
// a panel along the rollback's length lofted from cross-sections [z, [[x, y], ...] half-outline, right side]: the hood,
// the cab, mirrored across x
function lofted(stations, hex, opt = 0) {
  const n = stations[0][1].length, pos = [];
  const at = (s, i, sx) => [sx * s[1][i][0], s[1][i][1], s[0]];
  for (let k = 0; k + 1 < stations.length; k++) {
    const a = stations[k], b = stations[k + 1];
    for (const sx of [-1, 1]) {
      for (let i = 0; i + 1 < n; i++) {
        const p = [at(a, i, sx), at(a, i + 1, sx), at(b, i + 1, sx), at(b, i, sx)];
        const tri = sx > 0 ? [p[0], p[1], p[2], p[0], p[2], p[3]] : [p[0], p[2], p[1], p[0], p[3], p[2]];
        for (const q of tri) pos.push(...q);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  // shaded smooth round its curves and over its middle, its corners (the windshield's foot and top, a fender's edge
  // turned down) left sharp
  return piece(toCreasedNormals(g, Math.PI / 3), hex, 0, 0, 0, 0, 0, 0, opt);
}
// its cab, hood and frame, the tanks and toolboxes and the tandem's fenders (and its tyres, `tyres`): the wrecker's
// too (special-vehicles.js), `bare`: without what the wrecker has its own of (the light bar and its strobes, the
// toolboxes, the tandem's fenders and flaps), so none of it is drawn twice in the same place
function rollbackCab(parts, tyres = true, bare = false) {
  const R = ROLLBACK, P = 0xffffff;
  // the frame rails, the front bumper, the tow plate under it
  for (const x of [-0.45, 0.45]) parts.push(box(0.22, 0.3, 8.6, DK, x, 0.92, 1.25));
  parts.push(box(2.38, 0.34, 0.26, CH, 0, 0.66, R.nose - 0.13, 0, 0, 0, SHINE));
  parts.push(box(2.1, 0.08, 0.2, DK, 0, 0.47, R.nose - 0.2));
  for (const sx of [-1, 1]) parts.push(cyl(0.05, 0.05, 0.22, 0xd2a21e, sx * 0.5, 0.66, R.nose + 0.02, 10, Math.PI / 2, 0, 0));
  // the hood: a rounded loft from the grille back to the cowl, its fenders flared out over the steer axle
  const hood = (z, top, w) => [z, [[0, top], [w * 0.55, top - 0.03], [w * 0.88, top - 0.12], [w, top - 0.34], [w, 1.0]]];
  parts.push(lofted([hood(R.nose - 0.32, R.hoodY - 0.24, 0.78), hood(R.nose - 0.7, R.hoodY - 0.08, 0.86), hood(R.cabFront + 0.5, R.hoodY, 0.9), hood(R.cabFront, R.hoodY + 0.02, 0.92)], P, PAINT | GLOSS));
  parts.push(box(1.52, 0.86, 0.06, CH, 0, R.hoodY - 0.72, R.nose - 0.3, 0, 0, 0, SHINE));
  for (let i = 0; i < 7; i++) parts.push(box(1.36, 0.05, 0.05, 0x141516, 0, R.hoodY - 1.06 + i * 0.11, R.nose - 0.27));
  for (const sx of [-1, 1]) {
    fender(parts, sx * 0.96, R.tyre + 0.06, R.steerZ, 0.64, 0.46, P, PAINT | GLOSS, -0.3, Math.PI * 0.95);
    parts.push(box(0.42, 0.42, 1.1, P, sx * 1.02, 1.02, R.steerZ - 0.1, 0, 0, 0, PAINT | GLOSS));
    // the headlamps in their bezels, the turn lamps, the marker on the fender
    parts.push(cyl(0.13, 0.13, 0.08, LAMP, sx * R.headlight[0], R.headlight[1], R.nose - 0.3, 18, Math.PI / 2, 0, 0, SHINE));
    parts.push(cyl(0.16, 0.16, 0.06, CH, sx * R.headlight[0], R.headlight[1], R.nose - 0.34, 18, Math.PI / 2, 0, 0, SHINE));
    parts.push(box(0.2, 0.1, 0.06, AMBER, sx * 1.0, 1.12, R.nose - 0.42));
    parts.push(box(0.04, 0.06, 0.14, AMBER, sx * 1.235, 1.2, R.steerZ + 0.3));
  }
  // the cab: a loft from the cowl up the raked windshield to the roof and down its back, the glass, doors, steps,
  // mirrors on their arms, the amber light bar across the roof and the strobes on its corners
  const cab = (z, top, w, belt) => [z, [[0, top], [w * 0.7, top - 0.02], [w * 0.96, top - 0.1], [w, belt], [w, 1.02]]];
  parts.push(lofted([cab(R.cabFront, R.hoodY + 0.04, 1.08, R.hoodY - 0.1), cab(R.cabFront - 0.06, R.hoodY + 0.12, 1.1, R.hoodY),
    cab(R.cabFront - 0.72, R.roof, 1.18, R.hoodY + 0.02), cab(R.cabBack + 0.08, R.roof, 1.2, R.hoodY + 0.02), cab(R.cabBack, R.roof - 0.06, 1.2, R.hoodY)], P, PAINT | GLOSS));
  const wsTilt = Math.atan2(0.66, R.roof - R.hoodY - 0.12);
  parts.push(box(2.0, 0.92, 0.03, GL, 0, (R.roof + R.hoodY) / 2 + 0.02, R.cabFront - 0.39, -wsTilt, 0, 0, SHINE));
  parts.push(box(0.06, 0.94, 0.05, DK, 0, (R.roof + R.hoodY) / 2 + 0.02, R.cabFront - 0.38, -wsTilt));
  parts.push(box(1.4, 0.4, 0.03, GL, 0, R.roof - 0.42, R.cabBack - 0.01, 0, 0, 0, SHINE));
  for (const sx of [-1, 1]) {
    parts.push(box(0.03, 0.56, 1.0, GL, sx * 1.205, R.roof - 0.42, (R.cabBack + R.cabFront) / 2 - 0.12, 0, 0, 0, SHINE));
    parts.push(box(0.02, 1.62, 0.02, 0x101112, sx * 1.212, 1.86, R.cabBack + 0.12));
    parts.push(box(0.02, 1.0, 0.02, 0x101112, sx * 1.212, 1.65, R.cabFront - 0.1));
    parts.push(box(0.03, 0.04, 0.22, CH, sx * 1.22, 1.92, R.cabBack + 0.32, 0, 0, 0, SHINE));
    for (const y of [0.56, 0.9]) parts.push(box(0.3, 0.04, 0.46, 0x9da1a5, sx * 1.12, y, (R.cabBack + R.cabFront) / 2 - 0.1, 0, 0, 0, SHINE));
    parts.push(rod([sx * 1.2, 2.32, R.cabFront - 0.25], [sx * 1.46, 2.25, R.cabFront - 0.15], 0.018, DK));
    parts.push(rod([sx * 1.2, 1.9, R.cabFront - 0.25], [sx * 1.46, 1.98, R.cabFront - 0.15], 0.018, DK));
    parts.push(box(0.08, 0.46, 0.2, DK, sx * 1.48, 2.12, R.cabFront - 0.14));
    parts.push(box(0.012, 0.4, 0.15, GL, sx * 1.48, 2.12, R.cabFront - 0.25, 0, 0, 0, SHINE));
    if (!bare) parts.push(box(0.14, 0.12, 0.14, AMBER, sx * 0.82, R.roof + 0.13, (R.cabBack + R.cabFront) / 2 - 0.2, 0, 0, 0, SHINE));
    // the fuel tank and the toolboxes along the frame under the bed
    parts.push(cyl(0.27, 0.27, 1.1, 0xa8acb0, sx * 0.95, 0.78, 1.55, 20, Math.PI / 2, 0, 0, SHINE));
    if (bare) continue;
    parts.push(box(0.5, 0.52, 1.3, 0xc6cacd, sx * 0.98, 0.98, 0.35, 0, 0, 0, SHINE));
    for (let k = 0; k < 6; k++) parts.push(box(0.012, 0.5, 0.05, 0x8d9195, sx * 1.235, 0.98, -0.2 + k * 0.22));
  }
  if (!bare) {
    parts.push(box(1.7, 0.12, 0.22, 0x1e1f21, 0, R.roof + 0.07, (R.cabBack + R.cabFront) / 2 - 0.2));
    for (let k = 0; k < 6; k++) parts.push(box(0.2, 0.08, 0.16, AMBER, -0.65 + k * 0.26, R.roof + 0.16, (R.cabBack + R.cabFront) / 2 - 0.2, 0, 0, 0, SHINE));
  }
  // the tandem's fenders, flaps, the tail lamps on the frame's end
  for (const sx of [-1, 1]) {
    if (bare) break;
    parts.push(box(0.66, 0.05, 2.55, DK, sx * 0.93, 1.13, (R.driveZ[0] + R.driveZ[1]) / 2));
    parts.push(box(0.6, 0.62, 0.03, 0x0d0d0e, sx * 0.93, 0.7, R.driveZ[1] - 0.72));
  }
  parts.push(box(1.9, 0.14, 0.16, DK, 0, 0.62, -2.98));
  if (tyres) {
    for (const sx of [-1, 1]) {
      truckTyre(parts, sx * 1.0, R.tyre, R.steerZ, R.tyre, 0.3, sx);
      for (const z of R.driveZ) { truckTyre(parts, sx * 0.72, R.tyre, z, R.tyre, 0.27, -sx, true); truckTyre(parts, sx * 1.04, R.tyre, z, R.tyre, 0.27, sx); }
    }
  }
  return parts;
}
// (`tyres` false: without them, for the player's, whose wheels turn: special-vehicles.js)
function rollbackGeo(tyres = true) {
  const R = ROLLBACK, parts = rollbackCab([], tyres), BED = 0x2b2e31, ALU = 0xb9bec2;
  // the bed, tilted: built level along -z from its head and swung down about it
  const bedLen = Math.hypot(R.head - R.tail, R.headY - R.tailY), bed = [];
  const bz = (t) => -t; // (along the bed from its head)
  bed.push(box(R.bedW, 0.08, bedLen, ALU, 0, -0.04, -bedLen / 2, 0, 0, 0, GLOSS));
  for (let t = 0.3; t < bedLen - 0.2; t += 0.3) bed.push(box(R.bedW - 0.12, 0.012, 0.04, 0x7d8286, 0, 0.004, bz(t)));
  for (const sx of [-1, 1]) {
    bed.push(box(0.12, 0.24, bedLen, BED, sx * (R.bedW / 2 - 0.06), -0.08, -bedLen / 2, 0, 0, 0, GLOSS));
    for (let t = 0.5; t < bedLen - 0.4; t += 0.75) bed.push(box(0.06, 0.06, 0.08, 0x141516, sx * (R.bedW / 2 + 0.02), -0.05, bz(t)));
    bed.push(box(0.16, 0.3, bedLen - 0.6, BED, sx * 0.48, -0.32, -bedLen / 2 + 0.2));
    // the side lamps along it
    for (let t = 1; t < bedLen; t += 2.6) bed.push(box(0.03, 0.05, 0.1, AMBER, sx * (R.bedW / 2 + 0.01), -0.1, bz(t)));
  }
  // its cross members under it, the tail's tapered plate and its rollers, the red lamps, the winch at the head and its cable
  for (let t = 0.6; t < bedLen - 0.4; t += 0.9) bed.push(box(R.bedW - 0.3, 0.12, 0.1, BED, 0, -0.2, bz(t)));
  bed.push(box(R.bedW, 0.04, 0.7, 0x8f9498, 0, -0.02, bz(bedLen - 0.35), -0.12, 0, 0, GLOSS));
  for (const sx of [-1, 1]) bed.push(cyl(0.09, 0.09, 0.5, 0x3a3d40, sx * 0.62, -0.14, bz(bedLen - 0.5), 14, 0, 0, Math.PI / 2));
  for (const sx of [-1, 1]) bed.push(box(0.18, 0.08, 0.05, RED, sx * 1.0, -0.12, bz(bedLen) - 0.01, 0, 0, 0, SHINE));
  bed.push(box(0.9, 0.36, 0.5, 0x232527, 0, -0.32, -0.3));
  bed.push(cyl(0.16, 0.16, 0.7, 0x4b4f53, 0, -0.18, -0.32, 16, 0, 0, Math.PI / 2));
  bed.push(rod([0, -0.12, -0.5], [0, 0.03, -bedLen + 0.9], 0.012, 0x6c7074));
  bed.push(box(0.2, 0.06, 0.16, 0x9da1a5, 0, 0.05, -bedLen + 0.85, 0, 0, 0, SHINE));
  const bedGeo = merge(bed).rotateX(-R.tilt).translate(0, R.headY, R.head);
  parts.push(bedGeo);
  // the hydraulic rams from the frame up to the bed, and the pivot at the frame's tail
  const pivotZ = -2.9, ramZ = 0.6;
  for (const sx of [-1, 1]) {
    parts.push(rod([sx * 0.62, 1.0, ramZ], [sx * 0.62, rollbackDeck(ramZ - 1.2) - 0.4, ramZ - 1.2], 0.09, 0x3a3d40, GLOSS, 14));
    parts.push(rod([sx * 0.62, rollbackDeck(ramZ - 1.2) - 0.4, ramZ - 1.2], [sx * 0.62, rollbackDeck(ramZ - 1.5) - 0.3, ramZ - 1.5], 0.05, CH, SHINE, 12));
    parts.push(rod([sx * 0.55, 1.05, pivotZ], [sx * 0.55, rollbackDeck(pivotZ) - 0.38, pivotZ], 0.12, DK, 0, 10));
  }
  return merge(parts);
}

const TRAILER_GEO = { van: vanGeo, flatbed: flatbedGeo, boat: boatGeo, boattrailer: boatTrailerGeo, cargo: cargoGeo };

// The rigs' one material: the vertex colours, the painted parts in the rig's colour (`tint`, a vertex attribute on the
// player's mesh and an instance's on traffic's and the parked ones), glossy paint, chrome and glass, road grime low down
let MATERIAL = null;
function rigMaterial() {
  if (MATERIAL) return MATERIAL;
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.6, metalness: 0.05, side: THREE.DoubleSide });
  // (drawn from both sides for the open shapes, the hull and fenders; but cast into the sun's shadow by their back
  // faces only, so the long flat tops, the van's roof above all, don't shade themselves in streaks)
  m.shadowSide = THREE.BackSide;
  const vc = attribute('color', 'vec3'), shine = attribute('shine', 'float'), paint = attribute('paint', 'float'), tint = attribute('tint', 'vec3');
  const grime = smoothstep(1.1, 0.2, positionGeometry.y).mul(0.3).mul(float(1).sub(shine));
  let c = mix(vc, tint, paint);
  c = mix(c, vec3(0.16, 0.14, 0.12), grime);
  m.colorNode = c.mul(mix(1, 0.6, smoothstep(-0.1, -0.8, normalWorld.y)));
  m.roughnessNode = mix(0.62, 0.12, shine);
  m.metalnessNode = mix(0.05, 0.85, smoothstep(0.8, 1.0, shine));
  MATERIAL = m;
  return m;
}
// a geometry for a single mesh (the player's): its tint a plain vertex attribute
// (the shape's own attributes shared, not copied: each of a kind parked about town is the same shape in its own paint)
function tinted(geo, hex) {
  const g = new THREE.BufferGeometry();
  for (const [k, a] of Object.entries(geo.attributes)) if (k !== 'tint') g.setAttribute(k, a);
  if (geo.index) g.setIndex(geo.index);
  for (const gr of geo.groups) g.addGroup(gr.start, gr.count, gr.materialIndex);
  if (geo.boundingBox) g.boundingBox = geo.boundingBox.clone();
  if (geo.boundingSphere) g.boundingSphere = geo.boundingSphere.clone();
  g.name = geo.name;
  const n = g.attributes.position.count, a = new Float32Array(n * 3);
  C.setHex(hex);
  for (let i = 0; i < n; i++) { a[i * 3] = C.r; a[i * 3 + 1] = C.g; a[i * 3 + 2] = C.b; }
  g.setAttribute('tint', new THREE.BufferAttribute(a, 3));
  return g;
}
function setTint(geo, hex) {
  const a = geo.attributes.tint;
  C.setHex(hex);
  for (let i = 0; i < a.count; i++) a.setXYZ(i, C.r, C.g, C.b);
  a.needsUpdate = true;
}

// Tractor colours: the fleets' white, red, blue, black, a maroon, a green; box trailers mostly white, some silver or a
// fleet's colour; the cargo trailers black, white, silver; the boats' stripes
const TRACTOR_PAINTS = [0xf3f4f5, 0xb01d1d, 0x1f3f8a, 0x18191b, 0x6e1e26, 0x1d5a3a, 0xf3f4f5, 0x8b9096, 0xd8d2c0, 0x123a6b];
const VAN_PAINTS = [0xf4f5f6, 0xf4f5f6, 0xf4f5f6, 0xdfe2e5, 0xf4f5f6, 0x1d4f91, 0xf4f5f6, 0xc3c7cb];
const CARGO_PAINTS = [0x141516, 0xf2f2f2, 0xb8bcc0, 0x141516, 0x7a1c1c, 0xf2f2f2];
const BOAT_PAINTS = [0x1d4f91, 0xb01d1d, 0x18191b, 0x2b7a78, 0x6a6e73, 0x0f2a52];
const paintFor = (kind, k) => {
  const list = kind === 'van' ? VAN_PAINTS : kind === 'cargo' ? CARGO_PAINTS : kind === 'boat' || kind === 'boattrailer' ? BOAT_PAINTS : kind === 'flatbed' ? [0xffffff] : TRACTOR_PAINTS;
  return list[((k % list.length) + list.length) % list.length];
};

// ---------------------------------------------------------------------------------------------------------------------
// Drawing many: the tractors and each kind of trailer instanced, refilled each frame by whoever draws them (traffic.js,
// the parked rigs below), each instance its own tint
// ---------------------------------------------------------------------------------------------------------------------
const dummy = new THREE.Object3D();
function createRigDrawer(group, counts) {
  const mat = rigMaterial();
  const meshes = {};
  const make = (key, geo, n) => {
    n = Math.max(1, n);
    const g = geo.clone();
    g.setAttribute('tint', new THREE.InstancedBufferAttribute(new Float32Array(n * 3).fill(1), 3));
    const m = new THREE.InstancedMesh(g, mat, n);
    m.count = 0;
    m.castShadow = m.receiveShadow = true;
    m.frustumCulled = false;
    m.name = `Rig:${key}`;
    group.add(m);
    meshes[key] = m;
  };
  if (counts.tractor) make('tractor', SHARED.tractor ??= tractorGeo(true), counts.tractor);
  if (counts.rollback) make('rollback', SHARED.rollback ??= rollbackGeo(), counts.rollback);
  for (const k of Object.keys(TRAILERS)) if (counts[k]) make(k, SHARED[k] ??= TRAILER_GEO[k](true), counts[k]);
  for (const k of Object.keys(RAMP_GEO)) if (counts[k]) make(k, SHARED[k] ??= RAMP_GEO[k](), counts[k]);
  if (counts.runabout) make('runabout', SHARED.runabout ??= runaboutGeo(), counts.runabout);
  const dirty = new Set();
  function begin() { for (const m of Object.values(meshes)) m.count = 0; }
  // one at (x, y, z) heading yaw, tilted by pitch (nose up positive) and roll, its colour `paint` [r, g, b]
  function draw(key, x, y, z, yaw, pitch, roll, paint) {
    const m = meshes[key];
    if (!m || m.count >= m.instanceMatrix.count) return;
    const i = m.count++;
    dummy.position.set(x, y, z);
    dummy.rotation.set(-pitch, yaw, -roll, 'YXZ');
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    m.setMatrixAt(i, dummy.matrix);
    const t = m.geometry.attributes.tint.array, o = i * 3;
    if (t[o] !== paint[0] || t[o + 1] !== paint[1] || t[o + 2] !== paint[2]) { t[o] = paint[0]; t[o + 1] = paint[1]; t[o + 2] = paint[2]; dirty.add(m); }
  }
  function end() {
    for (const m of Object.values(meshes)) {
      m.instanceMatrix.clearUpdateRanges();
      m.instanceMatrix.addUpdateRange(0, Math.max(1, m.count) * 16);
      m.instanceMatrix.needsUpdate = true;
    }
    for (const m of dirty) { m.geometry.attributes.tint.needsUpdate = true; }
    dirty.clear();
  }
  return { meshes, begin, draw, end };
}
const SHARED = {};
const rgbOf = (hex) => { C.setHex(hex); return [Math.fround(C.r), Math.fround(C.g), Math.fround(C.b)]; };

// A trailer's pose on the ground: where its hitch is (its origin), the ground's tilt under its box
function trailerPose(kind, hx, hz, yaw, out = {}) {
  const s = TRAILERS[kind];
  const sn = Math.sin(yaw), cs = Math.cos(yaw);
  const cx = hx + sn * s.mid, cz = hz + cs * s.mid;
  const [pitch, roll] = groundTilt(cx, cz, yaw, s.halfL * 2 * 0.8, 2.2);
  out.x = hx; out.z = hz; out.cx = cx; out.cz = cz;
  out.y = groundHeight(cx, cz) - Math.sin(pitch) * s.mid;
  out.yaw = yaw; out.pitch = pitch; out.roll = roll;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The parked rigs: semis at the docks, pickups' trailers in the lots by the launches and a few others. A semi is all
// this module's: drawn here, a box each for the tractor and the trailer, taken whole by the player (`nearest`, `take`,
// `leave`, as road-work.js's machines are). A pickup's trailer stands hitched to a pickup that parked-cars.js parks
// (`pickupSpots`: the spot it's given, a pickup there), and goes with that pickup when the player takes it
// (`trailerAt`, `takeTrailer`); a pickup left with a trailer leaves the trailer behind it (`leaveTrailer`).
// ---------------------------------------------------------------------------------------------------------------------
const hash = (x, z, k = 0) => { const v = Math.sin(x * 12.9898 + z * 78.233 + k * 37.719) * 43758.5453; return v - Math.floor(v); };
function insideRing(ring, x, z) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) c = !c;
  }
  return c;
}
const inLot = (rings, x, z) => insideRing(rings[0], x, z) && !rings.slice(1).some((h) => insideRing(h, x, z));
function lotArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j].x * ring[i].z - ring[i].x * ring[j].z;
  return Math.abs(a) / 2;
}
// a pickup and its trailer laid along a lot's longest edge, across the first row of stalls (where people with a
// trailer park, taking up several), facing along the edge: the pickup's middle and heading, or null if it won't fit
function lotRig(rings, kind, k) {
  const ring = rings[0];
  let best = 0, ox = 0, oz = 0, ax = 1, az = 0, cx = 0, cz = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    cx += p.x; cz += p.z;
    const L = Math.hypot(q.x - p.x, q.z - p.z);
    if (L > best) { best = L; ox = p.x; oz = p.z; ax = (q.x - p.x) / L; az = (q.z - p.z) / L; }
  }
  cx /= ring.length; cz /= ring.length;
  const sg = (cx - ox) * -az + (cz - oz) * ax >= 0 ? 1 : -1, nx = -az * sg, nz = ax * sg;
  const s = TRAILERS[kind], ahead = 2.74, behind = -PICKUP_HITCH - s.rear, len = ahead + behind;
  if (best < len + 4) return null;
  const way = k % 2 ? 1 : -1;
  for (const v of [2.9, 15.25, 20.9]) {
    for (let tries = 0; tries < 6; tries++) {
      const u = 2 + ((hash(ox, oz, k * 7 + tries) * (best - len - 4)));
      // the pickup's middle: `ahead` back from its nose, the nose at the far end of the rig along `way`
      const along = way > 0 ? u + behind : u + ahead;
      const x = ox + ax * along + nx * v, z = oz + az * along + nz * v, yaw = Math.atan2(ax * way, az * way);
      const sn = Math.sin(yaw), cs = Math.cos(yaw);
      let ok = true;
      for (const d of [ahead, 0, PICKUP_HITCH, PICKUP_HITCH + s.rear / 2, PICKUP_HITCH + s.rear]) {
        for (const w of [-1.25, 1.25]) {
          if (!inLot(rings, x + sn * d + cs * w, z + cs * d - sn * w)) { ok = false; break; }
        }
        if (!ok) break;
      }
      if (ok) return { x, z, yaw };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Launching: whether the boat on a trailer hitched at (hx, hz) floats (its trailer half a metre or more under, on the
// river or a pond), and the nearest place behind it the whole of it lies in open water
// ---------------------------------------------------------------------------------------------------------------------
function runaboutFits(x, z, yaw) {
  if (inCascades(x, z) || riverDepth(x, z) < 0.4) return false;
  const sn = Math.sin(yaw), cs = Math.cos(yaw);
  for (const f of [-RUNABOUT.halfL, RUNABOUT.halfL]) if (riverDepth(x + sn * f, z + cs * f) < 0.14) return false;
  for (const w of [-RUNABOUT.halfW, RUNABOUT.halfW]) if (riverDepth(x + cs * w, z - sn * w) < 0.14) return false;
  return true;
}
function bunksWet(x, z) {
  const level = waterLevel(x, z);
  return level != null && riverDepth(x, z) > 0.1 && level - riverbedHeight(x, z) > 0.45 && groundHeight(x, z) < level;
}
function boatOff(hx, hz, yaw) {
  const sn = Math.sin(yaw), cs = Math.cos(yaw);
  const fromX = hx + sn * RUNABOUT.mid, fromZ = hz + cs * RUNABOUT.mid;
  if (!bunksWet(fromX, fromZ)) return null;
  for (let d = 0.5; d <= 14; d += 0.75) {
    const x = fromX - sn * d, z = fromZ - cs * d;
    if (runaboutFits(x, z, yaw)) return { x, z, yaw, fromX, fromZ };
  }
  return null;
}
function bunksNear(hx, hz, yaw, x, z, reach) {
  const bx = hx + Math.sin(yaw) * RUNABOUT.mid, bz = hz + Math.cos(yaw) * RUNABOUT.mid;
  return Math.hypot(bx - x, bz - z) < reach && bunksWet(bx, bz);
}
// how far (x, z) is from a boat's sides
function hullDistance(x, z, bx, bz, yaw) {
  const sn = Math.sin(yaw), cs = Math.cos(yaw), dx = x - bx, dz = z - bz;
  return Math.hypot(Math.max(0, Math.abs(dx * cs - dz * sn) - RUNABOUT.halfW), Math.max(0, Math.abs(dx * sn + dz * cs) - RUNABOUT.halfL));
}

// The rollbacks parked at the curb: on the main streets (OpenStreetMap's primary to tertiary roads) with a parking lane,
// on a straight run of it long enough and clear of the corners, a few hundred metres apart; { x, z, yaw }
// (and the snowplows' and wreckers' spots, special-vehicles.js: another `seed`, a shorter clear `runUp` behind, kept
// `apart` from each other and from the spots in `avoid`); `keep`: what's built after them that they must keep off, the
// posts along the street (`posts`, { x, z, r }: lamp posts, poles, the shelters' posts) and the blocks shut for road work
// (`closures`, traffic.js's edges)
function rollbackSpots(most = 9, nearTrack = null, solids = [], seed = 17, runUp = 30, apart = 320, avoid = [], keep = null) {
  const G = GEO.roadGraph, N = G?.nodes, out = [];
  if (!G) return out;
  // (the posts by 8 m cells, looked up round each spot)
  const postCells = new Map(), CELL = 8;
  for (const o of keep?.posts || []) {
    const k = Math.floor(o.x / CELL) * 65536 + Math.floor(o.z / CELL);
    let list = postCells.get(k);
    if (!list) postCells.set(k, list = []);
    list.push(o);
  }
  const posted = (x, z, pad) => {
    const ix = Math.floor(x / CELL), iz = Math.floor(z / CELL);
    for (let a = ix - 1; a <= ix + 1; a++) for (let b = iz - 1; b <= iz + 1; b++) {
      for (const o of postCells.get(a * 65536 + b) || []) if (Math.hypot(o.x - x, o.z - z) < (o.r || 0.2) + pad) return true;
    }
    return false;
  };
  const shut = (x, z) => (keep?.closures || []).some((e) => {
    if (e.sx === undefined) return false;
    const t = (x - e.sx) * e.dx + (z - e.sz) * e.dz;
    return t > -14 && t < e.len + 14 && Math.abs((x - e.sx) * e.dz - (z - e.sz) * e.dx) < 14;
  });
  // (whether something solid stands at (x, z) a metre up: of `solids`, the colliders near the spot, `near`)
  let near = [];
  const blocked = (x, z) => {
    const y = groundHeight(x, z) + 1;
    for (const c of near) {
      if (x < c.minX || x > c.maxX || z < c.minZ || z > c.maxZ || y > c.maxY || y < (c.minY ?? -Infinity) || c.thin) continue;
      if (c.polygon) { if (polygonContains(c.polygon, x, z)) return true; continue; }
      const o = c.obb;
      if (!o) return true;
      const dx = x - o.cx, dz = z - o.cz;
      if (Math.abs(dx * o.cs - dz * o.sn) < o.hx && Math.abs(dx * o.sn + dz * o.cs) < o.hz) return true;
    }
    return false;
  };
  const all = [];
  for (const [a, b, ni, w, lanes, dir, flat, cls = 4, bike = 0, , , , bits = 0] of G.links) {
    if (cls < 1 || cls > 3) continue;
    const pts = [[N[a * 2], N[a * 2 + 1]]];
    for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
    pts.push([N[b * 2], N[b * 2 + 1]]);
    const park = curbParking(bits, bike, linkOf(w, lanes, dir, cls, pts, G.names[ni]));
    if (!park.right && !park.left) continue;
    let run = 0;
    const total = pts.reduce((t, p, i) => t + (i ? Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);
    for (let i = 1; i < pts.length; i++) {
      const [x0, z0] = pts[i - 1], [x1, z1] = pts[i], L = Math.hypot(x1 - x0, z1 - z0);
      // a straight 18 m of it, its middle 16 m or more from either end
      if (L > 18 && Math.min(run + L / 2, total - run - L / 2) > 16) {
        const tx = (x1 - x0) / L, tz = (z1 - z0) / L;
        for (const side of [1, -1]) {
          const lane = side > 0 ? park.right : park.left;
          if (!lane) continue;
          const nx = -tz * side, nz = tx * side, off = w / 2 - lane / 2 - 0.05;
          const x = (x0 + x1) / 2 + nx * off, z = (z0 + z1) / 2 + nz * off;
          // (and not where a railway crosses: the truck, nor its run up behind it)
          const yaw = side > 0 ? Math.atan2(tx, tz) : Math.atan2(-tx, -tz), sy = Math.sin(yaw), cy = Math.cos(yaw);
          let rail = false;
          for (let lz = -runUp; lz <= 10 && nearTrack && !rail; lz += 3) rail = nearTrack(x + sy * lz, z + cy * lz, 6);
          // nor where anything solid stands on it or its run up (a wall, a shelter, a building's corner)
          if (!rail) near = solids.filter((c) => c.maxX > x - 40 && c.minX < x + 40 && c.maxZ > z - 40 && c.minZ < z + 40);
          for (let lz = -runUp; lz <= 7 && !rail; lz += 1.5) {
            for (const d of [0, 1.2, -1.2]) rail ||= blocked(x + sy * lz + cy * d, z + cy * lz - sy * d);
          }
          // nor over a post at the curb (a lamp post, a pole, a shelter's), nor on a block shut for road work
          for (let lz = -7; lz <= 7 && !rail; lz += 1.5) rail = posted(x + sy * lz, z + cy * lz, 1.4);
          rail ||= shut(x, z);
          if (!rail) all.push({ x, z, yaw, k: hash(x, z, seed) });
        }
      }
      run += L;
    }
  }
  all.sort((p, q) => p.k - q.k);
  for (const c of all) {
    if (out.length >= most) break;
    if (out.every((o) => Math.hypot(o.x - c.x, o.z - c.z) > apart) && avoid.every((o) => Math.hypot(o.x - c.x, o.z - c.z) > 60)) out.push(c);
  }
  return out;
}

async function buildTruckRigs(group, nearTrack = null, solids = [], keep = null) {
  let docks = [], slips = [];
  try { docks = JSON.parse(new TextDecoder().decode(await asset('data/truck-docks.json'))).docks || []; } catch (e) { log(`[rigs] no dock data: ${e}`); }
  try { slips = JSON.parse(new TextDecoder().decode(await asset('data/boat-docks.json'))).slips || []; } catch (e) { log(`[rigs] no launches: ${e}`); }
  // the semis: each backed to its dock, straight
  const semis = [];
  for (let i = 0; i + 3 < docks.length; i += 4) {
    const [dx, dz, yaw, flat] = docks.slice(i, i + 4);
    const kind = flat ? 'flatbed' : 'van';
    const s = TRAILERS[kind], sn = Math.sin(yaw), cs = Math.cos(yaw);
    const hx = dx - sn * s.rear, hz = dz - cs * s.rear;
    const k = Math.floor(hash(dx, dz, 3) * 1000);
    semis.push({ kind: 'semi', trailer: kind, x: hx - sn * TRACTOR.kingpin, z: hz - cs * TRACTOR.kingpin, yaw, tyaw: yaw,
      hex: paintFor('tractor', k), thex: paintFor(kind, k >> 3), home: null, gone: false, cols: null });
  }
  // the pickups' trailers: a boat by each launch with a lot near it, cargo trailers in a few of the biggest lots
  const towed = [];
  const lots = PARKING_LOTS.filter((r) => r[0].length >= 3);
  const centre = (r) => { let x = 0, z = 0; for (const p of r[0]) { x += p.x; z += p.z; } return [x / r[0].length, z / r[0].length]; };
  const used = new Set();
  const seenSlip = [];
  for (let i = 0; i + 1 < slips.length; i += 2) {
    const sx = slips[i], sz = slips[i + 1];
    if (seenSlip.some(([x, z]) => Math.hypot(x - sx, z - sz) < 120)) continue;
    seenSlip.push([sx, sz]);
    let best = null, bestD = 220;
    for (const r of lots) {
      if (used.has(r)) continue;
      const [x, z] = centre(r), d = Math.hypot(x - sx, z - sz);
      if (d < bestD && lotArea(r[0]) > 600) { bestD = d; best = r; }
    }
    if (!best) continue;
    const at = lotRig(best, 'boat', towed.length);
    if (!at) continue;
    used.add(best);
    towed.push({ trailer: 'boat', ...at, thex: paintFor('boat', towed.length + 2) });
  }
  const big = lots.filter((r) => !used.has(r) && lotArea(r[0]) > 9000).sort((a, b) => hash(...centre(a), 11) - hash(...centre(b), 11));
  for (const r of big.slice(0, 10)) {
    if (towed.filter((t) => t.trailer === 'cargo').length >= 6) break;
    const at = lotRig(r, 'cargo', towed.length);
    if (at) towed.push({ trailer: 'cargo', ...at, thex: paintFor('cargo', towed.length) });
  }
  for (const t of towed) {
    const sn = Math.sin(t.yaw), cs = Math.cos(t.yaw);
    t.hx = t.x + sn * PICKUP_HITCH; t.hz = t.z + cs * PICKUP_HITCH; t.tyaw = t.yaw; t.gone = false;
    t.home = [t.x, t.z, t.yaw];
  }
  for (const s of semis) s.home = [s.x, s.z, s.yaw];
  // the rollbacks at the curb, beds down: ramps (`rollbackTop`)
  const rollbacks = rollbackSpots(9, nearTrack, solids, 17, 30, 320, [], keep).map((r, k) => {
    const [pitch, roll] = groundTilt(r.x, r.z, r.yaw, 9, 2.2);
    return { ...r, pitch, roll, y: groundHeight(r.x, r.z), hex: ROLLBACK_PAINTS[k % ROLLBACK_PAINTS.length], home: [r.x, r.z, r.yaw], gone: false };
  });

  const SPARE = 10, LOOSE = 8; // rigs the player leaves somewhere new
  const drawer = createRigDrawer(group, {
    tractor: semis.length + SPARE, van: semis.length + SPARE, flatbed: semis.length + SPARE,
    boat: towed.length + SPARE, boattrailer: towed.length + SPARE, runabout: 12, cargo: towed.length + SPARE,
    boatramp: LOOSE, flatramp: LOOSE, cargoramp: LOOSE, vanramp: LOOSE, lumber: LOOSE, rollback: rollbacks.length + SPARE
  });
  // the boxes: a semi's tractor and trailer; a pickup's trailer (the pickup is parked-cars.js's)
  const colliders = [];
  const obb = (cx, cz, yaw, hx, hz, top) => {
    const cs = Math.cos(yaw), sn = Math.sin(yaw), g = groundHeight(cx, cz);
    const ex = Math.abs(cs) * hx + Math.abs(sn) * hz, ez = Math.abs(sn) * hx + Math.abs(cs) * hz;
    return { minX: cx - ex, maxX: cx + ex, minZ: cz - ez, maxZ: cz + ez, minY: g, maxY: g + top, solid: true, obb: { cx, cz, hx, hz, cs, sn } };
  };
  const boxesOf = (r) => {
    const cols = [];
    if (r.kind === 'semi') cols.push(obb(r.x, r.z, r.yaw, TRACTOR.halfW, TRACTOR.halfL, 4.2));
    if (!r.trailer) return cols; // (a tractor that left its trailer somewhere)
    const s = TRAILERS[r.trailer], hx = r.kind === 'semi' ? r.x + Math.sin(r.yaw) * TRACTOR.kingpin : r.hx, hz = r.kind === 'semi' ? r.z + Math.cos(r.yaw) * TRACTOR.kingpin : r.hz;
    cols.push(obb(hx + Math.sin(r.tyaw) * s.mid, hz + Math.cos(r.tyaw) * s.mid, r.tyaw, s.halfW, s.halfL, r.trailer === 'van' ? 4.1 : r.trailer === 'boattrailer' ? s.top : 2.4));
    cols[cols.length - 1].emptyBoatTrailer = r.trailer === 'boattrailer';
    return cols;
  };
  const rebox = (r) => {
    const fresh = boxesOf(r);
    for (const c of fresh) c.rig = r; // (which rig a car hit: knockBoat)
    if (r.cols && r.cols.length !== fresh.length) { for (const c of r.cols) c.maxY = -Infinity; r.cols = null; }
    if (!r.cols) { r.cols = fresh; colliders.push(...fresh); return; }
    r.cols.forEach((c, i) => Object.assign(c, fresh[i]));
  };
  for (const r of [...semis, ...towed]) rebox(r);
  // a parked rollback's: the cab and the hood (solid; their tops are driven over), and thin walls under its bed's
  // edges where the bed's high enough to be driven into from the side (made again where it's moved to: the same boxes)
  const reboxRollback = (r) => {
    const R = ROLLBACK, sn = Math.sin(r.yaw), cs = Math.cos(r.yaw), up = Math.sin(r.pitch);
    const at = (lz) => [r.x + sn * lz, r.z + cs * lz];
    const fresh = [];
    // (the cab's under the bed's head, which overhangs it: its box starts past the head, and comes up only to where a
    // car driven up the bed is well above it; the cab's roof above that is rampTop's)
    const cab = obb(...at((R.head + 0.3 + R.cabFront) / 2), r.yaw, R.halfW, (R.cabFront - R.head - 0.3) / 2, 0);
    cab.maxY = r.y + R.roof - 1.3 + up * (R.head + 0.3);
    const hood = obb(...at((R.cabFront + R.nose) / 2), r.yaw, R.halfW - 0.1, (R.nose - R.cabFront) / 2, 0);
    hood.maxY = r.y + R.hoodY + up * R.nose;
    fresh.push(cab, hood);
    for (let z = R.tail + 1; z < R.head; z += 1.2) {
      const h = rollbackDeck(z);
      if (h < 0.45) continue;
      for (const sx of [-1, 1]) {
        const c = obb(r.x + sn * z + cs * sx * (R.bedW / 2 + 0.02), r.z + cs * z - sn * sx * (R.bedW / 2 + 0.02), r.yaw, 0.06, 0.6, 0);
        c.maxY = r.y + h - 0.15 + up * z; c.thin = true; c.rampSide = true; delete c.solid;
        fresh.push(c);
      }
    }
    for (const c of fresh) c.rollback = r;
    if (!r.cols) { r.cols = fresh; colliders.push(...fresh); return; }
    r.cols.forEach((c, i) => { for (const k of Object.keys(c)) delete c[k]; Object.assign(c, fresh[i]); });
  };
  for (const r of rollbacks) reboxRollback(r);
  let changed = true;
  const launched = []; // boats off their trailers the player left floating: { x, z, yaw, thex }
  const pose = {};
  function redraw() {
    drawer.begin();
    for (const r of semis) {
      if (r.gone) continue;
      const [pitch, roll] = groundTilt(r.x, r.z, r.yaw, 6, 2.2);
      r.paint ??= rgbOf(r.hex); r.tpaint ??= rgbOf(r.thex);
      drawer.draw('tractor', r.x, groundHeight(r.x, r.z), r.z, r.yaw, pitch, roll, r.paint);
      if (!r.trailer) continue;
      const hx = r.x + Math.sin(r.yaw) * TRACTOR.kingpin, hz = r.z + Math.cos(r.yaw) * TRACTOR.kingpin;
      trailerPose(r.trailer, hx, hz, r.tyaw, pose);
      drawer.draw(r.trailer, pose.x, pose.y, pose.z, pose.yaw, pose.pitch, pose.roll, r.tpaint);
    }
    for (const t of towed) {
      if (t.gone) continue;
      t.tpaint ??= rgbOf(t.thex);
      trailerPose(t.trailer, t.hx, t.hz, t.tyaw, pose);
      drawer.draw(t.trailer, pose.x, pose.y, pose.z, pose.yaw, pose.pitch, pose.roll, t.tpaint);
    }
    for (const l of loose) drawLoose(l);
    for (const r of rollbacks) {
      if (r.gone) continue;
      r.paint ??= rgbOf(r.hex);
      drawer.draw('rollback', r.x, r.y, r.z, r.yaw, r.pitch, r.roll, r.paint);
    }
    for (const b of launched) {
      b.paint ??= rgbOf(b.thex);
      drawer.draw('runabout', b.x, (b.dry ? b.y : waterLevel(b.x, b.z) ?? b.y) - RUNABOUT.waterline, b.z, b.yaw, b.dry ? b.pitch : 0, b.dry ? b.roll : 0, b.paint);
    }
    drawer.end();
  }
  // The trailers unhitched by the player (main.js), each a ramp once there's room (RAMPS): { trailer, hx, hz, yaw, thex,
  // v (still rolling), open (0 to 1, its ramp coming down), side (-1 a ramp at its back, 1 its front), profile (what's
  // driven on: [metres along it, height], by its place from the front), cols }. `hooks`: main.js puts its boxes among the
  // city's and takes them out; `clear(x, z, r, y)`: nothing solid stands there (controllers.js)
  const loose = [], hooks = { add() {}, remove() {}, clear: () => true };
  const boxAt = (l, lx, lz, hx, hz, maxY) => {
    const sn = Math.sin(l.yaw), cs = Math.cos(l.yaw), cx = l.hx + sn * lz + cs * lx, cz = l.hz + cs * lz - sn * lx;
    const c = obb(cx, cz, l.yaw, hx, hz, 0);
    c.minY -= 1;
    c.maxY = maxY;
    c.thin = true; // (nobody's roof: rampTop is)
    return c;
  };
  const setCols = (l, cols) => { hooks.remove(l.cols || []); l.cols = cols; hooks.add(cols); };
  function closedCols(l) {
    const s = TRAILERS[l.trailer], g = groundHeight(l.hx + Math.sin(l.yaw) * s.mid, l.hz + Math.cos(l.yaw) * s.mid);
    // (a semi's: its nose stands over where the tractor backs in)
    const front = s.dual ? -1.35 : s.front;
    const cols = [boxAt(l, 0, (front + s.rear) / 2, s.halfW, (front - s.rear) / 2, g + s.top)];
    cols[0].emptyBoatTrailer = l.trailer === 'boattrailer';
    return cols;
  }
  function unhitch(t) {
    if (loose.length >= LOOSE) { const old = loose.shift(); hooks.remove(old.cols || []); }
    const l = { ...t, open: 0, side: 0, profile: null, cols: null, paint: rgbOf(t.thex), at: 0 };
    loose.push(l);
    if (!(Math.abs(l.v) > 0.3)) { l.v = 0; setCols(l, closedCols(l)); }
    changed = true;
    return l;
  }
  function hitch(l) {
    loose.splice(loose.indexOf(l), 1);
    hooks.remove(l.cols || []);
    changed = true;
    return { trailer: l.trailer, thex: l.thex, tyaw: l.yaw };
  }
  // one whose coupler is by (x, z), that a pickup or a semi heading `yaw` can take
  function looseNear(x, z, yaw, semi) {
    let best = null, bestD = Infinity;
    for (const l of loose) {
      if (!!TRAILERS[l.trailer].dual !== semi || Math.abs(wrap(l.yaw - yaw)) > 1.3) continue;
      const d = Math.hypot(l.hx - x, l.hz - z);
      if (d < (l.side > 0 && RAMPS[l.trailer]?.len ? RAMPS[l.trailer].len + 4 : 4) && d < bestD) { bestD = d; best = l; }
    }
    return best;
  }
  function stepLoose(l, dt, vehicles, traffic) {
    const s = TRAILERS[l.trailer], R = RAMPS[l.trailer], sn = Math.sin(l.yaw), cs = Math.cos(l.yaw);
    if (l.v) {
      // let go on the move, it rolls on and slows to a stop (coasting free when slung fast), or against something
      const d = l.v * Math.min(dt, 0.05), end = d > 0 ? s.front + 0.8 : s.rear - 0.8;
      const fx = l.hx + sn * (end + d), fz = l.hz + cs * (end + d);
      // (nor through a vehicle: the truck that let it go braking ahead of it, a car in traffic; met anywhere across
      // the trailer's end, its corners as well as its middle)
      const meets = (x, z, yaw, hw, hl) => {
        const vs = Math.sin(yaw), vc = Math.cos(yaw);
        for (const k of [-1, 0, 1]) {
          const dx = fx + cs * s.halfW * k - x, dz = fz - sn * s.halfW * k - z;
          if (Math.abs(dx * vc - dz * vs) < hw + 0.2 && Math.abs(dx * vs + dz * vc) < hl + 0.2) return true;
        }
        return false;
      };
      let into = null, closing = 0;
      for (const v of vehicles) {
        if (!v.chassisPivot || carDamage.dead(v)) continue;
        const c = Math.sign(l.v) * (l.v - (v.speed || 0) * Math.cos(v.heading - l.yaw));
        if (c >= 0.5 && meets(v.position.x, v.position.z, v.heading, v.boxW ?? 0.95, v.boxL ?? 2.3)) { into = v; closing = c; break; }
      }
      for (let i = 0; !into && i < traffic.length; i++) {
        const v = traffic[i];
        if (!v.edge || carDamage.dead(v) || Math.abs(v.x - fx) > 12 || Math.abs(v.z - fz) > 12) continue;
        const yaw = v.yaw + (v.yawOffset || 0), long = v.bodyType === 'semi' || v.bodyType === 'rollback' || v.bus;
        const c = Math.sign(l.v) * (l.v - (v.speed || 0) * Math.cos(yaw - l.yaw));
        if (c >= 0.5 && meets(v.x, v.z, yaw, long ? 1.3 : 0.95, long ? 5 : 2.3)) { into = v; closing = c; }
      }
      if (into) {
        carDamage.hit({ a: into, b: l, speed: closing });
        // the knock of it, and what it hit pushed along by it (a car in traffic only brakes, as it does for a crash)
        hooks.hit?.(fx, groundHeight(fx, fz) + 0.7, fz, closing);
        if (into.chassisPivot) {
          const push = closing * s.mass / (s.mass + (into.drive?.mass || 1500)) * Math.sign(l.v), vs = Math.sin(into.heading), vc = Math.cos(into.heading);
          const px = sn * push, pz = cs * push, along = px * vs + pz * vc;
          into.speed = (into.speed || 0) + along;
          into.vx = (into.vx || 0) + px - vs * along; into.vz = (into.vz || 0) + pz - vc * along;
        } else into.speed = Math.max(0, (into.speed || 0) - closing * 0.5);
        l.v = 0;
      } else if (hooks.clear(fx, fz, 0.9, groundHeight(l.hx, l.hz))) { l.hx += sn * d; l.hz += cs * d; } else l.v = 0;
      l.v = Math.sign(l.v) * Math.max(0, Math.abs(l.v) - (Math.abs(l.v) > 6 ? 2.5 : 5) * dt);
      changed = true;
      if (!l.v) setCols(l, closedCols(l));
      return;
    }
    if (!R || l.open >= 1 || l.side === null) return;
    const at = (lz, lx = 0) => [l.hx + sn * lz + cs * lx, l.hz + cs * lz - sn * lx];
    const free = (from, to) => { for (let z = from; z <= to; z += 1.2) if (!hooks.clear(...at(z), 1.0, groundHeight(...at(z)))) return false; return true; };
    if (!l.side) {
      if ((l.at -= dt) > 0) return;
      l.at = 1;
      if (!R.len) l.side = 1;
      else if (free(s.rear - R.len, s.rear - 1.4)) l.side = -1;
      else if (free(s.front + 1.4, s.front + R.len)) l.side = 1;
      else { if ((l.tries = (l.tries || 0) + 1) > 30) l.side = null; return; }
    }
    if (!l.open) {
      // not onto a vehicle (the one that towed it, above all)
      const [z0, z1] = R.len ? (l.side < 0 ? [s.rear - R.len, s.rear] : [s.front, s.front + R.len]) : [s.rear, R.lead];
      for (const v of vehicles) {
        const dx = v.position.x - l.hx, dz = v.position.z - l.hz, lz = dx * sn + dz * cs, lx = dx * cs - dz * sn;
        if (Math.abs(lx) < R.half + (v.boxL ?? 2.2) && lz > z0 - (v.boxL ?? 2.2) - 0.4 && lz < z1 + (v.boxL ?? 2.2) + 0.4) return;
      }
      if (l.trailer === 'flatbed') {
        for (const side of [1, -1]) {
          const [cx, cz] = at(-6.3, side * 3.1);
          if ([-11.5, -6.3, -1].every((z) => hooks.clear(...at(z, side * 3.1), 1.2, groundHeight(...at(z, side * 3.1))))) { l.load = { side, x: cx, z: cz }; break; }
        }
      }
    }
    l.open = Math.min(1, l.open + dt / 1.1);
    changed = true;
    if (l.open >= 1) openUp(l);
  }
  function openUp(l) {
    const s = TRAILERS[l.trailer], R = RAMPS[l.trailer], cols = [];
    const P = trailerPose(l.trailer, l.hx, l.hz, l.yaw, {});
    const sn = Math.sin(l.yaw), cs = Math.cos(l.yaw);
    const ground = (lz, lx = 0) => groundHeight(l.hx + sn * lz + cs * lx, l.hz + cs * lz - sn * lx);
    const up = (lz, h) => P.y + Math.sin(P.pitch) * lz + Math.cos(P.pitch) * h;
    if (R.len) {
      const roof = [[R.rear, up(R.rear, R.deck)], [R.front, up(R.front, R.deck)]];
      const a = rampFoot(l, P);
      l.profile = l.side < 0 ? [[a.z, a.y], ...roof] : [...roof, [a.z, a.y]];
      const front = s.dual ? -1.35 : s.front;
      cols.push(boxAt(l, 0, (front + s.rear) / 2, s.halfW, (front - s.rear) / 2, Math.min(roof[0][1], roof[1][1]) - 1.2));
    } else {
      const h = (z) => up(z, noseDown(R, s.axle, z));
      l.profile = [[R.to, h(R.to)], [R.from, h(R.from)], [R.lead, ground(R.lead) + 0.02]];
      // its high end, met from behind
      cols.push(boxAt(l, 0, R.to - 0.06, R.half, 0.06, h(R.to) - 0.5));
    }
    // its sides, under the edge of what's driven on
    for (let i = 0; i + 1 < l.profile.length; i++) {
      const [z0, y0] = l.profile[i], [z1, y1] = l.profile[i + 1];
      if (R.len && Math.abs(y0 - y1) < 0.8) continue; // (the box itself)
      const n = Math.max(1, Math.ceil((z1 - z0) / 1.2));
      for (let j = 0; j < n; j++) {
        const z = z0 + (z1 - z0) * (j + 0.5) / n, y = y0 + (y1 - y0) * (j + 0.5) / n, h = y - ground(z);
        if (h < 0.4 || h > 2.4) continue;
        for (const sx of [-1, 1]) cols.push(Object.assign(boxAt(l, sx * (R.half + 0.07), z, 0.06, (z1 - z0) / n / 2, y - 0.15), { rampSide: true }));
      }
    }
    if (l.load) {
      const c = boxAt(l, l.load.side * 3.1, -6.3, 1.2, 6.8, 0);
      c.maxY = ground(-6.3, l.load.side * 3.1) + 1.5;
      delete c.thin;
      cols.push(c);
    }
    setCols(l, cols);
    log(`[rigs] a ${l.trailer} trailer is a ramp`);
  }
  // where a closed one's ramp comes down: { z, y } its foot, `a` its angle
  function rampFoot(l, P) {
    const R = RAMPS[l.trailer], hz = l.side < 0 ? R.rear : R.front;
    const sn = Math.sin(l.yaw), cs = Math.cos(l.yaw);
    const y0 = P.y + Math.sin(P.pitch) * hz + Math.cos(P.pitch) * R.deck;
    let z = hz + l.side * R.len * 0.94, y = 0;
    for (let i = 0; i < 4; i++) {
      y = groundHeight(l.hx + sn * z, l.hz + cs * z) + 0.02;
      z = hz + l.side * Math.sqrt(Math.max(1, R.len * R.len - (y0 - y) ** 2));
    }
    return { z, y, hz, y0, a: Math.atan2(y0 - y, Math.abs(z - hz)) };
  }
  function drawLoose(l) {
    const R = RAMPS[l.trailer], s = TRAILERS[l.trailer], tipped = TIPPED[l.trailer];
    const P = trailerPose(l.trailer, l.hx, l.hz, l.yaw, pose), e = l.open * l.open * (3 - 2 * l.open);
    if (tipped && l.open > 0) {
      const back = R.nose * (1 - e);
      drawer.draw(tipped, P.x, P.y + back * s.axle * 0.98, P.z, P.yaw, P.pitch + back, P.roll, l.paint);
      if (l.load) {
        const [pitch, roll] = groundTilt(l.load.x, l.load.z, l.yaw, 10, 2.2), y = groundHeight(l.load.x, l.load.z);
        drawer.draw('lumber', l.load.x + Math.sin(l.yaw) * 6.3, y + Math.sin(pitch) * 6.3 + 0.02, l.load.z + Math.cos(l.yaw) * 6.3, l.yaw, pitch, roll, l.paint);
      }
      return;
    }
    drawer.draw(l.trailer, P.x, P.y, P.z, P.yaw, P.pitch, P.roll, l.paint);
    if (R?.len && l.side) {
      const f = rampFoot(l, P), sn = Math.sin(l.yaw), cs = Math.cos(l.yaw);
      // (swung over from lying along its roof)
      drawer.draw(l.trailer + 'ramp', l.hx + sn * f.hz, f.y0 + 0.17 * (1 - e), l.hz + cs * f.hz, l.side < 0 ? l.yaw : l.yaw + Math.PI, f.a * e - (Math.PI - 0.02) * (1 - e), 0, l.paint);
    }
  }
  // (as traffic goes round it)
  // (and its ramp, once it's down)
  function bodyOf(l) {
    const s = TRAILERS[l.trailer], b = l.body ??= { position: {} }, p = l.profile;
    const z0 = Math.min(s.mid - s.halfL, p ? p[0][0] : Infinity), z1 = Math.max(s.mid + s.halfL, p ? p[p.length - 1][0] : -Infinity);
    b.boxW = Math.max(s.halfW, p ? RAMPS[l.trailer].half : 0); b.boxL = (z1 - z0) / 2;
    const mid = (z0 + z1) / 2;
    b.position.x = l.hx + Math.sin(l.yaw) * mid; b.position.z = l.hz + Math.cos(l.yaw) * mid;
    b.position.y = groundHeight(b.position.x, b.position.z);
    b.heading = l.yaw;
    return b;
  }
  // the top of one at (x, z) for something at height `y`, or -Infinity; `wide`: how far past its edges something
  // centred there still overlaps it (a car's half-width: it's up on it once any of it is over it, not driven into it)
  function rampTop(x, z, y, wide = 0) {
    let top = Math.max(rollbackTop(rollbacks, x, z, y, wide), moving ? rollbackTop(moving(), x, z, y, wide) : -Infinity);
    for (const l of loose) {
      if (!l.profile) continue;
      const dx = x - l.hx, dz = z - l.hz;
      if (dx * dx + dz * dz > 1000) continue;
      const sn = Math.sin(l.yaw), cs = Math.cos(l.yaw), lz = dx * sn + dz * cs, p = l.profile;
      if (Math.abs(dx * cs - dz * sn) > RAMPS[l.trailer].half + wide || lz < p[0][0] || lz > p[p.length - 1][0]) continue;
      for (let i = 0; i + 1 < p.length; i++) {
        if (lz > p[i + 1][0]) continue;
        const h = p[i][1] + (p[i + 1][1] - p[i][1]) * (lz - p[i][0]) / (p[i + 1][0] - p[i][0]);
        // (far over someone beside or under it)
        if (!(h > y + 1.2)) top = Math.max(top, h);
        break;
      }
    }
    return top;
  }
  // each frame: a pickup's trailer follows its pickup if a crash shoved it (parked-cars.js `nearest` finds it, `host`)
  // (`tow`: where the vehicles are that a loose trailer waits to be clear of; `dt`; `traffic`, the cars out on the road
  // one slung may roll into)
  function update(parked, dt = 0, vehicles = [], traffic = []) {
    for (const l of loose) stepLoose(l, dt, vehicles, traffic);
    if (parked) {
      for (const t of towed) {
        if (t.gone) continue;
        const host = parked.nearest(t.x, t.z, 1.5);
        if (!host || host.gone || host.kind !== 'pickup') continue;
        if (Math.abs(host.x - t.x) + Math.abs(host.z - t.z) + Math.abs(wrap(host.yaw - t.yaw)) < 1e-4) continue;
        t.x = host.x; t.z = host.z; t.yaw = host.yaw;
        const hx = t.x + Math.sin(t.yaw) * PICKUP_HITCH, hz = t.z + Math.cos(t.yaw) * PICKUP_HITCH;
        const tr = { yaw: t.tyaw, ax: t.hx - Math.sin(t.tyaw) * TRAILERS[t.trailer].axle, az: t.hz - Math.cos(t.tyaw) * TRAILERS[t.trailer].axle };
        towStep(tr, hx, hz, TRAILERS[t.trailer].axle);
        t.hx = hx; t.hz = hz; t.tyaw = tr.yaw;
        rebox(t);
        changed = true;
      }
    }
    if (changed) { changed = false; redraw(); }
  }
  // the semi whose cab is within `reach` of (x, z) (how far from the cab's sides, not its middle)
  function nearest(x, z, reach) {
    let best = null, bestD = reach;
    for (const r of semis) {
      if (r.gone) continue;
      const cs = Math.cos(r.yaw), sn = Math.sin(r.yaw), dx = x - r.x, dz = z - r.z;
      const lx = Math.abs(dx * cs - dz * sn) - TRACTOR.halfW, lz = Math.abs(dx * sn + dz * cs) - TRACTOR.halfL;
      const d = Math.hypot(Math.max(0, lx), Math.max(0, lz));
      if (d < bestD) { bestD = d; best = r; }
    }
    return best ? { rig: best, d: bestD, x: best.x, z: best.z, yaw: best.yaw } : null;
  }
  const hide = (r) => { r.gone = true; for (const c of r.cols) c.maxY = -Infinity; changed = true; };
  const lookOf = (r) => ({ kind: r.kind === 'semi' ? 'semi' : 'pickup', trailer: r.trailer, hex: r.hex, thex: r.thex, style: 0 });
  function take(r) {
    hide(r);
    return { look: lookOf(r), x: r.x, z: r.z, yaw: r.yaw, tyaw: r.tyaw };
  }
  // the semi the player drove, left at (x, z) heading yaw, its trailer at tyaw; a spare one if it wasn't one of these
  function leave(look, x, z, yaw, tyaw) {
    let r = semis.find((s) => s.gone && s.trailer === look.trailer && s.hex === look.hex && s.thex === look.thex);
    if (!r) {
      if (semis.length >= drawer.meshes.tractor.instanceMatrix.count) return [];
      semis.push(r = { kind: 'semi', trailer: look.trailer, hex: look.hex, thex: look.thex, home: null });
    }
    Object.assign(r, { x, z, yaw, tyaw, gone: false, paint: null, tpaint: null });
    const fresh = !r.cols;
    rebox(r);
    if (!fresh) for (const c of r.cols) c.maxY = groundHeight((c.minX + c.maxX) / 2, (c.minZ + c.maxZ) / 2) + 4;
    changed = true;
    return r.cols;
  }
  // a pickup with a trailer hitched, parked at (x, z): its trailer
  function trailerAt(x, z) {
    return towed.find((t) => !t.gone && Math.hypot(t.x - x, t.z - z) < 1.5) || null;
  }
  function takeTrailer(t) {
    hide(t);
    return { trailer: t.trailer, thex: t.thex, tyaw: t.tyaw };
  }
  // a pickup the player leaves parked with its trailer
  function leaveTrailer(look, x, z, yaw, tyaw) {
    // (a boat's trailer comes back as it is now, its boat on it or launched)
    const same = (a, b) => a === b || (a.startsWith('boat') && b.startsWith('boat'));
    let t = towed.find((o) => o.gone && same(o.trailer, look.trailer) && o.thex === look.thex);
    if (t) t.trailer = look.trailer;
    if (!t) {
      if (towed.filter((o) => o.trailer === look.trailer).length >= drawer.meshes[look.trailer].instanceMatrix.count) return [];
      towed.push(t = { trailer: look.trailer, thex: look.thex, home: null });
      t.kind0 = look.trailer;
    }
    const sn = Math.sin(yaw), cs = Math.cos(yaw);
    Object.assign(t, { x, z, yaw, tyaw, hx: x + sn * PICKUP_HITCH, hz: z + cs * PICKUP_HITCH, gone: false, tpaint: null });
    const fresh = !t.cols;
    rebox(t);
    if (!fresh) for (const c of t.cols) c.maxY = groundHeight((c.minX + c.maxX) / 2, (c.minZ + c.maxZ) / 2) + Math.min(2.4, TRAILERS[t.trailer].top);
    changed = true;
    return t.cols;
  }
  // The boats (launching and loading: controllers.js, main.js). One on a left trailer that's far enough in the water
  // to float off, its hull within `reach` of (x, z)
  function boatAfloat(x, z, reach) {
    let best = null;
    for (const t of towed) {
      if (t.gone || t.trailer !== 'boat') continue;
      const at = boatOff(t.hx, t.hz, t.tyaw);
      const d = at ? hullDistance(x, z, at.fromX, at.fromZ, t.tyaw) : Infinity;
      if (d < reach && (!best || d < best.d)) best = { t, at, d, x: at.fromX, z: at.fromZ, thex: t.thex };
    }
    return best;
  }
  function setBoat(t, on) {
    t.trailer = on ? 'boat' : 'boattrailer';
    rebox(t);
    changed = true;
  }
  // a left trailer with no boat, its bunks within `reach` of (x, z) and in the water
  function emptyTrailer(x, z, reach) {
    return towed.find((t) => !t.gone && t.trailer === 'boattrailer' && bunksNear(t.hx, t.hz, t.tyaw, x, z, reach)) || null;
  }
  function nearestBoat(x, z, reach) {
    let best = null;
    for (const b of launched) {
      const d = hullDistance(x, z, b.x, b.z, b.yaw);
      if (d < reach && (!best || d < best.d)) best = { b, d, x: b.x, z: b.z };
    }
    return best;
  }
  // (`dry`: beached ashore at { y, pitch, roll })
  function floatBoat(x, z, yaw, thex, dry = null) {
    if (launched.length >= 12) launched.shift();
    launched.push({ x, z, yaw, thex, y: dry ? dry.y : waterLevel(x, z) ?? 0, dry: !!dry, pitch: dry?.pitch || 0, roll: dry?.roll || 0 });
    changed = true;
  }
  // A parked rig's boat knocked off its trailer by a car hitting it (controllers.js): left beside the trailer where it
  // sat, sliding off the way it was shoved (vx, vz) and down onto the ground (driftBoats settles it), a loose boat
  // as one let off it is; answers whether there was one
  function knockBoat(r, vx, vz) {
    if (r.kind === 'semi' || r.trailer !== 'boat' || r.gone) return false;
    setBoat(r, false);
    dropBoat(r.hx, r.hz, r.tyaw, r.thex, vx, vz);
    return true;
  }
  // the boat of a trailer hitched at (hx, hz) heading `yaw` left beside it, sliding (vx, vz) (a traffic rig's too: traffic.js)
  function dropBoat(hx, hz, yaw, thex, vx, vz) {
    const x = hx + Math.sin(yaw) * RUNABOUT.mid, z = hz + Math.cos(yaw) * RUNABOUT.mid;
    floatBoat(x, z, yaw, thex, { y: groundHeight(x, z) + 0.75, pitch: 0, roll: 0 });
    const b = launched[launched.length - 1];
    Object.assign(b, { settle: true, vx, vz, w: (Math.random() - 0.5) * 1.5 });
    log('[rigs] a boat knocked off its trailer');
  }
  function liftBoat(b) {
    const i = launched.indexOf(b);
    if (i >= 0) launched.splice(i, 1);
    changed = true;
  }
  // how far to move the player's boat at (x, z) to clear the ones floating, or null
  function collide(x, z, heading, kind, self = null) {
    const push = { x: 0, z: 0 }, len = kind === 'motorboat' ? 2 : 1, wide = kind === 'motorboat' ? 1.0 : 0.45;
    for (const b of launched) {
      if (b === self || Math.hypot(b.x - x, b.z - z) > 7) continue;
      for (const s of [-len, 0, len]) for (const o of [-2, 0, 2]) {
        const dx = x + Math.sin(heading) * s - b.x - Math.sin(b.yaw) * o, dz = z + Math.cos(heading) * s - b.z - Math.cos(b.yaw) * o;
        const d = Math.hypot(dx, dz), r = wide + 1.0;
        if (d < r && d > 1e-4) { push.x += dx / d * (r - d); push.z += dz / d * (r - d); }
      }
    }
    return push.x || push.z ? push : null;
  }
  // a reloaded game whose player was in a semi: the one of its kind nearest them is the one they're in
  function claim(look, x, z) {
    let best = null, bestD = Infinity;
    for (const r of look.kind === 'semi' ? semis : towed) {
      if (r.gone || r.trailer !== look.trailer || r.hex !== look.hex || r.thex !== look.thex) continue;
      const d = (r.x - x) ** 2 + (r.z - z) ** 2;
      if (d < bestD) { bestD = d; best = r; }
    }
    if (best && look.kind === 'semi') hide(best);
  }
  // every rig back where it was parked (Reset game)
  function home() {
    launched.length = 0;
    for (const l of loose) hooks.remove(l.cols || []);
    loose.length = 0;
    for (const r of [...semis, ...towed]) {
      if (r.kind0 || (r.trailer === 'boattrailer')) r.trailer = r.kind0 === 'cargo' ? 'cargo' : 'boat';
      if (!r.home) { if (!r.gone) hide(r); continue; }
      [r.x, r.z, r.yaw] = r.home;
      r.tyaw = r.yaw;
      if (r.kind !== 'semi') { r.hx = r.x + Math.sin(r.yaw) * PICKUP_HITCH; r.hz = r.z + Math.cos(r.yaw) * PICKUP_HITCH; }
      r.gone = false;
      rebox(r);
    }
    heldRollback = null;
    for (const r of rollbacks) {
      if (r.home) standRollback(r, ...r.home);
      else if (!r.gone) { r.gone = true; for (const c of r.cols) c.maxY = -Infinity; }
    }
    changed = true;
  }
  // where parked-cars.js parks the pickups that tow them, and keeps every other car off the rigs
  const pickupSpots = towed.map((t) => ({ x: t.x, z: t.z, yaw: t.yaw, y: 0, kind: 'pickup', rig: true }));
  const keepOut = (x, z) => {
    for (const c of colliders) {
      if (x < c.minX - 1.5 || x > c.maxX + 1.5 || z < c.minZ - 1.5 || z > c.maxZ + 1.5) continue;
      const o = c.obb, dx = x - o.cx, dz = z - o.cz;
      if (Math.abs(dx * o.cs - dz * o.sn) < o.hx + 1.6 && Math.abs(dx * o.sn + dz * o.cs) < o.hz + 1.6) return true;
    }
    for (const t of towed) if (Math.hypot(t.x - x, t.z - z) < 3.6) return true;
    // (and the curb lane clear for a run up behind a rollback's bed)
    for (const r of rollbacks) {
      const dx = x - r.x, dz = z - r.z, sn = Math.sin(r.yaw), cs = Math.cos(r.yaw), lz = dx * sn + dz * cs;
      if (Math.abs(dx * cs - dz * sn) < 2.4 && lz > ROLLBACK.tail - 24 && lz < ROLLBACK.nose + 2) return true;
    }
    return false;
  };
  // The rollbacks, driven by the player (special-vehicles.js has the driven one): stood at (x, z) facing yaw, its
  // bed down behind it a ramp there; the one parked nearest (x, z) within `reach` of its sides; taken (gone from its
  // spot, its look); left where the player got out (the one they took, moved there); a reloaded game's, gone again
  const ROLLBACK_HEX = (r) => parseInt(String(r.hex).replace('#', ''), 16);
  function standRollback(r, x, z, yaw) {
    const [pitch, roll] = groundTilt(x, z, yaw, 9, 2.2);
    Object.assign(r, { x, z, yaw, pitch, roll, y: groundHeight(x, z), gone: false, paint: null });
    reboxRollback(r);
    changed = true;
  }
  let heldRollback = null;
  function nearestRollback(x, z, reach) {
    let best = null;
    for (const r of rollbacks) {
      if (r.gone) continue;
      const sn = Math.sin(r.yaw), cs = Math.cos(r.yaw), dx = x - r.x, dz = z - r.z;
      // (from beside its cab, as the other trucks are taken: not from behind its bed)
      const lx = Math.abs(dx * cs - dz * sn) - ROLLBACK.halfW, lz = dx * sn + dz * cs;
      const d = Math.hypot(Math.max(0, lx), Math.max(0, ROLLBACK.head - 1 - lz, lz - ROLLBACK.nose));
      if (d < reach && (!best || d < best.d)) best = { d, x: r.x, z: r.z, yaw: r.yaw, r };
    }
    return best;
  }
  function takeRollback(r) {
    if (heldRollback && heldRollback !== r && heldRollback.gone) standRollback(heldRollback, ...heldRollback.home);
    heldRollback = r;
    r.gone = true;
    for (const c of r.cols) c.maxY = -Infinity;
    changed = true;
    return { kind: 'rollback', hex: ROLLBACK_HEX(r) };
  }
  function leaveRollback(look, x, z, yaw) {
    // (one taken from traffic: a spare, while there's room to draw it)
    let r = heldRollback || rollbacks.find((o) => o.gone && ROLLBACK_HEX(o) === look.hex) || rollbacks.find((o) => o.gone);
    heldRollback = null;
    if (!r && rollbacks.length < drawer.meshes.rollback.instanceMatrix.count) rollbacks.push(r = { hex: '#e9e9e4', home: null });
    if (!r) return [];
    if (look.hex != null && ROLLBACK_HEX(r) !== look.hex) r.hex = '#' + look.hex.toString(16).padStart(6, '0');
    standRollback(r, x, z, yaw);
    return r.cols;
  }
  function claimRollback(look, x, z) {
    let best = null, bestD = Infinity;
    for (const r of rollbacks) {
      if (r.gone) continue;
      const d = (r.x - x) ** 2 + (r.z - z) ** 2 + (look.hex != null && ROLLBACK_HEX(r) !== look.hex ? 1e9 : 0);
      if (d < bestD) { bestD = d; best = r; }
    }
    // (not one far off: the one being driven was taken from traffic)
    if (best && bestD < 900) takeRollback(best);
  }
  redraw();
  log(`[rigs] ${rollbacks.length} rollbacks at the curb, ${semis.length} semis at docks, ${towed.filter((t) => t.trailer === 'boat').length} boats and ${towed.filter((t) => t.trailer === 'cargo').length} cargo trailers parked`);
  let moving = null;
  return { set moving(f) { moving = f; }, rollbacks, group, colliders, semis, towed, update, nearest, take, leave, nearestRollback, takeRollback, leaveRollback, claimRollback, trailerAt, takeTrailer, leaveTrailer, claim, home,
    boatAfloat, setBoat, emptyTrailer, nearestBoat, floatBoat, liftBoat, knockBoat, dropBoat, collide, loose, hooks, unhitch, hitch, looseNear, rampTop, bodyOf, boatMoved: () => { changed = true; }, launched, pickupSpots, keepOut, get count() { return semis.length + towed.length; } };
}

export {
  TRACTOR, TRAILERS, PICKUP_HITCH, TRACTOR_WHEELS, hitchOf, towStep, towStraight, wrap,
  tractorGeo, wheelGeo, TRAILER_GEO, rigMaterial, tinted, setTint, createRigDrawer, trailerPose, paintFor, rgbOf,
  buildTruckRigs, RUNABOUT, OUTBOARD, runaboutHullGeo, outboardGeo, runaboutFits, boatOff, bunksNear, hullDistance,
  ROLLBACK, rollbackDeck, rollbackGeo, rollbackTop, rollbackSpots, rollbackCab,
  // (the model makers, for special-vehicles.js)
  piece, box, cyl, rod, fender, merge, lofted, truckTyre, SHINE, PAINT, GLOSS
};
