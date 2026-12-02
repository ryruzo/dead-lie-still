// Dead Lie Still overseer UI.
let S = null;          // game state from the server
let selected = null;   // selected entity id
let moveMode = false;  // clicking tiles queues Moves for the selected player
let logRound = null;   // round shown in the log panel (null = latest)

const SIZE = 24;
const SQ3 = Math.sqrt(3);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ------------------------------------------------------------------ helpers
function hexDist(a, b) {
  const dq = a[0] - b[0], dr = a[1] - b[1];
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2;
}
function px(q, r) { return [SIZE * SQ3 * (q + r / 2), SIZE * 1.5 * r]; }
function ent(id) { return S.entities.find((e) => e.id === id); }
function players() { return S.entities.filter((e) => !e.rogue); }
function sameTile(a, b) { return a && b && a[0] === b[0] && a[1] === b[1]; }
// Moves are stored as one-step directions; the path is derived from them.
const DIR_NAMES = { "1,0": "E", "1,-1": "NE", "0,-1": "NW", "-1,0": "W", "-1,1": "SW", "0,1": "SE" };
function movePath(e) {
  const path = [e.pos];
  for (const a of e.actions) {
    if (a.type !== "move") continue;
    const [q, r] = path[path.length - 1];
    path.push([q + a.dir[0], r + a.dir[1]]);
  }
  return path;
}
function plannedPos(e) { const p = movePath(e); return p[p.length - 1]; }

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    toast(data.error || "Error");
    // The server may have restarted (new game); resync so the page never
    // keeps showing a game that no longer exists.
    if (body !== undefined) api("/api/state");
    return;
  }
  S = data;
  if (selected && !ent(selected)) selected = null;
  render();
}

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.style.display = "block";
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.style.display = "none"), 3500);
}

// ------------------------------------------------------------------- render
function render() {
  renderHeader();
  renderMap();
  renderEntities();
  renderSelected();
  renderLog();
}

function renderHeader() {
  // Only the end of the game is announced here.
  $("status").innerHTML = S.phase === "over"
    ? `Winner: <b>${esc(S.winner ? ent(S.winner).name : "none")}</b>` : "";
  $("btn-resolve").disabled = S.phase !== "running";
  $("btn-undo").disabled = !S.can_undo;
  $("setup-card").style.display = S.phase === "setup" ? "" : "none";
}

// ------------------------------------------------------------ map viewport
// The map is a pannable, zoomable "world" filling the window. `view` is the
// visible rectangle in SVG units, kept at the window's aspect ratio so screen
// pixels map uniformly to map units. The top bar and side panel (a bottom
// sheet on phones) float over the map, so fitting and clamping work on the
// uncovered area of the window, like a maps app.
let view = null;
let dragged = false;   // set when a pointer gesture moved; suppresses click

// Half-size of the map in SVG units, including a margin of padding so the
// fully zoomed-out map never touches the edges of the uncovered area.
function mapExtent() {
  const radius = S ? S.radius : 6;
  const pad = SIZE * 1.2;
  return { x: SIZE * SQ3 * (radius + 0.5) + pad, y: SIZE * (1.5 * radius + 1) + pad };
}
// How much of the map each floating panel covers, in screen pixels.
function insets() {
  const box = $("map").getBoundingClientRect();
  const W = box.width || 1, H = box.height || 1;
  const hdr = $("topbar").getBoundingClientRect();
  const pan = $("panel").getBoundingClientRect();
  const I = { W, H, left: 0, top: 0, right: 0, bottom: 0 };
  I.top = Math.max(0, hdr.bottom - box.top);
  if (pan.width > W * 0.6) I.bottom = Math.max(0, box.bottom - pan.top);  // sheet
  else {
    // The panel is padded so card shadows fit; the cards start after it.
    const padL = parseFloat(getComputedStyle($("panel")).paddingLeft) || 0;
    I.right = Math.max(0, box.right - pan.left - padL);
  }
  // Always leave the map some room, even on tiny screens.
  I.top = Math.min(I.top, H * 0.3);
  I.bottom = Math.min(I.bottom, H * 0.6);
  I.right = Math.min(I.right, W * 0.6);
  const root = document.documentElement.style;
  root.setProperty("--inset-top", I.top + "px");
  root.setProperty("--inset-right", I.right + "px");
  root.setProperty("--inset-bottom", I.bottom + "px");
  return I;
}
// Largest allowed scale (map units per pixel): the whole padded map fits in
// the uncovered area.
function maxScale(I) {
  const ext = mapExtent();
  return Math.max(2 * ext.x / (I.W - I.left - I.right), 2 * ext.y / (I.H - I.top - I.bottom));
}
function fitView() {
  view = { x: 0, y: 0, w: 1, h: 1, fitted: true };
  applyView();
}
// Clamp one axis. `lo`..`hi` is the uncovered pixel range. If the map fits
// in it, centre the map there; otherwise keep the map covering it.
function clampAxis(start, s, half, lo, hi) {
  if (2 * half / s <= hi - lo + 0.5) return -(lo + (hi - lo) / 2) * s;
  return Math.max(-half - lo * s, Math.min(half - hi * s, start));
}
function applyView() {
  mapGL.requestDraw();    // the shader layers follow the view
  oceanGL.requestDraw();
  if (!view) return fitView();
  const I = insets(), ext = mapExtent(), maxS = maxScale(I);
  // Keep the world point at the centre of the uncovered area fixed.
  const acx = I.left + (I.W - I.left - I.right) / 2;
  const acy = I.top + (I.H - I.top - I.bottom) / 2;
  const wcx = view.x + acx * (view.w / I.W), wcy = view.y + acy * (view.h / I.H);
  // Never zoom out more than ZOOM_OUT past the fitted map; a fitted view
  // stays fitted when the window or panels change size.
  const s = view.fitted ? maxS : Math.min(view.w / I.W, maxS * ZOOM_OUT);
  view.w = s * I.W;
  view.h = s * I.H;
  view.x = clampAxis(wcx - acx * s, s, ext.x, I.left, I.W - I.right);
  view.y = clampAxis(wcy - acy * s, s, ext.y, I.top, I.H - I.bottom);
  view.fitted = Math.abs(s / maxS - 1) < 0.001;
  $("map").setAttribute("viewBox", `${view.x} ${view.y} ${view.w} ${view.h}`);
}
function toWorld(clientX, clientY) {
  const rect = $("map").getBoundingClientRect();
  return { x: view.x + ((clientX - rect.left) / rect.width) * view.w,
           y: view.y + ((clientY - rect.top) / rect.height) * view.h };
}
// Scale the view by `k` about a screen point (no limits; applyView clamps).
function scaleAbout(k, clientX, clientY) {
  const p = toWorld(clientX, clientY);
  view.x = p.x - (p.x - view.x) * k;
  view.y = p.y - (p.y - view.y) * k;
  view.w *= k;
  view.h *= k;
  view.fitted = false;
  applyView();
}
// Immediate zoom, used by pinch gestures (the fingers drive it directly).
function zoomAt(factor, clientX, clientY) {
  anim = null;
  const I = insets(), maxW = maxScale(I) * I.W;
  const newW = Math.max(maxW / ZOOM_STEP ** ZOOM_LEVELS,
                        Math.min(maxW * ZOOM_OUT, view.w * factor));
  if (newW === view.w) return applyView();
  scaleAbout(newW / view.w, clientX, clientY);
}

// ---- smooth zoom: discrete target levels, the view eases towards them.
// Level 0 is the fitted map (what Reset view shows); each level zooms in by
// ZOOM_STEP. Zooming out can go ZOOM_OUT_LEVELS below 0, i.e. past the fit.
const ZOOM_STEP = 1.3, ZOOM_LEVELS = 9, ZOOM_OUT_LEVELS = 1, ZOOM_EASE_MS = 80;
const ZOOM_OUT = ZOOM_STEP ** ZOOM_OUT_LEVELS;   // 30% wider than the fit
let anim = null;      // {targetW, ax, ay} zoom about a point, or {rect} reset
let animFrame = 0, animLast = 0;

