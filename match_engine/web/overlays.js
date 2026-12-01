// Canvas drawing for the team overlays: heatmap, offside line, broadcast analysis.

import { smoothstep } from './easing.js';
import { PITCH, ROLE } from './analysis.js';
import { networkLevel } from './graphs.js';
import { TEAM_RGB } from './brand.js';
import { selectBestLane } from './attackLanes.js';

// Screen-space hit targets for the pass-lane destination chips. The app reads
// this after each frame so a chip can open the receiver's player panel.
export const laneTargetHits = [];

const HOME_HEAT = [
  [0.0, 0, 0, 0, 0],
  [0.35, 187, 223, 253, 13],
  [0.65, 104, 189, 249, 26],
  [1.0, 50, 153, 224, 46],
];
const AWAY_HEAT = [
  [0.0, 0, 0, 0, 0],
  [0.35, 239, 194, 240, 13],
  [0.65, 214, 126, 221, 26],
  [1.0, 173, 69, 231, 46],
];

function buildHeatLut(stops) {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let a = stops[0];
    let b = stops[stops.length - 1];
    for (let s = 0; s < stops.length - 1; s++) {
      if (t >= stops[s][0] && t <= stops[s + 1][0]) {
        a = stops[s];
        b = stops[s + 1];
        break;
      }
    }
    const span = b[0] - a[0] || 1;
    const f = Math.min(1, Math.max(0, (t - a[0]) / span));
    lut[i * 4] = a[1] + (b[1] - a[1]) * f;
    lut[i * 4 + 1] = a[2] + (b[2] - a[2]) * f;
    lut[i * 4 + 2] = a[3] + (b[3] - a[3]) * f;
    lut[i * 4 + 3] = a[4] + (b[4] - a[4]) * f;
  }
  return lut;
}

const HEAT_LUTS = [buildHeatLut(HOME_HEAT), buildHeatLut(AWAY_HEAT)];
// Offscreen rasters keyed by grid identity, not team slot: the main pitch can
// draw a team wash and a single-player grid under the same team colour, and a
// slot cache would serve one grid's raster for the other whenever their
// versions coincided. Entries die with their grids; only drawn grids allocate.
const heatCaches = new WeakMap();
function heatCacheFor(heat) {
  let cache = heatCaches.get(heat);
  if (!cache) {
    cache = {
      canvas: null, ctx: null, version: -1, cols: 0, rows: 0,
      hexCanvas: null, hexCtx: null, hexVersion: -1, hexW: 0, hexH: 0,
    };
    heatCaches.set(heat, cache);
  }
  return cache;
}

export function drawHeatmap(ctx, rect, heat, team, alpha = 1, variant = 'raster') {
  if (!heat || heat.max <= 0 || alpha <= 0.01) return;
  const slot = team === 1 ? 1 : 0;
  const cache = heatCacheFor(heat);
  if (variant === 'hexbin') {
    const w = Math.max(1, Math.round(rect.w));
    const h = Math.max(1, Math.round(rect.h));
    if (!cache.hexCanvas) {
      cache.hexCanvas = document.createElement('canvas');
      cache.hexCtx = cache.hexCanvas.getContext('2d');
    }
    if (cache.hexW !== w || cache.hexH !== h) {
      cache.hexCanvas.width = w;
      cache.hexCanvas.height = h;
      cache.hexW = w;
      cache.hexH = h;
      cache.hexVersion = -1;
    }
    if (cache.hexVersion !== heat.version) {
      cache.hexVersion = heat.version;
      const lut = HEAT_LUTS[slot];
      const invMax = 1 / heat.max;
      const cw = w / heat.cols;
      const ch = h / heat.rows;
      const r = Math.min(cw, ch) * 0.58;
      const hctx = cache.hexCtx;
      hctx.clearRect(0, 0, w, h);
      for (let y = 0; y < heat.rows; y++) {
        for (let x = 0; x < heat.cols; x++) {
          const v = heat.grid[y * heat.cols + x];
          if (v <= 0) continue;
          const t = Math.pow(v * invMax, 0.78);
          const li = Math.min(255, Math.round(t * 255)) * 4;
          const cx = (x + 0.5) * cw;
          const cy = (y + 0.5) * ch;
          hctx.fillStyle = `rgba(${lut[li]},${lut[li+1]},${lut[li+2]},${lut[li+3]/255})`;
          hctx.beginPath();
          for (let i = 0; i < 6; i++) {
            const a = Math.PI / 3 * i;
            const px = cx + r * Math.cos(a);
            const py = cy + r * Math.sin(a);
            if (i === 0) hctx.moveTo(px, py); else hctx.lineTo(px, py);
          }
          hctx.closePath();
          hctx.fill();
        }
      }
    }
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = alpha;
    ctx.drawImage(cache.hexCanvas, rect.x, rect.y, rect.w, rect.h);
    ctx.restore();
    return;
  }
  if (!cache.canvas) {
    cache.canvas = document.createElement('canvas');
    cache.ctx = cache.canvas.getContext('2d');
  }
  if (cache.canvas.width !== heat.cols || cache.canvas.height !== heat.rows) {
    cache.canvas.width = heat.cols;
    cache.canvas.height = heat.rows;
    cache.version = -1;
  }
  if (cache.version !== heat.version) {
    cache.version = heat.version;
    const img = cache.ctx.createImageData(heat.cols, heat.rows);
    const lut = HEAT_LUTS[slot];
    const invMax = 1 / heat.max;
    for (let i = 0; i < heat.grid.length; i++) {
      const t = Math.pow(heat.grid[i] * invMax, 0.78);
      const li = Math.min(255, Math.round(t * 255)) * 4;
      const o = i * 4;
      img.data[o] = lut[li];
      img.data[o + 1] = lut[li + 1];
      img.data[o + 2] = lut[li + 2];
      img.data[o + 3] = lut[li + 3];
    }
    cache.ctx.putImageData(img, 0, 0);
  }
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.globalCompositeOperation = 'screen';
  ctx.globalAlpha = alpha;
  ctx.drawImage(cache.canvas, rect.x, rect.y, rect.w, rect.h);
  ctx.restore();
}

/**
 * The offside line: a red dashed vertical at world `x`. `options.growth`
 * (0..1, default 1) expands it from the centre spot outward in both
 * directions, so the entrance reads as the line unfolding onto the pitch.
 */
export function drawOffsideLine(ctx, toScreen, x, alpha, top, bottom, options = {}) {
  if (!Number.isFinite(x) || alpha <= 0.01) return;
  const growth = options?.growth === undefined ? 1 : Math.max(0, Math.min(1, options.growth));
  if (growth <= 0.01) return;
  const eased = growth * growth * (3 - 2 * growth);
  const mid = (top + bottom) / 2;
  const half = ((bottom - top) / 2) * eased;
  const [sx] = toScreen(x, 0);
  ctx.save();
  ctx.setLineDash([7, 7]);
  ctx.strokeStyle = `rgba(214, 58, 63, ${(0.55 * alpha).toFixed(3)})`;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(sx, mid - half);
  ctx.lineTo(sx, mid + half);
  ctx.stroke();
  ctx.restore();
}

