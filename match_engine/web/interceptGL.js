// Full-resolution WebGL rendering for the time-to-intercept surface.
//
// The CPU model in intercept.js still decides whether the layer is active and
// feeds the arrival-time tags. This module only draws the shaded surface: a
// fragment shader evaluates the same arrival model per screen pixel, so the
// control split is a true full-resolution gradient instead of a 1.25 m raster
// stretched over the pitch. If WebGL is unavailable, the caller keeps the
// Canvas fallback in overlays.js.

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform vec2 uHalf;
uniform vec2 uBall;
uniform vec2 uBallVel;
uniform vec4 uHome[11];
uniform vec4 uAway[11];
uniform int uHomeCount;
uniform int uAwayCount;

const float MAX_SPEED = 8.2;
const float ACCEL = 6.0;
const float D_ACCEL = 5.60333333;
const float REACTION = 0.28;
const float TURN_PENALTY = 0.22;

float sprintTime(float dist) {
  if (dist <= 2.0 * D_ACCEL) return 2.0 * sqrt(dist / ACCEL);
  return (2.0 * MAX_SPEED) / ACCEL + (dist - 2.0 * D_ACCEL) / MAX_SPEED;
}

float tanhSoft(float x) {
  float e = exp(2.0 * clamp(x, -8.0, 8.0));
  return (e - 1.0) / (e + 1.0);
}

float playerArrival(vec4 p, vec2 target) {
  vec2 d = target - p.xy;
  float dist = length(d);
  if (dist < 0.001) return 0.0;
  float speed = length(p.zw);
  if (speed < 0.25) return sprintTime(dist);
  float toward = dot(p.zw, d) / (speed * dist);
  float lead = speed * REACTION * max(toward, 0.0);
  float turn = toward < 0.15
    ? TURN_PENALTY * (1.0 - clamp((toward + 1.0) / 1.15, 0.0, 1.0))
    : 0.0;
  return sprintTime(max(0.0, dist - lead)) + turn;
}

float ballArrival(vec2 target) {
  vec2 d = target - uBall;
  float dist = length(d);
  float speed = length(uBallVel);
  if (speed < 1.0) return dist / 5.0;
  vec2 u = uBallVel / speed;
  float along = dot(d, u);
  float lateral = abs(dot(d, vec2(-u.y, u.x)));
  float stopDist = (speed * speed) / 4.8;
  // Continuous reachability: rolling time along the segment, then pseudo-pace
  // past the stop point or behind the ball. A cutoff here drew a hard edge
  // ahead of slow loose balls.
  float travel = min(max(along, 0.0), stopDist);
  float under = max(speed * speed - 4.8 * travel, 0.0);
  float t = (speed - sqrt(under)) / 2.4;
  float beyond = max(along - stopDist, 0.0);
  float behind = max(-along, 0.0);
  return t + (beyond + behind) / 5.0 + lateral / (speed * 0.9 + 6.0);
}

