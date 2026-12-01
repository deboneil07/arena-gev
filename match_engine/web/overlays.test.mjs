import test from 'node:test';
import assert from 'node:assert/strict';

import { ROLE, raycastVision, visionCone } from './analysis.js';
import { computeInterceptField } from './intercept.js';
import { teamShapeGeometry } from './teamShape.js';
import { createPassingNetwork } from './graphs.js';
import { createHeatmap } from './heatmap.js';
import {
  createNetworkFade,
  drawAnalysis,
  drawAttackChannels,
  drawAttackLanes,
  drawRunSpaceLane,
  drawDribbleZone,
  drawHeatmap,
  drawInterceptField,
  drawOffsideLine,
  drawPassingNetwork,
  drawTeamShapes,
  drawVisionCone,
  drawFrozenFrame,
  drawVisionField,
  laneTargetHits,
} from './overlays.js';

function makeCtx() {
  const calls = [];
  const canvas = { width: 1050, height: 680 };
  const ctx = new Proxy(
    {},
    {
      get(target, prop) {
        if (prop === 'canvas') return canvas;
        if (prop === 'createImageData') {
          return (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
        }
        if (prop === 'createRadialGradient' || prop === 'createLinearGradient') {
          return (...args) => {
            calls.push([prop, ...args]);
            return { addColorStop: (...stops) => calls.push(['addColorStop', ...stops]) };
          };
        }
        if (prop === 'measureText') return () => ({ width: 20 });
        if (typeof prop === 'string') {
          return (...args) => calls.push([prop, ...args]);
        }
        return target[prop];
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    },
  );
  return { ctx, calls };
}

globalThis.document = {
  createElement(tag) {
    assert.equal(tag, 'canvas');
    const off = { width: 0, height: 0 };
    off.getContext = () => makeCtx().ctx;
    return off;
  },
};

const toScreen = (x, y) => [x * 8 + 525, 340 - y * 8];

test('drawHeatmap composites the density image inside the pitch rect', () => {
  const { ctx, calls } = makeCtx();
  const heat = createHeatmap({ cols: 21, rows: 14 });
  heat.sample([{ x: 0, y: 0 }]);
  drawHeatmap(ctx, { x: 60, y: 40, w: 900, h: 580 }, heat, 0, 1);
  const drawn = calls.find(([name]) => name === 'drawImage');
  assert.ok(drawn);
  assert.deepEqual(drawn.slice(2), [60, 40, 900, 580]);
});

test('drawHeatmap never serves one grid\u2019s raster for another at the same version', () => {
  const left = createHeatmap({ cols: 21, rows: 14 });
  const right = createHeatmap({ cols: 21, rows: 14 });
  left.sample([{ x: -40, y: 0 }]);
  right.sample([{ x: 40, y: 0 }]);
  assert.equal(left.version, right.version);
  const uploads = [];
  const realDocument = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      const off = { width: 0, height: 0 };
      off.getContext = () => ({
        createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: (img) => uploads.push({ w: img.width, data: Array.from(img.data) }),
        clearRect: () => {},
      });
      return off;
    },
  };
  try {
    const { ctx, calls } = makeCtx();
    const rect = { x: 60, y: 40, w: 900, h: 580 };
    drawHeatmap(ctx, rect, left, 0, 1);
    drawHeatmap(ctx, rect, right, 0, 1);
    assert.equal(calls.filter(([n]) => n === 'drawImage').length, 2);
  } finally {
    globalThis.document = realDocument;
  }
  // A slot cache keyed by team would upload once and reuse the stale raster.
  assert.equal(uploads.length, 2);
  const massSide = ({ w, data }) => {
    let m = 0;
    for (let i = 0; i < data.length / 4; i++) {
      m += ((i % w) < w / 2 ? -1 : 1) * data[i * 4 + 3];
    }
    return m;
  };
  assert.ok(massSide(uploads[0]) < 0, 'first raster carries the left grid');
  assert.ok(massSide(uploads[1]) > 0, 'second raster carries the right grid');
});

test('drawAnalysis draws a carrier ring, thread and attack triangle', () => {
  const { ctx, calls } = makeCtx();
  const players = [
    { x: 0, y: 0, team: 0, role: ROLE.FWD, shirt: 9 },
    { x: 4, y: 3, team: 0, role: ROLE.FWD, shirt: 11 },
    { x: -3, y: 4, team: 0, role: ROLE.MID, shirt: 8 },
    { x: 30, y: 0, team: 1, role: ROLE.DEF, shirt: 4 },
  ];
  const ball = { x: 0.5, y: 0.2 };
  drawAnalysis(ctx, toScreen, players, 0, 1, ball, 0);
  // Carrier ring (arc), thread (lineTo), triangle (stroke).
  assert.ok(calls.some(([name]) => name === 'arc'));
  assert.ok(calls.filter(([name]) => name === 'lineTo').length >= 2);
  assert.ok(calls.filter(([name]) => name === 'stroke').length >= 2);
});

test('drawAnalysis draws a defensive hull for the non-possessing team', () => {
  const { ctx, calls } = makeCtx();
  const players = [
    { x: -40, y: -10, team: 1, role: 2, shirt: 2 },
    { x: -40, y: 10, team: 1, role: 2, shirt: 3 },
    { x: -30, y: 0, team: 1, role: 2, shirt: 4 },
    { x: 0, y: 0, team: 0, role: ROLE.FWD, shirt: 9 },
  ];
  const ball = { x: 0, y: 0 };
  drawAnalysis(ctx, toScreen, players, 1, 1, ball, 0);
  assert.ok(calls.some(([name]) => name === 'fill'));
});

test('drawOffsideLine is a dashed line only for a finite x and visible alpha', () => {
  const { ctx, calls } = makeCtx();
  drawOffsideLine(ctx, toScreen, -12, 1, 40, 620);
  assert.ok(calls.some(([name]) => name === 'setLineDash'));
  assert.ok(calls.some(([name]) => name === 'lineTo'));
  const before = calls.length;
  drawOffsideLine(ctx, toScreen, NaN, 1, 40, 620);
  drawOffsideLine(ctx, toScreen, -12, 0, 40, 620);
  assert.equal(calls.length, before);
});

