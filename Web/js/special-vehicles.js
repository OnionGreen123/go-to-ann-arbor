import * as THREE from 'three/webgpu';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { asset, log } from '../lamp-game.js';
import { carDamage } from './car-state.js';
import { groundHeight, groundTilt, riverDepth } from './terrain.js';
import { GEO as CITY } from './city-geodata.js';
import { MOTO_SPECS } from './motorcycles.js';
import { createContactShadowMaterial } from './tsl-materials.js';
import { createVehicleHeadlight, placeVehicleHeadlight } from './vehicle-lights.js';
import { dumpTruckGeo, TRUCK_WHEELS } from './road-work.js';
import { BUS_SPEC, BUS_PAINT, buildLoftedBusBodyGeometry, buildBusSignGeometry, buildBusWheelGeo, createBusWheelMaterial, createLoftedBusMaterial } from './bus.js';
import {
  ROLLBACK, rollbackCab, rollbackGeo, rollbackSpots, piece, box, cyl, rod, merge, lofted, truckTyre, SHINE, PAINT, GLOSS,
  rigMaterial, tinted, setTint, towStep, wrap
} from './trailers.js';

// Lamp: three vehicles of their own, parked about the town to be found and driven off (as the road work's machines
// are, controllers.js `specials`, main.js):
// - a city snowplow on the road work's dump truck (road-work.js), its box full of salt and a curled blade out front
//   angled to throw to the right, the amber strobes on its cab on L; the blade shoves parked cars, wrecks and what's in
//   the road aside, sparking, rather than stopping on them (`plowStep`). At the curb of the main streets.
// - a wheel-lift tow truck on the rollback's cab (trailers.js), its body of lockers, the boom and the underlift: backed
//   up to a parked car or a wreck, G lifts its front wheels and it's towed behind, swinging on the lift as a trailer
//   does (`towStep`); G stopped sets it down, held it lets it go at any speed (`liftStep`, main.js). At the curb too.
// - a long-travel trail buggy: a tube cage and bucket seats on knobby tyres whose arms and coilovers are seen working
//   over curbs, roots and landings (`buggyStep`), barely slowed by snow (controllers.js `allTerrain`), thrown high off
//   the mountain bike trails' tabletops and set down softly. At the trailheads (data/mtb-trails.json).
// - and a city bus or a Blue Bus, taken out of traffic from beside its driver's door (traffic.js driveBus): bus.js's
//   bus, heavy and slow to get going, long in its turns. None parked about: one is only left standing where the player
//   got out of it, and a new game clears it away.

// what each is to the player's car: its name, its box against walls and cars (half width, half length), whether it's
// a machine (a truck's sound, no tumbling: controllers.js), its paint
const SPECIALS = {
  snowplow: { label: 'Snowplow', box: [1.72, 5.45], machine: true },
  wrecker: { label: 'Tow Truck', box: [1.25, 5.9], machine: true },
  // (the rollbacks are trailers.js's, parked at the curb: one driven is drawn here, and left a ramp again where it stops)
  rollback: { label: 'Rollback', box: [1.25, 5.75], machine: true },
  buggy: { label: 'Trail Buggy', box: [1.08, 2.15], machine: false },
  bus: { label: 'City Bus', box: [1.3, 6.06], machine: true }
};
// how they drive (controllers.js CAR_HANDLING, REVERSE)
const SPECIAL_HANDLING = {
  snowplow: { mass: 17500, speed: 26.8, acceleration: 2.2, powerSpeed: 8, brake: 6, grip: 6.5, cornering: 6, wheelbase: 5.3, steer: 5, roll: 0.022, pitch: 0.03 },
  rollback: { mass: 11500, speed: 29, acceleration: 2.7, powerSpeed: 10, brake: 6.2, grip: 7, cornering: 6.3, wheelbase: 5.2, steer: 5.3, roll: 0.02, pitch: 0.026 },
  wrecker: { mass: 9500, speed: 31, acceleration: 3.0, powerSpeed: 10, brake: 6.5, grip: 7, cornering: 6.5, wheelbase: 5.2, steer: 5.5, roll: 0.02, pitch: 0.028 },
  buggy: { mass: 1050, speed: 38, acceleration: 7.2, powerSpeed: 16, brake: 9, grip: 10, cornering: 9.5, wheelbase: 2.95, steer: 9, roll: 0.03, pitch: 0.045 },
  // a 40-ft hybrid bus with no one aboard: governed at 65 mph, about 30 mph in ten seconds, a slow wheel and a long
  // wheelbase, so it swings wide in a turn
  bus: { mass: 13500, speed: 29, acceleration: 1.6, powerSpeed: 7, brake: 5.8, grip: 6.5, cornering: 6, wheelbase: 7.2, steer: 4.5, lock: 0.62, roll: 0.026, pitch: 0.022 }
};
const SPECIAL_REVERSE = { snowplow: 3.5, wrecker: 3.5, rollback: 3.5, buggy: 6, bus: 3 };
const PAINTS = {
  snowplow: [0xe2761b],
  wrecker: [0xe9e9e4, 0xa31d1b, 0x1d3566, 0x1b1c1e],
  rollback: [0xe9e9e4, 0xa31d1b, 0x1d3566, 0xe0a815, 0x1b1c1e],
  buggy: [0x6f8f2a, 0xd3601d, 0xb59a6a, 0x2a5a8a],
  bus: [BUS_PAINT.city, BUS_PAINT.um]
};
const DK = 0x26282a, CH = 0xdfe2e5, STEEL = 0x55595d, AMBER = 0xf09018, RED = 0xb3141b, LAMP = 0xf3efe0, GL = 0x1b2329;
// a box with its edges and corners rounded (radius `r`)
const rbox = (w, h, d, r, hex, x, y, z, rx, ry, rz, opt) => piece(new RoundedBoxGeometry(w, h, d, 3, Math.min(r, w / 2, h / 2, d / 2) * 0.999), hex, x, y, z, rx, ry, rz, opt);

