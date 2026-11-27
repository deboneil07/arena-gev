// Time-to-intercept control model for the loose-ball / high-press overlay.
//
// Pure geometry: the renderer hands in live player snapshots (with vx/vy),
// the ball and its velocity, and gets back a coarse control grid plus the
// trigger class. No DOM, no Canvas, no WASM — so the maths can be exercised
// from Node against a synthetic pitch.
//
// For every grid cell we estimate two clocks:
//   * how long the ball needs to reach that cell while rolling (friction),
//   * how long each team's nearest outfielder needs to reach it, allowing for
//     the velocity he already carries and a turn penalty.
// The cell is tinted by the team that wins that race; its weight combines how
// soon the ball will be there (urgency) with how clearly one side wins
// (certainty) and how close either side already is (reach). Contested cells
// blend blue and pink instead of flipping a hard boundary.

import { PITCH, ROLE, arrivalTime, clamp01 } from './analysis.js';
import { smoothstep } from './easing.js';

export const INTERCEPT = Object.freeze({
  cell: 1.25, // grid resolution, metres
  decel: 2.4, // rolling friction on the loose ball, m/s²
  maxSpeed: 8.2, // outfield sprint cap, m/s
  accel: 6.0, // outfield acceleration, m/s²
  reaction: 0.28, // seconds of the current run used before the target matters
  turnPenalty: 0.22, // seconds lost turning away from the current heading
  staticBallPace: 5.0, // m/s pseudo-pace for a ball at rest (keeps a local field)
  idleBallSpeed: 1.0, // below this the ball is treated as stationary
  horizon: 2.6, // seconds of ball-arrival relevance
  reach: 4.2, // seconds of player-arrival relevance
  controlTau: 0.45, // seconds of arrival margin for a full colour flip
  looseMinSpeed: 0.8, // m/s
  looseMaxSpeed: 12.0, // m/s
  looseMinDistance: 1.6, // metres from the nearest body
  midfieldDepth: 26.0, // |ball.x| still considered midfield
  pressRadius: 18.0, // metres from the ball for a pressing outfielder
  pressMinPlayers: 3,
  ambient: 0.34, // quiet manual wash when the layer is enabled
  boundaryMin: 0.1, // smoothed cell strength below which the contour is hidden
  fadeTau: 0.45, // seconds to fade in on a trigger
  fadeOutTau: 0.9,
});

function isGoalkeeper(p) {
  return p.role === ROLE.GK || (p.role === ROLE.UNKNOWN && p.shirt === 1);
}

function isOutfield(p) {
  return !!p && !isGoalkeeper(p) && Number.isFinite(p.x) && Number.isFinite(p.y);
}

function outfielders(players, team) {
  return (players ?? []).filter((p) => p.team === team && isOutfield(p));
}

/**
 * Velocity-aware time for `player` to reach `target`.
 *
 * A player already running at the target covers `speed × reaction` metres
 * before the target has to affect the path; a player running away pays a turn
 * penalty. The remaining sprint uses the same stop-to-stop model as the pass
 * fan, so this stays consistent with the rest of the analysis.
 */
export function playerArrivalTime(player, target, options = {}) {
  if (!player || !target) return Infinity;
  if (!Number.isFinite(player.x) || !Number.isFinite(player.y)) return Infinity;
  if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) return Infinity;
  const maxSpeed = Number.isFinite(options.maxSpeed) ? options.maxSpeed : INTERCEPT.maxSpeed;
  const accel = Number.isFinite(options.accel) ? options.accel : INTERCEPT.accel;
  const dx = target.x - player.x;
  const dy = target.y - player.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-3) return 0;

  const vx = Number.isFinite(player.vx) ? player.vx : 0;
  const vy = Number.isFinite(player.vy) ? player.vy : 0;
  const speed = Math.hypot(vx, vy);
  if (speed < 0.25 || dist < 1e-6) return arrivalTime(dist, maxSpeed, accel);

  const toward = (vx * dx + vy * dy) / (speed * dist); // −1 … 1
  const lead = speed * INTERCEPT.reaction * Math.max(0, toward);
  const turn = toward < 0.15
    ? INTERCEPT.turnPenalty * (1 - clamp01((toward + 1) / 1.15))
    : 0;
  return arrivalTime(Math.max(0, dist - lead), maxSpeed, accel) + turn;
}

