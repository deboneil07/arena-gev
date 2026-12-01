// Match graphs: momentum/xT timeline, passing network, shot map (all Canvas,
// all renderer-side, all fed by engine getters + analysis maths).
//
// Nothing here touches the sim: graphs accumulate from the same snapshots
// the overlays use, so halftime/fulltime views are free at any seek point.

import { shotXg, xtAt, xtGain } from './analysis.js';

/**
 * Normalize the engine's u64 event cursor. wasm-bindgen exposes u64 as a JS
 * BigInt, and mixing BigInt with Number throws; unknown cursors map to -1.
 */
export function seqNumber(v) {
  return typeof v === 'bigint' ? Number(v) : (v ?? -1);
}

/**
 * Cumulative threat timeline. Feed rows drive it: completed passes add
 * xT gain, shots add xG, goals/cards mark the line. One series per team.
 */
export function createMomentumTracker() {
  let home = [];
  let away = [];
  let lastKey = -1;

  function observe(key, rows) {
    if (key === lastKey) return;
    lastKey = key;
    for (const r of rows) {
      const series = r.team === 0 ? home : r.team === 1 ? away : null;
      if (!series) continue;
      const prev = series.length ? series[series.length - 1].v : 0;
      series.push({ t: r.t, v: prev + (r.dv || 0), label: r.label, type: r.type });
    }
  }

  function reset() {
    home = [];
    away = [];
    lastKey = -1;
  }

  return { observe, reset, get home() { return home; }, get away() { return away; } };
}

/** Value of a feed row for the momentum strip (model estimates). */
export function rowValue(type, label) {
  if (type === 16) return { dv: 1.0, big: true };
  if (type === 15 || type === 13 || type === 14) return { dv: 0.12, big: true };
  if (type === 17) return { dv: 0.0, big: true };
  if (type === 1 || type === 2) return { dv: 0.015, big: false };
  return { dv: 0.0, big: false };
}

/**
 * Passing network: live positions + weighted links from completed passes.
 *
 * Two modes share one accumulator:
 * - `mesh` (match-long): every roster shirt is a node. Nodes are grouped into
 *   dynamic DEF / MID / FWD bands from live shape (see below). Links form one
 *   pass spine, not per-band cliques: nodes are grouped DEF → MID → FWD, then
 *   ordered by live attacking depth (bucketed to 2 m so a back line stays one
 *   group) and by y within the group; only consecutive nodes are connected
 *   from the first frame — no pass is needed.
 *   In a four-node network that is a-b, b-c, c-d and nothing else. A link
 *   thickens when its two players pass to each other; a cross-band pair adds
 *   weight only when the two are consecutive on the spine. The connector that
 *   crosses a band boundary belongs to the deeper node's unit, so phase
 *   spotlighting still reads the spine from back to front.
 * - `outlet` (possession-window): the same depth-ordered spine, but link
 *   weight comes from the current run of possession. The window clears on a
 *   turnover, so strengths describe the attack being watched while the base
 *   spine stays on screen from the first frame.
 *
 * Dynamic bands: a player's band follows his live attacking depth, not just
 * his listed role. Anchors are the live role-line means; a midfielder who
 * pushes beyond the forward line (plus a hysteresis margin) joins the attack
 * band and links with the strikers, and dropping back returns him to the
 * midfield — and eventually the defence — band. The same rule promotes and
 * demotes every line, so a formation change, an overlapping full-back or a
 * deep-lying forward regroups the spine automatically. Band switches need a
 * decisive crossing (BAND_HYSTERESIS_M past the boundary) and previously
 * seen shirts hold their band inside the margin, so a winger hovering on the
 * line never flaps between webs. Inverted boundaries (scrambled shapes, lone
 * outliers) collapse to one line, so depths near it keep their listed role
 * until the lines separate again.
 *
 * When the roster carries engine roles, snapshots are unit-aware: the
 * goalkeeper and unknown roles are dropped. Callers without roles keep the
 * legacy whole-team behaviour.
 */
// Link weight halves roughly every two minutes without a pass, so a pair
// that stopped combining thins back into the quiet mesh instead of staying a
// thick wire for the rest of the match.
export const NETWORK_DECAY_TAU = 180;
const WINDOW_LINK_DECAY_TAU = 90;

/** Units that own a passing web. */
export const NETWORK_UNITS = Object.freeze(['def', 'mid', 'fwd']);

