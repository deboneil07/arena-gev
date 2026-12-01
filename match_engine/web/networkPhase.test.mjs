import test from 'node:test';
import assert from 'node:assert/strict';
import { createNetworkPhase, NETWORK_PHASE_ORDER } from './networkPhase.js';

function runFor(phase, seconds, dt = 0.05, possession = 0, display = 0) {
  let out = null;
  for (let t = 0; t < seconds; t += dt) out = phase.update(dt, possession, display);
  return out;
}

test('network phases cycle DEF → MID → FWD → all → DEF', () => {
  assert.deepEqual([...NETWORK_PHASE_ORDER], ['def', 'mid', 'fwd', 'all']);
  const phase = createNetworkPhase();
  assert.equal(phase.update(0.1, 0, 0).phase, 'def');
  assert.equal(runFor(phase, 3.8).phase, 'mid');
  assert.equal(runFor(phase, 3.8).phase, 'fwd');
  assert.equal(runFor(phase, 3.8).phase, 'all');
  assert.equal(runFor(phase, 3.8).phase, 'def');
});

test('each phase holds solo, then crossfades into the next', () => {
  const phase = createNetworkPhase({ hold: 2.2, fade: 0.7 });
  const held = runFor(phase, 1.0);
  assert.deepEqual(held.weights, { def: 1, mid: 0, fwd: 0 });
  assert.equal(held.next, null);
  // Halfway through the crossfade both units are partially lit.
  const mid = runFor(phase, 1.55);
  assert.equal(mid.phase, 'def');
  assert.equal(mid.next, 'mid');
  assert.ok(mid.weights.def > 0.3 && mid.weights.def < 0.7);
  assert.ok(mid.weights.mid > 0.3 && mid.weights.mid < 0.7);
  assert.equal(mid.weights.fwd, 0);
  const settled = runFor(phase, 0.5);
  assert.deepEqual(settled.weights, { def: 0, mid: 1, fwd: 0 });
});

test('the whole-team phase lights every unit web at once', () => {
  const phase = createNetworkPhase();
  const all = runFor(phase, 3.8 * 3 + 1.0);
  assert.equal(all.phase, 'all');
  assert.deepEqual(all.weights, { def: 1, mid: 1, fwd: 1 });
});

test('possession loss darkens the loop and restarts it from DEF', () => {
  const phase = createNetworkPhase();
  runFor(phase, 5.0);
  const lost = phase.update(0.1, 1, 0);
  assert.equal(lost.active, false);
  assert.deepEqual(lost.weights, { def: 0, mid: 0, fwd: 0 });
  assert.equal(lost.alpha, 0);
  const regained = phase.update(0.1, 0, 0);
  assert.equal(regained.active, true);
  assert.equal(regained.phase, 'def');
});

test('a possession switch restarts the loop immediately for the new team', () => {
  const phase = createNetworkPhase();
  runFor(phase, 5.0, 0.05, 0, 0);
  const switched = phase.update(0.1, 1, 1);
  assert.equal(switched.active, true);
  assert.equal(switched.phase, 'def');
  assert.deepEqual(switched.weights, { def: 1, mid: 0, fwd: 0 });
  // No ramp-in: the base web is already at full strength on that frame.
  assert.equal(switched.alpha, 1);
});

test('no possession means no network', () => {
  const phase = createNetworkPhase();
  const out = phase.update(0.1, -1, 0);
  assert.equal(out.active, false);
  assert.equal(out.alpha, 0);
});

test('the loop ramps in on regained possession', () => {
  const phase = createNetworkPhase({ enter: 0.4 });
  const first = phase.update(0.05, 0, 0);
  assert.ok(first.alpha > 0 && first.alpha < 1);
  const settled = runFor(phase, 1.0);
  assert.equal(settled.alpha, 1);
});

test('reset returns the loop to an instantly lit DEF phase', () => {
  const phase = createNetworkPhase();
  runFor(phase, 5.0);
  phase.reset();
  const out = phase.update(0.1, 0, 0);
  assert.equal(out.phase, 'def');
  assert.deepEqual(out.weights, { def: 1, mid: 0, fwd: 0 });
  assert.equal(out.alpha, 1);
});