// ---------------------------------------------------------------------------------------------------------------------
// The snowplow: what's added to the dump truck (its frame, facing +z, its bumper's face at z 4.75)
// ---------------------------------------------------------------------------------------------------------------------
// (`yaw` negative: the blade's right end, the player's -x, trails, so what it meets is thrown off to the right, toward
// the curb, not into the oncoming lanes)
const BLADE = { W: 3.4, yaw: -0.42, z: 5.1, R: 0.85 };
// the moldboard's section, side on: [z, y] from its cutting edge up and over its curled top
const BLADE_SECTION = (() => {
  const out = [], cz = 0.9, cy = 0.85, R = BLADE.R;
  for (let i = 0; i <= 16; i++) {
    const t = (-70 + (130 * i) / 16) * Math.PI / 180;
    out.push([cz - R * Math.cos(t), cy + R * Math.sin(t)]);
  }
  return out;
})();
// in the blade's own frame (x across it, its middle at 0), before it's angled and set out front
function bladeParts() {
  const parts = [], OR = 0xe2761b, W = BLADE.W, S = BLADE_SECTION, n = 28;
  // the curled sheet
  const pos = [], idx = [];
  for (let j = 0; j < S.length; j++) for (let i = 0; i <= n; i++) pos.push(-W / 2 + (W * i) / n, S[j][1], S[j][0]);
  for (let j = 0; j + 1 < S.length; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const sheet = new THREE.BufferGeometry();
  sheet.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  sheet.setIndex(idx);
  sheet.computeVertexNormals();
  parts.push(piece(sheet, OR, 0, 0, 0, 0, 0, 0, GLOSS));
  // its ends, the steel cutting edge, the top's rolled lip, the ribs behind it
  for (const sx of [-1, 1]) {
    const shape = new THREE.Shape(S.map(([z, y]) => new THREE.Vector2(z, y)));
    const end = new THREE.ShapeGeometry(shape).rotateY(-Math.PI / 2).translate(sx * W / 2, 0, 0);
    parts.push(piece(end, OR));
  }
  parts.push(box(W + 0.02, 0.14, 0.06, 0x9a9ea2, 0, 0.1, S[0][0] - 0.02, 0.35, 0, 0, SHINE));
  parts.push(rod([-W / 2, S[S.length - 1][1], S[S.length - 1][0]], [W / 2, S[S.length - 1][1], S[S.length - 1][0]], 0.04, OR, GLOSS, 10));
  for (let k = 0; k < 7; k++) {
    const x = -W / 2 + 0.25 + k * (W - 0.5) / 6;
    for (let j = 0; j + 2 < S.length; j += 2) parts.push(rod([x, S[j][1], S[j][0] - 0.05], [x, S[j + 2][1], S[j + 2][0] - 0.05], 0.035, 0xb85e14));
  }
  parts.push(box(W - 0.3, 0.12, 0.1, 0xb85e14, 0, 0.55, 0.05));
  parts.push(box(W - 0.3, 0.12, 0.1, 0xb85e14, 0, 1.15, 0.02));
  // the blade guides at its ends: rods with their striped tips; the trip springs behind
  for (const sx of [-1, 1]) {
    parts.push(rod([sx * (W / 2 - 0.08), 1.1, 0.12], [sx * (W / 2 - 0.08), 2.35, 0.12], 0.016, DK));
    for (let k = 0; k < 4; k++) parts.push(cyl(0.024, 0.024, 0.12, k % 2 ? 0x141414 : 0xf07a12, sx * (W / 2 - 0.08), 2.0 + k * 0.12, 0.12, 8));
    for (const o of [0.45, 0.95]) parts.push(rod([sx * o, 0.75, 0.0], [sx * o * 0.7, 0.62, -0.4], 0.035, 0x23262a, 0, 8));
  }
  return parts;
}
function plowGeo() {
  const parts = [];
  // the blade: angled so its right end trails, out in front of the bumper
  for (const g of bladeParts()) parts.push(g.rotateY(BLADE.yaw).translate(0, 0, BLADE.z));
  // the push frame: the hitch plate on the bumper, the A frame out to the blade's pivot, the lift ram, the angle rams
  parts.push(box(1.3, 0.95, 0.14, 0x2b2c2e, 0, 0.95, 4.85));
  for (const sx of [-1, 1]) {
    parts.push(rod([sx * 0.55, 0.62, 4.9], [0, 0.6, BLADE.z - 0.15], 0.07, 0x2b2c2e, 0, 8));
    parts.push(rod([sx * 0.5, 0.75, BLADE.z - 0.25], [sx * 0.95, 0.7, BLADE.z + sx * -0.25 * Math.sin(BLADE.yaw) * 2 - 0.15], 0.06, 0x3a3d40, GLOSS, 10));
  }
  parts.push(cyl(0.07, 0.07, 0.6, 0x3a3d40, 0, 1.4, 4.95, 12, 0, 0, 0, GLOSS));
  parts.push(rod([0, 1.7, 4.95], [0, 0.9, BLADE.z - 0.1], 0.04, CH, SHINE, 10));
  // the plow lamps high on the hood, on their posts, so they light over the blade
  for (const sx of [-1, 1]) {
    parts.push(rod([sx * 0.72, 2.3, 3.95], [sx * 0.82, 2.72, 4.05], 0.025, DK));
    parts.push(box(0.3, 0.2, 0.16, DK, sx * 0.82, 2.8, 4.08));
    parts.push(box(0.26, 0.16, 0.02, LAMP, sx * 0.82, 2.8, 4.17, 0, 0, 0, SHINE));
  }
  // the spreader at the back: a chute out of the tailgate and the spinner under it
  parts.push(box(0.5, 0.35, 0.5, 0x2b2c2e, 0, 1.25, -4.7));
  parts.push(cyl(0.32, 0.32, 0.05, 0x2b2c2e, 0, 0.85, -4.85, 18));
  for (let k = 0; k < 4; k++) parts.push(box(0.5, 0.05, 0.03, 0x50545a, 0, 0.9, -4.85, 0, k * Math.PI / 4, 0));
  return merge(parts);
}
// the amber strobe bar across the cab's roof: dark (`lit` false) or lit
function beaconGeo(lit, y, z, w = 1.9) {
  const parts = [];
  if (!lit) parts.push(rbox(w, 0.1, 0.26, 0.04, 0x1e1f21, 0, y, z));
  // (its lenses domed: rounded over their tops and ends)
  for (let k = 0; k < 6; k++) parts.push(rbox(w / 7, 0.12, 0.2, 0.05, lit ? 0xffb02a : 0x8a5512, -w / 2 + w / 12 + k * (w / 6.6), y + 0.1, z, 0, 0, 0, SHINE));
  return merge(parts);
}

// ---------------------------------------------------------------------------------------------------------------------
// The wheel-lift tow truck: on the rollback's cab and frame (trailers.js ROLLBACK, its +z forward and its middle 0)
// ---------------------------------------------------------------------------------------------------------------------
const LIFT = { pivotZ: -3.3, pivotY: 0.62, reach: 2.05, crossW: 1.9, liftY: 0.5, tip: 0.14 };
function wreckerGeo() {
  const parts = rollbackCab([], false, true), R = ROLLBACK, P = 0xffffff, LK = 0x9ea2a6;
  // the body: lockers each side from the cab back to the frame's end, their doors and handles; tread plate between
  const z0 = -3.15, z1 = R.cabBack - 0.15, L = z1 - z0, zc = (z0 + z1) / 2;
  for (const sx of [-1, 1]) {
    parts.push(rbox(0.52, 1.05, L, 0.06, P, sx * 0.99, 1.3, zc, 0, 0, 0, PAINT | GLOSS));
    parts.push(rbox(0.54, 0.05, L + 0.02, 0.02, CH, sx * 0.99, 1.85, zc, 0, 0, 0, SHINE));
    for (let k = 0; k < 3; k++) {
      const dz = z0 + 0.15 + (k + 0.5) * (L - 0.3) / 3;
      parts.push(box(0.012, 0.86, (L - 0.3) / 3 - 0.08, 0x101112, sx * 1.252, 1.3, dz));
      parts.push(box(0.016, 0.82, (L - 0.3) / 3 - 0.14, P, sx * 1.256, 1.3, dz, 0, 0, 0, PAINT | GLOSS));
      parts.push(box(0.03, 0.05, 0.16, CH, sx * 1.27, 1.42, dz + 0.3, 0, 0, 0, SHINE));
    }
    parts.push(box(0.04, 0.08, 0.14, AMBER, sx * 1.255, 1.72, z1 - 0.15, 0, 0, 0, SHINE));
    parts.push(box(0.04, 0.08, 0.14, RED, sx * 1.255, 1.72, z0 + 0.15, 0, 0, 0, SHINE));
    // the rear fenders over the duals, the mud flaps
    parts.push(rbox(0.4, 0.05, 2.3, 0.02, DK, sx * 1.02, 1.12, (R.driveZ[0] + R.driveZ[1]) / 2));
    parts.push(rbox(0.5, 0.55, 0.03, 0.012, 0x0d0d0e, sx * 0.95, 0.66, R.driveZ[1] - 0.68));
  }
  parts.push(box(1.48, 0.06, L, LK, 0, 0.98, zc, 0, 0, 0, GLOSS));
  for (let t = 0.3; t < L; t += 0.35) parts.push(box(1.4, 0.012, 0.05, 0x7f8387, 0, 1.015, z0 + t));
  // the boom: its tower on the deck, the box beam raked up over the back, the lift rams, the winch and its cable,
  // the hook and the snatch block at its end
  const tip = [0, 3.05, -3.35], bx = [0, 1.45, -0.6], bdy = tip[1] - bx[1], bdz = tip[2] - bx[2];
  parts.push(rbox(0.7, 0.6, 0.5, 0.07, DK, 0, 1.3, -0.6));
  parts.push(rbox(0.3, 0.3, Math.hypot(bdy, bdz) + 0.2, 0.06, P, 0, (bx[1] + tip[1]) / 2, (bx[2] + tip[2]) / 2, Math.atan2(bdy, -bdz), 0, 0, PAINT | GLOSS));
  for (const sx of [-1, 1]) parts.push(rod([sx * 0.25, 1.05, -1.9], [sx * 0.12, 2.25, -2.15], 0.07, 0x3a3d40, GLOSS, 12));
  parts.push(cyl(0.2, 0.2, 0.55, 0x2b2e31, 0, 1.55, -0.95, 16, 0, 0, Math.PI / 2));
  parts.push(rod([0, 1.75, -0.95], [0, 3.15, -3.4], 0.012, 0x6c7074));
  parts.push(rod([0, 3.0, -3.45], [0, 2.1, -3.5], 0.012, 0x6c7074));
  parts.push(box(0.12, 0.2, 0.06, 0x2b2e31, 0, 2.0, -3.5));
  parts.push(cyl(0.1, 0.1, 0.06, 0x2b2e31, 0, 3.05, -3.4, 14, 0, 0, Math.PI / 2));
  // the tail: the light bar across the boom's top, the work lamps, the frame's end over the underlift
  parts.push(rbox(1.2, 0.1, 0.2, 0.04, 0x1e1f21, 0, 3.2, -3.25));
  for (let k = 0; k < 4; k++) parts.push(rbox(0.2, 0.1, 0.16, 0.045, AMBER, -0.45 + k * 0.3, 3.29, -3.25, 0, 0, 0, SHINE));
  for (const sx of [-1, 1]) {
    parts.push(rbox(0.2, 0.14, 0.08, 0.03, LAMP, sx * 0.45, 2.9, -3.32, 0, 0, 0, SHINE));
    parts.push(rbox(0.22, 0.12, 0.05, 0.02, RED, sx * 0.8, 0.84, z0 - 0.155, 0, 0, 0, SHINE));
  }
  parts.push(rbox(2.0, 0.2, 0.18, 0.05, DK, 0, 0.82, z0 - 0.05));
  return merge(parts);
}
// the underlift, about its pivot under the frame's end: the boom out back low, its crossbar and the L arms that cradle
// a car's front tyres
function liftGeo() {
  const parts = [], Y = 0x2b2c2e, L = LIFT.reach;
  parts.push(rbox(0.28, 0.2, L, 0.045, Y, 0, 0, -L / 2));
  parts.push(rbox(0.2, 0.14, L * 0.6, 0.035, 0x8f9498, 0, -0.01, -L * 0.75, 0, 0, 0, GLOSS));
  parts.push(rod([0, 0.35, 0.1], [0, 0.08, -0.6], 0.06, 0x3a3d40, GLOSS, 12));
  parts.push(rbox(LIFT.crossW, 0.14, 0.16, 0.04, Y, 0, 0, -L));
  for (const sx of [-1, 1]) {
    parts.push(rbox(0.12, 0.1, 0.6, 0.03, 0x3a3d40, sx * (LIFT.crossW / 2 - 0.06), 0, -L - 0.3));
    parts.push(rbox(0.36, 0.1, 0.1, 0.03, 0x3a3d40, sx * (LIFT.crossW / 2 - 0.22), 0, -L - 0.55));
    parts.push(rbox(0.08, 0.04, 0.04, 0.012, 0xf2c230, sx * (LIFT.crossW / 2 - 0.06), 0.07, -L - 0.4));
  }
  return merge(parts);
}

// ---------------------------------------------------------------------------------------------------------------------
// The trail buggy: +z forward, its middle 0, the ground at 0
// ---------------------------------------------------------------------------------------------------------------------
const BUGGY = { wb: 2.95, track: 1.98, r: 0.47, w: 0.34, rest: 0.47, travel: 0.36, mountX: 0.42, mountY: 0.62 };
// the coilovers' top mounts: on the front shock towers' hoop, just over the hood's tubes, and on the rear one over the
// engine (x, y, and how far in from the axle)
const SHOCK_TOP = { x: 0.5, front: 1.05, rear: 1.28, inset: 0.1 };
// a knobby tyre on the x axis: its carcass lathed, two staggered rows of blocks round the tread and lugs up its
// shoulders; the beadlock wheel with its ring of bolts, the hub
function knobbyGeo(side) {
  const parts = [], r = BUGGY.r, w = BUGGY.w, prof = [];
  for (let i = 0; i <= 14; i++) {
    const a = -Math.PI / 2 + (i / 14) * Math.PI;
    prof.push(new THREE.Vector2(r * 0.6 + (r * 0.36) * (0.82 + 0.18 * Math.cos(a)), (w / 2) * Math.sin(a)));
  }
  parts.push(piece(new THREE.LatheGeometry(prof, 28).rotateZ(Math.PI / 2), 0x18191a));
  const N = 22;
  for (let k = 0; k < N; k++) {
    const a = (k / N) * Math.PI * 2;
    for (const [xo, sz, off] of [[-w * 0.24, 0.12, 0], [w * 0.24, 0.12, 0.5], [-w * 0.47, 0.09, 0.25], [w * 0.47, 0.09, 0.75]]) {
      const b = a + (off / N) * Math.PI * 2;
      const g = new THREE.BoxGeometry(xo * xo > 0.02 ? 0.06 : 0.12, 0.045, sz).translate(xo, r * 0.975, 0).rotateX(b);
      parts.push(piece(g, 0x1c1d1e));
    }
  }
  const face = side * (w / 2 - 0.02);
  parts.push(cyl(r * 0.56, r * 0.56, w * 0.82, 0x2f3134, 0, 0, 0, 20, 0, 0, Math.PI / 2, GLOSS));
  parts.push(cyl(r * 0.6, r * 0.6, 0.035, 0x8a8e92, face, 0, 0, 24, 0, 0, Math.PI / 2, SHINE));
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2;
    parts.push(cyl(0.013, 0.013, 0.03, CH, face + side * 0.02, Math.cos(a) * r * 0.55, Math.sin(a) * r * 0.55, 6, 0, 0, Math.PI / 2, SHINE));
  }
  parts.push(cyl(0.08, 0.1, 0.08, 0x3a3d40, face + side * 0.03, 0, 0, 10, 0, 0, Math.PI / 2, GLOSS));
  return merge(parts);
}
// the body and cage (painted tubes), on the chassis; the arms and coilovers are their own (`buggyArmGeo`)
function buggyGeo() {
  const parts = [], P = 0xffffff, T = 0.028, half = BUGGY.wb / 2;
  // (a tube in the body's paint, or, given its colour `hex`, in plain steel)
  const tube = (a, b, hex = null, r = T) => parts.push(rod(a, b, r, hex ?? P, hex == null ? PAINT | GLOSS : GLOSS, 8));
  const pair = (a, b, hex, r) => { tube(a, b, hex, r); tube([-a[0], a[1], a[2]], [-b[0], b[1], b[2]], hex, r); };
  // the floor pan and its rails, the skid plate under the nose
  parts.push(box(1.2, 0.05, 3.0, 0x2b2c2e, 0, 0.6, -0.05));
  pair([0.62, 0.62, 1.55], [0.62, 0.62, -1.6]);
  parts.push(box(0.9, 0.04, 0.8, 0x9a9ea2, 0, 0.5, 1.7, -0.35, 0, 0, SHINE));
  // the cage: the front hoop up the windshield's sides, the roof bars, the main hoop behind the seats, the struts back
  // to the engine bay, the door bars, the bumpers front and back
  pair([0.62, 0.64, 0.95], [0.56, 1.82, -0.05]);
  pair([0.56, 1.82, -0.05], [0.56, 1.8, -0.88]);
  pair([0.66, 0.62, -0.9], [0.56, 1.8, -0.88]);
  pair([0.56, 1.8, -0.88], [0.5, 0.98, -1.98]);
  pair([0.62, 0.64, 0.95], [0.5, 0.75, 1.92]);
  pair([0.5, 0.75, 1.92], [0.45, 0.45, 2.1]);
  pair([0.64, 0.95, 0.75], [0.66, 0.95, -0.9]);
  pair([0.64, 0.62, 0.3], [0.65, 0.95, -0.35]);
  tube([-0.56, 1.82, -0.05], [0.56, 1.82, -0.05]);
  tube([-0.56, 1.8, -0.88], [0.56, 1.8, -0.88]);
  tube([-0.56, 1.8, -0.88], [0.56, 1.82, -0.05]);
  tube([-0.5, 0.75, 1.92], [0.5, 0.75, 1.92]);
  tube([-0.45, 0.45, 2.1], [0.45, 0.45, 2.1]);
  tube([-0.5, 0.98, -1.98], [0.5, 0.98, -1.98]);
  tube([-0.62, 1.15, -0.9], [0.62, 1.15, -0.9]);
  tube([-0.55, 0.62, -2.05], [0.55, 0.62, -2.05], DK, 0.035);
  pair([0.5, 0.98, -1.98], [0.55, 0.62, -2.05], DK, 0.03);
  // the shock towers: a hoop over each axle the coilovers hang from, braced back to the cage, their mounts' tabs
  const S = SHOCK_TOP;
  for (const front of [true, false]) {
    const zt = front ? half - S.inset : -half + S.inset, yt = front ? S.front : S.rear;
    pair([0.62, 0.62, zt], [S.x + 0.04, yt, zt]);
    tube([-S.x - 0.04, yt, zt], [S.x + 0.04, yt, zt]);
    if (front) pair([S.x + 0.04, yt, zt], [0.64, 0.95, 0.75]);
    else pair([S.x + 0.04, yt, zt], [0.56, 1.8, -0.88], null, 0.024);
    for (const sx of [-1, 1]) parts.push(rbox(0.1, 0.05, 0.08, 0.015, 0x3a3d40, sx * S.x, yt - 0.03, zt));
  }
  // the hood: a short loft over the front suspension; the panels low on the sides; the engine cover and its vents
  const hood = (z, top, w) => [z, [[0, top], [w * 0.7, top - 0.02], [w, top - 0.12], [w, 0.62]]];
  parts.push(lofted([hood(1.92, 0.72, 0.48), hood(1.5, 0.88, 0.55), hood(0.95, 0.98, 0.6)], P, PAINT | GLOSS));
  for (const sx of [-1, 1]) {
    parts.push(box(0.03, 0.3, 1.7, P, sx * 0.64, 0.78, 0.05, 0, 0, 0, PAINT | GLOSS));
    parts.push(box(0.04, 0.32, 0.9, 0x1d1e20, sx * 0.62, 0.86, -1.45));
  }
  parts.push(box(1.0, 0.36, 1.0, 0x1d1e20, 0, 0.88, -1.45));
  for (let k = 0; k < 6; k++) parts.push(box(0.8, 0.02, 0.06, 0x3a3d40, 0, 1.07, -1.1 - k * 0.13));
  // the dash, the wheel, the seats with their harness straps, the spare on its carrier, the light bar on the roof,
  // the headlamps in the nose, the tail lamps
  parts.push(box(1.1, 0.22, 0.25, 0x1d1e20, 0, 1.02, 0.85));
  // (the driver on the left, +x, as in a car here)
  parts.push(piece(new THREE.TorusGeometry(0.18, 0.022, 10, 28).rotateX(-0.45), 0x121314, 0.32, 1.14, 0.55));
  parts.push(rod([0.32, 1.1, 0.6], [0.32, 1.0, 0.85], 0.02, DK));
  for (const sx of [-1, 1]) {
    parts.push(box(0.5, 0.12, 0.5, 0x202224, sx * 0.32, 0.72, -0.35));
    parts.push(box(0.5, 0.72, 0.12, 0x202224, sx * 0.32, 1.08, -0.66, -0.12));
    for (const o of [-0.12, 0.12]) parts.push(box(0.05, 0.7, 0.01, 0xb81d1d, sx * 0.32 + o, 1.08, -0.59, -0.12));
    parts.push(box(0.16, 0.1, 0.06, LAMP, sx * 0.38, 0.82, 1.98, 0, 0, 0, SHINE));
    parts.push(box(0.1, 0.06, 0.04, RED, sx * 0.48, 0.95, -2.0, 0, 0, 0, SHINE));
  }
  parts.push(box(1.0, 0.1, 0.12, 0x1e1f21, 0, 1.9, 0.0));
  for (let k = 0; k < 8; k++) parts.push(box(0.1, 0.07, 0.03, LAMP, -0.42 + k * 0.12, 1.9, 0.07, 0, 0, 0, SHINE));
  // the spare lying flat on its carrier over the engine: two rails off the rear hoop and the back cross tube, the post
  // through its wheel and the wing nut clamping it down
  const spare = knobbyGeo(1).clone().rotateY(Math.PI / 2).rotateX(Math.PI / 2).translate(0, 1.27, -2.12);
  parts.push(spare);
  pair([0.3, 1.09, -1.5], [0.3, 1.09, -2.55], DK, 0.022);
  tube([-0.3, 1.09, -2.55], [0.3, 1.09, -2.55], DK, 0.022);
  pair([0.3, 1.09, -2.55], [0.5, 0.98, -1.98], DK, 0.02);
  tube([0, 1.09, -2.12], [0, 1.5, -2.12], DK, 0.025);
  parts.push(cyl(0.06, 0.07, 0.05, 0x8a8e92, 0, 1.47, -2.12, 14, 0, 0, 0, SHINE));
  parts.push(rbox(0.2, 0.025, 0.04, 0.01, 0x8a8e92, 0, 1.51, -2.12, 0, 0, 0, SHINE));
  return merge(parts);
}
// one corner's arms (an A-arm's two tubes and its ball joint) along +x from its inner mount, a metre long, scaled to
// the corner; and a coilover a metre long up +y (its spring, its body, its shaft), scaled to its length
const ARM_GEO = () => merge([
  rod([0, 0, -0.18], [1, 0, 0], 0.03, 0x2b2c2e, GLOSS, 8), rod([0, 0, 0.18], [1, 0, 0], 0.03, 0x2b2c2e, GLOSS, 8),
  cyl(0.05, 0.05, 0.07, 0x3a3d40, 1, 0, 0, 10)
]);
const COIL_GEO = () => {
  const parts = [cyl(0.045, 0.045, 0.55, 0x2f3134, 0, 0.72, 0, 12, 0, 0, 0, GLOSS), cyl(0.016, 0.016, 0.5, CH, 0, 0.25, 0, 8, 0, 0, 0, SHINE)];
  for (let k = 0; k < 9; k++) parts.push(piece(new THREE.TorusGeometry(0.07, 0.012, 6, 14).rotateX(Math.PI / 2), 0xd9531e, 0, 0.12 + k * 0.08, 0, 0, 0, 0, GLOSS));
  return merge(parts);
};