/**
 * Hysteresis margin in metres for dynamic band promotion/demotion. A player
 * must be this far past the inter-line boundary to change bands, and a
 * previously seen shirt holds its band inside the margin — so a winger
 * hovering on the forward line never flaps between webs frame to frame.
 */
export const BAND_HYSTERESIS_M = 2.5;

/**
 * Pass-count thresholds for the link-strength ladder, per unit. A link with
 * decayed weight `n` sits at level 0 below `GHOST_MAX`, level 1 up to the
 * second threshold, and so on: DEF 1/4/10/22, MID 1/3/8/18, FWD 1/2/5/12.
 * Forwards brighten sooner because they see less of the ball.
 */
export const NETWORK_UNIT_THRESHOLDS = Object.freeze({
  def: Object.freeze([1, 4, 10, 22]),
  mid: Object.freeze([1, 3, 8, 18]),
  fwd: Object.freeze([1, 2, 5, 12]),
});

/** Decayed weights below this read as a zero-pass ghost thread. */
const GHOST_MAX = 0.05;

/**
 * Unit for an engine role: 2 → defenders, 3 → midfielders, 4 → attackers.
 * Goalkeepers, unknown roles and anything else own no web.
 */
export function networkUnit(role) {
  if (role === 2) return 'def';
  if (role === 3) return 'mid';
  if (role === 4) return 'fwd';
  return null;
}

/**
 * Strength level 0–4 for a decayed link weight in `unit`. Level 0 is the
 * ghost thread; levels 1–4 step up at the unit's pass thresholds.
 */
export function networkLevel(unit, n) {
  if (!Number.isFinite(n) || n <= GHOST_MAX) return 0;
  const t = NETWORK_UNIT_THRESHOLDS[unit] ?? NETWORK_UNIT_THRESHOLDS.mid;
  if (n >= t[3]) return 4;
  if (n >= t[2]) return 3;
  if (n >= t[1]) return 2;
  return 1;
}

/**
 * Live role-line anchors (oriented attacking depth) for dynamic bands, from
 * roster/touch entries carrying `{ d, roleBand }`. Missing lines extrapolate
 * 8 m beyond the nearest known line. Returns null when no entry has a usable
 * depth — the caller then falls back to listed roles.
 */
function bandAnchors(entries) {
  const ds = { def: [], mid: [], fwd: [] };
  for (const e of entries) {
    if (e.roleBand && Number.isFinite(e.d)) ds[e.roleBand].push(e.d);
  }
  if (!ds.def.length && !ds.mid.length && !ds.fwd.length) return null;
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const all = [...ds.def, ...ds.mid, ...ds.fwd];
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  let defA = ds.def.length ? mean(ds.def) : null;
  let midA = ds.mid.length ? mean(ds.mid) : null;
  let fwdA = ds.fwd.length ? mean(ds.fwd) : null;
  if (defA === null) defA = Math.min(midA ?? hi, fwdA ?? hi) - 8;
  if (fwdA === null) fwdA = Math.max(midA ?? lo, defA ?? lo) + 8;
  if (midA === null) midA = (defA + fwdA) / 2;
  return { defA, midA, fwdA };
}

/** Raw band from oriented depth: listed role wins near the boundaries. */
function rawBandFor(d, roleBand, b1, b2) {
  const M = BAND_HYSTERESIS_M;
  if (!Number.isFinite(d)) return roleBand;
  if (roleBand === 'def') {
    if (d > b1 + M) return d > b2 + M ? 'fwd' : 'mid';
    return 'def';
  }
  if (roleBand === 'fwd') {
    if (d < b2 - M) return d < b1 - M ? 'def' : 'mid';
    return 'fwd';
  }
  if (d > b2 + M) return 'fwd';
  if (d < b1 - M) return 'def';
  return 'mid';
}

/** Confirm a band switch: the depth must be decisively past the boundary. */
function confirmBandSwitch(d, from, to, b1, b2) {
  const M = BAND_HYSTERESIS_M;
  if (!Number.isFinite(d)) return false;
  if (to === 'fwd' && from !== 'fwd') return d > b2 + M;
  if (to === 'def' && from !== 'def') return d < b1 - M;
  if (to === 'mid') {
    if (from === 'fwd') return d < b2 - M;
    if (from === 'def') return d > b1 + M;
  }
  return true;
}

