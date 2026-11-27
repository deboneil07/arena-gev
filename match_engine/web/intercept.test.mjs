import test from 'node:test';
import assert from 'node:assert/strict';

import { PITCH, ROLE } from './analysis.js';
import {
  INTERCEPT,
  ballArrivalTime,
  computeInterceptField,
  interceptBoundarySegments,
  interceptTrigger,
  playerArrivalTime,
} from './intercept.js';

function player(x, y, team = 0, shirt = 2, extra = {}) {
  return { x, y, team, shirt, role: ROLE.MID, vx: 0, vy: 0, ...extra };
}

function squad(team, xs, y = 0) {
  return xs.map((x, i) => player(x, y, team, i + 2));
}

test('a player running at the target arrives sooner than one running away', () => {
  const target = { x: 10, y: 0 };
  const at = playerArrivalTime(player(0, 0, 0, 2, { vx: 8 }), target);
  const away = playerArrivalTime(player(0, 0, 0, 2, { vx: -8 }), target);
  const still = playerArrivalTime(player(0, 0, 0, 2), target);
  assert.ok(at < still, 'closing velocity must help');
  assert.ok(away > still, 'running away must pay a turn penalty');
});

test('a rolling ball reaches a point ahead of it faster than one off its path', () => {
  const ball = { x: 0, y: 0 };
  const ahead = ballArrivalTime(ball, 10, 0, { x: 10, y: 0 });
  const lateral = ballArrivalTime(ball, 10, 0, { x: 10, y: 20 });
  const behind = ballArrivalTime(ball, 10, 0, { x: -20, y: 0 });
  assert.ok(Number.isFinite(ahead));
  assert.ok(ahead < lateral, 'the lateral smear costs time');
  assert.ok(Number.isFinite(behind), 'the fallback keeps the field finite');
  assert.ok(behind > ahead, 'a point behind the ball is less reachable');
});

test('a loose midfield ball fades the control field in', () => {
  const players = [
    ...squad(0, [-9, -5, 5, 9]),
    ...squad(1, [12, 16, 20, 24]),
  ];
  const field = computeInterceptField(players, { x: 0, y: 0 }, { vx: 3, vy: 1 }, {
    possessionTeam: -1,
    setPiece: false,
  });
  assert.equal(field.cols, Math.ceil((PITCH.halfLength * 2) / INTERCEPT.cell));
  assert.equal(field.rows, Math.ceil((PITCH.halfWidth * 2) / INTERCEPT.cell));
  assert.equal(field.triggerReason, 'loose');
  assert.ok(field.loose > 0.5);
  assert.ok(field.trigger > 0.5);
  assert.ok(field.home.length === field.cols * field.rows);
  assert.ok(field.home.some((v) => v > 0.05), 'home must own part of the field');
  assert.ok(field.away.some((v) => v > 0.05), 'away must own part of the field');
});

test('the deeper side owns the cells around a loose ball', () => {
  const players = [
    player(6, 0, 0, 2, { role: ROLE.MID }),
    player(-30, 20, 1, 3, { role: ROLE.MID }),
  ];
  const field = computeInterceptField(players, { x: 0, y: 0 }, { vx: 0, vy: 0 }, {
    possessionTeam: -1,
  });
  const gx = Math.floor(field.cols / 2);
  const gy = Math.floor(field.rows / 2);
  const i = gy * field.cols + gx;
  assert.ok(field.home[i] > field.away[i], 'home is closer to the centre cell');
  assert.equal(field.leader, 0);
});

test('midfield loose-ball detection does not fire in the final third', () => {
  const players = [...squad(0, [30, 34, 38, 42]), ...squad(1, [36, 40, 44, 48])];
  const deep = interceptTrigger(players, { x: 45, y: 0 }, 3, 0, { possessionTeam: -1 });
  assert.equal(deep.reason, 'idle');
  assert.ok(deep.trigger < 0.12);
});

test('three pushed-up pressers around the ball trigger a high press', () => {
  const players = [
    ...squad(0, [-14, -8, -2, 6]),
    ...squad(1, [-12, -10, -8, -6]),
  ];
  const press = interceptTrigger(players, { x: -10, y: 0 }, 2, 0, { possessionTeam: 0 });
  assert.equal(press.reason, 'press');
  assert.ok(press.press > 0.3);
  assert.ok(press.trigger >= press.press);
});

test('the control boundary traces the contested line and respects the strength floor', () => {
  const players = [
    player(10, 0, 0, 2),
    player(-10, 0, 1, 3),
  ];
  const field = computeInterceptField(players, { x: 0, y: 0 }, { vx: 3, vy: 0 }, {
    possessionTeam: -1,
  });
  assert.ok(field.boundary.length > 0, 'a contested pitch has a boundary');
  let minX = Infinity;
  let maxX = -Infinity;
  for (const [x0, , x1] of field.boundary) {
    minX = Math.min(minX, x0, x1);
    maxX = Math.max(maxX, x0, x1);
  }
  assert.ok(minX > -PITCH.halfLength && maxX < PITCH.halfLength);
  assert.equal(interceptBoundarySegments(field, { minStrength: 10 }).length, 0);
});

test('the WebGL surface declines cleanly without a DOM', async () => {
  const { createInterceptGL } = await import('./interceptGL.js');
  assert.equal(createInterceptGL(), null);
});

test('ball arrival stays continuous past the rolling stop point', () => {
  const ball = { x: 0, y: 0 };
  const stop = (3 * 3) / (2 * INTERCEPT.decel);
  // Micro-check: no cliff exactly at the stop (the old cutoff jumped ~1 s).
  const inner = ballArrivalTime(ball, 3, 0, { x: stop - 0.001, y: 0 });
  const outer = ballArrivalTime(ball, 3, 0, { x: stop + 0.001, y: 0 });
  assert.ok(Math.abs(outer - inner) < 0.05, `cliff ${inner} → ${outer}`);
  // The reachability estimate keeps growing past the stop, never snapping back.
  const atStop = ballArrivalTime(ball, 3, 0, { x: stop, y: 0 });
  const pastStop = ballArrivalTime(ball, 3, 0, { x: stop + 1.1, y: 0 });
  assert.ok(pastStop > atStop && pastStop - atStop < 0.3);
  // Same behind the ball: no step where the segment used to end.
  const backInner = ballArrivalTime(ball, 3, 0, { x: -0.995, y: 0 });
  const backOuter = ballArrivalTime(ball, 3, 0, { x: -1.005, y: 0 });
  assert.ok(Math.abs(backOuter - backInner) < 0.05);
});

test('grid:false returns the summary without the raster', () => {
  const players = [
    ...squad(0, [-9, -5, 5, 9]),
    ...squad(1, [12, 16, 20, 24]),
  ];
  const field = computeInterceptField(players, { x: 0, y: 0 }, { vx: 3, vy: 1 }, {
    possessionTeam: -1,
    grid: false,
  });
  assert.equal(field.home.length, 0);
  assert.equal(field.away.length, 0);
  assert.equal(field.boundary.length, 0);
  assert.ok(Number.isFinite(field.homeTime));
  assert.ok(field.interceptors.length > 0);
  assert.ok(field.trigger > 0.5);
});