test('drawOffsideLine unfolds from the centre spot as growth rises', () => {
  const full = makeCtx();
  drawOffsideLine(full.ctx, toScreen, -12, 1, 40, 620);
  const fullMove = full.calls.find(([n]) => n === 'moveTo');
  const fullLine = full.calls.find(([n]) => n === 'lineTo');
  assert.equal(fullMove[2], 40);
  assert.equal(fullLine[2], 620);
  // Half growth: a short centred segment, symmetric about the middle.
  const half = makeCtx();
  drawOffsideLine(half.ctx, toScreen, -12, 1, 40, 620, { growth: 0.5 });
  const [, , hy0] = half.calls.find(([n]) => n === 'moveTo');
  const [, , hy1] = half.calls.find(([n]) => n === 'lineTo');
  assert.ok(hy0 > 40 && hy1 < 620, `centred segment ${hy0}–${hy1}`);
  assert.ok(Math.abs((hy0 + hy1) / 2 - 330) < 1e-9, 'symmetric about the centre');
  // Zero growth draws nothing at all.
  const zero = makeCtx();
  drawOffsideLine(zero.ctx, toScreen, -12, 1, 40, 620, { growth: 0 });
  assert.ok(!zero.calls.some(([n]) => n === 'lineTo'));
});

test('drawPassingNetwork anchors links and nodes to live player positions', () => {
  const { ctx, calls } = makeCtx();
  const net = createPassingNetwork();
  for (let i = 0; i < 3; i++) {
    net.observePass({ x: 0, y: 0, team: 0, shirt: 9 }, { x: 10, y: 0, team: 0, shirt: 8 });
  }
  const snap = net.snapshot(8, 0);
  const live = new Map([
    ['0:9', { x: 20, y: 5 }],
    ['0:8', { x: 30, y: 5 }],
  ]);
  drawPassingNetwork(ctx, toScreen, snap, 1, 0, live);
  const a = toScreen(20, 5);
  const b = toScreen(30, 5);
  assert.ok(calls.some(([n, x, y]) => n === 'moveTo' && Math.abs(x - a[0]) < 1e-6 && Math.abs(y - a[1]) < 1e-6));
  assert.ok(calls.some(([n, x, y]) => n === 'lineTo' && Math.abs(x - b[0]) < 1e-6 && Math.abs(y - b[1]) < 1e-6));
});

test('drawPassingNetwork draws the whole-team mesh, zero-pass pairs included', () => {
  const { ctx, calls } = makeCtx();
  const net = createPassingNetwork();
  for (let i = 0; i < 3; i++) {
    net.observePass({ x: 0, y: 0, team: 0, shirt: 9 }, { x: 10, y: 0, team: 0, shirt: 8 });
  }
  const roster = [
    { team: 0, shirt: 9, x: 20, y: 5 },
    { team: 0, shirt: 8, x: 30, y: 5 },
    { team: 0, shirt: 1, x: -40, y: 0 }, // keeper has not touched the ball yet
  ];
  const snap = net.snapshot(8, 0, roster);
  assert.equal(snap.nodes.length, 3);
  assert.equal(snap.links.length, 3);
  const live = new Map(roster.map((r) => [`0:${r.shirt}`, { x: r.x, y: r.y }]));
  drawPassingNetwork(ctx, toScreen, snap, 1, 0, live);
  // The zero-pass keeper pair is still drawn, faintly, into the mesh.
  const [kx, ky] = toScreen(-40, 0);
  assert.ok(calls.some(([n, x, y]) =>
    n === 'lineTo' && Math.abs(x - kx) < 1e-6 && Math.abs(y - ky) < 1e-6));
});

test('drawPassingNetwork pulses a pass that is not a retained outlet wire', () => {
  const { ctx, calls } = makeCtx();
  const net = createPassingNetwork();
  net.observePass({ x: 0, y: 0, team: 0, shirt: 9 }, { x: 10, y: 0, team: 0, shirt: 8 });
  net.observePass({ x: 0, y: 0, team: 0, shirt: 9 }, { x: 10, y: 0, team: 0, shirt: 8 });
  net.observePass({ x: 10, y: 0, team: 0, shirt: 8 }, { x: 20, y: 0, team: 0, shirt: 6 });
  const roster = [
    { team: 0, shirt: 9, x: 20, y: 5 },
    { team: 0, shirt: 8, x: 30, y: 5 },
    { team: 0, shirt: 6, x: 40, y: 5 },
  ];
  const snap = net.snapshot(8, 0, roster, 'outlet');
  assert.ok(snap.links.every((l) => !((l.a === '0:9' && l.b === '0:6') || (l.a === '0:6' && l.b === '0:9'))));
  drawPassingNetwork(ctx, toScreen, snap, 1, 0, null, { a: '0:9', b: '0:6', progress: 0.5 });
  // The transient ghost thread and its bead keep the pass visible even though
  // 9→6 is nobody's top outlet in this window.
  assert.ok(calls.some(([n, , , r]) => n === 'arc' && Math.abs(r - 3) < 1e-9));
});

test('the pass spine draws in the possession team colour', () => {
  const { ctx } = makeCtx();
  const strokes = [];
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'strokeStyle') return target[prop];
      if (typeof prop === 'string') {
        return (...args) => target[prop](...args);
      }
      return target[prop];
    },
    set(target, prop, value) {
      if (prop === 'strokeStyle') strokes.push(String(value));
      target[prop] = value;
      return true;
    },
  });
  const net = createPassingNetwork();
  const p = (x, y, shirt, role) => ({ x, y, team: 0, shirt, role });
  for (let i = 0; i < 5; i++) net.observePass(p(-30, -12, 4, 2), p(-30, 12, 5, 2));
  for (let i = 0; i < 5; i++) net.observePass(p(-5, -8, 8, 3), p(-5, 8, 6, 3));
  const roster = [
    { team: 0, shirt: 4, x: -30, y: -12, role: 2 },
    { team: 0, shirt: 5, x: -30, y: 12, role: 2 },
    { team: 0, shirt: 8, x: -5, y: -8, role: 3 },
    { team: 0, shirt: 6, x: -5, y: 8, role: 3 },
  ];
  const snap = net.snapshot(8, 0, roster, 'mesh');
  snap.streak = 3;
  assert.ok(snap.links.some((l) => l.unit === 'def'));
  assert.ok(snap.links.some((l) => l.unit === 'mid'));
  drawPassingNetwork(proxy, toScreen, snap, 1, 0);
  // Every unit web shares the home blue; the old per-unit palette is gone.
  assert.ok(strokes.length > 0);
  assert.ok(strokes.every((s) => s.includes('82,180,245')), `all wires home blue, got ${strokes}`);
  const away = createPassingNetwork();
  for (let i = 0; i < 5; i++) {
    away.observePass({ x: 0, y: 0, team: 1, shirt: 4, role: 2 }, { x: 10, y: 0, team: 1, shirt: 5, role: 2 });
  }
  const awaySnap = away.snapshot(8, 1, [
    { team: 1, shirt: 4, x: 30, y: -12, role: 2 },
    { team: 1, shirt: 5, x: 30, y: 12, role: 2 },
  ], 'mesh');
  strokes.length = 0;
  drawPassingNetwork(proxy, toScreen, awaySnap, 1, 1);
  assert.ok(strokes.length > 0);
  assert.ok(strokes.every((s) => s.includes('200,97,209')), `all wires away pink, got ${strokes}`);
});