// ---------------------------------------------------------------------------------------------------------------------
// The player's entity for one (controllers.js createCarEntity): the body, the wheels that spin and steer, the lights
// ---------------------------------------------------------------------------------------------------------------------
const GEO = {};
// the snowplow's truck in the road work's own material (road-work.js), driven or parked alike; a plain one of the same
// look until the road work is built
let plowTruckMat = null;
const plowMaterial = (roadWorkMat) => roadWorkMat || (plowTruckMat ??= new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.7 }));
// a snowplow's wheel: a lathed truck tyre on its steel wheel (trailers.js), a single in front, the duals behind
function plowWheelGeo(front, side, x = 0, y = 0, z = 0) {
  const p = [];
  if (front) truckTyre(p, x, y, z, 0.54, 0.34, side);
  else { truckTyre(p, x - side * 0.17, y, z, 0.54, 0.3, -side, true); truckTyre(p, x + side * 0.17, y, z, 0.54, 0.3, side); }
  return merge(p);
}
// ---------------------------------------------------------------------------------------------------------------------
// The bus: bus.js's model as traffic.js draws it (its body and signs in the buses' own materials, by its busState: its
// brake lamps and whose livery), one at a time, driven or left standing
// ---------------------------------------------------------------------------------------------------------------------
// its signs: out of service (the route's number, on the back, dark)
let busSignMat = null;
function busSignMaterial() {
  if (busSignMat) return busSignMat;
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 64;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#090b10';
  ctx.fillRect(0, 0, 512, 64);
  ctx.fillStyle = '#ffb21c';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.font = '800 24px JetBrains Mono, monospace';
  ctx.fillText('NOT IN SERVICE', 256, 33, 200);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  busSignMat = new THREE.MeshBasicNodeMaterial({ map: tex });
  return busSignMat;
}
// whose it is, by its colour (bus.js BUS_PAINT): the University's past 256, as traffic.js marks them
const paintBus = (state, hex) => {
  state.array[3] = hex === BUS_PAINT.um ? 257 : 1;
  state.needsUpdate = true;
};
// its body and signs on `body`, its wheels on `wheelsTo` (each in a pivot of its own, to steer, when `wheels` is
// given for them); its busState
function busParts(hex, body, wheelsTo = body, wheels = null) {
  const S = BUS_SPEC, state = new THREE.InstancedBufferAttribute(new Float32Array(4), 4);
  paintBus(state, hex);
  // (one of its own, sharing the model's vertices: only its state is its own)
  const own = (g) => {
    const o = new THREE.BufferGeometry();
    for (const k in g.attributes) o.setAttribute(k, g.attributes[k]);
    o.setIndex(g.index);
    o.setAttribute('busState', state);
    return o;
  };
  // (one of an instanced mesh, as the material reads its state per instance)
  const shell = new THREE.InstancedMesh(own(GEO.busBody ??= buildLoftedBusBodyGeometry()), createLoftedBusMaterial(), 1);
  shell.castShadow = shell.receiveShadow = true;
  const signs = new THREE.InstancedMesh(own(GEO.busSigns ??= buildBusSignGeometry()), busSignMaterial(), 1);
  body.add(shell, signs);
  const wm = createBusWheelMaterial();
  for (const sx of [-1, 1]) for (const z of [S.wheelZ, -S.wheelZ]) {
    const tire = new THREE.Mesh(GEO[`bw${sx}`] ??= buildBusWheelGeo(sx), wm);
    tire.castShadow = true;
    if (wheels) {
      const steerPivot = new THREE.Group();
      steerPivot.position.set(sx * S.wheelX, S.wheelRadius, z);
      steerPivot.add(tire);
      wheelsTo.add(steerPivot);
      wheels.push({ steerPivot, tire, isFront: z > 0 });
    } else {
      tire.position.set(sx * S.wheelX, S.wheelRadius, z);
      tire.rotation.x = z > 0 ? 0 : 0.55;
      wheelsTo.add(tire);
    }
  }
  return state;
}

