/* MotionLab performance bench — run: node tests/perf-bench.mjs [--json]
 *
 * Steps per second for the three scenes the perf work is measured against
 * (pyramid / bowling / buoyancy-fluid), on both backends, plus a frame-cost
 * split (solver vs render) for the live loop. Not part of the CI suites:
 * it is a measurement tool, not an assertion — the numbers move with the
 * machine, so the suite only prints them.
 *
 *   node tests/perf-bench.mjs            # table
 *   node tests/perf-bench.mjs --json     # machine-readable
 */
import { presetScenes } from '../js/scene.js';
import { PhysicsWorld } from '../js/physics.js';
import { Renderer } from '../js/render.js';
import { PhysicsEngine } from '../js/engine/physics-engine.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
PhysicsEngine.setMatter(require('../vendor/matter.min.js'));

const STEPS = Number(process.env.BENCH_STEPS || 3000);
const WARMUP = Number(process.env.BENCH_WARMUP || 800);
const REPEATS = Number(process.env.BENCH_REPEATS || 5);
const JSON_OUT = process.argv.includes('--json');

/* A canvas stub: jsdom has no rasterizer, so Renderer.draw() is measured as
   its JS bookkeeping (path building, culling, allocation) only. That is the
   part a faster renderer can actually win; rasterisation is the GPU's. */
const dom = new JSDOM('<!doctype html><canvas id="c" width="1280" height="720"></canvas>', { pretendToBeVisual: true });
const { window } = dom;
let drawCalls = 0;
const fakeCtx = new Proxy({}, {
  get(t, p) { if (p in t) return t[p]; return () => { drawCalls++; }; },
  set(t, p, v) { t[p] = v; return true; },
});
globalThis.window = window;
globalThis.document = window.document;
globalThis.performance = globalThis.performance || window.performance;
window.HTMLCanvasElement.prototype.getContext = () => fakeCtx;
window.Element.prototype.getBoundingClientRect = function () {
  return { width: 1280, height: 720, left: 0, top: 0, right: 1280, bottom: 720, x: 0, y: 0 };
};

function sceneOf(key) {
  const p = presetScenes().find((x) => x.key === key);
  if (!p) throw new Error(`no preset ${key}`);
  return JSON.parse(JSON.stringify(p.scene));
}

function buildWorld(backend, scene) {
  const w = new PhysicsWorld(backend, { enableSleeping: true });
  w.loadScene(scene);
  return w;
}

function timeSteps(w, n) {
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) w.stepOnce();
  const ns = Number(process.hrtime.bigint() - t0);
  return ns / 1e6; // ms total
}

/* min, not median: the machine has background noise that only ever makes a
   run slower, so the fastest run is the closest estimate of the real cost. */
function best(xs) { return Math.min(...xs); }

const results = [];
for (const backend of ['native', 'matter']) {
  for (const key of ['pyramid', 'bowling', 'buoyancy']) {
    const scene = sceneOf(key);
    const perStep = [];
    for (let r = 0; r < REPEATS; r++) {
      const w = buildWorld(backend, scene);
      timeSteps(w, WARMUP);
      perStep.push(timeSteps(w, STEPS) / STEPS);
    }
    const ms = best(perStep);
    const bodies = buildWorld(backend, scene).count;
    results.push({ backend, scene: key, bodies, msPerStep: +ms.toFixed(4), stepsPerSec: Math.round(1000 / ms) });
  }
}

/* Frame split: how much of a live frame is the solver and how much is the
   renderer's JS side. Same scene, one step per frame (60 Hz behaviour). */
const canvas = window.document.getElementById('c');
canvas.getContext = () => fakeCtx;
const frame = [];
for (const key of ['pyramid', 'bowling', 'buoyancy']) {
  const w = buildWorld('native', sceneOf(key));
  const renderer = new Renderer(canvas);
  renderer.resize();
  const n = 300;
  let tSolve = 0, tDraw = 0;
  for (let i = 0; i < n; i++) {
    let t0 = process.hrtime.bigint();
    w.stepOnce();
    tSolve += Number(process.hrtime.bigint() - t0);
    t0 = process.hrtime.bigint();
    renderer.draw(w, { selectedId: null, showGrid: true, showVectors: false, showTrails: false });
    tDraw += Number(process.hrtime.bigint() - t0);
  }
  frame.push({
    scene: key,
    solveMs: +(tSolve / n / 1e6).toFixed(3),
    drawMs: +(tDraw / n / 1e6).toFixed(3),
    drawCallsPerFrame: Math.round(drawCalls / n),
  });
  drawCalls = 0;
}

if (JSON_OUT) {
  console.log(JSON.stringify({ results, frame }, null, 2));
} else {
  console.log('\nengine steps/sec (native unless noted, sleeping on)');
  console.log('  scene        bodies   ms/step   steps/sec');
  for (const r of results) {
    console.log(`  ${(r.scene + '/' + r.backend).padEnd(20)} ${String(r.bodies).padStart(4)}   ${r.msPerStep.toFixed(4).padStart(7)}   ${String(r.stepsPerSec).padStart(7)}`);
  }
  console.log('\nframe split (native, one step + one draw per frame)');
  console.log('  scene          solve ms   draw ms   draw calls');
  for (const f of frame) {
    console.log(`  ${f.scene.padEnd(14)} ${f.solveMs.toFixed(3).padStart(8)} ${f.drawMs.toFixed(3).padStart(9)} ${String(f.drawCallsPerFrame).padStart(12)}`);
  }
  console.log('');
}
