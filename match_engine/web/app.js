// God's Eye View renderer.
//
// Loads the WASM engine, advances it on a fixed 60 Hz accumulator, and draws
// the 22 players + ball directly from the engine's flat render buffer using a
// zero-copy Float32Array view into WASM linear memory.

import init, { WasmMatchEngine } from './pkg/match_engine.js';
import {
  ROLE,
  applyRoles,
  attackChannels,
  attackLaneState,
  formationLabel,
  laneIndex,
  offsideLineVisible,
  raycastVision,
  visionBlockers,
  visionCone,
} from './analysis.js';
import {
  createNetworkFade,
  drawAnalysis,
  drawAttackChannels,
  drawAttackLanes,
  drawCelebrationFx,
  drawDribbleZone,
  drawEventFx,
  drawFrozenFrame,
  drawHeatmap,
  drawInterceptField,
  drawOffsideLine,
  drawPassingNetwork,
  drawRunSpaceLane,
  drawSubstitutionFx,
  drawTeamShapes,
  drawVisionCone,
  drawVisionField,
  laneTargetHits,
} from './overlays.js';
import { createSubstitutionTracker } from './transitions.js';
import { createCelebrationTracker, createFxTracker } from './sequences.js';
import { createMomentumTracker, createPassingNetwork, rowValue, seqNumber } from './graphs.js';
import { createHeatmap, createPlayerHeatStore } from './heatmap.js';
import { createMatchIndex, formatClock } from './matchIndex.js';
import { createAttackLaneTracker } from './attackLanes.js';
import { createAttackChannelTracker } from './attackChannels.js';
import { createDribbleZoneTracker, dribbleZoneGeometry } from './dribbleZone.js';
import { INTERCEPT, computeInterceptField } from './intercept.js';
import { createInterceptGL } from './interceptGL.js';
import { createTeamShapeTracker, teamShapeGeometry } from './teamShape.js';
import { createNetworkPhase } from './networkPhase.js';
import { createMinimap } from './minimap.js';
import { createHighlightTracker } from './highlights.js';
import { createClipRecorder } from './replay3d/clipStore.js';
import { createReplay3D } from './replay3d/replay3d.js';
import { createEffectController } from './effects.js';
import {
  CARRIER_RING_GAP,
  CARRIER_RING_WIDTH,
  TRAIL_SMOOTH_TAU,
  createBallTrail,
  createCarrierEmphasis,
  createCarrierRing,
  drawBallTrail,
  drawCarrierRing,
  easeTrailFade,
  nearestCarrier,
  trailFadeForSpeed,
} from './ballMotion.js';
import { TEAM_RGB } from './brand.js';
import { getVariant, resetVariants, setVariant, variantKeys, variantsOf } from './variants.js';
import { fieldTheme } from './fieldThemes.js';
import { PRESETS, clearStoredPreset, readStoredPreset, storePreset } from './presets.js';

const ENTITY_STRIDE = 6;
const PITCH_W_M = 105.0;
const PITCH_H_M = 68.0;
const FIXED_DT = 1 / 60;

// Metrics-tuned pitch drawing constants (metres).
const MARGIN = 26;
const PENALTY_DEPTH = 16.5;
const PENALTY_WIDTH = 40.32;
const GOAL_AREA_DEPTH = 5.5;
const GOAL_AREA_WIDTH = 18.32;
const CENTER_CIRCLE_R = 9.15;
const PENALTY_SPOT = 11.0;

const els = {
  canvas: document.getElementById('gev-canvas'),
  timer: document.getElementById('timer'),
  fps: document.getElementById('fps'),
  altitude: document.getElementById('altitude'),
  status: document.getElementById('status'),
  playpause: document.getElementById('playpause'),
  restart: document.getElementById('restart'),
  freezeFrame: document.getElementById('freeze-frame'),
  freezePrev: document.getElementById('freeze-prev'),
  freezeNext: document.getElementById('freeze-next'),
  labToggle: document.getElementById('lab-toggle'),
  exportFrame: document.getElementById('export-frame'),
  file: document.getElementById('file'),
  speed: document.getElementById('speed'),
  speedval: document.getElementById('speedval'),
  xmlpath: document.getElementById('xmlpath'),
  loadpath: document.getElementById('loadpath'),
  feed: document.getElementById('feed'),
  splash: document.getElementById('splash'),
  halftimeBanner: document.getElementById('halftime-banner'),
  htScore: document.getElementById('ht-score'),
  score: document.getElementById('score'),
  posshome: document.getElementById('posshome'),
  possaway: document.getElementById('possaway'),
  possval: document.getElementById('possval'),
  back5: document.getElementById('back5'),
  fwd5: document.getElementById('fwd5'),
  browse: document.getElementById('browse'),
  shuffle: document.getElementById('shuffle-effects'),
  interceptHold: document.getElementById('intercept-hold'),
  playerHeatSelect: document.getElementById('player-heat'),
  filelist: document.getElementById('filelist'),
  matchList: document.getElementById('match-list'),
  matchInfo: document.getElementById('match-info'),
  homeName: document.getElementById('homename'),
  awayName: document.getElementById('awayname'),
  analysisTeam: document.getElementById('analysis-team'),
  analysisTeamLabel: document.getElementById('analysis-team-label'),
  stage: document.getElementById('stage'),
  zoom: document.getElementById('zoom'),
  zoomval: document.getElementById('zoomval'),
  resetView: document.getElementById('reset-view'),
  laneHold: document.getElementById('lane-hold'),
  laneHoldVal: document.getElementById('lane-holdval'),
  networkDecay: document.getElementById('network-decay'),
  networkDecayVal: document.getElementById('network-decayval'),
  variantLab: document.getElementById('variant-lab'),
  variantLabDetails: document.getElementById('variant-lab-details'),
  laneTooltip: document.getElementById('lane-tooltip'),
  analysisReadout: document.getElementById('analysis-readout'),
};

const ctx = els.canvas.getContext('2d');
const effectButtons = Array.from(document.querySelectorAll('[data-effect]'));
const effects = createEffectController();
for (const button of effectButtons) {
  if (button.title) button.title += ' · Shift-click to solo';
}

/** Keep the effect bar's pressed/current state in sync with the controller. */
function syncEffectButtons() {
  const shuffleOn = effects.shuffleActive;
  for (const button of effectButtons) {
    const key = button.dataset.effect;
    button.setAttribute('aria-pressed', String(effects.isEnabled(key)));
    button.classList.toggle('shuffle-current', shuffleOn && effects.currentKey === key);
  }
  if (els.shuffle) els.shuffle.setAttribute('aria-pressed', String(shuffleOn));
}
syncEffectButtons();

const presetButtons = Array.from(document.querySelectorAll('[data-preset]'));
function clearPresetState() {
  for (const button of presetButtons) button.setAttribute('aria-pressed', 'false');
  clearStoredPreset();
}

function applyPreset(name, options = {}) {
  const keys = PRESETS[name];
  if (!keys) return;
  effects.setShuffle(false);
  for (const effect of effects.effects) effects.setEnabled(effect.key, keys.includes(effect.key));
  syncEffectButtons();
  for (const button of presetButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.preset === name));
  }
  if (!options.silent) {
    storePreset(name);
    setStatus(`Preset: ${name === 'clean' ? 'clean pitch' : name}.`);
  }
}
for (const button of presetButtons) {
  button.setAttribute('aria-pressed', String(button.dataset.preset === 'all'));
  button.addEventListener('click', () => applyPreset(button.dataset.preset));
}
const storedPreset = readStoredPreset();
if (storedPreset) applyPreset(storedPreset, { silent: true });
else applyPreset('tactical', { silent: true });

// ── Match index: roster names + replay3d event source ──
// Built once per load from the engine's analysis log. Hover labels and the
// 3D theatre's feed read from it. (The old 12-zone dribble layer and its
// panel were removed; the live dribble-gap triangle needs no index.)
let matchIndex = null;
let hoveredPlayer = null; // { team, shirt } of the body under the cursor
let hoveredLaneTargetKey = '';
let lastReadout = '';
let panning = null; // { x, y, panX, panY, moved } during a drag

/** Whole-match analysis log for the freshly loaded match (schema v1). */
function buildMatchIndex() {
  matchIndex = null;
  rebuildPlayerHeatOptions();
  if (typeof engine?.get_analysis_json !== 'function') return;
  try {
    matchIndex = createMatchIndex(JSON.parse(engine.get_analysis_json()));
  } catch (e) {
    matchIndex = null;
    console.warn('Match index unavailable:', e);
  }
  rebuildPlayerHeatOptions();
}

// ── World → screen ─────────────────────────────────────────────
// Engine x ∈ [-52.5, 52.5] (home attacks +x → right).
// Engine y ∈ [-34, 34] (flipped so metric +y is up on screen).
// Uniform pitch scale (metres → pixels) so the field is never stretched,
// with the pitch centred inside the canvas.
const PX_PER_M = Math.min(
  (els.canvas.width - 2 * MARGIN) / PITCH_W_M,
  (els.canvas.height - 2 * MARGIN) / PITCH_H_M,
);
const PITCH_PX_W = PITCH_W_M * PX_PER_M;
const PITCH_PX_H = PITCH_H_M * PX_PER_M;
const OFFSET_X = (els.canvas.width - PITCH_PX_W) / 2;
const OFFSET_Y = (els.canvas.height - PITCH_PX_H) / 2;
const CX = els.canvas.width / 2;
const CY = els.canvas.height / 2;

function toScreen(x, y) {
  return [
    OFFSET_X + (x + PITCH_W_M / 2) * PX_PER_M,
    OFFSET_Y + (PITCH_H_M / 2 - y) * PX_PER_M,
  ];
}

// ── View transform (zoom + pan) ────────────────────────────────
// One Canvas2D transform wraps every draw call — pitch, overlays and
// entities move together. At rest (zoom 1, pan 0) it is the identity, so
// `toScreen` output is bit-for-bit what it was before zooming existed.
const view = { zoom: 1, panX: 0, panY: 0 };
const VIEW_ZOOM_MAX = 2.5;

/** Apply the view transform to the pitch context (call once per frame). */
function applyViewTransform() {
  if (view.zoom === 1 && view.panX === 0 && view.panY === 0) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return;
  }
  ctx.setTransform(
    view.zoom, 0, 0, view.zoom,
    CX + view.panX - CX * view.zoom,
    CY + view.panY - CY * view.zoom,
  );
}

/** Keep the viewport's centre over the pitch so the field stays reachable. */
function clampView() {
  view.zoom = Math.min(VIEW_ZOOM_MAX, Math.max(1, view.zoom));
  if (view.zoom === 1) {
    view.panX = 0;
    view.panY = 0;
    return;
  }
  const bx = CX - view.panX / view.zoom;
  const by = CY - view.panY / view.zoom;
  const mx = PITCH_PX_W * 0.15;
  const my = PITCH_PX_H * 0.15;
  const cx = Math.min(OFFSET_X + PITCH_PX_W + mx, Math.max(OFFSET_X - mx, bx));
  const cy = Math.min(OFFSET_Y + PITCH_PX_H + my, Math.max(OFFSET_Y - my, by));
  view.panX = (CX - cx) * view.zoom;
  view.panY = (CY - cy) * view.zoom;
}

/**
 * Canvas pixels → world metres: undo the view transform, then the base
 * screen → world mapping. Exact inverse of `toScreen` + the view wrap.
 */
function fromScreen(px, py) {
  const sx = (px - CX - view.panX) / view.zoom + CX;
  const sy = (py - CY - view.panY) / view.zoom + CY;
  return [
    (sx - OFFSET_X) / PX_PER_M - PITCH_W_M / 2,
    PITCH_H_M / 2 - (sy - OFFSET_Y) / PX_PER_M,
  ];
}

/** Canvas pixels → base-screen pixels (undo the view transform only). */
function toBaseScreen(px, py) {
  return [
    (px - CX - view.panX) / view.zoom + CX,
    (py - CY - view.panY) / view.zoom + CY,
  ];
}

/** Pointer client coordinates → canvas pixel coordinates (CSS-scaled). */
function pointerToCanvas(ev) {
  const rect = els.canvas.getBoundingClientRect();
  return [
    (ev.clientX - rect.left) * (els.canvas.width / rect.width),
    (ev.clientY - rect.top) * (els.canvas.height / rect.height),
  ];
}