function stepZoom(steps, clientX, clientY) {
  const I = insets(), maxW = maxScale(I) * I.W;
  const from = anim && anim.targetW ? anim.targetW : view.w;
  let lvl = Math.round(Math.log(maxW / from) / Math.log(ZOOM_STEP)) + steps;
  lvl = Math.max(-ZOOM_OUT_LEVELS, Math.min(ZOOM_LEVELS, lvl));
  anim = { targetW: maxW / ZOOM_STEP ** lvl, ax: clientX, ay: clientY };
  startAnim();
}
function stepZoomCentre(steps) {
  // Zoom about the centre of the uncovered part of the map.
  const I = insets(), rect = $("map").getBoundingClientRect();
  stepZoom(steps, rect.left + I.left + (I.W - I.left - I.right) / 2,
           rect.top + I.top + (I.H - I.top - I.bottom) / 2);
}
function resetView() {
  if (!view) return fitView();
  const saved = view;
  fitView();                       // compute the fitted rectangle...
  const rect = view;
  view = saved;                    // ...then ease towards it
  anim = { rect };
  startAnim();
}
function startAnim() {
  if (!animFrame) { animLast = 0; animFrame = requestAnimationFrame(animTick); }
}
function animTick(t) {
  animFrame = 0;
  if (!anim || !view) return;
  const dt = animLast ? Math.min(50, t - animLast) : 16;
  animLast = t;
  const a = 1 - Math.exp(-dt / ZOOM_EASE_MS);   // frame-rate independent ease
  let done;
  if (anim.targetW) {
    const ratio = anim.targetW / view.w;
    done = Math.abs(Math.log(ratio)) < 0.002;
    scaleAbout(done ? ratio : Math.exp(Math.log(ratio) * a), anim.ax, anim.ay);
  } else {
    const r = anim.rect;
    done = Math.abs(r.w - view.w) / r.w < 0.002 && Math.abs(r.x - view.x) < 0.5 &&
           Math.abs(r.y - view.y) < 0.5;
    if (done) view = { ...r };
    else {
      view.x += (r.x - view.x) * a;
      view.y += (r.y - view.y) * a;
      view.w += (r.w - view.w) * a;
      view.h = view.w * r.h / r.w;
      view.fitted = false;
    }
    applyView();
  }
  if (done) anim = null;
  else animFrame = requestAnimationFrame(animTick);
}

function initViewport() {
  const svg = $("map");
  const pointers = new Map();   // pointerId -> {x, y}
  let travel = 0;
  let pinchDist = 0;
  let wheelAcc = 0, wheelLast = 0;

  svg.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    // A mouse wheel notch is one zoom level; small trackpad deltas add up.
    let d = ev.deltaY * (ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? 400 : 1);
    if (ev.ctrlKey) d *= 4;                       // trackpad pinch
    if (performance.now() - wheelLast > 250) wheelAcc = 0;
    wheelLast = performance.now();
    wheelAcc += d;
    if (Math.abs(wheelAcc) >= 50) {
      stepZoom(wheelAcc > 0 ? -1 : 1, ev.clientX, ev.clientY);
      wheelAcc = 0;
    }
  }, { passive: false });

  svg.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.size === 1) { travel = 0; dragged = false; }
    if (anim && anim.rect) anim = null;     // grabbing the map stops a reset
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });

  // Listen on window (not pointer capture) so clicks still reach the tile.
  window.addEventListener("pointermove", (ev) => {
    const prev = pointers.get(ev.pointerId);
    if (!prev) return;
    const cur = { x: ev.clientX, y: ev.clientY };
    pointers.set(ev.pointerId, cur);
    const rect = svg.getBoundingClientRect();
    if (pointers.size === 1) {
      const dx = cur.x - prev.x, dy = cur.y - prev.y;
      travel += Math.abs(dx) + Math.abs(dy);
      if (travel > 5) {
        dragged = true;
        svg.classList.add("panning");
        view.x -= (dx / rect.width) * view.w;
        view.y -= (dy / rect.height) * view.h;
        applyView();
      }
    } else if (pointers.size === 2) {
      dragged = true;
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0 && dist > 0) zoomAt(pinchDist / dist, (a.x + b.x) / 2, (a.y + b.y) / 2);
      pinchDist = dist;
    }
  });

  const release = (ev) => {
    pointers.delete(ev.pointerId);
    if (pointers.size < 2) pinchDist = 0;
    if (!pointers.size) svg.classList.remove("panning");
  };
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);

  $("zoom-in").onclick = () => stepZoomCentre(1);
  $("zoom-out").onclick = () => stepZoomCentre(-1);
  $("zoom-fit").onclick = resetView;

  // Tile coordinates are hidden unless toggled on; the choice is remembered.
  let showCoords = false;
  try { showCoords = localStorage.getItem("showCoords") === "1"; } catch (e) {}
  const setCoords = (on) => {
    showCoords = on;
    svg.classList.toggle("show-coords", on);
    const b = $("toggle-coords");
    b.querySelector(".icon").textContent = on ? "visibility" : "visibility_off";
    b.title = on ? "Hide coordinates" : "Show coordinates";
    b.setAttribute("aria-pressed", on);
    try { localStorage.setItem("showCoords", on ? "1" : "0"); } catch (e) {}
  };
  $("toggle-coords").onclick = () => setCoords(!showCoords);

  oceanGL.start();
  setCoords(showCoords);
  const ro = new ResizeObserver(() => applyView());
  for (const el of [svg, $("topbar"), $("panel")]) ro.observe(el);
}

// Points of a pointy-top hexagon of radius R centred on (cx, cy), or of the
// part of it between angles a0 and a1 (radians, clockwise from +x) as a wedge
// from the centre.
function hexWedge(cx, cy, R, a0, a1) { return ptsAttr(hexPoints(cx, cy, R, a0, a1)); }
function ptsAttr(P) { return P.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" "); }
// Area centroid of a polygon.
function centroid(P) {
  let a = 0, x = 0, y = 0;
  for (let i = 0; i < P.length; i++) {
    const [x0, y0] = P[i], [x1, y1] = P[(i + 1) % P.length];
    const c = x0 * y1 - x1 * y0;
    a += c; x += (x0 + x1) * c; y += (y0 + y1) * c;
  }
  return [x / (3 * a), y / (3 * a)];
}
function hexPoints(cx, cy, R, a0, a1) {
  const ap = R * SQ3 / 2;                      // apothem
  const at = (t) => {                          // boundary point at angle t
    const normal = Math.round(t / (Math.PI / 3)) * (Math.PI / 3);
    const d = ap / Math.cos(t - normal);
    return [cx + d * Math.cos(t), cy + d * Math.sin(t)];
  };
  const pts = [];
  if (a0 === undefined) {
    for (let i = 0; i < 6; i++) pts.push(at(Math.PI / 180 * (60 * i - 30)));
  } else {
    pts.push([cx, cy], at(a0));
    // Hexagon corners strictly inside the wedge.
    const first = Math.floor((a0 + Math.PI / 6) / (Math.PI / 3)) + 1;
    for (let k = first; ; k++) {
      const v = k * Math.PI / 3 - Math.PI / 6;
      if (v >= a1 - 1e-9) break;
      pts.push(at(v));
    }
    pts.push(at(a1));
  }
  return pts;
}

const RANGE_BAND = 5;   // width of the in-range band on occupied tiles