test('the phase spotlight shows one unit web at a time', () => {
  const net = createPassingNetwork();
  const p = (x, y, shirt, role) => ({ x, y, team: 0, shirt, role });
  for (let i = 0; i < 5; i++) net.observePass(p(-30, -12, 4, 2), p(-30, 12, 5, 2));
  for (let i = 0; i < 5; i++) net.observePass(p(-5, -8, 8, 3), p(-5, 8, 6, 3));
  const roster = [
    { team: 0, shirt: 4, x: -30, y: -12, role: 2 },
    { team: 0, shirt: 5, x: -30, y: 12, role: 2 },
    { team: 0, shirt: 8, x: -5, y: -8, role: 3 },
    { team: 0, shirt: 6, x: -5, y: 8, role: 3 },
  ];
  const snap = net.snapshot(8, 0, roster, 'mesh');
  // DEF spotlight: the defender wire draws, the midfield wire does not.
  const defCtx = makeCtx();
  drawPassingNetwork(defCtx.ctx, toScreen, snap, 1, 0, null, null,
    { phase: { def: 1, mid: 0, fwd: 0 } });
  const defMoves = defCtx.calls.filter(([n]) => n === 'moveTo');
  const defA = toScreen(-30, -12);
  const midA = toScreen(-5, -8);
  assert.ok(defMoves.some(([, x, y]) => Math.abs(x - defA[0]) < 1 && Math.abs(y - defA[1]) < 1),
    'defender wire is drawn in the DEF phase');
  assert.ok(!defMoves.some(([, x, y]) => Math.abs(x - midA[0]) < 1 && Math.abs(y - midA[1]) < 1),
    'midfield wire is hidden in the DEF phase');
  // Whole-team spotlight: both wires draw.
  const allCtx = makeCtx();
  drawPassingNetwork(allCtx.ctx, toScreen, snap, 1, 0, null, null,
    { phase: { def: 1, mid: 1, fwd: 1 } });
  const allMoves = allCtx.calls.filter(([n]) => n === 'moveTo');
  assert.ok(allMoves.some(([, x, y]) => Math.abs(x - defA[0]) < 1 && Math.abs(y - defA[1]) < 1));
  assert.ok(allMoves.some(([, x, y]) => Math.abs(x - midA[0]) < 1 && Math.abs(y - midA[1]) < 1));
});

test('unit link strength steps up with pass count', () => {
  const widths = [];
  const mk = () => {
    const { ctx } = makeCtx();
    return new Proxy(ctx, {
      get(target, prop) {
        if (prop === 'lineWidth') return target[prop];
        if (typeof prop === 'string') return (...args) => target[prop](...args);
        return target[prop];
      },
      set(target, prop, value) {
        if (prop === 'lineWidth') widths.push(value);
        target[prop] = value;
        return true;
      },
    });
  };
  const roster = [
    { team: 0, shirt: 4, x: -30, y: -12, role: 2 },
    { team: 0, shirt: 5, x: -28, y: 12, role: 2 },
  ];
  const weak = createPassingNetwork();
  weak.observePass({ x: 0, y: 0, team: 0, shirt: 4, role: 2 }, { x: 10, y: 0, team: 0, shirt: 5, role: 2 });
  const weakSnap = weak.snapshot(8, 0, roster, 'mesh');
  weakSnap.streak = 3;
  widths.length = 0;
  drawPassingNetwork(mk(), toScreen, weakSnap, 1, 0);
  const weakWidth = Math.max(...widths);
  const strong = createPassingNetwork();
  for (let i = 0; i < 25; i++) {
    strong.observePass({ x: 0, y: 0, team: 0, shirt: 4, role: 2 }, { x: 10, y: 0, team: 0, shirt: 5, role: 2 });
  }
  const strongSnap = strong.snapshot(8, 0, roster, 'mesh');
  strongSnap.streak = 3;
  widths.length = 0;
  drawPassingNetwork(mk(), toScreen, strongSnap, 1, 0);
  const strongWidth = Math.max(...widths);
  assert.ok(strongWidth > weakWidth, `${strongWidth} > ${weakWidth}`);
});

test('frequently-used mesh wires glow brighter and thicker', () => {
  const roster = [
    { team: 0, shirt: 4, x: -30, y: -12, role: 2 },
    { team: 0, shirt: 5, x: -28, y: 12, role: 2 },
  ];
  const draw = (passes) => {
    const net = createPassingNetwork();
    for (let i = 0; i < passes; i++) {
      net.observePass({ x: 0, y: 0, team: 0, shirt: 4, role: 2 }, { x: 10, y: 0, team: 0, shirt: 5, role: 2 });
    }
    const { ctx, calls } = makeCtx();
    const widths = [];
    const proxy = new Proxy(ctx, {
      get(target, prop) {
        if (typeof prop === 'string') return (...args) => target[prop](...args);
        return target[prop];
      },
      set(target, prop, value) {
        if (prop === 'lineWidth') widths.push(value);
        target[prop] = value;
        return true;
      },
    });
    drawPassingNetwork(proxy, toScreen, net.snapshot(8, 0, roster, 'mesh'), 1, 0);
    return { lines: calls.filter(([n]) => n === 'lineTo').length, peak: Math.max(...widths) };
  };
  // One pass: a single quiet thread, no glow pass.
  const quiet = draw(1);
  assert.equal(quiet.lines, 1);
  // 25 passes: glow under-stroke + bright core, much thicker.
  const hot = draw(25);
  assert.equal(hot.lines, 2);
  assert.ok(hot.peak > quiet.peak * 2, `${hot.peak} > ${quiet.peak} * 2`);
});

test('network fade paints the base immediately and morphs later changes', () => {
  const fade = createNetworkFade();
  const def = [{ a: '0:4', b: '0:5', n: 5, unit: 'def' }];
  // First frame after possession: painted at full target, not ramped.
  let shown = fade.update(def, 0.2, false, 0);
  assert.equal(shown[0].alpha, 0.56);
  shown = fade.update(def, 0.2, false, 0);
  assert.ok(Math.abs(shown[0].alpha - 0.56) < 1e-9);
  // A wire added after the base is established eases in.
  const add = [...def, { a: '0:6', b: '0:8', n: 0, unit: 'mid' }];
  shown = fade.update(add, 0.05, false, 0);
  const added = shown.find((s) => s.a === '0:6');
  assert.ok(added.alpha > 0 && added.alpha < 0.3);
  // Formation shift removes a wire: it fades out instead of vanishing.
  shown = fade.update([], 0.2, false, 0);
  assert.ok(shown.length >= 1);
  assert.ok(shown.every((s) => s.alpha < 0.56));
  fade.reset();
  assert.equal(fade.update([], 0.2, false, 0).length, 0);
});

