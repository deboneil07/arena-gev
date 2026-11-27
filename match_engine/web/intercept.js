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
  cell: 2.0, // grid resolution, metres
  decel: 2.4, // rolling friction on the loose ball, m/s²
  maxSpeed: 8.2, // outfield sprint cap, m/s
  accel: 6.0, // outfield acceleration, m/s²
  reaction: 0.28, // seconds of the current run used before the target matters
  turnPenalty: 0.22, // seconds lost turning away from the current heading
  staticBallPace: 5.0, // m/s pseudo-pace for a ball at rest (keeps a local field)
  idleBallSpeed: 1.0, // below this the ball is treated as stationary
  horizon: 2.6, // seconds of ball-arrival relevance
  reach: 4.2, // seconds of player-arrival relevance
  controlTau: 0.55, // seconds of arrival margin for a full colour flip
  looseMinSpeed: 0.8, // m/s
  looseMaxSpeed: 12.0, // m/s
  looseMinDistance: 1.6, // metres from the nearest body
  midfieldDepth: 26.0, // |ball.x| still considered midfield
  pressRadius: 18.0, // metres from the ball for a pressing outfielder
  pressMinPlayers: 3,
  ambient: 0.34, // quiet manual wash when the layer is enabled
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
  const decel = Number.isFinite(options.decel) ? options.decel : INTERCEPT.decel;
  if (speed < INTERCEPT.idleBallSpeed) {
    return dist / INTERCEPT.staticBallPace;
  }

  const ux = vx / speed;
  const uy = vy / speed;
  const along = dx * ux + dy * uy;
  const lateral = Math.abs(dx * uy - dy * ux);
  const stopDist = (speed * speed) / (2 * decel);
  if (along < -1 || along > stopDist + 1) {
    // Outside the rolling segment the ball will not get there on its own,
    // but the control field still needs a decaying reachability estimate.
    return dist / INTERCEPT.staticBallPace;
  }

  const d = Math.max(0, along);
  const under = Math.max(0, speed * speed - 2 * decel * d);
  const t = (speed - Math.sqrt(under)) / decel;
  // Off-heading cells are reachable, but a ball will not cross them as cleanly.
  return t + lateral / (speed * 0.9 + 6);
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
 * Build one control frame.
 *
 * @param {Array<{x:number,y:number,vx?:number,vy?:number,team:number,shirt:number,role?:number}>} players
 * @param {{x:number,y:number}} ball
 * @param {{vx?:number,vy?:number}} ballVel
 * @param {{possessionTeam?:number,setPiece?:boolean}} options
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
  };
  if (!ball || usable.length === 0) return empty;

  const vx = Number.isFinite(ballVel.vx) ? ballVel.vx : 0;
  const vy = Number.isFinite(ballVel.vy) ? ballVel.vy : 0;
  const cols = Math.max(1, Math.ceil((PITCH.halfLength * 2) / INTERCEPT.cell));
  const rows = Math.max(1, Math.ceil((PITCH.halfWidth * 2) / INTERCEPT.cell));
  const cellW = (PITCH.halfLength * 2) / cols;
  const cellH = (PITCH.halfWidth * 2) / rows;
  const home = new Float32Array(cols * rows);
  const away = new Float32Array(cols * rows);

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
  const horizon = INTERCEPT.horizon;
  const reachTau = INTERCEPT.reach;
  const controlTau = INTERCEPT.controlTau;

  for (let gy = 0; gy < rows; gy++) {
    const y = -PITCH.halfWidth + (gy + 0.5) * cellH;
    for (let gx = 0; gx < cols; gx++) {
      const x = -PITCH.halfLength + (gx + 0.5) * cellW;
      const tBall = ballArrivalTime(ball, vx, vy, { x, y });
      if (!Number.isFinite(tBall)) continue;

      let homeT = Infinity;
      let awayT = Infinity;
      for (const p of usable) {
        const t = playerArrivalTime(p, { x, y });
        if (p.team === 0) {
          if (t < homeT) homeT = t;
        } else if (p.team === 1 && t < awayT) {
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
        urgency * reach * (0.2 + 0.8 * certainty) * (0.72 + 0.28 * beatsBall),
      ), 0.72);
      if (strength < 0.008) continue;
      const control = 0.5 + 0.5 * Math.tanh(margin / 0.7);
      const i = gy * cols + gx;
      home[i] = strength * control;
      away[i] = strength * (1 - control);
    }
  }

  const leader = Math.abs(gap) < 0.12 ? -1 : gap > 0 ? 0 : 1;
  return {
    cols,
    rows,
    cellW,
    cellH,
    home,
    away,
    homeTime,
    awayTime,
    gap,
    leader,
    ballSpeed: Math.hypot(vx, vy),
    interceptors,
    loose: trigger.loose,
    press: trigger.press,
    trigger: trigger.trigger,
    triggerReason: trigger.reason,
  };
}