// ---- WebGL shader layers
// A full-window canvas drawn by one fragment shader that works in map
// units: uFx, uFy and uOff turn a device pixel into the map point under it,
// following the SVG's pan and zoom. Returns null when WebGL or the shader
// is unavailable, in which case the layer is simply skipped.
function shaderLayer(canvasId, FRAG, names) {
  const VERT = `attribute vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }`;
  const canvas = $(canvasId);
  let gl;
  const U = {};
  try {
    gl = canvas.getContext("webgl", { premultipliedAlpha: true, antialias: false });
    if (!gl) return null;
    const sh = (type, src) => {
      const o = gl.createShader(type);
      gl.shaderSource(o, src); gl.compileShader(o);
      if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o));
      return o;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const a = gl.getAttribLocation(prog, "a");
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    for (const n of ["uFx", "uFy", "uOff", ...names]) U[n] = gl.getUniformLocation(prog, n);
  } catch (e) {
    console.warn(`Shader layer ${canvasId} unavailable:`, e);
    return null;
  }
  return {
    gl, U, canvas,
    // Size the canvas, clear it and set the view uniforms. False when
    // there's nothing to draw yet (no game state or no layout).
    begin() {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const ctm = $("map").getScreenCTM();
      if (!S || !ctm) return false;
      // Device pixel (fx, fy from the bottom left) -> client point -> map point.
      const m = ctm.inverse(), rect = canvas.getBoundingClientRect();
      const L = rect.left, B = rect.top + h / dpr;
      gl.uniform2f(U.uFx, m.a / dpr, m.b / dpr);
      gl.uniform2f(U.uFy, -m.c / dpr, -m.d / dpr);
      gl.uniform2f(U.uOff, m.a * L + m.c * B + m.e, m.b * L + m.d * B + m.f);
      return true;
    },
    draw() { gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); },
  };
}

// Map overlay drawn by a fragment shader: GHOST_RINGS rings of ghost tile
// borders past the map's edge, fading out continuously with (hexagonal)
// distance from the centre. For each pixel it finds the map point under it,
// the nearest hexagon and the distance to that hexagon's edge. It redraws
// only when the view changes.
const GHOST_RINGS = 3;
const mapGL = (() => {
  const FRAG = `
precision highp float;
uniform vec2 uFx, uFy, uOff;
uniform float uSize, uRadius, uGhost;
const float SQ3 = 1.7320508;
vec3 cube(vec2 p) {                           // map point -> fractional cube
  float q = (SQ3 / 3.0 * p.x - p.y / 3.0) / uSize, r = (2.0 / 3.0 * p.y) / uSize;
  return vec3(q, r, -q - r);
}
vec2 hexRound(vec2 p) {                       // map point -> axial (q, r)
  vec3 c = cube(p);
  vec3 rc = floor(c + 0.5), dc = abs(rc - c);
  if (dc.x > dc.y && dc.x > dc.z) rc.x = -rc.y - rc.z; else if (dc.y > dc.z) rc.y = -rc.x - rc.z;
  return rc.xy;
}
float hexDist(vec2 h) { return max(max(abs(h.x), abs(h.y)), abs(h.x + h.y)); }
void main() {
  vec2 p = uFx * gl_FragCoord.x + uFy * gl_FragCoord.y + uOff;
  vec2 h = hexRound(p);
  float hd = hexDist(h), len = length(p);
  // The map's outer edge counts as on the map: just outside it, a point
  // nudged toward the centre lands on the map.
  vec2 pin = len > 0.0 ? p - p / len * 3.0 : p;
  bool onMap = hd <= uRadius || hexDist(hexRound(pin)) <= uRadius;
  if (!onMap && hd > uRadius + uGhost + 1.0) discard;
  vec2 d = p - uSize * vec2(SQ3 * (h.x + h.y / 2.0), 1.5 * h.y);
  float edge = uSize * SQ3 / 2.0 - max(abs(d.x), max(abs(0.5 * d.x + SQ3 / 2.0 * d.y),
                                                     abs(0.5 * d.x - SQ3 / 2.0 * d.y)));
  // Ghost fade: 1 at the map's edge, 0 by the outer edge of the last ring,
  // following hexagonal distance so it runs parallel to the rings.
  vec3 c = abs(cube(p));
  float dc = max(max(c.x, c.y), c.z);
  float fade = onMap ? 1.0 : 1.0 - smoothstep(uRadius + 0.5, uRadius + uGhost + 0.6, dc);
  vec3 col = vec3(0.0);
  if (!onMap) {
    // A 1-unit line like the real tile strokes, screen-blended to about
    // their colour at full strength.
    float line = 1.0 - smoothstep(0.6, 1.2, edge);
    col += vec3(0.15, 0.16, 0.19) * 0.42 * line * fade;
  }
  gl_FragColor = vec4(col, 1.0);
}`;
  let layer = null, pending = 0, failed = false;
  function ready() {
    if (!layer && !failed) {
      layer = shaderLayer("map-gl", FRAG, ["uSize", "uRadius", "uGhost"]);
      failed = !layer;
    }
    return !failed;
  }

  function draw() {
    if (!layer.begin()) return;
    const { gl, U } = layer;
    gl.uniform1f(U.uSize, SIZE);
    gl.uniform1f(U.uRadius, S.radius);
    gl.uniform1f(U.uGhost, GHOST_RINGS);
    layer.draw();
  }

  return {
    // Redraw once on the next frame (the view changed).
    requestDraw() {
      if (pending || !ready()) return;
      pending = requestAnimationFrame(() => { pending = 0; draw(); });
    },
  };
})();

// Ocean behind the map, drawn by a fragment shader in map units so it pans
// and zooms with the map, evenly over the whole background. The water is
// 3D noise (x, y, time): the pattern evolves in place, each finer octave
// changing faster, rather than a fixed image drifting. Domain warping gives
// it a fluid look, and thin ridges of the noise read as faint caustics.
// It animates while the page is visible, or draws once per view change if
// reduced motion is on.
const oceanGL = (() => {
  const FRAG = `
precision highp float;
uniform vec2 uFx, uFy, uOff;
uniform float uTime;
float hash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x),
                 mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x),
                 mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float fbm(vec3 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { v += a * noise(p); p = p * 2.03 + vec3(1.7, 9.2, 4.1); a *= 0.5; }
  return v;
}
void main() {
  vec2 p = uFx * gl_FragCoord.x + uFy * gl_FragCoord.y + uOff;
  vec2 s = p / 110.0;
  float t = uTime;
  vec2 warp = vec2(fbm(vec3(s, t * 0.045)), fbm(vec3(s + vec2(5.2, 1.3), t * 0.045 + 7.0)));
  float n = fbm(vec3(s * 1.7 + warp * 1.7, t * 0.07));
  float ridge = pow(1.0 - abs(n * 2.0 - 1.0), 10.0);         // thin caustic lines

  vec3 dark = vec3(0.074, 0.080, 0.091), light = vec3(0.087, 0.094, 0.105);
  vec3 col = mix(dark, light, clamp((n - 0.5) * 1.4 + 0.5, 0.0, 1.0));
  col += vec3(0.015, 0.016, 0.018) * ridge;
  gl_FragColor = vec4(col, 1.0);
}`;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let layer = null, raf = 0, pending = 0, failed = false;
  function ready() {
    if (!layer && !failed) { layer = shaderLayer("ocean-gl", FRAG, ["uTime"]); failed = !layer; }
    return !failed;
  }
  function draw() {
    if (!layer.begin()) return;
    const { gl, U } = layer;
    // Not wrapped: a jump in time would visibly change the pattern, and
    // float precision is fine for days.
    gl.uniform1f(U.uTime, still ? 0 : performance.now() / 1000);
    layer.draw();
  }
  function loop() { raf = requestAnimationFrame(loop); draw(); }
  return {
    start() { if (ready() && !still && !raf) loop(); },
    requestDraw() {
      if (raf || pending || !ready()) return;
      pending = requestAnimationFrame(() => { pending = 0; if (!raf) draw(); });
    },
  };
})();