test('both variants paint the base web before any pass', () => {
  const net = createPassingNetwork();
  const roster = [
    { team: 0, shirt: 4, x: 0, y: 0, role: 2 },
    { team: 0, shirt: 5, x: 2, y: 8, role: 2 },
  ];
  for (const mode of ['mesh', 'outlet']) {
    const { ctx, calls } = makeCtx();
    const snap = net.snapshot(8, 0, roster, mode);
    assert.equal(snap.streak, 0, mode);
    assert.equal(snap.links.length, 1, mode);
    assert.equal(snap.links[0].n, 0, mode);
    drawPassingNetwork(ctx, toScreen, snap, 1, 0);
    assert.ok(calls.filter(([n]) => n === 'stroke').length > 0,
      `${mode}: baseline thread is drawn at streak 0`);
    const line = calls.find(([n]) => n === 'lineTo');
    assert.ok(line, `${mode}: the pair is on screen`);
  }
});

test('same-position thread strengthens as the pair keeps combining', () => {
  // Link strokes are straight moveTo/lineTo paths; node rings and pulse beads
  // use arcs, so only lineTo paths count as threads.
  const linkStrokes = [];
  const mk = () => {
    const { ctx: inner } = makeCtx();
    let alpha = 1;
    let width = 1;
    let hasLine = false;
    return new Proxy(inner, {
      get(target, prop) {
        if (typeof prop === 'string') {
          return (...args) => {
            if (prop === 'lineTo') hasLine = true;
            if (prop === 'stroke') {
              if (hasLine) linkStrokes.push({ alpha, width });
              alpha = 1;
              width = 1;
              hasLine = false;
            }
            return target[prop](...args);
          };
        }
        return target[prop];
      },
      set(target, prop, value) {
        if (prop === 'globalAlpha') alpha = value;
        if (prop === 'lineWidth') width = value;
        target[prop] = value;
        return true;
      },
    });
  };
  const roster = [
    { team: 0, shirt: 4, x: -30, y: -6, role: 2 },
    { team: 0, shirt: 5, x: -28, y: 8, role: 2 },
  ];
  const baseline = createPassingNetwork();
  linkStrokes.length = 0;
  drawPassingNetwork(mk(), toScreen, baseline.snapshot(8, 0, roster, 'mesh'), 1, 0);
  assert.ok(linkStrokes.length > 0, 'baseline thread is drawn before any pass');
  const basePeak = Math.max(...linkStrokes.map((s) => s.alpha));
  const baseWidth = Math.max(...linkStrokes.map((s) => s.width));
  const busy = createPassingNetwork();
  for (let i = 0; i < 25; i++) {
    busy.observePass({ x: -30, y: -6, team: 0, shirt: 4, role: 2 }, { x: -28, y: 8, team: 0, shirt: 5, role: 2 });
  }
  linkStrokes.length = 0;
  drawPassingNetwork(mk(), toScreen, busy.snapshot(8, 0, roster, 'mesh'), 1, 0);
  const busyPeak = Math.max(...linkStrokes.map((s) => s.alpha));
  const busyWidth = Math.max(...linkStrokes.map((s) => s.width));
  assert.ok(basePeak > 0.01, `baseline thread is visible, got alpha ${basePeak}`);
  assert.ok(busyPeak > basePeak * 2, `25 passes strengthen ${basePeak} → ${busyPeak}`);
  assert.ok(busyWidth > baseWidth, `25 passes thicken ${baseWidth} → ${busyWidth}`);
});

test('non-adjacent cross-band passes neither thicken the spine nor carry a bead', () => {
  const { ctx, calls } = makeCtx();
  const net = createPassingNetwork();
  const p = (x, y, shirt, role) => ({ x, y, team: 0, shirt, role });
  for (let i = 0; i < 6; i++) net.observePass(p(-30, 0, 4, 2), p(-5, 0, 8, 3));
  const roster = [
    { team: 0, shirt: 4, x: -30, y: -6, role: 2 },
    { team: 0, shirt: 5, x: -20, y: 6, role: 2 },
    { team: 0, shirt: 8, x: -5, y: 6, role: 3 },
  ];
  const snap = net.snapshot(8, 0, roster, 'mesh');
  // 4 → 8 is not a consecutive link (5 sits between them), so the six passes
  // add no weight anywhere and the node rings stay at zero.
  assert.equal(snap.links.length, 2);
  assert.ok(snap.links.every((l) => l.n === 0));
  assert.equal(snap.nodes.find((n) => n.shirt === 4).n, 0);
  assert.equal(snap.nodes.find((n) => n.shirt === 8).n, 0);
  drawPassingNetwork(ctx, toScreen, snap, 1, 0, null, { a: '0:4', b: '0:8', progress: 0.5 });
  // The spine connectors draw, but no travelling bead appears on a link that
  // does not exist (node rings are r ≈ 7, the bead core is r = 3).
  assert.ok(calls.some(([n]) => n === 'lineTo'));
  assert.ok(!calls.some(([n, , , r]) => n === 'arc' && Math.abs(r - 3) < 1e-9), 'no bead');
});

test('drawVisionField fills the lit polygon and casts blocker shadows', () => {
  const { ctx, calls } = makeCtx();
  const field = raycastVision(
    { x: 0, y: 0, heading: 0, role: ROLE.MID },
    [{ x: 10, y: 0, radius: 1 }],
    1,
  );
  const fills = () => calls.filter(([n]) => n === 'fill').length;
  const before = fills();
  drawVisionField(ctx, toScreen, field, 1, 8);
  // Sector wash + penumbra + umbra + the angular-falloff wedge buckets.
  const painted = fills() - before;
  assert.ok(painted >= 4, `expected the lit field and shadows, painted ${painted}`);
  assert.ok(painted <= 36, `falloff buckets should stay cheap, painted ${painted}`);
  assert.ok(calls.some(([n]) => n === 'stroke'));
  assert.ok(calls.some(([n]) => n === 'createRadialGradient'));
  // Without shadows only the sector wash and the lit wedges are painted.
  const noShadow = { ...field, shadows: [] };
  const mid = fills();
  drawVisionField(ctx, toScreen, noShadow, 1, 8);
  assert.ok(fills() - mid >= 2);
  assert.ok(fills() - mid < painted);
});