/**
 * Time for a rolling ball to reach `target`, with a lateral smear so the
 * field still has a soft edge either side of the exact heading. A stationary
 * ball uses a pseudo-pace instead of infinity so a loose ball at rest still
 * produces a local control picture.
 *
 * The reachability estimate is continuous across the whole pitch: rolling
 * time along the projected segment, then pseudo-pace for the distance past
 * the stop point or behind the ball. A branchy version that switched to
 * `dist / pace` beyond the segment drew a hard bright edge ahead of slow
 * loose balls, so do not reintroduce a cutoff here.
 */
export function ballArrivalTime(ball, ballVx, ballVy, target, options = {}) {
  if (!ball || !target) return Infinity;
  if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) return Infinity;
  const dx = target.x - ball.x;
  const dy = target.y - ball.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-3) return 0;

  const vx = Number.isFinite(ballVx) ? ballVx : 0;
  const vy = Number.isFinite(ballVy) ? ballVy : 0;
  const speed = Math.hypot(vx, vy);
  const pace = INTERCEPT.staticBallPace;
  const decel = Number.isFinite(options.decel) ? options.decel : INTERCEPT.decel;
  if (speed < INTERCEPT.idleBallSpeed) {
    return dist / pace;
  }

  const ux = vx / speed;
  const uy = vy / speed;
  const along = dx * ux + dy * uy;
  const lateral = Math.abs(dx * uy - dy * ux);
  const stopDist = (speed * speed) / (2 * decel);
  const travel = Math.min(Math.max(0, along), stopDist);
  const under = Math.max(0, speed * speed - 2 * decel * travel);
  const t = (speed - Math.sqrt(under)) / decel;
  const beyond = Math.max(0, along - stopDist);
  const behind = Math.max(0, -along);
  // Off-heading cells are reachable, but a ball will not cross them as cleanly.
  return t + (beyond + behind) / pace + lateral / (speed * 0.9 + 6);
}

