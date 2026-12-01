import { smoothstep } from './easing.js';

/**
 * Passing-network phase sequencer: DEF → MID → FWD → whole team, looping.
 *
 * While one team holds possession the network spotlights each unit web in
 * turn — defenders, then midfielders, then attackers (wingers included),
 * then the full team — dimming out of each phase and smoothly transitioning
 * into the next. The DEF phase is live on the first possession frame: it
 * never waits for a pass. A turnover restarts the loop from DEF; without
 * possession the sequencer reports inactive and the layer stays dark.
 *
 * Pure renderer state: the app feeds wall/sim dt plus the possession and
 * followed teams, and passes the returned per-unit weights to
 * `drawPassingNetwork` via `options.phase`.
 */

/** Spotlight order; `all` lights every unit web at once. */
export const NETWORK_PHASE_ORDER = Object.freeze(['def', 'mid', 'fwd', 'all']);

export const NETWORK_PHASE_TIMING = Object.freeze({
  hold: 2.6, // seconds each phase shows at full strength
  fade: 1.2, // seconds of eased lerp into the next phase
  enter: 0, // none: the base web is on screen on the first possession frame
});

function idleResult() {
  return {
    active: false,
    phase: 'def',
    next: null,
    weights: { def: 0, mid: 0, fwd: 0 },
    alpha: 0,
  };
}

export function createNetworkPhase(options = {}) {
  const hold = options.hold ?? NETWORK_PHASE_TIMING.hold;
  const fade = options.fade ?? NETWORK_PHASE_TIMING.fade;
  const enter = options.enter ?? NETWORK_PHASE_TIMING.enter;
  let index = 0;
  let t = 0;
  let age = 0;
  let team = null;

  function addWeight(out, phase, w) {
    if (phase === 'all') {
      out.def += w;
      out.mid += w;
      out.fwd += w;
    } else {
      out[phase] += w;
    }
  }

  function update(dt, possessionTeam, displayTeam) {
    const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
    const live =
      (possessionTeam === 0 || possessionTeam === 1) && possessionTeam === displayTeam;
    if (!live || possessionTeam !== team) {
      // Lost possession, or a new team has the ball: restart from DEF.
      team = live ? possessionTeam : null;
      index = 0;
      t = 0;
      age = 0;
      if (!live) return idleResult();
    }
    age += step;
    t += step;
    const cycle = hold + Math.max(0, fade);
    while (t >= cycle) {
      t -= cycle;
      index = (index + 1) % NETWORK_PHASE_ORDER.length;
    }
    const phase = NETWORK_PHASE_ORDER[index];
    const next = NETWORK_PHASE_ORDER[(index + 1) % NETWORK_PHASE_ORDER.length];
    const weights = { def: 0, mid: 0, fwd: 0 };
    const fading = fade > 0 && t > hold;
    if (!fading) {
      addWeight(weights, phase, 1);
    } else {
      const u = smoothstep((t - hold) / fade);
      addWeight(weights, phase, 1 - u);
      addWeight(weights, next, u);
    }
    return {
      active: true,
      phase,
      next: fading ? next : null,
      weights,
      alpha: enter > 0 ? smoothstep(Math.min(1, age / enter)) : 1,
    };
  }

  function reset() {
    index = 0;
    t = 0;
    age = 0;
    team = null;
  }

  return { update, reset };
}
