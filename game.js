// Sweet Spot Cricket VR: a WebXR batting-nets game built on Three.js.
// Coordinates: batting stumps at the origin, bowler's end toward -Z, +Y up.
// For a right-handed batter the off side is +X.

// This module is hot-swapped by engine.js: everything it creates is added to `scene`
// (a group under the engine's stage) and every listener/interval goes through on()/every(),
// so dispose() can remove all of it before the next version is installed.

import * as THREE from 'three';
import { renderer, stage, camera, dolly, grips, shared } from './engine.js';
import { GLTFLoader } from 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/utils/SkeletonUtils.js';

const scene = new THREE.Group();
scene.name = 'game-root';
const cleanups = [];
function on(target, type, fn, opts) { target.addEventListener(type, fn, opts); cleanups.push(() => target.removeEventListener(type, fn, opts)); }
function every(fn, ms) { const id = setInterval(fn, ms); cleanups.push(() => clearInterval(id)); }

// ---------------------------------------------------------------- helpers
const $ = (id) => document.getElementById(id);
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const UP = new THREE.Vector3(0, 1, 0);

// ---------------------------------------------------------------- constants
const G = 9.81;
const BALL_R = 0.036;
const STUMP_H = 0.711;
const STUMP_HW = 0.1143;
const RELEASE = new THREE.Vector3(0, 2.05, -19.6);
const FIELD_C = new THREE.Vector3(0, 0, -10);
const BOUNDARY = 62;
const STANCE_Z = -0.95;
const SUB_DT = 1 / 960;          // physics sub-step
const DRAG_K = 0.0075;           // 0.5*rho*Cd*A/m for a cricket ball
const MAX_BAT_SPEED = 32;        // m/s, caps wild mouse jumps
const KEEPER_Z = 9.5;

// Bat collision shapes, in the bat's local frame (origin = top hand, blade along -Y, face toward -Z).
const BLADE_C = new THREE.Vector3(0, -0.46, 0);
const BLADE_H = new THREE.Vector3(0.054, 0.28, 0.033);
const HANDLE_C = new THREE.Vector3(0, -0.03, 0);
const HANDLE_H = new THREE.Vector3(0.018, 0.15, 0.018);

const ZONES = {
  middle: { q: 0.25, label: 'Middled', haptic: [0.55, 35] },
  high:   { q: 0.15, label: 'High on the bat', haptic: [0.75, 60] },
  toe:    { q: 0.10, label: 'Off the toe', haptic: [1.0, 110] },
  edge:   { q: 0.16, label: 'Edged', haptic: [0.9, 70] },
  handle: { q: 0.05, label: 'Off the handle', haptic: [1.0, 150] },
};

const DIFFS = [
  { name: 'Easy', speed: [92, 108], types: ['Pace'], len: [-5.2, -2.8], line: [-0.02, 0.2], target: 18 },
  { name: 'Medium', speed: [108, 128], types: ['Pace', 'Inswinger', 'Outswinger', 'Seamer', 'Off-spin', 'Leg-spin'],
    len: [-8, -2.8], line: [-0.1, 0.28], target: 24 },
  { name: 'Hard', speed: [124, 146],
    types: ['Pace', 'Inswinger', 'Outswinger', 'Seamer', 'Off-spin', 'Leg-spin', 'Bouncer', 'Yorker'],
    len: [-9, -1.8], line: [-0.15, 0.34], target: 30 },
];

// ---------------------------------------------------------------- live tuning
// tuning.json next to this file is polled every few seconds; its values override these.
const TUNE = {
  zoneQ: { middle: 0.25, high: 0.15, toe: 0.10, edge: 0.16, handle: 0.05 },
  maxBatSpeed: MAX_BAT_SPEED,
  speedScale: 1,       // multiplies delivery speed
  countdown: 1.5,      // seconds of machine lights before release
  resultPause: 2.4,    // seconds the result shows before the next ball
};
let lastTuneStr = '';
function deepAssign(dst, src) {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof dst[k] === 'object') deepAssign(dst[k], v);
    else dst[k] = v;
  }
}
async function pollTuning() {
  try {
    const r = await fetch('./tuning.json', { cache: 'no-store' });
    if (!r.ok) return;
    const txt = await r.text();
    if (txt === lastTuneStr) return;
    const first = lastTuneStr === '';
    lastTuneStr = txt;
    deepAssign(TUNE, JSON.parse(txt));
    tlog('tuning', { tune: TUNE });
    if (!first) showPopup('Tuning updated', '#7dd3ff');
  } catch { /* no tuning file */ }
}

// ---------------------------------------------------------------- telemetry
// Events are batched to the local server (serve_https.py writes them to logs/).
const tq = [];
function tlog(type, data = {}) { tq.push({ ts: Date.now(), type, ...data }); }
function flushTelemetry() {
  if (!tq.length) return;
  const body = JSON.stringify(tq.splice(0));
  fetch('./log', { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: body.length < 60000 })
    .catch(() => {});
}
every(flushTelemetry, 2000);
on(window, 'error', (e) => tlog('error', { msg: e.message, src: e.filename, line: e.lineno }));
on(window, 'unhandledrejection', (e) => tlog('error', { msg: String(e.reason) }));
const r3 = (v) => Math.round(v * 1000) / 1000;
const v3 = (v) => [r3(v.x), r3(v.y), r3(v.z)];

// ---------------------------------------------------------------- textures
function canvasTex(w, h, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  draw?.(ctx, w, h);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return { canvas, ctx, tex };
}

function addNoise(ctx, w, h, amt) {
  const img = ctx.getImageData(0, 0, w, h);
  for (let p = 0; p < img.data.length; p += 4) {
    const n = (Math.random() - 0.5) * amt;
    img.data[p] += n; img.data[p + 1] += n; img.data[p + 2] += n;
  }
  ctx.putImageData(img, 0, 0);
}

// ---------------------------------------------------------------- world
function buildWorld() {
  // Sky dome
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(600, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { top: { value: new THREE.Color(0x2f6fc4) }, bottom: { value: new THREE.Color(0xdbe9f7) } },
      vertexShader: `varying vec3 vP;
        void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform vec3 top; uniform vec3 bottom; varying vec3 vP;
        void main(){
          float h = clamp(vP.y * 1.8, 0.0, 1.0);
          gl_FragColor = vec4(mix(bottom, top, pow(h, 0.6)), 1.0);
          #include <colorspace_fragment>
        }`,
    }),
  );
  scene.add(sky);

  scene.add(new THREE.HemisphereLight(0xe4f0ff, 0x41622f, 1.5));
  const sun = new THREE.DirectionalLight(0xfff1d6, 2.0);
  sun.position.set(-40, 70, 25);
  scene.add(sun);

  // Outfield with mowing stripes
  const grass = canvasTex(512, 512, (g, w, h) => {
    for (let i = 0; i < 8; i++) { g.fillStyle = i % 2 ? '#4c8a37' : '#58993f'; g.fillRect(0, i * 64, w, 64); }
    addNoise(g, w, h, 16);
  });
  grass.tex.wrapS = grass.tex.wrapT = THREE.RepeatWrapping;
  grass.tex.repeat.set(5, 5);
  const ground = new THREE.Mesh(new THREE.CircleGeometry(160, 96), new THREE.MeshLambertMaterial({ map: grass.tex }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.copy(FIELD_C);
  scene.add(ground);

  // Square (lighter grass around the pitch)
  const square = new THREE.Mesh(new THREE.PlaneGeometry(18, 30), new THREE.MeshLambertMaterial({ color: 0x74ad52 }));
  square.rotation.x = -Math.PI / 2;
  square.position.set(0, 0.002, -10.06);
  scene.add(square);

  // Pitch with crease markings
  const ppm = 80;
  const pitch = canvasTex(Math.round(3.05 * ppm), Math.round(22.56 * ppm), (g, w, h) => {
    g.fillStyle = '#cdb37a'; g.fillRect(0, 0, w, h);
    addNoise(g, w, h, 22);
    const row = (z) => (z + 21.34) * ppm;
    const col = (x) => (x + 1.525) * ppm;
    // worn areas near each end
    g.fillStyle = 'rgba(120, 95, 50, 0.22)';
    for (const z of [-1.8, -18.3]) { g.beginPath(); g.ellipse(col(0), row(z), 0.9 * ppm, 1.6 * ppm, 0, 0, Math.PI * 2); g.fill(); }
    g.strokeStyle = '#ffffff'; g.lineWidth = 0.05 * ppm;
    const line = (x1, z1, x2, z2) => { g.beginPath(); g.moveTo(col(x1), row(z1)); g.lineTo(col(x2), row(z2)); g.stroke(); };
    for (const [sz, dir] of [[0, -1], [-20.12, 1]]) {
      line(-1.32, sz, 1.32, sz);                      // bowling crease
      const pz = sz + dir * 1.22;
      line(-1.525, pz, 1.525, pz);                    // popping crease
      line(-1.32, pz, -1.32, sz - dir * 1.22);        // return creases
      line(1.32, pz, 1.32, sz - dir * 1.22);
    }
  });
  const pitchMesh = new THREE.Mesh(new THREE.PlaneGeometry(3.05, 22.56), new THREE.MeshLambertMaterial({ map: pitch.tex }));
  pitchMesh.rotation.x = -Math.PI / 2;
  pitchMesh.position.set(0, 0.004, -10.06);
  scene.add(pitchMesh);

  // Boundary rope
  const rope = new THREE.Mesh(new THREE.TorusGeometry(BOUNDARY, 0.07, 6, 160), new THREE.MeshLambertMaterial({ color: 0xffffff }));
  rope.rotation.x = Math.PI / 2;
  rope.position.set(FIELD_C.x, 0.07, FIELD_C.z);
  scene.add(rope);

  // Advertising boards
  const ads = canvasTex(1024, 64, (g) => {
    const words = ['SWEET SPOT', 'NETS', 'CRICKET VR', 'PLAY ON', 'TIMING'];
    const cols = ['#c8102e', '#0b3d91', '#111111', '#0a7d3b', '#e07b00'];
    for (let i = 0; i < 5; i++) {
      g.fillStyle = cols[i]; g.fillRect(i * 205, 0, 205, 64);
      g.fillStyle = '#ffffff'; g.font = 'bold 30px system-ui, sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(words[i], i * 205 + 102, 33);
    }
  });
  ads.tex.wrapS = THREE.RepeatWrapping;
  ads.tex.repeat.set(-9, 1);
  const boards = new THREE.Mesh(
    new THREE.CylinderGeometry(BOUNDARY + 3, BOUNDARY + 3, 0.9, 120, 1, true),
    new THREE.MeshBasicMaterial({ map: ads.tex, side: THREE.BackSide }),
  );
  boards.position.set(FIELD_C.x, 0.45, FIELD_C.z);
  scene.add(boards);

  // Stands
  const crowd = canvasTex(1024, 256, (g, w, h) => {
    g.fillStyle = '#2b2f3a'; g.fillRect(0, 0, w, h);
    for (let r = 0; r < h; r += 8) {
      g.fillStyle = (r / 8) % 2 ? '#353a48' : '#262a33'; g.fillRect(0, r, w, 3);
      for (let x = 0; x < w; x += 6) {
        if (Math.random() < 0.72) {
          g.fillStyle = `hsl(${(Math.random() * 360) | 0},${(40 + Math.random() * 40) | 0}%,${(35 + Math.random() * 40) | 0}%)`;
          g.fillRect(x + Math.random() * 2, r + 3, 4, 5);
        }
      }
    }
  });
  crowd.tex.wrapS = THREE.RepeatWrapping;
  crowd.tex.repeat.set(10, 1);
  const stands = new THREE.Mesh(
    new THREE.CylinderGeometry(112, 78, 26, 72, 1, true),
    new THREE.MeshLambertMaterial({ map: crowd.tex, side: THREE.BackSide }),
  );
  stands.position.set(FIELD_C.x, 11, FIELD_C.z);
  scene.add(stands);
  const wall = new THREE.Mesh(
    new THREE.CylinderGeometry(77, 77, 2.6, 72, 1, true),
    new THREE.MeshLambertMaterial({ color: 0x55606f, side: THREE.BackSide }),
  );
  wall.position.set(FIELD_C.x, 1.3, FIELD_C.z);
  scene.add(wall);

  // Sightscreen behind the bowling machine
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(18, 9), new THREE.MeshLambertMaterial({ color: 0x14213d }));
  screen.position.set(0, 4.5, FIELD_C.z - BOUNDARY - 6);
  scene.add(screen);

  // Floodlight towers
  const poleMat = new THREE.MeshLambertMaterial({ color: 0x9aa3ad });
  const lampMat = new THREE.MeshBasicMaterial({ color: 0xfffbe6 });
  for (let k = 0; k < 4; k++) {
    const a = Math.PI / 4 + (k * Math.PI) / 2;
    const x = FIELD_C.x + Math.cos(a) * 100, z = FIELD_C.z + Math.sin(a) * 100;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 1.2, 52, 8), poleMat);
    pole.position.set(x, 26, z);
    scene.add(pole);
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(10, 6, 0.8), lampMat);
    lamp.position.set(x, 54, z);
    lamp.lookAt(FIELD_C.x, 0, FIELD_C.z);
    scene.add(lamp);
  }
}
buildWorld();

// ---------------------------------------------------------------- stumps
function makeStumps(z) {
  const group = new THREE.Group();
  group.position.set(0, 0, z);
  const mat = new THREE.MeshLambertMaterial({ color: 0xf4e7c6 });
  const parts = [];
  for (const x of [-0.095, 0, 0.095]) {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, STUMP_H, 10), mat);
    m.position.set(x, STUMP_H / 2, 0);
    group.add(m); parts.push(m);
  }
  for (const x of [-0.0475, 0.0475]) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.018, 0.018), mat);
    m.position.set(x, STUMP_H + 0.01, 0);
    group.add(m); parts.push(m);
  }
  for (const p of parts) p.userData.home = { pos: p.position.clone(), rot: p.rotation.clone() };
  scene.add(group);
  return { group, parts, down: false };
}
const stumps = makeStumps(0);
makeStumps(-20.12);

function knockStumps(ballVel) {
  stumps.down = true;
  for (const p of stumps.parts) {
    p.userData.vel = new THREE.Vector3(rand(-1, 1) + ballVel.x * 0.1, rand(1.5, 3.5), Math.max(1, ballVel.z * 0.12) + rand(0, 1));
    p.userData.spin = new THREE.Vector3(rand(-12, 12), rand(-12, 12), rand(-12, 12));
  }
}
function resetStumps() {
  stumps.down = false;
  for (const p of stumps.parts) {
    p.position.copy(p.userData.home.pos);
    p.rotation.copy(p.userData.home.rot);
    p.userData.vel = null;
  }
}
function animateStumps(dt) {
  if (!stumps.down) return;
  for (const p of stumps.parts) {
    const v = p.userData.vel;
    if (!v) continue;
    v.y -= G * dt;
    p.position.addScaledVector(v, dt);
    p.rotation.x += p.userData.spin.x * dt;
    p.rotation.z += p.userData.spin.z * dt;
    if (p.position.y < 0.03) { p.position.y = 0.03; v.set(0, 0, 0); p.userData.spin.multiplyScalar(0); }
  }
}

// ---------------------------------------------------------------- bowling machine
const machine = new THREE.Group();
machine.position.set(RELEASE.x, 0, RELEASE.z - 0.35);
{
  const metal = new THREE.MeshLambertMaterial({ color: 0x5c6573 });
  for (let i = 0; i < 3; i++) {
    const a = (i * Math.PI * 2) / 3;
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, 1.65, 6), metal);
    leg.position.set(Math.cos(a) * 0.32, 0.82, Math.sin(a) * 0.32);
    leg.rotation.set(Math.sin(a) * -0.18, 0, Math.cos(a) * 0.18);
    machine.add(leg);
  }
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.42, 0.62), new THREE.MeshLambertMaterial({ color: 0x1f5fbf }));
  body.position.y = 1.82;
  machine.add(body);
  const wheelMat = new THREE.MeshLambertMaterial({ color: 0x1b1b1b });
  for (const x of [-0.13, 0.13]) {
    const w = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.08, 20), wheelMat);
    w.position.set(x, 2.06, 0.3);
    machine.add(w);
  }
  const hopper = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.06, 0.3, 12), metal);
  hopper.position.set(0, 2.25, -0.15);
  machine.add(hopper);
}
const machineLight = new THREE.Mesh(new THREE.SphereGeometry(0.08, 16, 8), new THREE.MeshBasicMaterial({ color: 0x333333 }));
machineLight.position.set(0, 2.5, 0.1);
machine.add(machineLight);
scene.add(machine);

// ---------------------------------------------------------------- ball, trail, markers
const ballMesh = new THREE.Mesh(
  new THREE.SphereGeometry(BALL_R, 20, 14),
  new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x555555, roughness: 0.5 }),
);
ballMesh.visible = false;
scene.add(ballMesh);

const shadowTex = canvasTex(64, 64, (g) => {
  const grd = g.createRadialGradient(32, 32, 2, 32, 32, 31);
  grd.addColorStop(0, 'rgba(0,0,0,0.6)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd; g.fillRect(0, 0, 64, 64);
}).tex;
const shadowMat = new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false });
const ballShadow = new THREE.Mesh(new THREE.PlaneGeometry(0.14, 0.14), shadowMat);
ballShadow.rotation.x = -Math.PI / 2;
ballShadow.visible = false;
scene.add(ballShadow);

