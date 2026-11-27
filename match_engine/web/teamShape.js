// Team shape: convex hull of the ten outfield players, its area, and the
// defensive-compactness pulse.
//
// Pure geometry plus a small tracker. The renderer snaps the hull to live
// bodies every frame, so this module only owns the maths: which players form
// the hull, how many square metres it covers, and when a rapid shrink while
// defending should flash the outline.

import { ROLE, convexHull, polygonArea } from './analysis.js';
import { clamp01 } from './easing.js';

export const TEAM_SHAPE = Object.freeze({
  minArea: 8.0, // m²; slivers do not describe a shape
  minBaselineArea: 60.0, // m² before a shrink percentage is meaningful
  window: 2.5, // seconds of area history for the baseline
  shrinkRatio: 0.14, // 14 % loss inside the window counts as rapid
  pulseTau: 0.9, // seconds for the highlight to decay
  pulseHz: 2.3, // outline wave frequency
  cooldown: 1.2, // seconds before the same team can flash again
});

function isGoalkeeper(p) {
  return p.role === ROLE.GK || (p.role === ROLE.UNKNOWN && p.shirt === 1);
}

/** The ten outfield bodies for one team, dismissed players removed. */
export function outfieldShapePlayers(players, team) {
  return (players ?? []).filter((p) => p
    && p.team === team
    && !p.dismissed
    && Number.isFinite(p.x)
    && Number.isFinite(p.y)
    && !isGoalkeeper(p));
}

function polygonCentroid(points) {
  let crossSum = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const cross = a.x * b.y - b.x * a.y;
    crossSum += cross;
    cx += (a.x + b.x) * cross;
    cy += (a.y + b.y) * cross;
  }
  if (Math.abs(crossSum) < 1e-9) {
    const mean = points.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y }), { x: 0, y: 0 });
    return { x: mean.x / points.length, y: mean.y / points.length };
  }
  return { x: cx / (3 * crossSum), y: cy / (3 * crossSum) };
}

/**
 * Convex hull for one team, or null when fewer than three outfielders or the
 * shape is too small to be informative. `area` is rule-of-shape square metres.
 */
export function teamShapeGeometry(players, team) {
  const squad = outfieldShapePlayers(players, team);
  if (squad.length < 3) return null;
  const hull = convexHull(squad.map((p) => ({ x: p.x, y: p.y })));
  if (hull.length < 3) return null;
  const area = polygonArea(hull);
  if (!(area >= TEAM_SHAPE.minArea)) return null;
  return {
    team,
    points: hull,
    area,
    centroid: polygonCentroid(hull),
    squadSize: squad.length,
  };
}

/**
 * Area-history tracker. A shape pulses only while its team is defending and
 * its area falls by `shrinkRatio` from the window's baseline; the wave then
 * decays quickly so the pitch reads one transition, not a permanent glow.
 */
export function createTeamShapeTracker(options = {}) {
  const window = options.window ?? TEAM_SHAPE.window;
  const shrinkRatio = options.shrinkRatio ?? TEAM_SHAPE.shrinkRatio;
  const minBaselineArea = options.minBaselineArea ?? TEAM_SHAPE.minBaselineArea;
  const pulseTau = options.pulseTau ?? TEAM_SHAPE.pulseTau;
  const pulseHz = options.pulseHz ?? TEAM_SHAPE.pulseHz;
  const cooldown = options.cooldown ?? TEAM_SHAPE.cooldown;

  const state = [0, 1].map(() => ({
    time: 0,
    history: [],
    pulse: 0,
    phase: 0,
    cooldownUntil: 0,
    shrink: 0,
    defending: false,
  }));

  function reset() {
    for (const st of state) {
      st.time = 0;
      st.history.length = 0;
      st.pulse = 0;
      st.phase = 0;
      st.cooldownUntil = 0;
      st.shrink = 0;
      st.defending = false;
    }
  }

  /**
   * @param {number} dt seconds since the previous call
   * @param {Array<object|null>} geometries output of teamShapeGeometry for both teams
   * @param {{possessionTeam?:number}} context
   * @returns {Array<object>} shapes with pulse and shrink values for the renderer
   */
  function update(dt, geometries = [], context = {}) {
    const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
    const possession = context.possessionTeam;
    const byTeam = [null, null];
    for (const g of geometries ?? []) {
      if (g && (g.team === 0 || g.team === 1)) byTeam[g.team] = g;
    }

    const result = [];
    for (let team = 0; team < 2; team++) {
      const st = state[team];
      const g = byTeam[team];
      st.time += step;
      const defending = (possession === 0 || possession === 1) && possession !== team;
      st.defending = defending;

      if (g) {
        st.history.push({ t: st.time, area: g.area });
        while (st.history.length > 0 && st.history[0].t < st.time - window) st.history.shift();
        let baseline = 0;
        for (const entry of st.history) baseline = Math.max(baseline, entry.area);
        st.shrink = baseline > 0 ? clamp01((baseline - g.area) / baseline) : 0;

        if (
          defending
          && baseline >= minBaselineArea
          && st.shrink >= shrinkRatio
          && st.time >= st.cooldownUntil
        ) {
          st.pulse = Math.max(
            st.pulse,
            0.45 + clamp01((st.shrink - shrinkRatio) / (0.35 - shrinkRatio)) * 0.55,
          );
          st.phase = 0;
          st.cooldownUntil = st.time + cooldown;
        }
      } else {
        st.history.length = 0;
        st.shrink = 0;
      }

      if (step > 0) {
        st.pulse *= Math.exp(-step / pulseTau);
        st.phase += step * pulseHz * Math.PI * 2;
      }
      const beat = 0.7 + 0.3 * Math.sin(st.phase);
      const pulse = clamp01(st.pulse * beat);

      if (g) {
        // The defending block is the layer's subject. The side in possession
        // stays as a faint shape so the two blocks can be related, but it
        // never competes with the compactness read or the shrink pulse.
        const emphasis = defending ? 1 : possession === 0 || possession === 1 ? 0.32 : 0.55;
        result.push({
          team,
          points: g.points,
          area: g.area,
          centroid: g.centroid,
          squadSize: g.squadSize,
          pulse,
          shrink: st.shrink,
          defending,
          emphasis,
        });
      }
    }
    return result;
  }

  return { update, reset };
}
