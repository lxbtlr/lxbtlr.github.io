#!/usr/bin/env node
// Reaction-diffusion word art: a looping sequence of frames in which a
// Gray-Scott pattern grows out of the letters of some text.
//
//   node lib/reaction-diffusion.js --text projects --out rd/projects
//   node lib/reaction-diffusion.js --text blog --font cv/fonts/AtkinsonHyperlegibleNext-Bold.otf \
//     --preset coral --frames 36 --outline --gif
//
// The text is drawn with opentype.js (TTF, OTF or WOFF; not WOFF2) into a
// coverage mask, which seeds the simulation: v starts high inside the
// letters. The pattern can spread up to --spread cells past the letter
// edges; beyond that the kill rate ramps up until the pattern dies, so the
// art keeps the outline of the word.
//
// The sequence is made to loop one of three ways (--loop):
//   crossfade  capture frames + overlap fields; the last `overlap` are
//              blended into the first ones, so frame N-1 runs into frame 0
//   pingpong   play the frames forward, then back
//   seed       start on the plain letters (held for --rest frames), grow
//              from them with no warmup, then dissolve back into them over
//              the last `overlap` frames
//
// Writes to --out: NNN.svg (contours of the v field, fill="#000" like the
// bouffont art, so the .nav-art CSS can recolor it), NNN.png, sprite.svg
// (every frame as a <symbol>, like /assets/home-art.svg), frames.json, and
// with --gif a preview.gif (needs ffmpeg).
const { parseArgs } = require("node:util");
const { readFileSync, writeFileSync, mkdirSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { deflateSync } = require("node:zlib");
const path = require("node:path");
const opentype = require("opentype.js");

// Inside-the-letter feed/kill rates. Outside the letters k is KILL_OUT.
const PRESETS = {
  waves: { f: 0.014, k: 0.045 },    // never settles: the liveliest loops
  mitosis: { f: 0.0367, k: 0.0649 }, // dots that split and die
  spots: { f: 0.03, k: 0.062 },
  coral: { f: 0.0545, k: 0.062 },
  maze: { f: 0.029, k: 0.057 },
  worms: { f: 0.058, k: 0.065 },
  holes: { f: 0.039, k: 0.058 },
};
const KILL_OUT = 0.09;
const RAMP = 6; // cells over which k rises to KILL_OUT past --spread
const DU = 1.0, DV = 0.5;

const DEFAULT_FONT = "node_modules/@fontsource/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-500-normal.woff";

const { values: opt } = parseArgs({
  options: {
    text: { type: "string" },
    font: { type: "string", default: DEFAULT_FONT },
    out: { type: "string" },
    preset: { type: "string", default: "waves" },
    f: { type: "string" },
    k: { type: "string" },
    size: { type: "string", default: "300" },       // font size in grid cells; larger = finer pattern
    spread: { type: "string" },                     // cells the pattern may grow past the letters
    hold: { type: "string", default: "0.01" },      // pull of the letters back toward the seed
    frames: { type: "string", default: "48" },
    "steps-per-frame": { type: "string", default: "40" },
    warmup: { type: "string", default: "2500" },
    loop: { type: "string", default: "crossfade" },
    rest: { type: "string", default: "6" },         // seed loop: frames held on the plain letters
    overlap: { type: "string", default: "12" },
    wobble: { type: "string", default: "0.0015" },  // feed-rate swing over one loop
    threshold: { type: "string", default: "0.2" },
    simplify: { type: "string", default: "0.5" },
    seed: { type: "string", default: "rd" },
    outline: { type: "boolean", default: false },
    "outline-width": { type: "string", default: "1.5" },
    gif: { type: "boolean", default: false },
    fps: { type: "string", default: "12" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (opt.help || !opt.text) {
  console.log(`usage: node lib/reaction-diffusion.js --text TEXT [options]
  --font PATH            TTF/OTF/WOFF file (default: Atkinson Hyperlegible Next 500)
  --out DIR              output directory (default: rd/<text>)
  --preset NAME          ${Object.keys(PRESETS).join(", ")} (default waves)
  --f N --k N            override the preset's feed/kill rates
  --size N               font size in simulation cells (default 300); larger = finer pattern
  --spread N             how far the pattern may grow past the letter edges, in cells
                         (default 8% of --size)
  --hold N               how hard the letters pull back toward the seed each step; 0 lets
                         the pattern forget the word (default 0.01)
  --frames N             frames in the loop (default 48)
  --steps-per-frame N    simulation steps between frames (default 40)
  --warmup N             steps before the first frame (default 2500)
  --loop crossfade|pingpong|seed   (default crossfade); seed starts and ends on the plain
                         letters and ignores --warmup
  --rest N               seed loop: frames held on the plain letters (default 6)
  --overlap N            crossfade frames (default 12)
  --wobble N             feed-rate oscillation amplitude over one loop (default 0.0015)
  --threshold N          v level traced as ink (default 0.2)
  --simplify N           SVG contour tolerance in cells; 0 keeps every point (default 0.5)
  --seed STR             random seed (default rd)
  --outline              also stroke the glyph outlines
  --outline-width N      outline stroke, in cells (default 1.5)
  --gif                  write preview.gif with ffmpeg
  --fps N                preview.gif frame rate (default 12)`);
  process.exit(opt.help ? 0 : 1);
}

const num = (name) => {
  const n = Number(opt[name]);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number, got ${opt[name]}`);
  return n;
};
const preset = PRESETS[opt.preset];
if (!preset) throw new Error(`unknown preset ${opt.preset}; one of ${Object.keys(PRESETS).join(", ")}`);
const F_IN = opt.f ? num("f") : preset.f;
const K_IN = opt.k ? num("k") : preset.k;
const SIZE = num("size");
const SPREAD = opt.spread ? num("spread") : Math.round(SIZE * 0.08);
const HOLD = num("hold");
const FRAMES = num("frames");
const SPF = num("steps-per-frame");
const WARMUP = opt.loop === "seed" ? 0 : num("warmup");
const OVERLAP = opt.loop === "pingpong" ? 0 : Math.min(num("overlap"), FRAMES - 1);
const REST = num("rest");
const WOBBLE = num("wobble");
const T = num("threshold");
const SIMPLIFY = num("simplify");
if (!["crossfade", "pingpong", "seed"].includes(opt.loop)) throw new Error(`--loop must be crossfade, pingpong or seed`);
const out = opt.out ?? path.join("rd", opt.text.replace(/[^\w-]+/g, "-"));

// --- random -------------------------------------------------------------

function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let h = 2166136261;
for (const c of opt.seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
const rand = mulberry32(h);

// --- text mask ----------------------------------------------------------

const buf = readFileSync(opt.font);
const font = opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const pad = Math.ceil(SIZE * 0.06) + SPREAD + RAMP;
// The box runs from the font's ascender to its descender, not just the ink,
// so every word set in one font shares a baseline.
const bb = font.getPath(opt.text, 0, 0, SIZE).getBoundingBox();
bb.y1 = Math.min(bb.y1, (-font.ascender * SIZE) / font.unitsPerEm);
bb.y2 = Math.max(bb.y2, (-font.descender * SIZE) / font.unitsPerEm);
const W = Math.ceil(bb.x2 - bb.x1 + 2 * pad);
const H = Math.ceil(bb.y2 - bb.y1 + 2 * pad);
const glyphs = font.getPath(opt.text, pad - bb.x1, pad - bb.y1, SIZE);

// Flatten the glyph outlines to closed polygons.
function polygons(p) {
  const polys = [];
  let cur = null, x = 0, y = 0;
  const N = 12;
  for (const c of p.commands) {
    if (c.type === "M") { cur = [[c.x, c.y]]; polys.push(cur); }
    else if (c.type === "L") cur.push([c.x, c.y]);
    else if (c.type === "Q") {
      for (let i = 1; i <= N; i++) {
        const t = i / N, s = 1 - t;
        cur.push([s * s * x + 2 * s * t * c.x1 + t * t * c.x, s * s * y + 2 * s * t * c.y1 + t * t * c.y]);
      }
    } else if (c.type === "C") {
      for (let i = 1; i <= N; i++) {
        const t = i / N, s = 1 - t;
        cur.push([
          s * s * s * x + 3 * s * s * t * c.x1 + 3 * s * t * t * c.x2 + t * t * t * c.x,
          s * s * s * y + 3 * s * s * t * c.y1 + 3 * s * t * t * c.y2 + t * t * t * c.y,
        ]);
      }
    }
    if (c.type !== "Z") { x = c.x; y = c.y; }
  }
  return polys;
}

// Nonzero-winding scanline fill, 4x4 supersampled, to 0..1 coverage.
function rasterize(polys) {
  const SS = 4;
  const cov = new Float32Array(W * H);
  const edges = [];
  for (const poly of polys) {
    for (let i = 0; i < poly.length; i++) {
      const [x0, y0] = poly[i], [x1, y1] = poly[(i + 1) % poly.length];
      if (y0 !== y1) edges.push({ x0, y0, x1, y1, dir: y1 > y0 ? 1 : -1 });
    }
  }
  for (let sy = 0; sy < H * SS; sy++) {
    const y = (sy + 0.5) / SS;
    const xs = [];
    for (const e of edges) {
      const lo = Math.min(e.y0, e.y1), hi = Math.max(e.y0, e.y1);
      if (y < lo || y >= hi) continue;
      xs.push([e.x0 + ((y - e.y0) / (e.y1 - e.y0)) * (e.x1 - e.x0), e.dir]);
    }
    xs.sort((a, b) => a[0] - b[0]);
    const row = Math.floor(sy / SS) * W;
    let wind = 0;
    for (let i = 0; i < xs.length - 1; i++) {
      wind += xs[i][1];
      if (wind === 0) continue;
      const a = Math.max(0, Math.ceil(xs[i][0] * SS - 0.5));
      const b = Math.min(W * SS - 1, Math.ceil(xs[i + 1][0] * SS - 0.5) - 1);
      for (let sx = a; sx <= b; sx++) cov[row + Math.floor(sx / SS)] += 1 / (SS * SS);
    }
  }
  return cov;
}

const mask = rasterize(polygons(glyphs));

// Distance in cells from the letters (chamfer 3-4, two passes).
const dist = new Float32Array(W * H);
for (let i = 0; i < W * H; i++) dist[i] = mask[i] > 0.5 ? 0 : 1e9;
for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
  const i = y * W + x;
  dist[i] = Math.min(dist[i], dist[i - 1] + 3, dist[i - W] + 3, dist[i - W - 1] + 4, dist[i - W + 1] + 4);
}
for (let y = H - 2; y > 0; y--) for (let x = W - 2; x > 0; x--) {
  const i = y * W + x;
  dist[i] = Math.min(dist[i], dist[i + 1] + 3, dist[i + W] + 3, dist[i + W + 1] + 4, dist[i + W - 1] + 4);
}

// --- Gray-Scott ---------------------------------------------------------

let u = new Float32Array(W * H).fill(1);
let v = new Float32Array(W * H);
let u2 = new Float32Array(W * H), v2 = new Float32Array(W * H);

// The preset's k out to --spread cells past the letters, then rising to
// KILL_OUT over RAMP cells.
const kill = new Float32Array(W * H);
for (let i = 0; i < W * H; i++) {
  const s = Math.min(1, Math.max(0, (dist[i] / 3 - SPREAD) / RAMP));
  kill[i] = K_IN + (KILL_OUT - K_IN) * s;
}

// The letters are the seed, with a little noise to break their symmetry.
// With --hold they also keep pulling back toward the seed state every step,
// so they stay a source the pattern buds off instead of dissolving.
const hold = new Float32Array(W * H);
for (let i = 0; i < W * H; i++) {
  if (mask[i] === 0) continue;
  u[i] = 1 - 0.5 * mask[i];
  v[i] = mask[i] * (0.25 + 0.05 * rand());
  hold[i] = HOLD * mask[i];
}

// One Euler step, dt = 1, 9-point Laplacian; the border cells stay put.
function step(f) {
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1, i = y * W + 1; x < W - 1; x++, i++) {
      const uc = u[i], vc = v[i];
      const lu = 0.2 * (u[i - 1] + u[i + 1] + u[i - W] + u[i + W])
        + 0.05 * (u[i - W - 1] + u[i - W + 1] + u[i + W - 1] + u[i + W + 1]) - uc;
      const lv = 0.2 * (v[i - 1] + v[i + 1] + v[i - W] + v[i + W])
        + 0.05 * (v[i - W - 1] + v[i - W + 1] + v[i + W - 1] + v[i + W + 1]) - vc;
      const uvv = uc * vc * vc;
      const h = hold[i];
      u2[i] = uc + DU * lu - uvv + f * (1 - uc) + h * (0.5 - uc);
      v2[i] = vc + DV * lv + uvv - (f + kill[i]) * vc + h * (0.25 - vc);
    }
  }
  [u, u2] = [u2, u];
  [v, v2] = [v2, v];
}

// The feed rate swings once per loop, which nudges the pattern toward
// repeating with the loop's period.
const period = FRAMES * SPF;
let t = 0;
const feed = () => F_IN + WOBBLE * Math.sin((2 * Math.PI * t) / period);
for (let s = 0; s < WARMUP; s++, t++) step(feed());

const captured = [];
for (let n = 0; n < FRAMES + OVERLAP; n++) {
  captured.push(Float32Array.from(v));
  for (let s = 0; s < SPF; s++, t++) step(feed());
}

let fields;
if (opt.loop === "crossfade") {
  // Frame i < overlap blends captured[FRAMES + i] (what follows the last
  // frame) into captured[i], so the end runs straight into the start.
  fields = captured.slice(0, FRAMES).map((c, i) => {
    if (i >= OVERLAP) return c;
    const a = (i + 1) / (OVERLAP + 1), b = captured[FRAMES + i];
    return c.map((val, j) => a * val + (1 - a) * b[j]);
  });
} else if (opt.loop === "seed") {
  // captured[0] is the seed itself. After the growth frames, the pattern
  // keeps evolving while it is blended back toward the seed.
  const seed = captured[0];
  const back = captured.slice(FRAMES, FRAMES + OVERLAP).map((b, j) => {
    const a = (j + 1) / (OVERLAP + 1);
    return b.map((val, i) => (1 - a) * val + a * seed[i]);
  });
  fields = [...Array(REST).fill(seed), ...captured.slice(1, FRAMES), ...back];
} else {
  fields = [...captured.slice(0, FRAMES), ...captured.slice(1, FRAMES - 1).reverse()];
}

// How much the ink changes between frames, as a share of the ink area:
// "motion" is the average over the loop, "seam" the last frame to the first.
const ink = (fl) => fl.reduce((n, x) => n + (x > T), 0);
const diff = (a, b) => a.reduce((n, x, j) => n + ((x > T) !== (b[j] > T)), 0);
const area = fields.reduce((n, fl) => n + ink(fl), 0) / fields.length || 1;
let moved = 0;
for (let i = 0; i < fields.length; i++) moved += diff(fields[i], fields[(i + 1) % fields.length]);
const motion = moved / fields.length / area;
const seam = diff(fields[fields.length - 1], fields[0]) / area;

// --- output -------------------------------------------------------------

// Marching squares on a zero-padded copy, so every contour is closed.
// Returns SVG path data in cell coordinates (cell centers at +0.5).
function contours(field) {
  const PW = W + 2, PH = H + 2;
  const g = new Float32Array(PW * PH);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[(y + 1) * PW + x + 1] = field[y * W + x];
  const pts = new Map(), links = new Map();
  const lerp = (a, b) => (T - a) / (b - a);
  // Edge keys: horizontal edge from (x,y) to (x+1,y) is even, vertical
  // edge from (x,y) to (x,y+1) is odd.
  const edge = (x, y, vert) => {
    const key = (y * PW + x) * 2 + (vert ? 1 : 0);
    if (!pts.has(key)) {
      const a = g[y * PW + x], b = vert ? g[(y + 1) * PW + x] : g[y * PW + x + 1];
      const s = lerp(a, b);
      pts.set(key, vert ? [x - 0.5, y + s - 0.5] : [x + s - 0.5, y - 0.5]);
    }
    return key;
  };
  const link = (a, b) => {
    if (!links.has(a)) links.set(a, []);
    if (!links.has(b)) links.set(b, []);
    links.get(a).push(b);
    links.get(b).push(a);
  };
  for (let y = 0; y < PH - 1; y++) for (let x = 0; x < PW - 1; x++) {
    const a = g[y * PW + x], b = g[y * PW + x + 1], c = g[(y + 1) * PW + x + 1], d = g[(y + 1) * PW + x];
    const idx = (a > T ? 8 : 0) | (b > T ? 4 : 0) | (c > T ? 2 : 0) | (d > T ? 1 : 0);
    if (idx === 0 || idx === 15) continue;
    const top = () => edge(x, y, false), bot = () => edge(x, y + 1, false);
    const left = () => edge(x, y, true), right = () => edge(x + 1, y, true);
    const centre = (a + b + c + d) / 4 > T;
    switch (idx) {
      case 1: case 14: link(left(), bot()); break;
      case 2: case 13: link(bot(), right()); break;
      case 3: case 12: link(left(), right()); break;
      case 4: case 11: link(top(), right()); break;
      case 6: case 9: link(top(), bot()); break;
      case 7: case 8: link(left(), top()); break;
      case 5:
        if (centre) { link(top(), left()); link(bot(), right()); }
        else { link(top(), right()); link(left(), bot()); }
        break;
      case 10:
        if (centre) { link(top(), right()); link(left(), bot()); }
        else { link(left(), top()); link(bot(), right()); }
        break;
    }
  }
  const seen = new Set();
  let d = "";
  for (const start of links.keys()) {
    if (seen.has(start)) continue;
    let prev = -1, cur = start;
    const ring = [];
    while (!seen.has(cur)) {
      seen.add(cur);
      ring.push(pts.get(cur));
      const [n1, n2] = links.get(cur);
      const next = n1 !== prev ? n1 : n2;
      prev = cur;
      cur = next;
    }
    if (ring.length < 3) continue;
    d += ringPath(simplify(ring));
  }
  return d;
}

// Ramer-Douglas-Peucker on a closed ring: split it at the vertex farthest
// from the first, then simplify both halves to within --simplify cells.
function simplify(ring) {
  if (SIMPLIFY <= 0) return ring;
  const rdp = (pts) => {
    const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
    let worst = 0, at = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const dist = Math.abs(dy * (pts[i][0] - ax) - dx * (pts[i][1] - ay)) / len;
      if (dist > worst) { worst = dist; at = i; }
    }
    if (worst <= SIMPLIFY) return [pts[0], pts[pts.length - 1]];
    return [...rdp(pts.slice(0, at + 1)).slice(0, -1), ...rdp(pts.slice(at))];
  };
  let far = 0, worst = 0;
  for (let i = 1; i < ring.length; i++) {
    const dist = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]);
    if (dist > worst) { worst = dist; far = i; }
  }
  return [...rdp(ring.slice(0, far + 1)).slice(0, -1), ...rdp([...ring.slice(far), ring[0]]).slice(0, -1)];
}

// Relative path commands with one decimal; each step is rounded against
// the rounded position so the error doesn't build up along the ring.
function ringPath(ring) {
  const r = (n) => Math.round(n * 10) / 10;
  let [px, py] = ring[0].map(r);
  let d = `M${px} ${py}`;
  for (let i = 1; i < ring.length; i++) {
    const x = r(ring[i][0]), y = r(ring[i][1]);
    d += `l${r(x - px)} ${r(y - py)}`;
    px = x; py = y;
  }
  return d + "z";
}

// SVG path data for the glyphs, written from the raw commands: opentype.js's
// own toPathData() optimizes the path and garbles some glyphs (the s of
// "projects" in Atkinson Hyperlegible Next).
function glyphPathData(p) {
  const r = (n) => Math.round(n * 10) / 10;
  return p.commands.map((c) => {
    switch (c.type) {
      case "M": case "L": return `${c.type}${r(c.x)} ${r(c.y)}`;
      case "Q": return `Q${r(c.x1)} ${r(c.y1)} ${r(c.x)} ${r(c.y)}`;
      case "C": return `C${r(c.x1)} ${r(c.y1)} ${r(c.x2)} ${r(c.y2)} ${r(c.x)} ${r(c.y)}`;
      default: return "Z";
    }
  }).join("");
}

const outlineD = opt.outline ? glyphPathData(glyphs) : "";
function svgBody(field) {
  let body = `<path fill="#000" fill-rule="evenodd" d="${contours(field)}"/>`;
  if (outlineD) body += `<path fill="none" stroke="#000" stroke-width="${opt["outline-width"]}" stroke-linejoin="round" d="${outlineD}"/>`;
  return body;
}

// Grayscale PNG: black ink on white, antialiased around the threshold.
const CRC = new Int32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crc32(b) {
  let c = -1;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(field) {
  const raw = Buffer.alloc((W + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W + 1)] = 0;
    for (let x = 0; x < W; x++) {
      const s = Math.min(1, Math.max(0, (field[y * W + x] - (T - 0.04)) / 0.08));
      raw[y * (W + 1) + 1 + x] = Math.round(255 * (1 - s * s * (3 - 2 * s)));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(out, { recursive: true });
const viewBox = `0 0 ${W} ${H}`;
const id = opt.text.replace(/[^\w-]+/g, "-");
const symbols = [];
const files = [];
fields.forEach((field, i) => {
  const name = String(i).padStart(3, "0");
  const body = svgBody(field);
  writeFileSync(path.join(out, `${name}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${W}" height="${H}">${body}</svg>\n`);
  writeFileSync(path.join(out, `${name}.png`), png(field));
  symbols.push(`<symbol id="rd-${id}-${name}" viewBox="${viewBox}">${body}</symbol>`);
  files.push(name);
});
writeFileSync(path.join(out, "sprite.svg"), `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join("\n")}\n</svg>\n`);
// The plain text in the frames' viewBox, so a page can swap it for the
// animation without the letters moving.
writeFileSync(path.join(out, "text.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${W}" height="${H}"><path fill="#000" d="${glyphPathData(glyphs)}"/></svg>\n`);
writeFileSync(path.join(out, "frames.json"), JSON.stringify({
  text: opt.text, font: opt.font, preset: opt.f || opt.k ? "custom" : opt.preset, f: F_IN, k: K_IN,
  loop: opt.loop, width: W, height: H, viewBox,
  // Font size and padding in cells: the letters' box is the frame less
  // `pad` on every side.
  size: SIZE, pad,
  frames: files.map((name) => ({ id: `rd-${id}-${name}`, svg: `${name}.svg`, png: `${name}.png` })),
}, null, 2) + "\n");

if (opt.gif) {
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error", "-framerate", opt.fps, "-i", path.join(out, "%03d.png"),
    "-vf", "split[a][b];[a]palettegen[p];[b][p]paletteuse", "-loop", "0", path.join(out, "preview.gif"),
  ], { stdio: "inherit" });
}

console.log(`${out}: ${fields.length} frames, ${W}x${H} cells, ${opt.f || opt.k ? "custom" : opt.preset} (f=${F_IN}, k=${K_IN}), ${opt.loop} loop`);
console.log(`  motion ${(100 * motion).toFixed(1)}% of the ink per frame, seam ${(100 * seam).toFixed(1)}%`);
if (motion < 0.005) console.log("  the pattern has settled and barely moves: try waves or mitosis, a larger --wobble, or a shorter --warmup");