const TRAIL_N = 28;
const trailGeo = new THREE.BufferGeometry();
trailGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL_N * 3), 3));
const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45 }));
trail.frustumCulled = false;
trail.visible = false;
scene.add(trail);

const marker = new THREE.Mesh(
  new THREE.RingGeometry(0.06, 0.1, 24),
  new THREE.MeshBasicMaterial({ color: 0xffd24a, transparent: true, depthWrite: false }),
);
marker.rotation.x = -Math.PI / 2;
marker.visible = false;
scene.add(marker);
let markerLife = 0;

const wagonGeo = new THREE.BufferGeometry();
wagonGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
const wagon = new THREE.Line(wagonGeo, new THREE.LineBasicMaterial({ color: 0xffd24a }));
wagon.frustumCulled = false;
wagon.visible = false;
scene.add(wagon);

// ---------------------------------------------------------------- bat
const batHolder = new THREE.Group();
const bat = new THREE.Group();
batHolder.add(bat);
{
  const wood = new THREE.MeshStandardMaterial({ color: 0xe9d09b, roughness: 0.65 });
  const blade = new THREE.Mesh(new THREE.BoxGeometry(0.108, 0.56, 0.045), wood);
  blade.position.set(0, -0.46, -0.0105);
  bat.add(blade);
  const spine = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.46, 0.03), wood);
  spine.position.set(0, -0.48, 0.02);
  bat.add(spine);
  const handle = new THREE.Mesh(
    new THREE.CylinderGeometry(0.017, 0.017, 0.3, 10),
    new THREE.MeshStandardMaterial({ color: 0x8c1d2c, roughness: 0.9 }),
  );
  handle.position.copy(HANDLE_C);
  bat.add(handle);
  const sticker = new THREE.Mesh(new THREE.BoxGeometry(0.094, 0.07, 0.002), new THREE.MeshBasicMaterial({ color: 0x1f5fbf }));
  sticker.position.set(0, -0.26, -0.034);
  bat.add(sticker);
  const sweet = new THREE.Mesh(new THREE.BoxGeometry(0.094, 0.004, 0.002), new THREE.MeshBasicMaterial({ color: 0xffd24a }));
  sweet.position.set(0, -0.58, -0.034);
  bat.add(sweet);
}
scene.add(batHolder);

// Bat pose this frame and last frame, used to sweep the bat between frames.
const prevBatPos = new THREE.Vector3(), curBatPos = new THREE.Vector3();
const prevBatQ = new THREE.Quaternion(), curBatQ = new THREE.Quaternion();
let batTeleport = true;
let frameDt = 1 / 60;

// ---------------------------------------------------------------- fielders
const FIELD_RH = [
  { x: 0.5, z: KEEPER_Z, keeper: true },
  { x: 1.9, z: 10 }, { x: 6, z: 4 }, { x: 24, z: -2 }, { x: 26, z: -18 }, { x: 9, z: -46 },
  { x: -9, z: -46 }, { x: -27, z: -16 }, { x: -26, z: 2 }, { x: -20, z: 34 },
];
const skinMat = new THREE.MeshLambertMaterial({ color: 0xb98b62 });
const whitesMat = new THREE.MeshLambertMaterial({ color: 0xf1efe8 });
const capMat = new THREE.MeshLambertMaterial({ color: 0x14213d });
const keeperMat = new THREE.MeshLambertMaterial({ color: 0x1f5fbf });
const fielders = FIELD_RH.map((f) => {
  const g = new THREE.Group();
  const legs = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.86, 0.2), whitesMat);
  legs.position.y = 0.43;
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 0.42, 4, 8), f.keeper ? keeperMat : whitesMat);
  torso.position.y = 1.14;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 8), skinMat);
  head.position.y = 1.62;
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.125, 0.125, 0.06, 12), capMat);
  cap.position.y = 1.7;
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), shadowMat);
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.01;
  g.add(legs, torso, head, cap, shadow);
  scene.add(g);
  return { mesh: g, base: f, home: new THREE.Vector3(), keeper: !!f.keeper };
});


// ---------------------------------------------------------------- humans (bowler, fielders, umpire)
// Rigged mannequin from the three.js examples (originally Mixamo) with idle/walk/run clips.
// The bowling action and umpire signals are posed procedurally on top of those clips.
const HUMAN_URL = 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r170/examples/models/gltf/Xbot.glb';
const people = [];
const bowler = { p: null, state: 'mark', t: 0, released: false, markZ: -32, boundZ: RELEASE.z - 2.2, speed: 6.5, lineX: RELEASE.x + 0.55, ballInHand: null };
const umpire = { p: null, signal: null, t: 0 };
const DELIVER_T = 0.45, FOLLOW_T = 0.7;

// Player model: the first of these that exists replaces the mannequin. Any humanoid with Mixamo-style
// bone names works (Sketchfab's "Hips_01" style numbering is fine): the mannequin's idle/walk/run
// clips are retargeted onto it by bone name, unless it brings its own clips.
const CUSTOM_URLS = ['./models/player.glb', './models/indian_cricket_player_rigged.glb'];
function retargetBones(root) {
  root.traverse((o) => {
    if (!o.isBone || /_end/i.test(o.name) || o.name.startsWith('mixamorig')) return;
    const base = o.name.replace(/[:_]\d+$/, '').replace(/^mixamorig:?/, '');
    if (/^[A-Z][A-Za-z0-9]*$/.test(base)) o.name = 'mixamorig' + base;
  });
}
// Map the mannequin's clips onto another rig. Both rest in a T-pose but their bones' local axes differ,
// so each keyframe becomes  q' = Rparent^-1 * q * Rbone, where R = (mannequin rest world rot)^-1 * (rig rest world rot).
function retargetClips(xbot, target, hips) {
  xbot.scene.updateMatrixWorld(true);
  target.updateMatrixWorld(true);
  const restOffset = (src, dst) => src.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(dst.getWorldQuaternion(new THREE.Quaternion()));
  const xh = xbot.scene.getObjectByName('mixamorigHips');
  const k = hips.getWorldPosition(new THREE.Vector3()).y / Math.max(1e-6, xh.getWorldPosition(new THREE.Vector3()).y)
    * (xh.parent.getWorldScale(new THREE.Vector3()).x / Math.max(1e-9, hips.parent.getWorldScale(new THREE.Vector3()).x));
  const q = new THREE.Quaternion(), v = new THREE.Vector3();
  return xbot.animations.filter((c) => ['idle', 'walk', 'run'].includes(c.name)).map((c) => {
    const tracks = [];
    for (const t of c.tracks) {
      const [boneName, prop] = t.name.split('.');
      const src = xbot.scene.getObjectByName(boneName), dst = target.getObjectByName(boneName);
      if (!src || !dst) continue;
      const Rb = restOffset(src, dst), Rp = restOffset(src.parent, dst.parent), RpInv = Rp.clone().invert();
      const tt = t.clone();
      if (prop === 'quaternion') {
        for (let i = 0; i < tt.values.length; i += 4) {
          q.fromArray(tt.values, i);
          q.premultiply(RpInv).multiply(Rb);
          q.toArray(tt.values, i);
        }
      } else if (prop === 'position') {
        if (boneName !== 'mixamorigHips') continue;
        for (let i = 0; i < tt.values.length; i += 3) {
          v.fromArray(tt.values, i).applyQuaternion(RpInv).multiplyScalar(k);
          v.toArray(tt.values, i);
        }
      } else continue;
      tracks.push(tt);
    }
    return new THREE.AnimationClip(c.name, c.duration, tracks);
  });
}

function loadHuman() {
  if (!shared.humanPromise3) {
    shared.humanPromise3 = (async () => {
      const loader = new GLTFLoader();
      const xbot = await loader.loadAsync(HUMAN_URL);
      for (const url of CUSTOM_URLS) {
        try {
          const head = await fetch(url, { method: 'HEAD' });
          if (!head.ok) continue;
          const custom = await loader.loadAsync(url);
          retargetBones(custom.scene);
          const hips = custom.scene.getObjectByName('mixamorigHips');
          if (!hips || !custom.scene.getObjectByName('mixamorigRightHand') || !custom.scene.getObjectByName('mixamorigRightForeArm')) {
            tlog('error', { msg: `${url}: no humanoid skeleton found; using the mannequin` });
            continue;
          }
          custom.scene.updateMatrixWorld(true);
          const box = new THREE.Box3().setFromObject(custom.scene);
          const h = box.max.y - box.min.y;
          if (h > 0.1) custom.scene.scale.multiplyScalar(1.8 / h);
          custom.scene.position.y -= box.min.y * (1.8 / h);
          let clips = custom.animations.filter((c) => ['idle', 'walk', 'run'].includes(c.name));
          if (clips.length < 3) clips = retargetClips(xbot, custom.scene, hips);
          tlog('humans-custom', { url, height: +h.toFixed(2) });
          return { xbot, custom: { scene: custom.scene, animations: clips, custom: true } };
        } catch (err) {
          tlog('error', { msg: `${url} failed: ${err?.message || err}` });
        }
      }
      return { xbot, custom: null };
    })();
  }
  return shared.humanPromise3;
}

function makePerson(gltf, { body = 0xf2f0ea, joints = 0x50555f, cap = 0x14213d, hat = false } = {}) {
  const model = SkeletonUtils.clone(gltf.scene);
  const bodyMats = [];
  model.traverse((o) => {
    if (!o.isMesh) return;
    o.frustumCulled = false;
    if (gltf.custom) {
      if (/eye|teeth|tongue/i.test(o.material.name)) { o.visible = false; return; }
      const m = o.material.clone();
      if (/outfit_(top|bottom)/i.test(m.name)) { m.map = null; m.color.set(body); m.emissive = new THREE.Color(body).multiplyScalar(0.18); bodyMats.push(m); }
      o.material = m;
      return;
    }
    const m = o.material.clone();
    m.color.set(/Joints/i.test(m.name) ? joints : body);
    m.metalness = 0; m.roughness = 0.85;
    if (!/Joints/i.test(m.name)) { m.emissive = new THREE.Color(body).multiplyScalar(0.18); bodyMats.push(m); }
    o.material = m;
  });
  const head = model.getObjectByName('mixamorigHead');
  if (head && !gltf.custom) {
    // Bones live under a 0.01 scale, so head-attached props are built in centimetres.
    const capMat = new THREE.MeshLambertMaterial({ color: cap });
    const crown = new THREE.Mesh(new THREE.CylinderGeometry(9.5, 10.5, 7, 14), capMat);
    crown.position.set(0, 17, 1);
    head.add(crown);
    const brim = new THREE.Mesh(hat ? new THREE.CylinderGeometry(16, 16, 1, 16) : new THREE.BoxGeometry(14, 1, 9), capMat);
    brim.position.set(0, 14, hat ? 1 : 9);
    head.add(brim);
  }
  const mixer = new THREE.AnimationMixer(model);
  const actions = {};
  for (const clip of gltf.animations) if (['idle', 'walk', 'run'].includes(clip.name)) actions[clip.name] = mixer.clipAction(clip);
  actions.idle.time = Math.random() * 2;
  actions.idle.play();
  const bone = (n) => model.getObjectByName('mixamorig' + n);
  const p = { model, mixer, actions, bodyMats, current: 'idle',
    bones: { rArm: bone('RightArm'), rFore: bone('RightForeArm'), rHand: bone('RightHand'), lArm: bone('LeftArm'), lFore: bone('LeftForeArm') } };
  // Each bone's own axis is the direction to its child joint (this rig's arms don't all run along +Y).
  for (const [b, c] of [['rArm', 'RightForeArm'], ['rFore', 'RightHand'], ['lArm', 'LeftForeArm'], ['lFore', 'LeftHand']]) {
    const child = bone(c);
    if (p.bones[b] && child) p.bones[b].userData.axis = child.position.clone().normalize();
  }
  people.push(p);
  return p;
}

function setAnim(p, name, timeScale = 1) {
  const a = p.actions[name];
  if (!a) return;
  a.timeScale = timeScale;
  if (p.current === name) return;
  a.reset().fadeIn(0.2).play();
  p.actions[p.current]?.fadeOut(0.2);
  p.current = name;
}

// Point a bone (from its joint toward its child joint) along a world direction.
const _up = new THREE.Vector3(0, 1, 0);
const _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion(), _qc = new THREE.Quaternion(), _va = new THREE.Vector3();
function aimBone(bone, dir) {
  if (!bone) return;
  bone.parent.updateWorldMatrix(true, false);
  bone.updateWorldMatrix(false, false);
  bone.getWorldQuaternion(_qa);
  _va.copy(bone.userData.axis || _up).applyQuaternion(_qa);
  _qb.setFromUnitVectors(_va, dir).multiply(_qa);
  bone.parent.getWorldQuaternion(_qc).invert();
  bone.quaternion.copy(_qc.multiply(_qb));
  bone.updateWorldMatrix(false, true);
}
const armDir = (theta, side = -0.08) => new THREE.Vector3(side, -Math.cos(theta), -Math.sin(theta)).normalize();
const smooth = (k) => k * k * (3 - 2 * k);

function startRunup(del) {
  const spin = del.spin ?? /spin/i.test(del.type);
  bowler.markZ = spin ? -25 : -32;
  bowler.speed = spin ? 3.4 : 5.5 + (del.kmh - 90) / 40;
  // Already at the (pace) mark: a spinner just walks in from closer.
  bowler.p.model.position.set(bowler.lineX, 0, Math.max(bowler.p.model.position.z, bowler.markZ));
  bowler.state = 'runup'; bowler.t = 0; bowler.released = false;
  if (bowler.ballInHand) bowler.ballInHand.visible = true;
}

function releaseFromHand() {
  const hand = bowler.p.bones.rHand;
  const origin = hand.getWorldPosition(new THREE.Vector3());
  origin.y += 0.06;
  if (bowler.ballInHand) bowler.ballInHand.visible = false;
  resetStumps();
  game.current = game.next;
  ball.current = game.current;
  fireBall(game.current, origin);
  game.phase = 'inflight';
}

function updateBowler(dt) {
  const b = bowler, m = b.p.model;
  b.t += dt;
  switch (b.state) {
    case 'mark':
      setAnim(b.p, 'idle'); m.rotation.y = 0;
      break;
    case 'runup':
      m.position.z = Math.min(m.position.z + b.speed * dt, b.boundZ);
      m.rotation.y = 0;
      setAnim(b.p, 'run', clamp(b.speed / 6, 0.55, 1.3));
      if (m.position.z >= b.boundZ) { b.state = 'deliver'; b.t = 0; }
      break;
    case 'deliver': {
      const k = Math.min(1, b.t / DELIVER_T);
      m.position.z = b.boundZ + (RELEASE.z - b.boundZ) * k;
      m.rotation.y = THREE.MathUtils.lerp(-1.1, 0, smooth(k)); // side-on in the bound, chest to the batter at release
      setAnim(b.p, 'run', 0.45);
      if (k >= 1 && b.released) { b.state = 'follow'; b.t = 0; } // poseBowler lets go once the arm is over
      break;
    }
    case 'follow': {
      const k = Math.min(1, b.t / FOLLOW_T);
      m.position.z += b.speed * 0.6 * (1 - k) * dt;
      m.position.x = b.lineX + 0.6 * smooth(k); // veer off the pitch
      m.rotation.y = THREE.MathUtils.lerp(0, 0.6, k);
      setAnim(b.p, 'run', 0.6 * (1 - k) + 0.3);
      if (k >= 1) { b.state = 'return'; b.t = 0; }
      break;
    }
    case 'return': {
      const dx = b.lineX - m.position.x, dz = -32 - m.position.z, d = Math.hypot(dx, dz);
      const step = Math.min(d, 4.5 * dt);
      if (d > 0.05) {
        m.position.x += (dx / d) * step; m.position.z += (dz / d) * step;
        m.rotation.y = Math.atan2(dx, dz);
        setAnim(b.p, 'run', 0.7);
      } else { b.state = 'mark'; m.rotation.y = 0; }
      break;
    }
  }
}

function poseBowler() {
  const b = bowler, bn = b.p.bones;
  let theta = null;
  if (b.state === 'deliver') theta = THREE.MathUtils.lerp(0.3, Math.PI + 0.1, smooth(Math.min(1, b.t / DELIVER_T)));
  else if (b.state === 'follow') theta = THREE.MathUtils.lerp(Math.PI + 0.1, 2 * Math.PI + 0.7, 1 - (1 - Math.min(1, b.t / FOLLOW_T)) ** 2);
  if (theta === null) return;
  const r = armDir(theta, -0.08);
  aimBone(bn.rArm, r); aimBone(bn.rFore, r);
  const l = armDir(theta - 0.8 * Math.PI, 0.25);
  aimBone(bn.lArm, l); aimBone(bn.lFore, l);
  if (b.state === 'deliver' && b.t >= DELIVER_T && !b.released) { b.released = true; releaseFromHand(); }
}

