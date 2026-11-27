import test from 'node:test';
import assert from 'node:assert/strict';

import { ROLE } from './analysis.js';
import {
  TEAM_SHAPE,
  createTeamShapeTracker,
  teamShapeGeometry,
} from './teamShape.js';

function outfielder(x, y, team, shirt) {
  return { x, y, team, shirt, role: ROLE.DEF, vx: 0, vy: 0 };
}

/** Ten outfielders on the perimeter of a rectangle centred on (cx, cy). */
function block(team, cx, cy, halfW, halfD) {
  const players = [];
  let shirt = 2;
  for (let i = 0; i <= 4; i++) {
    const x = cx - halfW + (i * 2 * halfW) / 4;
    players.push(outfielder(x, cy - halfD, team, shirt++));
    players.push(outfielder(x, cy + halfD, team, shirt++));
  }
  return players;
}

test('the hull excludes the keeper and reports its area', () => {
  const keeper = { x: -50, y: 0, team: 0, shirt: 1, role: ROLE.GK };
  const players = [keeper, ...block(0, 0, 0, 20, 10), keeper];
  const shape = teamShapeGeometry(players, 0);
  assert.ok(shape);
  assert.equal(shape.squadSize, 10);
  assert.ok(shape.points.length >= 3);
  assert.ok(shape.area > 700 && shape.area < 900, `unexpected area ${shape.area}`);
  for (const p of shape.points) {
    assert.ok(p.x > -45, 'the keeper must not extend the hull');
  }
  assert.ok(shape.centroid.x > -5 && shape.centroid.x < 5);
});

test('a rapid shrink while defending pulses the shape', () => {
  const tracker = createTeamShapeTracker();
  const other = block(1, 20, 0, 12, 8);
  const wide = block(0, 0, 0, 24, 14);
  const narrow = block(0, 0, 0, 9, 5);
  let out = [];
  for (let i = 0; i < 3; i++) {
    out = tracker.update(0.4, [teamShapeGeometry([...wide, ...other], 0), teamShapeGeometry(other, 1)], {
      possessionTeam: 1,
    });
  }
  assert.equal(out[0].pulse, 0, 'a stable shape does not pulse');
  out = tracker.update(0.4, [teamShapeGeometry([...narrow, ...other], 0), teamShapeGeometry(other, 1)], {
    possessionTeam: 1,
  });
  const shrinking = out.find((s) => s.team === 0);
  assert.ok(shrinking.defending);
  assert.equal(shrinking.emphasis, 1);
  assert.ok(out.find((s) => s.team === 1).emphasis < 0.5);
  assert.ok(shrinking.shrink > TEAM_SHAPE.shrinkRatio);
  assert.ok(shrinking.pulse > 0.1, `expected pulse, got ${shrinking.pulse}`);
});

test('the same shrink while attacking stays quiet', () => {
  const tracker = createTeamShapeTracker();
  const other = block(1, 20, 0, 12, 8);
  const wide = block(0, 0, 0, 24, 14);
  const narrow = block(0, 0, 0, 9, 5);
  tracker.update(0.4, [teamShapeGeometry([...wide, ...other], 0), teamShapeGeometry(other, 1)], {
    possessionTeam: 0,
  });
  const out = tracker.update(0.4, [teamShapeGeometry([...narrow, ...other], 0), teamShapeGeometry(other, 1)], {
    possessionTeam: 0,
  });
  assert.equal(out.find((s) => s.team === 0).pulse, 0);
  assert.ok(out.find((s) => s.team === 0).emphasis < 0.5);
  assert.equal(out.find((s) => s.team === 1).emphasis, 1);
});

test('the pulse decays and reset clears the history', () => {
  const tracker = createTeamShapeTracker();
  const other = block(1, 20, 0, 12, 8);
  const wide = block(0, 0, 0, 24, 14);
  const narrow = block(0, 0, 0, 9, 5);
  tracker.update(0.4, [teamShapeGeometry([...wide, ...other], 0), teamShapeGeometry(other, 1)], {
    possessionTeam: 1,
  });
  tracker.update(0.4, [teamShapeGeometry([...narrow, ...other], 0), teamShapeGeometry(other, 1)], {
    possessionTeam: 1,
  });
  let last = 0;
  for (let i = 0; i < 30; i++) {
    const out = tracker.update(0.3, [teamShapeGeometry([...narrow, ...other], 0), teamShapeGeometry(other, 1)], {
      possessionTeam: 1,
    });
    last = out.find((s) => s.team === 0).pulse;
  }
  assert.ok(last < 0.1, `pulse should decay, saw ${last}`);
  tracker.reset();
  const cleared = tracker.update(0.3, [teamShapeGeometry([...narrow, ...other], 0), teamShapeGeometry(other, 1)], {
    possessionTeam: 1,
  });
  assert.equal(cleared.find((s) => s.team === 0).pulse, 0);
});