function createSpecialEntity(look, root, reuseLights, roadWorkMat) {
  const kind = look.kind, spec = SPECIALS[kind], mat = rigMaterial(), hex = look.hex ?? PAINTS[kind][0];
  root.name = 'PlayerCar';
  const chassisPivot = new THREE.Group();
  root.add(chassisPivot);
  const wheels = [], add = (geo, m = mat, to = chassisPivot) => { const mesh = new THREE.Mesh(geo, m); mesh.castShadow = mesh.receiveShadow = true; to.add(mesh); return mesh; };
  let lamp, lightbar = null, extra = {};
  if (kind === 'snowplow') {
    add(GEO.dump ??= dumpTruckGeo(false, 0x9a958c), plowMaterial(roadWorkMat));
    add(tinted(GEO.plow ??= plowGeo(), hex));
    for (const w of TRUCK_WHEELS) {
      const side = Math.sign(w.x), steerPivot = new THREE.Group();
      steerPivot.position.set(w.x, 0.54, w.z);
      const tire = new THREE.Mesh(GEO[`tw${w.front ? 'F' : 'R'}${side}`] ??= tinted(plowWheelGeo(!!w.front, side), 0xffffff), mat);
      tire.castShadow = true;
      steerPivot.add(tire);
      root.add(steerPivot);
      wheels.push({ steerPivot, tire, isFront: !!w.front });
    }
    lamp = { headlight: [0.98, 1.42], zFront: 4.36 };
    lightbar = { lit: add(tinted(GEO.beaconLit ??= beaconGeo(true, 3.42, 2.3), 0xffffff), new THREE.MeshBasicNodeMaterial({ vertexColors: true })),
      dark: add(tinted(GEO.beaconDark ??= beaconGeo(false, 3.42, 2.3), 0xffffff)), top: 3.55, z: 2.3 };
  } else if (kind === 'wrecker' || kind === 'rollback') {
    if (kind === 'wrecker') {
      add(tinted(GEO.wrecker ??= wreckerGeo(), hex));
      const lift = new THREE.Group();
      lift.position.set(0, LIFT.pivotY, LIFT.pivotZ);
      add(tinted(GEO.lift ??= liftGeo(), hex), mat, lift);
      chassisPivot.add(lift);
      extra = { lift };
    } else add(tinted(GEO.rollback ??= rollbackGeo(false), hex));
    const R = ROLLBACK;
    for (const sx of [-1, 1]) {
      for (const [z, front] of [[R.steerZ, true], ...R.driveZ.map((z) => [z, false])]) {
        const steerPivot = new THREE.Group();
        steerPivot.position.set(sx * (front ? 1.0 : 0.88), R.tyre, z);
        const key = `wr${front ? 'F' : 'R'}${sx}`;
        if (!GEO[key]) {
          const p = [];
          if (front) truckTyre(p, 0, 0, 0, R.tyre, 0.3, sx);
          else { truckTyre(p, -sx * 0.16, 0, 0, R.tyre, 0.27, -sx, true); truckTyre(p, sx * 0.16, 0, 0, R.tyre, 0.27, sx); }
          GEO[key] = tinted(merge(p), 0xffffff);
        }
        const tire = new THREE.Mesh(GEO[key], mat);
        tire.castShadow = true;
        steerPivot.add(tire);
        root.add(steerPivot);
        wheels.push({ steerPivot, tire, isFront: front });
      }
    }
    lamp = { headlight: R.headlight, zFront: R.zFront };
    if (kind === 'wrecker') lightbar = { lit: add(tinted(GEO.wbLit ??= beaconGeo(true, R.roof + 0.07, (R.cabBack + R.cabFront) / 2 - 0.2, 1.7), 0xffffff), new THREE.MeshBasicNodeMaterial({ vertexColors: true })),
      dark: add(tinted(GEO.wbDark ??= beaconGeo(false, R.roof + 0.07, (R.cabBack + R.cabFront) / 2 - 0.2, 1.7), 0xffffff)), top: R.roof + 0.2, z: (R.cabBack + R.cabFront) / 2 - 0.2 };
  } else if (kind === 'bus') {
    const state = busParts(hex, chassisPivot, root, wheels);
    lamp = { headlight: BUS_SPEC.headlight, zFront: BUS_SPEC.zFront };
    // (its brake lamps lit from the driving as a car's are, controllers.js updateCar: busStep)
    extra = { busState: state, carState: { value: new THREE.Vector4() } };
  } else {
    add(tinted(GEO.buggy ??= buggyGeo(), hex));
    const B = BUGGY, arms = [];
    for (const sx of [-1, 1]) for (const front of [true, false]) {
      const z = front ? B.wb / 2 : -B.wb / 2, steerPivot = new THREE.Group();
      steerPivot.position.set(sx * B.track / 2, B.rest, z);
      const tire = new THREE.Mesh(GEO[`kn${sx}`] ??= tinted(knobbyGeo(sx), 0xffffff), mat);
      tire.castShadow = true;
      steerPivot.add(tire);
      root.add(steerPivot);
      const corner = { steerPivot, tire, isFront: front, sx, z, y: B.rest, vy: 0 };
      // the arms from their mounts on the chassis out to the hub, and the coilover from the cage down to the lower arm:
      // on the chassis, so they heave, pitch and roll with it
      const lower = new THREE.Mesh(GEO.arm ??= tinted(ARM_GEO(), 0xffffff), mat), upper = new THREE.Mesh(GEO.arm, mat);
      const coil = new THREE.Mesh(GEO.coil ??= tinted(COIL_GEO(), 0xffffff), mat);
      for (const m of [lower, upper, coil]) { m.castShadow = true; chassisPivot.add(m); }
      Object.assign(corner, { lower, upper, coil });
      wheels.push(corner);
      arms.push(corner);
    }
    lamp = { headlight: [0.38, 0.82], zFront: 2.0 };
    extra = { corners: arms, allTerrain: true, tumbleK: 1.8 };
  }
  const [hw, hl] = spec.box;
  const shadowGeo = new THREE.PlaneGeometry(hw * 2 + 0.3, hl * 2 + 0.4);
  shadowGeo.rotateX(-Math.PI * 0.5);
  const shadow = new THREE.Mesh(shadowGeo, createContactShadowMaterial());
  shadow.position.set(0, 0.02, 0);
  shadow.renderOrder = 998;
  root.add(shadow);
  if (lightbar) { lightbar.lit.visible = false; }
  const headLights = [];
  for (const side of [-1, 1]) {
    const old = reuseLights?.[side < 0 ? 0 : 1];
    const spot = old || createVehicleHeadlight();
    placeVehicleHeadlight(spot, lamp, side);
    if (!old || old.parent) chassisPivot.add(spot, spot.target);
    headLights.push(spot);
  }
  const big = kind !== 'buggy', bus = kind === 'bus';
  return {
    type: 'car',
    machine: spec.machine ? kind : undefined,
    special: kind,
    boxW: hw, boxL: hl, wheelRadius: kind === 'buggy' ? BUGGY.r : kind === 'wrecker' || kind === 'rollback' ? ROLLBACK.tyre : bus ? BUS_SPEC.wheelRadius : 0.54,
    label: bus && hex === BUS_PAINT.um ? 'Blue Bus' : spec.label,
    gears: true,
    mesh: root, chassisPivot, carState: null, headLights, wheels,
    sirenKind: lightbar ? 'beacon' : undefined, lightbar, siren: false,
    position: new THREE.Vector3(), prevX: 0, prevZ: 0,
    heading: 0, speed: 0, vx: 0, vz: 0, angularVel: 0, pitchVel: 0, rollVel: 0, heaveY: 0, heaveVel: 0,
    lastCollisionSpark: null, steerAngle: 0, wheelSpin: 0,
    cameraTargetOffset: new THREE.Vector3(0, bus ? 2.6 : big ? 2.4 : 1.3, 0),
    chaseDistance: bus ? 16.5 : big ? 14.5 : 7.5,
    chaseHeight: bus ? 5.2 : big ? 4.6 : 2.7,
    ...extra
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Each frame in one (controllers.js updateCar, after the wheels are turned): what each does of its own
// ---------------------------------------------------------------------------------------------------------------------
function stepSpecial(c, dt, cm) {
  if (c.lightbar && c.siren) {
    // (the strobes' double flash)
    const t = performance.now() / 1000, ph = (t * 2.2) % 1;
    c.lightbar.lit.visible = ph < 0.1 || (ph > 0.18 && ph < 0.28);
    c.lightbar.dark.visible = !c.lightbar.lit.visible;
  }
  if (c.special === 'snowplow') plowStep(c, dt, cm);
  else if (c.special === 'wrecker') liftStep(c, dt, cm);
  else if (c.special === 'buggy') buggyStep(c, dt, cm);
  else if (c.special === 'bus') busStep(c);
}
// The bus's brake lamps: lit braking or standing, as traffic.js lights a bus's
function busStep(c) {
  const a = c.busState.array, on = c.carState.value.x || Math.abs(c.speed) < 0.3 ? 1 : 0;
  if (a[0] !== on) { a[0] = on; c.busState.needsUpdate = true; }
}

// The blade: a parked car (or a wreck) it meets is pushed off along the blade's face, to the right of the plow's way
// and forward with it, so the plow ploughs on through rather than stopping; sparks where it scrapes
function plowStep(c, dt, cm) {
  const parked = cm.parkedCars;
  c._plowDt = dt;
  if (!parked || c.speed < 1.2) return;
  // every parked car and wreck in front of the blade, not only the nearest
  const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
  const mx = c.position.x + sn * (BLADE.z + 0.45), mz = c.position.z + cs * (BLADE.z + 0.45);
  for (const k of cm.nearColliders(mx, mz, 5)) if (k.parked) bladeShove(c, k.parked, cm);
}
// one parked car (or wreck) `p` met by the plow `c`'s blade: shoved off along its face, true; or, not in front of the
// blade (met by the truck's side or back), false, for the crash it is (controllers.js shoveParked asks first, so a fast
// hit on the blade is never taken for a head-on one)
function bladeShove(c, p, cm) {
  const parked = cm.parkedCars, v = c.speed, dt = c._plowDt ?? 1 / 60;
  if (!parked || v < 1.2 || !p || p.gone || p.tumble) return false;
  if (Math.abs((p.g ?? 0) + (p.y || 0) - c.position.y) > 1.5) return false;
  const sn = Math.sin(c.heading), cs = Math.cos(c.heading);
  // the blade's face: its middle, the way along it to its trailing end, and its normal out front
  const by = c.heading + BLADE.yaw, trail = Math.sign(BLADE.yaw);
  const ax = trail * Math.cos(by), az = -trail * Math.sin(by); // (rotateY of +x, toward whichever end trails)
  const nx = Math.sin(by), nz = Math.cos(by);
  const mx = c.position.x + sn * (BLADE.z + 0.45), mz = c.position.z + cs * (BLADE.z + 0.45);
  const o = p.collider?.obb, px = o ? o.cx : p.x, pz = o ? o.cz : p.z;
  const dx = px - mx, dz = pz - mz, along = dx * ax + dz * az, ahead = dx * nx + dz * nz;
  // how far the car reaches toward the blade and along it, however it stands to it (end on, side on or between)
  const ps = Math.sin(p.yaw), pc = Math.cos(p.yaw), hl = p.halfL ?? 2.3, hw = p.halfW ?? 0.9;
  const rN = Math.abs(ps * nx + pc * nz) * hl + Math.abs(pc * nx - ps * nz) * hw;
  const rA = Math.abs(ps * ax + pc * az) * hl + Math.abs(pc * ax - ps * az) * hw;
  if (Math.abs(along) > BLADE.W / 2 + rA || ahead - rN > 0.9 || ahead < -1.5 - rN) return false;
  // moving with the plow's speed into the blade, and sliding off along it the way it throws
  const into = v * (sn * nx + cs * nz);
  const slide = v * 0.55;
  const wx = nx * into + ax * slide, wz = nz * into + az * slide;
  const dvx = wx - (p.vx || 0), dvz = wz - (p.vz || 0);
  if (dvx * nx + dvz * nz <= 0 && dvx * ax + dvz * az <= 0) return true;
  p.neutral = false;
  p.vx = wx; p.vz = wz;
  p.w = (p.w || 0) + Math.sign(along || 1) * 0.6 * dt * v;
  parked.wake(p);
  // (the blade's push costs the plow a little, never the whole of its way)
  c.speed = Math.max(v * 0.995, v - 1.2 * dt);
  const hard = Math.hypot(dvx, dvz);
  if (hard > 1.5) {
    // (where the blade scrapes it, at the blade's foot over whatever the plow's on: the sparks are placed over the
    // ground there, traffic.js)
    const sx = px - nx * rN * 0.8, sz = pz - nz * rN * 0.8;
    c.lastCollisionSpark = { x: sx, y: c.position.y + 0.35 - groundHeight(sx, sz), z: sz, nx: -nx, nz: -nz, speed: Math.min(18, 3 + hard) };
    if (!p._plowed) { p._plowed = true; log(`[plow] shoved a parked ${p.kind} aside at ${(v * 2.237).toFixed(0)} mph`); }
  }
  return true;
}

// The wheel-lift: a car lifted rides on it by its front wheels, its back ones rolling; it swings about the lift as a
// trailer about its hitch (trailers.js towStep), its nose up and its tail down
function liftStep(c, dt, cm) {
  const t = c.lifted;
  const lift = c.lift;
  const target = t ? 1 : 0;
  c.liftUp = (c.liftUp ?? 0) + Math.sign(target - (c.liftUp ?? 0)) * Math.min(Math.abs(target - (c.liftUp ?? 0)), dt * 0.9);
  if (lift) {
    lift.position.y = LIFT.pivotY + c.liftUp * LIFT.liftY;
    lift.rotation.x = -c.liftUp * LIFT.tip;
  }
  if (!t) return;
  const sn = Math.sin(c.heading), cs = Math.cos(c.heading), reach = LIFT.pivotZ - LIFT.reach - 0.35;
  const hx = c.position.x + sn * reach, hz = c.position.z + cs * reach;
  towStep(t.tr, hx, hz, t.L);
  t.hx = hx; t.hz = hz;
  poseLifted(c, t, cm, dt);
}
// the car on the lift drawn where it hangs: its end in the cradle as high as the lift has it (still on the ground as
// it starts up), its other wheels on the ground (or a bridge's deck) under them
function poseLifted(c, t, cm, dt) {
  const hx = t.hx, hz = t.hz;
  // its middle: the overhang back from the lift's cradle toward the axle on the ground
  const ys = Math.sin(t.tr.yaw), yc = Math.cos(t.tr.yaw), back = t.overhang;
  const mx = hx - ys * back, mz = hz - yc * back;
  const ground = (x, z) => cm.getGroundHeight(x, z, 'car', c.position.y + 1.5);
  const g = ground(t.tr.ax, t.tr.az), gl = ground(hx, hz), up = c.position.y + LIFT.pivotY + c.liftUp * LIFT.liftY + 0.1;
  // (the cradled end's tyres' feet: on the ground under the lift until it's up, then as high as the cradle)
  const foot = gl + Math.max(0, up - t.wheelR - gl) * c.liftUp;
  const pitch = Math.atan2(foot - g, t.L);
  const was = t.mesh.position, px = was.x, pz = was.z;
  t.mesh.position.set(mx, foot + (g - foot) * back / t.L, mz);
  // (lifted by its front it faces the lift, nose up; by its back it faces away, tail up)
  const yaw = t.tr.yaw + (t.end > 0 ? 0 : Math.PI);
  t.mesh.rotation.set(t.end > 0 ? -pitch : pitch, yaw, 0, 'YXZ');
  // (its own: nothing else updates where it's drawn)
  t.mesh.updateMatrixWorld(true);
  // how it's going (for a car let go on the move: its swing as well as its way), and its box to traffic (main.js
  // stillBodies)
  if (dt > 0) {
    t.vx = (mx - px) / dt; t.vz = (mz - pz) / dt;
    t.w = wrap(t.tr.yaw - (t.lastYaw ?? t.tr.yaw)) / dt;
  }
  t.lastYaw = t.tr.yaw;
  t.body.heading = yaw;
  t.entity.position.copy(t.mesh.position);
  t.entity.heading = yaw;
  t.body.vx = t.vx || 0; t.body.vz = t.vz || 0;
  t.body.angularVel = t.w || 0;
  // its other wheels roll, forward or back as it's pulled or pushed (as the player's own do: controllers.js)
  const step = (t.tr.ax - (t.px ?? t.tr.ax)) * ys + (t.tr.az - (t.pz ?? t.tr.az)) * yc;
  t.spin = ((t.spin || 0) + step / 0.33) % (Math.PI * 2);
  t.px = t.tr.ax; t.pz = t.tr.az;
  for (const w of t.entity.wheels || []) if (w.isFront === t.end < 0) w.tire.rotation.x = t.end > 0 ? t.spin : -t.spin;
}
// the car on the lift put back behind the truck where it now is (main.js: the truck teleported, or coasting on)
function reseatLift(c, cm) {
  const t = c.lifted;
  if (!t) return;
  const sn = Math.sin(c.heading), cs = Math.cos(c.heading), reach = LIFT.pivotZ - LIFT.reach - 0.35;
  t.hx = c.position.x + sn * reach; t.hz = c.position.z + cs * reach;
  t.tr.yaw = c.heading;
  t.tr.ax = t.hx - sn * t.L; t.tr.az = t.hz - cs * t.L;
  t.px = t.tr.ax; t.pz = t.tr.az; t.lastYaw = t.tr.yaw;
  poseLifted(c, t, cm, 0);
  t.vx = t.vz = t.w = 0;
}

// The buggy's corners: each wheel down on the ground under it, its arm and coilover following, the travel taking up
// a curb or a root as it's met; in the air the wheels hang at full droop. Off a lip it flies high (the long travel's
// rebound), and it comes down softly, keeping its way
function buggyStep(c, dt, cm) {
  const B = BUGGY, sn = Math.sin(c.heading), cs = Math.cos(c.heading);
  const y0 = c.position.y;
  // (the chassis' heave, pitch and roll undone, to set the arms in its own frame)
  const pivot = c.chassisPivot;
  _inv.makeRotationFromEuler(pivot.rotation).transpose();
  for (const w of c.corners) {
    const wx = c.position.x + cs * w.sx * B.track / 2 + sn * w.z, wz = c.position.z - sn * w.sx * B.track / 2 + cs * w.z;
    let want;
    if (c.airborne) want = B.rest - B.travel * 0.75;
    else {
      const g = cm.getGroundHeight(wx, wz, 'car', y0 + 1.5);
      want = B.rest + Math.max(-B.travel, Math.min(B.travel, (g - y0)));
    }
    // a stiff spring and soft damping: quick up over a bump, settling back (in steps short enough to stay steady at a
    // slow frame's 50 ms)
    const h = dt / 4;
    for (let k = 0; k < 4; k++) {
      w.vy += ((want - w.y) * 900 - w.vy * 45) * h;
      w.y += w.vy * h;
    }
    if (w.y > B.rest + B.travel) { w.y = B.rest + B.travel; w.vy = Math.min(0, w.vy); }
    if (w.y < B.rest - B.travel) { w.y = B.rest - B.travel; w.vy = Math.max(0, w.vy); }
    w.steerPivot.position.y = w.y;
    _hub.set(w.sx * B.track / 2, w.y - pivot.position.y, w.z).applyMatrix4(_inv);
    poseCorner(w, w.sx, w.z, w.isFront, _hub.x, _hub.y);
  }
  // take off: the rebound throws it higher, off a mountain bike trail's tabletop or jump (mtb-trails.js), not a curb or
  // the crest of a street; landing: the travel soaks it up and it keeps its way, unless it came down into a wall
  if (c.airborne && !c._wasAir) {
    const trail = cm.mtbTrails, back = 1.5 * Math.sign(c.speed || 1);
    const lip = trail ? Math.max(trail.top(c.position.x, c.position.z), trail.top(c.position.x - sn * back, c.position.z - cs * back)) : -Infinity;
    if (c.vy > 0.5 && lip > -Infinity) c.vy = c.vy * 1.45 + 0.9;
    c._airSpeed = c.speed;
  }
  if (!c.airborne && c._wasAir) {
    if (c._airSpeed != null && Math.sign(c._airSpeed) === Math.sign(c.speed) && Math.abs(c.speed) > Math.abs(c._airSpeed) * 0.65) c.speed = c._airSpeed * 0.97;
    c.heaveVel *= 0.4;
    c.pitchVel *= 0.4;
    c._airSpeed = null;
  }
  if (c.airborne) c._airSpeed = c.speed;
  c._wasAir = c.airborne;
}
// one corner's arms and coilover (`m`: { lower, upper, coil }, in the chassis' frame), its hub at (hx, hy) there
function poseCorner(m, sx, z, front, hx, hy) {
  const B = BUGGY, S = SHOCK_TOP, len = Math.abs(hx) - B.mountX - 0.08;
  // the arms: from the mount (x mountX) out to the hub
  for (const [arm, dy] of [[m.lower, -0.12], [m.upper, 0.16]]) {
    arm.position.set(sx * B.mountX, B.mountY + dy + 0.05, z);
    const rise = hy - B.mountY - 0.05;
    arm.rotation.set(0, sx > 0 ? 0 : Math.PI, Math.atan2(rise, len), 'YXZ');
    arm.scale.set(Math.hypot(len, rise), 1, 1);
  }
  // the coilover: from its top mount on the shock tower's hoop to two thirds out along the lower arm
  const top = [sx * S.x, front ? S.front : S.rear, z + (front ? -S.inset : S.inset)];
  const f = 0.66, foot = B.mountY - 0.07, bot = [sx * (B.mountX + len * f), foot + (hy - 0.12 - foot) * f, z];
  const dxx = top[0] - bot[0], dyy = top[1] - bot[1], dzz = top[2] - bot[2], L = Math.hypot(dxx, dyy, dzz);
  m.coil.position.set(bot[0], bot[1], bot[2]);
  m.coil.quaternion.setFromUnitVectors(_up.set(0, 1, 0), _dir.set(dxx / L, dyy / L, dzz / L));
  m.coil.scale.set(1, L, 1);
}
const _inv = new THREE.Matrix4(), _hub = new THREE.Vector3();
const _up = new THREE.Vector3(), _dir = new THREE.Vector3();

// ---------------------------------------------------------------------------------------------------------------------
// Parked about the town, to be found: plows and wreckers at the curb of the main streets, buggies at the trailheads
// ---------------------------------------------------------------------------------------------------------------------
// (`keep`: the posts along the curbs and the blocks shut for road work, trailers.js rollbackSpots, the posts and trees
// kept clear of at the trailheads too)
async function buildSpecialVehicles(group, nearTrack = null, solids = [], avoid = [], keep = null) {
  group.name = 'SpecialVehicles';
  const parkedGeo = {};
  const staticGeo = (kind) => parkedGeo[kind] ??= (() => {
    if (kind === 'buggy') {
      const parts = [buggyGeo()], arm = ARM_GEO(), coil = COIL_GEO();
      // (its arms and coilovers posed as the driven one's are, at rest)
      const m = { lower: new THREE.Object3D(), upper: new THREE.Object3D(), coil: new THREE.Object3D() };
      for (const sx of [-1, 1]) for (const z of [BUGGY.wb / 2, -BUGGY.wb / 2]) {
        parts.push(knobbyGeo(sx).clone().translate(sx * BUGGY.track / 2, BUGGY.rest, z));
        poseCorner(m, sx, z, z > 0, sx * BUGGY.track / 2, BUGGY.rest);
        for (const [o, g] of [[m.lower, arm], [m.upper, arm], [m.coil, coil]]) { o.updateMatrix(); parts.push(g.clone().applyMatrix4(o.matrix)); }
      }
      return merge(parts);
    }
    if (kind === 'wrecker') {
      const parts = [wreckerGeo(), liftGeo().clone().translate(0, LIFT.pivotY, LIFT.pivotZ)];
      const R = ROLLBACK;
      for (const sx of [-1, 1]) {
        truckTyre(parts, sx * 1.0, R.tyre, R.steerZ, R.tyre, 0.3, sx);
        for (const z of R.driveZ) { truckTyre(parts, sx * 0.72, R.tyre, z, R.tyre, 0.27, -sx, true); truckTyre(parts, sx * 1.04, R.tyre, z, R.tyre, 0.27, sx); }
      }
      parts.push(beaconGeo(false, R.roof + 0.07, (R.cabBack + R.cabFront) / 2 - 0.2, 1.7));
      return merge(parts);
    }
    // (the plow's truck is drawn in the road work's material, `dump`; its wheels here)
    const parts = [plowGeo(), beaconGeo(false, 3.42, 2.3)];
    for (const w of TRUCK_WHEELS) parts.push(plowWheelGeo(!!w.front, Math.sign(w.x), w.x, 0.54, w.z));
    return merge(parts);
  })();
  let dumpMat = plowMaterial(null);
  const parked = [], colliders = [];
  let held = null; // (the one the player's in)
  // one stood at (x, z) facing `yaw`: its body, where it's drawn, and its box
  const stand = (v, x, z, yaw) => {
    if (carDamage.dead(v)) { v.gone = true; v.group.visible = false; v.collider.maxY = -Infinity; return; }
    const y = groundHeight(x, z), [pitch, roll] = groundTilt(x, z, yaw, v.kind === 'buggy' ? 2.8 : 8, 2);
    Object.assign(v, { x, z, yaw, gone: false });
    v.group.position.set(x, y, z);
    v.group.rotation.set(-pitch, yaw, -roll, 'YXZ');
    v.group.visible = true;
    // (its own: the scene doesn't update what's added to it, main.js)
    v.group.updateMatrixWorld(true);
    const [hw, hl] = SPECIALS[v.kind].box, cs = Math.cos(yaw), sn = Math.sin(yaw);
    const ex = Math.abs(cs) * hw + Math.abs(sn) * hl, ez = Math.abs(sn) * hw + Math.abs(cs) * hl;
    Object.assign(v.collider, { minX: x - ex, maxX: x + ex, minZ: z - ez, maxZ: z + ez, minY: y, maxY: y + (v.kind === 'buggy' ? 1.85 : 3.3) });
    Object.assign(v.collider.obb, { cx: x, cz: z, hx: hw, hz: hl, cs, sn });
  };
  // (`home`: where it goes back to in a new game; a bus left by the player has none, and is cleared away)
  const place = (kind, x, z, yaw, hex, home = true) => {
    const g = new THREE.Group();
    if (kind === 'bus') g.userData.busState = busParts(hex, g);
    else {
      const body = new THREE.Mesh(tinted(staticGeo(kind), hex), rigMaterial());
      body.castShadow = body.receiveShadow = true;
      g.add(body);
    }
    let dump = null;
    if (kind === 'snowplow') {
      dump = new THREE.Mesh(GEO.dump ??= dumpTruckGeo(false, 0x9a958c), dumpMat);
      dump.castShadow = dump.receiveShadow = true;
      g.add(dump);
    }
    group.add(g);
    const col = { solid: true, obb: {}, special: kind };
    colliders.push(col);
    const v = { kind, hex, home: home ? [x, z, yaw] : null, group: g, dump, collider: col, gone: false };
    carDamage.bind(v, `special:${kind}:${Math.round(x * 100)},${Math.round(z * 100)}`, kind, hide);
    col.damageCar = v;
    stand(v, x, z, yaw);
    const saved = carDamage.entry(v.carId);
    if (saved?.owner === 'parked') stand(v, saved.look.x, saved.look.z, saved.look.yaw);
    else if (!carDamage.sourceAvailable(v.carId)) hide(v);
    parked.push(v);
    return v;
  };
  // gone from where it stood, its box with it
  const hide = (v) => {
    v.gone = true;
    v.group.visible = false;
    v.collider.maxY = -Infinity;
  };
  // (whether a buggy can stand at (x, z) facing `yaw`: not in the water, on a road, nor against a tree or a post)
  const roadCells = new Map(), RC = 32;
  for (const [a, b, , w = 8, , , flat = []] of CITY.roadGraph?.links || []) {
    const N = CITY.roadGraph.nodes, pts = [[N[a * 2], N[a * 2 + 1]]];
    for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
    pts.push([N[b * 2], N[b * 2 + 1]]);
    for (let i = 1; i < pts.length; i++) {
      const seg = [pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], w / 2];
      const k = Math.floor((seg[0] + seg[2]) / 2 / RC) * 65536 + Math.floor((seg[1] + seg[3]) / 2 / RC);
      let list = roadCells.get(k);
      if (!list) roadCells.set(k, list = []);
      list.push(seg);
    }
  }
  const onRoad = (x, z) => {
    const ix = Math.floor(x / RC), iz = Math.floor(z / RC);
    for (let a = ix - 3; a <= ix + 3; a++) for (let b = iz - 3; b <= iz + 3; b++) {
      for (const [ax, az, bx, bz, hw] of roadCells.get(a * 65536 + b) || []) {
        const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz, t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
        if (Math.hypot(x - ax - dx * t, z - az - dz * t) < hw + 1.5) return true;
      }
    }
    return false;
  };
  const posts = keep?.posts || [];
  const clearFor = (x, z, yaw) => {
    const sn = Math.sin(yaw), cs = Math.cos(yaw);
    for (const d of [-2.2, 0, 2.2]) for (const s of [-1.1, 1.1]) {
      const px = x + sn * d + cs * s, pz = z + cs * d - sn * s;
      if (riverDepth(px, pz) > 0.02 || onRoad(px, pz)) return false;
    }
    for (const o of posts) if (Math.abs(o.x - x) < 4 && Math.abs(o.z - z) < 4 && Math.hypot(o.x - x, o.z - z) < (o.r || 0.3) + 2.6) return false;
    const y = groundHeight(x, z) + 1;
    for (const c of solids) {
      if (c.thin || x < c.minX - 2 || x > c.maxX + 2 || z < c.minZ - 2 || z > c.maxZ + 2 || y > c.maxY || y < (c.minY ?? -Infinity)) continue;
      return false;
    }
    return true;
  };
  // the plows and wreckers: at the curb, on their own straight runs (another seed than the rollbacks' and away from them)
  const curb = rollbackSpots(7, nearTrack, solids, 71, 8, 380, avoid, keep);
  curb.forEach((s, k) => {
    const kind = k % 7 < 3 ? 'snowplow' : 'wrecker';
    place(kind, s.x, s.z, s.yaw, PAINTS[kind][k % PAINTS[kind].length]);
  });
  // the buggies: at the trailheads of the mountain bike trails, off to the side of the trail facing along it
  try {
    const data = JSON.parse(new TextDecoder().decode(await asset('data/mtb-trails.json')));
    const heads = [];
    for (const t of data?.trails || []) {
      if (t.length < 7) continue;
      const x0 = t[1], z0 = t[2], x1 = t[3], z1 = t[4], L = Math.hypot(x1 - x0, z1 - z0) || 1;
      let len = 0;
      for (let i = 3; i + 1 < t.length; i += 2) len += Math.hypot(t[i] - t[i - 2], t[i + 1] - t[i - 1]);
      const tx = (x1 - x0) / L, tz = (z1 - z0) / L;
      heads.push({ x0, z0, tx, tz, yaw: Math.atan2(tx, tz), len, scale: t[0] });
    }
    heads.sort((a, b) => b.len * (1 + b.scale) - a.len * (1 + a.scale));
    const chosen = [];
    for (const h of heads) {
      if (chosen.length >= 5) break;
      if (!chosen.every((o) => Math.hypot(o.x - h.x0, o.z - h.z0) > 400)) continue;
      // beside the trail a few metres in, on whichever side (or further along) is clear of the trees, the road and
      // the water
      for (const [a, s] of [[3, 3.2], [3, -3.2], [7, 3.2], [7, -3.2], [11, 3.6], [11, -3.6]]) {
        const x = h.x0 + h.tx * a + h.tz * s, z = h.z0 + h.tz * a - h.tx * s;
        if (clearFor(x, z, h.yaw)) { chosen.push({ x, z, yaw: h.yaw }); break; }
      }
    }
    chosen.forEach((h, k) => place('buggy', h.x, h.z, h.yaw, PAINTS.buggy[k % PAINTS.buggy.length]));
  } catch (error) { log(`[specials] no trailheads: ${error}`); }
  log(`[specials] ${parked.filter((v) => v.kind === 'snowplow').length} snowplows and ${parked.filter((v) => v.kind === 'wrecker').length} tow trucks at the curb, ${parked.filter((v) => v.kind === 'buggy').length} trail buggies at the trailheads`);

  return {
    group, colliders, parked,
    // the one nearest (x, z) within `reach` of its side (from beside its cab, as the road work's machines are taken)
    // (`rigs`: trailers.js's, whose rollbacks at the curb are taken here too; main.js sets it)
    rigs: null,
    nearest(x, z, reach) {
      let best = null;
      const rb = this.rigs?.nearestRollback?.(x, z, reach);
      if (rb) best = { d: rb.d, x: rb.x, z: rb.z, yaw: rb.yaw, v: { kind: 'rollback', r: rb.r } };
      for (const v of parked) {
        if (v.gone) continue;
        const [hw, hl] = SPECIALS[v.kind].box, sn = Math.sin(v.yaw), cs = Math.cos(v.yaw), dx = x - v.x, dz = z - v.z;
        const lx = dx * cs - dz * sn, lz = dx * sn + dz * cs;
        const d = Math.hypot(Math.max(0, Math.abs(lx) - hw), Math.max(0, Math.abs(lz) - hl));
        if (d < reach && (!best || d < best.d)) best = { d, x: v.x, z: v.z, yaw: v.yaw, v };
      }
      return best;
    },
    // whether a parked car would stand on one (parked-cars.js keeps off them)
    keepOut(x, z) {
      for (const v of parked) {
        if (!v.home) continue;
        const [hw, hl] = SPECIALS[v.kind].box, sn = Math.sin(v.yaw), cs = Math.cos(v.yaw), dx = x - v.x, dz = z - v.z;
        if (Math.abs(dx * cs - dz * sn) < hw + 1.4 && Math.abs(dx * sn + dz * cs) < hl + 2.6) return true;
      }
      return false;
    },
    // taken: gone from where it stood; its look for the player's car
    take(v) {
      if (carDamage.dead(v)) return null;
      if (v.kind === 'rollback') return this.rigs.takeRollback(v.r);
      if (held && held !== v && held.gone && held.home && carDamage.sourceAvailable(held.carId)) stand(held, ...held.home);
      held = v;
      hide(v);
      if (v.carId) carDamage.claim(v.carId, 'taken', v);
      return { carId: v.carId, kind: v.kind, hex: v.hex };
    },
    // left: stood where the player got out (the one they took, moved there: never another made, nor a copy left behind)
    leave(look, x, z, yaw) {
      if (carDamage.dead(look.carId)) return [];
      if (look.kind === 'rollback') return this.rigs?.leaveRollback(look, x, z, yaw) || [];
      let v = look.carId ? parked.find((o) => o.carId === look.carId) : held?.kind === look.kind ? held :
        parked.find((o) => o.gone && o.kind === look.kind && o.hex === look.hex) || parked.find((o) => o.gone && o.kind === look.kind);
      held = null;
      if (v) {
        if (v.hex !== look.hex && look.hex != null) {
          v.hex = look.hex;
          if (v.kind === 'bus') paintBus(v.group.userData.busState, look.hex);
          else setTint(v.group.children[0].geometry, look.hex);
        }
        stand(v, x, z, yaw);
      } else v = place(look.kind, x, z, yaw, look.hex ?? PAINTS[look.kind][0], look.kind !== 'bus');
      if (v.carId) carDamage.claim(v.carId, 'parked', { ...look, x, z, yaw });
      return [v.collider];
    },
    // a reloaded game whose player was in one: the one of that kind (and paint) nearest them is the one they're in,
    // gone from its spot
    claim(look, x, z) {
      if (look.carId) {
        held = parked.find((v) => v.carId === look.carId) || null;
        if (held) hide(held);
        return;
      }
      if (look.kind === 'rollback') { this.rigs?.claimRollback(look, x, z); return; }
      let best = null, bestD = Infinity;
      for (const v of parked) {
        if (v.gone || v.kind !== look.kind) continue;
        const d = (v.x - x) ** 2 + (v.z - z) ** 2 + (look.hex != null && v.hex !== look.hex ? 1e9 : 0);
        if (d < bestD) { bestD = d; best = v; }
      }
      if (best) { held = best; hide(best); }
    },
    // a new game: each back on its own spot (a bus left standing gone)
    home() {
      held = null;
      for (const v of parked) {
        if (v.carId) { if (carDamage.dead(v)) hide(v); continue; }
        if (v.home) stand(v, ...v.home);
        else hide(v);
      }
    },
    // the snowplows' trucks in the road work's material, once it's made (road-work.js)
    dress(mat) {
      if (!mat || mat === dumpMat) return;
      dumpMat = mat;
      for (const v of parked) if (v.dump) v.dump.material = mat;
    }
  };
}

// The tow truck's G: what it would do now (main.js detachBoat, the hints): lift the car backed up to its lift, set down
// the one it has; null with nothing to do
function liftAction(c, cm) {
  if (c.lifted) return Math.abs(c.speed) <= 4 ? { does: 'lower' } : null;
  if (Math.abs(c.speed) > 4 || !cm.parkedCars) return null;
  const sn = Math.sin(c.heading), cs = Math.cos(c.heading), reach = LIFT.pivotZ - LIFT.reach - 0.3;
  const hx = c.position.x + sn * reach, hz = c.position.z + cs * reach;
  const p = cm.parkedCars.nearest(hx, hz, 4.5, null, c.position.y);
  if (!p || p.gone || p.tumble) return null;
  // (not a motorbike, nor a pickup with its trailer hitched behind it: trailers.js)
  if (MOTO_SPECS[p.kind] || (p.kind === 'pickup' && cm.truckRigs?.trailerAt?.(p.x, p.z))) return null;
  // its front or its back to the lift, in line with the truck (which faces away from it)
  const ys = Math.sin(p.yaw), yc = Math.cos(p.yaw), half = p.halfL ?? 2.3;
  for (const end of [1, -1]) {
    const ex = p.x + ys * ((p.mid ?? 0) + half * end), ez = p.z + yc * ((p.mid ?? 0) + half * end);
    if (Math.hypot(ex - hx, ez - hz) < 1.6 && Math.abs(wrap(p.yaw + (end > 0 ? 0 : Math.PI) - c.heading)) < 0.6) return { does: 'lift', p, end };
  }
  return null;
}
// lift it: taken from the parked cars, made the player's to tow (its body built as the player's car is), swung in
function liftCar(c, cm, act) {
  if (c.lifted || act.p.gone || carDamage.dead(act.p)) return;
  const p = act.p, look = { carId: p.carId, kind: p.kind, hex: p.hex, style: p.style ?? 0 };
  const root = new THREE.Group();
  const entity = cm.createCarEntity(look, root, null);
  for (const s of entity.headLights || []) { s.removeFromParent(); s.target?.removeFromParent(); }
  root.traverse((o) => { if (o.isMesh) o.castShadow = true; });
  cm.scene.add(root);
  // the end lifted: the front (its wheels in the cradle) or, backed onto, its back; the yaw it points the other way
  const yaw = p.yaw + (act.end > 0 ? 0 : Math.PI);
  const half = p.halfL ?? 2.3, L = Math.max(2.2, half * 1.15);
  // (towed as a trailer is: its heading from its axle on the ground to the lift)
  const tr = { yaw: p.yaw + (act.end > 0 ? 0 : Math.PI), ax: 0, az: 0 };
  const sn = Math.sin(c.heading), cs = Math.cos(c.heading), reach = LIFT.pivotZ - LIFT.reach - 0.35;
  const hx = c.position.x + sn * reach, hz = c.position.z + cs * reach;
  tr.ax = hx - Math.sin(tr.yaw) * L; tr.az = hz - Math.cos(tr.yaw) * L;
  cm.parkedCars.take(p, null);
  // (its box to traffic, which stops short of it: main.js stillBodies)
  const body = { position: root.position, heading: yaw, boxW: p.halfW ?? 0.95, boxL: half };
  c.lifted = { look, mesh: root, entity, tr, L, overhang: half * 0.82, wheelR: 0.33, hx, hz, end: act.end, yaw, body, px: tr.ax, pz: tr.az, lastYaw: tr.yaw };
  carDamage.bind(entity, p.carId, p.kind, () => { if (c.lifted?.entity === entity) { dropLifted(c.lifted); c.lifted = null; } }, look);
  body.damageCar = entity;
  // (drawn where it stands from the first frame, not where it was made)
  root.position.set(hx - Math.sin(tr.yaw) * half * 0.82, p.g + (p.y || 0), hz - Math.cos(tr.yaw) * half * 0.82);
  poseLifted(c, c.lifted, cm, 0);
  saveLiftedCar(c, cm);
  log(`[tow] lifted a ${p.kind} onto the wheel-lift`);
}
function saveLiftedCar(c, cm) {
  const t = c.lifted;
  if (!t || carDamage.dead(t.entity)) return;
  const p = t.mesh.position;
  carDamage.claim(t.look.carId, 'mounted', { ...t.look, x: p.x, z: p.z,
    y: Math.max(0, cm.getGroundHeight(p.x, p.z, 'car', c.position.y + 1.5) - cm.getGroundHeight(p.x, p.z, 'car', -Infinity)), yaw: t.body.heading });
}
// set it down (or let it go, slung, `sling`): a parked car again where it is, rolling on at its speed
function lowerCar(c, cm, sling = false) {
  const t = c.lifted;
  if (!t) return null;
  c.lifted = null;
  dropLifted(t);
  if (carDamage.dead(t.look.carId)) return null;
  const ys = Math.sin(t.tr.yaw), yc = Math.cos(t.tr.yaw);
  const mx = t.hx - ys * t.overhang, mz = t.hz - yc * t.overhang;
  // (lifted by its front, the car faces the truck; by its back, away from it)
  const yaw = t.end > 0 ? t.tr.yaw : t.tr.yaw + Math.PI;
  // (on a bridge's deck or a parking structure's, there: its height over the ground under it)
  const deck = Math.max(0, cm.getGroundHeight(mx, mz, 'car', c.position.y + 1.5) - cm.getGroundHeight(mx, mz, 'car', -Infinity));
  const done = cm.parkedCars.take(null, { ...t.look, x: mx, z: mz, yaw: wrap(yaw), y: deck });
  const left = sling ? done?.collider?.parked : null;
  if (left) {
    // going as it was on the lift: its way and its swing; swinging hard it slides on sideways and spins, else it rolls
    // on along its length
    const vx = t.vx ?? Math.sin(c.heading) * c.speed, vz = t.vz ?? Math.cos(c.heading) * c.speed;
    const sn = Math.sin(yaw), cs = Math.cos(yaw), side = Math.abs(vx * cs - vz * sn);
    left.vx = vx; left.vz = vz;
    left.neutral = side < 1.5;
    left.w = left.neutral ? 0 : (t.w || 0);
    cm.parkedCars.wake(left);
  }
  log(`[tow] ${sling ? 'let go of' : 'set down'} the ${t.look.kind}${sling ? ` at ${Math.abs(c.speed).toFixed(1)} m/s` : ''}`);
  return done;
}
// What getting into one would draw that nothing parked has shown yet, for main.js to compile while the city is played
// (controllers.js carsToPrepare): the strobes lit, on the plow's and the wrecker's roofs
function* specialsToPrepare() {
  const R = ROLLBACK;
  for (const geo of [GEO.beaconLit ??= beaconGeo(true, 3.42, 2.3), GEO.wbLit ??= beaconGeo(true, R.roof + 0.07, (R.cabBack + R.cabFront) / 2 - 0.2, 1.7)]) {
    const mesh = new THREE.Mesh(tinted(geo, 0xffffff), new THREE.MeshBasicNodeMaterial({ vertexColors: true }));
    mesh.updateMatrixWorld(true);
    yield mesh;
  }
  // and a bus's out-of-service signs and its wheels (its body is traffic's buses')
  const bus = new THREE.Group();
  busParts(BUS_PAINT.city, bus);
  bus.updateMatrixWorld(true);
  yield bus;
}
// the car that was on the lift taken out of the scene, its geometry let go (built for it alone by createCarEntity; its
// materials are kept, cached by kind and shared: cars.js createLoftedCarMaterial)
function dropLifted(t) {
  t.mesh.removeFromParent();
  t.mesh.traverse((o) => { if (o.isMesh) o.geometry?.dispose(); });
}

export {
  SPECIALS, SPECIAL_HANDLING, SPECIAL_REVERSE, createSpecialEntity, stepSpecial, buildSpecialVehicles,
  liftAction, liftCar, lowerCar, saveLiftedCar, liftStep, reseatLift, bladeShove, specialsToPrepare, plowGeo, wreckerGeo, buggyGeo, knobbyGeo
};