function umpireSignal(type) {
  if (!umpire.p || !type) return;
  umpire.signal = type; umpire.t = 0;
}
function poseUmpire(dt) {
  const u = umpire;
  if (!u.signal) return;
  u.t += dt;
  if (u.t > 2.6) { u.signal = null; return; }
  const bn = u.p.bones;
  // Umpire faces the batter (+Z), so his right hand is toward -X.
  if (u.signal === 'six') {
    const up = new THREE.Vector3(0, 1, 0.05).normalize();
    aimBone(bn.rArm, up); aimBone(bn.rFore, up); aimBone(bn.lArm, up); aimBone(bn.lFore, up);
  } else if (u.signal === 'out') {
    const up = new THREE.Vector3(-0.1, 1, 0.2).normalize();
    aimBone(bn.rArm, up); aimBone(bn.rFore, up);
  } else if (u.signal === 'four') {
    const w = Math.sin(u.t * 7);
    const d = new THREE.Vector3(-0.9 - 0.1 * w, 0.05, 0.45 * w).normalize();
    aimBone(bn.rArm, d); aimBone(bn.rFore, d);
  }
}

function updatePeople(dt) {
  if (bowler.p) updateBowler(dt);
  for (const p of people) p.mixer.update(dt);
  if (bowler.p) poseBowler();
  if (umpire.p) poseUmpire(dt);
}

async function setupHumans() {
  if (TUNE.humans === false) return;
  let rigs;
  try { rigs = await loadHuman(); } catch (err) { tlog('error', { msg: `human model failed: ${err?.message || err}` }); return; }
  if (disposed) return;
  // The detailed model costs ~10 draw calls each, so only people near you get it; deep fielders use the mannequin.
  const near = rigs.custom || rigs.xbot, far = rigs.xbot;
  const gltf = near;
  // Fielders and keeper
  for (const f of fielders) {
    const close = f.keeper || (TUNE.detailedFielders && Math.hypot(f.base.x, f.base.z - STANCE_Z) < 16);
    const p = makePerson(close ? near : far, f.keeper ? { body: 0xf2f0ea, joints: 0x1f3f8f, cap: 0x1f5fbf } : {});
    for (const c of f.mesh.children) if (c.geometry?.type !== 'PlaneGeometry') c.visible = false; // keep the blob shadow
    f.mesh.add(p.model);
    f.person = p;
  }
  // Bowler
  bowler.p = makePerson(gltf, { cap: 0x8c1d2c });
  bowler.p.model.position.set(bowler.lineX, 0, -32);
  scene.add(bowler.p.model);
  const ballInHand = new THREE.Mesh(new THREE.SphereGeometry(3.6, 12, 8), new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x444444 }));
  ballInHand.position.set(0, 9, 3);
  bowler.p.bones.rHand.add(ballInHand);
  bowler.p.model.updateMatrixWorld(true);
  const handK = 0.01 / bowler.p.bones.rHand.getWorldScale(new THREE.Vector3()).x;
  ballInHand.scale.setScalar(handK);
  ballInHand.position.multiplyScalar(handK);
  bowler.ballInHand = ballInHand;
  const bShadow = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), shadowMat);
  bShadow.rotation.x = -Math.PI / 2; bShadow.position.y = 0.01;
  bowler.p.model.add(bShadow);
  // Umpire behind the stumps at the bowler's end, a little to the side so you can see the run-up
  umpire.p = makePerson(gltf, { body: 0xe9e4d6, joints: 0x22252b, cap: 0xf4f1e8, hat: true });
  umpire.p.model.position.set(-0.75, 0, -22.4);
  scene.add(umpire.p.model);
  machine.visible = false;
  applyKits();
  tlog('humans', { count: people.length });
}

// ---------------------------------------------------------------- scoreboard, popup, help panel
const board = canvasTex(1024, 512);
const boardMesh = new THREE.Mesh(new THREE.PlaneGeometry(10, 5), new THREE.MeshBasicMaterial({ map: board.tex }));
boardMesh.position.set(0, 6.2, -30);
scene.add(boardMesh);
const boardFrame = new THREE.Mesh(new THREE.BoxGeometry(10.4, 5.4, 0.3), new THREE.MeshLambertMaterial({ color: 0x1a1f2b }));
boardFrame.position.set(0, 6.2, -30.2);
scene.add(boardFrame);
for (const x of [-3.5, 3.5]) {
  const post = new THREE.Mesh(new THREE.BoxGeometry(0.3, 3.6, 0.3), new THREE.MeshLambertMaterial({ color: 0x1a1f2b }));
  post.position.set(x, 1.8, -30.2);
  scene.add(post);
}

const popup = canvasTex(1024, 256);
const popupSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: popup.tex, transparent: true, depthTest: false }));
popupSprite.scale.set(3.2, 0.8, 1);
popupSprite.position.set(0, 2.5, -7);
popupSprite.renderOrder = 10;
popupSprite.visible = false;
scene.add(popupSprite);
let popupLife = 0;

function showPopup(text, color = '#ffffff', sub = '') {
  const g = popup.ctx;
  g.clearRect(0, 0, 1024, 256);
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = '900 120px system-ui, sans-serif';
  g.lineWidth = 14; g.strokeStyle = 'rgba(0,0,0,0.75)';
  g.strokeText(text, 512, sub ? 100 : 128);
  g.fillStyle = color; g.fillText(text, 512, sub ? 100 : 128);
  if (sub) {
    g.font = '700 52px system-ui, sans-serif';
    g.lineWidth = 8; g.strokeText(sub, 512, 205);
    g.fillStyle = '#ffffff'; g.fillText(sub, 512, 205);
  }
  popup.tex.needsUpdate = true;
  popupSprite.visible = true;
  popupSprite.material.opacity = 1;
  popupLife = 2.6;
}

const help = canvasTex(512, 384, (g) => {
  g.fillStyle = 'rgba(10,16,30,0.88)'; g.fillRect(0, 0, 512, 384);
  g.fillStyle = '#ffd24a'; g.font = 'bold 34px system-ui, sans-serif'; g.fillText('Controls', 24, 50);
  g.fillStyle = '#eef3ff'; g.font = '24px system-ui, sans-serif';
  const lines = [
    'Swing the bat controller like a bat',
    'Trigger: bowl / restart',
    'A / X: take guard (stance, bat grounded)',
    'Grip: free - squeeze to hold the bat',
    'B / Y or stick click: menu',
    'Hold stick click 1.5s: swap hand',
    'Stick up/down: bat angle',
    'Stick left/right: bat face',
  ];
  lines.forEach((l, i) => g.fillText(l, 24, 100 + i * 36));
});
const helpMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.0, 0.75), new THREE.MeshBasicMaterial({ map: help.tex, transparent: true }));
helpMesh.visible = false;
scene.add(helpMesh);

// ---------------------------------------------------------------- audio (all synthesised)
// The AudioContext lives in engine.shared so it survives hot swaps.
let ac = shared.ac, noiseBuf = shared.noiseBuf, crowdGain = shared.crowdGain;
function audio() {
  if (!ac) {
    ac = shared.ac = new (window.AudioContext || window.webkitAudioContext)();
    noiseBuf = shared.noiseBuf = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    const src = ac.createBufferSource(); src.buffer = noiseBuf; src.loop = true;
    const f = ac.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 420;
    crowdGain = shared.crowdGain = ac.createGain(); crowdGain.gain.value = 0.035;
    src.connect(f).connect(crowdGain).connect(ac.destination); src.start();
  }
  if (false) {
    ac = new (window.AudioContext || window.webkitAudioContext)();
    noiseBuf = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    // Low crowd murmur
    const src = ac.createBufferSource(); src.buffer = noiseBuf; src.loop = true;
    const f = ac.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 420;
    crowdGain = ac.createGain(); crowdGain.gain.value = 0.035;
    src.connect(f).connect(crowdGain).connect(ac.destination); src.start();
  }
  if (ac.state === 'suspended') ac.resume();
  return ac;
}
function sNoise(type, freq, q, peak, attack, decay, delay = 0) {
  if (!ac) return;
  const t = ac.currentTime + delay;
  const src = ac.createBufferSource(); src.buffer = noiseBuf;
  const f = ac.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  src.connect(f).connect(g).connect(ac.destination);
  src.start(t, Math.random()); src.stop(t + attack + decay + 0.05);
}
function sTone(type, f0, f1, peak, decay, delay = 0) {
  if (!ac) return;
  const t = ac.currentTime + delay;
  const o = ac.createOscillator(); o.type = type;
  o.frequency.setValueAtTime(f0, t);
  o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + decay);
  const g = ac.createGain();
  g.gain.setValueAtTime(peak, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
  o.connect(g).connect(ac.destination);
  o.start(t); o.stop(t + decay + 0.05);
}
const sfx = {
  hit(zone, strength) {
    const s = clamp(strength, 0.25, 1);
    if (zone === 'middle') {
      sNoise('bandpass', 1900, 1.1, 0.9 * s, 0.002, 0.09);
      sTone('triangle', 1250, 900, 0.35 * s, 0.035);
      sTone('sine', 230, 140, 0.5 * s, 0.13);
    } else if (zone === 'edge') {
      sNoise('highpass', 3800, 0.8, 0.6 * s, 0.001, 0.05);
      sTone('square', 2600, 2300, 0.08, 0.04);
    } else if (zone === 'toe') {
      sNoise('lowpass', 650, 0.8, 0.8 * s, 0.002, 0.15);
      sTone('sine', 120, 70, 0.5, 0.18);
    } else if (zone === 'handle') {
      sNoise('lowpass', 420, 0.8, 0.7, 0.002, 0.12);
      sTone('sawtooth', 70, 50, 0.18, 0.22);
    } else {
      sNoise('bandpass', 1200, 1.0, 0.75 * s, 0.002, 0.08);
      sTone('sine', 180, 120, 0.35 * s, 0.1);
    }
  },
  bounce(v) { sNoise('lowpass', 520, 0.7, clamp(v * 0.05, 0.05, 0.4), 0.002, 0.06); },
  machine() { sTone('sine', 95, 40, 0.6, 0.25); sNoise('lowpass', 900, 0.8, 0.45, 0.003, 0.1); },
  beep(high) { sTone('sine', high ? 1320 : 880, high ? 1320 : 880, 0.18, 0.12); },
  stumps() {
    for (let i = 0; i < 4; i++) sTone('triangle', rand(1500, 2600), rand(1200, 2000), 0.2, 0.08, i * 0.035);
    sNoise('bandpass', 2600, 1.5, 0.4, 0.002, 0.12);
  },
  cheer(big) {
    sNoise('bandpass', 900, 0.5, big ? 0.55 : 0.3, 0.3, big ? 2.4 : 1.4);
    sNoise('bandpass', 2200, 0.7, big ? 0.25 : 0.12, 0.25, big ? 2.0 : 1.2, 0.05);
  },
  groan() { sNoise('lowpass', 500, 0.6, 0.4, 0.15, 1.3); },
};

// ---------------------------------------------------------------- game state
const store = (() => { try { return JSON.parse(localStorage.getItem('sweetspot.best')) || {}; } catch { return {}; } })();
const game = {
  mode: 'nets', diff: 0, right: true, auto: true, view: 0, voice: true, helpPanel: 'auto', commPanel: 'auto',
  runs: 0, wkts: 0, balls: 0, fours: 0, sixes: 0,
  target: 0, maxBalls: 12, maxWkts: 3, finished: false,
  phase: 'idle', timer: 0, last: 'Press Bowl to start', next: null, current: null,
  longest: store.longest || 0, shot: null,
};
const hand = () => (game.right ? 1 : -1);
const stanceX = () => -0.4 * hand();

const ball = {
  active: false, resolved: false, hit: false, bounced: false, rolling: false, groundSinceHit: false,
  pos: new THREE.Vector3(), prevPos: new THREE.Vector3(), vel: new THREE.Vector3(), ax: 0, turn: 0, eB: 0.52,
  sinceHit: 0, sinceFire: 0, zone: null, exitSpeed: 0, nearMiss: 9, holder: null,
};

function makeDelivery() {
  const bw = curBowler();
  if (game.mode === 'match' && bw) return matchDelivery(bw);
  const d = DIFFS[game.diff];
  const s = hand();
  const type = pick(d.types);
  let kmh = rand(...d.speed), ax = 0, turn = 0, bz = rand(...d.len), eB = 0.52;
  const lx = rand(...d.line) * s;
  switch (type) {
    case 'Inswinger': ax = -s * rand(1.8, 3.2); break;
    case 'Outswinger': ax = s * rand(1.8, 3.2); break;
    case 'Seamer': turn = (Math.random() < 0.5 ? -1 : 1) * rand(0.5, 1.1); break;
    case 'Off-spin': kmh = rand(74, 88); turn = -s * rand(1.0, 1.8); bz = rand(-6.5, -3); break;
    case 'Leg-spin': kmh = rand(72, 86); turn = s * rand(1.2, 2.0); bz = rand(-6.5, -3); break;
    case 'Bouncer': bz = rand(-11, -9); eB = 0.62; break;
    case 'Yorker': bz = rand(-1.6, -1.05); break;
  }
  return { type, kmh: Math.round(kmh * TUNE.speedScale), ax, turn, bz, lx, eB };
}

// Per-delivery recording: ball and bat paths, contact details, outcome.
let rec = null;
const SWEET_LOCAL = new THREE.Vector3(0, -0.58, 0);
const prevSweet = new THREE.Vector3(), curSweet = new THREE.Vector3();

function sampleRecording() {
  curSweet.copy(SWEET_LOCAL).applyQuaternion(curBatQ).add(curBatPos);
  const speed = prevSweet.distanceTo(curSweet) / frameDt;
  prevSweet.copy(curSweet);
  if (!rec || rec.done || !ball.active) return;
  rec.samples.push({ t: r3(ball.sinceFire), b: v3(ball.pos), s: v3(curSweet), h: v3(curBatPos), v: r3(speed) });
}

function finishRecording(kind, runs, text, sub) {
  if (!rec || rec.done) return;
  rec.done = true;
  rec.outcome = { kind, runs, text, sub };
  rec.nearMiss = r3(ball.nearMiss);
  const S = rec.samples;
  let peak = 0, tPeak = null;
  for (const s of S) if (s.v > peak && s.v < 45) { peak = s.v; tPeak = s.t; }
  rec.peakBatSpeed = r3(peak);
  // When did the ball reach the bat's depth (z of the sweet spot)?
  const arrive = S.find((s) => s.b[2] >= s.s[2]);
  rec.arrive = arrive ? { t: arrive.t, ball: arrive.b, sweet: arrive.s } : null;
  // timing: + means swing peaked after the ball arrived (late), - means early. ms.
  rec.timing = peak < 4 ? 'no-swing' : arrive ? Math.round((tPeak - arrive.t) * 1000) : 'n/a';
  const anomalies = [];
  if (!rec.contact && ball.nearMiss < BALL_R * 0.9) anomalies.push('pass-through: ball overlapped the bat but no contact was registered');
  if (S.some((s) => s.v > 45)) anomalies.push(`tracking spike: bat point moved at ${Math.max(...S.map((s) => s.v)).toFixed(0)} m/s in one frame`);
  if (arrive && Math.hypot(arrive.b[0] - arrive.s[0], arrive.b[1] - arrive.s[1]) > 0.6) anomalies.push('bat far from ball line when the ball arrived');
  rec.anomalies = anomalies;
  rec.xr = renderer.xr.isPresenting;
  rec.settings = { mode: game.mode, diff: game.diff, right: game.right, batTilt: r3(batTilt), batRoll: r3(batRoll) };
  tlog('ball', rec);
}

function fireBall(del, origin = null) {
  rec = { del, samples: [], contact: null, done: false };
  ball.fireId = (ball.fireId || 0) + 1;
  const v = del.kmh / 3.6;
  const p0 = origin && origin.distanceTo(RELEASE) < 0.9 ? origin.clone() : RELEASE.clone();
  const t = (del.bz - p0.z) / v;
  const tAfter = Math.max(0.05, -del.bz / (v * 0.88));
  const bx = del.lx - del.turn * tAfter;
  ball.pos.copy(p0);
  ball.vel.set((bx - p0.x - 0.5 * del.ax * t * t) / t, (BALL_R - p0.y + 0.5 * G * t * t) / t, v);
  Object.assign(ball, {
    active: true, resolved: false, hit: false, bounced: false, rolling: false, groundSinceHit: false,
    ax: del.ax, turn: del.turn, eB: del.eB, sinceHit: 0, sinceFire: 0, zone: null, exitSpeed: 0,
    nearMiss: 9, holder: null,
  });
  ballMesh.visible = true; ballShadow.visible = true;
  const arr = trailGeo.attributes.position.array;
  for (let i = 0; i < TRAIL_N; i++) arr.set([p0.x, p0.y, p0.z], i * 3);
  trailGeo.attributes.position.needsUpdate = true;
  trail.visible = true;
  wagon.visible = false;
  sfx.machine();
}

function newGame() {
  Object.assign(game, { runs: 0, wkts: 0, balls: 0, fours: 0, sixes: 0, finished: false, phase: 'idle', timer: 0, shot: null });
  game.target = DIFFS[game.diff].target;
  game.last = game.mode === 'chase' ? `Chase ${game.target} off ${game.maxBalls} balls` : 'Press Bowl to start';
  game.next = makeDelivery();
  ball.active = false; ballMesh.visible = false; ballShadow.visible = false; trail.visible = false; wagon.visible = false;
  resetStumps();
  machineLight.material.color.set(0x333333);
  drawBoard(); refreshHud();
}