// ---- coordinate labels drawn over players
// The label's text is light or dark, whichever contrasts more with what is
// behind it: a player's colour, or the part of their flag under the label.
const TILE_RGB = [0x20, 0x24, 0x2c];          // --tile, behind downed players
const LABEL_LIGHT = "#ffffff", LABEL_DARK = "#15171c";
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function luminance([r, g, b]) {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function labelColor(rgb) {
  const L = luminance(rgb);
  const vsLight = 1.05 / (L + 0.05);
  const vsDark = (L + 0.05) / (luminance(hexRgb(LABEL_DARK)) + 0.05);
  return vsDark > vsLight ? LABEL_DARK : LABEL_LIGHT;
}

// Flags are scaled once to a small grid so the colour at a point can be
// read; the map re-renders when a flag finishes loading.
const FLAG_GRID = 32;
const flagPixels = new Map();   // flag data URL -> pixel data (null while loading)
function flagRgbAt(url, u, v) {
  if (!flagPixels.has(url)) {
    flagPixels.set(url, null);
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = c.height = FLAG_GRID;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, FLAG_GRID, FLAG_GRID);
      try { flagPixels.set(url, ctx.getImageData(0, 0, FLAG_GRID, FLAG_GRID).data); renderMap(); } catch (e) {}
    };
    img.src = url;
  }
  const d = flagPixels.get(url);
  if (!d) return null;
  const px_ = Math.min(FLAG_GRID - 1, Math.max(0, Math.floor(u * FLAG_GRID)));
  const py_ = Math.min(FLAG_GRID - 1, Math.max(0, Math.floor(v * FLAG_GRID)));
  const i = (py_ * FLAG_GRID + px_) * 4, a = d[i + 3] / 255;
  // Transparent flag pixels show the tile through.
  return [0, 1, 2].map((k) => d[i + k] * a + TILE_RGB[k] * (1 - a));
}