void main() {
  vec2 target = vec2(
    mix(-uHalf.x, uHalf.x, vUv.x),
    mix(-uHalf.y, uHalf.y, vUv.y)
  );
  float ballT = ballArrival(target);
  float homeT = 1e9;
  float awayT = 1e9;
  for (int i = 0; i < 11; i++) {
    if (i >= uHomeCount) break;
    homeT = min(homeT, playerArrival(uHome[i], target));
  }
  for (int i = 0; i < 11; i++) {
    if (i >= uAwayCount) break;
    awayT = min(awayT, playerArrival(uAway[i], target));
  }

  float margin = awayT - homeT;
  float nearest = min(homeT, awayT);
  float urgency = exp(-ballT / 2.6);
  float reach = exp(-nearest / 4.2);
  float certainty = 1.0 - exp(-abs(margin) / 0.45);
  float beatsBall = clamp((ballT - nearest) / 2.0, 0.0, 1.0);
  float strength = pow(clamp(
    urgency * reach * (0.7 + 0.3 * certainty) * (0.72 + 0.28 * beatsBall),
    0.0, 1.0
  ), 0.72);

  float homeShare = 0.5 + 0.5 * tanhSoft(margin / 0.55);
  vec3 blue = vec3(0.321569, 0.705882, 0.960784);
  vec3 pink = vec3(0.784314, 0.380392, 0.819608);
  vec3 color = mix(pink, blue, homeShare);
  color = mix(color, vec3(1.0), 0.1 * min(1.0, strength * 1.15));

  float alpha = 0.95 * pow(clamp((strength - 0.012) / 0.75, 0.0, 1.0), 0.65);

  gl_FragColor = vec4(color * alpha, alpha);
}
`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`intercept shader: ${log || 'compile failed'}`);
  }
  return shader;
}

export function createInterceptGL() {
  if (typeof document === 'undefined') return null;
  let canvas;
  let gl;
  try {
    canvas = document.createElement('canvas');
    gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
    });
  } catch {
    return null;
  }
  if (!gl) return null;
  let lost = false;
  canvas.addEventListener('webglcontextlost', (ev) => {
    ev.preventDefault();
    lost = true;
  });

  let program;
  try {
    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || 'link failed');
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
  } catch (err) {
    console.warn('Intercept field WebGL disabled:', err && err.message ? err.message : String(err));
    return null;
  }

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
    -1, -1, 1, -1, -1, 1, 1, 1,
  ]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  gl.useProgram(program);
  const u = {
    half: gl.getUniformLocation(program, 'uHalf'),
    ball: gl.getUniformLocation(program, 'uBall'),
    ballVel: gl.getUniformLocation(program, 'uBallVel'),
    home: gl.getUniformLocation(program, 'uHome'),
    away: gl.getUniformLocation(program, 'uAway'),
    homeCount: gl.getUniformLocation(program, 'uHomeCount'),
    awayCount: gl.getUniformLocation(program, 'uAwayCount'),
  };

  const home = new Float32Array(11 * 4);
  const away = new Float32Array(11 * 4);
  const snapshot = document.createElement('canvas');
  const snapshotCtx = snapshot.getContext('2d');
  let lastField = null;
  let lastW = 0;
  let lastH = 0;

  function render(field, players, ball, width, height) {
    if (lost) return null;
    if (!field || !players?.length || !ball || width < 1 || height < 1) return null;
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (w !== lastW || h !== lastH) {
      canvas.width = w;
      canvas.height = h;
      snapshot.width = w;
      snapshot.height = h;
      gl.viewport(0, 0, w, h);
      lastW = w;
      lastH = h;
      lastField = null; // force uniforms after a resize/context reset
    }
    if (field !== lastField) {
      lastField = field;
      home.fill(0);
      away.fill(0);
      let hc = 0;
      let ac = 0;
      for (const p of players) {
        if (p.team !== 0 && p.team !== 1) continue;
        const slot = p.team === 0 ? hc : ac;
        if (slot >= 11) continue;
        const base = slot * 4;
        const target = p.team === 0 ? home : away;
        target[base] = p.x;
        target[base + 1] = p.y;
        target[base + 2] = Number.isFinite(p.vx) ? p.vx : 0;
        target[base + 3] = Number.isFinite(p.vy) ? p.vy : 0;
        if (p.team === 0) hc++;
        else ac++;
      }
      gl.useProgram(program);
      gl.uniform2f(u.half, 52.5, 34);
      gl.uniform2f(u.ball, ball.x, ball.y);
      gl.uniform2f(u.ballVel, Number.isFinite(ball.vx) ? ball.vx : 0,
        Number.isFinite(ball.vy) ? ball.vy : 0);
      gl.uniform4fv(u.home, home);
      gl.uniform4fv(u.away, away);
      gl.uniform1i(u.homeCount, hc);
      gl.uniform1i(u.awayCount, ac);

      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      // Pull the WebGL frame into a plain 2D canvas once per control frame.
      // The main canvas then composites a normal bitmap instead of asking the
      // compositor to read a WebGL surface back on every animation frame.
      snapshotCtx.clearRect(0, 0, w, h);
      snapshotCtx.drawImage(canvas, 0, 0);
    }
    return snapshot;
  }

  return { render, isLost: () => lost, canvas: () => canvas };
}