// Settings survive reloads (including the live-update reload).
function saveSettings() {
  try {
    localStorage.setItem('sweetspot.settings', JSON.stringify({
      mode: game.mode === 'match' ? 'nets' : game.mode, diff: game.diff, right: game.right, auto: game.auto, view: game.view, voice: game.voice, helpPanel: game.helpPanel, commPanel: game.commPanel, batTilt, batRoll, floorOffset, batLineShift, batCal, batCalHand: game.right ? 'right' : 'left',
    }));
  } catch { /* ignore */ }
  tlog('settings', { mode: game.mode, diff: game.diff, right: game.right, auto: game.auto, batTilt: r3(batTilt), batRoll: r3(batRoll) });
}
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('sweetspot.settings'));
    if (!s) return;
    Object.assign(game, { helpPanel: s.helpPanel ?? 'auto', commPanel: s.commPanel ?? 'auto', voice: s.voice ?? true, mode: s.mode === 'chase' ? 'chase' : 'nets', diff: s.diff ?? game.diff, right: s.right ?? game.right, auto: s.auto ?? game.auto, view: s.view ?? game.view });
    batTilt = s.batTilt ?? 0; batRoll = s.batRoll ?? 0; floorOffset = s.floorOffset ?? 0; batLineShift = s.batLineShift ?? 0; batCal = s.batCal ?? null; if (s.batCalHand && s.batCalHand !== (game.right ? 'right' : 'left')) batCal = null;
  } catch { /* ignore */ }
}

function requestBowl() {
  audio();
  if (menu.open) return;
  if (game.finished) { if (match) openMenu(postMatchMenu()); else newGame(); return; }
  if (game.phase === 'idle') { game.phase = 'countdown'; game.timer = 0; }
}

function strikerDist(p) { return Math.hypot(p.x, p.z - STANCE_Z); }

function resolve(kind, runs, text, color, sub = '') {
  if (ball.resolved) return;
  ball.resolved = true;
  finishRecording(kind, runs, text, sub);
  game.phase = 'result'; game.timer = 0; game.balls++;
  game.runs += runs;
  if (runs === 4) game.fours++;
  if (runs === 6) game.sixes++;
  if (kind === 'out') { game.wkts++; sfx.groan(); }
  if (runs >= 4) sfx.cheer(runs === 6);
  umpireSignal(kind === 'out' ? 'out' : runs === 6 ? 'six' : runs === 4 ? 'four' : null);
  if (ball.hit) {
    const d = strikerDist(ball.pos);
    if (d > game.longest && (kind === 'runs' || runs >= 4)) {
      game.longest = Math.round(d);
      try { localStorage.setItem('sweetspot.best', JSON.stringify({ longest: game.longest })); } catch { /* ignore */ }
    }
    const a = wagonGeo.attributes.position.array;
    a.set([0, 0.03, STANCE_Z, ball.pos.x, 0.03, ball.pos.z]);
    wagonGeo.attributes.position.needsUpdate = true;
    wagon.visible = true;
  }
  game.last = sub ? `${text} · ${sub}` : text;

  if (game.mode === 'match' && match) {
    matchBall(kind, runs, text, sub);
    if (!checkMatchEnd()) showPopup(text, color, sub);
  } else if (game.mode === 'chase') {
    const need = game.target - game.runs;
    if (need <= 0) { game.finished = true; game.last = 'You won the chase!'; showPopup('CHASE WON!', '#7dff9a', text); sfx.cheer(true); }
    else if (game.wkts >= game.maxWkts || game.balls >= game.maxBalls) {
      game.finished = true; game.last = `Fell short by ${need}`; showPopup('ALL OVER', '#ff6b6b', `Short by ${need}`);
    } else showPopup(text, color, sub);
  } else showPopup(text, color, sub);

  game.next = makeDelivery();
  drawBoard();
}

function resolveRuns(fielded) {
  const d = strikerDist(ball.pos);
  const r = d < 12 ? 0 : d < 26 ? 1 : d < 44 ? 2 : 3;
  const sub = `${Math.round(d)}m${ball.zone ? ' · ' + ZONES[ball.zone].label : ''}`;
  if (r === 0) resolve('runs', 0, fielded ? 'Fielded' : 'Dot ball', '#cfd8ea', sub);
  else resolve('runs', r, `${r} run${r > 1 ? 's' : ''}`, '#ffffff', sub);
}

// ---------------------------------------------------------------- physics
const tmpV = new THREE.Vector3(), tmpV2 = new THREE.Vector3(), tmpL = new THREE.Vector3();
const cp = new THREE.Vector3(), nL = new THREE.Vector3(), nW = new THREE.Vector3();
const iPos = new THREE.Vector3(), iQ = new THREE.Quaternion(), iQinv = new THREE.Quaternion();
const vBat = new THREE.Vector3();

function closestInBox(local, c, h, out) {
  return out.set(
    clamp(local.x, c.x - h.x, c.x + h.x),
    clamp(local.y, c.y - h.y, c.y + h.y),
    clamp(local.z, c.z - h.z, c.z + h.z),
  );
}

function checkBat(frac) {
  if (ball.hit || ball.pos.z < -4 || ball.pos.z > 1.5) return;
  iPos.lerpVectors(prevBatPos, curBatPos, frac);
  iQ.slerpQuaternions(prevBatQ, curBatQ, frac);
  iQinv.copy(iQ).invert();
  tmpL.copy(ball.pos).sub(iPos).applyQuaternion(iQinv);

  let isHandle = false;
  closestInBox(tmpL, BLADE_C, BLADE_H, cp);
  let dist = tmpL.distanceTo(cp);
  ball.nearMiss = Math.min(ball.nearMiss, dist);
  if (dist >= BALL_R) {
    closestInBox(tmpL, HANDLE_C, HANDLE_H, cp);
    dist = tmpL.distanceTo(cp);
    if (dist >= BALL_R) return;
    isHandle = true;
  }
  // Take the contact normal from where the ball was one sub-step ago (before it sank in),
  // so a fast ball that penetrates near an edge isn't judged against the wrong face.
  prevL.copy(ball.prevPos).sub(iPos).applyQuaternion(iQinv);
  closestInBox(prevL, isHandle ? HANDLE_C : BLADE_C, isHandle ? HANDLE_H : BLADE_H, prevCp);
  const pd = prevL.distanceTo(prevCp);
  if (pd > 1e-6) nL.copy(prevL).sub(prevCp).divideScalar(pd);
  else if (dist > 1e-6) nL.copy(tmpL).sub(cp).divideScalar(dist);
  else nL.set(0, 0, tmpL.z >= BLADE_C.z ? 1 : -1);
  nW.copy(nL).applyQuaternion(iQ);

  // Bat velocity at the contact point
  tmpV.copy(cp).applyQuaternion(curBatQ).add(curBatPos);
  tmpV2.copy(cp).applyQuaternion(prevBatQ).add(prevBatPos);
  vBat.subVectors(tmpV, tmpV2).divideScalar(Math.max(frameDt, 1 / 240));
  const rawBatSpeed = vBat.length();
  vBat.multiplyScalar(TUNE.batPower ?? 1);
  if (vBat.length() > TUNE.maxBatSpeed) vBat.setLength(TUNE.maxBatSpeed);

  const vnBall = ball.vel.dot(nW), vnBat = vBat.dot(nW);
  if (vnBall - vnBat >= 0) return; // already separating

  let zone;
  if (isHandle) zone = 'handle';
  else if (Math.abs(cp.x) >= 0.048 && Math.abs(nL.x) > 0.6) zone = 'edge';
  else if (cp.y < -0.68) zone = 'toe';
  else if (cp.y > -0.44) zone = 'high';
  else zone = 'middle';
  const q = TUNE.zoneQ[zone] ?? ZONES[zone].q;

  // Apparent coefficient of restitution model: v_out = (1+q) v_bat - q v_in, along the normal.
  const vnOut = (1 + q) * vnBat - q * vnBall;
  const vtBall = tmpV.copy(ball.vel).addScaledVector(nW, -vnBall);
  const vtBat = tmpV2.copy(vBat).addScaledVector(nW, -vnBat);
  ball.vel.copy(vtBall.multiplyScalar(0.55)).addScaledVector(vtBat, 0.3).addScaledVector(nW, vnOut);

  // Push the ball out of the bat
  ball.pos.copy(cp).applyQuaternion(iQ).add(iPos).addScaledVector(nW, BALL_R + 0.002);

  ball.hit = true; ball.sinceHit = 0; ball.groundSinceHit = false; ball.rolling = false; ball.zone = zone;
  ball.exitSpeed = ball.vel.length();
  ball.batSpeed = vBat.length();
  if (rec) {
    rec.contact = {
      t: r3(ball.sinceFire), zone, local: v3(cp), normal: v3(nW), batSpeed: r3(rawBatSpeed),
      vBat: v3(vBat), vIn: r3(-vnBall), exitKmh: Math.round(ball.exitSpeed * 3.6), exitVel: v3(ball.vel), q,
    };
  }
  const strength = clamp(Math.abs(vnOut - vnBall) / 40, 0, 1);
  sfx.hit(zone, strength + 0.2);
  const [hi, ms] = ZONES[zone].haptic;
  buzz(clamp(hi * (0.6 + strength), 0, 1), ms);
}

function handleGround() {
  const onPitch = Math.abs(ball.pos.x) < 1.6 && ball.pos.z < 1.3 && ball.pos.z > -21.4;
  if (!ball.hit && !ball.bounced) {
    ball.bounced = true;
    const vIn = -ball.vel.y;
    ball.vel.y = vIn * ball.eB;
    ball.vel.z *= 0.88;
    ball.vel.x = ball.vel.x * 0.9 + ball.turn;
    sfx.bounce(vIn);
    marker.position.set(ball.pos.x, 0.012, ball.pos.z);
    marker.visible = true; markerLife = 1.6;
    return;
  }
  const vIn = -ball.vel.y;
  if (ball.hit) ball.groundSinceHit = true;
  if (vIn < 1.0) { ball.vel.y = 0; ball.rolling = true; return; }
  ball.vel.y = vIn * (onPitch ? 0.5 : 0.38);
  ball.vel.x *= 0.8; ball.vel.z *= 0.8;
  if (vIn > 2) sfx.bounce(vIn * 0.6);
}

const prevL = new THREE.Vector3(), prevCp = new THREE.Vector3();
function stepBall(dt, frac) {
  if (ball.holder) return;
  ball.prevPos.copy(ball.pos);
  if (!ball.hit && !ball.bounced) ball.vel.x += ball.ax * dt;
  if (ball.hit) {
    const sp = ball.vel.length();
    ball.vel.addScaledVector(ball.vel, -DRAG_K * sp * dt);
  }
  if (!ball.rolling) ball.vel.y -= G * dt;
  ball.pos.addScaledVector(ball.vel, dt);

  if (ball.pos.y < BALL_R) {
    ball.pos.y = BALL_R;
    if (ball.vel.y < 0) handleGround();
  }
  if (ball.rolling) {
    ball.vel.y = 0; ball.pos.y = BALL_R;
    const h = Math.hypot(ball.vel.x, ball.vel.z);
    if (h > 1e-4) {
      const nh = Math.max(0, h - 1.3 * dt);
      ball.vel.x *= nh / h; ball.vel.z *= nh / h;
    }
  }

  // Stumps
  if (!stumps.down && Math.abs(ball.pos.z) < 0.02 + BALL_R && Math.abs(ball.pos.x) < STUMP_HW + BALL_R * 0.5
      && ball.pos.y < STUMP_H + BALL_R * 0.5) {
    knockStumps(ball.vel);
    sfx.stumps();
    ball.vel.z *= -0.15; ball.vel.x *= 0.5;
    if (!ball.resolved) {
      if (!ball.hit) resolve('out', 0, 'BOWLED!', '#ff6b6b', ball.current?.type || '');
      else if (ball.sinceHit < 1.2) resolve('out', 0, 'PLAYED ON!', '#ff6b6b', ZONES[ball.zone].label);
    }
  }

  if (!ball.resolved) checkBat(frac);
}

// ---------------------------------------------------------------- fielding
const landing = new THREE.Vector3();
function predictTarget() {
  const b = ball;
  if (!b.groundSinceHit && !b.rolling) {
    const vy = b.vel.y, y = b.pos.y - BALL_R;
    const t = (vy + Math.sqrt(Math.max(0, vy * vy + 2 * G * y))) / G;
    landing.set(b.pos.x + b.vel.x * t * 0.85, 0, b.pos.z + b.vel.z * t * 0.85);
  } else {
    landing.set(b.pos.x + b.vel.x * 0.5, 0, b.pos.z + b.vel.z * 0.5);
  }
  return landing;
}

function updateFielders(dt) {
  const chasing = ball.active && ball.hit && !ball.resolved;
  let chasers = [];
  if (chasing) {
    const tgt = predictTarget();
    chasers = fielders
      .map((f) => ({ f, d: Math.hypot(f.mesh.position.x - tgt.x, f.mesh.position.z - tgt.z) }))
      .sort((a, b) => a.d - b.d).slice(0, 2).filter((c) => c.d < 35).map((c) => c.f);
    for (const f of chasers) {
      const p = f.mesh.position;
      const dx = tgt.x - p.x, dz = tgt.z - p.z, d = Math.hypot(dx, dz);
      const step = Math.min(d, (f.keeper ? 4.5 : 6.5) * dt);
      if (d > 0.05) { p.x += (dx / d) * step; p.z += (dz / d) * step; }
    }
  }
  for (const f of fielders) {
    const p = f.mesh.position;
    if (!chasing || !chasers.includes(f)) {
      if (!ball.active || ball.resolved || !ball.hit) {
        const dx = f.home.x - p.x, dz = f.home.z - p.z, d = Math.hypot(dx, dz);
        const step = Math.min(d, 3.5 * dt);
        if (d > 0.01) { p.x += (dx / d) * step; p.z += (dz / d) * step; }
      }
    }
    // Speed this frame drives walk/run; face the way you're running, otherwise watch the ball.
    const moved = Math.hypot(p.x - (f.lastX ?? p.x), p.z - (f.lastZ ?? p.z));
    f.speed = dt > 0 ? moved / dt : 0;
    if (moved > 1e-4) f.mesh.lookAt(p.x + (p.x - f.lastX), 0, p.z + (p.z - f.lastZ));
    else if (ball.active && !ball.holder) f.mesh.lookAt(ball.pos.x, 0, ball.pos.z);
    f.lastX = p.x; f.lastZ = p.z;
    if (f.person) setAnim(f.person, f.speed > 3 ? 'run' : f.speed > 0.4 ? 'walk' : 'idle', f.speed > 3 ? f.speed / 6.5 : 1);

    // Catching / fielding
    if (chasing && !ball.resolved) {
      const hd = Math.hypot(ball.pos.x - p.x, ball.pos.z - p.z);
      if (hd < 1.15 && ball.pos.y < 2.4 && f.dropped !== ball.fireId) {
        if (!ball.groundSinceHit && !ball.rolling && ball.pos.y > 0.08) {
          // Harder hits are harder to hold: ~95% at 40 km/h, ~50% at 90, ~20% at 125+.
          const kmh = ball.vel.length() * 3.6;
          const pCatch = clamp(1.25 - kmh / 120, TUNE.minCatch ?? 0.15, 0.95) * (hd < 0.6 ? 1 : 0.8);
          if (Math.random() < pCatch) {
            ball.holder = f;
            resolve('out', 0, 'CAUGHT!', '#ff6b6b', `${Math.round(strikerDist(ball.pos))}m · ${ZONES[ball.zone].label}`);
          } else {
            // Dropped: the ball pops off the hands, loses pace and stays live for runs.
            f.dropped = ball.fireId;
            ball.vel.multiplyScalar(0.35);
            ball.vel.y = Math.abs(ball.vel.y) * 0.5 + 1;
            ball.groundSinceHit = true;
            showPopup('DROPPED!', '#ffd24a', `${Math.round(kmh)} km/h`);
            if (match) say(pick([`Dropped! ${f.name ? sur(f.name) : 'The fielder'} puts it down!`, `Oh, that's a chance gone. ${f.name ? sur(f.name) : 'The fielder'} drops it.`]), { voice: spokenFor('dropped') });
            sfx.cheer(false);
            if (rec) rec.dropped = true;
          }
        } else if (ball.pos.y < 0.7) {
          ball.holder = f;
          resolveRuns(true);
        }
      }
    }
  }
  if (ball.holder) ball.pos.set(ball.holder.mesh.position.x, 1.2, ball.holder.mesh.position.z);
}

function placeFielders() {
  const s = hand();
  for (const f of fielders) {
    f.home.set(f.base.x * s, 0, f.base.z);
    f.mesh.position.copy(f.home);
  }
}