// Average colour behind a label box, sampled on a small grid. looks[i] is
// how wedge i of the tile is drawn: {rgb} or {flag, box: [x, y, w, h]}.
function rgbBehind(cx, cy, n, looks, box) {
  const [bx, by, bw, bh] = box;
  const sum = [0, 0, 0];
  let count = 0;
  for (let gy = 0; gy < 3; gy++) for (let gx = 0; gx < 5; gx++) {
    const x = bx + bw * (gx + 0.5) / 5, y = by + bh * (gy + 0.5) / 3;
    let i = 0;
    if (n > 1) {
      const a = Math.atan2(y - cy, x - cx) + Math.PI / 2;      // 0 = top
      i = Math.floor((((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI / n)) % n;
    }
    const L = looks[i];
    let rgb = L.rgb;
    if (L.flag) {
      const [fx, fy, fw, fh] = L.box;
      rgb = flagRgbAt(L.flag, (x - fx) / fw, (y - fy) / fh);
      if (!rgb) continue;
    }
    if (L.downed) rgb = rgb.map((c, k) => (c + TILE_RGB[k]) / 2);   // opacity 0.5
    for (let k = 0; k < 3; k++) sum[k] += rgb[k];
    count++;
  }
  return count ? sum.map((c) => c / count) : TILE_RGB;
}

function renderMap() {
  const svg = $("map");
  applyView();

  const sel = selected ? ent(selected) : null;
  const selPlayer = sel && !sel.rogue && sel.pos ? sel : null;
  const planned = selPlayer ? plannedPos(selPlayer) : null;
  const out = [];

  // Outer border: tile outlines are drawn inset, so an edge between two tiles
  // gets both tiles' strokes but the map's outer edge only gets one. A
  // slightly larger hexagon under each edge tile adds the missing half.
  for (const [q, r] of S.tiles) {
    if (hexDist([0, 0], [q, r]) !== S.radius) continue;
    const [x, y] = px(q, r);
    const pts = [];
    for (let i = 0; i < 6; i++) {
      const ang = Math.PI / 180 * (60 * i - 30);
      pts.push(`${(x + (SIZE + 1) * Math.cos(ang)).toFixed(1)},${(y + (SIZE + 1) * Math.sin(ang)).toFixed(1)}`);
    }
    out.push(`<polygon class="map-border" points="${pts.join(" ")}"/>`);
  }

  for (const [q, r] of S.tiles) {
    const [x, y] = px(q, r);
    const pts = [];
    for (let i = 0; i < 6; i++) {
      const ang = Math.PI / 180 * (60 * i - 30);
      pts.push(`${(x + (SIZE - 0.5) * Math.cos(ang)).toFixed(1)},${(y + (SIZE - 0.5) * Math.sin(ang)).toFixed(1)}`);
    }
    let cls = "tile";
    if (moveMode && planned && hexDist(planned, [q, r]) === 1) cls += " move-option";
    else if (selPlayer && hexDist(selPlayer.pos, [q, r]) <= S.range) cls += " in-range";
    out.push(`<polygon class="${cls}" points="${pts.join(" ")}" data-q="${q}" data-r="${r}"></polygon>`);
    out.push(`<text class="coord" x="${x}" y="${y + SIZE * 0.62}">${q},${r}</text>`);
  }

  // Planned move path of the selected player, ending in a dashed hexagon.
  if (selPlayer) {
    const path = movePath(selPlayer);
    if (path.length > 1) {
      out.push(`<polyline class="path" points="${path.map((p) => px(...p).join(",")).join(" ")}"/>`);
      const [gx, gy] = px(...path[path.length - 1]);
      out.push(`<polygon class="ghost" points="${hexWedge(gx, gy, SIZE - 4)}" stroke="${selPlayer.color}"/>`);
    }
  }

  // Players fill their tile's hexagon (with their colour or flag); several
  // on one tile split it into equal wedges. Rogues are not shown on the map.
  // Names appear only as a hover tooltip.
  const byTile = {};
  for (const e of players()) {
    if (!e.pos) continue;
    (byTile[e.pos.join(",")] ||= []).push(e);
  }
  const fills = [], rings = [], labels = [];
  let selEl = "";            // drawn last, above the bands
  const ringPts = (cx, cy) =>
    // Stroke centred RANGE_BAND / 2 inside the edge (radius SIZE - 1), so its
    // outer edge is flush with the tile; dividing by cos 30° turns an edge
    // distance into a corner radius.
    hexWedge(cx, cy, SIZE - 1 - (RANGE_BAND / 2) / (SQ3 / 2));
  for (const group of Object.values(byTile)) {
    const [q, r] = group[0].pos;
    const [cx, cy] = px(q, r);
    const n = group.length;
    // Players in range of the selected player get a band in the in-range
    // colour just inside the tile edge (RANGE_BAND wide). Their colour or
    // flag is cropped (not resized) to stop under the band, so nothing bleeds
    // through its anti-aliased edge. On the selected player's own tile, each
    // other player gets the band only within their own wedge.
    const ownTile = !moveMode && selPlayer && sameTile(selPlayer.pos, [q, r]);
    const inRange = !moveMode && selPlayer && !ownTile &&
                    hexDist(selPlayer.pos, [q, r]) <= S.range;
    const cropR = SIZE - 1 - (RANGE_BAND - 0.5) / (SQ3 / 2);   // 0.5 under the band
    const looks = [];
    group.forEach((e, i) => {
      const a0 = -Math.PI / 2 + (2 * Math.PI * i) / n, a1 = a0 + (2 * Math.PI) / n;
      const P = n === 1 ? hexPoints(cx, cy, SIZE - 1) : hexPoints(cx, cy, SIZE - 1, a0, a1);
      const pts = ptsAttr(P);
      let look;
      if (e.flag) {
        // Smallest box of the flag's shape, centred on the polygon's
        // centroid, that still covers the whole polygon; clipped to it.
        const [gx, gy] = centroid(P);
        let mx = 0, my = 0;
        for (const [x, y] of P) { mx = Math.max(mx, Math.abs(x - gx)); my = Math.max(my, Math.abs(y - gy)); }
        const asp = e.flag_aspect || 1;
        const hw = Math.max(mx, my * asp), hh = hw / asp;
        looks[i] = { flag: e.flag, box: [gx - hw, gy - hh, 2 * hw, 2 * hh], downed: e.lives <= 0 };
        look = `<clipPath id="clip-${e.id}"><polygon points="${pts}"/></clipPath>` +
          `<image href="${e.flag}" x="${gx - hw}" y="${gy - hh}" width="${2 * hw}" height="${2 * hh}" ` +
          `preserveAspectRatio="none" clip-path="url(#clip-${e.id})"/>`;
      } else {
        look = `<polygon points="${pts}" fill="${e.color}"/>`;
        looks[i] = { rgb: hexRgb(e.color), downed: e.lives <= 0 };
      }
      const banded = inRange || (ownTile && e.id !== selected);
      if (banded) {
        look = `<clipPath id="crop-${e.id}"><polygon points="${hexWedge(cx, cy, cropR)}"/></clipPath>` +
          `<g clip-path="url(#crop-${e.id})">${look}</g>`;
      }
      if (ownTile && e.id !== selected) {
        rings.push(`<clipPath id="band-${e.id}"><polygon points="${pts}"/></clipPath>` +
          `<g clip-path="url(#band-${e.id})"><polygon class="ring range" points="${ringPts(cx, cy)}"/></g>`);
      }
      // The transparent polygon on top takes clicks/hover and draws the
      // selected player's outline.
      const cls = "token" + (e.id === selected ? " selected" : "");
      const el = `<g class="player${e.lives <= 0 ? " downed" : ""}">${look}<polygon class="${cls}" points="${pts}" ` +
        `fill="transparent" data-id="${e.id}" data-q="${q}" data-r="${r}"></polygon></g>`;
      if (e.id === selected) selEl = el; else fills.push(el);
    });
    // The tile's coordinates, redrawn above the players in a colour that
    // reads against them (box: roughly the 7px label's extent).
    const ly = cy + SIZE * 0.62;
    const fill = labelColor(rgbBehind(cx, cy, n, looks, [cx - 8, ly - 6, 16, 7]));
    labels.push(`<text class="coord on-player" x="${cx}" y="${ly}" style="fill:${fill}">${q},${r}</text>`);
    // Keep move options visible on occupied tiles with a green ring.
    if (moveMode && planned && hexDist(planned, [q, r]) === 1) {
      rings.push(`<polygon class="ring move" points="${hexWedge(cx, cy, SIZE - 3)}"/>`);
    } else if (inRange) {
      rings.push(`<polygon class="ring range" points="${ringPts(cx, cy)}"/>`);
    }
  }
  out.push(...fills, ...rings, selEl, ...labels);   // selected player on top, labels above all
  svg.innerHTML = out.join("");

  let hint = "";
  if (S.phase === "setup") hint = sel ? `Click a tile to place ${sel.name}.` : "";
  else if (moveMode && selPlayer) {
    const left = moveBudget(selPlayer) - plannedMoves(selPlayer);
    hint = `Move mode: click a green tile to queue a Move for ${selPlayer.name}. ` +
      (left > 0 ? `About ${left} R left for moves.` : `⚠ Probably no R left for another move.`);
  }
  $("map-hint").textContent = hint;
}

// Colour dot, or the player's flag when they have one.
function swatch(e) {
  return e.flag ? `<img class="flag-swatch" src="${e.flag}" alt="">`
                : `<span class="dot" style="background:${e.color}"></span>`;
}

function renderEntities() {
  const rows = ["<tr><th>Name</th><th>Status</th><th>Pos</th><th>L</th><th>R</th><th>B</th><th>Pts</th><th>Q</th></tr>"];
  const sorted = [...S.entities].sort((a, b) => a.rogue - b.rogue || a.id - b.id);
  for (const e of sorted) {
    const status = e.rogue
      ? `<span class="badge rogue">rogue (r${e.died_round ?? "?"})</span>`
      : (S.winner === e.id ? `<span class="badge">winner</span>` : `<span class="badge">player</span>`);
    const pos = e.pos ? `${e.pos[0]},${e.pos[1]}` : "–";
    rows.push(`<tr class="clickable ${e.id === selected ? "sel" : ""}" data-id="${e.id}">
      <td>${swatch(e)}${esc(e.name)}</td>
      <td>${status}</td><td>${pos}</td><td>${e.rogue ? "–" : e.lives}</td>
      <td class="R">${e.R}</td><td class="B">${e.B}</td><td>${e.points}</td><td>${e.actions.length}</td></tr>`);
  }
  $("entities").innerHTML = rows.join("");
}

// Affordability preview: snapshot is taken after token generation.
function projected(e) {
  const p = { R: e.R, B: e.B };
  if (e.rogue) { if (e.production !== "spy") p.R += 1; }
  else p[e.production === "R" ? "R" : "B"] += 1;
  return p;
}

// Red tokens likely left for Moves (step 4): the snapshot R minus what the
// priority attacks (step 2) and priority R trades (step 3) spend first.
// Incoming trades are unknown, so this is only an estimate.
function moveBudget(e) {
  const R = projected(e).R;
  let early = 0;
  for (const a of e.actions) {
    if (!a.priority) continue;
    if (a.type === "attack") early += 1;
    else if (a.type === "trade" && a.token === "R" && !ent(a.target)?.rogue) early += 1;
  }
  return R - Math.min(R, early);
}
function plannedMoves(e) { return e.actions.filter((a) => a.type === "move").length; }

// End-of-round step an action happens in (mirrors Game.action_step).
function actionStep(e, a) {
  if (a.type === "attack") return a.priority ? 2 : 6;
  if (a.type === "trade") {
    if (!e.rogue && ent(a.target)?.rogue) return 7;
    return a.priority ? 3 : 5;
  }
  return a.type === "move" ? 4 : 8;
}

function describeAction(e, a, counts, proj, stepTo) {
  const tgt = a.target ? ent(a.target) : null;
  const pri = a.priority ? "priority" : "regular";
  let text = "", warn = "";
  if (a.type === "attack") {
    counts.att += 1;
    text = `Attack ${esc(tgt.name)} (${pri})`;
    if (proj.R < counts.att) warn = "unaffordable at snapshot";
    const from = a.priority ? e.pos : plannedPos(e);
    if (tgt.pos && from && hexDist(from, tgt.pos) > S.range) warn = (warn ? warn + "; " : "") + "target currently out of range";
  } else if (a.type === "trade") {
    counts[a.token] += 1;
    const toRogue = !e.rogue && tgt.rogue;
    text = `Trade 1 <span class="${a.token}">${a.token}</span> to ${esc(tgt.name)} (${toRogue ? "step 7, player to rogue" : pri})`;
    if (proj[a.token] < counts[a.token]) warn = "unaffordable at snapshot";
    if (!e.rogue && !tgt.rogue && tgt.pos) {
      const from = a.priority ? e.pos : plannedPos(e);
      if (hexDist(from, tgt.pos) > S.range) warn = (warn ? warn + "; " : "") + "target currently out of range";
    }
  } else if (a.type === "move") {
    counts.move = (counts.move || 0) + 1;
    text = `Move ${DIR_NAMES[a.dir.join(",")]} → (${stepTo[0]}, ${stepTo[1]})`;
    // Icon only; the explanation is in the hover tooltip.
    if (counts.move > moveBudget(e)) return text + ` <span class="warn" title="Potentially unaffordable">⚠</span>`;
  } else if (a.type === "rebuild") {
    text = "Rebuild (3 B → +1 L)";
  }
  // Warnings show as an icon; the explanation is in the hover tooltip.
  if (!warn) return text;
  const tip = warn.split("; ").map((w) => w[0].toUpperCase() + w.slice(1)).join("\n");
  return text + ` <span class="warn" title="${tip}">⚠</span>`;
}

// ---- target picker: a custom dropdown showing each player's flag/colour
// and name. The value lives in a hidden input (id = `id`) so the form code
// can read it and listen for "change". Out-of-range targets are red. While a
// picker is open, clicking a player on the map picks them.
let openPicker = null;   // id of the open picker's input, if any

// Targets in range (rogues always are) first, then out of range; each group
// in player order.
function targetList(e, kind) {
  const list = S.entities.filter((t) => t.id !== e.id && (kind === "attack" || kind === "spy" ? !t.rogue : true));
  return [...list.filter((t) => !outOfRange(e, t)), ...list.filter((t) => outOfRange(e, t))];
}
function outOfRange(e, t) {
  return !e.rogue && !t.rogue && e.pos && t.pos && hexDist(e.pos, t.pos) > S.range;
}
// Per-picker extras: `extra` is a list of non-player options [{value, html}]
// listed first, `prefix` is HTML shown before each player's name.
const pickerOpts = {};
function pickerLabel(e, t, prefix = "") {
  return `${prefix}${swatch(t)}<span class="picker-name">${esc(t.name)}</span>` +
    (t.rogue ? `<span class="badge rogue">rogue</span>` : "");
}
function pickerHTML(id, e, kind, value, { extra = [], prefix = "" } = {}) {
  pickerOpts[id] = { extra, prefix };
  const list = targetList(e, kind);
  const values = [...extra.map((x) => x.value), ...list.map((t) => t.id)];
  if (!values.length) return `<span class="muted">no targets</span><input type="hidden" id="${id}" value="">`;
  const cur = values.includes(value) ? value : values[0];
  const opts = extra.map((x) => `<button type="button" class="picker-opt" data-value="${x.value}">${x.html}</button>`).join("") +
    list.map((t) => `<button type="button" class="picker-opt ${outOfRange(e, t) ? "out" : ""}"
      data-value="${t.id}" title="${outOfRange(e, t) ? "Out of range" : ""}">${pickerLabel(e, t, prefix)}</button>`).join("");
  return `<span class="picker" data-for="${id}">
      <button type="button" class="picker-btn"></button>
      <span class="picker-list" hidden>${opts}</span>
    </span><input type="hidden" id="${id}" value="${cur}" data-options="${values.join(",")}">`;
}
// Show the current value on a picker's button (and its out-of-range state).
function syncPicker(id, e) {
  const input = $(id), wrap = document.querySelector(`.picker[data-for="${id}"]`);
  if (!input || !wrap) return;
  const { extra = [], prefix = "" } = pickerOpts[id] || {};
  const x = extra.find((o) => o.value === input.value);
  const t = x ? null : ent(input.value);
  const btn = wrap.querySelector(".picker-btn");
  btn.innerHTML = (x ? x.html : t ? pickerLabel(e, t, prefix) : "–") + `<span class="caret">▾</span>`;
  btn.classList.toggle("out", !!t && outOfRange(e, t));
  btn.title = t && outOfRange(e, t) ? "Out of range" : "";
  wrap.querySelectorAll(".picker-opt").forEach((o) => o.classList.toggle("current", o.dataset.value === input.value));
}
function setPicker(id, value) {
  const input = $(id);
  if (!input || !(input.dataset.options || "").split(",").includes(value)) return false;
  input.value = value;
  input.dispatchEvent(new Event("change"));
  return true;
}
function closePicker() {
  if (!openPicker) return;
  const wrap = document.querySelector(`.picker[data-for="${openPicker}"]`);
  if (wrap) { wrap.querySelector(".picker-list").hidden = true; wrap.classList.remove("open"); }
  openPicker = null;
  document.body.classList.remove("picking");
}
function bindPickers(e) {
  openPicker = null;
  document.body.classList.remove("picking");
  document.querySelectorAll(".picker").forEach((wrap) => {
    const id = wrap.dataset.for, input = $(id);
    syncPicker(id, e);
    input.addEventListener("change", () => syncPicker(id, e));
    wrap.querySelector(".picker-btn").onclick = () => {
      const was = openPicker === id;
      closePicker();
      if (was) return;
      openPicker = id;
      wrap.classList.add("open");
      wrap.querySelector(".picker-list").hidden = false;
      document.body.classList.add("picking");
    };
    wrap.querySelectorAll(".picker-opt").forEach((o) => {
      o.onclick = () => { setPicker(id, o.dataset.value); closePicker(); };
    });
  });
}
document.addEventListener("click", (ev) => {
  // Clicks on the map are handled by the map (pick a player or close).
  if (openPicker && !ev.target.closest(".picker") && !ev.target.closest("#map")) closePicker();
});
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closePicker(); });