test('drawVisionCone shades the near cone with the role falloff', () => {
  const { ctx, calls } = makeCtx();
  const cone = visionCone(
    { x: 0, y: 0, heading: 0, role: ROLE.FWD },
    [{ x: 10, y: 0, shirt: 9 }],
    [],
    1,
  );
  drawVisionCone(ctx, toScreen, cone, 1);
  // The visible cone is split into brightness buckets, then the blind
  // sector is filled and the sightlines are stroked.
  assert.ok(calls.filter(([n]) => n === 'fill').length >= 3);
  assert.ok(calls.some(([n]) => n === 'lineTo'));
  assert.ok(calls.some(([n]) => n === 'stroke'));
});

test('drawAttackLanes and drawAttackChannels draw live channels', () => {
  const { ctx, calls } = makeCtx();
  drawAttackLanes(ctx, toScreen, [{
    index: 2,
    y0: 0,
    y1: 17,
    centerY: 8.5,
    x0: 0,
    x1: 52.5,
    score: 0.8,
    growth: 1,
    alpha: 1,
    blur: 0,
    pulses: [{ fromX: 10, toX: 30, progress: 0.5 }],
  }], 1);
  assert.ok(calls.some(([n]) => n === 'fillRect'));
  assert.ok(calls.some(([n]) => n === 'createRadialGradient'));
  assert.ok(calls.filter(([n]) => n === 'stroke').length >= 2);
  drawAttackChannels(ctx, toScreen, [{
    from: { x: 20, y: 0 },
    to: { x: 34, y: -4 },
    growth: 1,
    alpha: 1,
    blur: 0,
    score: 0.9,
    curve: 2,
    landing: {
      lane: 1, y0: -17, y1: 0, centerY: -8.5, x0: 0, x1: 52.5, x: 34, y: -4,
    },
  }], 1);
  assert.ok(calls.some(([n]) => n === 'quadraticCurveTo'));
  assert.ok(calls.some(([n]) => n === 'translate'));
  // No-op for empty or invisible input.
  const before = calls.length;
  drawAttackLanes(ctx, toScreen, [], 1);
  drawAttackChannels(ctx, toScreen, [], 1);
  drawAttackLanes(ctx, toScreen, [{
    index: 0, y0: -34, y1: -17, centerY: -25.5, x0: 0, x1: 52.5,
    score: 1, growth: 1, alpha: 0, blur: 0,
  }], 1);
  assert.equal(calls.length, before);
});

test('every vision-cone variant paints without throwing', () => {
  const cone = visionCone(
    { x: 0, y: 0, heading: 0, role: ROLE.MID },
    [{ x: 8, y: 1, shirt: 9 }, { x: -8, y: 0, shirt: 6 }],
    [{ x: 12, y: 0, shirt: 4 }],
    1,
  );
  for (const variant of ['classic', 'soft-wedge', 'spotlight', 'minimal']) {
    const { ctx, calls } = makeCtx();
    drawVisionCone(ctx, toScreen, cone, 1, variant);
    assert.ok(calls.some(([n]) => n === 'fill' || n === 'stroke'), variant);
  }
});

test('every pass-lane variant paints without throwing and corridor names the target', () => {
  const lane = {
    index: 2,
    y0: 0,
    y1: 17,
    centerY: 8.5,
    x0: 0,
    x1: 52.5,
    score: 0.8,
    growth: 1,
    alpha: 1,
    blur: 0,
    target: { x: 30, y: 8.5, shirt: 9, team: 0, p: 0.8 },
    pulses: [{ fromX: 10, toX: 30, progress: 0.5 }],
  };
  for (const variant of ['classic', 'corridor', 'ghost-trail']) {
    const { ctx, calls } = makeCtx();
    drawAttackLanes(ctx, toScreen, [lane], 1, variant);
    assert.ok(calls.some(([n]) => n === 'fill'), variant);
  }
  const { ctx, calls } = makeCtx();
  drawAttackLanes(ctx, toScreen, [lane], 1, 'corridor');
  assert.ok(calls.some(([n, text]) => n === 'fillText' && text === '9'));
  assert.equal(laneTargetHits.length, 1);
  assert.equal(laneTargetHits[0].shirt, 9);
  assert.equal(laneTargetHits[0].team, 0);
});

test('only the best lane gets the chip and glow outline, with no glowing dots', () => {
  const lanes = [0.3, 0.9, 0.5].map((score, i) => ({
    index: i,
    team: 0,
    y0: -34 + i * 17,
    y1: -17 + i * 17,
    centerY: -25.5 + i * 17,
    x0: 0,
    x1: 52.5,
    score,
    growth: 1,
    alpha: 1,
    blur: 0,
    target: { x: 30, y: -25.5 + i * 17, shirt: 7 + i, team: 0, p: 0.8 },
    pulses: [{ fromX: 10, toX: 30, progress: 0.5 }],
  }));
  // Corridor: exactly one target chip — the best lane's.
  drawAttackLanes(makeCtx().ctx, toScreen, lanes, 1, 'corridor', 0);
  assert.equal(laneTargetHits.length, 1);
  assert.equal(laneTargetHits[0].shirt, 8);
  // Classic: exactly one glow outline (two rounded-rect traces: glow + core).
  const second = makeCtx();
  drawAttackLanes(second.ctx, toScreen, lanes, 1, 'classic', 0);
  const rects = second.calls.filter(([n]) => n === 'roundRect');
  assert.equal(rects.length, 2);
});

test('pass pulses and projection beads are never drawn', () => {
  const lane = {
    index: 2, team: 0, y0: 0, y1: 17, centerY: 8.5, x0: 0, x1: 52.5,
    score: 0.8, growth: 1, alpha: 1, blur: 0,
    projected: true, projectedPoint: { x: 20, y: 8.5 },
    pulses: [{ fromX: 10, toX: 30, progress: 0.5 }],
  };
  const { ctx, calls } = makeCtx();
  drawAttackLanes(ctx, toScreen, [lane], 1, 'classic', 0);
  // No pulse beads (r 9 / 3.2) and no projection bead: the only radial
  // gradient left is the lane's soft leading cap.
  const arcs = calls.filter(([n]) => n === 'arc');
  assert.ok(!arcs.some(([, , , r]) => r === 9 || r === 3.2), 'no pulse beads');
  assert.equal(calls.filter(([n]) => n === 'createRadialGradient').length, 1);
  // The projection scan line survives: a dashed line across the band.
  assert.ok(calls.some(([n]) => n === 'setLineDash'));
});

test('a handover crossfades both lanes outlines instead of jumping', () => {
  const lanes = [0.5, 0.5].map((best, i) => ({
    index: i, team: 0, y0: -34 + i * 34, y1: i * 34, centerY: -17 + i * 34,
    x0: 0, x1: 52.5, score: 0.8, growth: 1, alpha: 1, blur: 0, best,
  }));
  const { ctx, calls } = makeCtx();
  drawAttackLanes(ctx, toScreen, lanes, 1, 'classic', 0);
  // Both lanes trace the glow outline mid-handover: 2 × (glow + core).
  assert.equal(calls.filter(([n]) => n === 'roundRect').length, 4);
});