/**
 * Assign every entry to a dynamic band and remember it on `prev` (the
 * network's band memory, mutated in place). A role change or a new shirt
 * takes the depth-implied band at once; otherwise a switch needs a decisive
 * crossing so shirts hold their band inside the margin. Inverted boundaries
 * (scrambled shapes, single-line outliers) collapse to one line, so depths
 * near it keep their listed role until the lines separate again.
 *
 * Returns a Map of key -> band.
 */
function assignBands(entries, anchors, prev) {
  const next = new Map();
  if (!anchors) {
    for (const e of entries) {
      const band = e.roleBand ?? 'mid';
      next.set(e.key, band);
    }
    return next;
  }
  const { defA, midA, fwdA } = anchors;
  let b1 = (defA + midA) / 2;
  let b2 = (midA + fwdA) / 2;
  if (b1 > b2) {
    const m = (b1 + b2) / 2;
    b1 = m;
    b2 = m;
  }
  for (const e of entries) {
    const roleBand = e.roleBand ?? 'mid';
    const cand = rawBandFor(e.d, roleBand, b1, b2);
    const p = prev.get(e.key);
    let band = cand;
    if (p && p.role === e.role && cand !== p.band &&
        !confirmBandSwitch(e.d, p.band, cand, b1, b2)) {
      band = p.band;
    }
    prev.set(e.key, { band, role: e.role });
    next.set(e.key, band);
  }
  return next;
}

/**
 * Resolve one-intake-one-outtake nominations into displayed wires.
 *
 * Every shirt nominates at most one outtake and one intake, but several
 * shirts can pick the same partner. Nominations win strongest-first; a loser
 * retries its chain fallback once, then stays quiet. Mutual picks of the same
 * wire merge into one. Deterministic: ties break on endpoint keys.
 *
 * `nominations` are `{ from, to, weight, fallback? }` with an optional
 * `{ from, to }` chain fallback; returns the accepted directed edges as
 * `{ a, b, weight }` (weight 0 for chain fallbacks).
 */
export function resolveOneOnOne(nominations) {
  const outUsed = new Map();
  const inUsed = new Map();
  const seen = new Set();
  const accepted = [];
  const tryAdd = (a, b, weight) => {
    if (!a || !b || a === b) return false;
    const key = `${a}>${b}`;
    if (seen.has(key)) return true;
    if (outUsed.has(a) && outUsed.get(a) !== b) return false;
    if (inUsed.has(b) && inUsed.get(b) !== a) return false;
    outUsed.set(a, b);
    inUsed.set(b, a);
    seen.add(key);
    accepted.push({ a, b, weight });
    return true;
  };
  const sorted = (nominations ?? []).slice().sort((x, y) =>
    (y.weight - x.weight) ||
    (x.from < y.from ? -1 : x.from > y.from ? 1 : (x.to < y.to ? -1 : x.to > y.to ? 1 : 0)));
  for (const nom of sorted) {
    if (!nom || !nom.from || !nom.to) continue;
    if (tryAdd(nom.from, nom.to, nom.weight ?? 0)) continue;
    const fb = nom.fallback;
    if (fb) tryAdd(fb.from, fb.to, 0);
  }
  return accepted;
}