// A count shown as icons: one icon each up to 5, else icon + number. On
// phones (see .stat-compact in the CSS) always icon + number. Zero: nothing.
function statIcons(kind, n, label) {
  if (n <= 0) return "";
  const icon = kind === "life" ? `<span class="stat-heart">♥︎</span>`
                               : `<span class="token-dot ${kind}"></span>`;
  const compact = `${icon}<span class="stat-n">${n}</span>`;
  const full = n > 5 ? compact : icon.repeat(n);
  return `<span class="stat" title="${label}: ${n}">
    <span class="stat-full">${full}</span><span class="stat-compact">${compact}</span></span>`;
}

function renderSelected() {
  const card = $("selected-card");
  const e = selected ? ent(selected) : null;
  if (!e) {
    card.innerHTML = `<h2>Selected</h2><p class="muted">Click a player on the map or in the table.</p>`;
    return;
  }
  const h = [];
  h.push(`<h2>${swatch(e)}${esc(e.name)}
    ${e.rogue ? '<span class="badge rogue">rogue</span>' : '<span class="badge">player</span>'}
    ${S.phase === "setup" ? "" : `<span class="points" title="Points">${e.points} pts</span>`}</h2>`);

  const flagRow = `<div class="row">Flag
    <label class="file-btn">${e.flag ? "Change" : "Upload"} PNG<input type="file" id="flag-file" accept="image/png"></label>
    ${e.flag ? '<button id="btn-flag-clear">Use colour</button>' : ""}
    <span class="muted">square works best</span></div>`;

  if (S.phase === "setup") {
    h.push(`<p>Start: ${e.pos ? `(${e.pos[0]}, ${e.pos[1]})` : "<i>not placed</i>"}</p>
      ${flagRow}
      <button id="btn-remove">Remove player</button>`);
    card.innerHTML = h.join("");
    $("btn-remove").onclick = () => api("/api/player/remove", { id: e.id });
    bindFlag(e);
    return;
  }

  h.push(`<div class="stats">
    ${e.rogue ? "" : statIcons("life", e.lives, "Lives")}
    ${statIcons("B", e.B, "Blue tokens")}
    ${statIcons("R", e.R, "Red tokens")}
    ${e.pos ? `<span class="muted">at (${e.pos[0]}, ${e.pos[1]})</span>` : ""}
  </div>`);
  if (e.rogue && e.killer) h.push(`<p class="muted">Killed in round ${e.died_round} by ${esc(ent(e.killer).name)}.</p>`);
  else if (e.rogue) h.push(`<p class="muted">Eliminated in round ${e.died_round}; no living killer.</p>`);

  const running = S.phase === "running";
  if (running) {
    // Production. Players: a toggle between a blue and a red token. Rogues:
    // a labelled toggle, "Produce (red token)" or "Spy on" + a player picker.
    if (e.rogue) {
      const spy = e.production === "spy";
      h.push(`<h3 class="inline-head">Production
        <button type="button" id="prod-toggle" class="token-toggle labelled"
          title="${spy ? "Click to produce a red token instead" : "Click to spy on a player instead"}">
          ${spy ? '<span class="icon">visibility</span>Spy on' : 'Produce<span class="token-dot R"></span>'}</button>
        ${spy ? pickerHTML("spy-target", e, "spy", e.spy_target) : ""}</h3>`);
    } else {
      const red = e.production === "R";
      h.push(`<h3 class="inline-head">Production
        <button type="button" id="prod-toggle" class="token-toggle"
          title="${red ? "Producing a red token (click for blue)" : "Producing a blue token (click for red)"}">
          <span class="token-dot ${red ? "R" : "B"}"></span></button></h3>`);
    }

    // Action builders
    h.push(`<h3>Queue actions</h3>`);
    if (!e.rogue) {
      h.push(`<div class="row">
        ${pickerHTML("atk-target", e, "attack", (formMemo[e.id] || {})["atk-target"])}
        <label><input type="checkbox" id="atk-pri" checked> priority</label>
        <button id="btn-atk">Attack</button></div>`);
    }
    h.push(`<div class="row">
      <button type="button" id="tr-token-btn" class="token-toggle"><span class="token-dot"></span></button>
      <input type="hidden" id="tr-token" value="R">
      ${pickerHTML("tr-target", e, "trade", (formMemo[e.id] || {})["tr-target"])}
      <label><input type="checkbox" id="tr-pri" checked> priority</label>
      <button id="btn-trade">Trade</button></div>`);
    if (!e.rogue) {
      h.push(`<div class="row">
        <button id="btn-movemode" class="${moveMode ? "on" : ""}">${moveMode ? "Stop moving" : "Move (click tiles)"}</button>
        <button id="btn-rebuild">Rebuild</button></div>`);
    }

    // Queue
    const proj = projected(e);
    const counts = { att: 0, R: 0, B: 0 };
    h.push(`<h3 class="queue-head">Queued (${e.actions.length})
      <span class="snapshot" title="Tokens expected at the snapshot, after production">snapshot
        ${statIcons("B", proj.B, "Blue tokens at snapshot")}${statIcons("R", proj.R, "Red tokens at snapshot")}</span></h3>`);
    if (!e.actions.length) h.push(`<p class="muted">Nothing queued.</p>`);
    else {
      h.push(`<ol class="queue">`);
      const path = movePath(e);
      let step = 0;
      // The queue is kept in performing order; ↑/↓ only swap actions that
      // happen in the same step.
      const steps = e.actions.map((a) => actionStep(e, a));
      e.actions.forEach((a, i) => {
        if (a.type === "move") step += 1;
        const up = i > 0 && steps[i - 1] === steps[i];
        const down = i < steps.length - 1 && steps[i + 1] === steps[i];
        h.push(`<li>${describeAction(e, a, counts, proj, path[step])}
          <button class="small" data-act="up" data-i="${i}" ${up ? "" : "disabled"}>↑</button>
          <button class="small" data-act="down" data-i="${i}" ${down ? "" : "disabled"}>↓</button>
          <button class="small" data-act="del" data-i="${i}">✕</button></li>`);
      });
      h.push(`</ol>`);
    }
  }

  // Overseer edit
  if (!e.rogue) h.push(`<h3>Flag</h3>${flagRow}`);
  h.push(`<h3>Overseer edit</h3><div class="row">
    ${e.rogue ? "" : `L <input type="number" id="ed-lives" value="${e.lives}">`}
    R <input type="number" id="ed-R" min="0" value="${e.R}">
    B <input type="number" id="ed-B" min="0" value="${e.B}">
    Pts <input type="number" id="ed-points" value="${e.points}">
    <button id="btn-edit">Save</button></div>`);

  // What this entity knows
  h.push(`<h3>What ${esc(e.name)} knows</h3><div class="privlog">`);
  const plog = [...e.private_log].reverse();
  if (!plog.length) h.push(`<div class="muted">Nothing yet.</div>`);
  for (const p of plog) h.push(`<div><span class="rnd">r${p.round}</span>${esc(p.text)}</div>`);
  h.push(`</div>`);

  card.innerHTML = h.join("");
  bindSelected(e);
}