// ---------------------------------------------------------------- outcomes
function checkOutcomes(dt) {
  if (!ball.active || ball.resolved) return;
  ball.sinceFire += dt;
  if (!ball.hit) {
    if (ball.pos.z > KEEPER_Z - 1 || ball.sinceFire > 6) {
      ball.holder = fielders[0];
      if (ball.nearMiss < 0.12) resolve('runs', 0, 'Beaten!', '#ffd24a', 'Played and missed');
      else resolve('runs', 0, 'Dot ball', '#cfd8ea', 'Left alone');
    }
    return;
  }
  ball.sinceHit += dt;
  const hd = Math.hypot(ball.pos.x - FIELD_C.x, ball.pos.z - FIELD_C.z);
  if (hd > BOUNDARY) {
    const d = Math.round(strikerDist(ball.pos));
    if (!ball.groundSinceHit) resolve('runs', 6, 'SIX!', '#ffd24a', `${d}m · ${Math.round(ball.exitSpeed * 3.6)} km/h off the bat`);
    else resolve('runs', 4, 'FOUR!', '#7dff9a', ZONES[ball.zone].label);
    return;
  }
  const h = Math.hypot(ball.vel.x, ball.vel.z);
  if ((ball.rolling && h < 0.4) || ball.sinceHit > 10) resolveRuns(false);
}

// ---------------------------------------------------------------- scoreboard drawing
function drawBoard() {
  if (game.mode === 'match' && match) { drawMatchBoard(); return; }
  const g = board.ctx, W = 1024, H = 512;
  g.fillStyle = '#0b1220'; g.fillRect(0, 0, W, H);
  g.strokeStyle = '#ffd24a'; g.lineWidth = 6; g.strokeRect(8, 8, W - 16, H - 16);
  g.textBaseline = 'alphabetic'; g.textAlign = 'left';

  const d = DIFFS[game.diff];
  g.fillStyle = '#ffd24a'; g.font = '800 46px system-ui, sans-serif';
  g.fillText(game.mode === 'chase' ? 'CHASE' : 'NETS', 40, 72);
  g.fillStyle = '#a9b6d3'; g.font = '600 34px system-ui, sans-serif';
  g.fillText(`${d.name} · ${game.right ? 'Right' : 'Left'}-hander`, 230, 72);

  g.fillStyle = '#ffffff'; g.font = '900 150px system-ui, sans-serif';
  g.fillText(`${game.runs}/${game.wkts}`, 40, 230);

  g.font = '600 34px system-ui, sans-serif'; g.fillStyle = '#d6def0';
  const overs = `${Math.floor(game.balls / 6)}.${game.balls % 6}`;
  if (game.mode === 'chase') {
    const need = Math.max(0, game.target - game.runs), left = game.maxBalls - game.balls;
    g.fillText(`Target ${game.target} · Overs ${overs}/${game.maxBalls / 6}`, 40, 290);
    g.fillStyle = '#ffd24a';
    g.fillText(game.finished ? game.last : `Need ${need} off ${left} ball${left === 1 ? '' : 's'} · ${game.maxWkts - game.wkts} wkts left`, 40, 340);
  } else {
    const sr = game.balls ? Math.round((game.runs / game.balls) * 100) : 0;
    g.fillText(`Balls ${game.balls} · 4s ${game.fours} · 6s ${game.sixes} · SR ${sr}`, 40, 290);
    g.fillStyle = '#ffd24a';
    g.fillText(`Longest hit: ${game.longest}m`, 40, 340);
  }

  g.fillStyle = '#a9b6d3'; g.font = '600 30px system-ui, sans-serif';
  g.fillText('Last ball', 40, 400);
  g.fillStyle = '#ffffff'; g.font = '700 36px system-ui, sans-serif';
  g.fillText(game.last, 40, 444, W - 80);

  g.textAlign = 'right';
  g.fillStyle = '#a9b6d3'; g.font = '600 30px system-ui, sans-serif';
  g.fillText('Next ball', W - 40, 130);
  if (game.next) {
    g.fillStyle = '#ffffff'; g.font = '800 46px system-ui, sans-serif';
    g.fillText(game.next.type, W - 40, 182);
    g.fillStyle = '#ffd24a'; g.font = '800 56px system-ui, sans-serif';
    g.fillText(`${game.next.kmh} km/h`, W - 40, 246);
  }
  board.tex.needsUpdate = true;
}

// ---------------------------------------------------------------- input: desktop
const mouse = { x: 0, y: 0.2 };
on(window, 'pointermove', (e) => {
  mouse.x = (e.clientX / innerWidth) * 2 - 1;
  mouse.y = (e.clientY / innerHeight) * 2 - 1;
});
let trackX = 0.08;
const basisM = new THREE.Matrix4();
function updateDesktopBat(dt) {
  const s = hand();
  // Bat lines up with the ball automatically on desktop; the mouse handles timing and face angle.
  const want = ball.active && !ball.hit && ball.pos.z > -15 ? ball.pos.x : 0.08 * s;
  trackX += (want - trackX) * Math.min(1, dt * 12);
  const phi = THREE.MathUtils.lerp(2.3, -1.5, clamp((mouse.y + 1) / 2, 0, 1));
  const yaw = -mouse.x * 0.6;
  const handsX = trackX + mouse.x * 0.08 + Math.sin(yaw) * 0.0;
  const hands = tmpV.set(handsX, 0.86 + Math.max(0, phi) * 0.08, STANCE_Z - 0.22);
  const D = new THREE.Vector3(0, -Math.cos(phi), Math.sin(phi)).applyAxisAngle(UP, yaw);
  const N = new THREE.Vector3(0, -Math.sin(phi), -Math.cos(phi)).applyAxisAngle(UP, yaw);
  const y = D.clone().negate(), z = N.clone().negate(), x = new THREE.Vector3().crossVectors(y, z);
  basisM.makeBasis(x, y, z);
  batHolder.quaternion.setFromRotationMatrix(basisM);
  batHolder.position.copy(hands);
}

function setDesktopCamera() {
  const s = hand();
  if (game.view === 0) {
    camera.position.set(-0.3 * s, 1.45, 0.45);
    camera.lookAt(0.05 * s, 0.55, -8);
  } else {
    camera.position.set(0, 2.7, 6);
    camera.lookAt(0, 0.5, -9);
  }
}

on(window, 'keydown', (e) => {
  const k = e.key.toLowerCase();
  if (menu.open) {
    if (k === 'arrowdown' || k === 's') { e.preventDefault(); moveMenu(1); }
    else if (k === 'arrowup' || k === 'w') { e.preventDefault(); moveMenu(-1); }
    else if (k === 'enter' || k === ' ') { e.preventDefault(); if (!e.repeat) selectMenu(); }
    else if (k === 'escape' || k === 'backspace') { e.preventDefault(); if (!e.repeat) backMenu(); }
    else if (k === 'm' && !e.repeat) closeMenu();
    return;
  }
  if (e.repeat) return;
  if (k === ' ') { e.preventDefault(); requestBowl(); }
  else if (k === 'm' || k === 'escape') openMenu();
  else if (k === 'l') cycleDiff();
  else if (k === 'h') swapHand();
  else if (k === 'c') { game.view = (game.view + 1) % 2; setDesktopCamera(); refreshHud(); }
  else if (k === 'a') { game.auto = !game.auto; refreshHud(); }
});

function cycleMode() { game.mode = game.mode === 'nets' ? 'chase' : 'nets'; newGame(); }
function cycleDiff() {
  game.diff = (game.diff + 1) % DIFFS.length;
  if (match) { game.next = makeDelivery(); drawBoard(); refreshHud(); } else newGame();
}
function swapHand() {
  game.right = !game.right;
  batCal = null; batTilt = 0; batRoll = 0;
  placeFielders(); placeHelp();
  if (renderer.xr.isPresenting) { batHand = game.right ? 'right' : 'left'; attachBat(); recenter(); }
  else setDesktopCamera();
  if (match) { game.next = makeDelivery(); drawBoard(); refreshHud(); } else newGame();
}

function refreshHud() {
  $('bMode').textContent = 'Menu (M)';
  $('bDiff').textContent = `Level: ${DIFFS[game.diff].name}`;
  $('bHand').textContent = `Bats: ${game.right ? 'Right' : 'Left'}`;
  $('bView').textContent = `View: ${game.view === 0 ? 'Batter' : 'Behind'}`;
  $('bAuto').textContent = `Auto-bowl: ${game.auto ? 'On' : 'Off'}`;
  saveSettings();
}
const noFocus = (fn) => (e) => { e.currentTarget.blur(); fn(); };
$('bBowl').onclick = noFocus(requestBowl);
$('bMode').onclick = noFocus(() => (menu.open ? closeMenu() : openMenu()));
$('bDiff').onclick = noFocus(cycleDiff);
$('bHand').onclick = noFocus(swapHand);
$('bView').onclick = noFocus(() => { game.view = (game.view + 1) % 2; setDesktopCamera(); refreshHud(); });
$('bAuto').onclick = noFocus(() => { game.auto = !game.auto; refreshHud(); });

// ---------------------------------------------------------------- input: WebXR
// The grips themselves belong to the engine; this module only adds gloves and the bat.
const gloveMat = new THREE.MeshLambertMaterial({ color: 0xf1efe8 });
const gloves = grips.map((grip) => {
  const glove = new THREE.Mesh(new THREE.SphereGeometry(0.045, 12, 8), gloveMat);
  grip.add(glove);
  return glove;
});
let batHand = 'right', batTilt = 0, batRoll = 0, batGrip = null, recenterIn = -1;
const prevButtons = {};
const stickHold = {};
let wasAdjusting = false;

function applyBatHolder() {
  if (!batGrip) return;
  batHolder.position.set(0, 0, 0);
  if (batCal) {
    // Calibrated at take-guard; the thumbstick fine-tunes on top (roll about the blade, tilt about its width).
    const qy = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), batRoll);
    const qx = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), batTilt);
    batHolder.quaternion.fromArray(batCal).multiply(qy).multiply(qx);
    return;
  }
  const b = batHand === 'right' ? -Math.PI / 2 : Math.PI / 2;
  const qz = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), b + batRoll);
  const qx = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2 + batTilt);
  batHolder.quaternion.copy(qz).multiply(qx);
  batHolder.position.set(0, 0, 0);
}

function attachBat() {
  if (!renderer.xr.isPresenting) return;
  const grip = grips.find((g) => g.userData.src?.handedness === batHand) || grips.find((g) => g.userData.src);
  if (!grip) return;
  batGrip = grip;
  grip.add(batHolder);
  applyBatHolder();
  batTeleport = true;
}

function buzz(intensity, ms) {
  const gp = batGrip?.userData.src?.gamepad;
  if (!gp) return;
  const h = gp.hapticActuators?.[0];
  if (h?.pulse) h.pulse(intensity, ms);
  else gp.vibrationActuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: intensity, weakMagnitude: intensity });
}

// Take guard (grip): stand in your stance holding the controller the way you'd hold a
// grounded bat, then press grip. This puts you at the crease facing the bowler, makes
// the bat hang straight down from your hands with its face to the bowler however you
// hold the controller, and sets the floor so the toe touches the ground (fixes seated
// play or a wrong guardian floor).
let floorOffset = 0;
let batCal = null; // holder quaternion (array) relative to the grip, from take-guard
let batLineShift = 0; // sideways shift found at take-guard so the bat sits on the ball's line
const BAT_LINE_X = 0.08; // where the bat should hang at guard (off side of middle stump), metres
function recenter(fromGuard = false) {
  if (fromGuard && game.helpPanel === 'auto') panelClock.helpUntil = performance.now() + 6000;
  const e = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
  const yaw = e.y;
  dolly.rotation.set(0, -yaw, 0);
  const off = new THREE.Vector3(camera.position.x, 0, camera.position.z).applyAxisAngle(UP, -yaw);
  dolly.position.set(stanceX() - off.x + batLineShift, floorOffset, STANCE_Z - off.z);
  if (fromGuard && batGrip) {
    // Only recalibrate from a believable stance: hands low, as if the bat were grounded.
    // A press with the hands up at the chest would otherwise sink the world by 40 cm.
    dolly.updateMatrixWorld(true);
    const rawHandY = batGrip.getWorldPosition(new THREE.Vector3()).y - floorOffset;
    if (rawHandY > 1.4 || rawHandY < 0.25) {
      showPopup('Bat too high', '#ffb000', 'Get in your stance, bat grounded, press A / X');
      tlog('guard-rejected', { handY: r3(rawHandY) });
      dolly.userData.heightApplied = 0; dolly.userData.lineApplied = 0;
      batTeleport = true;
      return;
    }
    dolly.position.x -= batLineShift;
    dolly.position.y = 0;
    dolly.updateMatrixWorld(true);
    const gq = batGrip.getWorldQuaternion(new THREE.Quaternion());
    // Wanted bat orientation in the world is identity: blade down, face toward the bowler.
    batCal = gq.invert().toArray();
    batTilt = 0; batRoll = 0;
    applyBatHolder();
    const handPos = batGrip.getWorldPosition(new THREE.Vector3());
    const handY = handPos.y;
    floorOffset = clamp(0.03 - (handY - 0.74), -0.4, 0.9);
    dolly.position.y = floorOffset;
    // Line up the BAT (not the head) with the ball's usual line, just outside middle stump.
    // A side-on stance puts the hands well across from the head.
    batLineShift = clamp(BAT_LINE_X * hand() - handPos.x, -1.2, 1.2);
    dolly.position.x += batLineShift;
    showPopup('Guard taken', '#7dd3ff', floorOffset > 0.05 ? `Bat set · floor raised ${Math.round(floorOffset * 100)} cm` : 'Bat and floor set');
    tlog('guard', { floorOffset: r3(floorOffset), batLineShift: r3(batLineShift), handY: r3(handY), head: v3(camera.position) });
    saveSettings();
  }
  // recenter set the position from scratch, so live nudges must be re-applied next frame
  dolly.userData.heightApplied = 0; dolly.userData.lineApplied = 0;
  batTeleport = true;
}

function placeHelp() {
  const s = hand();
  helpMesh.position.set(-2.2 * s, 1.35, -2.4);
  helpMesh.rotation.set(0, Math.atan2(stanceX() - helpMesh.position.x, STANCE_Z - helpMesh.position.z), 0);
  placeCommentary();
}

function updateXRInput(dt) {
  for (const grip of grips) {
    const src = grip.userData.src;
    const gp = src?.gamepad;
    if (!gp) continue;
    const key = src.handedness;
    const prev = prevButtons[key] || [];
    const pressed = (i) => gp.buttons[i]?.pressed && !prev[i];
    if (menu.open) {
      menuXR(gp, key, dt, pressed);
      prevButtons[key] = gp.buttons.map((b) => b.pressed);
      continue;
    }
    // Grip (1) is deliberately unused: players squeeze it to hold the bat.
    if (pressed(0)) requestBowl();
    if (pressed(4)) recenter(true);   // A / X: take guard
    if (pressed(5)) { openMenu(); prevButtons[key] = gp.buttons.map((b) => b.pressed); continue; } // B / Y: menu
    // Thumbstick click: short press = mode, hold 1.5 s = swap batting hand.
    const stickDown = !!gp.buttons[3]?.pressed;
    const hold = stickHold[key] || (stickHold[key] = { t: 0, fired: false });
    if (stickDown) {
      hold.t += dt;
      if (hold.t >= 1.5 && !hold.fired) { hold.fired = true; swapHand(); }
    } else {
      if (hold.t > 0 && hold.t < 0.8 && !hold.fired) openMenu();
      hold.t = 0; hold.fired = false;
    }
    if (grip === batGrip) {
      const ax = gp.axes[2] || 0, ay = gp.axes[3] || 0;
      if (Math.abs(ay) > 0.3) { batTilt = clamp(batTilt - ay * dt * 0.8, -1.2, 1.2); applyBatHolder(); }
      if (Math.abs(ax) > 0.3) { batRoll = clamp(batRoll + ax * dt * 1.2, -1.6, 1.6); applyBatHolder(); }
      const adjusting = Math.abs(ax) > 0.3 || Math.abs(ay) > 0.3;
      if (wasAdjusting && !adjusting) saveSettings();
      wasAdjusting = adjusting;
    }
    prevButtons[key] = gp.buttons.map((b) => b.pressed);
  }
}

async function setupVRButton() {
  const btn = $('bVR');
  const supported = navigator.xr && (await navigator.xr.isSessionSupported('immersive-vr').catch(() => false));
  if (!supported) {
    btn.textContent = window.isSecureContext ? 'VR not available' : 'VR needs HTTPS';
    return;
  }
  btn.disabled = false;
  btn.textContent = 'Enter VR';
  btn.onclick = async () => {
    audio();
    try {
      const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor'] });
      await renderer.xr.setSession(session); // the engine then calls onXRStart / onXREnd
    } catch (err) {
      btn.textContent = 'VR failed to start';
      console.error(err);
    }
  };
}

export function onXRStart(resumed = false) {
  $('hud').style.display = 'none';
  panelClock.helpUntil = performance.now() + 25000;
  batHand = game.right ? 'right' : 'left';
  if (!resumed) {
    tlog('xr-start', {});
    camera.position.set(0, 0, 0);
    camera.rotation.set(0, 0, 0);
    dolly.position.set(stanceX(), 0, STANCE_Z);
    dolly.userData.heightApplied = 0; dolly.userData.lineApplied = 0;
    recenterIn = 0.5;
    showPopup('Take guard', '#7dd3ff', 'Stance, bat grounded, press A / X');
  }
  attachBat();
}
export function onControllers() { attachBat(); }

