// Engine: the part that never reloads. It owns the renderer, the VR session, the
// player rig (dolly + camera + controller grips) and the frame loop. The game itself
// lives in game.js, and the engine hot-swaps it whenever that file changes on the
// server, without leaving VR or losing the score.

import * as THREE from 'three';

export const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
document.body.appendChild(renderer.domElement);

export const stage = new THREE.Scene();
stage.fog = new THREE.Fog(0xb9d3ec, 160, 460);

export const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.02, 900);
export const dolly = new THREE.Group();
dolly.add(camera);
stage.add(dolly);

export const grips = [renderer.xr.getControllerGrip(0), renderer.xr.getControllerGrip(1)];
for (const grip of grips) {
  dolly.add(grip);
  grip.addEventListener('connected', (e) => { grip.userData.src = e.data; current?.onControllers?.(); });
  grip.addEventListener('disconnected', () => { grip.userData.src = null; });
}

// Things that must survive a swap (an AudioContext can't be recreated in VR without a click).
export const shared = { ac: null, noiseBuf: null, crowdGain: null };

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

renderer.xr.addEventListener('sessionstart', () => current?.onXRStart?.());
renderer.xr.addEventListener('sessionend', () => current?.onXREnd?.());

// ------------------------------------------------------------ hot swapping
let current = null;
let version = null;
let swapping = false;

function report(type, data) {
  fetch('./log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([{ ts: Date.now(), type, ...data }]) })
    .catch(() => {});
}

async function load(v) {
  swapping = true;
  try {
    const mod = await import(`./game.js?v=${v}`);
    const state = current?.getState?.();
    if (current) {
      try { current.dispose(); } catch (err) { console.error(err); }
    }
    current = mod;
    current.init(state);
    if (state) report('hot-swap', { v });
  } catch (err) {
    // A broken game.js must not kill the running game: keep the old one.
    console.error(err);
    report('error', { msg: `hot-swap failed: ${err?.message || err}`, src: 'game.js', line: 0 });
  } finally {
    swapping = false;
  }
}

async function pollVersion() {
  if (swapping) return;
  try {
    const r = await fetch('./version', { cache: 'no-store' });
    if (!r.ok) return;
    const { game } = await r.json();
    if (game !== version) { version = game; await load(game); }
  } catch { /* plain http.server has no /version: no hot swapping */ }
}

// First load: use /version if the server offers it, otherwise a plain import.
(async () => {
  try {
    const r = await fetch('./version', { cache: 'no-store' });
    if (r.ok) { version = (await r.json()).game; }
  } catch { /* ignore */ }
  await load(version ?? Date.now());
  setInterval(pollVersion, 1500);
})();

let lastT = performance.now();
renderer.setAnimationLoop(() => {
  const now = performance.now();
  const dt = Math.min(0.05, (now - lastT) / 1000);
  lastT = now;
  if (current) {
    try { current.frame(dt, now); } catch (err) { console.error(err); }
  }
  renderer.render(stage, camera);
});