// Shrink an uploaded image to at most FLAG_PX on its longer side and send it
// as a PNG data URL with its aspect ratio.
const FLAG_PX = 192;
function bindFlag(e) {
  const input = $("flag-file");
  if (input) input.onchange = () => {
    const file = input.files[0];
    if (!file) return;
    if (file.type !== "image/png") { toast("Please choose a PNG image."); return; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, FLAG_PX / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * k));
      c.height = Math.max(1, Math.round(img.naturalHeight * k));
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      api("/api/flag", { id: e.id, flag: c.toDataURL("image/png"), aspect: img.naturalWidth / img.naturalHeight });
    };
    img.onerror = () => { URL.revokeObjectURL(url); toast("That image could not be read."); };
    img.src = url;
  };
  const clear = $("btn-flag-clear");
  if (clear) clear.onclick = () => api("/api/flag", { id: e.id, flag: null });
}

const formMemo = {};   // player id -> last attack/trade form values

function bindSelected(e) {
  bindFlag(e);
  const on = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  on("prod-toggle", () => {
    if (!e.rogue) {
      api("/api/production", { id: e.id, choice: e.production === "R" ? "B" : "R" });
    } else if (e.production === "spy") {
      api("/api/production", { id: e.id, choice: "R" });
    } else {
      // Spy on the last target, or the first player offered.
      const targets = S.entities.filter((t) => t.id !== e.id && !t.rogue);
      if (!targets.length) { toast("There is no player to spy on."); return; }
      const keep = targets.some((t) => t.id === e.spy_target);
      api("/api/production", { id: e.id, choice: "spy", spy_target: keep ? e.spy_target : targets[0].id });
    }
  });
  const spySel = $("spy-target");
  if (spySel) {
    spySel.onchange = () => api("/api/production", { id: e.id, choice: "spy", spy_target: spySel.value });
  }
  // Keep each player's attack/trade choices across re-renders, so queuing
  // several similar actions doesn't mean re-picking the target each time.
  const memo = (formMemo[e.id] ||= {});
  for (const id of ["atk-target", "atk-pri", "tr-token", "tr-target", "tr-pri"]) {
    const el = $(id);
    if (!el) continue;
    const prop = el.type === "checkbox" ? "checked" : "value";
    if (id in memo) {
      // Only restore a target that is still offered (e.g. not eliminated).
      const opts = el.dataset.options;
      if (opts === undefined || opts.split(",").includes(memo[id])) el[prop] = memo[id];
    }
    el.addEventListener("change", () => { memo[id] = el[prop]; });
  }
  bindPickers(e);
  on("btn-atk", () => api("/api/action", { id: e.id, action: { type: "attack", target: $("atk-target").value, priority: $("atk-pri").checked } }));
  // Trade token: a toggle between a red and a blue token.
  const tok = $("tr-token"), tokBtn = $("tr-token-btn");
  if (tokBtn) {
    const sync = () => {
      const red = tok.value === "R";
      tokBtn.firstElementChild.className = "token-dot " + (red ? "R" : "B");
      tokBtn.title = red ? "Trading a red token (click for blue)" : "Trading a blue token (click for red)";
      tokBtn.setAttribute("aria-label", tokBtn.title);
    };
    tokBtn.onclick = () => {
      tok.value = tok.value === "R" ? "B" : "R";
      tok.dispatchEvent(new Event("change"));
      sync();
    };
    sync();
  }
  on("btn-trade", () => api("/api/action", { id: e.id, action: { type: "trade", token: $("tr-token").value, target: $("tr-target").value, priority: $("tr-pri").checked } }));
  on("btn-rebuild", () => api("/api/action", { id: e.id, action: { type: "rebuild" } }));
  on("btn-movemode", () => { moveMode = !moveMode; render(); });
  on("btn-edit", () => {
    const v = (id) => { const el = $(id); return el ? el.value : null; };
    api("/api/edit", { id: e.id, values: { lives: v("ed-lives"), R: v("ed-R"), B: v("ed-B"), points: v("ed-points") } });
  });
  document.querySelectorAll("ol.queue button").forEach((b) => {
    const i = +b.dataset.i;
    b.onclick = () => {
      if (b.dataset.act === "del") api("/api/action/remove", { id: e.id, index: i });
      else api("/api/action/reorder", { id: e.id, index: i, delta: b.dataset.act === "up" ? -1 : 1 });
    };
  });
}

function renderLog() {
  const sel = $("log-round");
  const logs = S.round_logs;
  const rounds = [...new Set(logs.map((l) => l.round))];
  if (logRound !== null && !rounds.includes(logRound)) logRound = null;
  const shown = logRound ?? rounds[rounds.length - 1];
  sel.innerHTML = rounds.map((r) => `<option value="${r}" ${r === shown ? "selected" : ""}>${r === 0 ? "start" : "round " + r}</option>`).join("");
  const lines = logs.filter((l) => l.round === shown).flatMap((l) => l.lines);
  $("log").textContent = lines.length ? lines.join("\n") : "No rounds resolved yet.";
}

