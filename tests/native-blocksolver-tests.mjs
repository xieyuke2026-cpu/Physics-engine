/* Native 2x2 block-solve tests — engine 1.13.4 graduated the 1.70
   fork's block solve into the main NativeEngine, and the fork backend
   is deleted. These checks pin the mitigation numbers on the MAIN
   engine and assert the fork id is truly gone.
   Run: node tests/native-blocksolver-tests.mjs */
const { PhysicsEngine, BACKENDS } = await import('../js/engine/physics-engine.js');
const { NativeEngine } = await import('../js/engine/native-engine.js');
import { createRequire } from 'node:module';

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
}
const step = (e, n) => { for (let i = 0; i < n; i++) e.advance(1000 / 60); };

/* Pyramid preset geometry, identical to the jitter probes: ground top
   y=540, 6 rows of 46px boxes (6,5,4,3,2,1), 2px horizontal gaps,
   friction 0.5, restitution 0.05, wrecking ball at (200,180). */
const GROUND_TOP = 540;
function buildPyramid(e) {
  e.addBody({ kind: 'rect', x: 640, y: 560, width: 1280, height: 40, isStatic: true, friction: 0.6 });
  e.addBody({ kind: 'rect', x: 20, y: 240, width: 40, height: 680, isStatic: true });
  e.addBody({ kind: 'rect', x: 1260, y: 240, width: 40, height: 680, isStatic: true });
  const s = 46, boxes = [];
  for (let row = 0; row < 6; row++) {
    const count = 6 - row, y = GROUND_TOP - s / 2 - row * s;
    for (let i = 0; i < count; i++) {
      boxes.push({ b: e.addBody({ kind: 'rect', x: 640 + (i - (count - 1) / 2) * (s + 2), y, width: s, height: s, friction: 0.5, restitution: 0.05 }), x0: 640 + (i - (count - 1) / 2) * (s + 2) });
    }
  }
  e.addBody({ kind: 'circle', x: 200, y: 180, radius: 26, density: 0.004, restitution: 0.4 });
  return boxes;
}
const maxDx = (boxes) => Math.max(...boxes.map((o) => Math.abs(o.b.position.x - o.x0)));
const maxAng = (boxes) => Math.max(...boxes.map((o) => Math.abs(o.b.angle)));

/* --- registry: the fork is gone, the main engine carries the fix --- */
{
  const e = PhysicsEngine.create({ backend: 'native', enableSleeping: false });
  check('create({backend:"native"}) returns a NativeEngine', e instanceof NativeEngine);
  check('main instance carries backendId "native"', e.backendId === 'native');
  check('BACKENDS has no native-jitter entry (fork deleted in 1.71)', !BACKENDS.some((b) => b.id === 'native-jitter') && BACKENDS.length === 2);
}

/* --- mitigation on the MAIN engine: resting pyramid, sleeping OFF,
   3600 steps. Sequential solve: top box flipped by step ~3600
   (maxDx ~97px). Block solve: maxDx 33.5px, maxAng 0.033rad. --- */
{
  const e = new NativeEngine({ enableSleeping: false });
  const boxes = buildPyramid(e);
  step(e, 3600);
  check('main: pyramid still upright at 3600 steps (sleep off)', maxDx(boxes) < 60 && maxAng(boxes) < 0.1, `maxDx=${maxDx(boxes).toFixed(1)} maxAng=${maxAng(boxes).toFixed(3)}`);
}

/* --- mitigation on the MAIN engine: two stacked boxes, sleeping OFF,
   2400 steps. Sequential solve: top box toppled (41.9px). Block
   solve: top box 12.0px, 0.029rad. --- */
{
  const e = new NativeEngine({ enableSleeping: false });
  e.addBody({ kind: 'rect', x: 640, y: 560, width: 1280, height: 40, isStatic: true, friction: 0.6 });
  const bottom = e.addBody({ kind: 'rect', x: 640, y: GROUND_TOP - 23, width: 46, height: 46, friction: 0.5, restitution: 0.05 });
  const top = e.addBody({ kind: 'rect', x: 640, y: GROUND_TOP - 23 - 46, width: 46, height: 46, friction: 0.5, restitution: 0.05 });
  step(e, 2400);
  check('main: 2-box stack holds at 2400 steps (sleep off)', Math.abs(top.position.x - 640) < 20 && Math.abs(top.angle) < 0.05, `top dx=${(top.position.x - 640).toFixed(1)} ang=${top.angle.toFixed(3)}`);
  check('main: bottom box barely moves', Math.abs(bottom.position.x - 640) < 10, `bottom dx=${(bottom.position.x - 640).toFixed(1)}`);
}

/* --- sleeping-ON parity: the mitigation must not change the path
   the app actually uses (sleeping on, pyramid, 6000 steps). --- */
{
  const e = new NativeEngine({ enableSleeping: true });
  const boxes = buildPyramid(e);
  step(e, 6000);
  check('main: pyramid dead still with sleeping on (6000 steps)', maxDx(boxes) < 1, `maxDx=${maxDx(boxes).toFixed(2)}`);
}