function convexHull(points) {
  if (points.length < 3) return points.slice();
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

export function drawAnalysis(ctx, toScreen, players, team, alpha, ball, possessionTeam, options = {}, variant = 'classic') {
  const showLinks = options?.links !== false;
  if (!players || players.length === 0 || alpha <= 0.01 || !ball) return;
  const teamPlayers = players.filter((p) => p.team === team);
  if (teamPlayers.length === 0) return;
  const teamRgb = TEAM_RGB[team === 1 ? 'away' : 'home'].join(',');
  const attackDir = team === 0 ? 1 : -1;

  ctx.save();

  let carrier = null;
  let bestD = Infinity;
  for (const p of teamPlayers) {
    const d = Math.hypot(p.x - ball.x, p.y - ball.y);
    if (d < bestD) { bestD = d; carrier = p; }
  }
  const hasCarrier = carrier && bestD <= 8;

  if (hasCarrier) {
    const [cx, cy] = toScreen(carrier.x, carrier.y);
    // The carrier body grows under the "Carrier grow" layer; widen the ring by
    // the same amount so the two never overlap and read as one marker.
    const ringRadius = Number.isFinite(options?.ringRadius) ? options.ringRadius : 7;

    ctx.beginPath();
    ctx.arc(cx, cy, ringRadius, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(${teamRgb},${(0.7 * alpha).toFixed(3)})`;
    ctx.lineWidth = 1.3;
    ctx.stroke();

    const teammates = teamPlayers
      .filter((p) => p !== carrier)
      .sort((a, b) =>
        Math.hypot(a.x - carrier.x, a.y - carrier.y) -
        Math.hypot(b.x - carrier.x, b.y - carrier.y));

    if (showLinks && teammates.length > 0) {
      const [rx, ry] = toScreen(teammates[0].x, teammates[0].y);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(rx, ry);
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = `rgba(${teamRgb},${(0.45 * alpha).toFixed(3)})`;
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (showLinks && teammates.length >= 2) {
      const a = toScreen(carrier.x, carrier.y);
      const b = toScreen(teammates[0].x, teammates[0].y);
      const c = toScreen(teammates[1].x, teammates[1].y);
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.lineTo(c[0], c[1]);
      ctx.closePath();
      ctx.strokeStyle = `rgba(${teamRgb},${(0.35 * alpha).toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    const progress = carrier.x * attackDir;
    if (progress > 20) {
      const goalX = attackDir * 52.5;
      const [gx, gy] = toScreen(goalX, 0);
      const len = Math.hypot(gx - cx, gy - cy) || 1;
      const ux = (gx - cx) / len;
      const uy = (gy - cy) / len;
      const tipX = cx + ux * 40;
      const tipY = cy + uy * 40;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(tipX, tipY);
      ctx.strokeStyle = `rgba(${teamRgb},${(0.25 * alpha).toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(tipX - uy * 6 - ux * 6, tipY + ux * 6 - uy * 6);
      ctx.lineTo(tipX + uy * 6 - ux * 6, tipY - ux * 6 - uy * 6);
      ctx.closePath();
      ctx.fillStyle = `rgba(${teamRgb},${(0.3 * alpha).toFixed(3)})`;
      ctx.fill();

      if (variant !== 'minimal') {
      ctx.save();
      ctx.font = '700 9px ui-sans-serif, Manrope, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(23,20,55,0.85)';
      ctx.strokeText('THREAT', cx + 12, cy - 12);
      ctx.fillStyle = `rgba(200,97,209,${(0.9 * alpha).toFixed(3)})`;
      ctx.fillText('THREAT', cx + 12, cy - 12);
      ctx.restore();
      }

      if (teammates.length >= 2) {
        const opponents = players.filter((p) => p.team !== team);
        let presser = null;
        let pressD = Infinity;
        for (const p of opponents) {
          const d = Math.hypot(p.x - carrier.x, p.y - carrier.y);
          if (d < pressD) { pressD = d; presser = p; }
        }
        if (presser) {
          const pts = [
            toScreen(carrier.x, carrier.y),
            toScreen(teammates[0].x, teammates[0].y),
            toScreen(teammates[1].x, teammates[1].y),
            toScreen(presser.x, presser.y),
          ];
          ctx.beginPath();
          ctx.moveTo(pts[0][0], pts[0][1]);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
          ctx.closePath();
          ctx.fillStyle = `rgba(200,97,209,${(0.06 * alpha).toFixed(3)})`;
          ctx.fill();
          ctx.strokeStyle = `rgba(200,97,209,${(0.4 * alpha).toFixed(3)})`;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }
    }

    const opponents2 = players.filter((p) => p.team !== team);
    let presser2 = null;
    let pressD2 = Infinity;
    for (const p of opponents2) {
      const d = Math.hypot(p.x - carrier.x, p.y - carrier.y);
      if (d < pressD2) { pressD2 = d; presser2 = p; }
    }
    if (variant !== 'minimal' && presser2 && pressD2 < 15) {
      const [px, py] = toScreen(presser2.x, presser2.y);
      ctx.beginPath();
      ctx.arc(px, py, 9, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(214,58,63,${(0.5 * alpha).toFixed(3)})`;
      ctx.lineWidth = 1.1;
      ctx.setLineDash([3, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  const isPossession = possessionTeam === team;
  if (!isPossession) {
    const defenders = teamPlayers.filter((p) => p.role === 2 || p.role === 0);
    let hullPlayers = defenders;
    if (hullPlayers.length < 3) {
      hullPlayers = teamPlayers
        .slice()
        .sort((a, b) => a.x * attackDir - b.x * attackDir)
        .slice(0, Math.min(4, teamPlayers.length));
    }
    if (hullPlayers.length >= 3) {
      const pts = hullPlayers.map((p) => [p.x, p.y]);
      const hull = convexHull(pts);
      if (hull.length >= 3) {
        ctx.beginPath();
        const [sx0, sy0] = toScreen(hull[0][0], hull[0][1]);
        ctx.moveTo(sx0, sy0);
        for (let i = 1; i < hull.length; i++) {
          const [sx, sy] = toScreen(hull[i][0], hull[i][1]);
          ctx.lineTo(sx, sy);
        }
        ctx.closePath();
        ctx.fillStyle = `rgba(${teamRgb},0.04)`;
        ctx.fill();
        ctx.strokeStyle = `rgba(${teamRgb},${(0.3 * alpha).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
  }

  ctx.restore();
}

// ── Time-to-intercept field ────────────────────────────────────
//
// The pure control model lives in intercept.js; this is only the shaded
// surface. Each cell already carries a blue share and a pink share, so the
// raster itself is a continuous colour gradient once Canvas smooths it up
// from the 2 m grid. Hot cells are lifted toward white for a soft glow.
const INTERCEPT_CACHE = { canvas: null, ctx: null, field: null };
const HOME_BLUE = TEAM_RGB.home;
const AWAY_PINK = TEAM_RGB.away;

function ensureInterceptCanvas(cols, rows) {
  if (!INTERCEPT_CACHE.canvas) {
    INTERCEPT_CACHE.canvas = document.createElement('canvas');
    INTERCEPT_CACHE.ctx = INTERCEPT_CACHE.canvas.getContext('2d');
  }
  if (INTERCEPT_CACHE.canvas.width !== cols || INTERCEPT_CACHE.canvas.height !== rows) {
    INTERCEPT_CACHE.canvas.width = cols;
    INTERCEPT_CACHE.canvas.height = rows;
    INTERCEPT_CACHE.field = null;
  }
}

/**
 * Draw the time-to-intercept surface inside `rect` (the pitch box in screen
 * pixels) plus small arrival-time tags on the quickest interceptors.
 */
export function drawInterceptField(ctx, rect, field, alpha = 1, options = {}) {
  if (!field || !(field.cols > 0) || !(field.rows > 0) || alpha <= 0.01) return;
  // The shader evaluates the model at every pixel of its own small surface
  // and this composites it up to pitch size. Half resolution is deliberate:
  // it is 4× cheaper and the smooth upscale reads as a liquid cloud, while
  // the macro blue/pink regions stay clearly legible.
  const glImage = options.gl
    ? options.gl.render(field, options.players, options.ball, rect.w * 0.5, rect.h * 0.5)
    : null;
  if (glImage) {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = Math.min(0.95, alpha);
    ctx.drawImage(glImage, rect.x, rect.y, rect.w, rect.h);
    ctx.restore();
  } else {
    ensureInterceptCanvas(field.cols, field.rows);
    if (INTERCEPT_CACHE.field !== field) {
      INTERCEPT_CACHE.field = field;
      const image = INTERCEPT_CACHE.ctx.createImageData(field.cols, field.rows);
      const data = image.data;
      const { home, away } = field;
      for (let i = 0; i < home.length; i++) {
        const h = home[i];
        const a = away[i];
        const total = h + a;
        if (total <= 0.012) continue;
        const share = a / total;
        // Trim the weakest haze and lift the meaningful mid-tones; the contour
        // below supplies the crisp edge that bilinear upscaling cannot.
        const glow = Math.pow(Math.min(1, (total - 0.012) / 0.75), 0.65);
        if (glow <= 0.004) continue;
        const lift = 0.1 * Math.min(1, total * 1.15);
        const r = HOME_BLUE[0] + (AWAY_PINK[0] - HOME_BLUE[0]) * share;
        const g = HOME_BLUE[1] + (AWAY_PINK[1] - HOME_BLUE[1]) * share;
        const b = HOME_BLUE[2] + (AWAY_PINK[2] - HOME_BLUE[2]) * share;
        const o = i * 4;
        data[o] = r + (255 - r) * lift;
        data[o + 1] = g + (255 - g) * lift;
        data[o + 2] = b + (255 - b) * lift;
        data[o + 3] = 255 * Math.min(0.95, glow);
      }
      INTERCEPT_CACHE.ctx.putImageData(image, 0, 0);
    }

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = Math.min(0.9, alpha);
    ctx.drawImage(INTERCEPT_CACHE.canvas, rect.x, rect.y, rect.w, rect.h);
    ctx.restore();

    // Canvas fallback only: the smoothed control contour. WebGL draws a
    // full-resolution seam instead, so this path stays for no-WebGL browsers.
    if (field.boundary?.length && options.boundary !== false) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(rect.x, rect.y, rect.w, rect.h);
      ctx.clip();
      const trace = () => {
        ctx.beginPath();
        for (const [x0, y0, x1, y1] of field.boundary) {
          const a = toScreen0(x0, y0);
          const b = toScreen0(x1, y1);
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
        }
      };
      const toScreen0 = options.toScreen ?? ((x, y) => [
        rect.x + ((x + PITCH.halfLength) / (PITCH.halfLength * 2)) * rect.w,
        rect.y + ((PITCH.halfWidth - y) / (PITCH.halfWidth * 2)) * rect.h,
      ]);
      trace();
      ctx.strokeStyle = `rgba(23,20,55,${(0.22 * alpha).toFixed(3)})`;
      ctx.lineWidth = 2.2;
      ctx.stroke();
      trace();
      ctx.strokeStyle = `rgba(245,245,255,${(0.4 * alpha).toFixed(3)})`;
      ctx.lineWidth = 0.75;
      ctx.stroke();
      ctx.restore();
    }
  }

  // Arrival tags only during the heavy phase; at the quiet manual wash they
  // would be noise on top of every other label.
  const toScreen = options.toScreen;
  if (!toScreen || alpha < 0.55 || !field.interceptors?.length) return;
  const shown = [0, 0];
  ctx.save();
  ctx.font = '700 9px ui-sans-serif, Manrope, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const pick of field.interceptors) {
    if (!Number.isFinite(pick.time)) continue;
    if (shown[pick.team] >= 2) continue;
    shown[pick.team]++;
    const player = options.players?.find((p) => p.team === pick.team && p.shirt === pick.shirt);
    if (!player) continue;
    const [sx, sy] = toScreen(player.x, player.y);
    const rgb = TEAM_RGB[pick.team === 1 ? 'away' : 'home'].join(',');
    ctx.beginPath();
    ctx.arc(sx, sy, 8, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(${rgb},${(0.55 * alpha).toFixed(3)})`;
    ctx.lineWidth = 1;
    ctx.stroke();
    const text = `${pick.time.toFixed(1)}s`;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(23,20,55,0.85)';
    ctx.strokeText(text, sx + 11, sy - 10);
    ctx.fillStyle = `rgba(${rgb},${(0.92 * alpha).toFixed(3)})`;
    ctx.fillText(text, sx + 11, sy - 10);
  }
  ctx.restore();
}

// ── Team shape (convex hull) ───────────────────────────────────
const SHAPE_LIGHT = Object.freeze({
  home: [140, 198, 251],
  away: [229, 168, 232],
});

function traceShapePath(ctx, points) {
  if (!points?.length) return false;
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
  ctx.closePath();
  return true;
}

/**
 * Both teams' convex hulls at once. Fill and outline are gradients in the
 * team's blue/pink ramp; a rapid defensive shrink adds a wider, pulsing
 * outline and brightens the fill. The area label sits at the hull centroid.
 */
export function drawTeamShapes(ctx, toScreen, shapes, alpha = 1) {
  if (!shapes?.length || alpha <= 0.01) return;
  // Ghost the attacking side underneath; the defending block renders last.
  const ordered = shapes.slice().sort((a, b) => (a.emphasis ?? 1) - (b.emphasis ?? 1));
  for (const shape of ordered) {
    if (!shape || !shape.points || shape.points.length < 3) continue;
    const pts = shape.points.map((p) => toScreen(p.x, p.y));
    if (!traceShapePath(ctx, pts)) continue;
    const team = shape.team === 1 ? 1 : 0;
    const emphasis = Math.min(1, Math.max(0, shape.emphasis ?? 1));
    const shapeAlpha = alpha * emphasis;
    if (shapeAlpha <= 0.01) continue;
    const rgb = TEAM_RGB[team === 1 ? 'away' : 'home'];
    const light = SHAPE_LIGHT[team === 1 ? 'away' : 'home'];
    const rgbCss = rgb.join(',');
    const [cx, cy] = shape.centroid
      ? toScreen(shape.centroid.x, shape.centroid.y)
      : pts[0];
    const pulse = Math.min(1, Math.max(0, shape.pulse || 0));

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const radius = Math.max(18, Math.hypot(maxX - minX, maxY - minY) * 0.62);

    // Radial fill: hottest at the centroid and transparent at the outline.
    const fill = ctx.createRadialGradient(cx, cy, Math.min(10, radius * 0.15), cx, cy, radius);
    fill.addColorStop(0, `rgba(${rgbCss},${((0.16 + 0.14 * pulse) * shapeAlpha).toFixed(3)})`);
    fill.addColorStop(0.62, `rgba(${rgbCss},${((0.075 + 0.055 * pulse) * shapeAlpha).toFixed(3)})`);
    fill.addColorStop(1, `rgba(${rgbCss},0)`);
    ctx.save();
    ctx.fillStyle = fill;
    ctx.fill();

    // Linear outline ramp across the shape: saturated at the deep edge,
    // lighter at the leading edge. Named colours stay in the blue/pink family.
    const line = ctx.createLinearGradient(minX, maxY, maxX, minY);
    line.addColorStop(0, `rgba(${rgbCss},${((0.82 + 0.16 * pulse) * shapeAlpha).toFixed(3)})`);
    line.addColorStop(1, `rgba(${light.join(',')},${((0.38 + 0.22 * pulse) * shapeAlpha).toFixed(3)})`);
    ctx.strokeStyle = line;
    ctx.lineWidth = 1.6 + pulse * 2.2;
    ctx.stroke();

    if (pulse > 0.02) {
      ctx.strokeStyle = `rgba(${rgbCss},${(0.16 * pulse * shapeAlpha).toFixed(3)})`;
      ctx.lineWidth = 6 + pulse * 5;
      ctx.stroke();
      ctx.strokeStyle = `rgba(255,255,255,${(0.18 * pulse * shapeAlpha).toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    if (shapeAlpha > 0.16 && shape.area >= 1) {
      const text = `${Math.round(shape.area)} m²`;
      ctx.font = '700 10px ui-sans-serif, Manrope, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3;
      ctx.strokeStyle = `rgba(23,20,55,${(0.85 * Math.min(1, shapeAlpha * 1.4)).toFixed(3)})`;
      ctx.strokeText(text, cx, cy);
      ctx.fillStyle = `rgba(${rgbCss},${(0.9 * shapeAlpha).toFixed(3)})`;
      ctx.fillText(text, cx, cy);
    }
    ctx.restore();
  }
}

// ── Frozen-frame comparison ────────────────────────────────────
/**
 * Ghost of a captured instant: dashed bodies, a dashed ball and a faint
 * team-coloured fill. The live match keeps running underneath, so the
 * analyst can see what changed since the freeze.
 */
export function drawFrozenFrame(ctx, toScreen, frame, outerAlpha = 1) {
  if (!frame || outerAlpha <= 0.01) return;
  // A previous-possession snapshot is drawn first, faintly, so the frozen
  // frame answers "what changed since the ball turned over?".
  if (frame.previous) drawFrozenFrame(ctx, toScreen, frame.previous, outerAlpha * 0.32);
  ctx.save();
  // Frozen analytical context: the sight picture and lane geometry at the
  // instant of capture, drawn beneath the body ghosts.
  if (frame.vision?.conePoints?.length >= 3) {
    clipPitch(ctx, toScreen);
    if (traceWorldPolygon(ctx, toScreen, frame.vision.conePoints)) {
      ctx.globalAlpha = 0.10 * outerAlpha;
      ctx.fillStyle = 'rgba(82,180,76,1)';
      ctx.fill();
      ctx.globalAlpha = 0.42 * outerAlpha;
      ctx.strokeStyle = 'rgba(155,217,149,0.95)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  for (const lane of frame.lanes ?? []) {
    if (!Number.isFinite(lane.centerY) || !Number.isFinite(lane.x0) || !Number.isFinite(lane.x1)) continue;
    const [x0, y0] = toScreen(lane.x0, lane.centerY);
    const [x1, y1] = toScreen(lane.x1, lane.centerY);
    const [, top] = toScreen(lane.x0, lane.y1);
    const [, bottom] = toScreen(lane.x0, lane.y0);
    ctx.globalAlpha = 0.055 * outerAlpha;
    ctx.fillStyle = 'rgba(82,180,245,1)';
    ctx.fillRect(Math.min(x0, x1), Math.min(top, bottom), Math.abs(x1 - x0), Math.abs(bottom - top));
    ctx.globalAlpha = 0.34 * outerAlpha;
    ctx.strokeStyle = 'rgba(104,189,249,0.95)';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 6]);
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  for (const p of frame.players ?? []) {
    const [sx, sy] = toScreen(p.x, p.y);
    const rgb = TEAM_RGB[p.team === 1 ? 'away' : 'home'].join(',');
    const isGk = p.role === ROLE.GK || p.shirt === 1;
    const traceGhost = () => {
      ctx.beginPath();
      if (!isGk) {
        ctx.arc(sx, sy, 7, 0, Math.PI * 2);
        return;
      }
      const h = 8.4;
      ctx.moveTo(sx, sy - h);
      ctx.lineTo(sx + h * 0.94, sy + h * 0.62);
      ctx.lineTo(sx - h * 0.94, sy + h * 0.62);
      ctx.closePath();
    };
    ctx.globalAlpha = 0.16 * outerAlpha;
    ctx.fillStyle = `rgba(${rgb},1)`;
    traceGhost();
    ctx.fill();
    ctx.globalAlpha = 0.55 * outerAlpha;
    ctx.strokeStyle = `rgba(${rgb},1)`;
    ctx.lineWidth = 1.1;
    ctx.setLineDash([3, 3]);
    traceGhost();
    ctx.stroke();
    if (Number.isFinite(p.shirt)) {
      ctx.globalAlpha = 0.72 * outerAlpha;
      ctx.fillStyle = 'rgba(239,248,254,1)';
      ctx.font = '700 8px ui-sans-serif, Manrope, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(p.shirt), sx, sy + 0.3);
    }
  }
  if (frame.ball) {
    const [bx, by] = toScreen(frame.ball.x, frame.ball.y);
    ctx.globalAlpha = 0.7 * outerAlpha;
    ctx.strokeStyle = 'rgba(200,97,209,1)';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.arc(bx, by, 6.5, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  ctx.restore();
}

// ── Substitution ghosts ────────────────────────────────────────
export function drawSubstitutionFx(ctx, toScreen, items) {
  if (!items || items.length === 0) return;
  ctx.save();
  for (const t of items) {
    if (t.outgoing) {
      const [sx, sy] = toScreen(t.outgoing.x, t.outgoing.y);
      ctx.globalAlpha = Math.max(0, Math.min(1, t.outgoing.alpha ?? 0.5));
      ctx.beginPath();
      ctx.arc(sx, sy, 7, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(229,168,232,0.7)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(23,20,55,0.9)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = 'rgba(23,20,55,0.9)';
      ctx.font = '700 8px ui-sans-serif, Manrope, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(t.outgoing.shirt), sx, sy + 0.2);
    }
    if (t.incoming) {
      const [sx, sy] = toScreen(t.incoming.x, t.incoming.y);
      ctx.globalAlpha = Math.max(0, Math.min(1, t.incoming.alpha ?? 0.5));
      ctx.beginPath();
      ctx.arc(sx, sy, 7, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(117,198,110,0.7)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(23,20,55,0.9)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = 'rgba(23,20,55,0.9)';
      ctx.font = '700 8px ui-sans-serif, Manrope, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(t.incoming.shirt), sx, sy + 0.2);
    }
  }
  ctx.globalAlpha = 1;
  ctx.restore();
}

// ── Celebration ghosts ─────────────────────────────────────────
export function drawCelebrationFx(ctx, toScreen, fx) {
  if (!fx || (!fx.run && (!fx.mob || fx.mob.length === 0))) return;
  ctx.save();
  if (fx.run) {
    const [sx, sy] = toScreen(fx.run.x, fx.run.y);
    ctx.globalAlpha = Math.max(0, Math.min(1, fx.run.alpha ?? 0.5));
    ctx.beginPath();
    ctx.arc(sx, sy, 7, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(229,168,232,0.9)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(23,20,55,0.9)';
    ctx.lineWidth = 1.1;
    ctx.stroke();
    ctx.fillStyle = 'rgba(23,20,55,0.9)';
    ctx.font = '700 8px ui-sans-serif, Manrope, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(fx.run.shirt), sx, sy + 0.2);
  }
  for (const m of (fx.mob || [])) {
    const [sx, sy] = toScreen(m.x, m.y);
    ctx.globalAlpha = Math.max(0, Math.min(1, m.alpha ?? 0.5));
    ctx.beginPath();
    ctx.arc(sx, sy, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(229,168,232,0.6)';
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  ctx.restore();
}

// ── Shared lane look: team palette + glow band ────────────────
// Attacking lanes and the run-space highlight share one style: the owning
// team's colour with light/pale ramps mixed toward white.

/** Barely-visible multiplier for the non-best same-team lanes. */
const INACTIVE_LANE_DIM = 0.14;

/** Team palette as CSS triplets: base, light (45% to white), pale (75%). */
function lanePalette(team) {
  const base = TEAM_RGB[team === 1 ? 'away' : 'home'];
  const mix = (t) => base.map((c) => Math.round(c + (255 - c) * t)).join(',');
  return { base: base.join(','), light: mix(0.45), pale: mix(0.75) };
}

// Glowing rounded outline + directional area wash for one lane band.
// `geom` is world { x0, tipX, y0, y1 }; `pal` is a lanePalette.
function drawLaneGlowBand(ctx, toScreen, geom, pal, alpha) {
  const [bx0, byTop] = toScreen(geom.x0, geom.y1);
  const [bx1, byBottom] = toScreen(geom.tipX, geom.y0);
  const x = Math.min(bx0, bx1);
  const y = Math.min(byTop, byBottom);
  const w = Math.abs(bx1 - bx0);
  const h = Math.abs(byBottom - byTop);
  if (w < 2 || h < 2 || alpha <= 0.01) return;
  // Area wash: quiet at halfway, brighter toward the tip.
  const wash = ctx.createLinearGradient(bx0, 0, bx1, 0);
  wash.addColorStop(0, `rgba(${pal.base},0)`);
  wash.addColorStop(1, `rgba(${pal.base},0.14)`);
  ctx.globalAlpha = alpha;
  ctx.fillStyle = wash;
  ctx.fillRect(x, y, w, h);
  const trace = () => {
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, w, h, 6);
    else ctx.rect(x, y, w, h);
  };
  // Glow pass, then the bright core.
  ctx.save();
  ctx.globalAlpha = alpha * 0.8;
  ctx.shadowColor = `rgba(${pal.base},0.9)`;
  ctx.shadowBlur = 14;
  ctx.strokeStyle = `rgba(${pal.light},0.75)`;
  ctx.lineWidth = 2.2;
  trace();
  ctx.stroke();
  ctx.restore();
  ctx.globalAlpha = alpha * 0.9;
  ctx.strokeStyle = `rgba(${pal.pale},0.9)`;
  ctx.lineWidth = 1;
  trace();
  ctx.stroke();
}

// ── Attack lanes (four horizontal channels on the attacked half) ──
/**
 * Draw the possession team's attacking channels. Only the single
 * best-conversion lane burns bright — glowing centre line, glowing outline
 * and area wash, all in the possession team's colour; the other bands stay
 * tracked but dim to barely visible so the eye goes straight to the answer.
 * Lanes grow from the halfway line toward the goal and carry a bright pulse
 * after a completed pass. No arrowheads: the lane itself is the message.
 */
export function drawAttackLanes(ctx, toScreen, lanes, outerAlpha = 1, variant = 'classic', activeTeam = null, resolveTarget = null) {
  laneTargetHits.length = 0;
  if (!lanes || lanes.length === 0 || outerAlpha <= 0.01) return;
  const visible = lanes.filter((lane) => (lane.alpha ?? 1) > 0.01);
  if (visible.length === 0) return;
  ctx.save();
  clipPitch(ctx, toScreen);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // Weakest first: the best lane's glow stays on top.
  const ordered = [...visible].sort((a, b) => (a.score ?? 0) - (b.score ?? 0));
  const best = selectBestLane(visible, activeTeam);
  for (const lane of ordered) {
    const ghost = Number.isFinite(activeTeam) && Number.isFinite(lane.team) && lane.team !== activeTeam;
    const isBest = lane === best;
    // Best weight from the tracker eases 0→1 across a handover, so the
    // highlight rolls between lanes; raw lane lists without it fall back to
    // binary. One lane burns; the rest dim to barely visible. Ghosts keep
    // their handover alpha and their old team colour.
    const bw = Number.isFinite(lane.best) ? Math.min(1, Math.max(0, lane.best)) : (isBest ? 1 : 0);
    const dim = ghost ? 0.32 : INACTIVE_LANE_DIM + (1 - INACTIVE_LANE_DIM) * bw;
    const a = (lane.alpha ?? 1) * outerAlpha * dim;
    if (a <= 0.01) continue;
    const pal = lanePalette(Number.isFinite(lane.team) ? lane.team : activeTeam);
    if (lane.blur > 0.05) {
      try { ctx.filter = `blur(${lane.blur.toFixed(2)}px)`; } catch { /* ignore */ }
    } else {
      ctx.filter = 'none';
    }
    const score = Math.min(1, Math.max(0, lane.score ?? 0.5));
    const growth = Math.min(1, Math.max(0, lane.growth ?? 1));
    const y = lane.centerY;
    const tipX = lane.x0 + (lane.x1 - lane.x0) * growth;
    const [sx0, sy] = toScreen(lane.x0, y);
    const [sxTip, syTip] = toScreen(tipX, y);

    // 1. Directional band wash: quiet at halfway, brighter toward the goal.
    const [bx0, byTop] = toScreen(lane.x0, lane.y1);
    const [bx1, byBottom] = toScreen(tipX, lane.y0);
    const band = ctx.createLinearGradient(sx0, sy, sxTip, syTip);
    band.addColorStop(0, `rgba(${pal.base},0)`);
    band.addColorStop(0.45, `rgba(${pal.base},0.55)`);
    band.addColorStop(1, `rgba(${pal.light},1)`);
    ctx.globalAlpha = a * (0.035 + 0.085 * score);
    ctx.fillStyle = band;
    ctx.fillRect(
      Math.min(bx0, bx1),
      Math.min(byTop, byBottom),
      Math.abs(bx1 - bx0),
      Math.abs(byBottom - byTop),
    );

    // 2. Internal channel boundaries: dashed, so they never read as pitch
    // markings. Touchline edges are left to the pitch itself.
    ctx.globalAlpha = a * (0.03 + 0.05 * score);
    ctx.strokeStyle = `rgba(${pal.base},1)`;
    ctx.lineWidth = 1;
    ctx.setLineDash([10, 12]);
    for (const edgeY of [lane.y0, lane.y1]) {
      if (Math.abs(edgeY) >= PITCH.halfWidth - 0.01) continue;
      const [ex0, ey0] = toScreen(lane.x0, edgeY);
      const [ex1, ey1] = toScreen(tipX, edgeY);
      ctx.beginPath();
      ctx.moveTo(ex0, ey0);
      ctx.lineTo(ex1, ey1);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // 3. Glow under-stroke, then the bright core. Both fade in from halfway
    // so the channel grows out of the line rather than starting abruptly.
    const line = ctx.createLinearGradient(sx0, sy, sxTip, syTip);
    line.addColorStop(0, `rgba(${pal.base},0.12)`);
    line.addColorStop(0.35, `rgba(${pal.base},0.8)`);
    line.addColorStop(1, `rgba(${pal.pale},1)`);
    ctx.strokeStyle = line;
    ctx.globalAlpha = a * (0.06 + 0.17 * score);
    ctx.lineWidth = 5 + 5 * score;
    ctx.beginPath();
    ctx.moveTo(sx0, sy);
    ctx.lineTo(sxTip, syTip);
    ctx.stroke();
    ctx.globalAlpha = a * (0.12 + 0.5 * score);
    ctx.lineWidth = 1.2 + 2.0 * score;
    ctx.beginPath();
    ctx.moveTo(sx0, sy);
    ctx.lineTo(sxTip, syTip);
    ctx.stroke();

    // 3a. Best-lane glow: the glowing outline and area wash roll out with the
    // best weight and roll down as the lane loses the highlight. Ghost lanes
    // carry their old team colour in the band itself, so no stripe is needed.
    if (!ghost && bw > 0.02) {
      drawLaneGlowBand(ctx, toScreen, { x0: lane.x0, tipX, y0: lane.y0, y1: lane.y1 }, pal, a * bw);
    }

    // 3b. Ghost trail: three fading echoes behind the leading edge, so the
    // lane reads as a moving corridor rather than a static bar.
    if (variant === 'ghost-trail') {
      const dirSign = Math.sign(sxTip - sx0) || 1;
      for (let k = 1; k <= 3; k++) {
        const off = dirSign * k * 7;
        ctx.globalAlpha = a * (0.18 - k * 0.04) * (0.5 + score);
        ctx.lineWidth = 1.0;
        ctx.beginPath();
        ctx.moveTo(sx0, sy);
        ctx.lineTo(sxTip - off, syTip);
        ctx.stroke();
      }
    }

    // 4. Soft leading cap: the lane arrives rather than stopping dead.
    const headR = 5 + 8 * score;
    const head = ctx.createRadialGradient(sxTip, syTip, 0, sxTip, syTip, headR);
    head.addColorStop(0, `rgba(${pal.light},0.55)`);
    head.addColorStop(1, `rgba(${pal.base},0)`);
    ctx.globalAlpha = a * (0.12 + 0.22 * score);
    ctx.fillStyle = head;
    ctx.beginPath();
    ctx.arc(sxTip, syTip, headR, 0, Math.PI * 2);
    ctx.fill();

    // 4b. Corridor variant: name the pass destination at the end of the lane.
    // The chip crossfades with the best weight; hits stay on the binary best.
    if (!ghost && bw > 0.02 && variant === 'corridor' && lane.target) {
      const live = resolveTarget ? resolveTarget(lane.target) : null;
      const targetX = Number.isFinite(live?.x) ? live.x : lane.target.x;
      const targetY = Number.isFinite(live?.y) ? live.y : lane.target.y;
      const [tx, ty] = toScreen(targetX, targetY);
      const [px, py] = toScreen(lane.target.x, lane.target.y);
      if (Math.hypot(tx - px, ty - py) > 3) {
        ctx.globalAlpha = a * 0.18 * bw;
        ctx.strokeStyle = `rgba(${pal.light},0.8)`;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 4]);
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(tx, ty);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.globalAlpha = a * 0.9 * bw;
      ctx.fillStyle = 'rgba(23, 20, 55, 0.82)';
      ctx.strokeStyle = `rgba(${pal.light},0.9)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(tx, ty, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      if (Number.isFinite(lane.target.shirt)) {
        ctx.fillStyle = 'rgba(217,238,253,1)';
        ctx.font = '700 8px ui-sans-serif, Manrope, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(lane.target.shirt), tx, ty - 2);
        if (Number.isFinite(lane.target.p)) {
          ctx.fillStyle = `rgba(${pal.light},0.92)`;
          ctx.font = '600 6.5px ui-sans-serif, Manrope, system-ui, sans-serif';
          ctx.fillText(`${Math.round(lane.target.p * 100)}%`, tx, ty + 6);
        }
        if (isBest) laneTargetHits.push({
          x: tx,
          y: ty,
          shirt: lane.target.shirt,
          team: lane.target.team,
          p: lane.target.p,
        });
      }
    }

    // 5. Projection marker: where the carrier's velocity and acceleration put
    // him in ~1.8 s. A scan line across the band makes the brightest lane
    // answer "where is he going next?", not just "which lane is he in?".
    const pp = !ghost && bw > 0.02 && lane.projected ? lane.projectedPoint : null;
    if (pp) {
      const minX = Math.min(lane.x0, lane.x1);
      const maxX = Math.max(lane.x0, lane.x1);
      if (pp.x >= minX && pp.x <= maxX) {
        const [mx, my] = toScreen(pp.x, pp.y);
        // Scan line across the band.
        const [, vy0] = toScreen(pp.x, lane.y0);
        const [, vy1] = toScreen(pp.x, lane.y1);
        ctx.globalAlpha = a * (0.08 + 0.12 * score) * bw;
        ctx.strokeStyle = `rgba(${pal.pale},1)`;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 5]);
        ctx.beginPath();
        ctx.moveTo(mx, vy0);
        ctx.lineTo(mx, vy1);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
  }
  ctx.filter = 'none';
  ctx.globalAlpha = 1;
  ctx.restore();
}

// ── Attack channels (run arrows + landing washes) ─────────────────
export function drawAttackChannels(ctx, toScreen, channels, outerAlpha = 1, variant = 'classic', activeTeam = null) {
  if (!channels || channels.length === 0 || outerAlpha <= 0.01) return;
  // Rank the live team's runs: only the most and next-most impactful read as
  // channels. The best burns at full strength; the second is clearly dimmer;
  // anything beyond them (and old-possession ghosts) fades well back so the
  // eye goes to the two runs that matter.
  const live = [];
  const ghosts = [];
  for (const ch of channels) {
    if (!ch || !ch.from || !ch.to) continue;
    const team = Number.isFinite(ch.player?.team) ? ch.player.team : null;
    if (Number.isFinite(activeTeam) && team !== null && team !== activeTeam) ghosts.push(ch);
    else live.push(ch);
  }
  const weightOf = (ch) => (ch.score ?? 0) * (ch.alpha ?? 1);
  live.sort((a, b) => weightOf(b) - weightOf(a));
  const best = live[0] ?? null;
  const second = live[1] ?? null;
  const SECOND_DIM = 0.46;
  const REST_DIM = 0.14;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const ch of channels) {
    if (!ch.from || !ch.to) continue;
    let rank = REST_DIM;
    if (ch === best) rank = 1;
    else if (ch === second) rank = SECOND_DIM;
    else if (ghosts.includes(ch)) rank = 0.3;
    const a = (ch.alpha ?? 1) * outerAlpha * rank;
    if (a <= 0.01) continue;
    // The `arrows` default paints in the runner's team colour; the lab
    // alternates keep their signature pink.
    const chTeam = Number.isFinite(ch.player?.team) ? ch.player.team
      : Number.isFinite(activeTeam) ? activeTeam : 0;
    const ink = variant === 'arrows' ? lanePalette(chTeam).base : '200,97,209';
    if (ch.blur > 0.05) {
      try { ctx.filter = `blur(${ch.blur.toFixed(2)}px)`; } catch { /* ignore */ }
    } else {
      ctx.filter = 'none';
    }
    const score = Number.isFinite(ch.score) ? Math.max(0, Math.min(1, ch.score)) : 0.5;
    const g = smoothstep(ch.growth ?? 1);
    const [fx, fy] = toScreen(ch.from.x, ch.from.y);
    // Grow in world space so the curve stays geometrically correct.
    const tip = {
      x: ch.from.x + (ch.to.x - ch.from.x) * g,
      y: ch.from.y + (ch.to.y - ch.from.y) * g,
    };
    const dx = ch.to.x - ch.from.x;
    const dy = ch.to.y - ch.from.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const curve = variant === 'arrows' ? 0 : (ch.curve ?? 0) * g;
    const control = {
      x: (ch.from.x + tip.x) / 2 + nx * curve,
      y: (ch.from.y + tip.y) / 2 + ny * curve,
    };
    const [tx, ty] = toScreen(tip.x, tip.y);
    const [cx, cy] = toScreen(control.x, control.y);
    const width = 1.3 + 1.2 * score;
    // Soft glow pass.
    if (variant !== 'heat-landing') {
      ctx.globalAlpha = a * (0.09 + 0.08 * score);
      ctx.strokeStyle = `rgba(${ink},1)`;
      ctx.lineWidth = width * 1.9;
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.quadraticCurveTo(cx, cy, tx, ty);
      ctx.stroke();
    }
    const showShaft = variant !== 'heat-landing' && variant !== 'lanes' && variant !== 'ghosts';
    if (showShaft) {
      // Main shaft.
      ctx.globalAlpha = a * (0.27 + 0.23 * score);
      ctx.lineWidth = variant === 'minimal' ? 0.8 : width;
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.quadraticCurveTo(cx, cy, tx, ty);
      ctx.stroke();
    }
    if (variant === 'lanes') {
      // A run corridor: wide translucent band with a calm centerline.
      ctx.globalAlpha = a * (0.05 + 0.06 * score);
      ctx.lineWidth = 13 + 12 * score;
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.quadraticCurveTo(cx, cy, tx, ty);
      ctx.stroke();
      ctx.globalAlpha = a * (0.28 + 0.24 * score);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.quadraticCurveTo(cx, cy, tx, ty);
      ctx.stroke();
    }
    if (variant === 'ghosts') {
      // A dotted trace plus three fading echoes at the landing end.
      ctx.globalAlpha = a * 0.35;
      ctx.setLineDash([2, 5]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(fx, fy);
      ctx.quadraticCurveTo(cx, cy, tx, ty);
      ctx.stroke();
      ctx.setLineDash([]);
      for (let k = 1; k <= 3; k++) {
        const t = Math.max(0, 1 - k * 0.14);
        const ex = (1 - t) * (1 - t) * fx + 2 * (1 - t) * t * cx + t * t * tx;
        const ey = (1 - t) * (1 - t) * fy + 2 * (1 - t) * t * cy + t * t * ty;
        ctx.globalAlpha = a * (0.28 - k * 0.06);
        ctx.fillStyle = 'rgba(200,97,209,1)';
        ctx.beginPath();
        ctx.arc(ex, ey, 3.5 - k * 0.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    const showArrow = variant === 'classic' || variant === 'arrows';
    // Arrowhead follows the curve tangent at the tip.
    const hx = tx - cx;
    const hy = ty - cy;
    const hl = Math.hypot(hx, hy) || 1;
    const ux = hx / hl;
    const uy = hy / hl;
    if (showArrow) {
      const head = (7 + 4 * score) * Math.max(0.18, g);
      ctx.globalAlpha = a * (0.45 + 0.25 * score);
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(tx - ux * head - uy * 4, ty - uy * head + ux * 4);
      ctx.lineTo(tx - ux * head + uy * 4, ty - uy * head - ux * 4);
      ctx.closePath();
      ctx.fillStyle = `rgba(${ink},1)`;
      ctx.fill();
    }
    // Anchor ring: the run belongs to this player.
    if (variant !== 'heat-landing') {
      ctx.globalAlpha = a * 0.22;
      ctx.beginPath();
      ctx.arc(fx, fy, 7 + 1.5 * g, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(${ink},1)`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // Lane landing: tint the destination channel and pulse gold where the
    // run arrives. Cyan lanes answer "where can the ball go?"; gold landings
    // answer "where should this man arrive?".
    if (ch.landing && variant !== 'minimal' && variant !== 'arrows') {
      const l = ch.landing;
      const lg = Math.max(0.15, g);
      // Anchor the glow to the arrow tip, not the raw sampled target: the
      // tracked endpoint eases, so the raw target can sit metres ahead of the
      // head during a cut. Tying them together keeps the gold arrival locked
      // to the arrow at every frame.
      const lx = tx;
      const ly = ty;
      const [tx0, tyTop] = toScreen(l.x0, l.y1);
      const [tx1, tyBottom] = toScreen(l.x1, l.y0);
      ctx.globalAlpha = a * lg * (0.012 + 0.018 * score);
      ctx.fillStyle = 'rgba(200,97,209,1)';
      ctx.fillRect(
        Math.min(tx0, tx1),
        Math.min(tyTop, tyBottom),
        Math.abs(tx1 - tx0),
        Math.abs(tyBottom - tyTop),
      );
      // Soft elliptical landing wash, elongated along the lane.
      ctx.save();
      ctx.translate(lx, ly);
      ctx.scale(1, 0.42);
      const r = 18 + 12 * score;
      const landingGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
      landingGrad.addColorStop(0, 'rgba(229,168,232,0.42)');
      landingGrad.addColorStop(0.55, 'rgba(200,97,209,0.16)');
      landingGrad.addColorStop(1, 'rgba(200,97,209,0)');
      ctx.globalAlpha = a * lg;
      ctx.fillStyle = landingGrad;
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      // Bright core through the landing spot, parallel to the channel.
      const [cx0, cy0] = toScreen(tip.x - 2.6, tip.y);
      const [cx1, cy1] = toScreen(tip.x + 2.6, tip.y);
      ctx.globalAlpha = a * lg * (0.24 + 0.3 * score);
      ctx.strokeStyle = 'rgba(229,168,232,1)';
      ctx.lineWidth = 1.2 + 1.4 * score;
      ctx.beginPath();
      ctx.moveTo(cx0, cy0);
      ctx.lineTo(cx1, cy1);
      ctx.stroke();
      // Landing ring marks the exact arrival point.
      ctx.globalAlpha = a * lg * 0.35;
      ctx.beginPath();
      ctx.arc(lx, ly, 5 + 2 * score, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(229,168,232,1)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
  ctx.filter = 'none';
  ctx.globalAlpha = 1;
  ctx.restore();
}

/**
 * Run-space highlight: the original landing-lane treatment for the two most
 * impactful runs. Each lane is the full horizontal attacking channel, grown
 * from halfway toward the goal with the same glowing outline + area wash as
 * the best passing lane, in the attacking team's colour. The best run burns
 * at full strength; the second is clearly dimmer. The selector already
 * decides which two runs matter from gaps, defender proximity, angles and
 * situation; this function only paints that ranking. Part of the `arrows`
 * default; the lab alternates stay pure. Returns the best lane index, or null.
 */
export function drawRunSpaceLane(ctx, toScreen, channels, outerAlpha = 1, activeTeam = null) {
  if (!channels || channels.length === 0 || outerAlpha <= 0.01) return null;
  const ranked = channels
    .filter((ch) => ch && ch.landing && (ch.alpha ?? 1) * outerAlpha > 0.01)
    .sort((a, b) => ((b.score ?? 0) * (b.alpha ?? 1)) - ((a.score ?? 0) * (a.alpha ?? 1)))
    .slice(0, 2);
  if (ranked.length === 0) return null;
  const drawnLanes = new Set();
  ctx.save();
  clipPitch(ctx, toScreen);
  for (let i = 0; i < ranked.length; i++) {
    const ch = ranked[i];
    const l = ch.landing;
    // Two runners can land in the same band: the lane is already on screen,
    // so the dimmer duplicate would only muddy the bright wash.
    const laneKey = `${l.y0}:${l.y1}:${l.x0}:${l.x1}`;
    if (drawnLanes.has(laneKey)) continue;
    drawnLanes.add(laneKey);
    const team = Number.isFinite(activeTeam) ? activeTeam
      : Number.isFinite(ch.player?.team) ? ch.player.team : 0;
    const g = ch.growth ?? 1;
    const tipX = l.x0 + (l.x1 - l.x0) * g;
    const alpha = (ch.alpha ?? 1) * outerAlpha * (i === 0 ? 1 : 0.46);
    drawLaneGlowBand(ctx, toScreen, { x0: l.x0, tipX, y0: l.y0, y1: l.y1 },
      lanePalette(team), alpha);
  }
  ctx.restore();
  return ranked[0].landing.lane ?? null;
}

// ── Dribble-gap triangle ────────────────────────────────
/**
 * The live dribble zone: carrier plus the two defenders either side of the
 * largest gap ahead. Every vertex keeps its own team's primary colour — the
 * dribbler in his blue/pink, the two defenders in theirs — so the triangle
 * reads as an attacker against a defence, not as one team-coloured shape.
 * Dashed edges blend between the endpoint colours; the area wash originates
 * at the carrier and dissolves toward the defender line. `zone` is the
 * tracker output `{ a, d1, d2, alpha, team }` in world metres; a missing
 * vertex team falls back to the possession team so old callers still draw.
 */
export function drawDribbleZone(ctx, toScreen, zone, outerAlpha = 1, team = 0) {
  if (!zone || !zone.a || !zone.d1 || !zone.d2) return;
  const a = (zone.alpha ?? 1) * outerAlpha;
  if (a <= 0.01) return;
  const fallbackTeam = Number.isFinite(zone.team) ? zone.team : team;
  const carrierPal = lanePalette(Number.isFinite(zone.a.team) ? zone.a.team : fallbackTeam);
  const d1Pal = lanePalette(Number.isFinite(zone.d1.team) ? zone.d1.team : fallbackTeam);
  const d2Pal = lanePalette(Number.isFinite(zone.d2.team) ? zone.d2.team : fallbackTeam);
  const [ax, ay] = toScreen(zone.a.x, zone.a.y);
  const [bx, by] = toScreen(zone.d1.x, zone.d1.y);
  const [cx, cy] = toScreen(zone.d2.x, zone.d2.y);
  ctx.save();
  clipPitch(ctx, toScreen);
  ctx.lineJoin = 'round';
  const trace = () => {
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.lineTo(cx, cy);
    ctx.closePath();
  };
  // Area fill originates at the carrier and dissolves toward the defender
  // line: the wash reads as space opening in front of the attacker, not as a
  // shape owned by the defence.
  const baseX = (bx + cx) / 2;
  const baseY = (by + cy) / 2;
  const wash = ctx.createLinearGradient(ax, ay, baseX, baseY);
  wash.addColorStop(0, `rgba(${carrierPal.base},0.17)`);
  wash.addColorStop(0.6, `rgba(${d1Pal.base},0.07)`);
  wash.addColorStop(1, `rgba(${d1Pal.base},0.02)`);
  ctx.globalAlpha = a;
  ctx.fillStyle = wash;
  trace();
  ctx.fill();
  // Dashed edges are gradients between the two endpoint teams: carrier →
  // defender 1, carrier → defender 2, and the defender base. Both passes are
  // deliberately quiet; the zone is context, not a pitch marking.
  const edges = [
    [ax, ay, carrierPal, bx, by, d1Pal],
    [ax, ay, carrierPal, cx, cy, d2Pal],
    [bx, by, d1Pal, cx, cy, d2Pal],
  ];
  const strokeEdges = (stopAlpha) => {
    for (const [x1, y1, p1, x2, y2, p2] of edges) {
      const grad = ctx.createLinearGradient(x1, y1, x2, y2);
      grad.addColorStop(0, `rgba(${p1.light},${stopAlpha})`);
      grad.addColorStop(1, `rgba(${p2.light},${stopAlpha})`);
      ctx.strokeStyle = grad;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
  };
  ctx.save();
  ctx.setLineDash([6, 5]);
  ctx.globalAlpha = a * 0.3;
  ctx.shadowColor = `rgba(${carrierPal.base},0.55)`;
  ctx.shadowBlur = 8;
  ctx.lineWidth = 1.6;
  strokeEdges(0.55);
  ctx.restore();
  ctx.setLineDash([6, 5]);
  ctx.globalAlpha = a * 0.52;
  ctx.lineWidth = 0.95;
  strokeEdges(0.72);
  // Vertex boundary: each ring and inner dot carries that player's own team
  // primary colour. The carrier's marker is larger: it is the zone's origin.
  ctx.setLineDash([]);
  for (const [vx, vy, origin, pal] of [
    [ax, ay, true, carrierPal],
    [bx, by, false, d1Pal],
    [cx, cy, false, d2Pal],
  ]) {
    ctx.save();
    ctx.globalAlpha = a * 0.85;
    ctx.shadowColor = `rgba(${pal.base},0.95)`;
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.arc(vx, vy, origin ? 5.0 : 3.7, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${pal.base},0.22)`;
    ctx.fill();
    // The ring carries the team's base colour; the inner dot stays pale so
    // the corner still reads against a matching team-coloured wash.
    ctx.strokeStyle = `rgba(${pal.base},${origin ? 0.9 : 0.7})`;
    ctx.lineWidth = origin ? 1.8 : 1.3;
    ctx.stroke();
    ctx.restore();
    ctx.globalAlpha = a;
    ctx.fillStyle = `rgba(${pal.pale},1)`;
    ctx.beginPath();
    ctx.arc(vx, vy, origin ? 2.3 : 1.6, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// ── Passing network (on-pitch, live player positions) ───────────
// One pass spine: the outfield nodes are ordered from own goal to the
// attacked goal and only consecutive nodes are connected, so four players
// read a—b—c—d rather than a fully connected clique. The spine is drawn in
// the possession team's colour (home blue, away pink) from the first frame;
// the phase sequencer still spotlights DEF, MID, FWD, then the whole team by
// dimming each link through its deeper endpoint's unit. Only passes between
// the two consecutive players thicken that link; everything else leaves the
// layer untouched. Link strength steps up a per-unit pass ladder
// (DEF 1/4/10/22, MID 1/3/8/18, FWD 1/2/5/12).

// Tiered link styles per strength level 0–4: a clearly visible baseline
// thread for unit pairs that have yet to combine, then four steps up the
// unit's pass ladder as they keep exchanging the ball. The top two mesh tiers
// run much thicker and brighter with a glow pass, so frequently-used channels
// stand out from the quiet web; outlet wires always carry a glow pass.
const NETWORK_MESH_STYLE = Object.freeze([
  Object.freeze({ alpha: 0.3, width: 1.25 }),
  Object.freeze({ alpha: 0.42, width: 1.6 }),
  Object.freeze({ alpha: 0.56, width: 2.1 }),
  Object.freeze({ alpha: 0.7, width: 3.0 }),
  Object.freeze({ alpha: 0.88, width: 3.9 }),
]);
const NETWORK_OUTLET_STYLE = Object.freeze([
  Object.freeze({ alpha: 0.22, width: 1.15 }),
  Object.freeze({ alpha: 0.34, width: 1.45 }),
  Object.freeze({ alpha: 0.48, width: 1.9 }),
  Object.freeze({ alpha: 0.62, width: 2.4 }),
  Object.freeze({ alpha: 0.8, width: 3.1 }),
]);

const NETWORK_FADE_IN_TAU = 0.2;
const NETWORK_FADE_OUT_TAU = 0.6;
const NETWORK_EASE_TAU = 0.25;

function networkTarget(unit, n, outlet) {
  const table = outlet ? NETWORK_OUTLET_STYLE : NETWORK_MESH_STYLE;
  const level = networkLevel(unit ?? 'mid', n ?? 0);
  const style = table[Math.max(0, Math.min(table.length - 1, level))];
  return { alpha: style.alpha, width: style.width, level };
}

// The network reads as one team shape: wires, beads and rings all use the
// possession team's colour.
function teamNetworkRgb(team) {
  const c = TEAM_RGB[team === 1 ? 'away' : 'home'];
  return [c[0], c[1], c[2]];
}

/**
 * Per-link fade state so formation changes morph instead of popping: new
 * spine links fade in, links cut by a reorder fade out, and surviving wires
 * ease their width/brightness/colour toward the new tier.
 */
export function createNetworkFade() {
  const state = new Map(); // pairKey -> {a,b,unit,alpha,width,rgb}
  function pairKey(a, b) {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }
  function update(links, dt, outlet, team) {
    const step = Math.max(0, dt || 0);
    const kIn = 1 - Math.exp(-step / NETWORK_FADE_IN_TAU);
    const kOut = 1 - Math.exp(-step / NETWORK_FADE_OUT_TAU);
    const kEase = 1 - Math.exp(-step / NETWORK_EASE_TAU);
    const seen = new Set();
    // The first frame of a possession paints the base web at full strength:
    // there is no pass or ramp to wait for. Later additions (a regroup, a
    // promoted winger) still fade in.
    const fresh = state.size === 0;
    const targetOf = (l) => {
      const t = networkTarget(l.unit, l.n, outlet);
      return { alpha: t.alpha, width: t.width, level: t.level, rgb: teamNetworkRgb(team) };
    };
    for (const l of links ?? []) {
      if (!l || !l.a || !l.b) continue;
      const key = pairKey(l.a, l.b);
      seen.add(key);
      const target = targetOf(l);
      const cur = state.get(key);
      if (!cur) {
        state.set(key, {
          a: l.a, b: l.b, unit: l.unit ?? null, level: target.level,
          alpha: fresh ? target.alpha : 0, width: target.width, rgb: target.rgb.slice(),
          target,
        });
      } else {
        cur.a = l.a;
        cur.b = l.b;
        cur.unit = l.unit ?? null;
        cur.level = target.level;
        cur.target = target;
      }
    }
    // Ease everything toward its target; unseen entries decay to zero.
    for (const [key, cur] of state) {
      const target = seen.has(key) ? cur.target : { alpha: 0, width: cur.width, rgb: cur.rgb };
      const kA = target.alpha > cur.alpha ? kIn : kOut;
      cur.alpha += (target.alpha - cur.alpha) * (step > 0 ? kA : 1);
      cur.width += (target.width - cur.width) * (step > 0 ? kEase : 1);
      for (let i = 0; i < 3; i++) {
        cur.rgb[i] += (target.rgb[i] - cur.rgb[i]) * (step > 0 ? kEase : 1);
      }
      if (!seen.has(key) && cur.alpha < 0.01) state.delete(key);
    }
    return [...state.values()];
  }
  function reset() {
    state.clear();
  }
  return { update, reset };
}
/**
 * `livePositions` maps `team:shirt` to the current pitch position. When
 * present, nodes and links are anchored there, so the network moves with the
 * players instead of sitting on historical average-touch spots. The roster
 * snapshot carries the outfield pass spine, with each node tagged by its
 * dynamic DEF / MID / FWD band; `options.phase` spotlights one band at a time
 * (per-unit weights from the phase sequencer, absent = everything lit). Links
 * arrive sorted weakest-first, so the strongest channel is always drawn on
 * top.
 */
export function drawPassingNetwork(
  ctx,
  toScreen,
  snapshot,
  outerAlpha = 1,
  team = 0,
  livePositions = null,
  pulse = null,
  options = {},
) {
  if (!snapshot || !snapshot.nodes || snapshot.nodes.length === 0 || outerAlpha <= 0.01) return;
  const outlet = snapshot.mode === 'outlet';
  // Both modes carry the base spine from the first frame of possession;
  // outlet only changes where link weight comes from, never whether the
  // network exists.
  const maxTouches = snapshot.maxTouches || 1;
  const fade = options?.fade ?? null;
  const dt = Number.isFinite(options?.dt) ? options.dt : 0;
  const resolve = (node) => {
    if (!livePositions) return node;
    const key = `${node.team}:${node.shirt}`;
    const live = typeof livePositions.get === 'function'
      ? livePositions.get(key)
      : livePositions[key];
    // A departed/substituted shirt has no live body: drop it rather than
    // anchoring a link to a historical average position.
    return live ?? null;
  };
  const nodeByKey = new Map(snapshot.nodes.map((n) => [`${n.team}:${n.shirt}`, n]));
  // Spine mode when the snapshot carries units; otherwise the legacy log
  // scale keeps old callers rendering exactly as before.
  const unitMode = snapshot.nodes.some((n) => n.unit === 'def' || n.unit === 'mid' || n.unit === 'fwd');
  const teamRgb = teamNetworkRgb(team);
  const cssOf = (rgb) => `${rgb[0]},${rgb[1]},${rgb[2]}`;
  // Phase spotlight from the sequencer: per-unit weights (absent = all lit).
  // A cross-band connector follows its deeper endpoint's unit weight, so the
  // spine lights from the back line forward.
  const phase = options?.phase ?? null;
  const phaseW = (unit) => (!unit || !phase ? 1 : (phase[unit] ?? 1));
  ctx.save();
  ctx.lineCap = 'round';
  // Links first, behind the nodes. Tiered intensity: a pair steps up its
  // unit's pass ladder as it keeps combining and steps back down (toward a
  // ghost) when it stops, so strength reads as absolute count, never as a
  // normalised local maximum.
  const pairSet = new Set();
  for (const l of snapshot.links ?? []) {
    pairSet.add(l.a < l.b ? `${l.a}|${l.b}` : `${l.b}|${l.a}`);
  }
  const displayLinks = fade
    ? fade.update(snapshot.links ?? [], dt, outlet, team)
      .map((d) => ({ a: d.a, b: d.b, unit: d.unit, n: 0, alpha: d.alpha, width: d.width, level: d.level ?? 0, rgb: d.rgb }))
    : (snapshot.links ?? []).map((l) => {
        if (unitMode && l.unit) {
          const t = networkTarget(l.unit, l.n, outlet);
          return { a: l.a, b: l.b, unit: l.unit, n: l.n, alpha: t.alpha, width: t.width, level: t.level, rgb: teamRgb };
        }
        // Legacy fallback: the old continuous log scale in team colours.
        const logMax = Math.log2(1 + (outlet ? 4 : 8));
        const t = l.n > 0 ? Math.min(1, Math.log2(1 + l.n) / logMax) : 0;
        const alpha = outlet ? 0.15 + 0.5 * t : (l.n > 0 ? 0.05 + 0.5 * t * t : 0.11);
        const width = outlet ? 1.0 + 1.9 * t : (l.n > 0 ? 0.9 + 2.1 * t : 1.0);
        return { a: l.a, b: l.b, unit: null, n: l.n, alpha, width, level: 0, rgb: teamRgb };
      });
  // Weakest first so the strongest channel is always drawn on top.
  displayLinks.sort((x, y) => x.alpha - y.alpha);
  for (const l of displayLinks) {
    if ((l.alpha ?? 0) * outerAlpha < 0.004) continue;
    const nodeA = nodeByKey.get(l.a);
    const nodeB = nodeByKey.get(l.b);
    if (!nodeA || !nodeB) continue;
    const a = resolve(nodeA);
    const b = resolve(nodeB);
    if (!a || !b) continue;
    const wireW = Math.max(phaseW(nodeA.unit), phaseW(nodeB.unit));
    if (wireW <= 0) continue;
    const [ax, ay] = toScreen(a.x, a.y);
    const [bx, by] = toScreen(b.x, b.y);
    const alpha = l.alpha * outerAlpha * wireW;
    ctx.strokeStyle = `rgba(${cssOf(l.rgb)},1)`;
    // Outlet wires always get the glow-under-core treatment; mesh wires earn
    // it at level 3+, so frequently-used spine links read thicker and
    // brighter than the quiet connectors around them.
    if (outlet || (l.level ?? 0) >= 3) {
      ctx.globalAlpha = alpha * (outlet ? 0.3 : 0.35);
      ctx.lineWidth = l.width * (outlet ? 2.8 : 2.6);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    }
    ctx.globalAlpha = alpha;
    ctx.lineWidth = l.width;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
  }
  // Pass pulse: one bead travelling from the passer to the receiver in the
  // team colour, dimmed with the wire when its phase is out of the spotlight.
  // The spine only pulses along consecutive links; a pass between two
  // non-adjacent nodes draws no bead and no transient thread.
  if (pulse && nodeByKey.size > 0) {
    const pair = pulse.a < pulse.b ? `${pulse.a}|${pulse.b}` : `${pulse.b}|${pulse.a}`;
    const nodeA = nodeByKey.get(pulse.a);
    const nodeB = nodeByKey.get(pulse.b);
    if (nodeA && nodeB) {
      const a = resolve(nodeA);
      const b = resolve(nodeB);
      const onWire = pairSet.has(pair);
      if (a && b && (onWire || !unitMode)) {
        const [ax, ay] = toScreen(a.x, a.y);
        const [bx, by] = toScreen(b.x, b.y);
        const u = smoothstep(pulse.progress ?? 0);
        const wireW = Math.max(phaseW(nodeA.unit), phaseW(nodeB.unit));
        const fadeAmt = Math.sin(Math.PI * Math.min(1, Math.max(0, pulse.progress ?? 0))) * wireW;
        const px = ax + (bx - ax) * u;
        const py = ay + (by - ay) * u;
        const rgb = cssOf(teamRgb);
        // Legacy webs can carry a pass that has no retained wire; give the
        // bead a transient ghost thread so it stays readable. The unit spine
        // always has its connector already, so nothing extra is drawn.
        if (!onWire) {
          ctx.globalAlpha = 0.11 * fadeAmt * outerAlpha;
          ctx.strokeStyle = `rgba(${rgb},1)`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
        }
        ctx.globalAlpha = 0.2 * fadeAmt * outerAlpha;
        ctx.fillStyle = `rgba(${rgb},1)`;
        ctx.beginPath();
        ctx.arc(px, py, 8, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 0.9 * fadeAmt * outerAlpha;
        ctx.beginPath();
        ctx.arc(px, py, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  // Node rings sit around the live bodies (the body itself already carries
  // the shirt number, so the ring only encodes involvement volume).
  for (const n of snapshot.nodes) {
    const liveN = resolve(n);
    if (!liveN) continue;
    const nodeW = phaseW(n.unit);
    if (nodeW <= 0) continue;
    const [sx, sy] = toScreen(liveN.x, liveN.y);
    const involvement = n.n > 0 ? Math.sqrt(n.n / maxTouches) : 0;
    const r = 7 + 2.5 * involvement;
    const rgb = cssOf(teamRgb);
    ctx.globalAlpha = (0.1 + 0.1 * involvement) * outerAlpha * nodeW;
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${rgb},1)`;
    ctx.fill();
    ctx.globalAlpha = (0.26 + 0.24 * involvement) * outerAlpha * nodeW;
    ctx.strokeStyle = `rgba(${rgb},1)`;
    ctx.lineWidth = 1.1;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.restore();
}

// ── Vision ─────────────────────────────────────────────────────
function clipPitch(ctx, toScreen) {
  const [x0, y0] = toScreen(-52.5, 34);
  const [x1, y1] = toScreen(52.5, -34);
  ctx.beginPath();
  ctx.rect(
    Math.min(x0, x1),
    Math.min(y0, y1),
    Math.abs(x1 - x0),
    Math.abs(y1 - y0),
  );
  ctx.clip();
}

function traceWorldPolygon(ctx, toScreen, points) {
  if (!points || points.length < 3) return false;
  const [sx0, sy0] = toScreen(points[0].x, points[0].y);
  ctx.beginPath();
  ctx.moveTo(sx0, sy0);
  for (let i = 1; i < points.length; i++) {
    const [sx, sy] = toScreen(points[i].x, points[i].y);
    ctx.lineTo(sx, sy);
  }
  ctx.closePath();
  return true;
}

/**
 * Long raycast vision: a faint field wash, dark shadow wedges behind every
 * blocking body, then the lit polygon filled with a radial falloff. Drawn
 * beneath the near cone so immediate awareness stays the brighter layer.
 */
export function drawVisionField(ctx, toScreen, field, outerAlpha = 1, pixelsPerMetre = 1, variant = 'classic') {
  if (!field || !field.apex || outerAlpha <= 0.01) return;
  ctx.save();
  clipPitch(ctx, toScreen);
  ctx.lineJoin = 'round';

  // 1. Potential field: the full arc at a whisper.
  if (traceWorldPolygon(ctx, toScreen, field.sector)) {
    ctx.globalAlpha = 0.05 * outerAlpha;
    ctx.fillStyle = 'rgba(82,180,76,1)';
    ctx.fill();
  }

  // 2. Occlusion: penumbra first, umbra on top. The shadow fills are clipped
  // to the lit arc, so a blocker never darkens ground the light never reached.
  // Overlapping shadows compound, so double-covered ground reads deeper.
  if (field.shadows?.length) {
    ctx.save();
    if (traceWorldPolygon(ctx, toScreen, field.sector)) ctx.clip();
    for (const shadow of field.shadows) {
      if (traceWorldPolygon(ctx, toScreen, shadow.penumbra)) {
        ctx.globalAlpha = (shadow.own ? 0.04 : 0.055) * outerAlpha;
        ctx.fillStyle = 'rgba(4,10,15,1)';
        ctx.fill();
      }
      if (traceWorldPolygon(ctx, toScreen, shadow.points)) {
        ctx.globalAlpha = (shadow.own ? 0.14 : 0.18) * outerAlpha;
        ctx.fillStyle = 'rgba(4,10,15,1)';
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // 3. Lit polygon: distance falloff from the radial gradient multiplied by
  // the per-ray angular falloff. Wedges are grouped into brightness buckets,
  // so 64 rays cost a handful of fills instead of 64.
  const [ax, ay] = toScreen(field.apex.x, field.apex.y);
  const pts = field.polygon;
  if (pts && pts.length >= 3) {
    const radiusPx = Math.max(1, field.reach * pixelsPerMetre);
    const grad = ctx.createRadialGradient(ax, ay, 2, ax, ay, radiusPx);
    grad.addColorStop(0, 'rgba(155,217,149,0.9)');
    grad.addColorStop(0.55, 'rgba(82,180,76,0.5)');
    grad.addColorStop(1, 'rgba(82,180,76,0.08)');
    ctx.fillStyle = grad;
    const falloff = field.falloff ?? [];
    const buckets = new Map();
    for (let i = 1; i < pts.length - 1; i++) {
      const f = ((falloff[i] ?? 1) + (falloff[i + 1] ?? 1)) / 2;
      const level = Math.max(1, Math.round(f * 32)) / 32;
      const list = buckets.get(level) ?? [];
      list.push([pts[i], pts[i + 1]]);
      buckets.set(level, list);
    }
    for (const [level, pairs] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
      ctx.globalAlpha = outerAlpha * 0.2 * level;
      ctx.beginPath();
      for (const [p1, p2] of pairs) {
        const [x1, y1] = toScreen(p1.x, p1.y);
        const [x2, y2] = toScreen(p2.x, p2.y);
        ctx.moveTo(ax, ay);
        ctx.lineTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.closePath();
      }
      ctx.fill();
    }
    // 4. Crisp light boundary: the analytical edge of the visible field.
    if (traceWorldPolygon(ctx, toScreen, field.polygon)) {
      ctx.globalAlpha = 0.22 * outerAlpha;
      ctx.strokeStyle = 'rgba(155,217,149,1)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  ctx.restore();
}

// ── Vision cone ─────────────────────────────────────────────────
export function drawVisionCone(ctx, toScreen, cone, outerAlpha = 1, variant = 'classic') {
  if (!cone || !cone.apex || outerAlpha <= 0.01) return;
  const scale = variant === 'soft-wedge' ? 0.5 : variant === 'minimal' ? 0.6 : variant === 'spotlight' ? 0.75 : 1;
  outerAlpha = outerAlpha * scale;
  // Visible cone: the same angular falloff as the long field, at the near
  // radius. Grouped wedges keep the soft edge without 12 separate fills.
  ctx.save();
  // Keep the wash inside the pitch rectangle.
  clipPitch(ctx, toScreen);

  if (variant === 'minimal') {
    // Outline only: the shape of sight without the wash. Useful on top of a
    // busy heatmap or when the analyst only needs the boundary.
    if (traceWorldPolygon(ctx, toScreen, cone.conePoints ?? [])) {
      ctx.globalAlpha = 0.5 * outerAlpha;
      ctx.strokeStyle = 'rgba(155,217,149,0.9)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    const [axm, aym] = toScreen(cone.apex.x, cone.apex.y);
    const [fxm, fym] = toScreen(
      cone.apex.x + Math.cos(cone.facing ?? 0) * (cone.radius ?? 12),
      cone.apex.y + Math.sin(cone.facing ?? 0) * (cone.radius ?? 12),
    );
    ctx.globalAlpha = 0.45 * outerAlpha;
    ctx.beginPath();
    ctx.moveTo(axm, aym);
    ctx.lineTo(fxm, fym);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.restore();
    return;
  }

  if (variant === 'spotlight') {
    // A soft pool of attention around the carrier, with a single orientation
    // tick. Reads immediately without drawing a hard wedge over the pitch.
    const [axs, ays] = toScreen(cone.apex.x, cone.apex.y);
    const [pxs, pys] = toScreen(
      cone.apex.x + Math.cos(cone.facing ?? 0) * (cone.radius ?? 12),
      cone.apex.y + Math.sin(cone.facing ?? 0) * (cone.radius ?? 12),
    );
    const r = Math.max(8, Math.hypot(pxs - axs, pys - ays));
    const grad = ctx.createRadialGradient(axs, ays, 2, axs, ays, r);
    grad.addColorStop(0, 'rgba(155,217,149,0.28)');
    grad.addColorStop(0.55, 'rgba(82,180,76,0.10)');
    grad.addColorStop(1, 'rgba(82,180,76,0)');
    ctx.globalAlpha = outerAlpha;
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(axs, ays, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 0.35 * outerAlpha;
    ctx.strokeStyle = 'rgba(155,217,149,0.9)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(axs, ays);
    ctx.lineTo(pxs, pys);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.restore();
    return;
  }

  if (variant === 'soft-wedge') {
    try { ctx.filter = 'blur(2.5px)'; } catch { /* ignore */ }
  }
  const pts = cone.conePoints ?? [];
  const coneFalloff = cone.coneFalloff ?? [];
  if (pts.length >= 3) {
    if (coneFalloff.length >= 2) {
      const [ax, ay] = toScreen(pts[0].x, pts[0].y);
      const buckets = new Map();
      for (let i = 1; i < pts.length - 2; i++) {
        const f = ((coneFalloff[i - 1] ?? 1) + (coneFalloff[i] ?? 1)) / 2;
        const level = Math.max(1, Math.round(f * 32)) / 32;
        const list = buckets.get(level) ?? [];
        list.push([pts[i], pts[i + 1]]);
        buckets.set(level, list);
      }
      ctx.fillStyle = 'rgba(82,180,76,1)';
      for (const [level, pairs] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
        ctx.globalAlpha = 0.14 * outerAlpha * level;
        ctx.beginPath();
        for (const [p1, p2] of pairs) {
          const [x1, y1] = toScreen(p1.x, p1.y);
          const [x2, y2] = toScreen(p2.x, p2.y);
          ctx.moveTo(ax, ay);
          ctx.lineTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.closePath();
        }
        ctx.fill();
      }
    } else {
      ctx.globalAlpha = 0.16 * outerAlpha;
      ctx.fillStyle = 'rgba(82,180,76,1)';
      ctx.beginPath();
      const [sx0, sy0] = toScreen(pts[0].x, pts[0].y);
      ctx.moveTo(sx0, sy0);
      for (let i = 1; i < pts.length; i++) {
        const [sx, sy] = toScreen(pts[i].x, pts[i].y);
        ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      ctx.fill();
    }
  }
  // blind sector: drawn in world coords then projected. Kept light so the
  // long raycast field (and its shadows) still reads through the near circle.
  const bpts = cone.blindConePoints ?? [];
  const showBlind = variant === 'classic' || variant === 'spotlight';
  const showTeammateLines = variant === 'classic';
  if (showBlind && bpts.length > 0) {
    ctx.globalAlpha = 0.03 * outerAlpha;
    ctx.fillStyle = 'rgba(214,58,63,1)';
    ctx.beginPath();
    const [bsx0, bsy0] = toScreen(bpts[0].x, bpts[0].y);
    ctx.moveTo(bsx0, bsy0);
    for (let i = 1; i < bpts.length; i++) {
      const [bsx, bsy] = toScreen(bpts[i].x, bpts[i].y);
      ctx.lineTo(bsx, bsy);
    }
    ctx.closePath();
    ctx.fill();
  }
  ctx.filter = 'none';
  ctx.restore();
  // redraw visible cone solid on top of blind wash is handled by first fill; instead draw lines.
  if (showTeammateLines) {
  ctx.save();
  const [ax2, ay2] = toScreen(cone.apex.x, cone.apex.y);
  // visible teammates: solid line in teal
  ctx.globalAlpha = 0.4 * outerAlpha;
  ctx.strokeStyle = 'rgba(82,180,76,1)';
  ctx.lineWidth = 1.2;
  for (const t of cone.visible ?? []) {
    const [tx, ty] = toScreen(t.x, t.y);
    ctx.beginPath();
    ctx.moveTo(ax2, ay2);
    ctx.lineTo(tx, ty);
    ctx.stroke();
  }
  // blind teammates: dotted line in red
  ctx.globalAlpha = 0.4 * outerAlpha;
  ctx.strokeStyle = 'rgba(214,58,63,1)';
  ctx.setLineDash([3, 3]);
  ctx.lineWidth = 1;
  for (const t of cone.blind ?? []) {
    const [tx, ty] = toScreen(t.x, t.y);
    ctx.beginPath();
    ctx.moveTo(ax2, ay2);
    ctx.lineTo(tx, ty);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  if (showTeammateLines) ctx.restore();
  }

  ctx.globalAlpha = 1;
}

// ── One-shot event effects ─────────────────────────────────────
export function drawEventFx(ctx, toScreen, effects) {
  if (!effects || effects.length === 0) return;
  ctx.save();
  for (const e of effects) {
    const [sx, sy] = toScreen(e.x, e.y);
    const p = e.progress ?? 0;
    const alpha = 1 - p;
    if (e.kind === 'save') {
      ctx.globalAlpha = alpha * 0.8;
      ctx.beginPath();
      ctx.arc(sx, sy, 6 + p * 12, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(117,198,110,0.9)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    } else if (e.kind === 'post') {
      ctx.globalAlpha = alpha * 0.8;
      ctx.beginPath();
      ctx.arc(sx, sy, 4 + p * 8, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(229,168,232,0.9)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    } else if (e.kind === 'flag') {
      ctx.globalAlpha = alpha * 0.9;
      ctx.fillStyle = 'rgba(214,58,63,0.9)';
      ctx.font = '700 10px ui-sans-serif, Manrope, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('FLAG', sx, sy - 12);
    }
  }
  ctx.globalAlpha = 1;
  ctx.restore();
}
