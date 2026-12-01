import test from 'node:test';
import assert from 'node:assert/strict';

import { createMatchIndex, formatClock } from './matchIndex.js';

/** Build one analysis-log row: [ty, t, mt, period, team, pid, name, x, y, ex, ey, out]. */
function row(ty, t, team, pid, name, x, y, opts = {}) {
  return [
    ty,
    opts.t ?? t,
    opts.mt ?? t,
    opts.period ?? 1,
    team,
    pid,
    name,
    x,
    y,
    opts.ex ?? null,
    opts.ey ?? null,
    opts.out ?? 1,
  ];
}

const HOME_ROSTER = [
  ['h7', 'Seven', 7, 3],
  ['h10', 'J. Smith', 10, 4],
  ['h99', '', 99, 2],
];
const AWAY_ROSTER = [['a9', 'Away Nine', 9, 4]];

function fixture() {
  const events = [
    row(1, 100, 0, 'h10', 'J. Smith', 10, 0),
    row(16, 500, 1, 'a9', 'Away Nine', 10, 5),
    row(16, 505, 0, 'h7', 'Seven', 20, 0),
    row(3, 300, 0, 'h10', 'J. Smith', 40, 30),
  ];
  return createMatchIndex({ v: 1, events, roster: [HOME_ROSTER, AWAY_ROSTER] });
}

test('match index rejects non-schema input', () => {
  assert.throws(() => createMatchIndex(null), /schema v1/);
  assert.throws(() => createMatchIndex({ v: 2, events: [] }), /schema v1/);
  assert.throws(() => createMatchIndex({ v: 1 }), /schema v1/);
});

test('match index parses and chronologically orders events', () => {
  const index = fixture();
  assert.equal(index.events.length, 4);
  assert.deepEqual(index.events.map((e) => e.mt), [100, 300, 500, 505]);
  const goal = index.events.find((e) => e.ty === 16 && e.team === 1);
  assert.equal(goal.name, 'Away Nine');
  assert.equal(goal.ok, true);
});

test('match index resolves roster names by shirt and by id', () => {
  const index = fixture();
  assert.equal(index.playerByKey(0, 10).pid, 'h10');
  assert.equal(index.playerByKey(1, 9).pid, 'a9');
  assert.equal(index.playerByKey(0, 10).label, 'J. Smith');
  assert.equal(index.playerById('h10').shirt, 10);
  assert.equal(index.playerByKey(0, 99).label, 'Player 99');
  assert.equal(index.playerByKey(0, 1), null);
  assert.equal(index.rosterFor(0).length, 3);
  assert.equal(index.rosterFor(1).length, 1);
  assert.equal(index.rosterByPid.get('h10').name, 'J. Smith');
});

test('formatClock renders mm:ss', () => {
  assert.equal(formatClock(0), '00:00');
  assert.equal(formatClock(65), '01:05');
  assert.equal(formatClock(3600), '60:00');
  assert.equal(formatClock(-5), '00:00');
});