/* --- the block solve changes solver numerics: old replays no longer
   verify bit-exactly. The 1.68 spring change set this precedent; the
   check below pins the NEW pyramid behaviour so a silent regression
   of the solver is caught, not an old hash. --- */
{
  const e = new NativeEngine({ enableSleeping: false });
  const boxes = buildPyramid(e);
  step(e, 5000);
  check('main: pyramid survives to 5000 steps (sleep off)', maxDx(boxes) < 60 && maxAng(boxes) < 0.1, `maxDx=${maxDx(boxes).toFixed(1)} maxAng=${maxAng(boxes).toFixed(3)}`);
}

/* --- 1.79: persistent contact manifolds. The solver used to rebuild every
   contact each substep and warm start it from an 8px world-point cache on
   the first substep only, so each substep restarted its accumulator at 0
   and the `accN >= 0` clamp blocked every negative correction. That
   same-sign residual walked the pyramid sideways: first 20px side-slip at
   step 2934, topple at 5985. Contacts now keep their identity across
   substeps and steps (pair + nearest local anchor) and carry their
   normal/tangent impulses with them.
   Measured on this harness: 20px side-slip at 22364, topple at 27523. --- */
{
  const e = new NativeEngine({ enableSleeping: false });
  const boxes = buildPyramid(e);
  let slide = null, toppled = false;
  for (let i = 1; i <= 20000; i++) {
    e.advance(1000 / 60);
    const dx = maxDx(boxes);
    if (slide === null && dx > 20) slide = i;
    if (dx > 60 || maxAng(boxes) > 0.5) { toppled = true; break; }
  }
  check('v1.79: pyramid first 20px side-slip is at least 3x the 1.78 baseline (2934)',
    slide === null || slide > 8800, `slide=${slide}`);
  check('v1.79: pyramid still standing after 20000 steps (sleep off)',
    !toppled && maxDx(boxes) < 60 && maxAng(boxes) < 0.5,
    `maxDx=${maxDx(boxes).toFixed(2)} maxAng=${maxAng(boxes).toFixed(4)}`);
}

/* --- 1.79: the manifolds are real state, not a stat. A resting stack must
   warm-start nearly every contact from the previous substep, carry a
   non-zero normal impulse, and drop the entries the moment a pair
   separates (a stale manifold would warm-start a contact that no longer
   exists). --- */
{
  const e = new NativeEngine({ enableSleeping: false });
  e.addBody({ kind: 'rect', x: 640, y: 560, width: 1280, height: 40, isStatic: true, friction: 0.6 });
  const bottom = e.addBody({ kind: 'rect', x: 640, y: GROUND_TOP - 23, width: 46, height: 46, friction: 0.5, restitution: 0.05 });
  const mid = e.addBody({ kind: 'rect', x: 640, y: GROUND_TOP - 23 - 46, width: 46, height: 46, friction: 0.5, restitution: 0.05 });
  const top = e.addBody({ kind: 'rect', x: 640, y: GROUND_TOP - 23 - 92, width: 46, height: 46, friction: 0.5, restitution: 0.05 });
  step(e, 300);
  const h0 = e._stats.manifoldHits, m0 = e._stats.manifoldMisses;
  step(e, 100);
  const hits = e._stats.manifoldHits - h0, miss = e._stats.manifoldMisses - m0;
  const rate = hits / Math.max(1, hits + miss);
  check('v1.79: a resting stack warm-starts >95% of its contacts', rate > 0.95,
    `hits=${hits} misses=${miss} rate=${rate.toFixed(3)}`);
  let entries = 0, charged = 0;
  for (const byB of e._manifolds.values()) {
    for (const pair of byB.values()) for (const man of pair) { entries++; if (man.n > 0) charged++; }
  }
  check('v1.79: manifold entries carry the normal impulse between steps',
    entries >= 3 && charged === entries, `entries=${entries} charged=${charged}`);
  const topOrd = top._ord;
  const refs = () => {
    let n = 0;
    for (const [oa, byB] of e._manifolds) {
      for (const [ob, pair] of byB) if (oa === topOrd || ob === topOrd) n += pair.length;
    }
    return n;
  };
  const before = refs();
  e.setPosition(top, 1000, 120); // yank it out of the stack: the pair separates
  e.setVelocity(top, 0, 0);
  e.advance(1000 / 60);
  check('v1.79: a separated pair loses its manifold entries on the next step',
    before >= 1 && refs() === 0, `before=${before} after=${refs()}`);
}

/* --- 1.79: Matter is untouched by all of this. Same pyramid, 1200 steps,
   pinned numbers from the 1.78 engine (maxDx 1.928, maxAng 0.0026). --- */
{
  PhysicsEngine.setMatter(createRequire(import.meta.url)('../vendor/matter.min.js'));
  const e = PhysicsEngine.create({ backend: 'matter', enableSleeping: false });
  const boxes = buildPyramid(e);
  step(e, 1200);
  check('v1.79: Matter pyramid numbers are unchanged by the Native manifold work',
    Math.abs(maxDx(boxes) - 1.928) < 0.05 && Math.abs(maxAng(boxes) - 0.0026) < 0.002,
    `maxDx=${maxDx(boxes).toFixed(3)} maxAng=${maxAng(boxes).toFixed(4)}`);
}

console.log(`\nnative-blocksolver: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