/** Nearest body to the ball, or Infinity when the pitch is empty. */
function nearestDistance(players, ball) {
  let best = Infinity;
  for (const p of players ?? []) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const d = Math.hypot(p.x - ball.x, p.y - ball.y);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Classify the current moment. `loose` covers a ball nobody has settled in
 * midfield; `press` covers a side without possession pushing at least three
 * outfielders up around the ball. `trigger` is the stronger of the two.
 */
export function interceptTrigger(players, ball, ballVx, ballVy, options = {}) {
  const none = { loose: 0, press: 0, trigger: 0, reason: 'idle' };
  if (!players?.length || !ball || options.setPiece) return none;

  const speed = Math.hypot(
    Number.isFinite(ballVx) ? ballVx : 0,
    Number.isFinite(ballVy) ? ballVy : 0,
  );
  const nearest = nearestDistance(players, ball);
  const possession = options.possessionTeam;

  // Midfield window: full strength inside the core, gone 10 m beyond it.
  const depth = Math.abs(Number.isFinite(ball.x) ? ball.x : 0);
  const midfieldEdge = INTERCEPT.midfieldDepth;
  const inMidfield = 1 - smoothstep((depth - (midfieldEdge - 6)) / 10);

  const moving = clamp01((speed - INTERCEPT.looseMinSpeed) / 1.6)
    * (1 - smoothstep((speed - INTERCEPT.looseMaxSpeed) / 3));
  const unsettled = smoothstep((nearest - INTERCEPT.looseMinDistance) / 2.4);
  const neutral = possession === 0 || possession === 1 ? 0 : 0.7;
  const loose = inMidfield * Math.max(moving * (0.45 + 0.55 * unsettled), neutral * unsettled);

  let press = 0;
  if (possession === 0 || possession === 1) {
    const pressTeam = 1 - possession;
    const dir = pressTeam === 0 ? 1 : -1;
    const squad = outfielders(players, pressTeam);
    if (squad.length > 0) {
      const ballProgress = (ball.x || 0) * dir;
      let near = 0;
      let meanProgress = 0;
      for (const p of squad) {
        meanProgress += p.x * dir;
        const d = Math.hypot(p.x - ball.x, p.y - ball.y);
        if (d <= INTERCEPT.pressRadius) near++;
      }
      meanProgress /= squad.length;
      if (near >= INTERCEPT.pressMinPlayers && ballProgress > -8) {
        const numbers = clamp01((near - (INTERCEPT.pressMinPlayers - 1)) / 3);
        const ballHeight = clamp01((ballProgress + 8) / 16);
        const lineHeight = clamp01((meanProgress + 10) / 20);
        press = numbers * ballHeight * lineHeight;
      }
    }
  }

  const trigger = Math.max(loose, press);
  const reason = trigger < 0.12 ? 'idle' : press >= loose ? 'press' : 'loose';
  return { loose, press, trigger, reason };
}

/**
 * Zero-contour between the two control shares (home − away = 0), traced with
 * marching squares on the cell centres. The soft raster carries the shading;
 * this one-pixel line gives the contested boundary a crisp edge so the layer
 * reads as an analytical surface instead of a blur.
 */
export function interceptBoundarySegments(field, options = {}) {
  if (!field || !(field.cols > 1) || !(field.rows > 1)) return [];
  const { cols, rows, cellW, cellH, home, away } = field;
  const minStrength = Number.isFinite(options.minStrength)
    ? options.minStrength
    : INTERCEPT.boundaryMin;
  const segments = [];
  const worldX = (gx, t) => -PITCH.halfLength + (gx + t + 0.5) * cellW;
  const worldY = (gy, t) => -PITCH.halfWidth + (gy + t + 0.5) * cellH;
  // A raw min-time Voronoi boundary is jagged at cell scale. A 5×5 box blur
  // turns it into the broad, legible control line without moving its meaning.
  const fieldValue = new Float32Array(cols * rows);
  const fieldTotal = new Float32Array(cols * rows);
  for (let gy = 0; gy < rows; gy++) {
    const y0 = Math.max(0, gy - 2);
    const y1 = Math.min(rows - 1, gy + 2);
    for (let gx = 0; gx < cols; gx++) {
      const x0 = Math.max(0, gx - 2);
      const x1 = Math.min(cols - 1, gx + 2);
      let sumValue = 0;
      let sumTotal = 0;
      let count = 0;
      for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          const i = yy * cols + xx;
          sumValue += home[i] - away[i];
          sumTotal += home[i] + away[i];
          count++;
        }
      }
      const i = gy * cols + gx;
      fieldValue[i] = sumValue / count;
      fieldTotal[i] = sumTotal / count;
    }
  }
  const value = (i) => fieldValue[i];
  const total = (i) => fieldTotal[i];

  const crossings = [];
  for (let gy = 0; gy < rows - 1; gy++) {
    for (let gx = 0; gx < cols - 1; gx++) {
      const i00 = gy * cols + gx;
      const i10 = i00 + 1;
      const i01 = i00 + cols;
      const i11 = i01 + 1;
      if (Math.max(total(i00), total(i10), total(i01), total(i11)) < minStrength) continue;
      const v00 = value(i00);
      const v10 = value(i10);
      const v11 = value(i11);
      const v01 = value(i01);
      crossings.length = 0;
      // top, right, bottom, left, in winding order
      if ((v00 <= 0) !== (v10 <= 0)) {
        const t = v00 / (v00 - v10);
        crossings.push([worldX(gx, t), worldY(gy, 0)]);
      }
      if ((v10 <= 0) !== (v11 <= 0)) {
        const t = v10 / (v10 - v11);
        crossings.push([worldX(gx, 1), worldY(gy, t)]);
      }
      if ((v01 <= 0) !== (v11 <= 0)) {
        const t = v01 / (v01 - v11);
        crossings.push([worldX(gx, t), worldY(gy, 1)]);
      }
      if ((v00 <= 0) !== (v01 <= 0)) {
        const t = v00 / (v00 - v01);
        crossings.push([worldX(gx, 0), worldY(gy, t)]);
      }
      if (crossings.length === 2) {
        segments.push([crossings[0][0], crossings[0][1], crossings[1][0], crossings[1][1]]);
      } else if (crossings.length === 4) {
        // Saddle: pair adjacent edges. Either pairing is a valid local choice.
        segments.push([crossings[0][0], crossings[0][1], crossings[1][0], crossings[1][1]]);
        segments.push([crossings[2][0], crossings[2][1], crossings[3][0], crossings[3][1]]);
      }
    }
  }
  return segments;
}