export function onXREnd() {
  $('hud').style.display = '';
  tlog('xr-end', {});
  flushTelemetry();
  dolly.position.set(0, 0, 0);
  dolly.rotation.set(0, 0, 0);
  if (menu.open) placeMenu();
  scene.add(batHolder);
  batGrip = null;
  batTeleport = true;
  setDesktopCamera();
}

// ---------------------------------------------------------------- matches, classic moments, commentary, menu
// Squads and moments come from squads.json (editable). You bat for whichever batter is on strike.
let DATA = null;
let match = null;
const commentary = { lines: [] };
const PARTICLES = new Set(['de', 'van', 'der', 'du', 'Ur']);
function sur(name) {
  if (!name) return '';
  const w = name.split(' ');
  let i = w.length - 1;
  while (i > 1 && PARTICLES.has(w[i - 1])) i--;
  return w.length > 1 ? w.slice(i).join(' ') : name;
}
async function loadData() {
  try { DATA = await (await fetch('./squads.json', { cache: 'no-store' })).json(); }
  catch (err) { tlog('error', { msg: `squads.json: ${err?.message || err}` }); }
}
function teamById(id) {
  for (const c of DATA?.competitions || []) for (const t of c.teams) if (t.id === id) return t;
  return null;
}
const asPlayer = (a) => ({ name: a[0], role: a[1], style: a[2] || null, kmh: a[3] || 0 });
const SPIN = { OB: 'Off-spin', LB: 'Leg-spin', SLA: 'Left-arm spin', LWS: 'Wrist spin' };
const isSpin = (style) => !!SPIN[style];
const curBowler = () => (match && match.cur >= 0 ? match.attack[match.cur] : null);
const card = (name) => ({ name, r: 0, b: 0, f4: 0, s6: 0, out: null });
const oversText = (balls) => `${Math.floor(balls / 6)}.${balls % 6}`;
const figOvers = (balls) => (balls % 6 ? oversText(balls) : String(balls / 6)); // bowling figures: 4, 3.2

function matchDelivery(bw) {
  const d = DIFFS[game.diff], s = hand();
  const scale = [0.68, 0.82, 0.95][game.diff];
  const tScale = [0.5, 0.8, 1][game.diff];
  let type, kmh, ax = 0, turn = 0, bz = rand(...d.len), eB = 0.52;
  const lx = rand(...d.line) * s;
  if (isSpin(bw.style)) {
    type = SPIN[bw.style];
    kmh = rand(bw.kmh - 6, bw.kmh + 3) * Math.max(scale, 0.85);
    bz = rand(-6.5, -3);
    const away = bw.style === 'LB' || bw.style === 'SLA'; // turns away from a right-hander
    turn = (away ? s : -s) * rand(1.0, 1.9) * tScale;
  } else {
    const pool = [['Pace', 'Pace', 'Seamer'], ['Pace', 'Inswinger', 'Outswinger', 'Seamer'],
      ['Pace', 'Inswinger', 'Outswinger', 'Seamer', 'Bouncer', 'Yorker']][game.diff];
    type = pick(pool);
    kmh = rand(bw.kmh - 9, bw.kmh + 2) * scale;
    switch (type) {
      case 'Inswinger': ax = -s * rand(1.8, 3.2) * tScale; break;
      case 'Outswinger': ax = s * rand(1.8, 3.2) * tScale; break;
      case 'Seamer': turn = (Math.random() < 0.5 ? -1 : 1) * rand(0.5, 1.1) * tScale; break;
      case 'Bouncer': bz = rand(-11, -9); eB = 0.62; break;
      case 'Yorker': bz = rand(-1.6, -1.05); break;
    }
  }
  return { type, kmh: Math.round(kmh * TUNE.speedScale), ax, turn, bz, lx, eB, spin: isSpin(bw.style), bowler: bw.name };
}

// Bowling attack: the five or six frontline bowlers, best first.
function pickAttack(team) {
  const ps = team.players.map(asPlayer).filter((p) => p.style);
  ps.sort((a, b) => (b.role === 'bowl') - (a.role === 'bowl') || b.kmh - a.kmh);
  return ps.slice(0, 6).map((p) => ({ name: p.name, style: p.style, kmh: p.kmh, balls: 0, r: 0, w: 0 }));
}
function nextBowler() {
  const m = match;
  const overNo = Math.floor(game.balls / 6);
  if (m.fixed) { m.cur = m.fixed[Math.min(m.overIdx, m.fixed.length - 1)]; m.overIdx++; return; }
  const quota = Math.max(1, Math.ceil(m.overs / 5)) * 6;
  const middle = overNo >= m.overs * 0.3 && overNo < m.overs * 0.75;
  let best = -1, bestScore = Infinity;
  m.attack.forEach((b, i) => {
    if (i === m.lastBowler && m.attack.length > 1) return;
    if (b.balls >= quota) return;
    const fit = middle === isSpin(b.style) ? 0 : 1;
    const score = b.balls / 6 + fit * 1.5 + i * 0.01;
    if (score < bestScore) { bestScore = score; best = i; }
  });
  m.cur = best >= 0 ? best : (m.lastBowler + 1) % m.attack.length;
}

// A believable total for a side that isn't you.
function simInnings(batT, bowlT, overs) {
  const rpo = overs <= 10 ? 9.6 : overs <= 20 ? 8.4 : 5.8;
  const edge = ((batT?.strength || 85) - (bowlT?.strength || 85)) / 120;
  let runs = Math.round(overs * rpo * (1 + edge) * rand(0.82, 1.18));
  const wkts = clamp(Math.round(rand(2, 9) - edge * 10), 1, 10);
  if (wkts === 10) runs = Math.round(runs * 0.85);
  return { runs: Math.max(runs, 6), wkts };
}

function brief(t, color) { return { id: t?.id || '???', name: t?.name || 'XI', color: color || t?.color || '#f1efe8' }; }

function startMatch(cfg) {
  const bat = teamById(cfg.bat), bowl = teamById(cfg.bowl);
  if (!bat || !bowl) return;
  const order = bat.players.map((p) => p[0]);
  let target = null, opp = '';
  if (cfg.chase) {
    const sim = simInnings(bowl, bat, cfg.overs);
    target = sim.runs + 1;
    opp = `${bowl.id} ${sim.runs}/${sim.wkts} (${cfg.overs} ov)`;
  }
  match = {
    kind: 'match', cfg, title: `${bat.name} v ${bowl.name}`, format: cfg.format, overs: cfg.overs,
    bat: brief(bat), bowl: brief(bowl), cards: order.map(card), striker: 0, non: 1, nextIn: 2,
    attack: pickAttack(bowl), fixed: null, overIdx: 0, cur: -1, lastBowler: -1, overBalls: 0, overRuns: 0, overLog: [],
    target, opp, maxWkts: 10, fielding: bowl.players.map(asPlayer), result: null,
  };
  Object.assign(game, { runs: 0, wkts: 0, balls: 0, maxBalls: cfg.overs * 6 });
  beginPlay(target
    ? `${bowl.name} made ${opp.split(' ')[1]}. ${bat.name} need ${target} to win off ${cfg.overs} overs.`
    : `${bat.name} will bat first against ${bowl.name}. ${cfg.overs} overs.`);
}

function startMoment(mo) {
  let bat, bowl, batters, attack, fixed = null, fielding;
  if (mo.superOver) {
    const last = match?.cfg || { bat: 'IND', bowl: 'AUS' };
    const bt = teamById(last.bat), bwT = teamById(last.bowl);
    bat = brief(bt); bowl = brief(bwT);
    batters = bt.players.slice(0, 3).map((p) => p[0]);
    attack = pickAttack(bwT).slice(0, 1);
    fielding = bwT.players.map(asPlayer);
  } else {
    bat = brief(teamById(mo.bat), mo.batColor); bat.id = mo.bat;
    bowl = brief(teamById(mo.bowl), mo.bowlColor); bowl.id = mo.bowl;
    batters = [mo.striker, mo.nonStriker, ...mo.toCome];
    attack = [];
    fixed = mo.attack.map(([name, style, kmh]) => {
      let i = attack.findIndex((a) => a.name === name);
      if (i < 0) { attack.push({ name, style, kmh, balls: 0, r: 0, w: 0 }); i = attack.length - 1; }
      return i;
    });
    const ft = teamById(mo.bowl);
    fielding = ft ? ft.players.map(asPlayer) : attack.map((a) => ({ name: a.name, role: 'bowl' }));
  }
  const runs = mo.superOver ? 0 : mo.score[0], wkts = mo.superOver ? 0 : mo.score[1];
  const target = mo.superOver ? mo.need : mo.target;
  match = {
    kind: 'moment', moment: mo.id, cfg: match?.cfg, title: mo.title, format: mo.superOver ? 'Super Over' : `${mo.overs} overs`, overs: mo.overs,
    bat, bowl, cards: batters.map(card), striker: 0, non: 1, nextIn: 2,
    attack, fixed, overIdx: 0, cur: -1, lastBowler: -1, overBalls: 0, overRuns: 0, overLog: [],
    target, opp: mo.superOver ? '' : `${bowl.id} ${target - 1}`, maxWkts: mo.superOver ? mo.wktsInHand : 10, fielding, result: null,
  };
  Object.assign(game, { runs, wkts, balls: mo.overs * 6 - mo.ballsLeft, maxBalls: mo.overs * 6 });
  beginPlay(`${mo.sub} ${sur(batters[0])} on strike.`);
}

function beginPlay(intro) {
  const m = match;
  Object.assign(game, { mode: 'match', fours: 0, sixes: 0, finished: false, phase: 'idle', timer: 0, shot: null, last: m.title });
  game.target = m.target || 0;
  nextBowler();
  game.next = makeDelivery();
  ball.active = false; ballMesh.visible = false; ballShadow.visible = false; trail.visible = false; wagon.visible = false;
  resetStumps();
  applyKits();
  commentary.lines = [];
  say(intro, { voice: spokenFor('start') });
  say(`${curBowler().name} has the ball.`, { speak: false });
  tlog('match', { kind: m.kind, title: m.title, overs: m.overs, target: m.target, diff: game.diff });
  drawBoard(); refreshHud();
}

function startNets() {
  match = null;
  game.mode = 'nets';
  applyKits();
  commentary.lines = [];
  newGame();
  drawCommentary();
}

// Called from resolve() for every ball in a match.
function matchBall(kind, runs, text, sub) {
  const m = match, c = m.cards[m.striker], bw = curBowler();
  if (!c || !bw) return;
  const before = c.r;
  c.b++; c.r += runs;
  if (runs === 4) c.f4++;
  if (runs === 6) c.s6++;
  bw.balls++; bw.r += runs; m.overBalls++; m.overRuns += runs;
  const ctx = { b: sur(c.name), w: sur(bw.name), n: runs, sub, d: ball.hit ? Math.round(strikerDist(ball.pos)) : 0 };
  if (kind === 'out') {
    bw.w++;
    m.overLog.push('W');
    const catcher = ball.holder?.name;
    if (text === 'CAUGHT!') {
      ctx.c = catcher ? sur(catcher) : 'the fielder';
      c.out = !catcher ? `c sub b ${sur(bw.name)}` : catcher === bw.name ? `c & b ${sur(bw.name)}` : `c ${ball.holder.keeper ? '†' : ''}${sur(catcher)} b ${sur(bw.name)}`;
    } else c.out = `b ${sur(bw.name)}`;
    ctx.r = c.r; ctx.bb = c.b;
    say(lineFor(text, ctx), { prefix: true, batter: c.name, bowlerName: bw.name, voice: spokenFor(text, ctx) });
    m.striker = game.wkts < m.maxWkts && m.nextIn < m.cards.length ? m.nextIn++ : -1;
    if (m.striker >= 0) say(`${m.cards[m.striker].name} comes to the crease.`, { speak: false });
  } else {
    m.overLog.push(runs === 0 ? '•' : String(runs));
    say(lineFor(text, ctx), { prefix: true, batter: c.name, bowlerName: bw.name, voice: spokenFor(text, ctx) });
    for (const mark of [50, 100, 150, 200]) {
      if (before < mark && c.r >= mark) say(pick([`That's ${mark} for ${c.name}! Raises the bat to the crowd.`, `${mark} up for ${sur(c.name)}, a superb knock.`]), { voice: spokenFor(mark >= 100 ? 'hundred' : 'fifty') });
    }
    if (runs % 2 === 1) [m.striker, m.non] = [m.non, m.striker];
  }
  if (m.overBalls === 6) {
    m.lastBowler = m.cur;
    const ovRuns = m.overRuns;
    m.overBalls = 0; m.overRuns = 0; m.overLog = [];
    if (m.striker >= 0) [m.striker, m.non] = [m.non, m.striker];
    if (!matchOver()) {
      const left = game.maxBalls - game.balls;
      const need = m.target ? m.target - game.runs : 0;
      say(m.target
        ? `End of the over, ${ovRuns} from it. ${m.bat.id} ${game.runs} for ${game.wkts}. ${need} needed from ${left} balls.`
        : `End of the over, ${ovRuns} from it. ${m.bat.id} ${game.runs} for ${game.wkts} after ${Math.floor(game.balls / 6)}.`, { voice: spokenFor('overEnd') });
      const prev = m.cur;
      nextBowler();
      if (m.cur !== prev) say(`${curBowler().name} to bowl.`, { speak: false });
    }
  }
}

function matchOver() {
  const m = match;
  return game.finished || (m.target && game.runs >= m.target) || game.wkts >= m.maxWkts || m.striker < 0 || game.balls >= game.maxBalls;
}

// Returns true if the match has finished (resolve() then skips its own popup).
function checkMatchEnd() {
  const m = match;
  if (!matchOver()) return false;
  const left = game.maxBalls - game.balls;
  let res, won;
  if (m.target && game.runs >= m.target) {
    const wl = m.maxWkts - game.wkts;
    won = true;
    res = `${m.bat.name} won by ${wl} wicket${wl === 1 ? '' : 's'}${left ? ` with ${left} ball${left === 1 ? '' : 's'} left` : ''}`;
  } else if (m.target) {
    const short = m.target - 1 - game.runs;
    won = false;
    res = short === 0 ? 'Match tied!' : `${m.bowl.name} won by ${short} run${short === 1 ? '' : 's'}`;
  } else {
    const sim = simInnings(teamById(m.bowl.id), teamById(m.bat.id), m.overs);
    const t = game.runs + 1;
    if (sim.runs >= t) {
      won = false;
      const wl = 10 - Math.min(sim.wkts, 9);
      m.opp = `${m.bowl.id} ${t}/${10 - wl}`;
      res = `${m.bowl.name} chased ${t} and won by ${wl} wickets`;
    } else {
      won = sim.runs < game.runs;
      m.opp = `${m.bowl.id} ${sim.runs}/${sim.wkts}`;
      res = won ? `${m.bat.name} won by ${game.runs - sim.runs} runs` : 'Match tied!';
    }
  }
  m.result = res;
  game.finished = true;
  game.last = res;
  showPopup(won ? 'YOU WON!' : res === 'Match tied!' ? 'TIED!' : 'MATCH LOST', won ? '#7dff9a' : '#ff6b6b', res);
  if (won) sfx.cheer(true); else sfx.groan();
  say(won ? pick([`And that's it! ${res}! What a finish!`, `${res}! The crowd goes wild!`]) : `${res}. So close.`,
    { voice: spokenFor(won ? 'won' : res === 'Match tied!' ? 'tied' : 'lost') });
  tlog('match-end', { title: m.title, result: res, runs: game.runs, wkts: game.wkts, balls: game.balls });
  return true;
}

