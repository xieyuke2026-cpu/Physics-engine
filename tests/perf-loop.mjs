/* Live-loop vs replay-loop frame cost, measured on the real app in jsdom.
 *
 * Drives requestAnimationFrame and setInterval by hand so the frame cadence
 * is fixed at 60 Hz, then times the pieces separately: the solver
 * (advance/stepOnce), the renderer's JS side (draw), the 250 ms status/panel
 * interval, and "other" (everything else the loop and the playback path do).
 *
 *   node tests/perf-loop.mjs                 # pyramid preset
 *   PSTRESS=400 node tests/perf-loop.mjs     # 400 extra bodies + fluid
 *   PSCENE=funnel node tests/perf-loop.mjs   # any preset key
 *
 * Investigation tool, not part of the CI suites: the numbers are machine
 * dependent, so nothing here asserts.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const PSCENE = process.env.PSCENE || 'pyramid';
const PSTRESS = Number(process.env.PSTRESS || 0);
const FRAMES = Number(process.env.PFRAMES || 300);

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  .replace(/<script[\s\S]*?<\/script>/g, '');
const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
const { window } = dom;

let drawCalls = 0;
const fakeCtx = new Proxy({}, {
  get(t, p) { if (p in t) return t[p]; return () => { drawCalls++; }; },
  set(t, p, v) { t[p] = v; return true; },
});
window.HTMLCanvasElement.prototype.getContext = () => fakeCtx;
window.Element.prototype.getBoundingClientRect = function () {
  return { width: 1200, height: 700, left: 0, top: 0, right: 1200, bottom: 700, x: 0, y: 0 };
};
window.Matter = require('../vendor/matter.min.js');
window.confirm = () => true;
window.prompt = () => null;
window.localStorage.setItem('motionlab.lang', 'zh');
window.localStorage.setItem('motionlab.visited.v1', '1');

for (const k of ['document', 'localStorage']) globalThis[k] = window[k];
globalThis.window = window;
globalThis.confirm = window.confirm; globalThis.prompt = window.prompt;

/* A stress scene goes in through the autosave slot, so boot() loads it
   through the same path a returning user's scene takes. */
if (PSTRESS > 0) {
  const { sceneData, bodyData, fluidData } = await import('../js/scene.js');
  const bodies = [
    bodyData({ type: 'rect', x: 640, y: 700, width: 1300, height: 40, isStatic: true, friction: 0.6 }),
    bodyData({ type: 'rect', x: 10, y: 350, width: 40, height: 740, isStatic: true }),
    bodyData({ type: 'rect', x: 1270, y: 350, width: 40, height: 740, isStatic: true }),
  ];
  for (let i = 0; i < PSTRESS; i++) {
    const col = i % 20, row = Math.floor(i / 20);
    bodies.push(bodyData({
      type: i % 3 === 0 ? 'circle' : 'rect',
      x: 90 + col * 55, y: 640 - row * 34,
      width: 40, height: 40, radius: 19,
      friction: 0.5, restitution: 0.05, density: 0.002,
    }));
  }
  const scene = sceneData({ name: 'Stress', bodies, fluids: [fluidData({ x: 640, y: 660, width: 700, height: 80, density: 0.0012, drag: 0.03 })] });
  window.localStorage.setItem('motionlab.autosave.v1', JSON.stringify(scene));
}

/* --- manual rAF + setInterval pumps --- */
let rafQueue = [];
globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
const intervals = [];
globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms, next: ms }); return intervals.length; };
globalThis.clearInterval = () => {};

/* --- timing hooks on the real prototypes (the app imports the same modules) --- */
const { PhysicsWorld } = await import('../js/physics.js');
const { Renderer } = await import('../js/render.js');
const cost = { solve: 0, draw: 0, interval: 0, snap: 0 };
const wrap = (obj, name, key) => {
  const orig = obj.prototype[name];
  obj.prototype[name] = function (...a) {
    const t = process.hrtime.bigint();
    const r = orig.apply(this, a);
    cost[key] += Number(process.hrtime.bigint() - t) / 1e6;
    return r;
  };
};
wrap(PhysicsWorld, 'advance', 'solve');
wrap(PhysicsWorld, 'stepOnce', 'solve');
wrap(PhysicsWorld, 'snapshot', 'snap');
wrap(Renderer, 'draw', 'draw');

await import('../js/app.js');
const doc = window.document;
const $ = (id) => doc.getElementById(id);
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

let simNow = performance.now();
function pump(n, stepMs = 1000 / 60) {
  for (let i = 0; i < n; i++) {
    simNow += stepMs;
    const q = rafQueue; rafQueue = [];
    for (const cb of q) cb(simNow);
    for (const it of intervals) {
      if (simNow >= it.next) {
        it.next += it.ms;
        const t = process.hrtime.bigint();
        it.fn();
        cost.interval += Number(process.hrtime.bigint() - t) / 1e6;
      }
    }
  }
}
pump(60);
if (PSTRESS === 0) {
  const chip = doc.querySelector(`[data-preset-key="${PSCENE}"]`);
  if (chip) click(chip);
}
pump(30);

const isRunning = () => /运行中|Running/.test($('stState').textContent);
const reset = () => { cost.solve = 0; cost.draw = 0; cost.interval = 0; cost.snap = 0; drawCalls = 0; };
const frames = () => {
  const n = FRAMES;
  const t = process.hrtime.bigint();
  pump(n);
  const ms = Number(process.hrtime.bigint() - t) / 1e6 / n;
  return {
    frameMs: ms,
    solve: cost.solve / n, draw: cost.draw / n, interval: cost.interval / n, snap: cost.snap / n,
    other: ms - (cost.solve + cost.draw + cost.interval + cost.snap) / n,
    draws: drawCalls / n,
  };
};

/* Optional: run live at a different simulation speed (PSPEED=2). The panel
   slider is the same input the user drags, so this is the real path. */
if (process.env.PSPEED) {
  const sl = doc.querySelector('input[data-key="speed"]');
  if (sl) { sl.value = process.env.PSPEED; sl.dispatchEvent(new window.Event('input', { bubbles: true })); }
}

/* ---- live, freshly loaded (bodies still awake) ---- */
if (!isRunning()) click($('btnPlay'));
pump(30);
reset();
const live = frames();
const bodies = $('stCount').textContent;
/* ---- live, settled (sleeping has had time to kick in) ---- */
pump(900);
reset();
const liveLate = frames();
click($('btnPause'));

/* ---- record a replay, then play it back ---- */
click($('btnRec'));
const recItem = doc.querySelector('#recMenu button, #recMenu .menu-item');
if (recItem) click(recItem);
if (!isRunning()) click($('btnPlay'));
pump(180);
click($('btnRec'));           // replayRec set -> stops recording
pump(5);
click($('btnReplayPlay'));
pump(5);
if ($('btnPbPlay')) click($('btnPbPlay'));
pump(10);
reset();
const pb = frames();

const f = (o) => `frame ${o.frameMs.toFixed(3)}  solve ${o.solve.toFixed(3)}  draw ${o.draw.toFixed(3)}  snap ${o.snap.toFixed(3)}  interval ${o.interval.toFixed(3)}  other ${o.other.toFixed(3)}  draws/f ${o.draws.toFixed(1)}`;
console.log(`scene ${PSCENE}${PSTRESS ? '+stress' + PSTRESS : ''}  ${bodies}`);
console.log('live new', f(live));
console.log('live set', f(liveLate));
console.log('replay  ', f(pb), '| verdict', JSON.stringify($('pbVerdict').textContent));