/**
 * Build one control frame.
 *
 * @param {Array<{x:number,y:number,vx?:number,vy?:number,team:number,shirt:number,role?:number}>} players
 * @param {{x:number,y:number}} ball
 * @param {{vx?:number,vy?:number}} ballVel
 * @param {{possessionTeam?:number,setPiece?:boolean,grid?:boolean}} options
 *   `grid: false` skips the raster and the contour and returns the summary
 *   only — the trigger, team times and interceptor tags. The app uses that
 *   whenever the WebGL surface is active, because the shader evaluates the
 *   arrival model per pixel itself.
 */
export function computeInterceptField(players, ball, ballVel = {}, options = {}) {
  const usable = (players ?? []).filter((p) =>
    p && Number.isFinite(p.x) && Number.isFinite(p.y) && !p.dismissed);
  const empty = {
    cols: 0,
    rows: 0,
    cellW: INTERCEPT.cell,
    cellH: INTERCEPT.cell,
    home: new Float32Array(0),
    away: new Float32Array(0),
    homeTime: Infinity,
    awayTime: Infinity,
    gap: 0,
    leader: -1,
    ballSpeed: 0,
    interceptors: [],
    loose: 0,
    press: 0,
    trigger: 0,
    triggerReason: 'idle',
    boundary: [],
  };
  if (!ball || usable.length === 0) return empty;
  const vx = Number.isFinite(ballVel.vx) ? ballVel.vx : 0;
  const vy = Number.isFinite(ballVel.vy) ? ballVel.vy : 0;
  const wantGrid = options.grid !== false;
  const cols = Math.max(1, Math.ceil((PITCH.halfLength * 2) / INTERCEPT.cell));
  const rows = Math.max(1, Math.ceil((PITCH.halfWidth * 2) / INTERCEPT.cell));
  const cellW = (PITCH.halfLength * 2) / cols;
  const cellH = (PITCH.halfWidth * 2) / rows;
  const home = wantGrid ? new Float32Array(cols * rows) : new Float32Array(0);
  const away = wantGrid ? new Float32Array(cols * rows) : new Float32Array(0);

  const teamTimes = [[], []];
  for (const p of usable) {
    if (p.team !== 0 && p.team !== 1) continue;
    teamTimes[p.team].push(playerArrivalTime(p, ball));
  }
  const homeTime = teamTimes[0].length ? Math.min(...teamTimes[0]) : Infinity;
  const awayTime = teamTimes[1].length ? Math.min(...teamTimes[1]) : Infinity;
  const gap = awayTime - homeTime;

  const interceptors = [];
  for (const p of usable) {
    if (p.team !== 0 && p.team !== 1) continue;
    if (!isOutfield(p)) continue;
    interceptors.push({
      team: p.team,
      shirt: p.shirt,
      time: playerArrivalTime(p, ball),
    });
  }
  interceptors.sort((a, b) => a.time - b.time);

  const trigger = interceptTrigger(usable, ball, vx, vy, options);

  const leader = Math.abs(gap) < 0.12 ? -1 : gap > 0 ? 0 : 1;
  const field = {
    cols,
    rows,
    cellW,
    cellH,
    home,
    away,
    loose: trigger.loose,
    press: trigger.press,
    trigger: trigger.trigger,
    triggerReason: trigger.reason,
    homeTime,
    awayTime,
    gap,
    leader,
    ballSpeed: Math.hypot(vx, vy),
    interceptors,
    boundary: [],
  };
  // The WebGL surface evaluates the arrival model per pixel itself, so when
  // it is active the CPU scores only this summary and skips the whole grid.
  if (!wantGrid) return field;
  const horizon = INTERCEPT.horizon;
  const reachTau = INTERCEPT.reach;
  const controlTau = INTERCEPT.controlTau;

  // The grid samples every body; strip the per-cell validation into a small
  // precomputed record and inline the stop-to-stop model. This keeps the 1.25 m
  // surface at 10 Hz without the generic helper's input checks on every cell.
  const maxSpeed = INTERCEPT.maxSpeed;
  const accel = INTERCEPT.accel;
  const reaction = INTERCEPT.reaction;
  const turnPenalty = INTERCEPT.turnPenalty;
  const dAccel = (maxSpeed * maxSpeed) / (2 * accel);
  const bodies = usable
    .filter((p) => p.team === 0 || p.team === 1)
    .map((p) => ({
      x: p.x,
      y: p.y,
      team: p.team,
      vx: Number.isFinite(p.vx) ? p.vx : 0,
      vy: Number.isFinite(p.vy) ? p.vy : 0,
    }))
    .map((b) => ({ ...b, speed: Math.sqrt(b.vx * b.vx + b.vy * b.vy) }))
    .sort((a, b) => {
      const da = (a.x - ball.x) ** 2 + (a.y - ball.y) ** 2;
      const db = (b.x - ball.x) ** 2 + (b.y - ball.y) ** 2;
      return da - db;
    });

  const sprintTime = (dist) => (dist <= 2 * dAccel
    ? 2 * Math.sqrt(dist / accel)
    : (2 * maxSpeed) / accel + (dist - 2 * dAccel) / maxSpeed);

  const bodyArrival = (b, dx, dy, dist) => {
    if (dist < 1e-3) return 0;
    if (b.speed < 0.25) return sprintTime(dist);
    const toward = (b.vx * dx + b.vy * dy) / (b.speed * dist);
    const lead = b.speed * reaction * Math.max(0, toward);
    const turn = toward < 0.15
      ? turnPenalty * (1 - clamp01((toward + 1) / 1.15))
      : 0;
    return sprintTime(Math.max(0, dist - lead)) + turn;
  };

  for (let gy = 0; gy < rows; gy++) {
    const y = -PITCH.halfWidth + (gy + 0.5) * cellH;
    for (let gx = 0; gx < cols; gx++) {
      const x = -PITCH.halfLength + (gx + 0.5) * cellW;
      const tBall = ballArrivalTime(ball, vx, vy, { x, y });
      if (!Number.isFinite(tBall)) continue;

      let homeT = Infinity;
      let awayT = Infinity;
      for (const b of bodies) {
        const dx = x - b.x;
        const dy = y - b.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        // A body this far away cannot beat the time already on the board.
        const best = b.team === 0 ? homeT : awayT;
        if (Number.isFinite(best) && dist > best * maxSpeed + 3) continue;
        const t = bodyArrival(b, dx, dy, dist);
        if (b.team === 0) {
          if (t < homeT) homeT = t;
        } else if (t < awayT) {
          awayT = t;
        }
      }
      if (!Number.isFinite(homeT) || !Number.isFinite(awayT)) continue;

      const margin = awayT - homeT;
      const nearestT = Math.min(homeT, awayT);
      const urgency = Math.exp(-tBall / horizon);
      const reach = Math.exp(-nearestT / reachTau);
      const certainty = 1 - Math.exp(-Math.abs(margin) / controlTau);
      const beatsBall = clamp01((tBall - nearestT) / 2);
      const strength = Math.pow(clamp01(
        urgency * reach * (0.7 + 0.3 * certainty) * (0.72 + 0.28 * beatsBall),
      ), 0.72);
      if (strength < 0.008) continue;
      const control = 0.5 + 0.5 * Math.tanh(margin / 0.55);
      const i = gy * cols + gx;
      home[i] = strength * control;
      away[i] = strength * (1 - control);
    }
  }

  field.boundary = interceptBoundarySegments(field);
  return field;
}
