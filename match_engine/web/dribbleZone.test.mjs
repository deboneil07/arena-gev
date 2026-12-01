import test from 'node:test';
import assert from 'node:assert/strict';
import { DRIBBLE_ZONE, createDribbleZoneTracker, dribbleZoneGeometry } from './dribbleZone.js';

const HOME = 0;
const AWAY = 1;

function attack() {
  // Home carrier past halfway, three away defenders ahead of him.
  return {
    players: [
      { x: 20, y: 0, team: HOME, shirt: 9 },
      { x: 0, y: -10, team: HOME, shirt: 8 },
      { x: 30, y: -8, team: AWAY, shirt: 4 },
      { x: 32, y: 6, team: AWAY, shirt: 5 },
      { x: 28, y: 1, team: AWAY, shirt: 6 },
    ],
    ball: { x: 20.5, y: 0.3 },
  };
}

function run(tracker, n, dt, computed, players) {
  let out = null;
  for (let i = 0; i < n; i++) out = tracker.update(dt, computed, players);
  return out;
}

test('dribble zone triangles the carrier with the widest defender pair', () => {
  const { players, ball } = attack();
  const zone = dribbleZoneGeometry(players, ball, HOME, 1);
  assert.ok(zone);
  assert.deepEqual([zone.a.x, zone.a.y], [20, 0]);
  // Widest pair is 4–5 (14 m apart), not the nearer shirt 6.
  const pair = [`${zone.d1.team}:${zone.d1.shirt}`, `${zone.d2.team}:${zone.d2.shirt}`].sort();
  assert.deepEqual(pair, ['1:4', '1:5']);
  assert.ok(zone.gap >= DRIBBLE_ZONE.minGap);
  assert.ok(zone.area >= DRIBBLE_ZONE.minArea);
});

test('dribble zone uses the relaxed carrier radius', () => {
  const { players } = attack();
  // A dribbler pushes the ball ahead: 5.5 m still identifies him.
  assert.ok(dribbleZoneGeometry(players, { x: 25.5, y: 0 }, HOME, 1));
  assert.equal(dribbleZoneGeometry(players, { x: 26.5, y: 0 }, HOME, 1), null);
});

test('dribble zone shows only on the attacking half', () => {
  const { players, ball } = attack();
  const deep = players.map((p) => (p.shirt === 9 ? { ...p, x: -10 } : p));
  assert.equal(dribbleZoneGeometry(deep, { x: -9.5, y: 0 }, HOME, 1), null);
  assert.equal(dribbleZoneGeometry(players, { x: -40, y: 0 }, HOME, 1), null);
});

test('dribble zone needs a carrier and two drawable defenders', () => {
  const { players } = attack();
  assert.equal(dribbleZoneGeometry(players, null, HOME, 1), null);
  assert.equal(dribbleZoneGeometry([], { x: 20, y: 0 }, HOME, 1), null);
  // One defender only: no triangle.
  const solo = players.filter((p) => p.shirt !== 5 && p.shirt !== 6);
  assert.equal(dribbleZoneGeometry(solo, { x: 20.5, y: 0.3 }, HOME, 1), null);
  // Defenders shoulder to shoulder: gap too narrow.
  const tight = [
    { x: 20, y: 0, team: HOME, shirt: 9 },
    { x: 30, y: 0, team: AWAY, shirt: 4 },
    { x: 31, y: 0.5, team: AWAY, shirt: 5 },
  ];
  assert.equal(dribbleZoneGeometry(tight, { x: 20.5, y: 0 }, HOME, 1), null);
});

test('dribble zone counts a defender closing from behind', () => {
  const base = [
    { x: 20, y: 0, team: HOME, shirt: 9 },
    { x: 30, y: -8, team: AWAY, shirt: 4 },
  ];
  const ball = { x: 20.5, y: 0.3 };
  // Too far behind the carrier and not moving: not a candidate.
  const staticBehind = [...base, { x: 14, y: 8, team: AWAY, shirt: 5 }];
  assert.equal(dribbleZoneGeometry(staticBehind, ball, HOME, 1), null);
  // Same defender closing at 1.8 m/s toward the carrier joins the triangle.
  const closing = [...base, { x: 14, y: 8, team: AWAY, shirt: 5, vx: 3, vy: 0 }];
  const zone = dribbleZoneGeometry(closing, ball, HOME, 1);
  assert.ok(zone);
  const pair = [`${zone.d1.team}:${zone.d1.shirt}`, `${zone.d2.team}:${zone.d2.shirt}`].sort();
  assert.deepEqual(pair, ['1:4', '1:5']);
});

test('dribble zone mirrors for the away team', () => {
  const players = [
    { x: -20, y: 0, team: AWAY, shirt: 9 },
    { x: -30, y: -8, team: HOME, shirt: 4 },
    { x: -32, y: 6, team: HOME, shirt: 5 },
  ];
  const zone = dribbleZoneGeometry(players, { x: -20.5, y: 0.3 }, AWAY, -1);
  assert.ok(zone);
  assert.equal(zone.a.team, AWAY);
  // Same carrier in world terms is behind the ball for the wrong direction.
  assert.equal(dribbleZoneGeometry(players, { x: -20.5, y: 0.3 }, AWAY, 1), null);
});