test('lanes paint in the owning team colour', () => {
  const mk = (team) => ({
    index: 2, team, y0: 0, y1: 17, centerY: 8.5, x0: 0, x1: 52.5,
    score: 0.8, growth: 1, alpha: 1, blur: 0,
  });
  const home = makeCtx();
  drawAttackLanes(home.ctx, toScreen, [mk(0)], 1, 'classic', 0);
  const homeStops = home.calls.filter(([n]) => n === 'addColorStop').map(([, , c]) => String(c));
  assert.ok(homeStops.some((c) => c.includes('82,180,245')), `home blue used, got ${homeStops}`);
  assert.ok(!homeStops.some((c) => c.includes('200,97,209')), 'no away pink leaks in');
  const away = makeCtx();
  drawAttackLanes(away.ctx, toScreen, [mk(1)], 1, 'classic', 1);
  const awayStops = away.calls.filter(([n]) => n === 'addColorStop').map(([, , c]) => String(c));
  assert.ok(awayStops.some((c) => c.includes('200,97,209')), `away pink used, got ${awayStops}`);
  assert.ok(!awayStops.some((c) => c.includes('82,180,245')), 'no home blue leaks in');
});

test('every run-channel variant paints without throwing', () => {
  const channel = {
    from: { x: 20, y: 0 },
    to: { x: 34, y: -4 },
    score: 0.7,
    growth: 1,
    alpha: 1,
    blur: 0,
    curve: 2,
    landing: { x0: 30, x1: 36, y0: -6, y1: -2 },
  };
  for (const variant of ['classic', 'arrows', 'lanes', 'heat-landing', 'ghosts', 'minimal']) {
    const { ctx, calls } = makeCtx();
    drawAttackChannels(ctx, toScreen, [channel], 1, variant);
    assert.ok(calls.some(([n]) => n === 'stroke'), variant);
  }
});

test('run channels burn the best bright and the next one dimmer', () => {
  const channel = (score, y) => ({
    from: { x: 20, y },
    to: { x: 34, y: y - 4 },
    player: { team: 0, shirt: 9, x: 20, y },
    score,
    growth: 1,
    alpha: 1,
    blur: 0,
    curve: 2,
    landing: null,
  });
  const alphas = [];
  const { ctx } = makeCtx();
  const proxy = new Proxy(ctx, {
    set(target, prop, value) {
      if (prop === 'globalAlpha') alphas.push(Number(value));
      target[prop] = value;
      return true;
    },
  });
  drawAttackChannels(proxy, toScreen, [channel(0.9, 0), channel(0.4, 10)], 1, 'arrows', 0);
  // The arrows skin paints four alpha passes per run (glow, shaft, head,
  // anchor); the first group is the best run, the second the next one.
  const bestPeak = Math.max(...alphas.slice(0, 4));
  const secondPeak = Math.max(...alphas.slice(4, 8));
  assert.ok(bestPeak > 0.5, `best channel is bright, got ${alphas}`);
  assert.ok(secondPeak < 0.35, `second channel is dimmer, got ${alphas}`);
  assert.ok(bestPeak > secondPeak * 2, `best ${bestPeak} > 2x second ${secondPeak}`);
});

test('team arrows paint in the runner colour with no landing wash', () => {
  const channel = {
    from: { x: 20, y: 0 },
    to: { x: 34, y: -4 },
    player: { team: 1, shirt: 9, x: 20, y: 0 },
    score: 0.7,
    growth: 1,
    alpha: 1,
    blur: 0,
    curve: 2,
    landing: { lane: 1, x0: 0, x1: 52.5, y0: -17, y1: 0 },
  };
  const { ctx, calls } = makeCtx();
  const strokes = [];
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'strokeStyle' || prop === 'fillStyle') return target[prop];
      if (typeof prop === 'string') return (...args) => target[prop](...args);
      return target[prop];
    },
    set(target, prop, value) {
      if (prop === 'strokeStyle' || prop === 'fillStyle') strokes.push(String(value));
      target[prop] = value;
      return true;
    },
  });
  drawAttackChannels(proxy, toScreen, [channel], 1, 'arrows', 1);
  assert.ok(calls.some(([n]) => n === 'quadraticCurveTo'), 'shaft drawn');
  assert.ok(strokes.some((s) => s.includes('200,97,209')), `away pink used, got ${strokes}`);
  // No landing wash: the simple arrow skips the ellipse, the gold core and the ring.
  assert.ok(!calls.some(([n]) => n === 'translate'), 'no landing wash');
});

test('run-space highlight marks the best landing band in the team colour', () => {
  const channels = [
    {
      from: { x: 20, y: -20 }, to: { x: 34, y: -22 }, score: 0.4, growth: 1, alpha: 1,
      landing: { lane: 0, x0: 0, x1: 52.5, y0: -34, y1: -17 },
    },
    {
      from: { x: 20, y: 5 }, to: { x: 34, y: 6 }, score: 0.85, growth: 1, alpha: 1,
      landing: { lane: 2, x0: 0, x1: 52.5, y0: 0, y1: 17 },
    },
  ];
  const { ctx, calls } = makeCtx();
  assert.equal(drawRunSpaceLane(ctx, toScreen, channels, 1, 1), 2);
  // Two corridors: each traces a glow outline + bright core and paints an
  // area wash. The best is bright, the next dimmer.
  assert.equal(calls.filter(([n]) => n === 'roundRect').length, 4);
  assert.equal(calls.filter(([n]) => n === 'fillRect').length, 2);
  const stops = calls.filter(([n]) => n === 'addColorStop').map(([, , c]) => String(c));
  assert.ok(stops.some((c) => c.includes('200,97,209')), `away pink used, got ${stops}`);
  // Nothing landable: nothing drawn.
  const empty = makeCtx();
  assert.equal(drawRunSpaceLane(empty.ctx, toScreen, [{ score: 0.9, alpha: 1, landing: null }], 1, 0), null);
  assert.equal(drawRunSpaceLane(empty.ctx, toScreen, [], 1, 0), null);
});

