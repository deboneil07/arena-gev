import { clamp01 } from './easing.js';

// Live dribble-gap triangle: the ball carrier plus the two opposition players
// either side of the largest gap ahead of him.
//
// The triangle exists only while the carrier (nearest teammate within 6 m of
// the ball, because a dribbler pushes it ahead of his boots) stands on the
// attacking half. Candidates are opponents near the carrier and either ahead
// of him or closing on him; the widest pair wins, subject to a minimum gap and
// area so slivers never draw. Vertices snap to the live bodies every frame.
// The tracker holds the current defender pair until a challenger beats it by a
// clear margin, so the triangle never flaps between two similar gaps, and it
// never vanishes abruptly: when the zone stops qualifying it keeps following
// the held three players while the alpha dims out.

export const DRIBBLE_ZONE = Object.freeze({
  carrierRadius: 6, // metres from ball to identify the carrier
  oppRadius: 24, // metres around the carrier to look for defenders
  behindMargin: 4, // opponents up to this far behind the carrier still count
  approachSpeed: 1.2, // m/s closing on the carrier; beats the behind rule
  minGap: 3, // narrowest drawable gap between the two defenders (m)
  minArea: 8, // square metres; slivers never draw
  switchMargin: 0.15, // challenger pair must beat the held gap by this much
  alphaInTau: 0.22, // fade in
  alphaOutTau: 0.7, // slow fade out
});

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function triArea(a, b, c) {
  return Math.abs((a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y)) / 2);
}

function pt(p) {
  return { x: p.x, y: p.y, team: p.team, shirt: p.shirt };
}

function keyOf(p) {
  return `${p.team}:${p.shirt}`;
}

/**
 * Pure triangle geometry for one frame, or null when no zone exists: no
 * carrier, carrier on his own half, or fewer than two drawable defenders.
 * `team` attacks along `dir` (+1 home, −1 away).
 */
export function dribbleZoneGeometry(players, ball, team, dir, opponents = null) {
  if (!players?.length || !ball) return null;
  const attackDir = dir === -1 ? -1 : 1;
  let carrier = null;
  let bestD = Infinity;
  for (const p of players) {
    if (p.team !== team || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const d = Math.hypot(p.x - ball.x, p.y - ball.y);
    if (d < bestD) {
      bestD = d;
      carrier = p;
    }
  }
  if (!carrier || bestD > DRIBBLE_ZONE.carrierRadius) return null;
  if (!(carrier.x * attackDir > 0)) return null;
  const opps = (opponents ?? players.filter((p) => p.team !== team)).filter((p) => {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
    const dx = carrier.x - p.x;
    const dy = carrier.y - p.y;
    const d = Math.hypot(dx, dy);
    if (d > DRIBBLE_ZONE.oppRadius) return false;
    // Ahead on the attack axis, or actively closing the carrier down.
    if ((p.x - carrier.x) * attackDir > -DRIBBLE_ZONE.behindMargin) return true;
    if (!(d > 1e-6)) return false;
    const closing = ((p.vx ?? 0) * dx + (p.vy ?? 0) * dy) / d;
    return closing >= DRIBBLE_ZONE.approachSpeed;
  });
  if (opps.length < 2) return null;
  let d1 = null;
  let d2 = null;
  let gap = -Infinity;
  for (let i = 0; i < opps.length; i++) {
    for (let j = i + 1; j < opps.length; j++) {
      const g = dist(opps[i], opps[j]);
      if (g > gap) {
        gap = g;
        d1 = opps[i];
        d2 = opps[j];
      }
    }
  }
  if (!(gap >= DRIBBLE_ZONE.minGap)) return null;
  const area = triArea(carrier, d1, d2);
  if (!(area >= DRIBBLE_ZONE.minArea)) return null;
  return { a: pt(carrier), d1: pt(d1), d2: pt(d2), gap, area };
}

/**
 * Single-instance tracker: snaps vertices to the live bodies, fades the zone
 * in and out, and holds the current defender pair until a challenger beats it
 * by `switchMargin`. When the geometry stops qualifying — ball lost, carrier
 * back on his own half — the held triangle follows those same three players
 * while it dims. A carrier team change fades the old triangle out in its old
 * colour, then adopts the new attacker once the alpha has run out.
 */
export function createDribbleZoneTracker(options = {}) {
  const alphaInTau = options.alphaInTau ?? DRIBBLE_ZONE.alphaInTau;
  const alphaOutTau = options.alphaOutTau ?? DRIBBLE_ZONE.alphaOutTau;
  const switchMargin = options.switchMargin ?? DRIBBLE_ZONE.switchMargin;
  let held = null; // { a, d1, d2, pairKey, team }, positions kept live
  let alpha = 0;

  function makeHeld(src) {
    return {
      a: pt(src.a),
      d1: pt(src.d1),
      d2: pt(src.d2),
      pairKey: [keyOf(src.d1), keyOf(src.d2)].sort().join('|'),
      team: src.a.team,
    };
  }

  // Pull a held vertex onto its live body; a missing body keeps its last
  // known position so the triangle does not lurch on a substitution.
  function resolve(key, players) {
    const vertex = held[key];
    const live = players?.find((q) => q.team === vertex.team && q.shirt === vertex.shirt);
    if (live && Number.isFinite(live.x) && Number.isFinite(live.y)) {
      vertex.x = live.x;
      vertex.y = live.y;
    }
    return vertex;
  }

  function resolveAll(players) {
    resolve('a', players);
    resolve('d1', players);
    resolve('d2', players);
  }

  function update(dt, computed, players = null) {
    const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
    let active = false;
    if (computed) {
      if (!held) {
        held = makeHeld(computed);
        active = true;
      } else if (held.team === computed.a.team) {
        resolveAll(players);
        // The carrier can change within the same possession: snap to him.
        held.a = pt(computed.a);
        const pairKey = [keyOf(computed.d1), keyOf(computed.d2)].sort().join('|');
        if (pairKey !== held.pairKey) {
          const heldGap = dist(held.d1, held.d2);
          if (computed.gap > heldGap * (1 + switchMargin)) {
            held.d1 = pt(computed.d1);
            held.d2 = pt(computed.d2);
            held.pairKey = pairKey;
          }
        }
        active = true;
      }
      // A different possession team does not steal the held triangle; the
      // old one fades out in its own colour first.
    }
    // Live bodies only: no easing, so every vertex is exactly on its player.
    if (held) resolveAll(players);

    if (step > 0) {
      const tau = active ? alphaInTau : alphaOutTau;
      alpha += ((active ? 1 : 0) - alpha) * (1 - Math.exp(-step / tau));
    }
    if (!active && alpha < 0.01) {
      alpha = 0;
      held = null;
      return null;
    }
    if (!held) return null;
    return {
      a: { x: held.a.x, y: held.a.y, team: held.a.team, shirt: held.a.shirt },
      d1: { x: held.d1.x, y: held.d1.y, team: held.d1.team, shirt: held.d1.shirt },
      d2: { x: held.d2.x, y: held.d2.y, team: held.d2.team, shirt: held.d2.shirt },
      alpha: clamp01(alpha),
      team: held.team,
    };
  }

  function reset() {
    held = null;
    alpha = 0;
  }

  return { update, reset };
}