test('tracker snaps vertices to live bodies without easing', () => {
  const tracker = createDribbleZoneTracker();
  const { players, ball } = attack();
  const computed = dribbleZoneGeometry(players, ball, HOME, 1);
  let out = tracker.update(0.05, computed, players);
  assert.ok(out.alpha > 0 && out.alpha < 1);
  out = run(tracker, 30, 0.1, computed, players);
  assert.ok(out.alpha > 0.99);
  assert.equal(out.team, HOME);
  assert.deepEqual([out.a.x, out.a.y], [20, 0]);
  // Bodies move: the shown vertices snap exactly to the new positions.
  const moved = players.map((p) => (p.shirt === 4 ? { ...p, x: 36 } : p));
  const next = dribbleZoneGeometry(moved, ball, HOME, 1);
  const snapped = tracker.update(0.05, next, moved);
  assert.equal(snapped.d1.x, 36);
  assert.equal(snapped.d1.y, -8);
});

test('tracker holds its pair until a clearly wider gap appears', () => {
  const tracker = createDribbleZoneTracker({ switchMargin: 0.15 });
  const { players, ball } = attack();
  const first = dribbleZoneGeometry(players, ball, HOME, 1);
  run(tracker, 20, 0.1, first, players);
  // A marginally wider pair must not steal the triangle.
  const close = players.map((p) => (p.shirt === 6 ? { ...p, y: 7 } : p));
  const challenged = dribbleZoneGeometry(close, ball, HOME, 1);
  assert.ok(challenged.gap > first.gap);
  assert.ok(challenged.gap < first.gap * 1.15);
  const held = tracker.update(0.1, challenged, close);
  assert.equal(held.d2.y, 6, 'held pair kept');
  // A much wider gap takes over.
  const wide = players.map((p) => (p.shirt === 6 ? { ...p, y: 14 } : p));
  const takeover = dribbleZoneGeometry(wide, ball, HOME, 1);
  const out = tracker.update(0.1, takeover, wide);
  assert.equal(out.d2.y, 14, 'wider pair takes over');
});

test('tracker fades out slowly and keeps following the held bodies', () => {
  const tracker = createDribbleZoneTracker();
  const { players, ball } = attack();
  const computed = dribbleZoneGeometry(players, ball, HOME, 1);
  run(tracker, 30, 0.1, computed, players);
  const moved = players.map((p) => ({ ...p, x: p.x + 1, y: p.y + 0.5 }));
  let out = tracker.update(0.1, null, moved);
  assert.ok(out && out.alpha < 1 && out.alpha > 0.8, 'fade is gradual');
  assert.equal(out.team, HOME);
  // Every vertex follows its live body, not a frozen copy.
  assert.deepEqual([out.a.x, out.a.y], [21, 0.5]);
  assert.deepEqual([out.d1.x, out.d1.y], [31, -7.5]);
  assert.deepEqual([out.d2.x, out.d2.y], [33, 6.5]);
  for (let i = 0; i < 200 && out; i++) out = tracker.update(0.1, null, moved);
  assert.equal(out, null, 'cleared only once the fade has run out');
});

test('tracker fades the old colour out before adopting a new carrier team', () => {
  const tracker = createDribbleZoneTracker();
  const home = attack();
  const homeZone = dribbleZoneGeometry(home.players, home.ball, HOME, 1);
  run(tracker, 30, 0.1, homeZone, home.players);
  const away = {
    players: [
      { x: -20, y: 0, team: AWAY, shirt: 9 },
      { x: -30, y: -8, team: HOME, shirt: 4 },
      { x: -32, y: 6, team: HOME, shirt: 5 },
    ],
    ball: { x: -20.5, y: 0.3 },
  };
  const awayZone = dribbleZoneGeometry(away.players, away.ball, AWAY, -1);
  let out = tracker.update(0.1, awayZone, away.players);
  assert.equal(out.team, HOME, 'old team colour holds through the fade');
  assert.ok(out.alpha < 1);
  assert.equal(out.a.x, 20, 'old triangle follows its own bodies');
  for (let i = 0; i < 200 && out; i++) out = tracker.update(0.1, awayZone, away.players);
  assert.equal(out, null);
  out = tracker.update(0.1, awayZone, away.players);
  assert.equal(out.team, AWAY, 'new attacker adopted after the fade');
  assert.ok(out.alpha > 0);
});

test('tracker keeps a vanished player at his last known position', () => {
  const tracker = createDribbleZoneTracker();
  const { players, ball } = attack();
  const computed = dribbleZoneGeometry(players, ball, HOME, 1);
  run(tracker, 20, 0.1, computed, players);
  const vanished = players.filter((p) => p.shirt !== 5);
  const out = tracker.update(0.1, computed, vanished);
  assert.ok(out);
  assert.deepEqual([out.d2.x, out.d2.y], [32, 6]);
});

test('tracker resets cleanly', () => {
  const tracker = createDribbleZoneTracker();
  const { players, ball } = attack();
  const computed = dribbleZoneGeometry(players, ball, HOME, 1);
  run(tracker, 20, 0.1, computed, players);
  tracker.reset();
  assert.equal(tracker.update(0.1, computed, players).alpha < 1, true);
});