test('run lanes span the full channel, best bright and second dimmer', () => {
  const channel = (score, lane, y0, y1) => ({
    from: { x: 20, y: y0 + 5 },
    to: { x: 48, y: y1 - 5 },
    player: { team: 0, shirt: 9 },
    score,
    growth: 1,
    alpha: 1,
    landing: { lane, x0: 0, x1: 52.5, y0, y1 },
  });
  const { ctx, calls } = makeCtx();
  const washes = [];
  let alpha = 1;
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'fillRect') {
        return (...args) => {
          washes.push({ alpha, args });
          return target.fillRect(...args);
        };
      }
      if (typeof prop === 'string' && prop !== 'canvas') {
        return (...args) => target[prop](...args);
      }
      return target[prop];
    },
    set(target, prop, value) {
      if (prop === 'globalAlpha') alpha = Number(value);
      target[prop] = value;
      return true;
    },
  });
  // Draw the second first: ranking, not array order, must decide brightness.
  assert.equal(drawRunSpaceLane(proxy, toScreen, [
    channel(0.4, 0, -34, -17),
    channel(0.9, 2, 0, 17),
  ], 1, 0), 2);
  assert.equal(calls.filter(([n]) => n === 'fillRect').length, 2);
  const [goalX] = toScreen(52.5, 0);
  for (const wash of washes) {
    const [x, , w] = wash.args;
    assert.ok(Math.abs((x + w) - goalX) < 1e-6,
      `the original lane runs to goal (${goalX}), got ${x + w}`);
  }
  assert.equal(washes[0].alpha, 1, 'best run lane burns');
  assert.equal(washes[1].alpha, 0.46, 'second run lane is dimmer');
  // Two runners in one band share one lane rather than stacking washes.
  const same = makeCtx();
  drawRunSpaceLane(same.ctx, toScreen, [
    channel(0.9, 2, 0, 17),
    channel(0.8, 2, 0, 17),
  ], 1, 0);
  assert.equal(same.calls.filter(([n]) => n === 'fillRect').length, 1);
});

test('dribble zone dashes the triangle and marks every vertex in the zone team colour', () => {
  const zone = {
    a: { x: 20, y: 0 }, d1: { x: 30, y: -8 }, d2: { x: 32, y: 6 }, alpha: 1, team: 1,
  };
  const { ctx, calls } = makeCtx();
  const styles = [];
  const alphas = [];
  const proxy = new Proxy(ctx, {
    set(target, prop, value) {
      if (prop === 'strokeStyle' || prop === 'fillStyle') styles.push(String(value));
      if (prop === 'globalAlpha') alphas.push(Number(value));
      target[prop] = value;
      return true;
    },
  });
  // The zone's own team wins over the stale possession argument.
  drawDribbleZone(proxy, toScreen, zone, 1, 0);
  assert.ok(calls.some(([n]) => n === 'fill'), 'area filled');
  assert.ok(styles.some((s) => s.includes('200,97,209')), `away pink used, got ${styles}`);
  assert.ok(!styles.some((s) => s.includes('82,180,245')), 'argument colour ignored');
  // Glow + core strokes, both dashed; the dash is cleared for the markers.
  const dashes = calls.filter(([n, d]) => n === 'setLineDash' && Array.isArray(d));
  assert.ok(dashes.filter(([, d]) => d[0] === 6 && d[1] === 5).length >= 2,
    `dashed glow and core, got ${JSON.stringify(dashes)}`);
  assert.ok(dashes.some(([, d]) => d.length === 0), 'dash reset before vertex markers');
  // The dashed outline is context, not a pitch marking: glow <= 0.3, core <= 0.55.
  assert.ok(alphas.includes(0.3) && alphas.includes(0.52),
    `dim dashed outline, got ${JSON.stringify(alphas)}`);
  assert.ok(!alphas.some((v) => v >= 0.7 && v <= 0.95 && v !== 0.85), 'no bright dashed outline');
  // The wash starts at the carrier's vertex and fades toward the defender base.
  const wash = calls.find(([n]) => n === 'createLinearGradient');
  assert.ok(wash, 'carrier-anchored fill gradient');
  const [ax, ay] = toScreen(zone.a.x, zone.a.y);
  assert.ok(Math.abs(wash[1] - ax) < 1e-6 && Math.abs(wash[2] - ay) < 1e-6,
    `gradient originates at the carrier, got ${wash.slice(1, 3)}`);
  // Three rings plus three inner dots.
  assert.equal(calls.filter(([n]) => n === 'arc').length, 6, 'three vertex markers');
  assert.equal(calls.filter(([n]) => n === 'fill').length, 7, 'area plus markers');
  assert.ok(calls.filter(([n]) => n === 'stroke').length >= 5, 'outline plus marker rings');
  // No zone team: the argument still colours the triangle.
  const fallback = makeCtx();
  const fallbackStyles = [];
  const fallbackProxy = new Proxy(fallback.ctx, {
    set(target, prop, value) {
      if (prop === 'fillStyle') fallbackStyles.push(String(value));
      target[prop] = value;
      return true;
    },
  });
  drawDribbleZone(fallbackProxy, toScreen, { ...zone, team: undefined }, 1, 0);
  assert.ok(fallbackStyles.some((s) => s.includes('82,180,245')), 'home blue fallback');
  // Degenerate input draws nothing.
  const empty = makeCtx();
  const before = empty.calls.length;
  drawDribbleZone(empty.ctx, toScreen, null, 1, 0);
  drawDribbleZone(empty.ctx, toScreen, { ...zone, alpha: 0 }, 1, 0);
  assert.equal(empty.calls.length, before);
});

test('dribble vertices keep each player team primary colour', () => {
  const zone = {
    a: { x: 20, y: 0, team: 1, shirt: 9 },
    d1: { x: 30, y: -8, team: 0, shirt: 4 },
    d2: { x: 32, y: 6, team: 0, shirt: 5 },
    alpha: 1,
    team: 1,
  };
  const { ctx, calls } = makeCtx();
  const styles = [];
  const proxy = new Proxy(ctx, {
    set(target, prop, value) {
      if (prop === 'strokeStyle' || prop === 'fillStyle') styles.push(String(value));
      target[prop] = value;
      return true;
    },
  });
  drawDribbleZone(proxy, toScreen, zone, 1, 0);
  // Attacker (away) pink; both defenders (home) blue. Both colours must be
  // present at the vertices and in the inter-team edge gradients.
  assert.ok(styles.some((s) => s.includes('200,97,209')), `attacker pink, got ${styles}`);
  assert.ok(styles.some((s) => s.includes('82,180,245')), `defender blue, got ${styles}`);
  const stops = calls.filter(([n]) => n === 'addColorStop').map(([, , c]) => String(c));
  assert.ok(stops.some((c) => c.includes('200,97,209')), `pink edge/wash stop, got ${stops}`);
  assert.ok(stops.some((c) => c.includes('82,180,245')), `blue edge/wash stop, got ${stops}`);
});