const LINES = {
  'SIX!': ['{b} launches that into the stands! SIX!', 'That is huge! {d} metres, all the way!', 'Up, up and away... six runs!', 'Clean as you like from {b}. Maximum!'],
  'FOUR!': ['Cracking shot from {b}, races away for four!', 'Timed to perfection. Four.', 'Finds the gap, no stopping that. Four runs!', 'Glorious! {b} puts that to the fence.'],
  1: ['{b} works it away for a single.', 'Pushed into the gap, they take one.', 'Quick single, good running.'],
  2: ['Placed nicely, they come back for two.', '{b} finds the gap, two runs.', 'Good running, that is two.'],
  3: ['Into the deep, they run three!', 'Excellent running, three taken.'],
  'Dot ball': ['Solid defence from {b}.', 'No run.', 'Good tight bowling from {w}.'],
  'Fielded': ['Straight to the fielder. No run.', 'Good stop in the field.', 'Well fielded, nothing in it.'],
  'Beaten!': ['Beaten! Lovely delivery from {w}.', 'Past the outside edge!', '{w} beats {b} all ends up.'],
  'Left alone': ['{b} leaves that well alone.', 'Shoulders arms.'],
  'BOWLED!': ['BOWLED HIM! {w} knocks back the stumps! {b} goes for {r}.', 'Timber! {b} has to go, {r} off {bb}.'],
  'PLAYED ON!': ['Dragged on! {b} chops it onto the stumps.', 'Inside edge and onto the stumps. {b} is gone for {r}.'],
  'CAUGHT!': ['Caught! {c} takes it. {b} departs for {r}.', 'In the air... and taken by {c}! {b} has to go.', 'Straight down the throat of {c}! {b} out for {r}.'],
};
const SPOKEN = {
  'SIX!': ['That is huge! All the way, six!', 'Up, up and away... six runs!', 'Massive hit! Into the crowd!', 'Clean as you like. Maximum!'],
  'FOUR!': ['Cracking shot, races away for four!', 'Timed to perfection. Four.', 'Finds the gap, no stopping that. Four runs!', 'Glorious! Right to the fence.'],
  1: ['Worked away for a single.', 'Pushed into the gap, they take one.', 'Quick single, good running.'],
  2: ['Placed nicely, they come back for two.', 'Into the gap, two runs.', 'Good running, that is two.'],
  3: ['Into the deep, they run three!', 'Excellent running, three taken.'],
  'Dot ball': ['Solid defence.', 'No run.', 'Good tight bowling.'],
  'Fielded': ['Straight to the fielder. No run.', 'Good stop in the field.', 'Well fielded.'],
  'Beaten!': ['Beaten! Lovely delivery.', 'Past the outside edge!', 'Beaten all ends up!'],
  'Left alone': ['Left well alone.', 'Shoulders arms.'],
  'BOWLED!': ['Bowled him! Knocks back the stumps!', 'Timber! He has to go.'],
  'PLAYED ON!': ['Dragged on! Chopped onto the stumps.', 'Inside edge and onto the stumps!'],
  'CAUGHT!': ['Caught! He has to go.', 'In the air... and taken!', 'Straight down the throat! Caught!'],
  dropped: ['Dropped! That is a chance gone.', 'Oh, he has put it down!'],
  fifty: ['That is fifty! Raises the bat to the crowd.'], hundred: ['A magnificent hundred! What an innings!'],
  won: ['And that is the match! What a finish!', 'They have done it! The crowd goes wild!'],
  lost: ['So close, but not enough.', 'And that is the end of the chase.'],
  tied: ['It is a tie! Unbelievable!'], overEnd: ['End of the over.', 'That is the over.'],
  start: ['Welcome to the match. Here we go!'],
};
function spokenFor(text, ctx = {}) {
  let key = text;
  if (/^\d run/.test(text)) key = Number(text[0]);
  if (text === 'Dot ball' && ctx.sub === 'Left alone') key = 'Left alone';
  return SPOKEN[key] ? pick(SPOKEN[key]) : null;
}
function lineFor(text, ctx) {
  let key = text;
  if (/^\d run/.test(text)) key = Number(text[0]);
  if (text === 'Dot ball' && ctx.sub === 'Left alone') key = 'Left alone';
  const pool = LINES[key] || [text];
  return pick(pool).replace(/\{(\w+)\}/g, (_, k) => ctx[k] ?? '');
}

// ---- commentary: text board plus optional voice
function say(text, { speak = true, voice = null, prefix = false, batter, bowlerName } = {}) {
  const ov = prefix && match ? `${Math.floor((game.balls - 1) / 6)}.${((game.balls - 1) % 6) + 1}` : '';
  const head = prefix && batter ? `${sur(bowlerName)} to ${sur(batter)}, ` : '';
  commentary.lines.push({ ov, text: head + text });
  if (commentary.lines.length > 30) commentary.lines.shift();
  drawCommentary();
  commentary.shownAt = performance.now();
  if (speak && voice) speakLine(voice);
}
// Gemini TTS via the local server (/tts, cached on disk). Lines play in order through Web Audio,
// which works inside VR; stale lines are skipped. Falls back to the browser's own voice.
const ttsCache = new Map();
const ttsReady = new Set(); // lines already fetched (play even while the service is down)
const voiceQ = [];
let voicePlaying = false, ttsDown = false;
function fetchTTS(text) {
  if (ttsCache.has(text)) return ttsCache.get(text);
  const pr = fetch('/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) })
    .then((r) => { if (!r.ok) throw new Error(`tts ${r.status}`); return r.arrayBuffer(); })
    .then((b) => { audio(); return shared.ac.decodeAudioData(b); })
    .then((buf) => { ttsReady.add(text); return buf; });
  ttsCache.set(text, pr);
  pr.catch(() => ttsCache.delete(text));
  return pr;
}
function speakLine(text) {
  if (!game.voice) return;
  text = text.replace(/[•†]/g, '');
  if (ttsDown && !ttsReady.has(text)) { browserSpeak(text); return; }
  const item = { t: performance.now(), text, buf: null, done: false, failed: false };
  voiceQ.push(item);
  if (voiceQ.length > 3) voiceQ.splice(0, voiceQ.length - 3);
  fetchTTS(text).then((b) => { item.buf = b; }).catch((err) => {
    item.failed = true;
    if (!ttsDown) { ttsDown = true; tlog('tts-fail', { msg: String(err?.message || err) }); setTimeout(() => { ttsDown = false; }, 180000); }
  })
    .finally(() => { item.done = true; pumpVoice(); });
}
function pumpVoice() {
  if (voicePlaying) return;
  while (voiceQ.length && voiceQ[0].done) {
    const it = voiceQ.shift();
    if (it.failed) { browserSpeak(it.text); continue; }
    if (performance.now() - it.t > 9000) continue; // the moment has passed
    const ac2 = shared.ac;
    if (!ac2) return;
    const src = ac2.createBufferSource();
    src.buffer = it.buf;
    const g = ac2.createGain(); g.gain.value = 1.15;
    src.connect(g).connect(ac2.destination);
    src.onended = () => { voicePlaying = false; pumpVoice(); };
    voicePlaying = true;
    src.start();
    return;
  }
}
let voicePick = null;
function browserSpeak(text) {
  const syn = window.speechSynthesis;
  if (!syn) return;
  try {
    if (!voicePick) {
      const vs = syn.getVoices();
      voicePick = vs.find((v) => /en-GB/i.test(v.lang)) || vs.find((v) => /en-(AU|IN)/i.test(v.lang)) || vs.find((v) => /^en/i.test(v.lang)) || null;
    }
    if (syn.pending || syn.speaking) syn.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (voicePick) u.voice = voicePick;
    u.rate = 1.07;
    syn.speak(u);
  } catch { /* speech is optional */ }
}
function preBallLine() {
  if (!match || game.finished) return;
  const bw = curBowler(), c = match.cards[match.striker];
  if (!bw || !c) return;
  const m = match;
  let t = null;
  if (m.overBalls === 0) t = `${sur(bw.name)} to ${sur(c.name)}.`;
  if (t) speakLine(t);
}

const comm = canvasTex(1024, 512);
const commMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 0.75), new THREE.MeshBasicMaterial({ map: comm.tex, transparent: true }));
commMesh.visible = false;
scene.add(commMesh);
// Panels show for a while after something new, then fade (or stay on / off from the menu).
const panelClock = { helpUntil: 0 };
function updatePanels() {
  const now = performance.now(), xr = renderer.xr.isPresenting;
  const fade = (until) => clamp((until - now) / 800, 0, 1);
  const help = game.helpPanel === 'on' ? 1 : game.helpPanel === 'off' ? 0 : fade(panelClock.helpUntil);
  helpMesh.visible = xr && help > 0;
  helpMesh.material.opacity = help;
  const commUntil = (commentary.shownAt || 0) + 7000;
  const c = game.commPanel === 'on' ? 1 : game.commPanel === 'off' ? 0 : fade(commUntil);
  commMesh.visible = xr && c > 0 && commentary.lines.length > 0;
  commMesh.material.opacity = c;
  const el = $('commStrip');
  if (el) el.style.opacity = String(xr ? 0 : c);
}
function placeCommentary() {
  const s = hand();
  commMesh.position.set(2.3 * s, 1.75, -3.4);
  commMesh.lookAt(stanceX(), 1.6, STANCE_Z);
}
function drawCommentary() {
  const g = comm.ctx;
  g.clearRect(0, 0, 1024, 512);
  g.fillStyle = 'rgba(10,16,30,0.9)'; g.fillRect(0, 0, 1024, 512);
  g.fillStyle = '#ffd24a'; g.fillRect(0, 0, 1024, 70);
  g.fillStyle = '#0b1220'; g.font = '800 40px system-ui, sans-serif'; g.textBaseline = 'middle'; g.textAlign = 'left';
  g.fillText('COMMENTARY', 28, 36);
  g.textAlign = 'right'; g.font = '700 30px system-ui, sans-serif';
  g.fillText(match ? match.title.slice(0, 40) : 'Nets', 1000, 36);
  g.textAlign = 'left';
  const lines = commentary.lines.slice(-6);
  let y = 110;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    g.fillStyle = i === lines.length - 1 ? '#ffffff' : '#b9c4dc';
    g.font = `${i === lines.length - 1 ? 700 : 500} 31px system-ui, sans-serif`;
    if (l.ov) { g.fillStyle = '#ffd24a'; g.fillText(l.ov, 24, y); g.fillStyle = i === lines.length - 1 ? '#ffffff' : '#b9c4dc'; }
    g.fillText(l.text, l.ov ? 110 : 24, y, l.ov ? 890 : 976);
    y += 68;
  }
  comm.tex.needsUpdate = true;
  const el = $('commStrip');
  if (el) {
    el.style.display = lines.length ? '' : 'none';
    el.style.transition = 'opacity .6s';
    el.innerHTML = lines.slice(-2).map((l) => `<div>${l.ov ? `<b>${l.ov}</b> ` : ''}${l.text.replace(/</g, '&lt;')}</div>`).join('');
  }
}

// ---- kits: coloured clothing for the fielding side, names for catches
function applyKits() {
  const color = match ? match.bowl.color : '#f2f0ea';
  const names = match?.fielding || [];
  const wk = names.find((p) => p.role === 'wk');
  const others = names.filter((p) => p !== wk);
  let i = 0;
  for (const f of fielders) {
    f.name = f.keeper ? wk?.name : others[i++ % Math.max(1, others.length)]?.name;
    if (f.person) setKit(f.person, color);
  }
  if (bowler.p) setKit(bowler.p, color);
}
function setKit(p, hex) {
  for (const m of p.bodyMats || []) { m.color.set(hex); m.emissive.set(hex).multiplyScalar(0.18); }
}

// ---- menu: a panel in front of you. VR: stick to move, trigger to pick, B/Y back. Desktop: arrows/Enter/Esc or click.
const menu = { open: false, stack: [], stickT: 0 };
const menuTex = canvasTex(1024, 1024);
const menuMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.0, 1.0), new THREE.MeshBasicMaterial({ map: menuTex.tex, transparent: true, depthTest: false }));
menuMesh.renderOrder = 20;
menuMesh.visible = false;
scene.add(menuMesh);
const ROWS = 9;

const FORMATS = [['Quick match (2 overs)', 2], ['T5 (5 overs)', 5], ['T10 (10 overs)', 10], ['T20 (20 overs)', 20], ['ODI (50 overs)', 50]];
function mainMenu() {
  const items = [];
  if (!game.finished && (match || game.balls)) items.push({ label: 'Resume', act: closeMenu });
  items.push({ label: 'Play a match', sub: 'International and IPL squads', act: () => pushMenu(formatMenu()) });
  items.push({ label: 'Classic moments', sub: 'Famous finishes, you at the crease', act: () => pushMenu(momentsMenu()) });
  items.push({ label: 'Nets practice', act: () => { startNets(); closeMenu(); } });
  if (match) items.push({ label: 'Scorecard', act: () => pushMenu(scorecardMenu()) });
  items.push({ label: 'Level', value: DIFFS[game.diff].name, act: () => { cycleDiff(); refreshMenu(); } });
  items.push({ label: 'Batting', value: game.right ? 'Right-handed' : 'Left-handed', act: () => { swapHand(); refreshMenu(); } });
  items.push({ label: 'Auto-bowl', value: game.auto ? 'On' : 'Off', act: () => { game.auto = !game.auto; refreshHud(); refreshMenu(); } });
  const PANEL = { auto: 'Auto', on: 'Always', off: 'Off' }, nextP = (v) => ({ auto: 'on', on: 'off', off: 'auto' })[v];
  items.push({ label: 'Controls panel', value: PANEL[game.helpPanel], act: () => { game.helpPanel = nextP(game.helpPanel); panelClock.helpUntil = performance.now() + 8000; refreshHud(); refreshMenu(); } });
  items.push({ label: 'Commentary panel', value: PANEL[game.commPanel], act: () => { game.commPanel = nextP(game.commPanel); commentary.shownAt = performance.now(); refreshHud(); refreshMenu(); } });
  items.push({ label: 'Commentary voice', value: game.voice ? 'On' : 'Off', act: () => { game.voice = !game.voice; if (!game.voice) window.speechSynthesis?.cancel(); refreshHud(); refreshMenu(); } });
  if (renderer.xr.isPresenting) items.push({ label: 'Take guard', sub: 'Stand in your stance, bat grounded', act: () => { closeMenu(); recenter(true); } });
  return { title: 'Sweet Spot Cricket', items, build: mainMenu };
}
function formatMenu() {
  return { title: 'Choose a format', items: FORMATS.map(([label, overs]) => ({ label, act: () => pushMenu(compMenu({ format: label.split(' (')[0], overs })) })) };
}
function compMenu(cfg) {
  if (!DATA) return { title: 'Squads not loaded', items: [{ label: 'squads.json could not be read', info: true }] };
  return { title: 'Competition', items: DATA.competitions.map((c) => ({ label: c.name, act: () => pushMenu(teamMenu({ ...cfg, comp: c.id }, c, null)) })) };
}
function teamMenu(cfg, comp, mine) {
  const teams = comp.teams.filter((t) => t.id !== mine);
  return {
    title: mine ? 'Choose your opponent' : 'Choose your team',
    items: teams.map((t) => ({ label: t.name, value: t.id, color: t.color, act: () => {
      if (!mine) pushMenu(teamMenu({ ...cfg, bat: t.id }, comp, t.id));
      else pushMenu(inningsMenu({ ...cfg, bowl: t.id }));
    } })),
  };
}
function inningsMenu(cfg) {
  const go = (chase) => { startMatch({ ...cfg, chase }); closeMenu(); };
  return { title: `${teamById(cfg.bat)?.name} v ${teamById(cfg.bowl)?.name}`, items: [
    { label: 'Chase a target', sub: `${teamById(cfg.bowl)?.name} bat first`, act: () => go(true) },
    { label: 'Bat first', sub: 'Set a total, then they chase', act: () => go(false) },
  ] };
}
function momentsMenu() {
  return { title: 'Classic moments', items: (DATA?.moments || []).map((mo) => ({ label: mo.title, sub: mo.sub, act: () => { startMoment(mo); closeMenu(); } })) };
}
function scorecardMenu() {
  const m = match;
  const items = [{ label: `${m.bat.name}  ${game.runs}/${game.wkts}  (${oversText(game.balls)} ov)`, info: true, head: true }];
  m.cards.forEach((c, i) => {
    if (!c.b && !c.out && i !== m.striker && i !== m.non) return;
    const how = c.out || (i === m.striker || i === m.non ? 'not out' : 'did not bat');
    items.push({ label: `${c.name}${i === m.striker ? '*' : ''}`, value: `${c.r} (${c.b})`, sub: how, info: true });
  });
  items.push({ label: `${m.bowl.name} bowling`, info: true, head: true });
  for (const b of m.attack) if (b.balls) items.push({ label: b.name, value: `${figOvers(b.balls)}-${b.r}-${b.w}`, info: true });
  return { title: 'Scorecard', items };
}
function postMatchMenu() {
  const m = match;
  return { title: m.result || 'Match over', items: [
    { label: 'Play again', act: () => { if (m.kind === 'moment') startMoment(DATA.moments.find((x) => x.id === m.moment)); else startMatch(m.cfg); closeMenu(); } },
    { label: 'Scorecard', act: () => pushMenu(scorecardMenu()) },
    { label: 'Main menu', act: () => { menu.stack = [mainMenu()]; firstSelectable(); drawMenu(); } },
    { label: 'Nets practice', act: () => { startNets(); closeMenu(); } },
  ] };
}