// ------------------------------------------------------------------ events
$("map").addEventListener("click", (ev) => {
  if (dragged) { dragged = false; return; }   // end of a pan, not a click
  const t = ev.target;
  if (openPicker) {
    // A target picker is open: clicking a player picks them as the target.
    const id = openPicker;
    if (t.dataset.id) {
      if (!setPicker(id, t.dataset.id)) { toast("That player can't be picked here."); return; }
    }
    closePicker();
    return;
  }
  // A player's hexagon is also their tile: in setup (with someone selected)
  // or on a valid move it acts as the tile; otherwise it selects the player.
  const cur = selected ? ent(selected) : null;
  const asTile = t.dataset.q !== undefined && cur && (
    (S.phase === "setup" && t.dataset.id !== selected) ||
    (moveMode && !cur.rogue && hexDist(plannedPos(cur), [+t.dataset.q, +t.dataset.r]) === 1));
  if (t.dataset.id && !asTile) {
    // Clicking the selected player again deselects them.
    moveMode = false;
    selected = selected === t.dataset.id ? null : t.dataset.id;
    render();
    return;
  }
  if (t.dataset.q === undefined) {
    // Clicked the empty space around the grid: deselect.
    if (selected) { selected = null; moveMode = false; render(); }
    return;
  }
  const q = +t.dataset.q, r = +t.dataset.r;
  const e = selected ? ent(selected) : null;
  if (S.phase === "setup" && e) {
    api("/api/place", { id: e.id, q, r });
  } else if (S.phase === "running" && moveMode && e && !e.rogue) {
    if (hexDist(plannedPos(e), [q, r]) !== 1) {
      toast("Click a green tile next to the end of the planned path.");
      return;
    }
    api("/api/action", { id: e.id, action: { type: "move", to: [q, r] } });
  } else {
    // Clicking an occupied tile selects the first player there.
    const here = players().find((p) => sameTile(p.pos, [q, r]));
    if (here) { selected = here.id; moveMode = false; render(); }
  }
});

// Hover box with a player's name (mouse and pen only; hidden while panning).
{
  const tip = $("map-tip"), svg = $("map");
  const hide = () => { tip.style.display = "none"; };
  svg.addEventListener("pointermove", (ev) => {
    const id = ev.target.dataset && ev.target.dataset.id;
    if (!id || ev.pointerType === "touch" || svg.classList.contains("panning")) return hide();
    const e = ent(id);
    if (!e) return hide();
    tip.textContent = e.name;
    tip.style.display = "block";
    // Above-right of the cursor, kept inside the window.
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.min(ev.clientX + 12, innerWidth - w - 8) + "px";
    tip.style.top = Math.max(ev.clientY - h - 10, 8) + "px";
  });
  svg.addEventListener("pointerleave", hide);
  svg.addEventListener("pointerdown", hide);
  svg.addEventListener("wheel", hide, { passive: true });
}

$("entities").addEventListener("click", (ev) => {
  const tr = ev.target.closest("tr[data-id]");
  if (!tr) return;
  moveMode = false;
  selected = selected === tr.dataset.id ? null : tr.dataset.id;   // toggle
  render();
});

// Collapsible cards: click a card's title to hide or show its contents.
// Controls inside the title (e.g. the round picker) keep working normally.
// The state is remembered per browser; storage may be unavailable.
const COLLAPSE_KEY = "dls-collapsed";
try {
  for (const id of JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "[]"))
    $(id)?.classList.add("collapsed");
} catch {}
document.addEventListener("click", (ev) => {
  const h2 = ev.target.closest(".collapsible > h2");
  if (!h2 || ev.target.closest("button, select, input, label, a")) return;
  h2.parentElement.classList.toggle("collapsed");
  try {
    const ids = [...document.querySelectorAll(".collapsible.collapsed")].map((c) => c.id);
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify(ids));
  } catch {}
});
$("log-round").onchange = (ev) => { logRound = +ev.target.value; renderLog(); };
$("btn-add").onclick = () => { api("/api/player", { name: $("new-name").value }); $("new-name").value = ""; };
$("new-name").onkeydown = (ev) => { if (ev.key === "Enter") $("btn-add").click(); };
$("btn-start").onclick = () => api("/api/start", {});
// ---- confirmation dialog, styled like the rest of the page. Resolves true
// when confirmed; Escape, Cancel or clicking outside resolve false.
function confirmDialog({ title, body, ok = "OK", danger = false }) {
  return new Promise((resolve) => {
    const wrap = $("dialog");
    wrap.innerHTML = `<div class="dialog-card" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title">
        <h2 id="dialog-title">${esc(title)}</h2>
        <p>${esc(body)}</p>
        <div class="dialog-actions">
          <button type="button" data-r="0">Cancel</button>
          <button type="button" data-r="1" class="${danger ? "danger" : "primary"}">${esc(ok)}</button>
        </div></div>`;
    wrap.hidden = false;
    const done = (v) => {
      wrap.hidden = true;
      wrap.innerHTML = "";
      document.removeEventListener("keydown", onKey, true);
      resolve(v);
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); done(false); }
    };
    document.addEventListener("keydown", onKey, true);
    wrap.onclick = (ev) => {
      if (ev.target === wrap) return done(false);           // backdrop
      const b = ev.target.closest("button[data-r]");
      if (b) done(b.dataset.r === "1");
    };
    wrap.querySelector('button[data-r="1"]').focus();       // Enter confirms
  });
}

$("btn-resolve").onclick = async () => {
  const ok = await confirmDialog({
    title: `End round ${S.round}?`,
    body: "Every queued action is performed and the next round begins. You can take it back with Undo round.",
    ok: "End round",
  });
  if (!ok) return;
  moveMode = false; logRound = null; api("/api/resolve", {});
};
$("btn-undo").onclick = async () => {
  const ok = await confirmDialog({
    title: `Undo round ${S.round - 1}?`,
    body: "The game goes back to just before that round ended, with its queued actions restored.",
    ok: "Undo round",
  });
  if (!ok) return;
  logRound = null; api("/api/undo", {});
};
// Client-side state that belongs to the old game, cleared when the game is
// replaced (player ids are reused).
function resetClient() {
  selected = null; moveMode = false; logRound = null; view = null;
  for (const k in formMemo) delete formMemo[k];
}

// ---- export: the whole game (with undo history) as a .json download
$("btn-export").onclick = async () => {
  const res = await fetch("/api/export");
  if (!res.ok) { toast("The game could not be exported."); return; }
  const blob = new Blob([JSON.stringify(await res.json())], { type: "application/json" });
  const stamp = new Date().toISOString().slice(0, 10);
  const label = S.phase === "setup" ? "setup" : S.phase === "over" ? "finished" : `round-${S.round}`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `dead-lie-still-${label}-${stamp}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ---- New game menu: start fresh, or import a saved game
const newMenu = $("new-menu");
function setNewMenu(open) {
  newMenu.hidden = !open;
  $("btn-new").setAttribute("aria-expanded", open);
  if (open) newMenu.querySelector("button").focus();
}
$("btn-new").onclick = (ev) => { ev.stopPropagation(); setNewMenu(newMenu.hidden); };
document.addEventListener("click", (ev) => {
  if (!newMenu.hidden && !ev.target.closest(".menu-wrap")) setNewMenu(false);
});
newMenu.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") { setNewMenu(false); $("btn-new").focus(); }
});

$("menu-new").onclick = async () => {
  setNewMenu(false);
  const ok = await confirmDialog({
    title: "Start a new game?",
    body: "The current game is discarded and can't be recovered. Export it first to keep it.",
    ok: "New game",
    danger: true,
  });
  if (!ok) return;
  resetClient();
  api("/api/new", {});
};

$("menu-import").onclick = () => { setNewMenu(false); $("import-file").click(); };
$("import-file").onchange = async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = "";            // choosing the same file again still fires
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) {
    toast("That file isn't valid JSON."); return;
  }
  // Same first check as the server: the game identifier.
  if (!data || data.game !== "dead-lie-still") { toast("This file isn't a Dead Lie Still save."); return; }
  const st = data.state || {};
  const players = Object.values(st.entities || {});
  const where = st.phase === "setup" ? "in setup" : st.phase === "over" ? "finished" : `round ${st.round}`;
  const ok = await confirmDialog({
    title: "Import this game?",
    body: `${file.name}: ${players.length} player${players.length === 1 ? "" : "s"}, ${where}. ` +
          "The current game is replaced and can't be recovered.",
    ok: "Import",
    danger: true,
  });
  if (!ok) return;
  resetClient();
  api("/api/import", data);
};

initViewport();
api("/api/state");