test('hexbin heatmap paints and caches its offscreen canvas', () => {
  const heat = createHeatmap({ cols: 21, rows: 14 });
  heat.sample([{ x: 0, y: 0 }, { x: 10, y: 5 }]);
  const { ctx, calls } = makeCtx();
  drawHeatmap(ctx, { x: 60, y: 40, w: 900, h: 580 }, heat, 0, 1, 'hexbin');
  assert.ok(calls.some(([n]) => n === 'drawImage'));
});

test('minimal analysis drops the threat label but keeps the carrier ring', () => {
  const players = [
    { x: 0, y: 0, team: 0, role: ROLE.FWD, shirt: 9 },
    { x: 4, y: 3, team: 0, role: ROLE.FWD, shirt: 11 },
    { x: -3, y: 4, team: 0, role: ROLE.MID, shirt: 8 },
    { x: 30, y: 0, team: 1, role: ROLE.DEF, shirt: 4 },
  ];
  const ball = { x: 0.5, y: 0.2 };
  const { ctx, calls } = makeCtx();
  drawAnalysis(ctx, toScreen, players, 0, 1, ball, 0, { links: false }, 'minimal');
  assert.ok(calls.some(([name]) => name === 'arc'));
  assert.ok(!calls.some(([name, text]) => name === 'fillText' && text === 'THREAT'));
});

test('frozen-frame ghosts draw bodies, shirts and a dashed ball', () => {
  const { ctx, calls } = makeCtx();
  drawFrozenFrame(ctx, toScreen, {
    players: [
      { x: 0, y: 0, team: 0, shirt: 9 },
      { x: 10, y: 5, team: 1, shirt: 4 },
    ],
    ball: { x: 2, y: 1 },
    lanes: [{ x0: 0, x1: 52.5, y0: 0, y1: 17, centerY: 8.5 }],
    vision: { apex: { x: 0, y: 0 }, conePoints: [
      { x: 0, y: 0 }, { x: 10, y: -5 }, { x: 10, y: 5 }, { x: 0, y: 0 },
    ] },
  }, 1);
  assert.ok(calls.some(([n]) => n === 'arc'));
  assert.ok(calls.some(([n, text]) => n === 'fillText' && text === '9'));
  assert.ok(calls.some(([n]) => n === 'setLineDash'));
  assert.ok(calls.filter(([n]) => n === 'fill').length >= 2);
  assert.ok(calls.some(([n]) => n === 'stroke'));
});

test('frozen frame draws previous-possession ghosts underneath', () => {
  const { ctx, calls } = makeCtx();
  drawFrozenFrame(ctx, toScreen, {
    players: [{ x: 0, y: 0, team: 0, shirt: 9 }],
    ball: { x: 0, y: 0 },
    previous: {
      players: [{ x: 10, y: 0, team: 1, shirt: 4 }, { x: -10, y: 0, team: 1, shirt: 5 }],
      ball: { x: 10, y: 0 },
    },
  }, 1);
  // Two previous bodies + one current body, each an arc.
  assert.ok(calls.filter(([n]) => n === 'arc').length >= 3);
});

function shapeSide(team, cx, halfW, halfD) {
  const xs = [-halfW, -halfW / 2, halfW / 2, halfW];
  const ys = [-halfD, -halfD / 2, halfD / 2, halfD];
  const out = [];
  let shirt = 2;
  for (const x of xs) {
    for (const y of [ys[0], ys[3]]) out.push({ x: cx + x, y, team, shirt: shirt++, role: ROLE.DEF });
  }
  while (out.length < 10) out.push({ x: cx + (out.length - 8), y: halfD / 2, team, shirt: shirt++, role: ROLE.MID });
  return out;
}

test('the intercept field raster and arrival tags are drawn', () => {
  const { ctx, calls } = makeCtx();
  const players = [
    ...shapeSide(0, -4, 14, 8),
    ...shapeSide(1, 14, 14, 8),
  ];
  const field = computeInterceptField(players, { x: 0, y: 0 }, { vx: 3, vy: 1 }, {
    possessionTeam: -1,
  });
  drawInterceptField(ctx, { x: 60, y: 40, w: 900, h: 580 }, field, 1, { toScreen, players });
  const drawn = calls.find(([n]) => n === 'drawImage');
  assert.ok(drawn, 'control raster composited onto the pitch');
  assert.deepEqual(drawn.slice(2), [60, 40, 900, 580]);
  const tags = calls.filter(([n]) => n === 'fillText').map(([, text]) => text);
  assert.ok(tags.some((text) => /^\d+\.\d+s$/.test(text)), `no arrival tag: ${tags}`);
});

test('team shapes fill and stroke with blue/pink gradients and area labels', () => {
  const { ctx, calls } = makeCtx();
  const players = [
    ...shapeSide(0, 0, 20, 10),
    ...shapeSide(1, 30, 12, 7),
  ];
  const shapes = [teamShapeGeometry(players, 0), teamShapeGeometry(players, 1)]
    .filter(Boolean)
    .map((shape) => ({ ...shape, pulse: 0.8 }));
  drawTeamShapes(ctx, toScreen, shapes, 1);
  assert.ok(calls.some(([n]) => n === 'createRadialGradient'), 'radial fill gradient');
  assert.ok(calls.some(([n]) => n === 'createLinearGradient'), 'outline gradient');
  const labels = calls.filter(([n]) => n === 'fillText').map(([, text]) => text);
  assert.equal(labels.filter((text) => /m²$/.test(text)).length, 2);
  const stops = calls.filter(([n]) => n === 'addColorStop');
  assert.ok(stops.some(([, , color]) => color.includes('82,180,245')), 'home blue stop');
  assert.ok(stops.some(([, , color]) => color.includes('200,97,209')), 'away pink stop');
  assert.ok(calls.some(([n]) => n === 'stroke'));
});

test('the attacking hull ghosts behind the defending block', () => {
  const { ctx, calls } = makeCtx();
  const players = [
    ...shapeSide(0, -10, 18, 9),
    ...shapeSide(1, 20, 16, 8),
  ];
  const shapes = [
    { ...teamShapeGeometry(players, 0), emphasis: 1 },
    { ...teamShapeGeometry(players, 1), emphasis: 0.32 },
  ];
  drawTeamShapes(ctx, toScreen, shapes, 1);
  const alphaOf = (rgb) => calls
    .filter(([n, , color]) => n === 'addColorStop' && String(color).includes(rgb))
    .map(([, , color]) => Number(String(color).match(/,([\d.]+)\)$/)?.[1] ?? 0));
  const homeMax = Math.max(...alphaOf('82,180,245'));
  const awayMax = Math.max(...alphaOf('200,97,209'));
  assert.ok(homeMax > awayMax * 2, `defender ${homeMax} must dominate ghost ${awayMax}`);
});