function drawPitch() {
  const palette = fieldTheme(getVariant('field'));
  const isFigma = getVariant('field') === 'figma' || palette.figma === true;
  if (isFigma) {
    // Football GEV Figma PitchScene, in layer order:
    // 1. vertical green gradient, 2. radial glow, 3. seven dark stripes.
    const baseGrad = ctx.createLinearGradient(0, 0, 0, els.canvas.height);
    baseGrad.addColorStop(0, '#0F2C1E');
    baseGrad.addColorStop(0.5, '#0A2117');
    baseGrad.addColorStop(1, '#071710');
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, els.canvas.width, els.canvas.height);

    const glow = ctx.createRadialGradient(
      CX, OFFSET_Y + PITCH_PX_H * 0.35, 10,
      CX, OFFSET_Y + PITCH_PX_H * 0.35, Math.max(PITCH_PX_W, PITCH_PX_H) * 0.75,
    );
    glow.addColorStop(0, 'rgba(18,55,38,0.9)');
    glow.addColorStop(1, 'rgba(7,23,16,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, els.canvas.width, els.canvas.height);

    // Seven vertical mowing stripes alternating #151623 / #1D1934.
    const stripeCount = 7;
    const stripeW = PITCH_PX_W / stripeCount;
    for (let i = 0; i < stripeCount; i++) {
      ctx.fillStyle = i % 2 === 0 ? '#151623' : '#1D1934';
      ctx.fillRect(OFFSET_X + i * stripeW, OFFSET_Y, stripeW + 0.6, PITCH_PX_H);
    }

    const line = palette.line || 'rgba(255,255,255,0.08)';
    const lw = palette.lineWidth || 0.914715;
    ctx.strokeStyle = line;
    ctx.lineWidth = lw;
    ctx.fillStyle = line;
    ctx.strokeRect(OFFSET_X, OFFSET_Y, PITCH_PX_W, PITCH_PX_H);

    ctx.beginPath();
    ctx.moveTo(CX, OFFSET_Y);
    ctx.lineTo(CX, OFFSET_Y + PITCH_PX_H);
    ctx.stroke();

    // Centre circle + spot.
    ctx.beginPath();
    ctx.arc(CX, CY, CENTER_CIRCLE_R * PX_PER_M, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(CX, CY, 2, 0, Math.PI * 2);
    ctx.fill();

    // Penalty areas + arcs.
    const paW = PENALTY_DEPTH * PX_PER_M;
    const paH = PENALTY_WIDTH * PX_PER_M;
    const paTop = (els.canvas.height - paH) / 2;
    ctx.strokeRect(OFFSET_X, paTop, paW, paH);
    ctx.strokeRect(OFFSET_X + PITCH_PX_W - paW, paTop, paW, paH);

    // Goal areas.
    const gaW = GOAL_AREA_DEPTH * PX_PER_M;
    const gaH = GOAL_AREA_WIDTH * PX_PER_M;
    const gaTop = (els.canvas.height - gaH) / 2;
    ctx.strokeRect(OFFSET_X, gaTop, gaW, gaH);
    ctx.strokeRect(OFFSET_X + PITCH_PX_W - gaW, gaTop, gaW, gaH);

    // Penalty spots.
    const spotL = OFFSET_X + PENALTY_SPOT * PX_PER_M;
    const spotR = OFFSET_X + PITCH_PX_W - PENALTY_SPOT * PX_PER_M;
    ctx.beginPath();
    ctx.arc(spotL, CY, 2, 0, Math.PI * 2);
    ctx.arc(spotR, CY, 2, 0, Math.PI * 2);
    ctx.fill();

    // Penalty arcs (9.15m from spot, outside box).
    const arcR = 9.15 * PX_PER_M;
    ctx.beginPath();
    ctx.arc(spotL, CY, arcR, -Math.PI / 2, Math.PI / 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(spotR, CY, arcR, Math.PI / 2, (3 * Math.PI) / 2);
    ctx.stroke();

    // Corner arcs.
    const cr = 1 * PX_PER_M;
    [[OFFSET_X, OFFSET_Y, 0, Math.PI / 2],
     [OFFSET_X + PITCH_PX_W, OFFSET_Y, Math.PI / 2, Math.PI],
     [OFFSET_X, OFFSET_Y + PITCH_PX_H, -Math.PI / 2, 0],
     [OFFSET_X + PITCH_PX_W, OFFSET_Y + PITCH_PX_H, Math.PI, (3 * Math.PI) / 2]].forEach(([cx, cy, a0, a1]) => {
      ctx.beginPath();
      ctx.arc(cx, cy, cr, a0, a1);
      ctx.stroke();
    });

    // Goals: 5px x 26px washes at each end.
    ctx.fillStyle = palette.goalWash || 'rgba(255,255,255,0.1)';
    const goalDepthPx = Math.max(3, 5 * (PX_PER_M / 9));
    const goalLenPx = 26 * (PX_PER_M / 9);
    ctx.fillRect(OFFSET_X - goalDepthPx, CY - goalLenPx / 2, goalDepthPx, goalLenPx);
    ctx.fillRect(OFFSET_X + PITCH_PX_W, CY - goalLenPx / 2, goalDepthPx, goalLenPx);

    // Soft vignette, kept light so the Figma glow survives.
    const grad = ctx.createRadialGradient(CX, CY, PITCH_PX_H * 0.35, CX, CY, Math.max(els.canvas.width, els.canvas.height) * 0.72);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(1, 'rgba(0,0,0,0.28)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, els.canvas.width, els.canvas.height);
    return;
  }
  // Dark, desaturated base.
  ctx.fillStyle = palette.base;
  ctx.fillRect(0, 0, els.canvas.width, els.canvas.height);

  // Mowing stripes.
  ctx.fillStyle = palette.stripe;
  const stripeW = PITCH_PX_W / 12;
  for (let i = 0; i < 12; i += 2) {
    ctx.fillRect(OFFSET_X + i * stripeW, OFFSET_Y, stripeW, PITCH_PX_H);
  }

  // Pitch fill.
  ctx.fillStyle = palette.pitch;
  ctx.fillRect(OFFSET_X, OFFSET_Y, PITCH_PX_W, PITCH_PX_H);

  ctx.strokeStyle = 'rgba(255,255,255,0.62)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(OFFSET_X, OFFSET_Y, PITCH_PX_W, PITCH_PX_H);

  ctx.beginPath();
  ctx.moveTo(CX, OFFSET_Y);
  ctx.lineTo(CX, OFFSET_Y + PITCH_PX_H);
  ctx.stroke();

  // Centre circle + spot.
  ctx.beginPath();
  ctx.arc(CX, CY, CENTER_CIRCLE_R * PX_PER_M, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(CX, CY, 2.5, 0, Math.PI * 2);
  ctx.fill();

  // Penalty areas + arcs.
  const paW = PENALTY_DEPTH * PX_PER_M;
  const paH = PENALTY_WIDTH * PX_PER_M;
  const paTop = (els.canvas.height - paH) / 2;
  ctx.strokeRect(OFFSET_X, paTop, paW, paH);
  ctx.strokeRect(OFFSET_X + PITCH_PX_W - paW, paTop, paW, paH);

  // Goal areas.
  const gaW = GOAL_AREA_DEPTH * PX_PER_M;
  const gaH = GOAL_AREA_WIDTH * PX_PER_M;
  const gaTop = (els.canvas.height - gaH) / 2;
  ctx.strokeRect(OFFSET_X, gaTop, gaW, gaH);
  ctx.strokeRect(OFFSET_X + PITCH_PX_W - gaW, gaTop, gaW, gaH);

  // Penalty spots.
  const spotL = OFFSET_X + PENALTY_SPOT * PX_PER_M;
  const spotR = OFFSET_X + PITCH_PX_W - PENALTY_SPOT * PX_PER_M;
  ctx.beginPath();
  ctx.arc(spotL, CY, 2.5, 0, Math.PI * 2);
  ctx.arc(spotR, CY, 2.5, 0, Math.PI * 2);
  ctx.fill();

  // Penalty arcs (9.15m from spot, outside box).
  const arcR = 9.15 * PX_PER_M;
  ctx.beginPath();
  ctx.arc(spotL, CY, arcR, -Math.PI / 2, Math.PI / 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(spotR, CY, arcR, Math.PI / 2, (3 * Math.PI) / 2);
  ctx.stroke();

  // Corner arcs.
  const cr = 1 * PX_PER_M;
  [[OFFSET_X, OFFSET_Y, 0, Math.PI / 2],
   [OFFSET_X + PITCH_PX_W, OFFSET_Y, Math.PI / 2, Math.PI],
   [OFFSET_X, OFFSET_Y + PITCH_PX_H, -Math.PI / 2, 0],
   [OFFSET_X + PITCH_PX_W, OFFSET_Y + PITCH_PX_H, Math.PI, (3 * Math.PI) / 2]].forEach(([cx, cy, a0, a1]) => {
    ctx.beginPath();
    ctx.arc(cx, cy, cr, a0, a1);
    ctx.stroke();
  });

  // Vignette.
  const grad = ctx.createRadialGradient(CX, CY, PITCH_PX_H * 0.3, CX, CY, Math.max(els.canvas.width, els.canvas.height) * 0.7);
  grad.addColorStop(0, 'rgba(0,0,0,0)');
  grad.addColorStop(1, 'rgba(0,0,0,0.35)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, els.canvas.width, els.canvas.height);
}

// ── State ──────────────────────────────────────────────────────
let wasm = null;
let engine = null;
let lastXml = null;
let playing = true;
let speed = 1;
let accumulator = 0;
let lastFrame = performance.now();
let fpsSmooth = 0;
let lastEventSeq = -1;
let splashTimer = null;

// ── Team overlay state ─────────────────────────────────────────
// Overlays follow possession: only one team is drawn at a time, with a short
// hold and crossfade so turnovers never flicker the whole analysis layer.
let playerRoles = [];
let lastRoleSeq = -1;
let lastRolePoll = -Infinity;
const ROLE_POLL_DT = 0.2; // re-read roles this often: formation changes are silent
let formations = ['—', '—'];
let displayTeam = 0;
let overlayTeamPrev = 0;
let possessHold = 0;
let teamBlend = 1;
let lastTeamChip = '';
const TEAM_SWITCH_DELAY = 0.35; // seconds of stable possession before switching
const TEAM_FADE = 0.18; // crossfade duration, seconds
const heat = [createHeatmap(), createHeatmap()];
let lastHeatSample = -Infinity;
const HEAT_SAMPLE_DT = 0.25;
const minimap = createMinimap(
  document.getElementById('minimap'),
  document.getElementById('minimap-title'),
);
const highlighter = createHighlightTracker(
  document.getElementById('highlight'),
  document.getElementById('highlight-title'),
);
// 3D replay clips are recorded from the same snapshots the pitch draws, at
// 10 Hz, so the experiment never seeks or re-simulates the engine.
const REPLAY_TEAM_COLORS = ['#52B4F5', '#C861D1'];
const replayRecorder = createClipRecorder({ preSecs: 15, postSecs: 15 });
const replay3d = createReplay3D({ recorder: replayRecorder, getIndex: () => matchIndex });
let offsideX = NaN;
let offsideAlpha = 0;
let offsideVisible = false;
let offsideHold = 0;
let offsideAnimT = 0;
let offsideExitT = 0;
const OFFSIDE_SMOOTH_TAU = 0.35;
const OFFSIDE_FADE_TAU = 0.25;
const OFFSIDE_DWELL = 0.5;
const OFFSIDE_FAST_TAU = 0.1; // entrance tracking until the line arrives
const OFFSIDE_TRAVEL = 0.6; // seconds of fast travel from the centre line
const OFFSIDE_GROW = 0.6; // seconds to unfold to full height (with the travel)
const OFFSIDE_SHRINK = 0.35; // seconds to fold back to a point on exit
const substitutions = createSubstitutionTracker();
const celebrations = createCelebrationTracker();
const fx = createFxTracker();
const momentum = createMomentumTracker();
const passingNet = createPassingNetwork();
const networkFade = createNetworkFade();
const networkPhase = createNetworkPhase();
let lastNetPhase = null;
let lastNetPossession = -1;
const attackLanesFx = createAttackLaneTracker();
const attackChannelsFx = createAttackChannelTracker();
const dribbleZoneFx = createDribbleZoneTracker();
let lastDribbleZone = null;
const teamShapesFx = createTeamShapeTracker();
let interceptField = null;
let lastInterceptCompute = -Infinity;
let interceptAlpha = 0;
let interceptHold = false;
let interceptGL = null;
let interceptGLTried = false;
let networkPulse = null;

const LAYER_LABELS = Object.freeze({
  visionCone: 'Vision cone',
  passLanes: 'Pass lanes',
  runChannels: 'Run channels',
  network: 'Passing network',
  heatmap: 'Heatmap',
  analysis: 'Analysis',
  ballTrail: 'Ball trail',
  carrierRing: 'Possession ring',
  field: 'Field',
});

const VARIANT_HINTS = Object.freeze({
  'visionCone:classic': 'Filled sight sector with blockers and sightlines.',
  'visionCone:soft-wedge': 'Softer wedge and a faint long field; no sightlines.',
  'visionCone:spotlight': 'Local pool of attention around the carrier only.',
  'visionCone:minimal': 'Outline and facing ray only; no wash.',
  'passLanes:classic': 'Best-conversion lane with a bright core; the rest dim.',
  'passLanes:corridor': 'Best lane plus a target chip with shirt and completion %.',
  'passLanes:ghost-trail': 'Best lane with fading trailing echoes.',
  'runChannels:classic': 'Curved run arrows with gold landings.',
  'runChannels:arrows': 'The best two runs, bright and dimmer, each with its full landing lane.',
  'runChannels:lanes': 'Wide run corridors with no arrowheads.',
  'runChannels:heat-landing': 'Only the landing zone glows; no run path.',
  'runChannels:ghosts': 'Dotted trace plus fading arrival echoes.',
  'runChannels:minimal': 'Thin trace without arrowheads or landing wash.',
  'network:outlet': 'One always-on depth-ordered pass spine, weighted by this possession; phases cycle DEF → MID → FWD → all.',
  'network:mesh': 'One always-on depth-ordered pass spine, weighted by match-long consecutive passes; phases cycle DEF → MID → FWD → all.',
  'heatmap:raster': 'Smoothed density raster.',
  'heatmap:hexbin': 'Hexagonal density bins.',
  'analysis:classic': 'Carrier ring, threat label, press ring and hull.',
  'analysis:minimal': 'Carrier ring and hull without threat text or press ring.',
  'ballTrail:white': 'Soft white streak behind the moving ball.',
  'ballTrail:team': 'Streak tinted in the carrier team colour (lab only).',
  'carrierRing:comet': 'One blended team-colour conic band spinning around the carrier.',
  'carrierRing:duo': 'Team-colour tapered arcs counter-spinning with a bright cross.',
  'carrierRing:dotted': 'Rotating dotted ring in the team colour (lab only).',
  'field:classic': 'Dark, desaturated pitch.',
  'field:broadcast': 'Brighter broadcast green.',
  'field:night': 'Very dark night-match pitch.',
  'field:figma': 'Football GEV Figma pitch: green gradient, dark stripes, grey nodes.',
});

function buildVariantLab() {
  const host = els.variantLab;
  if (!host) return;
  host.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'variant-lab-head';
  const note = document.createElement('span');
  note.textContent = 'Compare live, then keep the winner.';
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'variant-reset';
  reset.textContent = 'Reset to recommended';
  reset.addEventListener('click', () => {
    resetVariants();
    buildVariantLab();
    setStatus('Variants reset to recommended defaults.');
  });
  head.appendChild(note);
  head.appendChild(reset);
  host.appendChild(head);
  for (const layer of variantKeys()) {
    const row = document.createElement('div');
    row.className = 'variant-row';
    const label = document.createElement('span');
    label.className = 'variant-row-label';
    label.textContent = LAYER_LABELS[layer] ?? layer;
    row.appendChild(label);
    const seg = document.createElement('div');
    seg.className = 'seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', LAYER_LABELS[layer] ?? layer);
    for (const v of variantsOf(layer)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seg-btn';
      btn.textContent = v.label;
      btn.title = VARIANT_HINTS[`${layer}:${v.id}`] ?? v.label;
      btn.dataset.layer = layer;
      btn.dataset.variant = v.id;
      btn.setAttribute('aria-pressed', String(getVariant(layer) === v.id));
      btn.addEventListener('click', () => {
        if (setVariant(layer, v.id)) {
          seg.querySelectorAll('button').forEach((b) => {
            b.setAttribute('aria-pressed', String(b.dataset.variant === v.id));
          });
          setStatus(`${LAYER_LABELS[layer] ?? layer}: ${v.label}`);
        }
      });
      seg.appendChild(btn);
    }
    row.appendChild(seg);
    host.appendChild(row);
  }
}
buildVariantLab();

function setLabOpen(open, persist = true) {
  if (!els.variantLabDetails) return;
  els.variantLabDetails.hidden = !open;
  els.variantLabDetails.open = Boolean(open);
  if (els.labToggle) els.labToggle.setAttribute('aria-pressed', String(open));
  if (persist) {
    try { localStorage.setItem('gev.lab', open ? '1' : '0'); } catch { /* ignore */ }
  }
}
let labRequested = false;
try {
  labRequested = new URLSearchParams(globalThis.location?.search ?? '').get('lab') === '1'
    || (typeof localStorage !== 'undefined' && localStorage.getItem('gev.lab') === '1');
} catch { /* ignore */ }
setLabOpen(labRequested, false);
if (els.labToggle) {
  els.labToggle.addEventListener('click', () => {
    const next = Boolean(els.variantLabDetails?.hidden);
    setLabOpen(next);
    setStatus(next ? 'Variant lab opened.' : 'Variant lab hidden.');
  });
}

// Player-only heatmaps: one cumulative grid per (team, shirt), sampled with
// the team heat. `playerHeatFocus` isolates one player on the main pitch; the
// minimap rotates through individuals while nothing is focused.
const playerHeats = createPlayerHeatStore();
let playerHeatFocus = null; // { team, shirt } or null for the team wash
let minimapPlayerPick = null; // { team, shirt } rotating minimap subject
let minimapPlayerTimer = 0;
let lastMinimapPlayerTeam = -1;
// Live overlays: sample the geometry at 10 Hz, resolve endpoints every frame.
let lastLaneCompute = -Infinity;
let lastAttackLanes = { active: false, lanes: [], bestPass: null };
let lastChannelCompute = -Infinity;
let lastChannelData = [];
// Frame-to-frame velocity per team:shirt (the render buffer has no velocity).
const playerVelocity = new Map();
// Ball velocity for the intercept model, derived from the last two snapshots.
let ballMotionSample = null;
// Ball presentation: a long white trail plus a gentle marker bump and a
// white/pink possession ring on the player in possession. All live in
// ballMotion.js and are independently toggleable from the effects bar.
const ballTrail = createBallTrail();
// Smoothed 0..1 trail envelope: eased toward the speed target every frame so
// a checking ball dissolves back to the ball instead of blinking off.
let trailShown = 0;
const carrierEmphasis = createCarrierEmphasis();
const carrierRing = createCarrierRing();
const reduceMotionQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null;
let reduceMotion = reduceMotionQuery ? reduceMotionQuery.matches === true : false;
if (reduceMotionQuery && typeof reduceMotionQuery.addEventListener === 'function') {
  reduceMotionQuery.addEventListener('change', (ev) => { reduceMotion = ev.matches === true; });
}
let visionAlpha = 0;
let lastVisionCone = null;
let lastVisionField = null;
let visionFocus = null;
// Per-team last passer (link consecutive same-team rows into network edges).
const lastPasser = [{ id: '', pos: null }, { id: '', pos: null }];
// Cursor for the sequence tracker (goal mob / save puff / flag / banner
// triggers). Distinct from lastEventSeq (feed rendering). The processed-key
// set makes the scan seek-safe when the rolling feed window shifts indices.
let lastSeqSeen = -1;
const processedEvents = new Set();
let sequencesPrimed = false;
// Latest snapshots for sequence triggers (goal mob needs live positions).
let lastPlayers = [];
let lastBall = null;
let frozenFrame = null;
let possessionHistory = [];
let freezeHistoryIndex = 0;
let lastRenderedLanes = [];
// Half-time renderer choreography (engine keeps placing the kickoff; we
// overlay a walk-to-tunnel during the gap and snap to engine positions once
// the kickoff set piece arms).
let halftimeActive = false;
let halftimeStartSim = 0;
let halftimeStartPositions = [];
let halftimeBannerUntil = 0;
let halftimeKickoffReady = false;
let lastPeriod = 1;

function resetSequenceCursor() {
  lastSeqSeen = -1;
  processedEvents.clear();
  sequencesPrimed = false;
}

function resetOverlayState() {
  heat[0].reset();
  heat[1].reset();
  playerHeats.reset();
  minimapPlayerPick = null;
  minimapPlayerTimer = 0;
  lastMinimapPlayerTeam = -1;
  lastHeatSample = -Infinity;
  offsideX = NaN;
  offsideAlpha = 0;
  offsideVisible = false;
  offsideHold = 0;
  offsideAnimT = 0;
  offsideExitT = 0;
  const possession = typeof engine?.get_possession_team === 'function'
    ? engine.get_possession_team()
    : -1;
  displayTeam = possession === 1 ? 1 : 0;
  overlayTeamPrev = displayTeam;
  possessHold = 0;
  teamBlend = 1;
  lastTeamChip = '';
  lastRoleSeq = -1;
  lastRolePoll = -Infinity;
  playerRoles = [];
  formations = ['—', '—'];
  networkFade.reset();
  networkPhase.reset();
  dribbleZoneFx.reset();
  teamShapesFx.reset();
  interceptField = null;
  lastInterceptCompute = -Infinity;
  interceptAlpha = 0;
  ballMotionSample = null;
  lastNetPossession = -1;
}

/** Accumulate team and per-player positions at most every 0.25 s of match time. */
function sampleHeat(players, simTime) {
  if (simTime - lastHeatSample < HEAT_SAMPLE_DT) return;
  lastHeatSample = simTime;
  const home = [];
  const away = [];
  for (const p of players) {
    if (p.team === 0) home.push(p);
    else if (p.team === 1) away.push(p);
  }
  heat[0].sample(home);
  heat[1].sample(away);
  playerHeats.sampleAll(players);
}

/** Label for a focused body: roster name when known, else the shirt. */
function playerHeatLabel(team, shirt) {
  const entry = matchIndex ? matchIndex.playerByKey(team, shirt) : null;
  if (entry && entry.name) return `${entry.name} · #${shirt}`;
  return `#${shirt}`;
}

/**
 * Isolate one player's heatmap on the main pitch, or null for the team wash.
 * A focused player without a grid yet (bench, pre-kickoff) simply draws
 * nothing until his first sample lands.
 */
function setPlayerHeatFocus(team, shirt) {
  if (team === null || team === undefined || shirt === null || shirt === undefined) {
    playerHeatFocus = null;
  } else {
    playerHeatFocus = { team, shirt };
  }
  syncPlayerHeatSelect();
  if (playerHeatFocus) {
    const grid = playerHeats.get(team, shirt);
    const label = playerHeatLabel(team, shirt);
    setStatus(grid && grid.max > 0
      ? `Player heat: ${label}.`
      : `Player heat: ${label} — no touches recorded yet.`);
  } else {
    setStatus('Player heat cleared — team heat.');
  }
}

/** Rebuild the focus picker from the fresh roster (called per match load). */
function rebuildPlayerHeatOptions() {
  const select = els.playerHeatSelect;
  if (!select) return;
  playerHeatFocus = null;
  select.innerHTML = '';
  const teamOpt = document.createElement('option');
  teamOpt.value = '';
  teamOpt.textContent = 'Team heat';
  select.appendChild(teamOpt);
  if (!matchIndex) {
    select.disabled = true;
    return;
  }
  select.disabled = false;
  const names = [els.homeName.textContent || 'Home', els.awayName.textContent || 'Away'];
  for (const team of [0, 1]) {
    const group = document.createElement('optgroup');
    group.label = names[team];
    for (const entry of matchIndex.rosterFor(team)) {
      if (!entry || !Number.isFinite(entry.shirt) || entry.shirt <= 0) continue;
      const opt = document.createElement('option');
      opt.value = `${team}:${entry.shirt}`;
      opt.textContent = entry.name ? `#${entry.shirt} ${entry.name}` : `#${entry.shirt}`;
      group.appendChild(opt);
    }
    if (group.children.length > 0) select.appendChild(group);
  }
  syncPlayerHeatSelect();
}

/** Reflect click-to-isolate in the picker (and the focus state on the pill). */
function syncPlayerHeatSelect() {
  const select = els.playerHeatSelect;
  if (!select) return;
  select.value = playerHeatFocus ? `${playerHeatFocus.team}:${playerHeatFocus.shirt}` : '';
  select.classList.toggle('is-focused', Boolean(playerHeatFocus));
}

/**
 * Point the minimap's player-heat variation at the focused player, or rotate
 * a random subject from the followed team every ~45 s while unfocused. Grids
 * come from the store, so rotation never resets accumulated heat.
 */
function updateMinimapPlayer(players, simTime) {
  if (!minimap || !minimap.data) return;
  if (playerHeatFocus) {
    minimapPlayerPick = { ...playerHeatFocus };
    minimapPlayerTimer = simTime;
    lastMinimapPlayerTeam = playerHeatFocus.team;
  } else {
    if (lastMinimapPlayerTeam !== displayTeam) {
      lastMinimapPlayerTeam = displayTeam;
      minimapPlayerPick = null;
      minimapPlayerTimer = simTime;
    }
    const pick = minimapPlayerPick;
    const alive = pick && players.some((p) => p.team === pick.team && p.shirt === pick.shirt);
    if (!alive) minimapPlayerPick = null;
    if (!minimapPlayerPick || simTime - minimapPlayerTimer > 45) {
      const squad = players.filter((p) => p.team === displayTeam);
      minimapPlayerPick = squad.length > 0
        ? { team: displayTeam, shirt: squad[Math.floor(Math.random() * squad.length)].shirt }
        : null;
      minimapPlayerTimer = simTime;
    }
  }
  const pick = minimapPlayerPick;
  minimap.data.playerHeat = pick ? playerHeats.get(pick.team, pick.shirt) : null;
  minimap.data.chosenPlayerShirt = pick ? pick.shirt : null;
  minimap.data.chosenPlayerLabel = pick ? playerHeatLabel(pick.team, pick.shirt) : null;
}

if (els.playerHeatSelect) {
  els.playerHeatSelect.addEventListener('change', () => {
    const value = els.playerHeatSelect.value;
    if (!value) {
      setPlayerHeatFocus(null, null);
      return;
    }
    const [team, shirt] = value.split(':').map(Number);
    if (team === 0 || team === 1) setPlayerHeatFocus(team, shirt);
  });
}

/** Follow possession with hysteresis and a short crossfade. */
function updateFollowedTeam(possessionTeam, dt) {
  if (possessionTeam === 0 || possessionTeam === 1) {
    if (possessionTeam === displayTeam) {
      possessHold = 0;
    } else {
      possessHold += dt;
      if (possessHold >= TEAM_SWITCH_DELAY) {
        if (lastPlayers.length) {
          possessionHistory.push({
            time: typeof engine?.get_sim_time === 'function' ? engine.get_sim_time() : 0,
            team: displayTeam,
            ball: lastBall ? { x: lastBall.x, y: lastBall.y } : null,
            players: lastPlayers.map((p) => ({ x: p.x, y: p.y, team: p.team, shirt: p.shirt, role: p.role })),
            lanes: lastRenderedLanes.map((lane) => ({ ...lane })),
            vision: lastVisionCone
              ? {
                  apex: { ...lastVisionCone.apex },
                  facing: lastVisionCone.facing,
                  radius: lastVisionCone.radius,
                  conePoints: (lastVisionCone.conePoints ?? []).map((pt) => ({ x: pt.x, y: pt.y })),
                }
              : null,
          });
          if (possessionHistory.length > 4) possessionHistory.shift();
          freezeHistoryIndex = 0;
        }
        overlayTeamPrev = displayTeam;
        displayTeam = possessionTeam;
        possessHold = 0;
        teamBlend = 0;
        // Interception: a sustained change of possession ends the retained
        // passing sequence (the network hides immediately while the old team
        // is out of possession, and the streak resets on this switch).
        passingNet.breakRetention();
        // A new team owns a new spine: drop the fade state so the old team's
        // links never linger under the new team's colours.
        networkFade.reset();
        networkPhase.reset();
        // Transient overlays belong to the old team; never show them under
        // the new team's colours during the crossfade. Pass lanes are retained
        // as fading ghosts so a turnover reads as a handover, not a vanish.
        attackChannelsFx.reset();
        networkPulse = null;
        lastAttackLanes = { active: false, lanes: [], bestPass: null };
        lastChannelData = [];
      }
    }
  } else {
    possessHold = 0;
  }
  if (teamBlend < 1) teamBlend = Math.min(1, teamBlend + dt / TEAM_FADE);
}

function updateTeamChip() {
  if (!els.analysisTeam || !els.analysisTeamLabel) return;
  const team = displayTeam === 1 ? 1 : 0;
  const name = team === 0
    ? (els.homeName.textContent || 'Home')
    : (els.awayName.textContent || 'Away');
  const shape = formations[team];
  const label = shape && shape !== '—' ? `${name} · ${shape}` : name;
  if (label === lastTeamChip && els.analysisTeam.dataset.team === String(team)) return;
  lastTeamChip = label;
  els.analysisTeam.dataset.team = String(team);
  els.analysisTeamLabel.textContent = label;
}

function updateAnalysisReadout(hasCarrier, setPieceActive, possessionTeam) {
  if (!els.analysisReadout) return;
  let text = '';
  if (setPieceActive) {
    text = 'Set piece · overlays paused';
  } else if (hasCarrier) {
    const parts = [];
    const carrier = lastAttackLanes.carrier;
    if (carrier) parts.push(`<strong>#${carrier.shirt}</strong> on ball`);
    const coverage = lastVisionCone
      ? (lastVisionCone.visible?.length ?? 0) + (lastVisionCone.blind?.length ?? 0)
      : 0;
    if (coverage > 0 && Number.isFinite(lastVisionCone.coverage)) {
      parts.push(`vision ${Math.round(lastVisionCone.coverage * 100)}%`);
    }
    const best = lastAttackLanes.bestPass;
    if (best && best.player && Number.isFinite(best.player.shirt)) {
      parts.push(`best option <strong>#${best.player.shirt}</strong> ${Math.round((best.p ?? 0) * 100)}%`);
    }
    text = parts.join('<span class="ro-sep">·</span>');
  } else if (possessionTeam === 0 || possessionTeam === 1) {
    text = `Ball in flight · lanes held ${attackLanesFx.hold.toFixed(1)}s`;
  } else {
    text = 'Neutral phase · analysis on hold';
  }
  if (text === lastReadout) return;
  lastReadout = text;
  els.analysisReadout.innerHTML = text;
}

/**
 * Player marker path. Outfielders stay circles; keepers are upward triangles
 * with the same visual mass, readable at every zoom and unmistakable in a
 * crowd. `radius` is the circle radius the emphasis system produced.
 */
function traceBodyMarker(ctx, sx, sy, radius, isGk) {
  ctx.beginPath();
  if (!isGk) {
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    return;
  }
  const h = radius * 1.2;
  ctx.moveTo(sx, sy - h);
  ctx.lineTo(sx + h * 0.94, sy + h * 0.62);
  ctx.lineTo(sx - h * 0.94, sy + h * 0.62);
  ctx.closePath();
}

/** Draw the overlay layer for the followed team (both sides while fading). */
function drawOverlays(players, possessionTeam, setPieceActive, dt, ball, animDt = dt, shapeState = []) {
  const teams = [];
  if (teamBlend < 1 && overlayTeamPrev !== displayTeam) {
    teams.push({ team: overlayTeamPrev, alpha: 1 - teamBlend });
  }
  teams.push({ team: displayTeam, alpha: teamBlend < 1 ? teamBlend : 1 });

  const rect = { x: OFFSET_X, y: OFFSET_Y, w: PITCH_PX_W, h: PITCH_PX_H };
  if (effects.isVisible('heatmap')) {
    const focus = playerHeatFocus ? playerHeats.get(playerHeatFocus.team, playerHeatFocus.shirt) : null;
    if (playerHeatFocus) {
      // Focused mode replaces the team wash; an empty grid draws nothing.
      if (focus) drawHeatmap(ctx, rect, focus, playerHeatFocus.team, 1, getVariant('heatmap'));
    } else {
      for (const { team, alpha } of teams) {
        drawHeatmap(ctx, rect, heat[team], team, alpha, getVariant('heatmap'));
      }
    }
  }

  // Time-to-intercept control surface: below every line layer so the shaded
  // spaces never fight the pass network or the bodies. Blue and pink shares
  // are already blended per cell by the control model.
  if (effects.isVisible('intercept') && interceptField && interceptAlpha > 0.01) {
    drawInterceptField(ctx, rect, interceptField, interceptAlpha, {
      toScreen,
      players,
      ball,
      gl: interceptGL,
    });
  }

  // The defending hull is primary and the possession side ghosts behind it,
  // so the compactness read stays on the block that matters. A rapid shrink
  // while defending pulses that team's outline and area label.
  if (effects.isVisible('teamShape') && shapeState.length > 0) {
    drawTeamShapes(ctx, toScreen, shapeState, 1);
  }

  // Passing network: the team in possession, immediately — the phase loop
  // starts on the turnover, not on the follow-team crossfade. The sequencer
  // spotlights one spine segment at a time — DEF, MID, FWD, then the whole
  // team — looping until the team loses the ball.
  const possTeam = possessionTeam === 0 || possessionTeam === 1 ? possessionTeam : -1;
  if (possTeam !== lastNetPossession) {
    // New team owns a new spine: drop the fade state and the pass bead so the
    // old team's links never linger under the new team's colours.
    networkFade.reset();
    networkPulse = null;
    lastNetPossession = possTeam;
  }
  lastNetPhase = networkPhase.update(animDt, possTeam, possTeam);
  const netPhase = lastNetPhase;
  const netAlpha = netPhase.alpha;
  if (effects.isVisible('network') && netAlpha > 0.01 && netPhase.active) {
    // The live squad seeds the node set: every outfield shirt is a node, even
    // before its first touch. Roles group the nodes into DEF / MID / FWD, and
    // the spine over all of them is already connected on this first possession
    // frame.
    const roster = players
      .filter((p) => p.team === possTeam)
      .map((p) => ({ team: p.team, shirt: p.shirt, x: p.x, y: p.y, role: p.role }));
    const networkMode = getVariant('network') === 'mesh' ? 'mesh' : 'outlet';
    const simNow = typeof engine?.get_sim_time === 'function' ? engine.get_sim_time() : 0;
    const snap = passingNet.snapshot(8, possTeam, roster, networkMode, simNow);
    // Resolve nodes on the live bodies so links move with the players.
    const livePositions = new Map();
    for (const p of players) livePositions.set(`${p.team}:${p.shirt}`, { x: p.x, y: p.y });
    let netPulse = null;
    if (networkPulse) {
      const age = simNow - networkPulse.start;
      if (age >= 0 && age <= 0.7) netPulse = { ...networkPulse, progress: age / 0.7 };
      else networkPulse = null;
    }
    drawPassingNetwork(
      ctx, toScreen, snap, netAlpha, possTeam, livePositions, netPulse,
      { fade: networkFade, dt, phase: netPhase.weights },
    );
  }

  // Offside line: open play only, for the followed team in possession, and
  // only while the line is actually informative (see offsideLineVisible).
  const rawOffside = typeof engine?.get_offside_line === 'function'
    ? engine.get_offside_line()
    : NaN;
  const offsideEligible =
    (possessionTeam === 0 || possessionTeam === 1) &&
    possessionTeam === displayTeam &&
    !setPieceActive &&
    Number.isFinite(rawOffside);
  const offsideVerdict = offsideEligible
    ? offsideLineVisible({ offsideX: rawOffside, players, possessionTeam, ball })
    : { show: false, reason: 'gated' };
  if (!offsideEligible) {
    offsideVisible = false;
    offsideHold = 0;
  } else if (offsideVerdict.show !== offsideVisible) {
    // A line that drifts in and out of usefulness must not strobe: hold the
    // decision briefly before flipping, then let the alpha fade do the rest.
    offsideHold += dt;
    if (offsideHold >= OFFSIDE_DWELL) {
      offsideVisible = offsideVerdict.show;
      offsideHold = 0;
    }
  } else {
    offsideHold = 0;
  }
  const showOffside = offsideEligible && offsideVisible;
  if (showOffside) {
    offsideAnimT += animDt;
    offsideExitT = 0;
    // Entrance: the line starts at the centre line and races the back line —
    // fast tracking until it arrives, then the calm live smoothing.
    if (!Number.isFinite(offsideX)) offsideX = 0;
    else {
      const tau = offsideAnimT < OFFSIDE_TRAVEL ? OFFSIDE_FAST_TAU : OFFSIDE_SMOOTH_TAU;
      offsideX += (rawOffside - offsideX) * (1 - Math.exp(-dt / tau));
    }
  } else {
    offsideAnimT = 0;
    offsideExitT += animDt;
  }
  offsideAlpha += ((showOffside ? 1 : 0) - offsideAlpha) *
    (1 - Math.exp(-dt / OFFSIDE_FADE_TAU));
  if (!showOffside && offsideAlpha < 0.01) {
    offsideAlpha = 0;
    offsideX = NaN;
  }
  if (effects.isVisible('offside') && offsideAlpha > 0.01) {
    // Height unfolds from the centre spot while the line travels in, and folds
    // back to a point wherever it stands while it leaves.
    const growth = showOffside
      ? Math.min(1, offsideAnimT / OFFSIDE_GROW)
      : Math.max(0, 1 - offsideExitT / OFFSIDE_SHRINK);
    drawOffsideLine(ctx, toScreen, offsideX, offsideAlpha, OFFSET_Y, OFFSET_Y + PITCH_PX_H,
      { growth });
  }

  if (effects.isVisible('analysis')) {
    for (const { team, alpha } of teams) {
      // The attacking lanes + vision cone replace the static thread and
      // triangle, so the analysis layer stays legible. The carrier ring sits
      // outside both the grown body and the white/pink possession band, so no
      // two markers ever overlap.
      const ringRadius = effects.isEnabled('carrierGrow') ? 20 : 10;
      drawAnalysis(ctx, toScreen, players, team, alpha, ball, possessionTeam, { links: false, ringRadius }, getVariant('analysis'));
    }
  }
}

/** Role cache: refresh on events and by polling for silent formation changes. */
function refreshRoles(players, simNow = NaN) {
  const seq = typeof engine.get_event_seq === 'function'
    ? seqNumber(engine.get_event_seq())
    : -1;
  const pollDue = Number.isFinite(simNow) && (simNow - lastRolePoll) >= ROLE_POLL_DT;
  if (seq === lastRoleSeq && playerRoles.length === players.length && !pollDue) {
    // Player snapshots are rebuilt every frame; always re-apply the cache.
    applyRoles(players, playerRoles);
    return;
  }

  lastRoleSeq = seq;
  if (Number.isFinite(simNow)) lastRolePoll = simNow;
  const roles = new Array(players.length).fill(ROLE.UNKNOWN);
  let anyKnown = false;
  if (typeof engine.get_player_role === 'function') {
    for (let i = 0; i < players.length; i++) {
      const role = engine.get_player_role(i) | 0;
      roles[i] = role;
      if (role) anyKnown = true;
    }
  }
  if (!anyKnown) inferRoles(players, roles);

  // Formation-change rows retune roles without touching the event feed, so
  // the HUD shape must follow role changes even when the cursor is stale.
  const changed = roles.length !== playerRoles.length ||
    roles.some((r, i) => r !== playerRoles[i]);
  playerRoles = roles;
  applyRoles(players, roles);
  if (changed) {
    formations = [0, 1].map((team) =>
      formationLabel(players.filter((p) => p.team === team)),
    );
  }
}

/** Position-only fallback for an older wasm package without role getters. */
function inferRoles(players, roles) {
  for (const team of [0, 1]) {
    const dir = team === 0 ? 1 : -1;
    const squad = players
      .map((p, i) => ({ p, i }))
      .filter((entry) => entry.p.team === team)
      .sort((a, b) => b.p.x * dir - a.p.x * dir);
    const n = squad.length;
    squad.forEach((entry, rank) => {
      if (rank >= n - 1) roles[entry.i] = ROLE.GK;
      else if (rank >= n - 5) roles[entry.i] = ROLE.DEF;
      else if (rank < 3) roles[entry.i] = ROLE.FWD;
      else roles[entry.i] = ROLE.MID;
    });
  }
}

function setStatus(msg, tone = 'info') {
  els.status.textContent = msg || '';
  els.status.classList.toggle('is-success', tone === 'success');
  els.status.classList.toggle('is-warning', tone === 'warning');
  els.status.classList.toggle('is-error', tone === 'error');
}

function destroyEngine() {
  if (engine && typeof engine.free === 'function') {
    try { engine.free(); } catch { /* ignore */ }
  }
  engine = null;
}

function startEngine(xml) {
  destroyEngine();
  lastXml = xml;
  engine = new WasmMatchEngine(xml);
  accumulator = 0;
  lastEventSeq = -1;
  resetSequenceCursor();
  resetOverlayState();
  halftimeActive = false;
  halftimeStartPositions = [];
  halftimeKickoffReady = false;
  lastPeriod = typeof engine.get_current_period === 'function' ? engine.get_current_period() : 1;
  if (els.halftimeBanner) els.halftimeBanner.classList.remove('show');
  substitutions.reset();
  celebrations.reset();
  fx.reset();
  momentum.reset();
  passingNet.reset();
  networkFade.reset();
  networkPhase.reset();
  dribbleZoneFx.reset();
  lastNetPossession = -1;
  attackLanesFx.reset();
  attackChannelsFx.reset();
  lastLaneCompute = -Infinity;
  lastAttackLanes = { active: false, lanes: [], bestPass: null };
  lastChannelCompute = -Infinity;
  lastChannelData = [];
  networkPulse = null;
  playerVelocity.clear();
  visionAlpha = 0;
  lastVisionCone = null;
  lastVisionField = null;
  visionFocus = null;
  if (highlighter) { highlighter.buffer.length = 0; }
  replayRecorder.reset({ clearClips: true });
  replay3d.reset();
  lastPasser[0] = { id: '', pos: null };
  lastPasser[1] = { id: '', pos: null };
  els.feed.innerHTML = '';
  els.splash.classList.remove('show');
  els.restart.disabled = false;
  if (els.freezeFrame) els.freezeFrame.disabled = false;
  if (els.exportFrame) els.exportFrame.disabled = false;
  frozenFrame = null;
  possessionHistory = [];
  freezeHistoryIndex = 0;
  lastRenderedLanes = [];
  if (els.freezeFrame) els.freezeFrame.textContent = '❄ Freeze frame';
  syncFreezeHistoryButtons();
  ballTrail.clear();
  trailShown = 0;
  carrierEmphasis.reset();
  carrierRing.reset();
  // Label the HUD with the match metadata straight from the engine.
  els.homeName.textContent = engine.get_home_team_name() || 'Home';
  els.awayName.textContent = engine.get_away_team_name() || 'Away';
  const meta = [engine.get_competition_id(), engine.get_season(), engine.get_game_date()]
    .filter(Boolean);
  els.matchInfo.textContent = meta.length ? meta.join(' · ') : '';
  // Fresh match → fresh whole-match index.
  hoveredPlayer = null;
  buildMatchIndex();
  updateClockLabel();
  updateStats();
  setStatus(`${engine.get_duration_secs().toFixed(0)} s of match loaded`, 'success');
  playing = true;
  els.playpause.textContent = '⏸ Pause';
}

// ── Event feed + splash ────────────────────────
function teamName(t) {
  return t === 0 ? 'Home' : t === 1 ? 'Away' : '';
}

function showSplash(label, team) {
  const who = teamName(team);
  els.splash.innerHTML = `${label}${who ? `<span class="who">${who}</span>` : ''}`;
  els.splash.classList.add('show');
  if (splashTimer) clearTimeout(splashTimer);
  splashTimer = setTimeout(() => els.splash.classList.remove('show'), 2600);
}

function updateEvents() {
  if (!engine) return;
  const seq = seqNumber(engine.get_event_seq());
  if (seq === lastEventSeq) return;
  lastEventSeq = seq;

  const count = engine.get_recent_event_count();
  const rows = [];
  for (let i = count - 1; i >= Math.max(0, count - 8); i--) {
    const t = engine.get_recent_event_time(i);
    const label = engine.get_recent_event_label(i);
    const team = engine.get_recent_event_team(i);
    const notable = engine.get_recent_event_notable(i);
    const mm = String(Math.floor(t / 60)).padStart(2, '0');
    const ss = String(Math.floor(t % 60)).padStart(2, '0');
    const cls = team === 0 ? 'home' : team === 1 ? 'away' : '';
    rows.push(`<div class="row ${cls} ${notable ? 'notable' : ''}">` +
      `<span class="t">${mm}:${ss}</span><span class="lbl">${label}</span></div>`);
  }
  els.feed.innerHTML = rows.join('');

  // Highlight replay: collect notable events with a frozen frame.
  if (count > 0) {
    const i = count - 1;
    const notable = engine.get_recent_event_notable(i);
    const type = engine.get_recent_event_type(i);
    // Important event types: goals, shots, corners, penalties, fouls in final third.
    const important = notable || type === 16 || type === 13 || type === 14 || type === 15 || type === 10 || type === 4;
    if (important) {
      const t = engine.get_recent_event_time(i);
      const label = engine.get_recent_event_label(i);
      const team = engine.get_recent_event_team(i);
      const x = engine.get_last_event_origin_x();
      const y = engine.get_last_event_origin_y();
      if (highlighter) {
        highlighter.push({ t, type, label, team, players: lastPlayers.map((p) => ({ x: p.x, y: p.y, team: p.team, shirt: p.shirt })), ball: lastBall ? { x: lastBall.x, y: lastBall.y } : null, x, y });
      }
      // The 3D replay recorder owns a 15 s before / 15 s after window around
      // this event. Nearby moments upgrade the same clip instead of stacking.
      // The meta carries match-long context (heat so far, the analysis index)
      // so the 3D theatre can project the same analysis as the live GEV.
      replayRecorder.notifyEvent({
        t,
        type,
        label,
        team,
        x,
        y,
        notable,
        player: typeof engine.get_recent_event_player === 'function'
          ? engine.get_recent_event_player(i)
          : '',
        meta: {
          homeName: els.homeName.textContent || 'Home',
          awayName: els.awayName.textContent || 'Away',
          homeColor: REPLAY_TEAM_COLORS[0],
          awayColor: REPLAY_TEAM_COLORS[1],
          scoreHome: engine.get_score_home(),
          scoreAway: engine.get_score_away(),
          competition: els.matchInfo.textContent || '',
          roles: Array.isArray(playerRoles) ? playerRoles.slice() : [],
          heat: {
            home: { cols: heat[0].cols, rows: heat[0].rows, max: heat[0].max, grid: heat[0].grid.slice() },
            away: { cols: heat[1].cols, rows: heat[1].rows, max: heat[1].max, grid: heat[1].grid.slice() },
          },
          index: matchIndex,
        },
      });
    }
  }
  // Track minimap data.
  if (minimap && minimap.data) {
    minimap.data.heat.home = heat[0];
    minimap.data.heat.away = heat[1];
    if (count > 0) {
      const i = count - 1;
      const type = engine.get_recent_event_type(i);
      const team = engine.get_recent_event_team(i);
      const x = engine.get_last_event_origin_x();
      const y = engine.get_last_event_origin_y();
      const teamKey = team === 0 ? 'home' : 'away';
      if (type >= 13 && type <= 16) {
        minimap.data.shots[teamKey].push({ x, y, targetY: 0 });
      } else if (type === 1 || type === 2) {
        minimap.data.passes[teamKey].push({ x, y });
        if (Math.abs(x) > 35) minimap.data.attacks[teamKey].push({ x, y });
      } else if (type === 7 || type === 8) {
        minimap.data.tackles[teamKey].push({ x, y });
      } else if (type === 4) {
        minimap.data.setPieces.push({ x, y, team });
      }
      // Recoveries: type 8 (interception) already counted; add ball recoveries from type 74 (blocked pass).
      if (type === 74) minimap.data.recoveries[teamKey].push({ x, y });
      // Progressive passes: passes that move the ball >10m forward.
      if ((type === 1 || type === 2) && Math.abs(x) > 10) {
        minimap.data.progressive[teamKey].push({ x, y });
      }
    }
  }

  if (count > 0) {
    const i = count - 1;
    if (engine.get_recent_event_notable(i)) {
      showSplash(engine.get_recent_event_label(i), engine.get_recent_event_team(i));
    }
  }
}

// ── Scripted sequences ─────────────────────────────────
// Keys off fresh feed entries: goal mob, save puff, post ping, offside flag,
// card banner. Positions come from the live snapshots, never the feed.
function triggerSequences() {
  if (!engine || typeof engine.get_event_seq !== 'function') return;
  const seq = seqNumber(engine.get_event_seq());
  if (seq === lastSeqSeen) return;
  lastSeqSeen = seq;
  // Walk every entry not processed yet (a tick can dispatch several
  // same-second rows). On the first frame after load/seek, older rows are
  // history: mark them as seen but never replay their celebrations.
  const count = engine.get_recent_event_count();
  const firstRun = !sequencesPrimed;
  sequencesPrimed = true;
  for (let i = 0; i < count; i++) {
    const type = engine.get_recent_event_type(i);
    const team = engine.get_recent_event_team(i);
    const t = engine.get_recent_event_time(i);
    const label = engine.get_recent_event_label(i);
    const key = `${type}:${t}:${label}:${team}`;
    if (processedEvents.has(key)) continue;
    processedEvents.add(key);
    if (firstRun && i < count - 1) continue;
    const playerId = typeof engine.get_recent_event_player === 'function'
      ? engine.get_recent_event_player(i)
      : '';
    const idx = playerId && typeof engine.get_player_index_by_id === 'function'
      ? engine.get_player_index_by_id(playerId)
      : -1;
    const p = idx >= 0 && idx < lastPlayers.length ? lastPlayers[idx] : null;
    // Momentum strip + passing network observe every row.
    const { dv, big } = rowValue(type, label);
    momentum.observe(`${seq}:${i}`, [{ t, dv: team === 2 ? 0 : dv, label, type, team }]);
    void big;
    // Passing links: consecutive completed rows by the same team.
    if ((type === 1 || type === 61 || type === 83) && p && (team === 0 || team === 1)) {
      const prev = lastPasser[team];
      if (prev.id && prev.id !== playerId && prev.pos) {
        passingNet.observePass(
          { ...prev.pos, team, shirt: prev.shirt, role: prev.role },
          { ...p, shirt: p.shirt },
          t,
        );
        // Live pass feedback: one bead down the network wire and one pulse
        // down the destination attacking lane.
        networkPulse = {
          a: `${team}:${prev.shirt}`,
          b: `${team}:${p.shirt}`,
          start: t,
        };
        if (team === displayTeam) {
          const fromX = prev.pos.x;
          const toX = p.x;
          // The lanes only exist on the attacking half; a backward pass that
          // starts or ends behind halfway must not spawn a bead off-channel.
          // Do not gate on the transient carrier state: during flight the
          // receiver is often still >3.5 m away, and the lanes dim for a beat.
          const dir = team === 0 ? 1 : -1;
          if (fromX * dir >= 0 && toX * dir >= 0) {
            attackLanesFx.pulse(laneIndex(p.y), fromX, toX);
          }
        }
      }
      lastPasser[team] = { id: playerId, shirt: p.shirt, pos: { x: p.x, y: p.y }, role: p.role };
    } else if (team === 0 || team === 1) {
      lastPasser[team] = { id: '', pos: null };
    }
    if (type === 16 && p) {
      // Goal: scorer + nearest mates converge.
      const mates = lastPlayers
        .filter((q, j) => q && q.team === p.team && j !== idx)
        .map((q) => ({ ...q, d: Math.hypot(q.x - p.x, q.y - p.y) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, 3);
      celebrations.trigger({ ...p }, mates);
    } else if (type === 10 && lastBall) {
      fx.spawn('save', lastBall.x, lastBall.y);
    } else if (type === 14) {
      // Woodwork: ping at the nearest post to the ball.
      const gx = lastBall && lastBall.x >= 0 ? 52.5 : -52.5;
      const gy = lastBall && lastBall.y >= 0 ? 3.66 : -3.66;
      fx.spawn('post', gx, gy);
    } else if (type === 2 || type === 55) {
      // Offside: flag freeze at the ball (attackers hold their run).
      if (lastBall) fx.spawn('flag', lastBall.x, lastBall.y);
    }
  }
}

// Try a few sensible locations for the bundled fixture (or an explicit
// `?xml=somefile.xml` query parameter).
async function fetchDefaultXml() {
  const explicit = new URLSearchParams(location.search).get('xml');
  const candidates = [];
  if (explicit) candidates.push(explicit);
  candidates.push(
    './matches/2647319.xml',
    './2647319.xml',
  );
  for (const path of candidates) {
    try {
      const res = await fetch(path);
      if (res.ok) return await res.text();
    } catch { /* try next */ }
  }
  throw new Error('Could not fetch the match XML. Copy an .xml file into web/ and use “Load path”, or use “Load XML”.');
}

// ── Render ─────────────────────────────────────────────────────
function render(dt = 0) {
  if (effects.update(dt)) syncEffectButtons();
  // Untransformed base fill: panned margins keep the page colour instead of
  // showing stale pixels, then the view transform carries every layer.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#171437';
  ctx.fillRect(0, 0, els.canvas.width, els.canvas.height);
  applyViewTransform();
  drawPitch();
  drawGoals();
  if (!engine) return;

  // Fresh view every frame: the WASM heap may have grown during tick(),
  // which detaches any previously created TypedArray.
  const ptr = engine.get_render_buffer_ptr();
  const total = engine.get_total_entities();
  const playerCount = engine.get_player_count();
  const buffer = new Float32Array(wasm.memory.buffer, ptr, total * ENTITY_STRIDE);

  // Snapshot players once; both the overlays and the entity drawing use it.
  const players = [];
  for (let i = 0; i < playerCount; i++) {
    const o = i * ENTITY_STRIDE;
    const p = {
      x: buffer[o],
      y: buffer[o + 1],
      heading: buffer[o + 3],
      team: buffer[o + 4],
      shirt: buffer[o + 5],
      role: ROLE.UNKNOWN,
      dismissed: false,
    };
    if (typeof engine.get_is_player_dismissed === 'function') {
      try {
        p.dismissed = engine.get_is_player_dismissed(i);
      } catch { /* ignore */ }
    }
    players.push(p);
  }
  // Derive velocity from consecutive positions. The buffer carries heading
  // only, but the pass fan, corridor interception and run channels all need
  // real vx/vy to predict where bodies will be.
  const simNow = typeof engine.get_sim_time === 'function' ? engine.get_sim_time() : 0;
  for (const p of players) {
    const key = `${p.team}:${p.shirt}`;
    const prev = playerVelocity.get(key);
    const dts = prev ? simNow - prev.t : 0;
    if (prev && dts > 1e-4 && dts <= 0.5) {
      p.vx = (p.x - prev.x) / dts;
      p.vy = (p.y - prev.y) / dts;
      // A seek or a teleport must not become a 200 m/s sprint.
      const sp = Math.hypot(p.vx, p.vy);
      if (sp > 12) {
        p.vx = (p.vx / sp) * 12;
        p.vy = (p.vy / sp) * 12;
      }
      p.speed = Math.hypot(p.vx, p.vy);
      // Smoothed acceleration feeds the attacking-lane projection. It is
      // derived from frame-to-frame velocity, so a hard cut reads as a real
      // change of direction rather than a teleport spike.
      const rawAx = (p.vx - (Number.isFinite(prev.vx) ? prev.vx : 0)) / dts;
      const rawAy = (p.vy - (Number.isFinite(prev.vy) ? prev.vy : 0)) / dts;
      const k = 1 - Math.exp(-dts / 0.22);
      const ax = (Number.isFinite(prev.ax) ? prev.ax : 0) + (rawAx - (Number.isFinite(prev.ax) ? prev.ax : 0)) * k;
      const ay = (Number.isFinite(prev.ay) ? prev.ay : 0) + (rawAy - (Number.isFinite(prev.ay) ? prev.ay : 0)) * k;
      p.ax = Math.max(-12, Math.min(12, ax));
      p.ay = Math.max(-12, Math.min(12, ay));
    } else {
      p.vx = 0;
      p.vy = 0;
      p.speed = 0;
      p.ax = 0;
      p.ay = 0;
    }
    playerVelocity.set(key, {
      x: p.x,
      y: p.y,
      t: simNow,
      vx: p.vx,
      vy: p.vy,
      ax: p.ax,
      ay: p.ay,
    });
  }
  const bo = (total - 1) * ENTITY_STRIDE;
  const ball = { x: buffer[bo], y: buffer[bo + 1], z: buffer[bo + 2] };
  const prevBall = ballMotionSample;
  const ballDt = prevBall ? simNow - prevBall.t : 0;
  if (prevBall && ballDt > 1e-4 && ballDt <= 0.5) {
    let vx = (ball.x - prevBall.x) / ballDt;
    let vy = (ball.y - prevBall.y) / ballDt;
    const speed = Math.hypot(vx, vy);
    if (speed > 35) {
      vx = (vx / speed) * 35;
      vy = (vy / speed) * 35;
    }
    ball.vx = vx;
    ball.vy = vy;
  } else {
    ball.vx = 0;
    ball.vy = 0;
  }
  ballMotionSample = { x: ball.x, y: ball.y, t: simNow };
  lastPlayers = players;
  lastBall = ball;
  // Feed the 3D replay ring at 10 Hz. This is a pure JS copy of the snapshot
  // the pitch already drew; it never touches the engine.
  replayRecorder.observe(simNow, players, ball);
  replay3d.update(simNow);
  // Half-time choreography detection.
  if (engine && typeof engine.get_current_period === 'function') {
    const curPeriod = engine.get_current_period();
    if (curPeriod > lastPeriod) {
      halftimeActive = true;
      halftimeKickoffReady = false;
      halftimeStartSim = engine.get_sim_time();
      halftimeStartPositions = players.map((p) => ({ x: p.x, y: p.y, team: p.team, shirt: p.shirt }));
      halftimeBannerUntil = halftimeStartSim + 6;
      if (els.htScore) els.htScore.textContent = `${engine.get_score_home()} – ${engine.get_score_away()}`;
    }
    lastPeriod = curPeriod;
  }
  if (halftimeActive) {
    const spActive = typeof engine.get_set_piece_active === 'function' ? engine.get_set_piece_active() : false;
    const spKind = typeof engine.get_set_piece_kind === 'function' ? engine.get_set_piece_kind() : '';
    if (spActive && spKind === 'kickoff') halftimeKickoffReady = true;
    if (halftimeKickoffReady) halftimeActive = false;
  }
  // Banner show/hide.
  if (els.halftimeBanner) {
    const simT = engine ? engine.get_sim_time() : 0;
    const show = halftimeActive && simT < halftimeBannerUntil;
    els.halftimeBanner.classList.toggle('show', show);
  }

  // Drive momentum / passing network / celebrations / FX from the event feed.
  // (triggerSequences is seek-safe and no-ops when the event cursor is unchanged.)
  try { triggerSequences(); } catch (e) { /* ignore */ }

  // Substitutions are a renderer-only choreography. The tracker spots a
  // (team, shirt) change in a slot and returns the two walking ghosts; the
  // live body is hidden only while its replacement is running on.
  const subFx = substitutions.update(players, dt);
  const hiddenSlots = substitutions.hiddenSlots();

  refreshRoles(players, simNow);

  const possessionTeam =
    typeof engine.get_possession_team === 'function' ? engine.get_possession_team() : -1;
  const setPieceActive =
    typeof engine.get_set_piece_active === 'function' ? engine.get_set_piece_active() : false;

  // Keep overlays anchored to bodies the viewer can actually see: no sub
  // ghosts, no sent-off walk-offs (still rendered, never analysed).
  const dismissed = new Set();
  if (typeof engine.get_is_player_dismissed === 'function') {
    for (let i = 0; i < players.length; i++) {
      if (engine.get_is_player_dismissed(i)) dismissed.add(i);
    }
  }
  const overlayPlayers = (hiddenSlots.size > 0 || dismissed.size > 0)
    ? players.filter((_, i) => !hiddenSlots.has(i) && !dismissed.has(i))
    : players;

  try {
  updateFollowedTeam(possessionTeam, dt);
  updateTeamChip();
  if (typeof engine.get_sim_time === 'function') {
    sampleHeat(overlayPlayers, engine.get_sim_time());
    updateMinimapPlayer(overlayPlayers, engine.get_sim_time());
  }
  // Pausing freezes the transient overlay clocks (lanes, channels, network
  // phases, offside entrance) so the analyst reads a still frame.
  const overlayDt = playing ? dt : 0;

  // Intercept control field: re-score at 10 Hz, then ease the layer's own
  // strength every frame. Loose-ball and high-press frames ramp to full; the
  // rest of the time the layer stays a quiet manual wash. When the WebGL
  // surface is active it evaluates the model per pixel itself, so the CPU
  // scores only the trigger, team times and tags — the raster is skipped.
  if (interceptGL?.isLost()) {
    // A dead context falls back to the CPU raster, and a fresh one is tried
    // on the next frame — the layer never vanishes, it just gets cheaper.
    interceptGL = null;
    interceptGLTried = false;
  }
  if (!interceptGLTried) {
    interceptGLTried = true;
    interceptGL = createInterceptGL();
  }
  if (simNow - lastInterceptCompute >= 0.1) {
    lastInterceptCompute = simNow;
    interceptField = computeInterceptField(overlayPlayers, ball, ball, {
      possessionTeam,
      setPiece: setPieceActive,
      grid: interceptGL === null,
    });
  }
  const interceptTarget = interceptField
    ? interceptHold
      ? 1
      : Math.max(INTERCEPT.ambient, interceptField.trigger)
    : 0;
  const interceptTau = interceptTarget > interceptAlpha ? INTERCEPT.fadeTau : INTERCEPT.fadeOutTau;
  const teamShapeGeometries = [
    teamShapeGeometry(overlayPlayers, 0),
    teamShapeGeometry(overlayPlayers, 1),
  ];
  const teamShapeRender = teamShapesFx.update(overlayDt, teamShapeGeometries, {
    possessionTeam,
  });
  if (overlayDt > 0) {
    interceptAlpha += (interceptTarget - interceptAlpha) *
      (1 - Math.exp(-overlayDt / interceptTau));
  }
  drawOverlays(overlayPlayers, possessionTeam, setPieceActive, dt, ball, overlayDt,
    teamShapeRender);

  // Live positions for overlays that must stay attached to the players.
  const liveByKey = new Map();
  for (const p of overlayPlayers) liveByKey.set(`${p.team}:${p.shirt}`, { x: p.x, y: p.y });

  const attackDir = displayTeam === 0 ? 1 : -1;
  const carrierTeam = displayTeam;
  const teamPlayers = overlayPlayers.filter((p) => p.team === carrierTeam);
  let carrier = null;
  let bestD = Infinity;
  for (const p of teamPlayers) {
    const d = Math.hypot(p.x - ball.x, p.y - ball.y);
    if (d < bestD) { bestD = d; carrier = p; }
  }
  // A dribbler can push the ball a few metres ahead of his boots; 3.5 m still
  // identifies the man on the ball without latching onto a receiver mid-pass.
  const hasCarrier = carrier && bestD <= 3.5 && !setPieceActive;

  // Vision cone: smooth fade in/out. The alpha is deliberately continuous
  // across a carrier change — resetting it on every pass blanked the field
  // for a beat, which read as flicker at speed.
  visionAlpha += ((hasCarrier ? 1 : 0) - visionAlpha) * (1 - Math.exp(-overlayDt / 0.18));
  const opponents = overlayPlayers.filter((p) => p.team !== carrierTeam);
  if (hasCarrier) {
    // Passing options and lane scores are re-scored at 10 Hz; endpoints
    // resolve live. The same call feeds the vision focus, so the cone and the
    // channels always agree on the best available ball.
    if (simNow - lastLaneCompute >= 0.1) {
      lastLaneCompute = simNow;
      lastAttackLanes = attackLaneState(
        overlayPlayers,
        ball,
        carrierTeam,
        attackDir,
        opponents,
        carrier,
      );
    }
    // Face the best available pass (not the ball at the carrier's feet), and
    // ease the focus so the cone never snaps between receivers.
    let focusTarget = null;
    const bestPass = lastAttackLanes.bestPass;
    if (bestPass && (bestPass.p ?? 0) > 0.45) {
      const key = bestPass.player ? `${bestPass.player.team}:${bestPass.player.shirt}` : null;
      focusTarget = (key && liveByKey.get(key)) || bestPass.to;
    }
    if (focusTarget) {
      if (!visionFocus) visionFocus = { x: focusTarget.x, y: focusTarget.y };
      else {
        const k = 1 - Math.exp(-overlayDt / 0.18);
        visionFocus.x += (focusTarget.x - visionFocus.x) * k;
        visionFocus.y += (focusTarget.y - visionFocus.y) * k;
      }
    } else {
      visionFocus = null;
    }
    const teammates = teamPlayers.filter((p) => p !== carrier);
    lastVisionCone = visionCone(carrier, teammates, opponents, attackDir, visionFocus);
    // Long view: role-based reach, with every opponent (and, for a keeper,
    // his own defenders) casting a shadow across it.
    const blockers = visionBlockers(carrier, teammates, opponents);
    lastVisionField = raycastVision(carrier, blockers, attackDir, visionFocus);
  } else {
    lastAttackLanes = { active: false, lanes: [], bestPass: null };
    // Keep the last field so it fades out with the cone instead of vanishing
    // on the same frame the ball leaves the carrier.
    visionFocus = null;
  }
  if (effects.isVisible('visionCone') && lastVisionCone && visionAlpha > 0.01) {
    const visionFade = teamBlend * visionAlpha;
    const visionVariant = getVariant('visionCone');
    // The long raycast field belongs to the classic and soft variants; the
    // spotlight and minimal skins are deliberately local to the carrier.
    if (lastVisionField && (visionVariant === 'classic' || visionVariant === 'soft-wedge')) {
      const fieldFade = visionVariant === 'soft-wedge' ? visionFade * 0.45 : visionFade;
      drawVisionField(ctx, toScreen, lastVisionField, fieldFade, PX_PER_M, visionVariant);
    }
    drawVisionCone(ctx, toScreen, lastVisionCone, visionFade, visionVariant);
  }

  // Run channels are re-scored at 10 Hz and anchored to live runners.
  const ballProgress = ball.x * attackDir;
  if (!setPieceActive && ballProgress > 15 && possessionTeam === displayTeam) {
    if (simNow - lastChannelCompute >= 0.1) {
      lastChannelCompute = simNow;
      lastChannelData = attackChannels(
        overlayPlayers,
        ball,
        displayTeam,
        attackDir,
        overlayPlayers.filter((p) => p.team !== displayTeam),
      );
    }
  } else {
    lastChannelData = [];
  }

  // Pausing the sim freezes the transient overlays so an analyst can read
  // them, while the 10 Hz samplers keep the last geometry.
  const laneSet = attackLanesFx.updateLive(overlayDt, lastAttackLanes);
  lastRenderedLanes = laneSet.map((lane) => ({ ...lane, pulses: [] }));
  if (effects.isVisible('passingLanes')) {
    drawAttackLanes(ctx, toScreen, laneSet, teamBlend, getVariant('passLanes'), displayTeam, (t) => {
      const live = liveByKey.get(`${t.team}:${t.shirt}`);
      return live ?? t;
    });
  }
  const channelSet = attackChannelsFx.updateLive(overlayDt, lastChannelData, (ch) => {
    const key = ch.player ? `${ch.player.team}:${ch.player.shirt}` : null;
    return (key && liveByKey.get(key)) || ch.from;
  });
  if (effects.isVisible('attackChannels')) {
    const runVariant = getVariant('runChannels');
    drawAttackChannels(ctx, toScreen, channelSet, teamBlend, runVariant, displayTeam);
    // The arrows default also highlights the lane with the most probable gaps
    // and run spaces; the lab alternates stay pure.
    if (runVariant === 'arrows') drawRunSpaceLane(ctx, toScreen, channelSet, teamBlend, displayTeam);
  }

  // Dribble-gap triangle: live attack-half tracking of the possession
  // carrier plus the widest defender pair ahead of him, with a slow fade-out
  // that follows the held three players once the zone stops qualifying.
  let zoneTarget = null;
  if (!setPieceActive && (possessionTeam === 0 || possessionTeam === 1)) {
    zoneTarget = dribbleZoneGeometry(
      overlayPlayers, ball, possessionTeam, possessionTeam === 0 ? 1 : -1);
  }
  lastDribbleZone = dribbleZoneFx.update(overlayDt, zoneTarget, overlayPlayers);
  if (effects.isVisible('dribbles') && lastDribbleZone) {
    drawDribbleZone(ctx, toScreen, lastDribbleZone);
  }

  updateAnalysisReadout(hasCarrier, setPieceActive, possessionTeam);

  if (minimap) minimap.update(performance.now() / 1000);
  if (highlighter) highlighter.update(performance.now() / 1000, engine ? engine.get_sim_time() : 0);

  if (frozenFrame) drawFrozenFrame(ctx, toScreen, frozenFrame, 0.9);

  // The walk-off / walk-on pair sits above the tactical wash but below the
  // ball, so a substitute crossing the touchline never hides the ball.
  drawSubstitutionFx(ctx, toScreen, subFx);

  // Scripted pitch theatre (goal mob, save puff, post ping, offside flag).
  const celebFx = celebrations.update(players, ball, dt);
  if (celebFx) drawCelebrationFx(ctx, toScreen, celebFx);
  drawEventFx(ctx, toScreen, fx.update(dt));
  } catch (overlayError) {
    // A failed optional overlay must never hide the 22 bodies and the ball.
    console.error('Overlay error', overlayError);
    setStatus(`Overlay error: ${overlayError && overlayError.message ? overlayError.message : overlayError}`, 'error');
    ctx.globalAlpha = 1;
    ctx.filter = 'none';
    ctx.globalCompositeOperation = 'source-over';
    ctx.setLineDash([]);
  }

  // Core entities are drawn outside the optional-overlay try block so a new
  // analytical layer can fail without taking the match picture down with it.
  ctx.globalAlpha = 1;
  ctx.filter = 'none';
  ctx.globalCompositeOperation = 'source-over';
  ctx.setLineDash([]);

  // ── Ball presentation: trail history + carrier emphasis ───────
  // Wall-clock time keeps the trail the same visual length at every playback
  // speed; pausing freezes it instead of letting it evaporate while the
  // analyst is reading the frame. The 1.5 s history makes the streak scale
  // with speed (a soft pass leaves a short tail, a driven shot a very long
  // one), and the eased fade dissolves it back to the ball on the check.
  const trailOn = effects.isEnabled('ballTrail') && !reduceMotion;
  if (trailOn) {
    const nowMs = performance.now();
    if (playing) {
      ballTrail.push(ball, nowMs);
      ballTrail.prune(nowMs);
      trailShown = easeTrailFade(trailShown, trailFadeForSpeed(ballTrail.speed()), dt, TRAIL_SMOOTH_TAU);
    }
  } else {
    ballTrail.clear();
    trailShown = 0;
  }

  // The emphasis follows the ball itself, not the followed team: whichever
  // shirt is at the ball grows, and the previous carrier eases back. The
  // halftime walk-off is drawn from different positions than the engine
  // reports, so no body is emphasised while the choreography runs.
  const growOn = effects.isEnabled('carrierGrow');
  const ballCarrier = growOn && !halftimeActive ? nearestCarrier(overlayPlayers, ball) : null;
  const carrierKey = ballCarrier ? `${ballCarrier.team}:${ballCarrier.shirt}` : null;
  const visibleKeys = [];
  for (let i = 0; i < players.length; i++) {
    if (hiddenSlots.has(i)) continue;
    visibleKeys.push(`${players[i].team}:${players[i].shirt}`);
  }
  // `dt` is wall time, so the radius settles even while the sim is paused and
  // never waits for playback to resume before shrinking the old carrier.
  carrierEmphasis.update(growOn ? carrierKey : null, visibleKeys, dt, { snap: reduceMotion });
  // The ring's spin is match-playback time: pausing freezes it, and reduced
  // motion keeps a fixed angle so the band still marks the carrier.
  if (!reduceMotion) carrierRing.update(playing ? dt : 0);
  const ringVariant = getVariant('carrierRing');
  const ringSpan = carrierEmphasis.emphasis - carrierEmphasis.base;

  // Dribble-zone cast: the carrier and the two defenders in the open gap are
  // highlighted in their own primary colours while the zone is on screen, so
  // the triangle reads as an attacker against a defence rather than three
  // anonymous grey dots. Alpha follows the zone fade.
  const dribbleActive = effects.isVisible('dribbles')
    && lastDribbleZone
    && (lastDribbleZone.alpha ?? 0) > 0.01;
  const dribbleKeys = new Map();
  if (dribbleActive) {
    for (const v of [lastDribbleZone.a, lastDribbleZone.d1, lastDribbleZone.d2]) {
      if (v && Number.isFinite(v.team) && Number.isFinite(v.shirt)) {
        dribbleKeys.set(`${v.team}:${v.shirt}`, lastDribbleZone.alpha ?? 1);
      }
    }
  }

  for (let i = 0; i < players.length; i++) {
    if (hiddenSlots.has(i)) continue;
    const p = players[i];
    const markerRadius = carrierEmphasis.get(`${p.team}:${p.shirt}`);
    const zoneGlow = dribbleKeys.get(`${p.team}:${p.shirt}`) ?? 0;
    // Ownership alpha for the possession ring: 0 at the base radius, 1 at full
    // carrier size, smooth-stepped so the old ring fades as the new one grows.
    // Not gated on the toggle, so switching Carrier grow off fades the ring out
    // with the shrinking body instead of popping it away.
    const growT = ringSpan > 0
      ? Math.max(0, Math.min(1, (markerRadius - carrierEmphasis.base) / ringSpan))
      : 0;
    const ringAlpha = growT * growT * (3 - 2 * growT);
    let px = p.x, py = p.y;
    if (halftimeActive && halftimeStartPositions[i]) {
      const simT = engine.get_sim_time();
      const span = Math.max(1, halftimeBannerUntil - halftimeStartSim); // ~6s walk
      // walk duration = banner duration window; extend to gap
      const walkDur = Math.max(6, (halftimeStartPositions.length ? 12 : 6));
      const progress = Math.min(1, Math.max(0, (simT - halftimeStartSim) / walkDur));
      const sp = halftimeStartPositions[i];
      const tunnelX = p.team === 0 ? -56 : 56;
      const tunnelY = (p.shirt % 11) * 5 - 25; // spread
      px = sp.x + (tunnelX - sp.x) * progress;
      py = sp.y + (tunnelY - sp.y) * progress;
      // small vertical bob
      py += Math.sin(progress * Math.PI * 4 + i) * 0.4 * (1 - progress);
    }
    const [sx, sy] = toScreen(px, py);

    // Football GEV Figma nodes: 10px dots, no numbers, no shadows.
    // - Default outfield: grey #4F547D circles (home hollow, away solid).
    // - GK on both ends: team-coloured upward triangles (blue home / pink
    //   away), so the keeper is distinguishable from the outfield circles.
    // - Ball carrier: always team colour + outer ring in the same colour;
    const isGk = p.role === ROLE.GK || p.shirt === 1;
    const isCarrier = ballCarrier && p.team === ballCarrier.team && p.shirt === ballCarrier.shirt;
    const homeCol = '#52B4F5';
    const awayCol = '#C861D1';
    const teamCol = p.team === 0 ? homeCol : awayCol;
    const greyCol = '#4F547D';
    const special = isGk || isCarrier;
    const figmaField = getVariant('field') === 'figma';

    if (!special && p.team === 0) {
      // Home outfield: hollow grey outline (Figma Ellipse 24/25/27/28/29/30/26).
      traceBodyMarker(ctx, sx, sy, markerRadius, false);
      ctx.strokeStyle = greyCol;
      ctx.lineWidth = 3;
      ctx.stroke();
    } else if (!special) {
      // Away outfield: solid grey dot (Figma Ellipse 31/32/39/35/36/37/38/33/34).
      traceBodyMarker(ctx, sx, sy, markerRadius, false);
      ctx.fillStyle = greyCol;
      ctx.fill();
    } else if (isCarrier) {
      // Carrier: solid team colour + Figma halo + outer circular border.
      // Halo: 16px circle, 2px border at 10% team colour (Ellipse 29).
      // A keeper who carries the ball keeps the triangle body inside the halo.
      ctx.beginPath();
      ctx.arc(sx, sy, markerRadius + CARRIER_RING_GAP, 0, Math.PI * 2);
      ctx.strokeStyle = p.team === 0 ? 'rgba(82,180,245,0.1)' : 'rgba(200,97,209,0.4)';
      ctx.lineWidth = 2;
      ctx.stroke();
      traceBodyMarker(ctx, sx, sy, markerRadius, isGk);
      ctx.fillStyle = teamCol;
      ctx.fill();
    } else {
      // GK without the ball: solid team-colour triangle, no halo, no ring.
      traceBodyMarker(ctx, sx, sy, markerRadius, true);
      ctx.fillStyle = teamCol;
      ctx.fill();
    }

    // Dribble-zone cast: the three involved players wear their own primary
    // colour instead of grey while the triangle is on screen. The carrier is
    // already team-coloured; this brings the two defenders (and the carrier
    // when Carrier grow is off) into the same read, with a soft outer ring.
    if (!special && zoneGlow > 0.01) {
      ctx.save();
      ctx.globalAlpha = Math.min(1, zoneGlow);
      traceBodyMarker(ctx, sx, sy, markerRadius, false);
      ctx.fillStyle = teamCol;
      ctx.fill();
      // Cover the hollow home outline as well as the solid away dot.
      ctx.strokeStyle = teamCol;
      ctx.lineWidth = p.team === 0 ? 3 : 1.2;
      ctx.stroke();
      ctx.globalAlpha = Math.min(1, 0.56 * zoneGlow);
      ctx.beginPath();
      ctx.arc(sx, sy, markerRadius + 4, 0, Math.PI * 2);
      ctx.strokeStyle = teamCol;
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();
      ctx.globalAlpha = 1;
    }

    // Possession ring: team-colour outer circular border for the carrier only.
    // Figma = static 2px solid ring; other fields keep the lab ring variant.
    if (isCarrier && ringAlpha > 0.01) {
      if (figmaField) {
        ctx.beginPath();
        ctx.arc(sx, sy, markerRadius + CARRIER_RING_GAP, 0, Math.PI * 2);
        ctx.strokeStyle = teamCol;
        ctx.lineWidth = CARRIER_RING_WIDTH;
        ctx.globalAlpha = Math.max(ringAlpha, 0.85);
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else {
        const teamRgb = TEAM_RGB[p.team === 1 ? 'away' : 'home'].join(',');
        drawCarrierRing(ctx, sx, sy, {
          radius: markerRadius + CARRIER_RING_GAP,
          width: CARRIER_RING_WIDTH,
          alpha: Math.max(ringAlpha, 0.85),
          angle: reduceMotion ? 0.9 : carrierRing.angle,
          variant: ringVariant,
          rgb: teamRgb,
        });
      }
    }
  }

  // Ball trail: a long soft streak under the ball, drawn from the real
  // trajectory so passes that bend in the air bend the line with them. The
  // history is long, so the streak stretches with speed, and the eased fade
  // shrinks it smoothly back to the ball as play checks. White by default;
  // the lab can tint it in the carrier's team colour.
  if (trailOn && trailShown > 0.02) {
    const trailTeam = ballCarrier ? ballCarrier.team
      : possessionTeam === 0 || possessionTeam === 1 ? possessionTeam : displayTeam;
    const trailColor = getVariant('ballTrail') === 'team'
      ? (trailTeam === 1 ? '#C861D1' : '#52B4F5')
      : '#ffffff';
    drawBallTrail(ctx, toScreen, ballTrail.points, { fade: trailShown, color: trailColor });
  }

  // Ball (pinned to the final slot by the buffer layout).
  const [bsx, bsy] = toScreen(ball.x, ball.y);
  const bz = ball.z;

  if (bz > 0.05) {
    const shadowSize = Math.max(2.4, 4.8 - bz * 0.3);
    ctx.beginPath();
    ctx.ellipse(bsx + bz * 1.2, bsy + bz * 1.2, shadowSize * 1.5, shadowSize, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.fill();
  }

  const ballRadius = 3.5 + Math.min(bz * 0.6, 3.0);
  ctx.save();
  ctx.shadowColor = 'rgba(255,255,255,0.55)';
  ctx.shadowBlur = 8;
  ctx.beginPath();
  ctx.arc(bsx, bsy - bz * 3.0, ballRadius, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.restore();
  ctx.beginPath();
  ctx.arc(bsx, bsy - bz * 3.0, ballRadius, 0, Math.PI * 2);
  ctx.strokeStyle = '#060310';
  ctx.lineWidth = 1;
  ctx.stroke();

  drawHoveredPlayer();

  els.altitude.textContent = bz.toFixed(1);
  try { drawMomentum(); } catch (e) { /* ignore */ }
}

/**
 * Ring + name over the body under the cursor: the pitch's affordance for
 * "click me to isolate this player's heatmap". Drawn last so it sits on top.
 */
function drawHoveredPlayer() {
  if (!hoveredPlayer) return;
  const hp = lastPlayers.find(
    (p) => p.team === hoveredPlayer.team && p.shirt === hoveredPlayer.shirt,
  );
  if (!hp) {
    hoveredPlayer = null;
    return;
  }
  const [hx, hy] = toScreen(hp.x, hp.y);
  const entry = matchIndex?.playerByKey(hp.team, hp.shirt);
  const label = entry?.name ? `${entry.name} · #${hp.shirt}` : `#${hp.shirt}`;
  // Keep the hover affordance outside the possession ring when the cursor is
  // on the carrier, and only slightly larger than the body otherwise.
  const hoverRadius = carrierEmphasis.get(`${hp.team}:${hp.shirt}`) + 7;
  const hoverRgb = TEAM_RGB[hp.team === 1 ? 'away' : 'home'].join(',');
  ctx.save();
  ctx.beginPath();
  ctx.arc(hx, hy, hoverRadius, 0, Math.PI * 2);
  ctx.strokeStyle = `rgba(${hoverRgb},0.95)`;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.font = 'bold 11px Manrope, ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const tw = ctx.measureText(label).width;
  const boxW = tw + 14;
  const boxH = 18;
  // Flip below the ring at the top edge, and clamp inside the canvas, so
  // hovering a body on the touchline never clips the label.
  const boxY = hy - 34 < 4 ? hy + 16 : hy - 34;
  const boxX = Math.max(2, Math.min(els.canvas.width - boxW - 2, hx - boxW / 2));
  ctx.fillStyle = 'rgba(23,20,55,0.94)';
  ctx.fillRect(boxX, boxY, boxW, boxH);
  ctx.strokeStyle = `rgba(${hoverRgb},0.9)`;
  ctx.lineWidth = 1;
  ctx.strokeRect(boxX, boxY, boxW, boxH);
  ctx.fillStyle = '#F5F5F5';
  ctx.fillText(label, boxX + boxW / 2, boxY + boxH / 2 + 0.5);
  ctx.restore();
}

function drawGoals() {
  const depth = 1.9; // metres of net behind the line
  const halfW = 3.66;
  for (const side of [-1, 1]) {
    const x0 = side * (PITCH_W_M / 2);
    const x1 = side * (PITCH_W_M / 2 + depth);
    const [sx0, syT] = toScreen(x0, halfW);
    const [sx1, syB] = toScreen(x1, -halfW);
    const left = Math.min(sx0, sx1), top = Math.min(syT, syB);
    const w = Math.abs(sx1 - sx0), h = Math.abs(syB - syT);
    ctx.save();
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fillRect(left, top, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 2;
    ctx.strokeRect(left, top, w, h);
    // Net mesh.
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 1;
    const cols = 5, rows = 4;
    for (let i = 1; i < cols; i++) {
      const gx = left + (w * i) / cols;
      ctx.beginPath(); ctx.moveTo(gx, top); ctx.lineTo(gx, top + h); ctx.stroke();
    }
    for (let j = 1; j < rows; j++) {
      const gy = top + (h * j) / rows;
      ctx.beginPath(); ctx.moveTo(left, gy); ctx.lineTo(left + w, gy); ctx.stroke();
    }
    ctx.restore();
  }
}

function updateStats() {
  if (!engine) return;
  els.score.textContent = `${engine.get_score_home()} – ${engine.get_score_away()}`;
  const ph = engine.get_possession_home();
  els.posshome.style.width = `${(ph * 100).toFixed(0)}%`;
  els.possaway.style.width = `${((1 - ph) * 100).toFixed(0)}%`;
  els.possval.textContent = `${(ph * 100).toFixed(0)}%`;
}

/** HUD match clock — shared by playback and seeks, so they never disagree. */
function updateClockLabel() {
  if (!engine) return;
  const t = engine.get_sim_time();
  els.timer.textContent = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
}

// ── Momentum strip (sidebar canvas) ──────────────────────────
// Cumulative model-estimate threat per team; goals/shot/card ticks mark it.
let lastMomentumDraw = 0;
function drawMomentum() {
  const el = document.getElementById('momentum');
  if (!el) return;
  const now = performance.now();
  if (now - lastMomentumDraw < 500) return;
  lastMomentumDraw = now;
  const c = el.getContext('2d');
  const W = el.width;
  const H = el.height;
  c.clearRect(0, 0, W, H);
  const series = [momentum.home, momentum.away];
  const colors = ['#52B4F5', '#C861D1'];
  const all = series.flat();
  if (all.length < 2) {
    c.fillStyle = 'rgba(115,115,115,0.8)';
    c.font = '10px Manrope, ui-sans-serif, system-ui, sans-serif';
    c.textAlign = 'center';
    c.fillText('momentum builds as the match plays', W / 2, H / 2);
    return;
  }
  const t0 = all[0].t;
  const t1 = Math.max(all[all.length - 1].t, t0 + 1);
  let vmax = 0.5;
  for (const s of series) for (const r of s) vmax = Math.max(vmax, r.v);
  const X = (t) => 6 + ((t - t0) / (t1 - t0)) * (W - 12);
  const Y = (v) => H - 8 - (v / vmax) * (H - 20);
  c.strokeStyle = 'rgba(81,70,138,0.8)';
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(0, Y(0));
  c.lineTo(W, Y(0));
  c.stroke();
  series.forEach((s, k) => {
    if (!s.length) return;
    c.strokeStyle = colors[k];
    c.lineWidth = 1.6;
    c.beginPath();
    c.moveTo(X(s[0].t), Y(s[0].v));
    for (const r of s) c.lineTo(X(r.t), Y(r.v));
    c.stroke();
    // Event ticks: goals big, shots/cards small, with bloom.
    for (const r of s) {
      const big = r.type === 16 || r.type === 17;
      const isShot = r.type === 13 || r.type === 14 || r.type === 15;
      const pulse = 1 + 0.35 * Math.sin((performance.now() / 1000) * 4 + r.t);
      // bloom
      if (big || isShot) {
        const bloomR = (big ? 7 : 4) * pulse;
        const g = c.createRadialGradient(X(r.t), Y(r.v), 0, X(r.t), Y(r.v), bloomR);
        g.addColorStop(0, big ? 'rgba(200,97,209,0.55)' : 'rgba(229,168,232,0.4)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        c.fillStyle = g;
        c.beginPath();
        c.arc(X(r.t), Y(r.v), bloomR, 0, Math.PI * 2);
        c.fill();
      }
      c.fillStyle = big ? colors[k] : (isShot ? 'rgba(229,168,232,0.9)' : 'rgba(115,115,115,0.9)');
      c.beginPath();
      c.arc(X(r.t), Y(r.v), (big ? 3 : 1.6) * pulse, 0, Math.PI * 2);
      c.fill();
    }
  });
}

// ── Main loop (fixed-step accumulator) ─────────────────────────
function loop(now) {
  try {
    const frame = Math.min((now - lastFrame) / 1000, 0.1);
    lastFrame = now;

    if (frame > 0) {
      const inst = 1 / frame;
      fpsSmooth = fpsSmooth === 0 ? inst : fpsSmooth * 0.9 + inst * 0.1;
      els.fps.textContent = fpsSmooth.toFixed(0);
    }

    if (engine && playing) {
      accumulator += frame * speed;
      let steps = 0;
      // Cap catch-up steps to avoid a spiral of death on slow frames.
      while (accumulator >= FIXED_DT && steps < 8) {
        engine.tick(FIXED_DT);
        accumulator -= FIXED_DT;
        steps++;
      }
      if (accumulator > FIXED_DT * 8) accumulator = 0;

      updateClockLabel();
      updateEvents();
      updateStats();

      // Full time: stop advancing so the pitch freezes on a finished match.
      if (engine.get_is_finished()) {
        playing = false;
        els.playpause.textContent = '▶ Play';
        setStatus('Full time — all events played.', 'success');
      }
    }

    render(frame);
  } catch (e) {
    setStatus(`Frame error: ${e && e.message ? e.message : e}`, 'error');
  } finally {
    requestAnimationFrame(loop);
  }
}
for (const button of effectButtons) {
  button.addEventListener('click', (ev) => {
    const key = button.dataset.effect;
    if (ev.shiftKey) {
      // Solo: one layer, everything else off. Shift-click again returns to All.
      const solo = effects.effects.filter((effect) => effects.isEnabled(effect.key)).length === 1
        && effects.isEnabled(key);
      if (solo) for (const effect of effects.effects) effects.setEnabled(effect.key, true);
      else for (const effect of effects.effects) effects.setEnabled(effect.key, effect.key === key);
      effects.setShuffle(false);
      syncEffectButtons();
      clearPresetState();
      setStatus(solo ? 'All layers restored.' : `Solo: ${button.textContent.trim()}.`);
      return;
    }
    effects.toggleEnabled(key);
    syncEffectButtons();
    clearPresetState();
  });
}
if (els.shuffle) {
  els.shuffle.addEventListener('click', () => {
    effects.toggleShuffle();
    syncEffectButtons();
    clearPresetState();
  });
}
if (els.interceptHold) {
  els.interceptHold.addEventListener('click', () => {
    interceptHold = !interceptHold;
    els.interceptHold.setAttribute('aria-pressed', String(interceptHold));
    setStatus(interceptHold
      ? 'Intercept field pinned at full strength.'
      : 'Intercept field: automatic loose-ball and high-press fade.');
  });
}

// ── Pitch pointer interaction ──────────────────────────────────
// Hover reads the body under the cursor; a click opens the player context
// menu (or filters the panel by zone); dragging pans; ctrl/cmd + wheel and
// the zoom slider share one view transform.

function hitTestPlayer(canvasX, canvasY) {
  if (!lastPlayers.length) return null;
  const [bx, by] = toBaseScreen(canvasX, canvasY);
  let best = null;
  let bestD = 16 * 16; // base-screen px: grown carrier marker + slack
  for (const p of lastPlayers) {
    const [sx, sy] = toScreen(p.x, p.y);
    const d = (sx - bx) * (sx - bx) + (sy - by) * (sy - by);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best;
}

function hitTestLaneTarget(canvasX, canvasY) {
  if (!effects.isVisible('passingLanes') || getVariant('passLanes') !== 'corridor') return null;
  const [bx, by] = toBaseScreen(canvasX, canvasY);
  let best = null;
  let bestD = 14 * 14;
  for (const t of laneTargetHits) {
    if (!Number.isFinite(t.x) || !Number.isFinite(t.y)) continue;
    const d = (t.x - bx) * (t.x - bx) + (t.y - by) * (t.y - by);
    if (d < bestD) { bestD = d; best = t; }
  }
  return best;
}

function hideLaneTooltip() {
  if (els.laneTooltip) {
    els.laneTooltip.hidden = true;
    els.laneTooltip.innerHTML = '';
  }
  hoveredLaneTargetKey = '';
}

function showLaneTooltip(target, ev) {
  const tip = els.laneTooltip;
  if (!tip) return;
  const key = `${target.team}:${target.shirt}`;
  if (key !== hoveredLaneTargetKey) {
    hoveredLaneTargetKey = key;
    const strong = document.createElement('strong');
    const tipEntry = matchIndex ? matchIndex.playerByKey(target.team, target.shirt) : null;
    strong.textContent = tipEntry ? tipEntry.label : `#${target.shirt}`;
    const meta = document.createElement('span');
    meta.className = 'lt-meta';
    const teamName = target.team === 0 ? 'Home' : 'Away';
    meta.textContent = `${teamName} · #${target.shirt} · ${Math.round((target.p ?? 0) * 100)}% completion`;
    tip.innerHTML = '';
    tip.appendChild(strong);
    tip.appendChild(meta);
  }
  const stageRect = els.stage.getBoundingClientRect();
  const left = Math.max(4, Math.min(stageRect.width - 190, ev.clientX - stageRect.left + 14));
  const top = Math.max(4, Math.min(stageRect.height - 58, ev.clientY - stageRect.top + 14));
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
  tip.hidden = false;
}

els.canvas.addEventListener('pointerdown', (ev) => {
  if (ev.pointerType === 'mouse' && ev.button !== 0) return;
  hideLaneTooltip();
  panning = {
    x: ev.clientX, y: ev.clientY,
    panX: view.panX, panY: view.panY, moved: false,
  };
  try { els.canvas.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
});

els.canvas.addEventListener('pointermove', (ev) => {
  if (panning) {
    const dx = ev.clientX - panning.x;
    const dy = ev.clientY - panning.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) panning.moved = true;
    if (panning.moved) {
      const rect = els.canvas.getBoundingClientRect();
      const scale = els.canvas.width / rect.width;
      view.panX = panning.panX + dx * scale;
      view.panY = panning.panY + dy * scale;
      clampView();
    }
    return;
  }
  const [cx, cy] = pointerToCanvas(ev);
  const target = hitTestLaneTarget(cx, cy);
  if (target) showLaneTooltip(target, ev);
  else hideLaneTooltip();
  const player = target ? null : hitTestPlayer(cx, cy);
  const key = player ? `${player.team}:${player.shirt}` : '';
  const prevKey = hoveredPlayer ? `${hoveredPlayer.team}:${hoveredPlayer.shirt}` : '';
  if (key !== prevKey) hoveredPlayer = player;
  els.canvas.style.cursor = (target || player) ? 'pointer' : 'default';
});

els.canvas.addEventListener('pointerleave', hideLaneTooltip);

els.canvas.addEventListener('pointerup', (ev) => {
  if (!panning) return;
  const moved = panning.moved;
  panning = null;
  if (moved) return; // a drag, not a click
  hideLaneTooltip();
  const [cx, cy] = pointerToCanvas(ev);
  const target = hitTestLaneTarget(cx, cy);
  if (target) {
    const chipEntry = matchIndex ? matchIndex.playerByKey(target.team, target.shirt) : null;
    const label = chipEntry ? chipEntry.label : `#${target.shirt}`;
    setStatus(`Pass target: ${label} · ${Math.round((target.p ?? 0) * 100)}% completion.`);
    return;
  }
  // Click a body to isolate his heatmap; click him again to return to the
  // team wash. Lane chips keep priority (handled above).
  const player = hitTestPlayer(cx, cy);
  if (player) {
    if (playerHeatFocus && playerHeatFocus.team === player.team && playerHeatFocus.shirt === player.shirt) {
      setPlayerHeatFocus(null, null);
    } else {
      setPlayerHeatFocus(player.team, player.shirt);
    }
  }
});

els.canvas.addEventListener('pointercancel', () => { panning = null; });
els.canvas.addEventListener('pointerleave', () => {
  if (panning) return;
  hoveredPlayer = null;
  els.canvas.style.cursor = 'default';
});

// Ctrl/Cmd + wheel zooms around the cursor; a plain wheel keeps scrolling
// the page (the zoom slider is the discoverable control).
els.canvas.addEventListener('wheel', (ev) => {
  if (!ev.ctrlKey && !ev.metaKey) return;
  ev.preventDefault();
  const [cx, cy] = pointerToCanvas(ev);
  const z0 = view.zoom;
  const z1 = Math.min(VIEW_ZOOM_MAX, Math.max(1, z0 * (ev.deltaY < 0 ? 1.12 : 1 / 1.12)));
  if (z1 === z0) return;
  // Hold the point under the cursor still while zooming.
  const bx = (cx - CX - view.panX) / z0 + CX;
  const by = (cy - CY - view.panY) / z0 + CY;
  view.zoom = z1;
  view.panX = cx - CX - z1 * (bx - CX);
  view.panY = cy - CY - z1 * (by - CY);
  clampView();
  syncZoomControl();
}, { passive: false });

function syncZoomControl() {
  if (els.zoom) els.zoom.value = String(view.zoom);
  if (els.zoomval) els.zoomval.textContent = `${view.zoom.toFixed(2)}×`;
}

if (els.zoom) {
  els.zoom.addEventListener('input', () => {
    view.zoom = parseFloat(els.zoom.value) || 1;
    clampView();
    syncZoomControl();
  });
}
if (els.resetView) {
  els.resetView.addEventListener('click', () => {
    view.zoom = 1;
    view.panX = 0;
    view.panY = 0;
    syncZoomControl();
    setStatus('View reset.');
  });
}
if (els.laneHold) {
  const syncLaneHold = () => {
    const value = Math.min(6, Math.max(0.5, parseFloat(els.laneHold.value) || 2.4));
    if (typeof attackLanesFx.setHold === 'function') attackLanesFx.setHold(value);
    if (els.laneHoldVal) els.laneHoldVal.textContent = `${value.toFixed(1)}s`;
  };
  els.laneHold.addEventListener('input', syncLaneHold);
  syncLaneHold();
}
if (els.networkDecay) {
  try {
    const stored = parseFloat(localStorage.getItem('gev.networkDecay'));
    if (Number.isFinite(stored)) {
      els.networkDecay.value = String(Math.min(600, Math.max(30, stored)));
    }
  } catch { /* ignore */ }
  const syncNetworkDecay = () => {
    const value = Math.min(600, Math.max(30, parseFloat(els.networkDecay.value) || 180));
    if (typeof passingNet.setDecay === 'function') passingNet.setDecay(value);
    if (els.networkDecayVal) {
      els.networkDecayVal.textContent = value < 60 ? `${Math.round(value)}s` : `${(value / 60).toFixed(1)} min`;
    }
    try { localStorage.setItem('gev.networkDecay', String(value)); } catch { /* ignore */ }
  };
  els.networkDecay.addEventListener('input', syncNetworkDecay);
  syncNetworkDecay();
}
syncZoomControl();

els.playpause.addEventListener('click', () => {
  playing = !playing;
  els.playpause.textContent = playing ? '⏸ Pause' : '▶ Play';
});
function syncFreezeHistoryButtons() {
  const can = Boolean(frozenFrame && possessionHistory.length);
  if (els.freezePrev) els.freezePrev.disabled = !can || freezeHistoryIndex >= possessionHistory.length - 1;
  if (els.freezeNext) els.freezeNext.disabled = !can || freezeHistoryIndex <= 0;
}

function showFreezeHistory(step) {
  if (!frozenFrame || !possessionHistory.length) return;
  const next = Math.max(0, Math.min(possessionHistory.length - 1, freezeHistoryIndex + step));
  if (next === freezeHistoryIndex) return;
  freezeHistoryIndex = next;
  frozenFrame.previous = possessionHistory[possessionHistory.length - 1 - freezeHistoryIndex] ?? null;
  syncFreezeHistoryButtons();
  setStatus(`Possession ghost ${freezeHistoryIndex + 1} of ${possessionHistory.length}.`);
}

if (els.freezePrev) els.freezePrev.addEventListener('click', () => showFreezeHistory(1));
if (els.freezeNext) els.freezeNext.addEventListener('click', () => showFreezeHistory(-1));

if (els.freezeFrame) {
  els.freezeFrame.addEventListener('click', () => {
    if (frozenFrame) {
      frozenFrame = null;
      els.freezeFrame.textContent = '❄ Freeze frame';
      syncFreezeHistoryButtons();
      setStatus('Frame comparison cleared.');
      return;
    }
    if (!lastPlayers.length) return;
    const at = typeof engine?.get_sim_time === 'function' ? engine.get_sim_time() : 0;
    frozenFrame = {
      time: at,
      ball: lastBall ? { x: lastBall.x, y: lastBall.y } : null,
      players: lastPlayers.map((p) => ({ x: p.x, y: p.y, team: p.team, shirt: p.shirt, role: p.role })),
      previous: possessionHistory[possessionHistory.length - 1 - freezeHistoryIndex] ?? null,
      lanes: effects.isVisible('passingLanes') ? lastRenderedLanes.map((lane) => ({ ...lane })) : [],
      vision: effects.isVisible('visionCone') && lastVisionCone
        ? {
            apex: { ...lastVisionCone.apex },
            facing: lastVisionCone.facing,
            radius: lastVisionCone.radius,
            conePoints: (lastVisionCone.conePoints ?? []).map((pt) => ({ x: pt.x, y: pt.y })),
          }
        : null,
    };
    els.freezeFrame.textContent = '❄ Unfreeze';
    syncFreezeHistoryButtons();
    setStatus(`Frame frozen at ${formatClock(at)}${frozenFrame?.previous ? ` · possession ghost ${freezeHistoryIndex + 1}/${possessionHistory.length}` : ''} — live play continues.`);
  });
}

function exportPitchPng() {
  const src = els.canvas;
  const bar = 40;
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height + bar;
  const octx = out.getContext('2d');
  octx.drawImage(src, 0, 0);
  octx.fillStyle = '#171437';
  octx.fillRect(0, src.height, src.width, bar);
  octx.font = '600 12px Manrope, ui-sans-serif, system-ui, sans-serif';
  octx.textBaseline = 'middle';
  const y = src.height + bar / 2;
  const items = [
    ['#52B4F5', 'Home'],
    ['#C861D1', 'Away'],
    ['#FFFFFF', 'Ball'],
    ['#8CC6FB', 'Pass lane'],
    ['#C861D1', 'Run lane'],
    ['#75C66E', 'Vision'],
  ];
  let x = 16;
  for (const [color, label] of items) {
    octx.fillStyle = color;
    octx.beginPath();
    octx.arc(x + 4, y, 4, 0, Math.PI * 2);
    octx.fill();
    octx.fillStyle = '#E9E6F7';
    octx.textAlign = 'left';
    octx.fillText(label, x + 13, y + 0.5);
    x += 13 + octx.measureText(label).width + 18;
  }
  const clock = typeof engine?.get_sim_time === 'function' ? formatClock(engine.get_sim_time()) : '—';
  const home = els.homeName?.textContent || 'Home';
  const away = els.awayName?.textContent || 'Away';
  const suffix = frozenFrame ? ' · frozen frame' : '';
  const title = `${home} vs ${away} · ${clock}${suffix}`;
  octx.fillStyle = '#A3A3A3';
  octx.textAlign = 'right';
  octx.fillText(title, src.width - 16, y + 0.5);
  return out.toDataURL('image/png');
}

if (els.exportFrame) {
  els.exportFrame.addEventListener('click', () => {
    const clock = typeof engine?.get_sim_time === 'function' ? formatClock(engine.get_sim_time()) : 'frame';
    const a = document.createElement('a');
    a.href = exportPitchPng();
    a.download = `gev-${String(clock).replace(/[^\w-]+/g, '-')}.png`;
    document.body.append(a);
    a.click();
    a.remove();
    setStatus('Current pitch frame exported as PNG with legend.');
  });
}

els.restart.addEventListener('click', () => {
  if (lastXml) { try { startEngine(lastXml); } catch (e) { setStatus(String(e), 'error'); } }
});
els.speed.addEventListener('input', () => {
  speed = parseFloat(els.speed.value);
  els.speedval.textContent = `${speed.toFixed(2)}×`;
});
els.file.addEventListener('change', async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  try {
    startEngine(await file.text());
  } catch (e) {
    setStatus(`Failed to load ${file.name}: ${e}`, 'error');
  }
});
els.loadpath.addEventListener('click', loadFromPath);
els.back5.addEventListener('click', () => seekBy(-300));
els.fwd5.addEventListener('click', () => seekBy(300));
els.browse.addEventListener('click', browseDirectory);

function seekBy(seconds) {
  if (!engine) return;
  seekTo(engine.get_sim_time() + seconds);
}

/**
 * Absolute seek on the engine's match clock (the rebased chronology the
 * analysis log's `match_secs` column shares). Resets every transient
 * overlay so a jump never replays stale choreography.
 */
function seekTo(target, message) {
  if (!engine) return;
  const dur = engine.get_duration_secs();
  const clamped = Math.max(0, Math.min(dur, target));
  engine.seek_to(clamped);
  frozenFrame = null;
  possessionHistory = [];
  freezeHistoryIndex = 0;
  lastRenderedLanes = [];
  if (els.freezeFrame) els.freezeFrame.textContent = '❄ Freeze frame';
  syncFreezeHistoryButtons();
  lastEventSeq = -1;
  resetSequenceCursor();
  resetOverlayState();
  halftimeActive = false;
  halftimeStartPositions = [];
  halftimeKickoffReady = false;
  lastPeriod = typeof engine.get_current_period === 'function' ? engine.get_current_period() : 1;
  if (els.halftimeBanner) els.halftimeBanner.classList.remove('show');
  substitutions.reset();
  celebrations.reset();
  fx.reset();
  momentum.reset();
  passingNet.reset();
  networkFade.reset();
  networkPhase.reset();
  dribbleZoneFx.reset();
  lastNetPossession = -1;
  attackLanesFx.reset();
  attackChannelsFx.reset();
  lastLaneCompute = -Infinity;
  lastAttackLanes = { active: false, lanes: [], bestPass: null };
  lastChannelCompute = -Infinity;
  lastChannelData = [];
  networkPulse = null;
  playerVelocity.clear();
  visionAlpha = 0;
  lastVisionCone = null;
  lastVisionField = null;
  visionFocus = null;
  if (highlighter) { highlighter.buffer.length = 0; }
  replayRecorder.reset();
  replay3d.reset();
  lastPasser[0] = { id: '', pos: null };
  lastPasser[1] = { id: '', pos: null };
  ballTrail.clear();
  trailShown = 0;
  carrierEmphasis.reset();
  carrierRing.reset();
  els.feed.innerHTML = '';
  setStatus(message ?? `Jumped to ${Math.floor(clamped / 60)} min`);
  // A seek rebuilds the engine; the HUD must show the new point immediately
  // (it used to wait for playback to resume, leaving the clock stale).
  updateClockLabel();
  updateStats();
}
els.xmlpath.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') loadFromPath();
});

async function loadFromPath() {
  const path = els.xmlpath.value.trim();
  if (!path) return;
  try {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    startEngine(await res.text());
  } catch (e) {
    setStatus(`Failed to load ${path}: ${e}`, 'error');
  }
}

// ── Directory browser ──────────────────────────────────────────
// Pick a folder, list the .xml files inside it, and load the one the user
// clicks. Uses the File System Access API where available (Chromium) and
// falls back to a webkitdirectory input elsewhere.
async function browseDirectory() {
  if (window.showDirectoryPicker) {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      const list = [];
      for await (const entry of dirHandle.values()) {
        if (entry.kind === 'file' && entry.name.toLowerCase().endsWith('.xml')) {
          list.push({ name: entry.name, getFile: () => entry.getFile() });
        }
      }
      showFileList(list);
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return; // user cancelled the picker
      // Otherwise fall through to the input fallback below.
    }
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.setAttribute('webkitdirectory', '');
  input.setAttribute('directory', '');
  input.addEventListener('change', () => {
    const list = Array.from(input.files || [])
      .filter((f) => f.name.toLowerCase().endsWith('.xml'))
      .map((f) => ({ name: f.name, getFile: async () => f }));
    showFileList(list);
  });
  input.click();
}

function showFileList(list) {
  if (!list.length) {
    setStatus('No .xml files found in that folder.', 'warning');
    return;
  }
  els.filelist.innerHTML = '';
  for (const item of list) {
    const btn = document.createElement('button');
    btn.textContent = item.name;
    btn.addEventListener('click', async () => {
      try {
        const file = await item.getFile();
        startEngine(await file.text());
      } catch (e) {
        setStatus(`Failed to load ${item.name}: ${e}`, 'error');
      }
    });
    els.filelist.appendChild(btn);
  }
  setStatus(`${list.length} XML file(s) found — click one to load it.`, 'success');
}

// ── Match browser ──────────────────────────────────────────
// Fetch the build-time manifest (web/matches.json), render the
// scrollable match list, and auto-load the first match. An explicit
// ?xml= query parameter still takes precedence over the manifest.
async function loadMatchManifest() {
  const explicit = new URLSearchParams(location.search).get('xml');
  if (explicit) {
    try {
      const res = await fetch(explicit);
      if (res.ok) {
        startEngine(await res.text());
        return;
      }
    } catch { /* fall through to the manifest */ }
  }

  let entries = [];
  try {
    const res = await fetch('./matches.json');
    if (res.ok) entries = await res.json();
  } catch { /* no manifest — fall back to the bundled default */ }

  renderMatchList(entries);

  if (entries.length > 0) {
    await loadMatchFile(entries[0].file);
  } else {
    const xml = await fetchDefaultXml();
    startEngine(xml);
  }
}

function renderMatchList(entries) {
  els.matchList.innerHTML = '';
  if (!entries.length) {
    const div = document.createElement('div');
    div.className = 'empty';
    div.textContent = 'No bundled matches found.';
    els.matchList.appendChild(div);
    return;
  }
  for (const entry of entries) {
    const card = document.createElement('div');
    card.className = 'match-card';
    card.dataset.file = entry.file;

    const fixture = document.createElement('div');
    fixture.className = 'fixture';
    fixture.textContent = `${entry.home_team_name} v ${entry.away_team_name}`;

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${entry.game_date} · Comp ${entry.competition_id} · ${entry.season}`;

    card.appendChild(fixture);
    card.appendChild(meta);
    card.addEventListener('click', () => loadMatchFile(entry.file));
    els.matchList.appendChild(card);
  }
}

async function loadMatchFile(file) {
  try {
    const res = await fetch(`./matches/${file}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    startEngine(await res.text());
    document.querySelectorAll('.match-card').forEach((c) =>
      c.classList.toggle('active', c.dataset.file === file)
    );
  } catch (e) {
    setStatus(`Failed to load ${file}: ${e}`, 'error');
  }
}

async function main() {
  try {
    wasm = await init();
    await loadMatchManifest();
  } catch (e) {
    setStatus(String(e.message || e), 'error');
  }
  requestAnimationFrame(loop);
}

// Read-only introspection handle for automated checks and console
// debugging: exposes live references, never mutates the sim itself.
window.__gev = {
  get engine() { return engine; },
  get players() { return lastPlayers; },
  get ball() { return lastBall; },
  get index() { return matchIndex; },
  get dribbleZone() { return lastDribbleZone; },
  get view() { return view; },
  get networkMode() { return getVariant('network') === 'mesh' ? 'mesh' : 'outlet'; },
  get network() { return passingNet; },
  get networkPulse() { return networkPulse; },
  get vision() { return { cone: lastVisionCone, field: lastVisionField, focus: visionFocus, alpha: visionAlpha }; },
  get attackLanes() { return lastAttackLanes; },
  get laneFx() { return attackLanesFx; },
  get attackChannels() { return lastChannelData; },
  get channelFx() { return attackChannelsFx; },
  get effects() { return effects; },
  get ballTrail() { return ballTrail; },
  get carrierEmphasis() { return carrierEmphasis; },
  get carrierRing() { return carrierRing; },
  get replayRecorder() { return replayRecorder; },
  get replay3d() { return replay3d; },
  get displayTeam() { return displayTeam; },
  get netPhase() { return lastNetPhase; },
  get teamBlend() { return teamBlend; },
  toScreen,
  seekTo,
};

main();