export function createPassingNetwork() {
  const touches = new Map(); // key team:shirt -> {x,y,n}
  const links = new Map(); // key from>to -> n
  const linkLast = new Map(); // key from>to -> last pass sim time
  const windowTouches = new Map();
  const windowLinks = new Map();
  const windowLinkLast = new Map();
  // Dynamic band memory: key team:shirt -> { band, role }. Bands follow live
  // depth with hysteresis, so a shirt holds its band inside the margin instead
  // of flapping when two lines run level.
  const bandOf = new Map();
  let lastTeam = null;
  let streak = 0;
  // Match-long memory is tunable from the UI; the outlet window is kept
  // shorter so a possession's shape stays responsive.
  let meshTau = NETWORK_DECAY_TAU;

  function addTouch(map, p) {
    const k = `${p.team}:${p.shirt}`;
    const t = map.get(k) ?? { x: 0, y: 0, n: 0, team: p.team, shirt: p.shirt, role: p.role };
    t.x += p.x;
    t.y += p.y;
    t.n += 1;
    // Keep the latest observed role so touch-only nodes (no roster entry)
    // can still join their unit's web. Roster roles win at snapshot time.
    if (p.role !== undefined) t.role = p.role;
    map.set(k, t);
  }

  function addLink(map, key, time) {
    map.set(key, (map.get(key) ?? 0) + 1);
    return time;
  }

  function clearWindow() {
    windowTouches.clear();
    windowLinks.clear();
    windowLinkLast.clear();
  }

  function observePass(from, to, time = null) {
    if (!from || !to) return;
    const at = Number.isFinite(time) ? time : null;
    // Both ends of a pass are touches: the passer and the receiver both need
    // a node, otherwise links to a player who has not passed yet disappear.
    addTouch(touches, from);
    addTouch(touches, to);
    const lk = `${from.team}:${from.shirt}>${to.team}:${to.shirt}`;
    addLink(links, lk, at);
    if (at !== null) linkLast.set(lk, at);
    // Retention: consecutive passes by the same team build the streak.
    if (from.team === to.team) {
      if (lastTeam === from.team && streak > 0) {
        streak += 1;
      } else {
        // New possession sequence: the outlet window starts here.
        clearWindow();
        lastTeam = from.team;
        streak = 1;
      }
      addTouch(windowTouches, from);
      addTouch(windowTouches, to);
      addLink(windowLinks, lk, at);
      if (at !== null) windowLinkLast.set(lk, at);
    } else {
      lastTeam = null;
      streak = 0;
      clearWindow();
    }
  }

  /**
   * Snapshot of the network.
   *
   * `roster` (optional) is the followed team's live squad: when supplied,
   * every listed shirt becomes a node (even with zero touches). Roster
   * entries may carry the engine `role`; when any roster role maps to a
   * unit, the snapshot is unit-aware: the goalkeeper is dropped and nodes
   * are ordered by live attacking depth into one pass spine, each tagged
   * with its dynamic DEF / MID / FWD band as `unit`.
   *
   * `mode` selects the link rule:
   * - `'mesh'` (default) is the match-long spine: consecutive nodes in depth
   *   order are linked from the first frame, and passes between the pair
   *   thicken that link. A cross-band connector takes the deeper node's
   *   unit, so phase reads run back to front;
   * - `'outlet'` keeps the same spine but weighs it from the current
   *   possession window, so the layer reads as this attack's shape while the
   *   base spine never waits for a pass.
   */
  function snapshot(topLinks = 5, team = null, roster = null, mode = 'mesh', time = null) {
    const teamFilter = team === 0 || team === 1 ? team : null;
    const outlet = mode === 'outlet';
    const sourceTouches = outlet ? windowTouches : touches;
    const sourceLinks = outlet ? windowLinks : links;
    const sourceLast = outlet ? windowLinkLast : linkLast;
    const tau = outlet ? Math.max(20, meshTau * 0.5) : meshTau;
    const at = Number.isFinite(time) ? time : null;
    // Unit-aware when the caller knows roles: any roster role that maps to
    // a unit switches the snapshot from the legacy whole-team web to one
    // depth-ordered pass spine over the outfield nodes.
    const unitMode = Array.isArray(roster) && roster.some((r) => r && networkUnit(r.role) !== null);
    const roleByKey = new Map();
    if (unitMode) {
      for (const r of roster) {
        if (!r) continue;
        roleByKey.set(`${r.team}:${r.shirt}`, r.role);
      }
    }
    const unitForKey = (key, touch) => {
      if (!unitMode) return null;
      if (roleByKey.has(key)) return networkUnit(roleByKey.get(key));
      if (touch && touch.role !== undefined) return networkUnit(touch.role);
      return null;
    };
    const weightOf = (key) => {
      const raw = sourceLinks.get(key) ?? 0;
      if (at === null || raw <= 0) return raw;
      const last = sourceLast.get(key);
      if (!Number.isFinite(last)) return raw;
      return raw * Math.exp(-Math.max(0, at - last) / tau);
    };
    const nodes = [];
    const nodeByKey = new Map();

    // Dynamic bands from live shape: roster spots use live positions (so an
    // overlapping run promotes the runner mid-attack), touch-only shirts fall
    // back to their average spot. Oriented depth puts the attack at +x for
    // both teams.
    const bandEntries = [];
    const seenEntry = new Set();
    const entryDir = (team) => (team === 1 ? -1 : 1);
    for (const r of roster ?? []) {
      if (!r) continue;
      if (teamFilter !== null && r.team !== teamFilter) continue;
      const roleBand = networkUnit(r.role);
      if (unitMode && roleBand === null) continue;
      const key = `${r.team}:${r.shirt}`;
      if (seenEntry.has(key)) continue;
      seenEntry.add(key);
      bandEntries.push({
        key,
        d: Number.isFinite(r.x) ? r.x * entryDir(r.team) : NaN,
        y: Number.isFinite(r.y) ? r.y : 0,
        shirt: r.shirt,
        role: r.role,
        roleBand,
      });
    }
    for (const [key, t] of sourceTouches) {
      if (seenEntry.has(key)) continue;
      if (teamFilter !== null && t.team !== teamFilter) continue;
      const roleBand = networkUnit(t.role);
      if (unitMode && roleBand === null) continue;
      seenEntry.add(key);
      const n = Math.max(1, t.n);
      bandEntries.push({
        key,
        d: Number.isFinite(t.x) ? (t.x / n) * entryDir(t.team) : NaN,
        y: Number.isFinite(t.y) ? t.y / n : 0,
        shirt: t.shirt,
        role: t.role,
        roleBand,
      });
    }
    const bandByKey = unitMode
      ? assignBands(bandEntries, bandAnchors(bandEntries), bandOf)
      : new Map();

    function addNode(key, fallback, fallbackUnit = null) {
      if (nodeByKey.has(key)) return;
      const t = sourceTouches.get(key);
      const unit = unitMode ? (bandByKey.get(key) ?? unitForKey(key, t) ?? fallbackUnit) : null;
      if (unitMode && unit === null) return;
      // Roster entries carry the live position, which is also what the spine
      // orders on; a touch-only shirt falls back to its average spot. Touch
      // count still feeds the ring/legacy involvement.
      const node = { ...fallback, n: t ? t.n : (fallback.n ?? 0), unit };
      nodes.push(node);
      nodeByKey.set(key, node);
    }

    for (const r of roster ?? []) {
      if (!r) continue;
      if (teamFilter !== null && r.team !== teamFilter) continue;
      const key = `${r.team}:${r.shirt}`;
      addNode(key, {
        x: Number.isFinite(r.x) ? r.x : 0,
        y: Number.isFinite(r.y) ? r.y : 0,
        n: 0,
        team: r.team,
        shirt: r.shirt,
      }, networkUnit(r.role));
    }
    for (const [key, t] of sourceTouches) {
      if (teamFilter !== null && t.team !== teamFilter) continue;
      addNode(key, {
        x: t.x / Math.max(1, t.n),
        y: t.y / Math.max(1, t.n),
        n: t.n,
        team: t.team,
        shirt: t.shirt,
      });
    }

    let out;
    let path = [];
    if (unitMode && nodes.length > 0) {
      // One pass spine: order every outfield node by live attacking depth,
      // bucketed to 2 m so a back line is one group, then by y, shirt and
      // key. Only consecutive nodes are linked. Passes count only when they
      // join that exact adjacent pair; the connector takes the deeper
      // node's unit so phase reads still run back to front.
      const keyOf = (node) => `${node.team}:${node.shirt}`;
      const depthBucket = (node) => {
        const x = Number.isFinite(node.x) ? node.x : 0;
        return Math.round((x * entryDir(node.team)) / 2);
      };
      // Unit groups first (DEF → MID → FWD), then depth then y inside each
      // group: the spine sweeps each line and crosses to the next, which
      // keeps the chain readable and matches the phase loop's back-to-front
      // order. Depth buckets keep a line together; y makes the sweep stable.
      const unitRank = { def: 0, mid: 1, fwd: 2 };
      const rankOf = (node) => unitRank[node.unit] ?? 1;
      const chain = [...nodes].sort((p, q) => {
        const rp = rankOf(p);
        const rq = rankOf(q);
        if (rp !== rq) return rp - rq;
        const dp = depthBucket(p);
        const dq = depthBucket(q);
        if (dp !== dq) return dp - dq;
        if (p.y !== q.y) return p.y - q.y;
        if (p.shirt !== q.shirt) return p.shirt - q.shirt;
        const kp = keyOf(p);
        const kq = keyOf(q);
        return kp < kq ? -1 : kp > kq ? 1 : 0;
      });
      path = chain.map(keyOf);
      out = [];
      for (let i = 0; i + 1 < chain.length; i++) {
        const deeper = chain[i];
        const a = keyOf(deeper);
        const b = keyOf(chain[i + 1]);
        out.push({
          a,
          b,
          n: weightOf(`${a}>${b}`) + weightOf(`${b}>${a}`),
          // Cross-band connectors belong to the deeper node's unit.
          unit: deeper.unit,
        });
      }
      // Node rings read spine involvement only: cross-band passes between
      // non-consecutive players change nothing anywhere on this layer.
      const involvement = new Map();
      for (const l of out) {
        involvement.set(l.a, (involvement.get(l.a) ?? 0) + l.n);
        involvement.set(l.b, (involvement.get(l.b) ?? 0) + l.n);
      }
      for (const node of nodes) node.n = involvement.get(keyOf(node)) ?? 0;
      out.sort((x, y) => x.n - y.n);
    } else if (outlet) {
      // Legacy outlet for callers without engine roles: one intake and one
      // outtake per player from the current possession window — one on one,
      // never one on many.
      const bestOut = new Map();
      const bestIn = new Map();
      for (const key of sourceLinks.keys()) {
        const n = weightOf(key);
        if (!(n > GHOST_MAX)) continue;
        const [a, b] = key.split('>');
        if (a === b) continue;
        const nodeA = nodeByKey.get(a);
        const nodeB = nodeByKey.get(b);
        if (!nodeA || !nodeB) continue;
        const curOut = bestOut.get(a);
        if (!curOut || n > curOut.n) bestOut.set(a, { b, n });
        const curIn = bestIn.get(b);
        if (!curIn || n > curIn.n) bestIn.set(b, { a, n });
      }
      const nominations = [];
      for (const [a, { b, n }] of bestOut) nominations.push({ from: a, to: b, weight: n });
      for (const [b, { a, n }] of bestIn) nominations.push({ from: a, to: b, weight: n });
      // If two players choose each other, draw one wire rather than two.
      const pairs = new Map();
      for (const { a, b, weight } of resolveOneOnOne(nominations)) {
        const pair = a < b ? `${a}|${b}` : `${b}|${a}`;
        const cur = pairs.get(pair);
        if (!cur || weight > cur.n) {
          pairs.set(pair, { a, b, n: weight, unit: null });
        }
      }
      out = [...pairs.values()].sort((x, y) => x.n - y.n);
      if (!roster || roster.length === 0) {
        out = out.slice(-Math.max(0, topLinks));
      }
    } else if (roster && roster.length > 0) {
      // Legacy whole-team mesh for callers without engine roles: one
      // undirected link per pair, zero-pass pairs included.
      const seen = new Set();
      out = [];
      for (const a of nodes) {
        for (const b of nodes) {
          if (a === b) continue;
          const ka = `${a.team}:${a.shirt}`;
          const kb = `${b.team}:${b.shirt}`;
          const pair = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
          if (seen.has(pair)) continue;
          seen.add(pair);
          out.push({ a: ka, b: kb, n: weightOf(`${ka}>${kb}`) + weightOf(`${kb}>${ka}`) });
        }
      }
      out.sort((x, y) => x.n - y.n);
    } else {
      const teamOf = (key) => Number(key.split(':')[0]);
      out = [...sourceLinks.keys()]
        .map((k) => ({ k, n: weightOf(k) }))
        .filter(({ k, n }) => {
          if (n <= 0) return false;
          if (teamFilter === null) return true;
          const [a, b] = k.split('>');
          return teamOf(a) === teamFilter && teamOf(b) === teamFilter;
        })
        .sort((a, b) => b.n - a.n)
        .slice(0, topLinks)
        .map(({ k, n }) => {
          const [a, b] = k.split('>');
          return { a, b, n };
        });
    }
    return {
      nodes,
      links: out,
      path,
      maxTouches: nodes.reduce((m, n) => Math.max(m, n.n), 0),
      maxLink: out.reduce((m, l) => Math.max(m, l.n), 0),
      streak,
      mode: outlet ? 'outlet' : 'mesh',
    };
  }

  /** Interception / turnover: end the retained sequence and its outlet window. */
  function breakRetention() {
    lastTeam = null;
    streak = 0;
    clearWindow();
  }

  function reset() {
    touches.clear();
    links.clear();
    linkLast.clear();
    bandOf.clear();
    clearWindow();
    lastTeam = null;
    streak = 0;
  }

  function setDecay(seconds) {
    const next = Number(seconds);
    if (Number.isFinite(next) && next > 0) meshTau = Math.max(20, Math.min(900, next));
  }

  return {
    observePass,
    snapshot,
    setDecay,
    get decay() { return meshTau; },
    breakRetention,
    reset,
    get retention() { return streak; },
  };
}

export { shotXg, xtAt, xtGain };