function firstSelectable() {
  const top = menu.stack[menu.stack.length - 1];
  top.sel = top.sel ?? top.items.findIndex((it) => !it.info);
  if (top.sel < 0) top.sel = 0;
  top.scroll = top.scroll ?? 0;
}
function openMenu(page = mainMenu()) {
  audio();
  menu.open = true;
  menu.stack = [page];
  firstSelectable();
  placeMenu();
  menuMesh.visible = true;
  if (!renderer.xr.isPresenting) $('hud').style.visibility = 'hidden';
  drawMenu();
}
function closeMenu() { menu.open = false; menuMesh.visible = false; $('hud').style.visibility = ''; }
function pushMenu(page) { menu.stack.push(page); firstSelectable(); drawMenu(); }
function backMenu() { if (menu.stack.length > 1) { menu.stack.pop(); drawMenu(); } else closeMenu(); }
function refreshMenu() {
  const top = menu.stack[menu.stack.length - 1];
  if (top.build) { const fresh = top.build(); top.items = fresh.items; }
  drawMenu();
}
function moveMenu(dir) {
  const top = menu.stack[menu.stack.length - 1];
  const n = top.items.length;
  if (!n) return;
  let i = top.sel;
  for (let k = 0; k < n; k++) {
    i = (i + dir + n) % n;
    if (!top.items[i].info) break;
  }
  if (top.items.every((it) => it.info)) { top.scroll = clamp(top.scroll + dir, 0, Math.max(0, n - ROWS)); drawMenu(); return; }
  top.sel = i;
  if (top.sel < top.scroll) top.scroll = top.sel;
  if (top.sel >= top.scroll + ROWS) top.scroll = top.sel - ROWS + 1;
  sfx.beep?.(false);
  drawMenu();
}
function selectMenu(index = null) {
  const top = menu.stack[menu.stack.length - 1];
  const it = top.items[index ?? top.sel];
  if (!it || it.info) return;
  if (index != null) top.sel = index;
  it.act?.();
}
const _head = new THREE.Vector3(), _fwd = new THREE.Vector3();
function placeMenu() {
  camera.getWorldPosition(_head);
  camera.getWorldDirection(_fwd);
  _fwd.y = 0;
  if (_fwd.lengthSq() < 1e-4) _fwd.set(0, 0, -1);
  _fwd.normalize();
  menuMesh.position.copy(_head).addScaledVector(_fwd, renderer.xr.isPresenting ? 1.15 : 1.25);
  menuMesh.position.y = _head.y - (renderer.xr.isPresenting ? 0.08 : 0);
  menuMesh.lookAt(_head.x, menuMesh.position.y, _head.z);
}
function drawMenu() {
  const g = menuTex.ctx, W = 1024;
  const top = menu.stack[menu.stack.length - 1];
  g.clearRect(0, 0, W, W);
  g.fillStyle = '#0a1020';
  g.beginPath(); g.roundRect(0, 0, W, W, 36); g.fill();
  g.strokeStyle = '#ffd24a'; g.lineWidth = 6; g.stroke();
  g.textBaseline = 'middle'; g.textAlign = 'left';
  g.fillStyle = '#ffd24a'; g.font = '800 54px system-ui, sans-serif';
  g.fillText(top.title, 48, 70, W - 96);
  if (menu.stack.length > 1) { g.fillStyle = '#8b98b6'; g.font = '600 28px system-ui, sans-serif'; g.fillText(menu.stack.map((p) => p.title).slice(0, -1).join(' › '), 48, 120, W - 96); }
  const y0 = 160, rowH = 88;
  top.items.slice(top.scroll, top.scroll + ROWS).forEach((it, k) => {
    const i = top.scroll + k, y = y0 + k * rowH;
    if (i === top.sel && !it.info) { g.fillStyle = '#ffd24a'; g.beginPath(); g.roundRect(28, y, W - 56, rowH - 10, 18); g.fill(); }
    const on = i === top.sel && !it.info;
    if (it.color) { g.fillStyle = it.color; g.beginPath(); g.roundRect(48, y + 22, 34, 34, 8); g.fill(); }
    const x = it.color ? 100 : 52;
    g.fillStyle = on ? '#0b1220' : it.head ? '#ffd24a' : '#f2f5ff';
    g.font = `${it.head ? 800 : 700} ${it.sub ? 36 : 40}px system-ui, sans-serif`;
    g.fillText(it.label, x, y + (it.sub ? 28 : 40), W - 380);
    if (it.sub) { g.fillStyle = on ? '#2b3550' : '#9aa7c4'; g.font = '500 26px system-ui, sans-serif'; g.fillText(it.sub, x, y + 62, W - 160); }
    if (it.value) { g.textAlign = 'right'; g.fillStyle = on ? '#0b1220' : '#ffd24a'; g.font = '700 36px system-ui, sans-serif'; g.fillText(it.value, W - 52, y + 40); g.textAlign = 'left'; }
  });
  if (top.items.length > ROWS) {
    g.fillStyle = '#8b98b6'; g.font = '600 26px system-ui, sans-serif';
    g.fillText(`${top.scroll + 1}-${Math.min(top.items.length, top.scroll + ROWS)} of ${top.items.length}`, 48, 965);
  }
  g.textAlign = 'right'; g.fillStyle = '#8b98b6'; g.font = '600 26px system-ui, sans-serif';
  g.fillText(renderer.xr.isPresenting ? 'Stick: move · Trigger: select · B/Y: back' : '↑↓ move · Enter select · Esc back · or click', W - 48, 965);
  menuTex.tex.needsUpdate = true;
}

function menuXR(gp, key, dt, pressed) {
  const y = gp.axes[3] || 0;
  const st = menu[key] || (menu[key] = { t: 0, held: false });
  if (Math.abs(y) > 0.6) {
    st.t -= dt;
    if (!st.held || st.t <= 0) { moveMenu(y > 0 ? 1 : -1); st.t = st.held ? 0.18 : 0.4; st.held = true; }
  } else { st.held = false; st.t = 0; }
  if (pressed(0)) selectMenu();
  if (pressed(5) || pressed(4)) backMenu();
}

const raycaster = new THREE.Raycaster();
function menuClick(e) {
  if (!menu.open || e.target !== renderer.domElement) return;
  raycaster.setFromCamera({ x: (e.clientX / innerWidth) * 2 - 1, y: -(e.clientY / innerHeight) * 2 + 1 }, camera);
  const hit = raycaster.intersectObject(menuMesh)[0];
  if (!hit) return;
  const py = (1 - hit.uv.y) * 1024;
  const k = Math.floor((py - 160) / 88);
  const top = menu.stack[menu.stack.length - 1];
  if (k >= 0 && k < ROWS) selectMenu(top.scroll + k);
}
on(window, 'pointerdown', menuClick);

function makeCommStrip() {
  if ($('commStrip')) return;
  const el = document.createElement('div');
  el.id = 'commStrip';
  el.style.cssText = 'position:fixed;left:50%;bottom:14px;transform:translateX(-50%);max-width:min(760px,92vw);background:rgba(9,14,28,.85);color:#eef3ff;font:500 15px system-ui,sans-serif;padding:8px 14px;border-radius:10px;border-left:4px solid #ffd24a;pointer-events:none;display:none;line-height:1.5';
  document.body.appendChild(el);
  cleanups.push(() => el.remove());
}

function drawMatchBoard() {
  const m = match, g = board.ctx, W = 1024, H = 512;
  g.fillStyle = '#0b1220'; g.fillRect(0, 0, W, H);
  g.fillStyle = m.bat.color; g.fillRect(8, 8, 18, H - 16);
  g.strokeStyle = '#ffd24a'; g.lineWidth = 6; g.strokeRect(8, 8, W - 16, H - 16);
  g.textBaseline = 'alphabetic'; g.textAlign = 'left';
  g.fillStyle = '#ffd24a'; g.font = '800 40px system-ui, sans-serif';
  g.fillText(`${m.bat.id} v ${m.bowl.id}`, 44, 66);
  g.fillStyle = '#a9b6d3'; g.font = '600 30px system-ui, sans-serif';
  g.fillText(`${m.format} · ${DIFFS[game.diff].name}`, 250, 66);
  g.fillStyle = '#ffffff'; g.font = '900 124px system-ui, sans-serif';
  g.fillText(`${game.runs}/${game.wkts}`, 40, 190);
  g.font = '600 32px system-ui, sans-serif'; g.fillStyle = '#d6def0';
  const rr = game.balls ? (game.runs / game.balls) * 6 : 0;
  g.fillText(`Overs ${oversText(game.balls)}/${m.overs}${m.target ? ` · Target ${m.target}` : ` · Run rate ${rr.toFixed(2)}`}`, 44, 245);
  g.fillStyle = '#ffd24a'; g.font = '700 34px system-ui, sans-serif';
  const need = m.target ? m.target - game.runs : 0, left = game.maxBalls - game.balls;
  const status = game.finished ? m.result
    : m.target ? `Need ${need} off ${left} ball${left === 1 ? '' : 's'} · RRR ${left ? ((need / left) * 6).toFixed(2) : '-'}`
    : `${m.bat.name} batting first`;
  g.fillText(status, 44, 292, W - 88);
  // batters and bowler
  g.font = '700 32px system-ui, sans-serif';
  const bat = (i, star) => { const c = m.cards[i]; return c ? `${sur(c.name)}${star ? '*' : ''} ${c.r} (${c.b})` : ''; };
  g.fillStyle = '#ffffff'; g.fillText(bat(m.striker, true), 44, 352, 440);
  g.fillStyle = '#b9c4dc'; g.fillText(bat(m.non, false), 500, 352, 480);
  const bw = curBowler();
  if (bw) {
    g.fillStyle = '#7dd3ff';
    g.fillText(`${sur(bw.name)} ${figOvers(bw.balls)}-${bw.r}-${bw.w}`, 44, 404, 440);
    g.fillStyle = '#d6def0'; g.font = '600 30px system-ui, sans-serif';
    g.fillText(`This over: ${m.overLog.join(' ') || '-'}`, 500, 404, 480);
  }
  g.fillStyle = '#a9b6d3'; g.font = '600 28px system-ui, sans-serif';
  g.fillText(`Last: ${game.last}`, 44, 462, W - 88);
  if (m.opp) {
    g.textAlign = 'right'; g.fillStyle = '#a9b6d3'; g.font = '600 30px system-ui, sans-serif';
    g.fillText(m.opp, W - 40, 66);
  }
  if (game.next) {
    g.textAlign = 'right'; g.fillStyle = '#ffffff'; g.font = '700 32px system-ui, sans-serif';
    g.fillText(`${game.next.type} · ${game.next.kmh} km/h`, W - 40, 130);
  }
  board.tex.needsUpdate = true;
}

// ---------------------------------------------------------------- main loop
const tmpScale = new THREE.Vector3();
const perf = { frames: 0, time: 0, maxDt: 0, lastNow: performance.now() };

function updateGame(dt) {
  if (game.phase === 'countdown' && bowler.p) {
    // The bowler runs in when he's back at his mark; updatePeople() releases the ball from his hand.
    if (bowler.state === 'mark' && !menu.open) { startRunup(game.next); preBallLine(); }
  } else if (game.phase === 'countdown') {
    const before = game.timer;
    game.timer += dt;
    for (const [at, col, high] of [[0, 0xff3b30, false], [0.5, 0xffb000, false], [1.0, 0x34c759, true]]) {
      if (before <= at && game.timer > at) { machineLight.material.color.set(col); sfx.beep(high); }
    }
    if (game.timer >= Math.max(1.05, TUNE.countdown)) {
      resetStumps();
      game.current = game.next;
      ball.current = game.current;
      fireBall(game.current);
      machineLight.material.color.set(0x333333);
      game.phase = 'inflight';
    }
  } else if (game.phase === 'result') {
    game.timer += dt;
    if (game.timer > TUNE.resultPause) {
      if (game.finished) { game.phase = 'idle'; drawBoard(); }
      else if (game.auto && !menu.open) { game.phase = 'countdown'; game.timer = 0; }
      else game.phase = 'idle';
    }
  }

  if (ball.active) {
    const n = Math.max(1, Math.ceil(dt / SUB_DT));
    const sdt = dt / n;
    for (let i = 0; i < n; i++) stepBall(sdt, (i + 1) / n);
    checkOutcomes(dt);
    if (ball.pos.length() > 200) ball.active = false;
  }
  updateFielders(dt);
  animateStumps(dt);

  // visuals
  ballMesh.position.copy(ball.pos);
  ballMesh.visible = ball.active;
  ballShadow.visible = ball.active && !ball.holder;
  ballShadow.position.set(ball.pos.x, 0.008, ball.pos.z);
  const sh = 1 + ball.pos.y * 0.6;
  ballShadow.scale.set(sh, sh, 1);
  shadowMat.opacity = 1;

  if (trail.visible) {
    const arr = trailGeo.attributes.position.array;
    arr.copyWithin(3, 0, (TRAIL_N - 1) * 3);
    arr[0] = ball.pos.x; arr[1] = ball.pos.y; arr[2] = ball.pos.z;
    trailGeo.attributes.position.needsUpdate = true;
    if (!ball.active || ball.holder) trail.visible = false;
  }
  if (markerLife > 0) {
    markerLife -= dt;
    marker.material.opacity = clamp(markerLife / 1.6, 0, 1);
    if (markerLife <= 0) marker.visible = false;
  }
  if (popupLife > 0) {
    popupLife -= dt;
    popupSprite.material.opacity = clamp(popupLife / 0.6, 0, 1);
    if (popupLife <= 0) popupSprite.visible = false;
  }
  if (crowdGain) crowdGain.gain.value = 0.035;
}

// Called by the engine every frame.
// Live player-position nudges from tuning.json (metres): heightAdjust raises you and the bat,
// lineAdjust moves you toward the off side. Tracked on the dolly so a hot swap doesn't apply them twice.
function applyLiveAdjust() {
  if (!renderer.xr.isPresenting) return;
  const u = dolly.userData;
  const wantY = TUNE.heightAdjust || 0, wantX = (TUNE.lineAdjust || 0) * hand();
  const dy = wantY - (u.heightApplied || 0), dx = wantX - (u.lineApplied || 0);
  if (Math.abs(dy) > 1e-4 || Math.abs(dx) > 1e-4) {
    dolly.position.y += dy; dolly.position.x += dx;
    u.heightApplied = wantY; u.lineApplied = wantX;
    batTeleport = true;
    tlog('live-adjust', { heightAdjust: wantY, lineAdjust: wantX });
  }
}

export function frame(dt, now) {
  frameDt = Math.max(dt, 1 / 240);
  applyLiveAdjust();

  if (renderer.xr.isPresenting) {
    updateXRInput(dt);
    if (recenterIn > 0) { recenterIn -= dt; if (recenterIn <= 0) recenter(); }
  } else {
    updateDesktopBat(dt);
  }

  stage.updateMatrixWorld();
  prevBatPos.copy(curBatPos); prevBatQ.copy(curBatQ);
  bat.matrixWorld.decompose(curBatPos, curBatQ, tmpScale);
  if (batTeleport) {
    prevBatPos.copy(curBatPos); prevBatQ.copy(curBatQ); batTeleport = false;
    prevSweet.copy(SWEET_LOCAL).applyQuaternion(curBatQ).add(curBatPos);
  }

  updateGame(dt);
  updatePeople(dt);
  updatePanels();
  sampleRecording();

  // Performance stats every 5 s
  perf.frames++; perf.time += dt; perf.maxDt = Math.max(perf.maxDt, (now - perf.lastNow) / 1000); perf.lastNow = now;
  if (perf.time >= 5) {
    const head = new THREE.Vector3();
    camera.getWorldPosition(head);
    tlog('perf', { fps: Math.round(perf.frames / perf.time), maxDtMs: Math.round(perf.maxDt * 1000), xr: renderer.xr.isPresenting, head: v3(head) });
    perf.frames = 0; perf.time = 0; perf.maxDt = 0;
  }
}

// ---------------------------------------------------------------- lifecycle (hot swap)
const CARRY = ['mode', 'diff', 'right', 'auto', 'view', 'voice', 'helpPanel', 'commPanel', 'maxBalls', 'maxWkts', 'runs', 'wkts', 'balls', 'fours', 'sixes', 'target', 'finished', 'last', 'longest'];

export function getState() {
  const g = {};
  for (const k of CARRY) g[k] = game[k];
  return { game: g, inPlay: game.phase !== 'idle', match, comm: commentary.lines, data: DATA };
}

let disposed = false;
export function init(state) {
  stage.add(scene);
  DATA = state?.data || null;
  loadData();
  makeCommStrip();
  setupHumans();
  loadSettings();
  tlog('start', { ua: navigator.userAgent, screen: [innerWidth, innerHeight], secure: isSecureContext, resumed: !!state });
  pollTuning(); every(pollTuning, 3000);
  placeFielders();
  placeHelp();
  newGame();
  if (state) {
    Object.assign(game, state.game);
    match = state.match || null;
    commentary.lines = state.comm || [];
    if (game.mode === 'match' && !match) game.mode = 'nets';
    if (match) { game.next = makeDelivery(); applyKits(); }
    drawCommentary();
    placeFielders(); placeHelp();
    // Carry on where we were: if balls were being bowled, bowl the next one.
    if (state.inPlay && !game.finished) { game.phase = 'result'; game.timer = TUNE.resultPause - 0.8; }
    drawBoard(); refreshHud();
    showPopup('Updated live', '#7dd3ff', 'New version loaded');
  }
  if (renderer.xr.isPresenting) onXRStart(!!state);
  else setDesktopCamera();
  setupVRButton();
  // Expose a small handle for debugging in the console.
  window.sweetSpot = { game, ball, requestBowl, scene, stage, bowler, umpire, people, loadedAt: Date.now() };
}

export function dispose() {
  disposed = true;
  flushTelemetry();
  for (const c of cleanups.splice(0)) c();
  batHolder.removeFromParent();
  for (const g of gloves) g.removeFromParent();
  stage.remove(scene);
  const seen = new Set();
  const free = (o) => { if (o && !seen.has(o)) { seen.add(o); o.dispose?.(); } };
  for (const root of [scene, batHolder, ...gloves]) {
    root.traverse((o) => {
      free(o.geometry);
      for (const m of [].concat(o.material || [])) { free(m.map); free(m); }
    });
  }
}
