/*
 * Meadow (WebGPU): a valley of grass in the wind.
 *
 *  1. The land    : a height map made on the GPU at start-up (hills, a lake, a rim of foothills),
 *                   drawn as nested sheets of triangles round the eye. Far mountains and the
 *                   clouds are painted into a picture of the whole sky.
 *  2. The grass   : every blade is made afresh each frame in a compute pass (where it stands is a
 *                   hash of its cell, so it is the same blade every frame), thinned with distance,
 *                   culled, and drawn as a curved ribbon.
 *  3. The wind    : moving air on a grid that follows the eye. Gusts are packets carried by the
 *                   mean wind; the grass is a damped spring driven by the air above it.
 *  4. The walker  : a rigged figure with a cloak of real cloth. Where he walks the grass is
 *                   pushed aside and stays down for a while.
 *
 * Same house rules as hybrid.js: one file, WGSL in template strings, no libraries, no build step.
 */
window.createMeadow = async (opts) => {
  'use strict';
  const bootT0 = performance.now();
  const $ = () => null;                                   // (the page it came from had menus and a status line)
  const addEventListener = () => {}, requestAnimationFrame = () => 0;      // the cabin world drives it: no input, no loop of its own
  const errors = [];
  const fail = (msg) => { errors.push(String(msg)); if (errors.length < 4) console.warn('[meadow] ' + msg); if (opts.onFail) opts.onFail(String(msg)); };
  const breathe = opts.breathe || (() => Promise.resolve());      // lets the page draw between long pieces of work
  if (!navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return null;
  const hasTS = adapter.features.has('timestamp-query');
  const device = await adapter.requestDevice({
    requiredFeatures: hasTS ? ['timestamp-query'] : [],
    requiredLimits: {
      maxStorageBufferBindingSize: Math.min(adapter.limits.maxStorageBufferBindingSize, 1 << 30),
      maxBufferSize: Math.min(adapter.limits.maxBufferSize, 1 << 30),
      maxSampledTexturesPerShaderStage: Math.min(adapter.limits.maxSampledTexturesPerShaderStage, 32),
    },
  });
  device.lost.then((i) => { if (i.reason !== 'destroyed') fail('GPU device lost: ' + i.message); });
  const gpuErrors = [];
  device.addEventListener('uncapturederror', (e) => {
    if (gpuErrors.length < 8) { gpuErrors.push(e.error.message); fail('GPU error:\n' + gpuErrors.join('\n\n')); }
  });
  const shaderErrors = [];
  function shader(code, label) {
    const m = device.createShaderModule({ code, label });
    m.getCompilationInfo().then((info) => {
      for (const msg of info.messages) {
        if (msg.type !== 'error') continue;
        const line = code.split('\n')[msg.lineNum - 1] || '';
        shaderErrors.push(`[${label}] line ${msg.lineNum}: ${msg.message}\n    ${line.trim()}`);
      }
      if (shaderErrors.length) fail('Shader errors:\n' + shaderErrors.join('\n'));
    });
    return m;
  }
  const BU = GPUBufferUsage, TU = GPUTextureUsage, SS = GPUShaderStage;
  const ALLST = SS.VERTEX | SS.FRAGMENT | SS.COMPUTE;

  // ------------------------------------------------------------------ configuration
  const params = new URLSearchParams(opts.query || '');
  const num = (k, d) => (params.has(k) && isFinite(+params.get(k)) ? +params.get(k) : d);
  const QUAL = {
    fast:     { cell: 0.044, N: 544, msaa: 4, pano: [2048, 512],  shadow: 1024 },
    balanced: { cell: 0.032, N: 720, msaa: 4, pano: [4096, 1024], shadow: 2048 },
    high:     { cell: 0.026, N: 880, msaa: 4, pano: [4096, 1024], shadow: 2048 },
  };
  const qname = QUAL[params.get('q')] ? params.get('q') : 'balanced';
  const cfg = QUAL[qname];
  if ($('quality')) { $('quality').value = qname; $('quality').onchange = (e) => { const p = new URLSearchParams(location.search); p.set('q', e.target.value); location.search = '?' + p; }; }
  const MSAA = num('msaa', cfg.msaa);
  const HDR = 'rgba16float', DEPTH = 'depth32float';

  // the land: a square of HM_N x HM_N heights, HM_CELL metres apart, centred on the origin
  const HM_N = 2048, HM_CELL = 4, HM_MIN = -HM_N * HM_CELL / 2;
  const YW = 20;                                    // level of the lake (m)
  const VISTA = 0.30;                               // the way the valley opens from the start (radians, in xz)
  const VDIR = [Math.cos(VISTA), Math.sin(VISTA)];
  const LAKE_C = [VDIR[0] * 440 + VDIR[1] * 30, VDIR[1] * 440 - VDIR[0] * 30];
  const HILL = [0, 0];
  // ---- the cabin world's place in the valley: metres along the vista and across it. Its x runs across, its z down the
  // valley (the front door looks at the lake); behind it, past z = -30, are its own cliff, beach and sea.
  const CAB_U = -46, CAB_W = 14, CAB = [VDIR[0] * CAB_U - VDIR[1] * CAB_W, VDIR[1] * CAB_U + VDIR[0] * CAB_W], CAB_X = [VDIR[1], -VDIR[0]], CAB_Z = [VDIR[0], VDIR[1]];
  const CLIFF_Z = -30, SEA_X = 600;
  const toCab = (x, z) => { const a = x - CAB[0], b = z - CAB[1]; return [a * CAB_X[0] + b * CAB_X[1], a * CAB_Z[0] + b * CAB_Z[1]]; };
  const fromCab = (X, Z) => [CAB[0] + CAB_X[0] * X + CAB_Z[0] * Z, CAB[1] + CAB_X[1] * X + CAB_Z[1] * Z];
  // the cabin world's own small hills (its terrainHeight), kept round the cabin and eased out into the valley
  function yardAdd(x, z) {
    const [X, Z] = toCab(x, z), r = Math.hypot(X, Z); if (r > 70) return 0;
    const ss = (a, b, v) => { const t = Math.max(0, Math.min(1, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
    let f = ss(11, 25, r); if (Z < 6) f = Math.min(f, ss(0, 5, Math.abs(Z - CLIFF_Z)));
    return (Math.sin(X * 0.07 + Z * 0.05) * 0.85 + Math.cos(X * 0.13 - Z * 0.10) * 0.50 + Math.sin(X * 0.27 + Z * 0.22) * 0.22) * 1.2 * f * (1 - ss(35, 70, r));
  }

  // the snow as it lies: a picture of the valley out to SL_HALF metres from the cabin and a finer one of the yard, SLAND pixels a side
  const SLAND = 1024, SL_HALF = 800, SY_HALF = 40;
  const WDIR = [Math.cos(VISTA + 2.25), Math.sin(VISTA + 2.25)];      // the way the wind blows, on the whole

  // ------------------------------------------------------------------ small maths
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const lerp = (a, b, t) => a + (b - a) * t;
  const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const v3 = {
    add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
    scale: (a, s) => [a[0] * s, a[1] * s, a[2] * s], dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
    cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
    len: (a) => Math.hypot(a[0], a[1], a[2]), norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
    lerp: (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
  };
  function mul4(a, b) {      // column-major: a * b
    const o = new Float32Array(16);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k]; o[i * 4 + j] = s; }
    return o;
  }
  // a seeded random number source for everything laid out once at start-up
  function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  // ------------------------------------------------------------------ the numbers every shader shares
  // (all vec4f or mat4x4f, so where each one sits is plain to see)
  const UDEF = [
    ['viewProj', 'm'], ['shadowVP', 'm'], ['shadowVP2', 'm'],
    ['camPos', 'v'],     // eye; w: time (s)
    ['camRight', 'v'],   // w: tan(fov/2)
    ['camUp', 'v'],      // w: aspect
    ['camFwd', 'v'],     // w: near
    ['res', 'v'],        // width, height, focal length in pixels, dt
    ['sunDir', 'v'],     // direction to the light that is up (sun, or moon at night); w: how far into the night 0..1
    ['sunCol', 'v'],     // its colour; w: its strength (1 = clear noon)
    ['ambCol', 'v'],     // light from the sky as a whole; w: exposure
    ['skyZen', 'v'], ['skyHor', 'v'],
    ['skyGlow', 'v'],    // glow round a low sun; w: its strength
    ['sunDisc', 'v'],    // colour of the sun's disc
    ['sunPos', 'v'],     // where the sun itself is (may be below the horizon)
    ['moonDir', 'v'],    // w: how bright the moon shows
    ['wind', 'v'],       // mean wind x, z (m/s); its speed; gustiness 0..1
    ['windF', 'v'],      // fine wind grid: cell (m), cells per side, first cell x, z
    ['windC', 'v'],      // coarse wind grid: the same
    ['inter', 'v'],      // trample grid: cell (m), cells per side, first cell x, z
    ['player', 'v'],     // the walker's feet; w: 1 if he is there
    ['playerV', 'v'],    // his velocity; w: his speed
    ['water', 'v'],      // level of the lake; ripple grid cell (m); first cell x, z
    ['wx', 'v'],         // cloud cover 0..1, high cloud, haze, cloud threshold
    ['wx2', 'v'],        // cloud drift x, z (m); cloud clock; blend between the two sky pictures
    ['wx3', 'v'],        // rain 0..1; how tall heaps may grow 0..1; lightning 0..1; thin high cloud 0..1
    ['wx4', 'v'],        // how wet the land is 0..1; how dark the clouds' bases 0..1; where the lightning is (rad); -
    ['lamp', 'v'],       // the walker's lantern: where it is; w: how bright (0 when it is put away)
    ['lampUp', 'v'],     // which way it hangs from his hand (its own up); w: how far out it is 0..1 (its size as it is drawn)
    ['lampN', 'v'],      // what stands in the lantern's light: how many parts of his body (lcap), how many trunks and bushes (ltr); 1 while it casts shadows; -
    ['lcap', 'a16'],     // his body as rounded rods: two rows each (one end and its thickness; the other end)
    ['ltr', 'a12'],      // the trunks and bushes near him as upright posts: x, z, thickness, how high (y)
    ['grass', 'v'],      // finest cell (m), cells per side of a level, blade height scale, blade width (m)
    ['lod', 'v'],        // radius of the finest level (m), end of high detail, end of middle detail, levels
    ['misc', 'v'],       // debug mode, frame number, painted finish 0..1, -
    ['fr0', 'v'], ['fr1', 'v'], ['fr2', 'v'], ['fr3', 'v'],   // the four side planes of what the eye sees
    ['tune', 'v'],       // glow strength, test dials
    ['air', 'v'],        // how far the air has travelled since the start (x, z, m); how white the trees, the grass and the far hills are 0..1; how wintry the grass and the leaves are 0..1
    ['snowA', 'v'],      // the snow: how much of it has fallen 0..1; metres melted since the thaw began; how full of water it is 0..1; metres fallen in all
    ['snowB', 'v'],      // how hard it is snowing 0..1; how hard the wind lifts snow 0..1; how hard it blows just now 0..1; how far it has blown (m)
    ['clip', 'v'],       // the snow's own surface: the middle of its sheets (x, z); the finest one drawn; how far the last reaches (m; 0: there is none)
    ['snowC0', 'v'], ['snowC1', 'v'], ['snowC2', 'v'], ['snowC3', 'v'],      // the middle of each scale of the snow map (x, z); its half width; -
    ['yardN', 'v'],      // how many things stand in the cabin's yard; -; -; -
    ['lightsN', 'v'],    // the lamps and fires of the cabin world: how many; the middle of them (x, z) and how far off any of them reaches
    ['lights', 'a24'],   // each: where, how far it reaches; its colour, how fast it fades; which way it points and how wide (-2: all round)
    ['yard', 'a64'],     // each as a turned box where no grass grows: x, z, half sizes; then cos, sin of its turn, how round, how wide the edge
  ];
  const UOFF = {}; let UN = 0;
  for (const [n, t] of UDEF) { UOFF[n] = UN; UN += t === 'm' ? 16 : t[0] === 'a' ? 4 * +t.slice(1) : 4; }      // ('a12': a row of twelve vec4s)
  const UF = new Float32Array(UN);
  const uset = (n, a) => UF.set(a, UOFF[n]);
  const globalsUBO = device.createBuffer({ size: UN * 4, usage: BU.UNIFORM | BU.COPY_DST });
  const UWGSL = 'struct Globals {\n' + UDEF.map(([n, t]) => `  ${n}: ${t === 'm' ? 'mat4x4f' : t[0] === 'a' ? 'array<vec4f, ' + t.slice(1) + '>' : 'vec4f'},`).join('\n') + '\n};';
  const f1 = (x) => (Number.isInteger(x) ? x.toFixed(1) : String(x));      // a number as WGSL writes a float

  // ------------------------------------------------------------------ WGSL every pass shares
  const NOISE = /* wgsl */`
    const PI = 3.14159265;
    fn sat(x: f32) -> f32 { return clamp(x, 0.0, 1.0); }
    fn hash21(p: vec2f) -> f32 { var q = fract(vec3f(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
    fn hash22(p: vec2f) -> vec2f { var q = fract(vec3f(p.xyx) * vec3f(0.1031, 0.1030, 0.0973)); q += dot(q, q.yzx + 33.33); return fract((q.xx + q.yz) * q.zy); }
    fn hash33(p: vec3f) -> vec3f { var q = fract(p * vec3f(0.1031, 0.1030, 0.0973)); q += dot(q, q.yxz + 33.33); return fract((q.xxy + q.yxx) * q.zyx); }
    fn vnoise(p: vec2f) -> f32 {
      let i = floor(p); var f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash21(i), hash21(i + vec2f(1.0, 0.0)), f.x), mix(hash21(i + vec2f(0.0, 1.0)), hash21(i + vec2f(1.0, 1.0)), f.x), f.y);
    }
    fn fbm(p0: vec2f, oct: i32) -> f32 {
      var p = p0; var a = 0.5; var s = 0.0; var n = 0.0;
      for (var i = 0; i < oct; i++) { s += a * vnoise(p); n += a; p = mat2x2f(1.6, 1.2, -1.2, 1.6) * p + vec2f(3.7, 1.9); a *= 0.5; }
      return s / n;
    }
    fn pcg(v: u32) -> u32 { let s = v * 747796405u + 2891336453u; let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
    fn u01(h: u32) -> f32 { return f32(h >> 8u) * (1.0 / 16777216.0); }
  `;
  // where the land's features are: the lake, the footpath. Used when the height map is made and by
  // everything that needs to know what grows where.
  const LAND = /* wgsl */`
    const YW = ${f1(YW)};
    const LAKE_C = vec2f(${LAKE_C[0].toFixed(2)}, ${LAKE_C[1].toFixed(2)});
    const VDIR = vec2f(${VDIR[0].toFixed(5)}, ${VDIR[1].toFixed(5)});
    // ---- the cabin world: where it stands, and a place as it counts it (x across, z down the valley)
    const CAB = vec2f(${CAB[0].toFixed(4)}, ${CAB[1].toFixed(4)}); const CABX = vec2f(${CAB_X[0].toFixed(7)}, ${CAB_X[1].toFixed(7)}); const CABZ = vec2f(${CAB_Z[0].toFixed(7)}, ${CAB_Z[1].toFixed(7)});
    fn cabLocal(p: vec2f) -> vec2f { let q = p - CAB; return vec2f(dot(q, CABX), dot(q, CABZ)); }
    // its own small hills, kept round the cabin and eased out into the valley
    fn yardAdd(p: vec2f) -> f32 {
      let l = cabLocal(p); let r = length(l);
      if (r > 70.0) { return 0.0; }
      var f = smoothstep(11.0, 25.0, r);
      if (l.y < 6.0) { f = min(f, smoothstep(0.0, 5.0, abs(l.y + 30.0))); }
      return (sin(l.x * 0.07 + l.y * 0.05) * 0.85 + cos(l.x * 0.13 - l.y * 0.10) * 0.50 + sin(l.x * 0.27 + l.y * 0.22) * 0.22) * 1.2 * f * (1.0 - smoothstep(35.0, 70.0, r));
    }
    // metres to the shore of the lake, below zero in it (roughly: it is a bent oval)
    fn lakeSD(p: vec2f) -> f32 {
      let q = p - LAKE_C;
      let r = vec2f(q.x * 0.8776 + q.y * 0.4794, -q.x * 0.4794 + q.y * 0.8776);
      let e = length(r / vec2f(235.0, 150.0));
      var d = (e - 1.0) * 170.0;
      d += (fbm(p / 120.0 + vec2f(2.0, 8.0), 3) - 0.5) * 110.0;
      return d;
    }
    // the footpath from the hill down to the water: 1 on it, 0 off it
    fn pathMask(p: vec2f) -> f32 {
      let u = dot(p, VDIR); let w = dot(p, vec2f(-VDIR.y, VDIR.x));
      let w0 = mix(8.28, 24.0 * sin(u / 78.0 + 0.6) + 9.0 * sin(u / 31.0) - 6.0, smoothstep(-35.0, 20.0, u));
      let wk = mix(0.45, 1.0, smoothstep(-36.0, 70.0, u));      // (a narrow trail where it sets out, from the last stepping stone)
      let wd = (0.55 + 0.25 * vnoise(vec2f(u * 0.11, 3.0))) * wk;
      let m = 1.0 - smoothstep(wd, wd + 1.1 * wk, abs(w - w0) + (vnoise(p * 0.9) - 0.5) * 0.5 * wk);
      return m * smoothstep(-36.6, -33.0, u) * (1.0 - smoothstep(330.0, 350.0, u));
    }
  `;

  // ------------------------------------------------------------------ the land, made on the GPU
  const FST = /* wgsl */`
    @vertex fn vsFull(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
    }
  `;
  const genHWGSL = /* wgsl */`
    ${NOISE}
    ${LAND}
    ${FST}
    // level round the cabin and along the top of its cliff, the valley beyond, and under the sea on the far side
    fn terrainH(p: vec2f) -> f32 {
      let l = cabLocal(p); let h0 = terrainH0(CAB);
      let k = smoothstep(16.0, 38.0, length(l + vec2f(0.0, 3.0))) * smoothstep(-27.0, 3.0 + 0.35 * abs(l.x), l.y);
      return mix(h0 - 0.05 + (terrainH0(p) - h0) * k, h0 - 26.0, 1.0 - smoothstep(-84.0, -36.0, l.y));
    }
    fn terrainH0(p: vec2f) -> f32 {
      let dl = length(p - LAKE_C);
      let r = length(p);
      // the broad shape: a bowl round the lake, the hill the walk starts on, a rim of foothills
      var m = 22.0 + 60.0 * smoothstep(40.0, 1500.0, dl);
      // the spur the walk starts on: steep at the top, easing down to the water, so its whole slope is in view from above
      let u = dot(p, VDIR); let w = dot(p, vec2f(-VDIR.y, VDIR.x));
      let uu = u + 45.0;
      let along = select(exp(-(uu / 280.0) * (uu / 280.0)), exp(-uu / 205.0), uu > 0.0);
      let wide = 300.0 + 0.55 * max(u, 0.0);
      m += 44.0 * along * exp(-(w / wide) * (w / wide));
      let rim = smoothstep(1250.0, 3900.0, r);
      m += 520.0 * rim * rim * (0.40 + 1.2 * fbm(p / 1900.0 + vec2f(9.0, 4.0), 3));
      // rolling relief on top of it, gentler near the water and on the spur
      let amp = (0.25 + 0.75 * smoothstep(120.0, 1100.0, dl)) * (1.0 - 0.75 * along * exp(-(w / 180.0) * (w / 180.0)));
      var d = (fbm(p / 1000.0 + vec2f(3.1, 7.7), 4) - 0.5) * 125.0 * amp;
      d += (fbm(p / 300.0 + vec2f(11.0, 2.0), 4) - 0.5) * 42.0 * amp;
      d += (fbm(p / 85.0 + vec2f(5.0, 9.0), 3) - 0.5) * 8.0 * (0.4 + 0.6 * amp);
      d += (vnoise(p / 21.0 + vec2f(4.0, 1.0)) - 0.5) * 1.3;
      var h = m + d;
      // the lake: a gentle bank down to the water, a bed that deepens away from the shore
      let ds = lakeSD(p);
      let bank = YW + 0.030 * max(ds, 0.0) + 0.0005 * max(ds, 0.0) * max(ds, 0.0) + max(0.085 * min(ds, 0.0), -4.2 - 0.6 * vnoise(p / 30.0));
      h = mix(h, bank, 1.0 - smoothstep(0.0, 170.0, ds));
      return h;
    }
    @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let p = vec2f(${f1(HM_MIN)}) + fc.xy * ${f1(HM_CELL)};
      return vec4f(terrainH(p), 0.0, 0.0, 1.0);
    }
  `;
  const genNWGSL = /* wgsl */`
    ${NOISE}
    ${LAND}
    ${FST}
    @group(0) @binding(0) var heightTex: texture_2d<f32>;
    fn H(i: vec2i) -> f32 { return textureLoad(heightTex, clamp(i, vec2i(0), vec2i(${HM_N - 1})), 0).x + yardAdd(vec2f(${f1(HM_MIN)}) + (vec2f(i) + 0.5) * ${f1(HM_CELL)}); }
    struct Out { @location(0) nrm: vec4f, @location(1) field: vec4f };
    @fragment fn fs(@builtin(position) fc: vec4f) -> Out {
      let i = vec2i(fc.xy);
      let p = vec2f(${f1(HM_MIN)}) + fc.xy * ${f1(HM_CELL)};
      let hc = H(i);
      let n = normalize(vec3f(H(i - vec2i(1, 0)) - H(i + vec2i(1, 0)), ${f1(2 * HM_CELL)}, H(i - vec2i(0, 1)) - H(i + vec2i(0, 1))));
      // how much a place stands proud of the land round it (0.5: level; more: a crest; less: a hollow), over about 60 m
      let k = 8;
      let lap = (H(i - vec2i(k, 0)) + H(i + vec2i(k, 0)) + H(i - vec2i(0, k)) + H(i + vec2i(0, k)) - 4.0 * hc) / ${f1((8 * HM_CELL) * (8 * HM_CELL))};
      let proud = clamp(0.5 - lap * 55.0, 0.0, 1.0);
      var o: Out;
      o.nrm = vec4f(n, proud);
      // what grows where
      let steep = 1.0 - n.y;
      let dh = length(p);
      var forest = smoothstep(0.545, 0.575, fbm(p / 310.0 + vec2f(1.7, 9.2), 4) + 0.07 * smoothstep(700.0, 1800.0, dh) - 0.03 + 0.05 * (vnoise(p / 37.0) - 0.5));
      forest *= smoothstep(300.0, 430.0, dh) * smoothstep(40.0, 90.0, lakeSD(p)) * (1.0 - smoothstep(0.16, 0.30, steep)) * smoothstep(YW + 1.5, YW + 6.0, hc);
      forest *= 1.0 - smoothstep(330.0, 520.0, hc);                    // the tree line
      let cl = cabLocal(p);
      forest *= step(-24.0, cl.y) * smoothstep(34.0, 60.0, length(cl));
      let rock = smoothstep(0.20, 0.36, steep + 0.06 * (vnoise(p / 14.0) - 0.5)) * smoothstep(-34.0, -20.0, cl.y);
      let dry = fbm(p / 420.0 + vec2f(6.0, 1.0), 3);
      let flowers = smoothstep(0.44, 0.60, fbm(p / 75.0 + vec2f(8.0, 3.0), 3));
      o.field = vec4f(forest, rock, dry, flowers);
      return o;
    }
  `;
  const heightTex = device.createTexture({ size: [HM_N, HM_N], format: 'r32float', usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING | TU.COPY_SRC });
  const nrmTex = device.createTexture({ size: [HM_N, HM_N], format: HDR, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
  const fieldTex = device.createTexture({ size: [HM_N, HM_N], format: 'rgba8unorm', usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING | TU.COPY_SRC });
  const HMAP = new Float32Array(HM_N * HM_N), FIELD = new Uint8Array(HM_N * HM_N * 4);
  {
    const mH = shader(genHWGSL, 'genH'), mN = shader(genNWGSL, 'genN');
    const pH = device.createRenderPipeline({ layout: 'auto', vertex: { module: mH, entryPoint: 'vsFull' }, fragment: { module: mH, entryPoint: 'fs', targets: [{ format: 'r32float' }] } });
    const pN = device.createRenderPipeline({ layout: 'auto', vertex: { module: mN, entryPoint: 'vsFull' }, fragment: { module: mN, entryPoint: 'fs', targets: [{ format: HDR }, { format: 'rgba8unorm' }] } });
    const enc = device.createCommandEncoder();
    let p = enc.beginRenderPass({ colorAttachments: [{ view: heightTex.createView(), loadOp: 'clear', storeOp: 'store' }] });
    p.setPipeline(pH); p.draw(3); p.end();
    p = enc.beginRenderPass({ colorAttachments: [{ view: nrmTex.createView(), loadOp: 'clear', storeOp: 'store' }, { view: fieldTex.createView(), loadOp: 'clear', storeOp: 'store' }] });
    p.setPipeline(pN); p.setBindGroup(0, device.createBindGroup({ layout: pN.getBindGroupLayout(0), entries: [{ binding: 0, resource: heightTex.createView() }] })); p.draw(3); p.end();
    const rbH = device.createBuffer({ size: HM_N * HM_N * 4, usage: BU.COPY_DST | BU.MAP_READ });
    const rbF = device.createBuffer({ size: HM_N * HM_N * 4, usage: BU.COPY_DST | BU.MAP_READ });
    enc.copyTextureToBuffer({ texture: heightTex }, { buffer: rbH, bytesPerRow: HM_N * 4 }, [HM_N, HM_N]);
    enc.copyTextureToBuffer({ texture: fieldTex }, { buffer: rbF, bytesPerRow: HM_N * 4 }, [HM_N, HM_N]);
    device.queue.submit([enc.finish()]);
    await Promise.all([rbH.mapAsync(GPUMapMode.READ), rbF.mapAsync(GPUMapMode.READ)]);
    HMAP.set(new Float32Array(rbH.getMappedRange())); FIELD.set(new Uint8Array(rbF.getMappedRange()));
    rbH.unmap(); rbF.unmap(); rbH.destroy(); rbF.destroy();
  }
  // the same height the shaders read (hAt), for the walker and the camera
  function heightAt(x, z) {
    const gx = (x - HM_MIN) / HM_CELL - 0.5, gz = (z - HM_MIN) / HM_CELL - 0.5;
    const fx = Math.floor(gx), fz = Math.floor(gz), tx = gx - fx, tz = gz - fz;
    const i0 = clamp(fx, 0, HM_N - 1), i1 = clamp(fx + 1, 0, HM_N - 1), j0 = clamp(fz, 0, HM_N - 1), j1 = clamp(fz + 1, 0, HM_N - 1);
    const a = HMAP[j0 * HM_N + i0], b = HMAP[j0 * HM_N + i1], c = HMAP[j1 * HM_N + i0], d = HMAP[j1 * HM_N + i1];
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz + yardAdd(x, z);
  }
  const CAB_Y = heightAt(CAB[0], CAB[1]) - yardAdd(CAB[0], CAB[1]) + 0.05;      // the level of the cabin's floor
  function normalAt(x, z) {
    const e = 2; return v3.norm([heightAt(x - e, z) - heightAt(x + e, z), 2 * e, heightAt(x, z - e) - heightAt(x, z + e)]);
  }
  function fieldAt(x, z) {
    const i = clamp(Math.floor((x - HM_MIN) / HM_CELL), 0, HM_N - 1), j = clamp(Math.floor((z - HM_MIN) / HM_CELL), 0, HM_N - 1), o = (j * HM_N + i) * 4;
    return [FIELD[o] / 255, FIELD[o + 1] / 255, FIELD[o + 2] / 255, FIELD[o + 3] / 255];
  }

  // ------------------------------------------------------------------ small pictures of noise
  // a tiling picture of smooth noise, four different ones in its four channels, with smaller copies
  const NZ = 256;
  const noiseTex = device.createTexture({ size: [NZ, NZ], format: 'rgba8unorm', mipLevelCount: 9, usage: TU.TEXTURE_BINDING | TU.COPY_DST });
  function tileFbm(size, period, oct, seed) {
    const out = new Float32Array(size * size), R = rng(seed);
    let amp = 0.5, tot = 0, per = period;
    for (let o = 0; o < oct; o++) {
      const lat = new Float32Array(per * per); for (let i = 0; i < lat.length; i++) lat[i] = R();
      for (let y = 0; y < size; y++) {
        const gy = y / size * per, y0 = Math.floor(gy), ty = gy - y0, sy = ty * ty * (3 - 2 * ty), ya = (y0 % per) * per, yb = ((y0 + 1) % per) * per;
        for (let x = 0; x < size; x++) {
          const gx = x / size * per, x0 = Math.floor(gx), tx = gx - x0, sx = tx * tx * (3 - 2 * tx), xa = x0 % per, xb = (x0 + 1) % per;
          out[y * size + x] += amp * ((lat[ya + xa] * (1 - sx) + lat[ya + xb] * sx) * (1 - sy) + (lat[yb + xa] * (1 - sx) + lat[yb + xb] * sx) * sy);
        }
      }
      tot += amp; amp *= 0.5; per *= 2;
    }
    for (let i = 0; i < out.length; i++) out[i] /= tot;
    return out;
  }
  {
    const ch = [tileFbm(NZ, 8, 4, 11), tileFbm(NZ, 16, 3, 23), tileFbm(NZ, 4, 5, 37), tileFbm(NZ, 32, 2, 51)];
    let size = NZ, data = new Uint8Array(NZ * NZ * 4);
    for (let i = 0; i < NZ * NZ; i++) for (let c = 0; c < 4; c++) data[i * 4 + c] = clamp(Math.round(((ch[c][i] - 0.5) * 1.9 + 0.5) * 255), 0, 255);
    for (let m = 0; size >= 1; m++) {
      device.queue.writeTexture({ texture: noiseTex, mipLevel: m }, data, { bytesPerRow: size * 4 }, [size, size]);
      if (size === 1) break;
      const h = size >> 1, nd = new Uint8Array(h * h * 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < h; x++) for (let c = 0; c < 4; c++)
        nd[(y * h + x) * 4 + c] = (data[((2 * y) * size + 2 * x) * 4 + c] + data[((2 * y) * size + 2 * x + 1) * 4 + c] + data[((2 * y + 1) * size + 2 * x) * 4 + c] + data[((2 * y + 1) * size + 2 * x + 1) * 4 + c] + 2) >> 2;
      data = nd; size = h;
    }
  }
  // where the clouds are: a tiling map, COV_TILE metres across. High values are where cloud heaps up.
  const COV_N = 512, COV_TILE = 61440;
  const COV_MIPS = 5;
  const covTex = device.createTexture({ size: [COV_N, COV_N], format: 'rgba8unorm', mipLevelCount: COV_MIPS, usage: TU.TEXTURE_BINDING | TU.COPY_DST });
  {
    const a = tileFbm(COV_N, 9, 4, 71), b = tileFbm(COV_N, 22, 3, 83), c = tileFbm(COV_N, 4, 3, 97);
    const fa = new Float32Array(COV_N * COV_N), fc = new Float32Array(COV_N * COV_N), fo = new Float32Array(COV_N * COV_N);
    for (let i = 0; i < COV_N * COV_N; i++) { fa[i] = (a[i] - 0.5) * 2.3 + 0.5; fc[i] = (c[i] - 0.5) * 2.4 + 0.5; }
    // the valley itself starts under open sky: less cloud within a few kilometres of it
    {
      const tex = COV_TILE / COV_N, n = Math.ceil(22000 / tex);
      for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) {
        const d2 = (i * i + j * j) * tex * tex / (7500 * 7500), o = (((j % COV_N) + COV_N) % COV_N) * COV_N + (((i % COV_N) + COV_N) % COV_N);
        fo[o] += 0.42 * Math.exp(-d2);
        // and none between the valley and the mountains where it opens: the great heaps stand behind the range
        const r = Math.hypot(i, j) * tex, ca = (i * VDIR[0] + j * VDIR[1]) * tex / Math.max(r, 1);
        fo[o] += 0.6 * sstep(0.35, 0.72, ca) * (1 - sstep(17500, 21500, r));
      }
    }
    // the great heaps: where (km along the vista, km across it), how wide (km), how much, how tall
    const HEAPS = [[23, -10, 4.2, 0.75, 1.0], [25.5, 1.5, 4.4, 0.8, 1.0], [25, 13, 4.0, 0.8, 0.9], [38, -4, 7.0, 0.8, 0.8], [22, 31, 5.0, 0.6, 0.8], [9, -21, 4.2, 0.65, 0.85], [-19, -9, 5.5, 0.7, 0.9], [-12, 18, 4.0, 0.6, 0.6], [24, -27, 5.0, 0.7, 0.9], [42, 24, 7.0, 0.8, 1.0], [-30, 6, 6.0, 0.7, 0.9]];
    // and a few small clouds upwind of the valley, whose shadows will cross it
    { const wa = VISTA + 2.25, ux = -Math.cos(wa), uz = -Math.sin(wa), U2 = (d, o) => [(ux * d - uz * o) / 1000, (uz * d + ux * o) / 1000];
      const small = [[1500, 700, 0.42], [3300, -700, 0.50], [5200, 600, 0.55], [7400, -300, 0.5], [9800, 900, 0.6], [2400, -2100, 0.45], [6300, 2400, 0.5], [12500, -600, 0.55], [15500, 500, 0.5], [19000, -200, 0.6]];
      // and a scatter of them all round, so the open sky is not empty
      const Rr = rng(31337);
      for (let i = 0; i < 30; i++) { const a2 = Rr() * 6.283, rr = 2500 + 11500 * Math.sqrt(Rr()); small.push([Math.cos(a2) * rr, Math.sin(a2) * rr, 0.45 + 0.40 * Rr()]); }
      // (each is stamped whole: its own low mound in the map, no tall cloud near it, and a hole in the open sky kept over the valley)
      const tex = COV_TILE / COV_N;
      for (const [d, o, r] of small) {
        const [x, z] = U2(d, o); const cx = x * 1000 / tex, cz = z * 1000 / tex, rr = r * 2200 / tex, n = Math.ceil(rr * 2.2);      // (2026-11-16: 2200, was 1700)
        for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) {
          const tx = Math.floor(cx) + i, tz = Math.floor(cz) + j, d2 = ((tx + 0.5 - cx) ** 2 + (tz + 0.5 - cz) ** 2) / (rr * rr);
          const oo = (((tz % COV_N) + COV_N) % COV_N) * COV_N + (((tx % COV_N) + COV_N) % COV_N), g = Math.exp(-d2 * 2.0), w = Math.min(1, g * 2.6);
          // (only just over the threshold, so the puffy noise breaks it into a few billows and it is not a smooth pebble)
          fa[oo] = fa[oo] * (1 - w) + (0.50 + 0.27 * g) * w; fc[oo] = fc[oo] * (1 - w) + 0.18 * w; fo[oo] *= 1 - w;
        }
      } }
    for (const [u, w, rad, amt, tall] of HEAPS) {
      const x = (VDIR[0] * u - VDIR[1] * w) * 1000, z = (VDIR[1] * u + VDIR[0] * w) * 1000, tex = COV_TILE / COV_N;
      const cx = x / tex, cz = z / tex, rr = rad * 1000 / tex, n = Math.ceil(rr * 2.5);
      for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) {
        const tx = Math.floor(cx) + i, tz = Math.floor(cz) + j, d2 = ((tx + 0.5 - cx) ** 2 + (tz + 0.5 - cz) ** 2) / (rr * rr);
        const o = (((tz % COV_N) + COV_N) % COV_N) * COV_N + (((tx % COV_N) + COV_N) % COV_N), g = Math.exp(-d2 * 1.6);
        fa[o] = Math.max(fa[o], fa[o] * 0.35 + 0.62 + amt * g * 0.5) * g + fa[o] * (1 - g); fc[o] = fc[o] * (1 - g) + (0.22 + 0.78 * tall) * g;
      }
    }
    const data = new Uint8Array(COV_N * COV_N * 4);
    for (let i = 0; i < COV_N * COV_N; i++) {
      data[i * 4] = clamp(Math.round(fa[i] * 255), 0, 255);                             // the field of heaps
      data[i * 4 + 1] = clamp(Math.round(((b[i] - 0.5) * 2.0 + 0.5) * 255), 0, 255);    // finer breaks in it
      data[i * 4 + 2] = clamp(Math.round(fc[i] * 255), 0, 255);                         // where the tall ones stand
      data[i * 4 + 3] = clamp(Math.round(fo[i] * 255), 0, 255);                          // open sky kept over the valley on a fair day
    }
    device.queue.writeTexture({ texture: covTex }, data, { bytesPerRow: COV_N * 4 }, [COV_N, COV_N]);
    { let size = COV_N, dd = data;
      for (let m = 1; m < COV_MIPS; m++) {
        const h = size >> 1, nd = new Uint8Array(h * h * 4);
        for (let y = 0; y < h; y++) for (let x = 0; x < h; x++) for (let c = 0; c < 4; c++)
          nd[(y * h + x) * 4 + c] = (dd[((2 * y) * size + 2 * x) * 4 + c] + dd[((2 * y) * size + 2 * x + 1) * 4 + c] + dd[((2 * y + 1) * size + 2 * x) * 4 + c] + dd[((2 * y + 1) * size + 2 * x + 1) * 4 + c] + 2) >> 2;
        dd = nd; size = h;
        device.queue.writeTexture({ texture: covTex, mipLevel: m }, dd, { bytesPerRow: size * 4 }, [size, size]);
      } }
  }
  const sampRep = device.createSampler({ addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
  const sampClamp = device.createSampler({ addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear' });
  const sampPano = device.createSampler({ addressModeU: 'repeat', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear' });

  // group 0: what every pass may read
  const L0 = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: ALLST, buffer: { type: 'uniform' } },
    { binding: 1, visibility: ALLST, texture: { sampleType: 'unfilterable-float' } },
    { binding: 2, visibility: SS.FRAGMENT | SS.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 3, visibility: ALLST, texture: { sampleType: 'float' } },
    { binding: 4, visibility: ALLST, sampler: { type: 'filtering' } },
    { binding: 5, visibility: ALLST, sampler: { type: 'filtering' } },
    { binding: 6, visibility: ALLST, texture: { sampleType: 'float' } },
    { binding: 7, visibility: ALLST, texture: { sampleType: 'float' } },
    { binding: 8, visibility: SS.VERTEX | SS.COMPUTE, texture: { sampleType: 'float', viewDimension: '2d-array' } },
  ] });
  // (while there is no picture of how the snow lies: the same depth everywhere)
  const evenSnow = device.createTexture({ size: [1, 1, 2], format: 'rgba8unorm', usage: TU.TEXTURE_BINDING | TU.COPY_DST });
  device.queue.writeTexture({ texture: evenSnow }, new Uint8Array([72, 0, 255, 128]), { bytesPerRow: 4 }, [1, 1]);
  device.queue.writeTexture({ texture: evenSnow, origin: [0, 0, 1] }, new Uint8Array([255, 0, 0, 0]), { bytesPerRow: 4 }, [1, 1]);
  const mkBg0 = (ubo, lies) => device.createBindGroup({ layout: L0, entries: [
    { binding: 8, resource: lies }, { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: heightTex.createView() }, { binding: 2, resource: nrmTex.createView() },
    { binding: 3, resource: fieldTex.createView() }, { binding: 4, resource: sampRep }, { binding: 5, resource: sampClamp },
    { binding: 6, resource: noiseTex.createView() }, { binding: 7, resource: covTex.createView() },
  ] });
  let bg0 = mkBg0(globalsUBO, evenSnow.createView({ dimension: '2d-array' }));
  const G0 = /* wgsl */`
    ${UWGSL}
    @group(0) @binding(0) var<uniform> U: Globals;
    @group(0) @binding(1) var heightTex: texture_2d<f32>;
    @group(0) @binding(2) var nrmTex: texture_2d<f32>;
    @group(0) @binding(3) var fieldTex: texture_2d<f32>;
    @group(0) @binding(4) var sampRep: sampler;
    @group(0) @binding(5) var sampClamp: sampler;
    @group(0) @binding(6) var noiseTex: texture_2d<f32>;
    @group(0) @binding(7) var covTex: texture_2d<f32>;
    @group(0) @binding(8) var snowLand: texture_2d_array<f32>;
    const WDIR = vec2f(${WDIR[0].toFixed(5)}, ${WDIR[1].toFixed(5)});
    ${NOISE}
    ${LAND}
    const HM_MIN = ${f1(HM_MIN)}; const HM_CELL = ${f1(HM_CELL)}; const HM_N = ${HM_N};
    // the height of the land at p (the same reading the page's own heightAt makes)
    fn hAt(p: vec2f) -> f32 {
      let g = (p - HM_MIN) / HM_CELL - 0.5;
      let fl = floor(g); let f = g - fl; let i = vec2i(fl); let mx = vec2i(HM_N - 1);
      let a = textureLoad(heightTex, clamp(i, vec2i(0), mx), 0).x;
      let b = textureLoad(heightTex, clamp(i + vec2i(1, 0), vec2i(0), mx), 0).x;
      let c = textureLoad(heightTex, clamp(i + vec2i(0, 1), vec2i(0), mx), 0).x;
      let d = textureLoad(heightTex, clamp(i + vec2i(1, 1), vec2i(0), mx), 0).x;
      return mix(mix(a, b, f.x), mix(c, d, f.x), f.y) + yardAdd(p);
    }
    fn hmUV(p: vec2f) -> vec2f { return (p - HM_MIN) / (HM_CELL * f32(HM_N)); }
    // the land's normal (xyz) and how proud of its surroundings the place stands (w)
    fn nrmAt(p: vec2f) -> vec4f { let t = textureSampleLevel(nrmTex, sampClamp, hmUV(p), 0.0); return vec4f(normalize(t.xyz), t.w); }
    // forest, rock, dryness, flowers
    fn fieldAt(p: vec2f) -> vec4f { return textureSampleLevel(fieldTex, sampClamp, hmUV(p), 0.0); }
    fn nz(p: vec2f) -> vec4f { return textureSampleLevel(noiseTex, sampRep, p, 0.0); }
    fn nzl(p: vec2f, l: f32) -> vec4f { return textureSampleLevel(noiseTex, sampRep, p, l); }
    // the snow at p where nothing has touched it (see makeSnow): how deep it lies now (m); its wind crust 0..1; how fast it
    // melts there, 1 being level sunlit ground; how open to the wind 0..1
    fn snowField(p: vec2f) -> vec4f {
      if (U.snowA.x <= 0.0) { return vec4f(0.0, 0.0, 1.0, 0.5); }
      let l = cabLocal(p); let q = (p - CAB) / ${f1(2 * SL_HALF)} + 0.5;
      var t = textureSampleLevel(snowLand, sampClamp, q, 0, 0.0);
      t = mix(t, vec4f(0.28, 0.0, 0.7 + 0.6 * nz(p / 190.0).r, 0.5), smoothstep(0.46, 0.495, max(abs(q.x - 0.5), abs(q.y - 0.5))));      // (past the picture's edge)
      if (max(abs(l.x), abs(l.y)) < ${f1(SY_HALF)}) { t.x *= textureSampleLevel(snowLand, sampClamp, l / ${f1(2 * SY_HALF)} + 0.5, 1, 0.0).x; }
      t.x = max(t.x * U.snowA.x - U.snowA.y * t.z, 0.0);
      return t;
    }
    // how much of a place in the yard, counted from the cabin, is left to the grass: 0 where something stands .. 1
    fn yardClear(l: vec2f) -> f32 {
      var k = 1.0; let n = i32(U.yardN.x);
      for (var i = 0; i < n; i++) {
        let a = U.yard[2 * i]; let b = U.yard[2 * i + 1]; let q = l - a.xy;
        let d = length(max(abs(vec2f(q.x * b.x + q.y * b.y, q.y * b.x - q.x * b.y)) - a.zw, vec2f(0.0))) - b.z;
        k = min(k, smoothstep(0.0, b.w, d));
        if (k <= 0.0) { return 0.0; }
      }
      return k;
    }
    // how tall it may be there: short by the walls
    fn yardGrass(l: vec2f) -> f32 {
      let r = length(max(abs(l - vec2f(0.0, -1.35)) - vec2f(7.65, 9.1), vec2f(0.0)));
      return yardClear(l) * mix(0.36, 1.0, smoothstep(4.0, 30.0, r));
    }

    // ---- light and air
    fn sunLight() -> vec3f { return U.sunCol.rgb * U.sunCol.w; }
    // the light as snow.js counts it: its sun is half as strong again, and its picture is taken darker than the meadow's, less so under cloud
    fn snowK() -> f32 { let c = U.wx.x; let n = U.sunDir.w; return 0.57 * (1.0 + 0.85 * c * c * (1.0 - 0.5 * n)) / (1.0 + 0.18 * c * (1.0 - n)); }
    fn snowSun() -> vec3f { return sunLight() * 1.5 * snowK(); }
    fn snowSky() -> vec3f { return (U.ambCol.rgb * 0.36 + U.skyZen.rgb * 0.60 * (1.0 + 1.2 * U.wx.x * U.wx.x) + U.skyHor.rgb * 0.20) * snowK(); }
    // the air while it snows: pale, and lit from everywhere
    fn snowAir() -> vec3f { return (U.ambCol.rgb * 0.84 + sunLight() * 0.15) * snowK(); }
    fn snowing() -> f32 { return sat(U.snowB.x * 1.6); }
    // untouched snow that faces along N, sh of the sun reaching it: as its own surface is lit, without the small shadows and the sparkle
    fn snowLit(N: vec3f, sh: f32) -> vec3f { return vec3f(0.93, 0.945, 0.96) * (snowSun() * sh * sat((dot(N, U.sunDir.xyz) + 0.28) / 1.28) + snowSky() * (0.5 + 0.5 * N.y)); }
    // the walker's lantern (2026-11-16): the light it throws on a face at wp that looks along N. It falls off with the
    // square of the distance and is gone by 30 m. wrap: how much of it a face turned away still takes (thin things,
    // and things lit from all round by what is near them). lampGlow: the same on a speck with no face.
    const LAMP_C = vec3f(1.0, 0.60, 0.26);
    // (in the cabin world: its campfire, its lamps and the torch in the walker's hand, fading as they do there)
    fn yardOne(i: i32, wp: vec3f) -> vec4f {      // rgb: the light on a face turned to it; w: how far off it is
      let a = U.lights[3 * i]; let b = U.lights[3 * i + 1]; let c = U.lights[3 * i + 2];
      let v = a.xyz - wp; let d = length(v);
      var k = pow(sat(1.0 - d / a.w), b.w);
      if (c.w > -1.5) { k *= smoothstep(c.w, mix(c.w, 1.0, 0.45), dot(-v / max(d, 1e-3), c.xyz)); }
      return vec4f(b.rgb * k, d);
    }
    fn lampGlow(wp: vec3f) -> vec3f {
      if (U.lightsN.x < 0.5 || distance(wp.xz, U.lightsN.yz) > U.lightsN.w) { return vec3f(0.0); }
      var s = vec3f(0.0); for (var i = 0; i < i32(U.lightsN.x); i++) { s += yardOne(i, wp).rgb; }
      return s;
    }
    // What the lantern's light does not reach (2026-11-16: it went through his body and through trunks). His body is
    // a few rounded rods and the trunks and bushes near him upright posts; the straight line from the lantern to wp
    // is tried against each, and the shade's edge is softer the further behind the thing the place is (the flame is
    // a few centimetres wide). 1: all of the light gets there. Not used on the walker himself.
    // (the least distance between the ray from o along the unit dir, as far as len, and the stretch a..b; y: how far along the ray)
    fn raySeg(o: vec3f, dir: vec3f, len: f32, a: vec3f, b: vec3f) -> vec2f {
      let u = b - a; let w = o - a;
      let bb = dot(dir, u); let c = dot(u, u); let dd = dot(dir, w); let e = dot(u, w);
      let den = c - bb * bb;
      var t = 0.0; if (den > 1e-6) { t = clamp((bb * e - c * dd) / den, 0.0, len); }
      var sg = 0.0; if (c > 1e-8) { sg = clamp((bb * t + e) / c, 0.0, 1.0); }
      t = clamp(sg * bb - dd, 0.0, len);
      return vec2f(length(o + dir * t - (a + u * sg)), t);
    }
    fn lampShade(wp: vec3f) -> f32 {
      if (U.lamp.w <= 0.001 || U.lampN.z < 0.5) { return 1.0; }
      let o = U.lamp.xyz; let v = wp - o; let len = length(v);
      if (len > 14.0 || len < 0.08) { return 1.0; }
      let dir = v / len; var sh = 1.0;
      let nc = i32(U.lampN.x);
      for (var k = 0; k < nc; k++) {
        let a = U.lcap[2 * k]; let b = U.lcap[2 * k + 1];
        let r = raySeg(o, dir, len, a.xyz, b.xyz);
        let w = 0.025 + 0.10 * (len - r.y);
        sh *= smoothstep(a.w - w * 0.5, a.w + w, r.x);
      }
      let nt = i32(U.lampN.y); let hl = length(dir.xz);
      if (hl > 1e-3) {
        for (var k = 0; k < nt; k++) {
          let tr = U.ltr[k];
          let tt = clamp(dot(tr.xy - o.xz, dir.xz) / (hl * hl), 0.0, len);
          // (a place on the post's own bark, or just this side of it, is not in the post's shade)
          if (tt > len - tr.z - 0.2) { continue; }
          let pt = o + dir * tt;
          if (pt.y > tr.w) { continue; }
          let w = 0.03 + 0.06 * (len - tt);
          sh *= smoothstep(tr.z - w * 0.5, tr.z + w, length(pt.xz - tr.xy));
        }
      }
      return mix(sh, 1.0, smoothstep(9.0, 14.0, len));
    }
    fn lampLight(wp: vec3f, N: vec3f, wrap: f32) -> vec3f {
      if (U.lightsN.x < 0.5 || distance(wp.xz, U.lightsN.yz) > U.lightsN.w) { return vec3f(0.0); }
      var s = vec3f(0.0);
      for (var i = 0; i < i32(U.lightsN.x); i++) { let q = yardOne(i, wp); s += q.rgb * mix(max(dot(N, U.lights[3 * i].xyz - wp) / max(q.w, 1e-3), 0.0), 1.0, wrap); }
      return s;
    }
    // the same on snow. It throws nearly all of the light back, so a fire that only warms the grass would turn the whole
    // yard orange: here the light fades the way light does, a pool round each lamp, and is paler (the eye gets used to it)
    fn snowLamp(wp: vec3f, N: vec3f) -> vec3f {
      if (U.lightsN.x < 0.5 || distance(wp.xz, U.lightsN.yz) > U.lightsN.w) { return vec3f(0.0); }
      var s = vec3f(0.0);
      for (var i = 0; i < i32(U.lightsN.x); i++) {
        let q = yardOne(i, wp);
        s += q.rgb * mix(max(dot(N, U.lights[3 * i].xyz - wp) / max(q.w, 1e-3), 0.0), 1.0, 0.35) / (1.0 + q.w * q.w / 7.0);
      }
      return mix(vec3f(dot(s, vec3f(0.2126, 0.7152, 0.0722))), s, 0.80) * 0.75;
    }
    // the sky with no cloud in it: one colour overhead, another at the horizon, a warm glow round a low sun
    fn skyBase(d: vec3f) -> vec3f {
      let y = clamp(d.y, 0.0, 1.0);
      let sunD = U.sunPos.xyz;
      let sa = max(dot(normalize(d.xz + vec2f(1e-5)), normalize(sunD.xz + vec2f(1e-5))), 0.0);
      let sd = max(dot(d, sunD), 0.0);
      let hor = mix(U.skyHor.rgb, U.skyGlow.rgb, U.skyGlow.w * pow(sa, 3.0) * 0.75);
      var c = mix(hor, U.skyZen.rgb, pow(y, 0.42));
      c += U.skyGlow.rgb * U.skyGlow.w * (0.38 * pow(sd, 28.0) + 0.10 * pow(sd, 5.0) + 0.40 * pow(sa, 6.0) * exp(-y * 9.0));
      return c;
    }
    // In a storm (2026-11-16) the dark layer stops a few kilometres out towards the vista: from under a layer the
    // far towers cannot be seen. What is taken off the map there leaves only the great heaps behind the range
    // standing in the gap, lit, with the storm overhead and all round the rest of the sky.
    fn stormGap(xz: vec2f) -> f32 {
      let k = smoothstep(0.78, 0.98, U.wx3.y);
      if (k <= 0.0) { return 0.0; }
      let r = length(xz);
      let ca = dot(xz, vec2f(${VDIR[0].toFixed(5)}, ${VDIR[1].toFixed(5)})) / max(r, 1.0);
      return k * ${f1(num('cgap', 0.62))} * smoothstep(0.26, 0.50, ca) * smoothstep(${f1(num('cgap0', 2200))}, ${f1(num('cgap1', 3400))}, r);
    }
    // how much of the direct light gets past the clouds to a place on the ground
    fn cloudShade(p: vec3f) -> f32 {
      let L = U.sunDir.xyz;
      let q = p.xz + L.xz * ((2100.0 - p.y) / max(L.y, 0.12)) + U.wx2.xy;
      let c = textureSampleLevel(covTex, sampRep, q / ${f1(COV_TILE)}, 0.0);
      let n = c.r + (c.g - 0.5) * 0.16 - c.a * U.wx.y - stormGap(q - U.wx2.xy) + (nz(q / 1900.0).r - 0.5) * 0.10;
      let cl = smoothstep(0.03, 0.20, (n - U.wx.w) / (1.0 - U.wx.w));
      return 1.0 - 0.84 * cl;
    }
    // distance fades into the air: more of it low down, and it takes the colour of the sky behind
    fn airAmount(wp: vec3f) -> f32 {
      let v = wp - U.camPos.xyz; let d = length(v);
      let b = 1.0 / 420.0;                             // the haze thins with height over about 400 m
      let dy = v.y / max(d, 1e-3);
      let k = U.wx.z * exp(-max(U.camPos.y - YW, 0.0) * b);
      var a = k * d;
      if (abs(dy) > 1e-4) { a = k * (1.0 - exp(-d * dy * b)) / (dy * b); }
      return 1.0 - exp(-a);
    }
    fn airColor(wp: vec3f) -> vec3f {
      let v = normalize(wp - U.camPos.xyz);
      return mix(skyBase(normalize(vec3f(v.x, max(v.y, 0.0) * 0.5 + 0.03, v.z))), snowAir(), 0.85 * snowing());
    }
    fn applyAir(c: vec3f, wp: vec3f) -> vec3f { return mix(c, airColor(wp), airAmount(wp)); }
  `;

  // what grows where, and the colours of the meadow: shared by the blades and by the ground under and beyond them
  const MEADOW = /* wgsl */`
    struct Gnd { grass: f32, path: f32, sand: f32, rock: f32, dry: f32, flower: f32, forest: f32, reed: f32 };
    fn groundAt(p: vec2f, h: f32) -> Gnd {
      var g: Gnd;
      let f = fieldAt(p);
      g.forest = f.r; g.rock = f.g; g.dry = f.b; g.flower = f.a;
      g.path = pathMask(p);
      let above = h - YW;
      g.sand = 1.0 - smoothstep(0.06, 0.40, above + (nz(p / 9.0).r - 0.5) * 0.24);
      let patchy = nz(p / 47.0).g;                                   // taller and shorter patches
      var gr = 0.34 + 0.66 * smoothstep(0.25, 0.75, patchy);
      gr *= (1.0 - 0.95 * g.path) * (1.0 - g.sand) * (1.0 - g.rock) * (1.0 - 0.5 * g.forest);
      g.grass = gr;
      // reeds stand in the shallows and on the wet bank
      g.reed = smoothstep(-0.45, -0.12, above) * (1.0 - smoothstep(0.20, 0.60, above)) * smoothstep(0.60, 0.72, nz(p / 41.0).b + 0.25 * (nz(p / 7.0).r - 0.5));
      return g;
    }
    // a blade's colour at its tip and at its root, for where it grows
    fn grassTip(p: vec2f, dry: f32) -> vec3f {
      let n = nz(p / 140.0);
      var c = mix(vec3f(0.085, 0.310, 0.035), vec3f(0.190, 0.420, 0.050), n.r);      // fresh green, yellow-green in drifts
      c = mix(c, vec3f(0.050, 0.240, 0.070), smoothstep(0.50, 0.78, n.b) * 0.55);   // cooler, bluer patches
      c = mix(c, vec3f(0.360, 0.380, 0.110), smoothstep(0.60, 0.88, dry) * 0.45);   // drier ground: straw
      return c;
    }
    fn grassRoot(p: vec2f) -> vec3f { return vec3f(0.016, 0.075, 0.020); }
    // flowers grow in drifts, each drift mostly of one kind: 0 daisy, 1 buttercup, 2 poppy, 3 cornflower, 4 clover
    fn flowerKind(p: vec2f, r: f32) -> u32 {
      let n = nz(p / 96.0).g * 0.75 + nz(p / 23.0).b * 0.25 + (r - 0.5) * 0.22;
      if (n < 0.43) { return 1u; }
      if (n < 0.62) { return 0u; }
      if (n < 0.69) { return 4u; }
      if (n < 0.77) { return 3u; }
      return 2u;
    }
    fn flowerColor(k: u32) -> vec3f {
      if (k == 0u) { return vec3f(0.86, 0.86, 0.80); }
      if (k == 1u) { return vec3f(0.90, 0.62, 0.03); }
      if (k == 2u) { return vec3f(0.74, 0.050, 0.030); }
      if (k == 3u) { return vec3f(0.16, 0.24, 0.80); }
      return vec3f(0.70, 0.27, 0.55);
    }
    // how thickly flowers stand at p (0..1)
    fn flowerDensity(p: vec2f, g: Gnd) -> f32 {
      return (0.10 + 0.90 * g.flower) * smoothstep(0.30, 0.55, g.grass) * (0.30 + 0.70 * smoothstep(0.35, 0.65, nz(p / 13.0).r)) * (1.0 - g.forest) * (1.0 - U.air.z);
    }
  `;

  // what stands in the cabin's yard (see UDEF's yard): set once by the cabin world
  const yard = (opts.yard || []).slice(0, 32);
  uset('yardN', [yard.length, 0, 0, 0]); uset('yard', yard.flat());
  const snowless = opts.snowless || yard;      // (and where in it no snow lies, in the same way; see clearOf)

  // ------------------------------------------------------------------ pipelines: small helpers
  const mkLayout = (...ls) => device.createPipelineLayout({ bindGroupLayouts: ls });
  function renderPipe({ label, code, vs = 'vs', fs = 'fs', layout, targets, depth = 'write', topology = 'triangle-list', cull = 'none', samples = MSAA, depthFormat = DEPTH, buffers = [], depthCompare = 'greater', depthBias = 0, slope = 0, a2c = false, later = false }) {
    const m = shader(code, label);
    const d = { label, layout, vertex: { module: m, entryPoint: vs, buffers }, primitive: { topology, cullMode: cull }, multisample: { count: samples, alphaToCoverageEnabled: a2c } };
    if (targets) d.fragment = { module: m, entryPoint: fs, targets };
    if (depth !== 'none') d.depthStencil = { format: depthFormat, depthWriteEnabled: depth === 'write', depthCompare, depthBias, depthBiasSlopeScale: slope };
    return later ? device.createRenderPipelineAsync(d) : device.createRenderPipeline(d);
  }
  const bgOf = (layout, res) => device.createBindGroup({ layout, entries: res.map((r, i) => ({ binding: i, resource: r instanceof GPUBuffer ? { buffer: r } : r })) });

  // ------------------------------------------------------------------ the sky: far mountains and clouds
  // Both are painted into pictures of the whole sky (all the way round, from a little below the
  // horizon to straight up). The mountains are painted once, as what they are made of and which way
  // each face looks, and lit afresh every frame. The clouds are heaps of real density marched with
  // the light of the hour, a few tiles of the picture each frame; two pictures are cross-faded so
  // the clouds drift and the light changes without a seam.
  const [PW, PH] = cfg.pano;
  const EL0 = -0.12, ELR = Math.PI / 2 - EL0;
  const CB = 1500, CT = 11600;                        // the clouds' flat bases, and the tallest tops (m)
  // ?clouds=old: the clouds as they were before round 4 (whose great heaps stood as towers with dead-straight sides)
  const CLOUDS_OLD = params.get('clouds') === 'old';
  // ?clouds=r4: the clouds of round 4 (before 2026-11-16: the map's outline stood up, drawn in towards the top)
  const CLOUDS_R4 = CLOUDS_OLD || params.get('clouds') === 'r4';
  const mkPano = (format) => device.createTexture({ size: [PW, PH], format, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
  const cloudPano = [mkPano(HDR), mkPano(HDR)], mtnA = mkPano('rgba8unorm'), mtnB = mkPano(HDR);
  // a tiling block of puffy noise for the clouds' billows: r, g, b are cells at three sizes, a is smooth
  const CN = 64;
  const cloudNoise = device.createTexture({ size: [CN, CN, CN], dimension: '3d', format: 'rgba8unorm', usage: TU.TEXTURE_BINDING | TU.COPY_DST });
  {
    const R = rng(1234);
    const worley = (cells) => {
      const pts = new Float32Array(cells * cells * cells * 3); for (let i = 0; i < pts.length; i++) pts[i] = R();
      const out = new Float32Array(CN * CN * CN);
      for (let z = 0; z < CN; z++) for (let y = 0; y < CN; y++) for (let x = 0; x < CN; x++) {
        const px = (x + 0.5) / CN * cells, py = (y + 0.5) / CN * cells, pz = (z + 0.5) / CN * cells;
        const cx = Math.floor(px), cy = Math.floor(py), cz = Math.floor(pz);
        let best = 9;
        for (let k = -1; k <= 1; k++) for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
          const gx = cx + i, gy = cy + j, gz = cz + k;
          const o = ((((gz % cells) + cells) % cells) * cells + (((gy % cells) + cells) % cells)) * cells + (((gx % cells) + cells) % cells);
          const dx = gx + pts[o * 3] - px, dy = gy + pts[o * 3 + 1] - py, dz = gz + pts[o * 3 + 2] - pz, dd = dx * dx + dy * dy + dz * dz;
          if (dd < best) best = dd;
        }
        out[(z * CN + y) * CN + x] = 1 - Math.min(1, Math.sqrt(best));
      }
      return out;
    };
    const smooth = (per) => {
      const lat = new Float32Array(per * per * per); for (let i = 0; i < lat.length; i++) lat[i] = R();
      const out = new Float32Array(CN * CN * CN), w = (i) => ((i % per) + per) % per;
      for (let z = 0; z < CN; z++) for (let y = 0; y < CN; y++) for (let x = 0; x < CN; x++) {
        const gx = x / CN * per, gy = y / CN * per, gz = z / CN * per, x0 = Math.floor(gx), y0 = Math.floor(gy), z0 = Math.floor(gz);
        let tx = gx - x0, ty = gy - y0, tz = gz - z0; tx = tx * tx * (3 - 2 * tx); ty = ty * ty * (3 - 2 * ty); tz = tz * tz * (3 - 2 * tz);
        const L = (i, j, k) => lat[(w(z0 + k) * per + w(y0 + j)) * per + w(x0 + i)];
        const a = (L(0, 0, 0) * (1 - tx) + L(1, 0, 0) * tx) * (1 - ty) + (L(0, 1, 0) * (1 - tx) + L(1, 1, 0) * tx) * ty;
        const b = (L(0, 0, 1) * (1 - tx) + L(1, 0, 1) * tx) * (1 - ty) + (L(0, 1, 1) * (1 - tx) + L(1, 1, 1) * tx) * ty;
        out[(z * CN + y) * CN + x] = a * (1 - tz) + b * tz;
      }
      return out;
    };
    const w4 = worley(4), w8 = worley(8), w16 = worley(16), s4 = smooth(4), s8 = smooth(8);
    const data = new Uint8Array(CN * CN * CN * 4);
    for (let i = 0; i < CN * CN * CN; i++) {
      data[i * 4] = clamp(Math.round((w4[i] * 0.62 + w8[i] * 0.26 + w16[i] * 0.12) * 255), 0, 255);
      data[i * 4 + 1] = clamp(Math.round((w8[i] * 0.65 + w16[i] * 0.35) * 255), 0, 255);
      data[i * 4 + 2] = clamp(Math.round(w16[i] * 255), 0, 255);
      data[i * 4 + 3] = clamp(Math.round((s4[i] * 0.65 + s8[i] * 0.35) * 255), 0, 255);
    }
    device.queue.writeTexture({ texture: cloudNoise }, data, { bytesPerRow: CN * 4, rowsPerImage: CN }, [CN, CN, CN]);
  }
  const PANO = /* wgsl */`
    const EL0 = ${EL0.toFixed(4)}; const ELR = ${ELR.toFixed(6)};
    const PANO_SIZE = vec2f(${f1(PW)}, ${f1(PH)});
    const EYE0 = vec3f(0.0, 72.0, 0.0);      // where the sky pictures are painted from
    fn panoUV(d: vec3f) -> vec2f {
      return vec2f(atan2(d.z, d.x) / 6.2831853 + 0.5, 1.0 - (asin(clamp(d.y, -1.0, 1.0)) - EL0) / ELR);
    }
    fn panoDir(uv: vec2f) -> vec3f {
      let a = (uv.x - 0.5) * 6.2831853; let el = EL0 + (1.0 - uv.y) * ELR;
      return vec3f(cos(el) * cos(a), sin(el), cos(el) * sin(a));
    }
  `;
  // ---- the far mountains: foothills beyond the edge of the land, then a range with snow on it
  const mtnWGSL = /* wgsl */`
    ${G0}
    ${PANO}
    ${FST}
    fn ridged(p0: vec2f) -> f32 {
      var q = p0; var a = 0.5; var s = 0.0; var w = 1.0;
      for (var i = 0; i < 7; i++) {
        var v = 1.0 - abs(2.0 * vnoise(q) - 1.0); v = v * v;
        s += v * a * w; w = clamp(v * 1.7, 0.0, 1.0); a *= 0.5;
        q = mat2x2f(1.6, 1.2, -1.2, 1.6) * q * 1.04 + vec2f(1.7, 9.2);
      }
      return s;
    }
    fn mtnH(p: vec2f) -> f32 {
      let r = length(p);
      let foot = smoothstep(3200.0, 6200.0, r);
      let alp = smoothstep(6800.0, 13500.0, r) * (1.0 - 0.8 * smoothstep(17500.0, 24000.0, r));
      let a = atan2(p.y, p.x);
      let dv = cos(a - ${VISTA.toFixed(4)});
      // the range stands highest where the valley opens, and has gaps
      let dirK = 0.50 + 0.50 * smoothstep(-0.3, 0.9, dv) + 0.5 * (vnoise(vec2f(a * 2.1 + 5.0, 1.0)) - 0.5);
      var h = 110.0 + 470.0 * foot * (0.25 + 1.2 * fbm(p / 2700.0 + vec2f(4.0, 1.0), 4));
      h += alp * dirK * (250.0 + 3500.0 * ridged(p / 7000.0 + vec2f(2.0, 5.0)));
      // one great peak
      let pk = p - vec2f(${(VDIR[0] * 15500 - VDIR[1] * 2600).toFixed(1)}, ${(VDIR[1] * 15500 + VDIR[0] * 2600).toFixed(1)});
      let q = length(pk) / 2300.0;
      h += 2100.0 * exp(-q * q * 1.2) * (0.72 + 0.28 * ridged(p / 2100.0)) / (1.0 + 0.6 * q);
      return h - r * r * 7.85e-8;                      // the world is round: far land sinks
    }
    struct MOut { @location(0) a: vec4f, @location(1) b: vec4f };
    @fragment fn fs(@builtin(position) fc: vec4f) -> MOut {
      let d = panoDir(fc.xy / PANO_SIZE);
      var o: MOut; o.a = vec4f(0.0); o.b = vec4f(0.0);
      if (d.y > 0.40) { return o; }
      var t = 3000.0; var tp = t; var hit = false;
      for (var i = 0; i < 240; i++) {
        let p = EYE0 + d * t;
        let dy = p.y - mtnH(p.xz);
        if (dy < 0.0) { hit = true; break; }
        tp = t; t += max(dy * 0.42, t * 0.0035);
        if (t > 75000.0) { break; }
      }
      if (!hit) { return o; }
      var a = tp; var b = t;
      for (var i = 0; i < 7; i++) { let m = 0.5 * (a + b); let p = EYE0 + d * m; if (p.y < mtnH(p.xz)) { b = m; } else { a = m; } }
      t = b; let p = EYE0 + d * t;
      let e = max(t * 0.0016, 14.0);
      let hc = mtnH(p.xz);
      let n = normalize(vec3f(hc - mtnH(p.xz + vec2f(e, 0.0)), e, hc - mtnH(p.xz + vec2f(0.0, e))));
      // broader shape, for where snow lies and trees stand
      let e2 = e * 6.0;
      let n2 = normalize(vec3f(mtnH(p.xz - vec2f(e2, 0.0)) - mtnH(p.xz + vec2f(e2, 0.0)), 2.0 * e2, mtnH(p.xz - vec2f(0.0, e2)) - mtnH(p.xz + vec2f(0.0, e2))));
      let hgt = p.y + dot(p.xz, p.xz) * 7.85e-8; let steep = 1.0 - n.y; let steep2 = 1.0 - n2.y;
      var alb = mix(vec3f(0.26, 0.245, 0.235), vec3f(0.40, 0.355, 0.30), vnoise(p.xz / 380.0)) * (0.8 + 0.4 * vnoise(p.xz / 55.0));
      let green = 1.0 - smoothstep(1150.0, 1750.0, hgt + 420.0 * (vnoise(p.xz / 900.0) - 0.5));
      let wood = smoothstep(0.42, 0.56, fbm(p.xz / 750.0 + vec2f(3.0, 0.0), 3) + 0.25 * smoothstep(900.0, 300.0, hgt) - 0.1) * (1.0 - smoothstep(0.30, 0.52, steep2));
      let meadow = mix(vec3f(0.150, 0.330, 0.050), vec3f(0.290, 0.430, 0.075), vnoise(p.xz / 1200.0 + vec2f(7.0, 7.0)));
      let woodC = vec3f(0.030, 0.105, 0.040) * (0.65 + 0.7 * vnoise(p.xz / 45.0));
      alb = mix(alb, mix(meadow, woodC, wood), green * (1.0 - smoothstep(0.42, 0.70, steep)));
      let line = 1900.0 + 700.0 * (fbm(p.xz / 1700.0, 3) - 0.5);
      let snow = smoothstep(line, line + 320.0, hgt) * (1.0 - smoothstep(0.34, 0.60, steep + 0.12 * (vnoise(p.xz / 130.0) - 0.5)));
      alb = mix(alb, vec3f(0.90, 0.93, 0.97), snow);
      o.a = vec4f(sqrt(alb), 1.0);
      o.b = vec4f(n, t * 0.001);
      return o;
    }
  `;
  const LCloudBake = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
  ] });
  const CLOUDFN = /* wgsl */`
    // the field of cloud at a place on the map: how far above the threshold it stands (0 at a cloud's edge), and how tall cloud there may grow
    fn cloudField(xz: vec2f) -> vec2f {
      let c = textureSampleLevel(covTex, sampRep, (xz + U.wx2.xy) / ${f1(COV_TILE)}, 0.0);
      let f = c.r + (c.g - 0.5) * 0.16 - c.a * U.wx.y - stormGap(xz);
      // (under a grey sky the cloud is a layer, not towers)
      return vec2f((f - U.wx.w) / (1.0 - U.wx.w), c.b * (1.0 - 0.75 * smoothstep(0.72, 0.90, U.wx.x) * (1.0 - smoothstep(0.78, 0.98, U.wx3.y))));
    }
    // the same from the map smoothed over some hundreds of metres: what a heap's dome is worked out from
    fn cloudFieldM(xz: vec2f) -> vec2f {
      let c = textureSampleLevel(covTex, sampRep, (xz + U.wx2.xy) / ${f1(COV_TILE)}, ${f1(num('cmip', 1.6))});
      let f = c.r + (c.g - 0.5) * 0.16 - c.a * U.wx.y - stormGap(xz);
      return vec2f((f - U.wx.w) / (1.0 - U.wx.w), c.b * (1.0 - 0.75 * smoothstep(0.72, 0.90, U.wx.x) * (1.0 - smoothstep(0.78, 0.98, U.wx3.y))));
    }
  `;
  const CLOUD_DENS_R4 = /* wgsl */`
    const CWARP = 1500.0; const CTAPER = 2600.0;
    // (z, w: where on the map it was read)
    fn cloudFieldW(p: vec3f) -> vec4f {
${CLOUDS_OLD ? '      return vec4f(cloudField(p.xz), p.xz);' : `      let qw = (p + vec3f(U.wx2.x, 0.0, U.wx2.y)) * (1.0 / 11200.0) + vec3f(0.61, 0.27, 0.13);
      let nW = textureSampleLevel(cloudNoise, sampRep, qw, 0.0);
      // (less near the base, so the clouds stand over their own shadows on the land, which are read from the map as it is)
      let yc = p.y + dot(p.xz, p.xz) * 7.85e-8;
      // (and smaller lumps from the finer cells of the same read, so no stretch of side a few kilometres tall is straight either)
      let w = (vec2f(nW.a - 0.5, nW.r - 0.55) * 2.0 + vec2f(nW.g - 0.55, nW.b - 0.5) * 1.1) * CWARP * (0.45 + 0.55 * smoothstep(CB, CB + 3000.0, yc));
      return vec4f(cloudField(p.xz + w), p.xz + w);`}
    }
    var<private> cloudHf: f32 = 0.0;        // how far up its own heap the last point asked about was (0 base .. 1 top)
    var<private> cloudPuff: f32 = 0.0;      // and how far inside a billow (0 in a cleft .. 1 at a billow's heart)
    // density of cloud at p (0..1). fine: with the small billows too.
    fn dens(p: vec3f, fine: bool) -> f32 {
      let yc = p.y + dot(p.xz, p.xz) * 7.85e-8;
      if (yc < CB || yc > CT) { return 0.0; }
      return densF(p, cloudFieldW(p), fine);
    }
    // the same, with the field at p already read (cf: cloudFieldW(p))
    fn densF(p: vec3f, cf: vec4f, fine: bool) -> f32 {
      let yc = p.y + dot(p.xz, p.xz) * 7.85e-8;
      if (yc < CB || yc > CT) { return 0.0; }
${CLOUDS_OLD ? `      let ins = cf.x + 0.06;
      if (ins <= 0.0) { return 0.0; }` : `      if (cf.x + 0.06 <= 0.0) { return 0.0; }
      // and a heap draws in as it rises, by up to CTAPER metres each side at the top: the map's slope here
      // turns metres into the map's units, so a steep edge draws in as far as a gentle one
      let gs = vec2f(cloudField(cf.zw + vec2f(160.0, 0.0)).x, cloudField(cf.zw + vec2f(0.0, 160.0)).x) - cf.x;
      let ins = cf.x + 0.06 - length(gs) * (CTAPER / 160.0) * sat((yc - CB) / 7000.0);
      if (ins <= 0.0) { return 0.0; }`}
      let q = (p + vec3f(U.wx2.x, 0.0, U.wx2.y)) * (1.0 / 5600.0);
      let nA = textureSampleLevel(cloudNoise, sampRep, q, 0.0);
      // a heap stands taller the further inside it you are, tallest where the map says so, and its top is lumpy
      let core = sat(ins * 2.2);
      let tall = smoothstep(0.32, 0.86, cf.y);
      // (rounded like a dome, not a cone; and a narrow cloud stays low)
      let dome = sqrt(core * (2.0 - core));
      let top = CB + 520.0 * dome + 7200.0 * tall * (0.50 + 0.80 * nA.a) * dome * (0.20 + 0.80 * smoothstep(0.15, 0.95, core));
      let hf = (yc - CB) / (top - CB);
      if (hf > 1.0) { return 0.0; }
      cloudHf = hf; cloudPuff = nA.r;
      // its outline: flat underneath, fat in the lower middle, drawn in towards the top
      let prof = smoothstep(0.0, 0.045, hf) * (1.0 - 0.80 * smoothstep(0.30, 1.0, hf));
      // (a great heap is solid inside; a small cloud never is, so the noise breaks all of it into billows and it cannot be a smooth pebble)
      let shape = min(ins * 4.4, 0.60 + 0.65 * tall) * prof;
      // puffy noise eats into it from outside: what is left is a heap of billows
      var er = (1.0 - nA.r) * 0.86;
      var d = shape - er;
      if (d <= -0.30) { return 0.0; }
      if (fine) {
        let nB = textureSampleLevel(cloudNoise, sampRep, q * 4.1 + vec3f(0.3, 0.1, 0.7), 0.0);
        d -= (1.0 - nB.g) * 0.30 - 0.10;
      } else { d -= 0.05; }
      return sat(d * 5.0);
    }
  `;
  const CLOUD_DENS = /* wgsl */`
    // (2026-11-16) A heap of cloud is a dome over its patch of the map. How far inside its patch a place is, in
    // metres, is the map's value there over the map's slope; the cloud's top rises from its edge about as fast as it
    // goes in, and levels off at a cap: a few hundred metres for a small cloud, kilometres for a great heap, and how
    // many is the weather's (U.wx3.y). Billows eat into that dome from outside, by a depth in metres, most over its
    // top and sides and hardly at all underneath: so the base is flat, the top is a heap of rounded lumps, and no
    // side stands straight. (?clouds=r4: the clouds before this, whose outline was the map's own, stood up.)
    const CWARP = 650.0;
    var<private> cloudW: vec4f = vec4f(0.5);      // the slow noise the last field read was moved by
    var<private> cloudCap: f32 = 9000.0;          // how tall cloud may stand where the last point asked about was (m)
    // (z, w: where on the map it was read)
    fn cloudFieldW(p: vec3f) -> vec4f {
      // (the slow noise is read stretched upwards: read alike in all three directions, a heap's lumps were balls,
      // and one high on its side hung out over nothing like an ear)
      let qw = vec3f(p.x + U.wx2.x, p.y * ${f1(num('clobe', 0.72))}, p.z + U.wx2.y) * (1.0 / 11200.0) + vec3f(0.61, 0.27, 0.13);
      let nW = textureSampleLevel(cloudNoise, sampRep, qw, 0.0);
      cloudW = nW;
      let yc = p.y + dot(p.xz, p.xz) * 7.85e-8;
      // (read a little aside, the more the higher: a heap overhangs here and draws in there; near the base hardly at
      // all, so the clouds stand over their own shadows on the land, which are read from the map as it is)
      let w = (vec2f(nW.a - 0.5, nW.r - 0.55) * 2.0 + vec2f(nW.g - 0.55, nW.b - 0.5) * 1.1) * CWARP * smoothstep(CB, CB + 3500.0, yc);
      return vec4f(cloudFieldM(p.xz + w), p.xz + w);
    }
    var<private> cloudHf: f32 = 0.0;        // how far up its own heap the last point asked about was (0 base .. 1 top)
    var<private> cloudPuff: f32 = 0.0;      // and how far inside a billow (0 in a cleft .. 1 at a billow's heart)
    // In a storm (2026-11-16) the tallest towers spread out under the lid of the weather into an anvil: a flat sheet
    // some kilometres up, wider than its tower and trailing downwind of it, fibrous at its edge. anvilP: how much
    // anvil stands over a place (above 0: some), from the map smoothed over kilometres and read upwind, where the
    // map says cloud grows tall; -1 where there can be none (no storm, or not at the anvil's height).
    const ANV_Y = ${f1(num('canvy', 8500))}; const ANV_H = ${f1(num('canvh', 950))};
    fn anvilP(p: vec3f, yc: f32) -> f32 {
      let k = smoothstep(0.78, 0.98, U.wx3.y);
      if (k <= 0.0 || abs(yc - ANV_Y) > ANV_H + 250.0) { return -1.0; }
      let wd = normalize(U.wind.xy + vec2f(1e-4, 0.0));
      let c = textureSampleLevel(covTex, sampRep, (p.xz - wd * ${f1(num('canvw', 3500))} + U.wx2.xy) / ${f1(COV_TILE)}, ${f1(num('canvm', 4.3))});
      let hu = vec2f(dot(p.xz + U.wx2.xy, wd), dot(p.xz + U.wx2.xy, vec2f(-wd.y, wd.x)));
      let fib = nz(hu / vec2f(26000.0, 3100.0)).g - 0.5;
      // (the fibres fray its edge; they are not a veil of their own over the rest of the sky)
      let base = (c.r - ${f1(num('canv0', 0.55))}) * 2.6 * smoothstep(0.40, 0.80, c.b);
      return (base - 0.06 + fib * 0.55 * sat(base * 4.0)) * k;
    }
    // (flat on top, where the lid is; thinner and ragged underneath)
    fn anvilDens(pa: f32, yc: f32, lump: f32) -> f32 {
      if (pa <= 0.0) { return 0.0; }
      let th = ANV_H * smoothstep(0.0, 0.55, pa) * (0.65 + 0.5 * lump);
      let dy = select(ANV_Y - yc, (yc - ANV_Y) * 2.2, yc > ANV_Y);
      return sat((th - dy) / 200.0) * sat(pa * 4.0);
    }
    // density of cloud at p (0..1). fine: with the small billows too.
    fn dens(p: vec3f, fine: bool) -> f32 {
      let yc = p.y + dot(p.xz, p.xz) * 7.85e-8;
      if (yc < CB || yc > CT) { return 0.0; }
      return densF(p, cloudFieldW(p), fine);
    }
    // the same, with the field at p already read (cf: cloudFieldW(p))
    fn densF(p: vec3f, cf: vec4f, fine: bool) -> f32 {
      let yc = p.y + dot(p.xz, p.xz) * 7.85e-8;
      if (yc < CB || yc > CT) { return 0.0; }
      let nW = cloudW;
      let dA = anvilDens(anvilP(p, yc), yc, nW.g);
      // (under a grey sky the cloud is a layer, thick all over)
      let grey = smoothstep(0.84, 0.97, U.wx.x);
      let ins = cf.x + 0.04 + 0.22 * grey;
      if (ins <= 0.0) { cloudHf = 0.95; cloudPuff = 0.7; return dA; }
      // (the map's value over its slope is how far in from the edge, near the edge; at the top of a small patch,
      // where the slope is nothing, the map's curve stands in for it; and deep inside a great heap, where the value
      // is high, the dome is full whatever the slope: or every dip of the map would be a cleft to the base)
      let e = 400.0;
      let gs = (vec2f(cloudFieldM(cf.zw + vec2f(e, 0.0)).x, cloudFieldM(cf.zw + vec2f(0.0, e)).x) - cf.x) / e;
      let din = ins / sqrt(dot(gs, gs) + ${f1(num('ccurv', 1.4e-6))} * ins);
      let tall = smoothstep(0.30, 0.86, cf.y);
      // (and the cap is lumpy: a great heap is a cluster of turrets with gaps between them, not a table. The lumps
      // are read in three dimensions, so a turret is a pile of them, not a column)
      let cap = (${f1(num('ccap0', 600))} + ${f1(num('ccap1', 5600))} * tall * U.wx3.y) * mix(${f1(num('clump0', 0.30))} + ${f1(num('clump1', 1.25))} * smoothstep(0.20, 0.85, nW.r), 0.55 + 0.90 * nW.r, 0.7 * grey);
      cloudCap = cap;
      let top = CB + cap * (1.0 - exp(-max(din * ${f1(num('crise', 1.25))} / cap, ins * ${f1(num('cfull', 2.6))})));
      let hf = (yc - CB) / max(top - CB, 1.0);
      if (hf > 1.0) { cloudHf = 0.95; cloudPuff = 0.7; return dA; }
      let q = (p + vec3f(U.wx2.x, 0.0, U.wx2.y)) * (1.0 / ${f1(num('cbil', 3900))});
      let nA = textureSampleLevel(cloudNoise, sampRep, q, 0.0);
      // (a small cloud's billows are smaller: with a great heap's, a cloud a kilometre across was one smooth lump)
      var bil = nA.r;
      let small = 1.0 - sat((cap - 500.0) / 1300.0);
      if (small > 0.01) { bil = mix(bil, textureSampleLevel(cloudNoise, sampRep, q * 2.3 + vec3f(0.17, 0.43, 0.71), 0.0).r, ${f1(num('csmall', 0.85))} * small); }
      cloudHf = hf; cloudPuff = bil;
      // how far inside the cloud (m): under its top, over its flat base
      let sIn = min(top - yc, (yc - CB) * 3.0 + 30.0);
      // (a great heap's billows are bigger than a small cloud's)
      let big = 0.36 + 0.64 * sat(cap / 1800.0);
      let up = smoothstep(0.0, 0.22, hf);
      var er = (1.0 - bil) * mix(${f1(num('cer0', 110))}, ${f1(num('cer1', 560))}, up) * big;
      // (a great heap is a heap of great lobes, each a heap of billows: the slow noise cuts valleys between them)
      er += (1.0 - nW.r) * ${f1(num('cer3', 450))} * sat((cap - 1300.0) / 3200.0) * up;
      if (fine) {
        // (no finer than the march can follow: finer cells showed as speckle round a small cloud's edge)
        let nB = textureSampleLevel(cloudNoise, sampRep, q * 2.9 + vec3f(0.3, 0.1, 0.7), 0.0);
        er += (0.60 - nB.r) * ${f1(num('cer2', 260))} * big;
      } else { er += 25.0; }
      let dT = sat((sIn - er) / ${f1(num('csoft', 85))});
      if (dA > dT) { cloudHf = max(hf, 0.9); }
      return max(dT, dA);
    }
  `;
  const cloudWGSL = /* wgsl */`
    ${G0}
    ${PANO}
    ${FST}
    ${CLOUDFN}
    @group(1) @binding(0) var cloudNoise: texture_3d<f32>;
    @group(1) @binding(1) var mtnA: texture_2d<f32>;
    @group(1) @binding(2) var mtnB: texture_2d<f32>;
    const CB = ${f1(CB)}; const CT = ${f1(CT)};
    // The map is flat: read as it is, a heap's outline is the same at every height, and a great heap stood as a
    // tower with dead-straight sides (the map rises from nothing to solid within a few hundred metres, so the
    // billows could only eat into a thin skin of a tower ten kilometres tall). So the map is read a little aside,
    // by up to CWARP metres, the offset turning slowly with height: lumps a few kilometres across push each
    // heap's side out here and in there, and its sides bulge like a heap's.
${CLOUDS_R4 ? CLOUD_DENS_R4 : CLOUD_DENS}
    @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let d = panoDir(fc.xy / PANO_SIZE);
      let L = U.sunDir.xyz;
      let amb = U.ambCol.rgb;
      // the shaded side of a cloud is lit by the sky: cool by day
      var shade0 = amb * vec3f(0.40, 0.47, 0.62) + U.skyZen.rgb * 0.22;
      // (the shade of a grey layer is grey: blue, its thick parts read as holes with sky in them)
      shade0 = mix(shade0, vec3f(dot(shade0, vec3f(0.3, 0.55, 0.15))) * vec3f(0.97, 1.0, 1.05), 0.85 * smoothstep(0.55, 0.92, U.wx.x));
      let empty = vec4f(shade0, 0.0);
      // where the ray crosses the layer (on a round world)
      let k = 7.85e-8 * (1.0 - d.y * d.y);
      let c0 = EYE0.y - CB; let c1 = EYE0.y - CT;
      var t0 = (-d.y + sqrt(max(d.y * d.y - 4.0 * k * c0, 0.0))) / max(2.0 * k, 1e-12);
      var t1 = (-d.y + sqrt(max(d.y * d.y - 4.0 * k * c1, 0.0))) / max(2.0 * k, 1e-12);
      if (d.y > 0.02) { t0 = min(t0, -c0 / d.y); t1 = min(t1, -c1 / d.y); }
      var tMax = 90000.0;
      let ma = textureLoad(mtnA, vec2i(fc.xy), 0).a;
      if (ma > 0.5) { tMax = textureLoad(mtnB, vec2i(fc.xy), 0).w * 1000.0; }
      let tEnd = min(t1, tMax);
      if (t0 >= tEnd) { return empty; }
      let jit = fract(sin(dot(fc.xy, vec2f(12.9898, 78.233))) * 43758.5453);
      var t = t0 + jit * 150.0;
      var T = 1.0; var S = vec3f(0.0);
      let sunL = sunLight();
      let sd = max(dot(d, L), 0.0);
      let hazeC = skyBase(normalize(vec3f(d.x, max(d.y, 0.0) * 0.6 + 0.02, d.z)));
      var inside = false; var lastStep = 0.0;
      for (var i = 0; i < 150; i++) {
        if (t > tEnd || T < 0.02) { break; }
        var p = EYE0 + d * t;
        let cf = cloudFieldW(p);
        if (cf.x <= ${CLOUDS_OLD ? '0.0' : CLOUDS_R4 ? '-0.08' : '-0.045'}${CLOUDS_R4 ? '' : ' && anvilP(p, p.y + dot(p.xz, p.xz) * 7.85e-8) <= 0.0'}) { inside = false; lastStep = max(260.0, t * 0.022); t += lastStep; continue; }
        var step = ${CLOUDS_R4 ? 'max(130.0, t * 0.010)' : 'max(110.0, t * 0.0085)'};
        ${CLOUDS_R4 ? '' : 'cloudCap = 9000.0;'}
        var dn = densF(p, cf, true);
        ${CLOUDS_R4 ? '' : 'step = min(step, max(50.0, cloudCap * 0.10));'}
${CLOUDS_R4 ? '' : `        // (where the ray first meets cloud is found to within a few metres: stepped into at a different depth
        // in every pixel, a cloud's face was lit differently in every pixel, and showed it as grain)
        if (dn > 0.0 && !inside) {
          var ta = t - lastStep; var tb = t;
          for (var k = 0; k < 4; k++) { let tm = 0.5 * (ta + tb); if (dens(EYE0 + d * tm, true) > 0.0) { tb = tm; } else { ta = tm; } }
          t = tb; p = EYE0 + d * t; dn = dens(p, true);
        }
        inside = dn > 0.0; lastStep = step;`}
        let hf = cloudHf; let puff = cloudPuff;
        if (dn > 0.0) {
          // how much sunlight reaches this point through the cloud
          var od = 0.0;
          od += dens(p + L * 110.0, true) * 220.0;
          od += dens(p + L * 370.0, false) * 300.0;
          od += dens(p + L * 800.0, false) * 560.0;
          od += dens(p + L * 1600.0, false) * 1000.0;
          od += dens(p + L * 3000.0, false) * 1800.0;
          let ts = exp(-od * 0.0050 * (1.0 + 3.0 * U.wx4.y));      // (rain cloud lets less light through)
          // painted, not photographed: a lit tone and a shade tone with a short turn between them,
          // and within each a slow change that gives the heap its roundness: paler up top and on
          // the billows' crowns, deeper underneath and in the clefts between them
          var tone = 0.72 * smoothstep(0.16, 0.50, ts) + 0.28 * exp(-od * 0.0011);
          // (in a storm the low cloud is in the shade of the towers and anvils over it: only what stands high is sunlit)
          tone *= mix(1.0, 0.22 + 0.78 * smoothstep(1800.0, 5200.0, p.y - CB), smoothstep(0.78, 0.98, U.wx3.y));
          var shade = shade0 * (0.56 + 0.52 * hf) * (0.80 + 0.30 * smoothstep(0.35, 0.80, puff));
          // (rain cloud is dark underneath; and the underside of a grey layer is lighter where the cloud over it is thinner)
          shade *= mix(1.0, 0.30 + 0.55 * hf, U.wx4.y) * (1.0 - 0.22 * smoothstep(0.78, 0.98, U.wx3.y)) * mix(1.0, 0.50 + 1.05 * textureSampleLevel(cloudNoise, sampRep, (p + vec3f(U.wx2.x, 0.0, U.wx2.y)) * (1.0 / 17000.0) + vec3f(0.2, 0.5, 0.8), 0.0).a, smoothstep(0.55, 0.9, U.wx.x));
          shade += sunL * vec3f(0.10, 0.085, 0.06) * (1.0 - hf);                      // light thrown back up by the land under it
          var c = mix(shade, sunL * 1.22 + amb * 0.20, tone);
          c += sunL * 1.6 * pow(sd, 10.0) * ts * (1.0 - dn);                           // a bright rim towards the sun
          c += U.skyGlow.rgb * U.skyGlow.w * 0.35 * (1.0 - hf) * (1.0 - tone);        // a low sun warms the undersides
          c = mix(c, hazeC, 1.0 - exp(-t * U.wx.z * 0.30));
          let a = 1.0 - exp(-dn * step * 0.016);
          S += T * a * c; T *= 1.0 - a;
        }
        t += step;
      }
      // rain: under the thick of the cloud it stands as a grey curtain, streaked, between the eye and the far land
      if (U.wx3.x > 0.01) {
        let tb = min(min(t0, tMax), 38000.0);
        var ra = 0.0;
        for (var i = 0; i < 12; i++) {
          let tt = 1200.0 + (tb - 1200.0) * (f32(i) + jit) / 12.0;
          if (tt >= tb) { break; }
          let p = EYE0 + d * tt;
          let f = cloudField(p.xz).x;
          // (it falls in shafts, here and not there, not as one veil)
          let shaft = smoothstep(0.42, 0.72, nz((p.xz + U.wx2.xy) / 30000.0).r) * (0.5 + 1.0 * nz((p.xz + U.wx2.xy) / 5200.0).g);
          ra += smoothstep(0.15, 0.60, f) * shaft * (tb - 1200.0) / 12.0;
        }
        let aR = (1.0 - exp(-ra * 0.00022 * U.wx3.x)) * smoothstep(-0.02, 0.03, d.y);
        let rc = amb * vec3f(0.42, 0.46, 0.52);
        S = S * (1.0 - aR) + rc * aR; T *= 1.0 - aR;
      }
      let al = 1.0 - T;
      if (al < 0.003) { return empty; }
      return vec4f(S / al, al);
    }
  `;
  const pMtnBake = renderPipe({ label: 'mtn-bake', code: mtnWGSL, vs: 'vsFull', layout: mkLayout(L0), targets: [{ format: 'rgba8unorm' }, { format: HDR }], depth: 'none', samples: 1 });
  const pCloudBake = renderPipe({ label: 'cloud-bake', code: cloudWGSL, vs: 'vsFull', layout: mkLayout(L0, LCloudBake), targets: [{ format: HDR }], depth: 'none', samples: 1 });
  const cloudPanoView = cloudPano.map((t) => t.createView());
  const bgCloudBake = bgOf(LCloudBake, [cloudNoise.createView(), mtnA.createView(), mtnB.createView()]);
  // the clouds are painted from numbers frozen when a painting starts, so its tiles agree with each other
  const bakeUBO = device.createBuffer({ size: UN * 4, usage: BU.UNIFORM | BU.COPY_DST });
  const bg0Bake = mkBg0(bakeUBO, evenSnow.createView({ dimension: '2d-array' }));
  const TILE = [256, 128], NTX = PW / TILE[0], NTY = PH / TILE[1];
  // shown: which picture is fully shown when blend is 0 or 1; the other one is being painted or faded in
  const pano = { front: 0, blend: 0, tile: 0, phase: 'first', fadeT: 0, mtnDone: false, lastTod: 0, bakes: 0 };
  function bakeTiles(enc, target, from, count) {
    const p = enc.beginRenderPass({ colorAttachments: [{ view: cloudPanoView[target], loadOp: 'load', storeOp: 'store' }] });
    p.setPipeline(pCloudBake); p.setBindGroup(0, bg0Bake); p.setBindGroup(1, bgCloudBake);
    for (let i = from; i < Math.min(from + count, NTX * NTY); i++) {
      // (upper rows first: tiles are numbered from the horizon up, where most of the cloud is seen)
      const ty = NTY - 1 - Math.floor(i / NTX), tx = i % NTX;
      p.setScissorRect(tx * TILE[0], ty * TILE[1], TILE[0], TILE[1]); p.draw(3);
    }
    p.end();
  }
  function updatePano(enc, dt) {
    if (!pano.mtnDone) {
      const p = enc.beginRenderPass({ colorAttachments: [{ view: mtnA.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }, { view: mtnB.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
      p.setPipeline(pMtnBake); p.setBindGroup(0, bg0); p.draw(3); p.end();
      pano.mtnDone = true;
    }
    const total = NTX * NTY;
    if (pano.phase === 'first') {      // the first painting: all at once, into both pictures
      device.queue.writeBuffer(bakeUBO, 0, UF);
      bakeTiles(enc, 0, 0, total);
      pano.phase = 'bake'; pano.tile = 0; pano.front = 0; pano.blend = 0; pano.lastTod = sky.tod;
      return;
    }
    const back = 1 - pano.front;
    if (pano.phase === 'bake') {
      if (pano.tile === 0) device.queue.writeBuffer(bakeUBO, 0, UF);
      // faster when the hour is being dragged
      const hurry = Math.abs(sky.tod - pano.lastTod) > 0.004 ? 6 : 1; pano.lastTod = sky.tod;
      const n = Math.max(1, Math.round(num('tiles', 2) * hurry * Math.min(2.5, dt * 60)));
      bakeTiles(enc, back, pano.tile, n); pano.tile += n; pano.hurry = hurry;
      if (pano.tile >= total) { pano.phase = 'fade'; pano.fadeT = 0; pano.bakes++; }
    } else {
      pano.fadeT += dt / (pano.hurry > 1 ? 0.25 : 0.9);
      if (pano.fadeT >= 1) { pano.front = back; pano.phase = 'bake'; pano.tile = 0; pano.fadeT = 0; }
    }
    const f = pano.phase === 'fade' ? sstep(0, 1, pano.fadeT) : 0;
    pano.blend = pano.front === 0 ? f : 1 - f;      // 0: picture 0 shown, 1: picture 1 shown
  }
  // the pictures every drawing pass may look at, and the grids the wind and the walker write
  const WN = 256, WCELL = num('wcell', 2), WCN = 256, WCCELL = 16, TRN = 512, TRCELL = num('trcell', 0.07), RPN = 256, RPCELL = 0.12, SHN = cfg.shadow;
  const mkGrid = (n, format = HDR) => device.createTexture({ size: [n, n], format, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
  const windTex = [mkGrid(WN), mkGrid(WN)], bendTex = [mkGrid(WN), mkGrid(WN)], coarseTex = mkGrid(WCN), trampleTex = [mkGrid(TRN), mkGrid(TRN)], setTex = [mkGrid(TRN), mkGrid(TRN)], rippleTex = [mkGrid(RPN), mkGrid(RPN)];
  const SHNEAR = Math.min(2048, 2 * cfg.shadow);
  const shadowTex = device.createTexture({ size: [SHN, SHN], format: DEPTH, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
  const shadowNearTex = device.createTexture({ size: [SHNEAR, SHNEAR], format: DEPTH, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
  const shadowView = shadowTex.createView(), shadowNearView = shadowNearTex.createView();
  // how much of the sun each place sees past the hills round it (the middle 6 km of the land, 12 m a cell)
  const SVN = 512, SVSPAN = 6144;
  const sunVisTex = device.createTexture({ size: [SVN, SVN], format: 'r8unorm', usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
  const sunVisView = sunVisTex.createView();
  const sampCmp = device.createSampler({ compare: 'less', magFilter: 'linear', minFilter: 'linear' });
  const LScene = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } }, { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } }, { binding: 3, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 4, visibility: SS.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 5, visibility: SS.COMPUTE, texture: { sampleType: 'float' } }, { binding: 6, visibility: ALLST, texture: { sampleType: 'float' } },
    { binding: 7, visibility: ALLST, texture: { sampleType: 'float' } },
    { binding: 8, visibility: ALLST, texture: { sampleType: 'depth' } }, { binding: 9, visibility: ALLST, sampler: { type: 'comparison' } },
    { binding: 10, visibility: SS.COMPUTE, texture: { sampleType: 'float' } }, { binding: 11, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 12, visibility: ALLST, texture: { sampleType: 'depth' } }, { binding: 13, visibility: SS.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 14, visibility: ALLST, texture: { sampleType: 'float' } },
  ] });
  // (two of them: the grids are written turn and turn about, and a pass reads the one written last)
  const bgScene = [0, 1].map((k) => bgOf(LScene, [cloudPanoView[0], cloudPanoView[1], mtnA.createView(), mtnB.createView(), sampPano,
    windTex[k].createView(), bendTex[k].createView(), coarseTex.createView(), shadowView, sampCmp, trampleTex[k].createView(), rippleTex[k].createView(), shadowNearView, setTex[k].createView(), sunVisView]));
  let gridK = 0;      // which of each pair holds the newest state
  const SHADEFN = /* wgsl */`
    // how much of the direct light gets to p past the hills
    fn landShade(p: vec2f) -> f32 { return textureSampleLevel(sunVisTex, sampClamp, p / ${f1(SVSPAN)} + 0.5, 0.0).r; }
    // how much of the direct light gets to wp past the walker and the trees (1: all of it)
    fn shadowAt(wp: vec3f) -> f32 {
      var s = landShade(wp.xz);
      let q = U.shadowVP2 * vec4f(wp, 1.0);
      let uv = q.xy * vec2f(0.5, -0.5) + 0.5;
      if (uv.x > 0.01 && uv.x < 0.99 && uv.y > 0.01 && uv.y < 0.99 && q.z > 0.0 && q.z < 1.0) {
        s = min(s, textureSampleCompareLevel(shadowNearTex, sampCmp, uv, q.z - 0.0012));
      }
      let q2 = U.shadowVP * vec4f(wp, 1.0);
      let uv2 = q2.xy * vec2f(0.5, -0.5) + 0.5;
      if (uv2.x > 0.01 && uv2.x < 0.99 && uv2.y > 0.01 && uv2.y < 0.99 && q2.z > 0.0 && q2.z < 1.0) {
        let e = max(abs(uv2.x - 0.5), abs(uv2.y - 0.5));
        s = min(s, mix(textureSampleCompareLevel(shadowTex, sampCmp, uv2, q2.z - 0.0025), 1.0, smoothstep(0.42, 0.49, e)));
      }
      return s;
    }
  `;
  const SCENE = /* wgsl */`
    @group(1) @binding(0) var cloudA: texture_2d<f32>;
    @group(1) @binding(1) var cloudB: texture_2d<f32>;
    @group(1) @binding(2) var mtnA: texture_2d<f32>;
    @group(1) @binding(3) var mtnB: texture_2d<f32>;
    @group(1) @binding(4) var sampPano: sampler;
    @group(1) @binding(5) var windTex: texture_2d<f32>;
    @group(1) @binding(6) var bendTex: texture_2d<f32>;
    @group(1) @binding(7) var coarseTex: texture_2d<f32>;
    @group(1) @binding(8) var shadowTex: texture_depth_2d;
    @group(1) @binding(9) var sampCmp: sampler_comparison;
    @group(1) @binding(10) var trampleTex: texture_2d<f32>;
    @group(1) @binding(11) var rippleTex: texture_2d<f32>;
    @group(1) @binding(12) var shadowNearTex: texture_depth_2d;
    @group(1) @binding(13) var setTex: texture_2d<f32>;
    @group(1) @binding(14) var sunVisTex: texture_2d<f32>;
    ${PANO}
    ${SHADEFN}
    // what the walker has done to the grass at p: xy the lean he gave it, z how hard it is pressed down
    fn trampleAt(p: vec2f) -> vec3f {
      let span = U.inter.x * U.inter.y;
      let e = abs(p - (U.inter.zw + U.inter.y * 0.5) * U.inter.x);
      if (max(e.x, e.y) > span * 0.48) { return vec3f(0.0); }
      let t = textureSampleLevel(trampleTex, sampRep, p / span, 0.0);
      return vec3f(t.xy, length(t.xy));
    }
    // the whole sky in direction d: its colour, the sun or moon, the far mountains, the clouds.
    // sharp: 1 for the sky itself; less for a reflection, which may be softer.
    fn skyAt(d0: vec3f, sharp: f32) -> vec3f {
      let d = normalize(vec3f(d0.x, max(d0.y, -0.11), d0.z));
      var c = skyBase(d);
      let L = U.sunDir.xyz;
      let s = max(dot(d, U.sunPos.xyz), 0.0);
      c += U.sunDisc.rgb * (smoothstep(0.99985, 0.99992, s) * 40.0 + pow(s, 1800.0) * 6.0 + pow(s, 120.0) * 0.6) * sharp;
      let mn = max(dot(d, U.moonDir.xyz), 0.0);
      c += vec3f(0.78, 0.86, 1.0) * U.moonDir.w * (smoothstep(0.99972, 0.99982, mn) * 2.6 + pow(mn, 700.0) * 0.35 + pow(mn, 30.0) * 0.02);
      // thin high cloud: streaks of ice far above the heaps, combed out along the wind, drifting slowly
      if (U.wx3.w > 0.01 && d.y > 0.01) {
        let hp = d.xz * (8000.0 / (d.y + 0.07)) + U.wx2.xy * 0.4;
        let wd = normalize(U.wind.xy + vec2f(1e-4, 0.0));
        let hu = vec2f(dot(hp, wd), dot(hp, vec2f(-wd.y, wd.x)));
        let pa = nz(hu / vec2f(150000.0, 95000.0) + vec2f(0.21, 0.63)).r;
        let st = nz(hu / vec2f(64000.0, 9500.0)).g * 0.6 + nz(hu / vec2f(23000.0, 3400.0) + vec2f(0.4, 0.1)).b * 0.4;
        let ha = smoothstep(0.52, 0.80, st) * smoothstep(0.95 - 0.50 * U.wx3.w, 1.15 - 0.40 * U.wx3.w, pa) * smoothstep(0.02, 0.22, d.y) * ${f1(num('chigh', 0.28))};
        let hc = sunLight() * (0.80 + 1.2 * pow(s, 6.0)) + U.ambCol.rgb * 0.34 + U.skyGlow.rgb * U.skyGlow.w * 0.5 * pow(s, 2.0);
        c = mix(c, hc, ha);
      }
      let uv = panoUV(d);
      // the far mountains, lit by this hour's light
      let ma = textureSampleLevel(mtnA, sampPano, uv, 0.0);
      if (ma.a > 0.01) {
        let mb = textureSampleLevel(mtnB, sampPano, uv, 0.0) / ma.a;
        var alb = (ma.rgb / ma.a) * (ma.rgb / ma.a);
        let N = normalize(mb.xyz);
        alb = mix(alb, vec3f(0.70, 0.75, 0.84), U.air.z * 0.92 * smoothstep(0.25, 0.65, N.y));
        let ndl = dot(N, L);
        // painted: light, half-light and shade
        let tone = 0.62 * smoothstep(-0.02, 0.10, ndl) + 0.38 * smoothstep(0.36, 0.52, ndl);
        var mc = alb * (sunLight() * tone * 1.05 + U.ambCol.rgb * vec3f(0.34, 0.40, 0.52) * (0.55 + 0.45 * N.y));
        let dist = mb.w * 1000.0;
        let air = 1.0 - exp(-dist * U.wx.z * 0.62);
        mc = mix(mc, skyBase(normalize(vec3f(d.x, max(d.y, 0.0) * 0.5 + 0.03, d.z))), air);
        // (soft, for a reflection, but none where the mountains' alpha is none: taken as it was, a soft edge left a
        // fifth of the mountains' colour where ma.a first passes 0.01, and that showed in the lake as a straight seam)
        let mk = 0.35 / max(sharp, 0.3); let m0 = smoothstep(0.5 - mk, 0.5 + mk, 0.0);
        c = mix(c, mc, max(smoothstep(0.5 - mk, 0.5 + mk, ma.a) - m0, 0.0) / (1.0 - m0));
      }
      // the clouds
      let cl = mix(textureSampleLevel(cloudA, sampPano, uv, 0.0), textureSampleLevel(cloudB, sampPano, uv, 0.0), U.wx2.w);
      let al = mix(cl.a, smoothstep(0.22, 0.60, cl.a), 0.75 * sharp);
      // (lightning lights the cloud from inside, most where it struck)
      let fk = U.wx3.z * (0.30 + 0.70 * pow(max(dot(normalize(d.xz + vec2f(1e-5)), vec2f(cos(U.wx4.z), sin(U.wx4.z))), 0.0), 4.0));
      c = mix(c, cl.rgb + vec3f(0.80, 0.87, 1.0) * 1.5 * fk, al);
      return c;
    }
  `;
  const WINDFN = /* wgsl */`
    // how far a blade is carried over by a steady wind W (as a share of its length)
    fn windEq(W: vec2f) -> vec2f { let sp = length(W); return W / max(sp, 1e-4) * (1.0 - exp(-sp * sp / 62.0)); }
  `;
  // how the grass at p leans in the wind (x, z: share of its length carried over; z of the result: how gusty the air is there).
  // Near the eye it is the spring on the fine grid, read lag seconds late; beyond that grid, what a steady wind would do.
  const BENDFN = /* wgsl */`
    fn bendAt(p: vec2f, lag: f32) -> vec3f {
      let cw = textureSampleLevel(coarseTex, sampRep, p / ${f1(WCN * WCCELL)}, 0.0);
      var b = windEq(cw.xy);
      let span = U.windF.x * U.windF.y;
      let e = abs(p - (U.windF.zw + U.windF.y * 0.5) * U.windF.x);
      let far = smoothstep(0.40, 0.47, max(e.x, e.y) / span);
      if (far < 1.0) { let s = textureSampleLevel(bendTex, sampRep, p / span, 0.0); b = mix(s.xy - s.zw * lag, b, far); }
      return vec3f(b, cw.z);
    }
  `;
  const skyWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
    }
    fn stars(d: vec3f) -> f32 {
      let p = d * 230.0; let ip = floor(p); let fp = p - ip;
      let h = fract(sin(dot(ip, vec3f(127.1, 311.7, 74.7))) * 43758.5453);
      if (h > 0.045) { return 0.0; }
      let o = vec3f(fract(h * 913.7), fract(h * 517.3), fract(h * 271.9)) * 0.6 + 0.2;
      let tw = 0.72 + 0.28 * sin(U.camPos.w * (1.5 + 60.0 * h) + h * 900.0);
      let b = fract(h * 2917.0);
      return smoothstep(0.16, 0.0, length(fp - o)) * (0.15 + 0.85 * b * b) * tw;
    }
    @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let ndc = vec2f(fc.x / U.res.x * 2.0 - 1.0, 1.0 - fc.y / U.res.y * 2.0);
      let d = normalize(U.camFwd.xyz + U.camRight.xyz * (ndc.x * U.camRight.w * U.camUp.w) + U.camUp.xyz * (ndc.y * U.camRight.w));
      var c = skyAt(d, 1.0);
      if (U.sunDir.w > 0.01 && d.y > 0.0) {
        let uv = panoUV(d);
        let ca = mix(textureSampleLevel(cloudA, sampPano, uv, 0.0).a, textureSampleLevel(cloudB, sampPano, uv, 0.0).a, U.wx2.w);
        let ma = textureSampleLevel(mtnA, sampPano, uv, 0.0).a;
        c += vec3f(0.85, 0.92, 1.0) * stars(d) * U.sunDir.w * 0.55 * (1.0 - ca) * (1.0 - ma) * smoothstep(0.0, 0.18, d.y);
      }
      if (U.snowB.x > 0.0) { c = mix(c, snowAir(), snowing() * (1.0 - 0.62 * exp(-U.wx.z * 420.0 / max(d.y, 0.02)))); }
      return vec4f(c, 1.0);
    }
  `;
  const pSky = renderPipe({ label: 'sky', code: skyWGSL, layout: mkLayout(L0, LScene), targets: [{ format: HDR }], depth: 'test', depthCompare: 'greater-equal' });

  // ------------------------------------------------------------------ the ground
  // Six square sheets of triangles round the eye, each twice as coarse and twice as wide as the last.
  // Every sheet is whole, and is pushed down where a finer one lies over it: no gaps to stitch.
  const TG = 256, TLEVELS = 6;
  const terrIdx = (() => {
    const n = TG + 1, a = new Uint32Array(TG * TG * 6); let k = 0;
    for (let z = 0; z < TG; z++) for (let x = 0; x < TG; x++) { const i = z * n + x; a[k++] = i; a[k++] = i + n; a[k++] = i + 1; a[k++] = i + 1; a[k++] = i + n; a[k++] = i + n + 1; }
    const b = device.createBuffer({ size: a.byteLength, usage: BU.INDEX | BU.COPY_DST }); device.queue.writeBuffer(b, 0, a); return b;
  })();
  const terrainWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${MEADOW}
    ${WINDFN}
    ${BENDFN}
    struct TV { @builtin(position) pos: vec4f, @location(0) wp: vec3f, @location(1) sd: f32 };
    @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) lvl: u32) -> TV {
      let n = ${TG + 1}u; let half = ${f1(TG / 2)};
      let cs = f32(1u << lvl);
      let c = floor(U.camPos.xz / (cs * 2.0) + 0.5) * (cs * 2.0);
      let xz = c + (vec2f(f32(vi % n), f32(vi / n)) - half) * cs;
      var y = hAt(xz);
      if (lvl > 0u) {
        let cf = floor(U.camPos.xz / cs + 0.5) * cs;
        let e = abs(xz - cf);
        if (max(e.x, e.y) < half * cs * 0.5 - 0.01) { y -= cs * 0.35 + 0.05; }
      }
      var o: TV; o.wp = vec3f(xz.x, y, xz.y); o.pos = U.viewProj * vec4f(o.wp, 1.0); o.sd = snowField(xz).x;
      return o;
    }
    @fragment fn fs(i: TV) -> @location(0) vec4f {
      let p = i.wp.xz;
      // (past the edge, and where it already falls away just before it: the cliff's hollows lie there)
      let cl = cabLocal(p); if (abs(cl.x) < ${f1(SEA_X)} && (cl.y < ${f1(CLIFF_Z)} || (cl.y < ${f1(CLIFF_Z + 2.5)} && i.wp.y < ${f1(CAB_Y - 0.8)}))) { discard; }
      let n4 = nrmAt(p); let N = n4.xyz;
      var g = groundAt(p, i.wp.y);
      if (dot(cl, cl) < 2500.0) {
        let bare = 1.0 - smoothstep(0.02, 0.40, yardClear(cl) + 0.30 * (nz(p / 1.9).r - 0.5));
        g.path = max(g.path, bare * 0.85); g.grass *= 1.0 - bare;
      }
      let L = U.sunDir.xyz;
      let d = distance(i.wp, U.camPos.xyz);
      // what the bare ground is
      let grit = nz(p / 2.7);
      var base = vec3f(0.085, 0.065, 0.045) * (0.7 + 0.6 * grit.r);                                  // soil
      base = mix(base, vec3f(0.30, 0.225, 0.14) * (0.72 + 0.5 * grit.g), g.path);                    // trodden earth
      base = mix(base, vec3f(0.30, 0.29, 0.275) * (0.6 + 0.8 * nz(p / 13.0).r), g.rock);             // rock
      base = mix(base, vec3f(0.44, 0.37, 0.25) * (0.85 + 0.3 * grit.b) * mix(0.55, 1.0, smoothstep(0.0, 0.14, i.wp.y - YW)), g.sand);      // the beach, darker where the water wets it
      // the grass: close to, the ground under the blades is in their shade; far off, where no blades are
      // drawn, it is the colour the blades would add up to
      let tip = grassTip(p, g.dry); let root = grassRoot(p);
      let farK = smoothstep(U.lod.x * 1.5, U.lod.w * U.lod.x * 0.5, d);
      let under = mix(root * 0.55, base * 0.5, 0.35);
      var gfar = mix(root, tip, 0.60);
      // far off the wind still shows: where the grass is laid over it is paler, darker where it stands up in a lull
      let bd = bendAt(p, 0.0);
      let lean = length(bd.xy);
      let layK = smoothstep(0.30, 0.95, lean);
      gfar *= 0.80 + 0.62 * layK;
      gfar += U.skyHor.rgb * 0.035 * layK;
      let gcol = mix(under * (0.85 + 0.9 * layK), gfar, farK);
      var alb = mix(base, gcol, smoothstep(0.03, 0.22, g.grass));
      // while snow lies, what shows between it is last summer's grass, flat and brown
      alb = mix(alb, mix(vec3f(0.105, 0.080, 0.048), vec3f(0.215, 0.165, 0.095), farK) * (0.65 + 0.7 * grit.g), U.air.w * 0.88 * smoothstep(0.03, 0.22, g.grass));
      // seen from afar the land is a patchwork: pasture and rough grass, greener hollows, paler crests
      let pw1 = nz(p / 520.0); let pw2 = nz(p / 170.0 + vec2f(0.3, 0.6));
      alb *= mix(vec3f(1.0), vec3f(0.84, 0.94, 0.86) + vec3f(0.34, 0.20, 0.07) * pw1.g + vec3f(-0.06, 0.06, 0.01) * pw2.r, farK * 0.8);
      alb *= mix(1.0, 0.90 + 0.20 * n4.w, farK);
      // far off, where a drift of flowers stands, the meadow takes a little of their colour
      alb = mix(alb, flowerColor(flowerKind(p, 0.5)) * 0.55, flowerDensity(p, g) * 0.20 * farK);
      // the forest floor; beyond where trees are stood, the colour of their crowns seen from afar
      let woodsFar = smoothstep(2300.0, 2700.0, length(p));
      let crowns = vec3f(0.030, 0.095, 0.040) * (0.75 + 0.5 * nz(p / 23.0).r) * (0.8 + 0.4 * nz(p / 150.0).g);
      alb = mix(alb, mix(vec3f(0.022, 0.052, 0.022), crowns, woodsFar), g.forest * 0.92);
      // (under water a shadow is partly filled by light the rippled surface bends in and the water scatters: drawn as
      // on dry land, his shadow on a shallow bed was a hard blue-grey plate round his feet)
      // (wet ground is darker)
      alb *= 1.0 - 0.30 * U.wx4.x;
      let sh = cloudShade(i.wp) * mix(shadowAt(i.wp + vec3f(0.0, 0.3, 0.0)), 1.0, 0.45 * smoothstep(0.0, 0.08, YW - i.wp.y));
      let ndl = max(dot(N, L), 0.0);
      let lsh = lampShade(i.wp + vec3f(0.0, 0.03, 0.0));
      var col = alb * (sunLight() * ndl * sh + U.ambCol.rgb * (0.30 + 0.45 * N.y) + mix(lampLight(i.wp, N, 0.2), snowLamp(i.wp, N), max(U.air.z, g.path)) * lsh);
      // under water: the light has a way to go down and a way to come back up
      let depth = YW - i.wp.y;
      if (depth > 0.0) {
        let way = depth * (1.0 + 1.0 / max(L.y, 0.25));
        // the ripples above focus the sunlight into a net of brighter bands, and leave darker cells between.
        // (round 4: drawn where two moving noises are nearly equal, within 0.06, it was a net of thin bright lines that
        // webbed the shallow bed like wire or cracks. Sunlight through a ruffled surface leaves soft broad bands on sand,
        // low in contrast, the light taken from the cells between them: a band four times as wide, its edge soft all the
        // way across, a second finer net drifting the other way, and as much light taken away on average as is added.
        // wcau: how strong)
        let t = U.camPos.w;
        let ca = abs(nz(p * 0.23 + vec2f(t * 0.021, t * 0.013)).r - nz(p * 0.23 - vec2f(t * 0.017, -t * 0.019) + vec2f(0.37, 0.61)).g);
        let cb = abs(nz(p * 0.41 - vec2f(t * 0.029, -t * 0.011) + vec2f(0.13, 0.77)).b - nz(p * 0.41 + vec2f(t * 0.015, t * 0.025) + vec2f(0.59, 0.23)).r);
        let band = 0.65 * pow(1.0 - smoothstep(0.0, 0.24, ca), 2.0) + 0.35 * pow(1.0 - smoothstep(0.0, 0.20, cb), 2.0);
        let caus = 1.0 + ${f1(num('wcau', 0.55))} * (band - 0.16) * exp(-depth * 0.5) * smoothstep(0.02, 0.25, depth);
        col = alb * (sunLight() * ndl * sh * caus + U.ambCol.rgb * 0.6 + lampLight(i.wp, N, 0.3) * lsh) * exp(-way * vec3f(0.42, 0.085, 0.065));
        // (round 4: in a reed bed the bed is in the stems' shade and dark with their litter)
        // (after the check: eased in over the first 6 cm of water; taken whole from the waterline, it drew a hard dark
        // edge just where a reed bed meets the water)
        // (and the stems' feet stand in it, green-brown: from the low camera the water just under a bed's waterline showed
        // the pale sand, and the bed over it read as a hedge hung in the air. Reaching out to where the mask is low, the
        // bed's ragged front, as the blades do)
        let rb = smoothstep(0.08, 0.45, g.reed) * smoothstep(0.0, 0.06, depth);
        col = mix(col, vec3f(0.07, 0.10, 0.04) * (sunLight() * ndl * sh * 0.6 + U.ambCol.rgb * 0.6) * exp(-way * vec3f(0.42, 0.085, 0.065)), ${f1(num('wreedbed', 0.6))} * rb);
      }
      // snow, painted on where its own surface is not drawn: beyond the last of its sheets, or everywhere while there are none.
      // Not on the steepest ground nor in the lake; thin snow lies in patches
      if (i.sd > 0.0) {
        let own = select(0.0, 1.0 - smoothstep(0.68, 0.78, length(p - U.clip.xy) / max(U.clip.w, 1.0)), U.clip.w > 0.0);
        let snow = (1.0 - own) * smoothstep(0.0, 0.035, i.sd - 0.004 - 0.030 * nz(p / 9.0).b) * smoothstep(0.50, 0.78, N.y + 0.25 * (nz(p / 9.0).r - 0.5)) * smoothstep(YW + 0.05, YW + 0.9, i.wp.y + 0.6 * (nz(p / 5.0).g - 0.5));
        col = mix(col, snowLit(N, sh) * (1.0 - 0.35 * U.snowA.z) + snowLamp(i.wp, N) * 0.9, snow * mix(0.97, 0.55, g.forest));
      }
      return vec4f(applyAir(col, i.wp), 1.0);
    }
  `;
  const pTerrain = renderPipe({ label: 'terrain', code: terrainWGSL, layout: mkLayout(L0, LScene), targets: [{ format: HDR }] });

  // ------------------------------------------------------------------ to the screen
  const canvas = opts.canvas;
  const ctx = canvas.getContext('webgpu');
  const canvasFormat = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format: canvasFormat, alphaMode: 'opaque' });
  const LPost = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: SS.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 3, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
  ] });
  const postWGSL = /* wgsl */`
    ${UWGSL}
    @group(0) @binding(0) var<uniform> U: Globals;
    @group(0) @binding(1) var hdrTex: texture_2d<f32>;
    @group(0) @binding(2) var samp: sampler;
    @group(0) @binding(3) var bloomTex: texture_2d<f32>;
    ${FST}
    // a curve that leaves colours as they are and only rolls off what is too bright (Khronos' neutral curve)
    fn tone(c0: vec3f) -> vec3f {
      var c = c0;
      let x = min(c.r, min(c.g, c.b));
      let off = select(0.04, x - 6.25 * x * x, x < 0.08);
      c -= off;
      let peak = max(c.r, max(c.g, c.b));
      if (peak < 0.76) { return c; }
      let d = 0.24;
      let np = 1.0 - d * d / (peak + d - 0.76);
      c *= np / peak;
      let g = 1.0 - 1.0 / (0.15 * (peak - np) + 1.0);
      return mix(c, vec3f(np), g);
    }
    @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let uv = fc.xy / U.res.xy;
      var c = (textureSampleLevel(hdrTex, samp, uv, 0.0).rgb + textureSampleLevel(bloomTex, samp, uv, 0.0).rgb * U.tune.x) * U.ambCol.w;
      c = tone(c * 0.92);
      c = pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.2));
      // a gentle S: deeper shadows, clearer lights
      c = mix(c, c * c * (3.0 - 2.0 * c), 0.42);
      let l = dot(c, vec3f(0.2126, 0.7152, 0.0722));
      c = clamp(mix(vec3f(l), c, 1.10), vec3f(0.0), vec3f(1.0));
      let dn = fract(sin(dot(fc.xy, vec2f(12.9898, 78.233))) * 43758.5453) - 0.5;
      return vec4f(c + dn / 255.0, 1.0);
    }
  `;
  const pPost = renderPipe({ label: 'post', code: postWGSL, vs: 'vsFull', layout: mkLayout(LPost), targets: [{ format: canvasFormat }], depth: 'none', samples: 1 });

  // ---- how far away each part of the picture is, in the picture's lower half: metres along the view, DEPTH_MAX being
  // white, as one number spread over red, green and blue (24 bits). At an edge, where the four samples of a pixel
  // disagree, the second nearest counts: a blade that covers half of a pixel or more stands in front there.
  const DEPTH_MAX = 6000;
  const LDepth = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: 'unfilterable-float', multisampled: true } }] });
  const pDepthOut = renderPipe({ label: 'depth-out', vs: 'vsFull', layout: mkLayout(LDepth), targets: [{ format: canvasFormat }], depth: 'none', samples: 1, code: /* wgsl */`
    @group(0) @binding(0) var depthTex: texture_multisampled_2d<f32>;
    ${FST}
    @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let sz = textureDimensions(depthTex); let i = vec2u(u32(fc.x), u32(fc.y) - sz.y);
      let a = textureLoad(depthTex, i, 0).x; let b = textureLoad(depthTex, i, 1).x; let c = textureLoad(depthTex, i, 2).x; let d = textureLoad(depthTex, i, 3).x;
      let hi = max(max(a, b), max(c, d));
      let nd = max(max(min(a, b), min(c, d)), min(max(a, b), max(c, d)));      // the second largest of the four (depth runs from 1, near, to 0)
      let v = u32(clamp(${f1(0.08)} / max(min(nd, hi), 1e-7) / ${f1(DEPTH_MAX)}, 0.0, 1.0) * 16777215.0);
      return vec4f(f32(v >> 16u) / 255.0, f32((v >> 8u) & 255u) / 255.0, f32(v & 255u) / 255.0, 1.0);
    }
  ` });

  // ---- glow: what is very bright (cloud tops, snow, the sun on water) spreads a little into what is round it.
  // The picture is shrunk by halves five times, keeping only what is bright, then built back up.
  const LBloom = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } }, { binding: 1, visibility: SS.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 2, visibility: SS.FRAGMENT, buffer: { type: 'uniform' } },
  ] });
  const bloomWGSL = /* wgsl */`
    @group(0) @binding(0) var src: texture_2d<f32>;
    @group(0) @binding(1) var samp: sampler;
    @group(0) @binding(2) var<uniform> P: vec4f;      // one texel of the source (x, y); 1 on the first shrink; -
    ${FST}
    fn tap(uv: vec2f) -> vec3f {
      var c = textureSampleLevel(src, samp, uv, 0.0).rgb;
      if (P.z > 0.5) { let l = max(c.r, max(c.g, c.b)); c *= smoothstep(0.95, 1.9, l) / (1.0 + 0.25 * l); }      // only what is bright; no single pixel may dominate
      return c;
    }
    @fragment fn fsDown(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let uv = fc.xy * 2.0 * P.xy;
      return vec4f((tap(uv + P.xy * vec2f(-1.0, -1.0)) + tap(uv + P.xy * vec2f(1.0, -1.0)) + tap(uv + P.xy * vec2f(-1.0, 1.0)) + tap(uv + P.xy * vec2f(1.0, 1.0))) * 0.25, 1.0);
    }
    @fragment fn fsUp(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let uv = fc.xy * 0.5 * P.xy;
      let d = P.xy * 0.75;
      let c = textureSampleLevel(src, samp, uv + vec2f(-d.x, -d.y), 0.0).rgb + textureSampleLevel(src, samp, uv + vec2f(d.x, -d.y), 0.0).rgb + textureSampleLevel(src, samp, uv + vec2f(-d.x, d.y), 0.0).rgb + textureSampleLevel(src, samp, uv + vec2f(d.x, d.y), 0.0).rgb;
      return vec4f(c * 0.25, 1.0);
    }
  `;
  const mBloom = shader(bloomWGSL, 'bloom');
  const pBloomDown = device.createRenderPipeline({ layout: mkLayout(LBloom), vertex: { module: mBloom, entryPoint: 'vsFull' }, fragment: { module: mBloom, entryPoint: 'fsDown', targets: [{ format: HDR }] } });
  const pBloomUp = device.createRenderPipeline({ layout: mkLayout(LBloom), vertex: { module: mBloom, entryPoint: 'vsFull' },
    fragment: { module: mBloom, entryPoint: 'fsUp', targets: [{ format: HDR, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } }] } });
  const NBLOOM = 5;
  function encodeBloom(enc) {
    for (let i = 0; i < NBLOOM; i++) {
      const p = enc.beginRenderPass({ colorAttachments: [{ view: T.bloomV[i], loadOp: 'clear', storeOp: 'store' }] });
      p.setPipeline(pBloomDown); p.setBindGroup(0, T.bgDown[i]); p.draw(3); p.end();
    }
    for (let i = NBLOOM - 2; i >= 0; i--) {
      const p = enc.beginRenderPass({ colorAttachments: [{ view: T.bloomV[i], loadOp: 'load', storeOp: 'store' }] });
      p.setPipeline(pBloomUp); p.setBindGroup(0, T.bgUp[i]); p.draw(3); p.end();
    }
  }
  let W = 0, H = 0, T = null;
  const DPRMAX = clamp(num('dpr', 2), 0.5, 2);
  function resize() {
    if (EYE.W === W && EYE.H === H) return;
    W = EYE.W; H = EYE.H; canvas.width = W; canvas.height = 2 * H;      // (the picture, and under it how far away each part of it is)
    if (T) for (const t of T.all) t.destroy();
    const t = {
      sceneMS: device.createTexture({ size: [W, H], format: HDR, sampleCount: MSAA, usage: TU.RENDER_ATTACHMENT }),
      depthMS: device.createTexture({ size: [W, H], format: DEPTH, sampleCount: MSAA, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING }),
      hdr: device.createTexture({ size: [W, H], format: HDR, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING }),
    };
    t.all = Object.values(t);
    t.v = {}; for (const k of ['sceneMS', 'depthMS', 'hdr']) t.v[k] = t[k].createView();
    t.bloomV = []; t.bgDown = []; t.bgUp = [];
    const bl = [], sizes = [[W, H]];
    for (let i = 0; i < NBLOOM; i++) {
      const sw = Math.max(1, sizes[i][0] >> 1), sh = Math.max(1, sizes[i][1] >> 1); sizes.push([sw, sh]);
      const tex = device.createTexture({ size: [sw, sh], format: HDR, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
      bl.push(tex); t.all.push(tex); t.bloomV.push(tex.createView());
    }
    const ub = (a) => { const b = device.createBuffer({ size: 16, usage: BU.UNIFORM | BU.COPY_DST }); device.queue.writeBuffer(b, 0, new Float32Array(a)); t.all.push(b); return b; };
    for (let i = 0; i < NBLOOM; i++) t.bgDown.push(bgOf(LBloom, [i === 0 ? t.v.hdr : t.bloomV[i - 1], sampClamp, ub([1 / sizes[i][0], 1 / sizes[i][1], i === 0 ? 1 : 0, 0])]));
    for (let i = 0; i < NBLOOM - 1; i++) t.bgUp.push(bgOf(LBloom, [t.bloomV[i + 1], sampClamp, ub([1 / sizes[i + 2][0], 1 / sizes[i + 2][1], 0, 0])]));
    t.bgPost = bgOf(LPost, [globalsUBO, t.v.hdr, sampClamp, t.bloomV[0]]); t.bgDepth = bgOf(LDepth, [t.v.depthMS]);
    T = t;
  }

  // ------------------------------------------------------------------ time of day
  // The sun rises at 6, stands highest at 12 and sets at 18 on a tilted path; the moon follows half a
  // day behind. How high the sun stands sets the colours of the sky and of the light (as in hybrid.js).
  const sky = { tod: num('time', 15.1), cycle: params.get('cycle') !== '0', dayLen: num('daylen', 1200), el: 0, night: 0, exposure: 1, cloudT: 0 };
  const SUN_A0 = VISTA + num('sunaz', 0.62), SUN_TILT = 0.50, MOON_TILT = 0.66;
  const sun = [0, 1, 0], moonDir = [0, 1, 0], lightDir = [0, 1, 0];
  const SKYKEYS = [
    { e: -18, zen: [0.0012, 0.0026, 0.0085], hor: [0.0035, 0.0070, 0.0190], glow: [0.02, 0.03, 0.06], gk: 0.0, sun: [1.0, 0.40, 0.18], amb: [0.030, 0.045, 0.085] },
    { e: -7,  zen: [0.0060, 0.0120, 0.0420], hor: [0.050, 0.045, 0.085],    glow: [0.55, 0.20, 0.10], gk: 0.6, sun: [1.0, 0.40, 0.18], amb: [0.10, 0.12, 0.20] },
    { e: -1,  zen: [0.020, 0.045, 0.170],    hor: [0.30, 0.22, 0.28],       glow: [1.30, 0.42, 0.10], gk: 1.0, sun: [1.0, 0.36, 0.13], amb: [0.36, 0.33, 0.40] },
    { e: 4,   zen: [0.030, 0.085, 0.330],    hor: [0.52, 0.42, 0.42],       glow: [1.40, 0.62, 0.22], gk: 1.0, sun: [1.0, 0.52, 0.24], amb: [0.62, 0.58, 0.60] },
    { e: 12,  zen: [0.030, 0.150, 0.560],    hor: [0.36, 0.52, 0.78],       glow: [1.10, 0.80, 0.50], gk: 0.6, sun: [1.0, 0.80, 0.58], amb: [0.80, 0.84, 0.92] },
    { e: 28,  zen: [0.028, 0.170, 0.640],    hor: [0.26, 0.50, 0.92],       glow: [0.95, 0.85, 0.70], gk: 0.3, sun: [1.0, 0.95, 0.86], amb: [0.92, 0.97, 1.08] },
    { e: 90,  zen: [0.026, 0.165, 0.640],    hor: [0.26, 0.50, 0.92],       glow: [0.95, 0.85, 0.70], gk: 0.25, sun: [1.0, 0.95, 0.86], amb: [0.92, 0.97, 1.08] },
  ];
  // the sky: how much cloud heaps up, how much thin high cloud, how hazy the air
  // and (2026-11-16) how tall the heaps may grow, how hard it rains, how dark the clouds' bases are
  //               cover  high  haze(1/m)  tall  rain  dark
  const WXS = {
    clear:    [0.06, 0.30, 0.00009, 0.30, 0.0, 0.00],
    fair:     [0.26, 0.45, 0.00011, 0.42, 0.0, 0.00],
    heaped:   [0.30, 0.22, 0.00017, 0.66, 0.0, 0.10],
    cloudy:   [0.62, 0.40, 0.00016, 0.55, 0.0, 0.30],
    overcast: [0.97, 0.20, 0.00024, 0.30, 0.0, 0.50],
    rain:     [0.985, 0.20, 0.00046, 0.40, 0.6, 0.80],
    storm:    [0.905, 0.25, 0.00018, 1.00, 1.0, 1.00],
  };
  // the wind that goes with each sky (the Wind menu follows the Sky menu; it can then be set apart)
  const WX_WIND = { clear: 'breeze', fair: 'breeze', heaped: 'fresh', cloudy: 'fresh', overcast: 'breeze', rain: 'windy', storm: 'gale' };
  // "changing": a day's weather in turn, and how long each lasts (s)
  const WX_CYCLE = [['fair', 60], ['heaped', 70], ['cloudy', 60], ['rain', 80], ['storm', 80], ['rain', 45], ['cloudy', 50], ['heaped', 55], ['clear', 50]];
  const NV = 6;
  const WINDS = { calm: [1.2, 0.25], breeze: [4.0, 0.55], fresh: [6.2, 0.80], windy: [8.5, 0.9], gale: [13.5, 1.0] };      // speed (m/s), gustiness
  const wx = { name: WXS[params.get('weather')] || params.get('weather') === 'changing' ? params.get('weather') : 'heaped', cur: 'heaped', v: [0, 0, 0], drift: [0, 0], wet: 0, flash: 0, flashT: 3, flashN: 0, flashA: 0, cycT: 0, cycI: 0,
    windName: WINDS[params.get('wind')] ? params.get('wind') : 'fresh', speed: 4, gusty: 0.5, dir: VISTA + 2.25, wind: [0, 0], air: [0, 0] };
  wx.cur = wx.name === 'changing' ? WX_CYCLE[0][0] : wx.name;
  if (!params.get('wind')) wx.windName = WX_WIND[wx.cur];
  wx.v = WXS[wx.cur].slice(); wx.speed = WINDS[wx.windName][0]; wx.gusty = WINDS[wx.windName][1]; wx.wet = wx.v[4] > 0.05 ? 1 : 0;
  // (the menus, if the page has them, are kept in step from here)
  wx.onWind = null;
  function setWeather(name) {
    if (!WXS[name] && name !== 'changing') return;
    wx.name = name; wx.cycT = 0;
    if (name !== 'changing') { wx.cur = name; wx.windName = WX_WIND[name]; if (wx.onWind) wx.onWind(); }
  }
  const cloudThresh = (c) => 0.80 - 0.56 * c - 0.44 * sstep(0.80, 0.97, c);
  function updateSky(dt) {
    if (wx.name === 'changing') {
      wx.cycT += dt;
      if (wx.cycT > WX_CYCLE[wx.cycI][1]) { wx.cycT = 0; wx.cycI = (wx.cycI + 1) % WX_CYCLE.length; }
      const nm = WX_CYCLE[wx.cycI][0];
      if (nm !== wx.cur) { wx.cur = nm; wx.windName = WX_WIND[nm]; if (wx.onWind) wx.onWind(); }
    } else wx.cur = wx.name;
    // (a sky chosen from the menu comes on in a few seconds; changing weather comes on slowly)
    const tg = WXS[wx.cur], k = 1 - Math.exp(-dt / (wx.name === 'changing' ? 12 : 5));
    for (let i = 0; i < NV; i++) wx.v[i] += (tg[i] - wx.v[i]) * k;
    // the land is soon wet when it rains, and dries slowly
    wx.wet += ((wx.v[4] > 0.08 ? 1 : 0) - wx.wet) * (1 - Math.exp(-dt / (wx.v[4] > 0.08 ? 10 : 45)));
    // lightning, in a storm: a flash, often a second a moment after, then some seconds of nothing
    wx.flash *= Math.exp(-dt / 0.10);
    const stormK = sstep(0.78, 0.98, wx.v[4]);
    if (stormK > 0) {
      wx.flashT -= dt;
      if (wx.flashT <= 0) {
        wx.flashN++;
        if (wx.flashN % 2) { wx.flashA = Math.random() * 6.283; wx.flashT = Math.random() < 0.6 ? 0.10 + 0.12 * Math.random() : 0; }
        if (wx.flashT <= 0) { wx.flashN += wx.flashN % 2; wx.flashT = (3 + 10 * Math.random()) / stormK; }
        wx.flash = prof.noFlash ? 0 : 0.6 + 0.4 * Math.random();
      }
    }
    const wt = WINDS[wx.windName], kw = 1 - Math.exp(-dt / 3);
    wx.speed += (wt[0] - wx.speed) * kw; wx.gusty += (wt[1] - wx.gusty) * kw;
    const wa = wx.dir + 0.16 * Math.sin(sky.cloudT * 0.031) + 0.07 * Math.sin(sky.cloudT * 0.083 + 1.0);
    wx.wind = [wx.speed * Math.cos(wa), wx.speed * Math.sin(wa)];
    // the clouds drift the way the wind blows, faster than the air at the ground
    wx.drift[0] = (wx.drift[0] - (3 + 1.1 * wx.speed) * Math.cos(wa) * dt) % COV_TILE; wx.drift[1] = (wx.drift[1] - (3 + 1.1 * wx.speed) * Math.sin(wa) * dt) % COV_TILE;
    if (sky.cycle) sky.tod = (sky.tod + dt * 24 / sky.dayLen * (1 + 4 * sky.night) + 24) % 24;      // (the night goes by faster)
    sky.cloudT += dt;
    const Hh = 2 * Math.PI * (sky.tod - 12) / 24;
    const a = [Math.cos(SUN_A0), 0, Math.sin(SUN_A0)], nn = [-Math.sin(SUN_A0), 0, Math.cos(SUN_A0)];
    const arc = (tilt, h, out) => { for (let q = 0; q < 3; q++) out[q] = a[q] * Math.sin(h) + (q === 1 ? Math.cos(tilt) : nn[q] * Math.sin(tilt)) * Math.cos(h); };
    arc(SUN_TILT, Hh, sun); arc(MOON_TILT, Hh + Math.PI + 0.45, moonDir);
    const el = Math.asin(clamp(sun[1], -1, 1)) * 180 / Math.PI;
    sky.el = el;
    let i = 0; while (i < SKYKEYS.length - 2 && el > SKYKEYS[i + 1].e) i++;
    const k0 = SKYKEYS[i], k1 = SKYKEYS[i + 1], t = clamp((el - k0.e) / (k1.e - k0.e), 0, 1);
    const cov = wx.v[0], lum3 = (c) => 0.3 * c[0] + 0.55 * c[1] + 0.15 * c[2];
    const grey = (c, w, g) => { const l = lum3(c) * g; return v3.lerp(c, [l * 0.96, l, l * 1.05], w); };
    let amb = v3.lerp(k0.amb, k1.amb, t), zen = v3.lerp(k0.zen, k1.zen, t);
    const sunC = v3.lerp(k0.sun, k1.sun, t);
    amb = grey(amb, 0.7 * cov * cov, 1 + 0.4 * cov * (1 - cov));
    // (a storm is darker still: less light from the sky, a weaker sun where it gets in under the cloud, and the eye
    // is not let open as far. The owner, of the first storm: "it just feels a bit too light")
    const stormD = sstep(0.78, 0.98, wx.v[3]);
    amb = v3.scale(amb, (1 - 0.42 * wx.v[5] * wx.v[5]) * (1 - num('stormamb', 0.34) * stormD));
    if (wx.flash > 0.01) amb = v3.add(amb, v3.scale([0.75, 0.82, 1.0], 1.6 * wx.flash));
    zen = grey(zen, 0.8 * cov * cov, 1);
    const hor = grey(v3.lerp(k0.hor, k1.hor, t), 0.75 * cov * cov, 1);
    const glow = v3.lerp(k0.glow, k1.glow, t), gk = (k0.gk + (k1.gk - k0.gk) * t) * (1 - 0.6 * cov * cov);
    const sunS = Math.pow(clamp((sun[1] + 0.07) / 0.5, 0, 1), 0.8);
    sky.night = sstep(-3, -12, el);
    const moonUp = sstep(0.0, 0.2, moonDir[1]);
    const veil = 1 - 0.93 * sstep(0.75, 1.0, cov) * clamp(pack.fall * 1.6, 0, 1);
    let col, str;
    if (el > -4) { lightDir.splice(0, 3, ...sun); col = sunC; str = sunS * (1 - 0.3 * wx.v[1]) * (1 - num('stormsun', 0.55) * stormD) * veil; }
    else { lightDir.splice(0, 3, ...moonDir); col = [0.50, 0.66, 1.0]; str = 0.13 * sstep(-4, -10, el) * moonUp * veil; }
    // (the light must never come from below the land: keep it a little above the horizon)
    if (lightDir[1] < 0.04) { const l = v3.norm([lightDir[0], 0.04, lightDir[2]]); lightDir.splice(0, 3, ...l); }
    sky.exposure = (1 + 1.5 * sky.night + 0.55 * sstep(16, -2, el) * (1 - sky.night)) * (1 + 0.18 * cov * (1 - sky.night)) * (1 - num('stormexp', 0.16) * stormD);
    const disc = sstep(-5, 1, el);
    uset('sunDir', [...lightDir, sky.night]); uset('sunCol', [...col, str]); uset('ambCol', [...amb, sky.exposure * num('exp', 1)]);
    uset('skyZen', [...zen, 0]); uset('skyHor', [...hor, 0]); uset('skyGlow', [...glow, gk]);
    uset('sunDisc', [sunC[0] * disc, sunC[1] * disc * 0.97, sunC[2] * disc * 0.92, 0]);
    uset('sunPos', [...sun, 0]); uset('moonDir', [...moonDir, sky.night * moonUp * 1.6]);
    uset('wind', [wx.wind[0], wx.wind[1], wx.speed, wx.gusty]);
    wx.air[0] += wx.wind[0] * dt; wx.air[1] += wx.wind[1] * dt; uset('air', [wx.air[0], wx.air[1], wx.snow || 0, wx.winter || 0]);
    uset('wx', [cov, 1 - sstep(0.55, 0.85, cov), wx.v[2] * num('haze', 1) + pack.fall * num('snowhaze', 0.0006), cloudThresh(cov)]);
    uset('wx2', [wx.drift[0], wx.drift[1], sky.cloudT, pano.blend]);
    uset('wx3', [wx.v[4], wx.v[3], wx.flash, wx.v[1]]); uset('wx4', [Math.max(wx.wet, 0.9 * pack.wet) * num('wetk', 1), wx.v[5], wx.flashA, 0]);
  }

  // ------------------------------------------------------------------ the eye
  const FOV = num('fov', 0.90), NEAR = 0.08;
  const cam = { yaw: VISTA + Math.PI, pitch: 0.10, dist: 6, tx: CAB[0], ty: CAB_Y + 1.3, tz: CAB[1], fov: FOV };
  const EYE = { W: 640, H: 400, eye: [CAB[0], CAB_Y + 8, CAB[1]], s: [1, 0, 0], u: [0, 1, 0], f: [0, 0, 1], th: 0.42, aspect: 1.6 };      // (given anew each frame)
  let camBasis = null, simTime = 0, frameNo = 0, paused = false, debugMode = num('dbg', 0);
  const GRASS_R0 = cfg.cell * cfg.N / 2, GLEVELS = 6;
  function updateCamera(dt) {
    const { eye, s, u, f } = EYE;
    const view = new Float32Array([s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -v3.dot(s, eye), -v3.dot(u, eye), v3.dot(f, eye), 1]);
    const th = EYE.th, t = 1 / th, aspect = EYE.aspect;
    const proj = new Float32Array([t / aspect, 0, 0, 0, 0, t, 0, 0, 0, 0, 0, -1, 0, 0, NEAR, 0]);      // far plane at infinity, depth 1 near to 0 far
    uset('viewProj', mul4(proj, view));
    uset('camPos', [...eye, simTime]); uset('camRight', [...s, th]); uset('camUp', [...u, aspect]); uset('camFwd', [...f, NEAR]);
    uset('res', [W, H, H / 2 / th, dt]);
    // the four side planes of the view (pointing inward): a point is in view when dot(n, p) + w >= 0 for all four
    const tx = th * aspect;
    const pl = [v3.norm(v3.add(s, v3.scale(f, tx))), v3.norm(v3.add(v3.scale(s, -1), v3.scale(f, tx))), v3.norm(v3.add(u, v3.scale(f, th))), v3.norm(v3.add(v3.scale(u, -1), v3.scale(f, th)))];
    pl.forEach((n, i) => uset('fr' + i, [...n, -v3.dot(n, eye)]));
    camBasis = { eye, f, s, u, aspect, th, planes: pl.map((n) => [n[0], n[1], n[2], -v3.dot(n, eye)]) };
  }

  // ------------------------------------------------------------------ the wind
  // Moving air on two grids that follow the eye. The coarse one (16 m cells, 4 km across) is worked
  // out afresh each frame: the mean wind, faster over crests and slower in hollows and in the lee,
  // slow lulls, and gusts: packets with a sharp front and a long tail that travel downwind. The
  // fine one (2 m cells, 512 m across) has memory: its air is carried along by itself and dragged
  // towards the coarse wind, and the walker stirs it. On the fine grid stands one spring per cell,
  // a blade of grass in the lump, driven by the air above it: it lags, overshoots and swings back.
  // Every blade reads the spring where it stands, a moment late by its own amount.
  const NPK = 16;
  const windUBO = device.createBuffer({ size: (4 + 4 + NPK * 8) * 4, usage: BU.UNIFORM | BU.COPY_DST });
  const windUF = new Float32Array(8 + NPK * 8);
  const gusts = [];      // { x, z, dx, dz, speed, amp, len, rad, age, life }
  const LWind = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 3, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
  ] });
  const windWGSL = /* wgsl */`
    ${G0}
    ${FST}
    ${WINDFN}
    struct WindU { fine: vec4f, coarse: vec4f, pk: array<vec4f, ${NPK * 2}> };      // fine: first cell now (x, z), first cell last frame (x, z)
    @group(1) @binding(0) var<uniform> WU: WindU;
    @group(1) @binding(1) var texA: texture_2d<f32>;      // this grid's own last state
    @group(1) @binding(2) var texB: texture_2d<f32>;
    @group(1) @binding(3) var texC: texture_2d<f32>;
    // the world cell a texel of a wrapping grid holds, given the grid's first cell
    fn cellOf(tx: vec2f, o: vec2f, n: f32) -> vec2f { let m = tx - o; return o + m - n * floor(m / n); }
    // ---- the coarse wind: no memory, worked out where it stands
    @fragment fn fsCoarse(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let cell = cellOf(floor(fc.xy), WU.coarse.xy, ${f1(WCN)});
      let p = (cell + 0.5) * ${f1(WCCELL)};
      let t = U.camPos.w;
      let sp = max(U.wind.z, 1e-3); let wd = U.wind.xy / sp;
      // the lie of the land
      let n4 = nrmAt(p);
      let lee = dot(n4.xz, wd);                          // above zero where the ground falls away downwind
      var expo = 1.0 + 1.5 * (n4.w - 0.5) - 1.3 * max(lee, 0.0) + 0.5 * max(-lee, 0.0);
      expo = clamp(expo, 0.40, 1.65) * (1.0 - 0.45 * fieldAt(p).r);
      // lulls and freshenings, drifting downwind at half the wind's speed
      let q = p - U.wind.xy * t * 0.5;
      let lull = 0.72 + 0.56 * nz(q / 700.0).r;
      // ripples of faster air everywhere: small cat's paws
      let q2 = p - U.wind.xy * t * 0.9;
      let paws = smoothstep(0.52, 0.80, nz(q2 / 95.0).g) * (0.4 + 0.6 * nz(q2 / 31.0 + vec2f(0.5, 0.2)).r);
      // the gusts
      var g = 0.0; var side = 0.0;
      for (var i = 0; i < ${NPK}; i++) {
        let a = WU.pk[i * 2]; let b = WU.pk[i * 2 + 1];      // a: centre x, z, strength, radius   b: heading x, z, tail length, -
        if (a.z <= 0.0) { continue; }
        let dp = p - a.xy;
        let rag = (nz(p / 53.0 + vec2f(f32(i) * 0.37, 0.0)).b - 0.5) * 26.0;
        let al = dot(dp, b.xy) + rag; let ac = dot(dp, vec2f(-b.y, b.x));
        let front = 1.0 - smoothstep(-4.0, 3.0, al);
        let tail = exp(min(al, 0.0) / b.z);
        let across = exp(-ac * ac / (a.w * a.w));
        let k = a.z * front * tail * across;
        g += k; side += k * ac / a.w;
      }
      let dir = normalize(wd + vec2f(-wd.y, wd.x) * side * 0.30);      // a gust fans out a little as it runs
      let v = dir * sp * expo * lull * (1.0 + U.wind.w * (0.55 * paws + 1.15 * g));
      return vec4f(v, g + 0.4 * paws, expo);
    }
    // ---- the fine wind: carried along by itself, dragged towards the coarse wind, stirred by the walker
    @fragment fn fsWind(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let n = ${f1(WN)}; let cs = ${f1(WCELL)};
      let cell = cellOf(floor(fc.xy), WU.fine.xy, n);
      let p = (cell + 0.5) * cs;
      let tgt = textureSampleLevel(texC, sampRep, p / ${f1(WCN * WCCELL)}, 0.0);
      let wasIn = all(cell >= WU.fine.zw) && all(cell < WU.fine.zw + n);
      if (!wasIn || U.misc.y < 3.0) { return vec4f(tgt.xy, tgt.z, 0.0); }
      let dt = min(U.res.w, 0.05);
      let v0 = textureLoad(texA, vec2i(fc.xy), 0);
      let src = p - v0.xy * dt;
      var v = textureSampleLevel(texA, sampRep, src / (n * cs), 0.0);
      let k = 1.0 - exp(-dt / 1.1);
      var w = mix(v.xy, tgt.xy, k);
      // the walker: the air near him is dragged along with him and pushed out of his way
      if (U.player.w > 0.5) {
        let dp = p - U.player.xz; let r2 = dot(dp, dp);
        let sp = U.playerV.w;
        let near = exp(-r2 / 5.0);
        w = mix(w, U.playerV.xz * 0.9, near * sat(dt * 6.0) * sat(sp / 3.0));
        w += dp / max(sqrt(r2), 0.5) * near * sp * dt * 2.5;
      }
      return vec4f(w, mix(v.z, tgt.z, k), 0.0);
    }
    // ---- the grass as springs: texA is their last state, texB the fine wind now
    @fragment fn fsBend(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let n = ${f1(WN)};
      let cell = cellOf(floor(fc.xy), WU.fine.xy, n);
      let W = textureLoad(texB, vec2i(fc.xy), 0);
      let eq = windEq(W.xy);
      let wasIn = all(cell >= WU.fine.zw) && all(cell < WU.fine.zw + n);
      if (!wasIn || U.misc.y < 3.0) { return vec4f(eq, 0.0, 0.0); }
      let dt = min(U.res.w, 0.034);
      let s = textureLoad(texA, vec2i(fc.xy), 0);
      // each cell has its own stiffness, so neighbours do not swing in step
      let h = hash21(cell);
      let om = 7.5 + 4.5 * h; let zeta = 0.26 + 0.12 * fract(h * 7.3);
      var vel = s.zw + (om * om * (eq - s.xy) - 2.0 * zeta * om * s.zw) * dt;
      let b = s.xy + vel * dt;
      return vec4f(b, vel);
    }
  `;
  const mWind = shader(windWGSL, 'wind');
  const windPipe = (fs) => device.createRenderPipeline({ layout: mkLayout(L0, LWind), vertex: { module: mWind, entryPoint: 'vsFull' }, fragment: { module: mWind, entryPoint: fs, targets: [{ format: HDR }] } });
  const pCoarse = windPipe('fsCoarse'), pWind = windPipe('fsWind'), pBend = windPipe('fsBend');
  const wv = (t) => t.createView();
  const windViews = windTex.map(wv), bendViews = bendTex.map(wv), coarseView = wv(coarseTex), trampleViews = trampleTex.map(wv), rippleViews = rippleTex.map(wv);
  const bgCoarse = bgOf(LWind, [windUBO, windViews[0], windViews[0], windViews[0]]);
  const bgWindStep = [0, 1].map((k) => bgOf(LWind, [windUBO, windViews[k], windViews[k], coarseView]));           // reads k, writes 1 - k
  const bgBendStep = [0, 1].map((k) => bgOf(LWind, [windUBO, bendViews[k], windViews[1 - k], coarseView]));       // reads bend k and the new wind, writes bend 1 - k
  const windO = { fine: [0, 0], prev: [0, 0], coarse: [0, 0] };
  let gustTimer = 0.5;
  function spawnGust(strong = false, at = null) {
    const sp = Math.max(wx.speed, 0.5), wd = [wx.wind[0] / sp, wx.wind[1] / sp], R = Math.random;
    const c = at || [cam.tx, cam.tz];
    const ahead = strong ? 90 : 150 + 220 * R(), off = strong ? (R() - 0.5) * 30 : (R() - 0.5) * 520;
    const turn = (R() - 0.5) * (strong ? 0.1 : 0.5), ca = Math.cos(turn), sa = Math.sin(turn);
    const g = { x: c[0] - wd[0] * ahead - wd[1] * off, z: c[1] - wd[1] * ahead + wd[0] * off, dx: wd[0] * ca - wd[1] * sa, dz: wd[0] * sa + wd[1] * ca,
      speed: sp * (1.25 + 0.5 * R()) + 2, amp: strong ? 1.7 : 0.5 + 0.9 * R(), len: strong ? 70 : 30 + 70 * R(), rad: strong ? 75 : 30 + 80 * R(), age: 0, life: strong ? 30 : 14 + 22 * R() };
    if (gusts.length < NPK) gusts.push(g); else gusts[Math.floor(R() * NPK)] = g;
  }
  function updateWind(enc, dt) {
    // gusts come more often the gustier the day
    gustTimer -= dt * (0.4 + 1.6 * wx.gusty);
    if (gustTimer <= 0) { spawnGust(); gustTimer = 1.0 + 3.0 * Math.random(); }
    // (now and then one comes straight through where the walker is)
    if (Math.random() < dt * 0.045 * wx.gusty) spawnGust(true);
    for (let i = gusts.length - 1; i >= 0; i--) {
      const g = gusts[i]; g.age += dt; g.x += g.dx * g.speed * dt; g.z += g.dz * g.speed * dt;
      if (g.age > g.life) gusts.splice(i, 1);
    }
    const eye = camBasis.eye;
    windO.prev = windO.fine.slice();
    windO.fine = [Math.round(eye[0] / WCELL) - WN / 2, Math.round(eye[2] / WCELL) - WN / 2];
    windO.coarse = [Math.round(eye[0] / WCCELL) - WCN / 2, Math.round(eye[2] / WCCELL) - WCN / 2];
    windUF.fill(0);
    windUF.set([windO.fine[0], windO.fine[1], windO.prev[0], windO.prev[1], windO.coarse[0], windO.coarse[1], 0, 0]);
    gusts.forEach((g, i) => {
      const env = sstep(0, 2.5, g.age) * sstep(g.life, g.life - 5, g.age);
      windUF.set([g.x, g.z, g.amp * env, g.rad, g.dx, g.dz, g.len, 0], 8 + i * 8);
    });
    device.queue.writeBuffer(windUBO, 0, windUF);
    uset('windF', [WCELL, WN, windO.fine[0], windO.fine[1]]); uset('windC', [WCCELL, WCN, windO.coarse[0], windO.coarse[1]]);
    const pass = (view, pipe, bg) => {
      const p = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: 'load', storeOp: 'store' }] });
      p.setPipeline(pipe); p.setBindGroup(0, bg0); p.setBindGroup(1, bg); p.draw(3); p.end();
    };
    pass(coarseView, pCoarse, bgCoarse);
    if (dt > 0) {
      pass(windViews[1 - gridK], pWind, bgWindStep[gridK]);
      pass(bendViews[1 - gridK], pBend, bgBendStep[gridK]);
    }
  }

  // ------------------------------------------------------------------ the grass
  // Every frame a compute pass visits a grid of cells round the eye, six times over: the finest grid
  // has cells of cfg.cell metres, each further one cells twice as wide over twice the distance. A
  // cell holds one blade, placed by a hash of the cell, so it is the same blade every frame. Each
  // grid thins out towards its edge blade by blade; the coarser grids carry on underneath, so with
  // distance blades are left out, never swapped. What is left is widened to stay a pixel or two
  // across. Blades in view are written to three lists (near, middle, far: 7, 4 and 2 segments).
  const CAP = [num('capHi', 350000), num('capMid', 700000), num('capLo', 1400000)], CAPF = 260000;
  const SEGS = [7, 4, 2];
  const BLADE_BYTES = 64;
  const bladeBufs = CAP.map((c) => device.createBuffer({ size: c * BLADE_BYTES, usage: BU.STORAGE }));
  const flowerBuf = device.createBuffer({ size: CAPF * BLADE_BYTES, usage: BU.STORAGE });
  const bladeArgs = device.createBuffer({ size: 96, usage: BU.STORAGE | BU.INDIRECT | BU.COPY_DST | BU.COPY_SRC });
  const bladeArgs0 = new Uint32Array([SEGS[0] * 2 + 1, 0, 0, 0, SEGS[1] * 2 + 1, 0, 0, 0, SEGS[2] * 2 + 1, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);      // (the last eight: counts of rods)
  const lvUBO = [], lvData = [];
  for (let l = 0; l < GLEVELS; l++) { lvUBO.push(device.createBuffer({ size: 32, usage: BU.UNIFORM | BU.COPY_DST })); lvData.push(new ArrayBuffer(32)); }
  const BLADE = /* wgsl */`
    struct Blade {
      pos: vec3f, height: f32,       // root; length of the blade (m)
      tip: vec2f, width: f32, face: f32,    // where the tip is, as a share of the length (x, z; tipY is its height); width (m); which way the flat faces
      tint: u32, misc: u32,          // colour at the tip (rgb) and how dry (a); kind, kind of flower, how far it is a rod (0..255), marks
      shade: f32, rnd: f32,          // how much direct light reaches it; a random number of its own
      mid: vec3f, tipY: f32,         // the middle of the curve (its control point), as a share of the length; the tip's height
    };
    // the curve of a blade whose tip is carried over by b (a share of its length): upright at the root,
    // leaning more towards the tip. A blade with no state of its own always has this shape.
    struct Curve { mid: vec3f, tip: vec3f };
    fn bendCurve(b: vec2f) -> Curve {
      let m = length(b);
      let d2 = select(vec2f(1.0, 0.0), b / max(m, 1e-5), m > 1e-4);
      let ang = min(m * 1.25, 1.5); let a1 = ang * 0.30;
      let dir = vec3f(d2.x, 0.0, d2.y); let up = vec3f(0.0, 1.0, 0.0);
      return Curve(0.58 * (up * cos(a1) + dir * sin(a1)), up * cos(ang) + dir * sin(ang));
    }
  `;
  // ---- the near ring: within a few metres of the walker every blade is a rod with weight of its own.
  // A rod is two points above the root (the middle of the drawn curve, and the tip) with their speeds.
  // Each is a damped spring to where the wind would hold it, the tip's resting place carried round by
  // the middle, so the tip lags and whips. Lengths are held, the ground stops it, and his legs and
  // feet (capsules, swept from where they were last frame) turn it aside: what is worked out is the
  // very curve that is drawn. The state belongs to the blade (its level and cell), kept in a table
  // that wraps in the world, so neither the eye nor the walker is in its address. A rod new to the
  // ring starts in the pose it was being drawn in, and over the ring's outer metre the rod's pose is
  // mixed into the stateless one, so nothing shows where the ring ends.
  // (The model was chosen from three built and tested off-screen on 2026-11-15: see GRASS_NOTES.md.)
  const RODS_ON = params.get('rods') !== '0';
  const ROD_M = 512;                                // cells a side of the finest level's table
  const ROD_BASE = []; let ROD_SLOTS = 0;
  for (let l = 0; l < GLEVELS; l++) { ROD_BASE.push(ROD_SLOTS); ROD_SLOTS += (ROD_M >> l) ** 2; }
  const RING_R = Math.min(num('ringr', 6), ROD_M * cfg.cell / 2 - 0.65);      // (two rods of the ring must never share a slot)
  const rodBuf = device.createBuffer({ size: ROD_SLOTS * 64, usage: BU.STORAGE | BU.COPY_SRC });
  // blades lean on each other: each rod adds how far it is off its own rest to the cells its middle and its
  // tip lie over (the walker's 7 cm grid; sums of whole numbers, added to from all sides at once). Next frame
  // the grid's own pass turns the sums into a mean, and a rod under that heap is pressed the same way.
  const leanBuf = device.createBuffer({ size: TRN * TRN * 16, usage: BU.STORAGE | BU.COPY_DST });
  // his body as the rods feel it: capsules between joints (radius in metres, a little proud of the mesh)
  const RODCAPS = [['thigh_l', 'calf_l', 0.105], ['thigh_r', 'calf_r', 0.105], ['calf_l', 'foot_l', 0.075], ['calf_r', 'foot_r', 0.075], ['foot_l', 'ball_l', 0.060], ['foot_r', 'ball_r', 0.060], ['pelvis', 'spine_02', 0.170]];
  const NCAP = RODCAPS.length;
  const rodUF = new Float32Array((4 + NCAP * 4) * 4), rodUI = new Uint32Array(rodUF.buffer);
  const rodUBO = device.createBuffer({ size: rodUF.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
  const rodCapPrev = [];
  let rodTick = 0, rodAir = 0;
  function writeRods() {
    const dt = UF[UOFF.res + 3];
    const on = RODS_ON && !prof.noRods && player.on;
    const eye = camBasis.eye;
    // (from far off a rod cannot be told from a blade without one: the ring fades out as the eye draws away)
    const k = on ? 1 - sstep(30, 45, Math.hypot(eye[0] - player.x, eye[1] - player.y, eye[2] - player.z)) : 0;
    if (dt > 0) rodTick++;
    // (when he comes down from a jump the grass round his feet is knocked outward, harder the longer he was in the air)
    let land = 0;
    if (player.air) rodAir += dt; else if (dt > 0) { if (rodAir > 0.15) land = clamp(rodAir * 7 / 5.2, 0.4, 1.5); rodAir = 0; }
    rodUF.fill(0);
    rodUF.set([player.x, player.z, RING_R, k, Math.min(dt, 0.05), num('rodset', 0.5), 0, num('rodflut', 1), player.x, player.y + 0.9, player.z, 1.25, player.x, player.z, on ? land : 0, num('rodlean', 1)], 0);
    rodUI[6] = rodTick;
    if (on) RODCAPS.forEach(([a, b, r], i) => {
      const A = jointPos(a), B = jointPos(b);
      let P = rodCapPrev[i];
      if (!P || Math.hypot(A[0] - P[0][0], A[1] - P[0][1], A[2] - P[0][2]) > 0.6) P = [A, B];      // (he was moved, not walked)
      rodUF.set([P[0][0], P[0][1], P[0][2], r + 0.015, P[1][0], P[1][1], P[1][2], 0, A[0], A[1], A[2], 0, B[0], B[1], B[2], 0], 16 + i * 16);
      if (dt > 0) rodCapPrev[i] = [A, B];
    });
    device.queue.writeBuffer(rodUBO, 0, rodUF);
  }
  const RODFN = /* wgsl */`
    struct Rod { a: vec4f, b: vec4f, c: vec4f, crease: vec2f, tag: u32, tick: u32 };      // a: middle, its speed x   b: its speed y z, tip x y   c: tip z, its speed
    struct RodU {
      ring: vec4f,      // the walker x, z; radius of the ring (m); how far rods count (0: none)
      step: vec4f,      // dt (0: paused); how much of a held pose becomes set; the number of this step (as bits); how much flutter
      box: vec4f,       // the middle of his body; how far from it a limb can be (m)
      land: vec4f,      // where he has just landed from a jump x, z; how hard (0: he has not); how much blades press on those they lie over
      cap: array<vec4f, ${NCAP * 4}>,      // for each capsule: end a last frame (w: radius), end b last frame, end a now, end b now
    };
    @group(2) @binding(6) var<storage, read_write> rods: array<Rod>;
    @group(2) @binding(7) var<uniform> RU: RodU;
    @group(2) @binding(8) var<storage, read_write> leanSum: array<atomic<i32>>;
    // add v to the sums of the cell that p lies in
    fn leanAdd(p: vec2f, v: vec3f) {
      let c = vec2i(floor(p / U.inter.x));
      let i = (u32(c.x & ${TRN - 1}) + u32(c.y & ${TRN - 1}) * ${TRN}u) * 4u;
      let q = vec3i(v * 1024.0);
      atomicAdd(&leanSum[i], q.x); atomicAdd(&leanSum[i + 1u], q.y); atomicAdd(&leanSum[i + 2u], q.z);
    }
    // (ported from the stress-tested model, rod-patched.js: the "PATCH n" notes say what each change is for)
    const R_T0 = 0.60;        // s: period of a small swing of the middle at a length of R_HREF
    const R_HREF = 0.6;
    const R_Z1 = 0.30;        // damping ratio of the middle
    const R_K2 = 2.2;         // the tip's own spring is this many times quicker
    const R_Z2 = 0.40;        // damping ratio of the tip about the place the middle carries it to
    const R_W1 = 0.25;        // share of a correction to the upper length taken by the middle
    const R_YMIN = 0.01;      // m above the ground: nothing goes lower ...
    const R_YMINH = 0.06;     // ... or this share of the blade's length if that is less (PATCH 6: short blades in wind)
    const R_VMAX = 10.0;      // m/s: nothing is faster
    const R_VHIT = 8.0;       // m/s: the most a touch can give a point (PATCH 4)
    const R_VTURN = 12.0;     // m/s: a touch moves a point no faster than this plus the capsule's speed / R_LEVMIN (PATCH 10)
    const R_ROOF = 0.06;      // m: a point on the ground with a capsule's surface this near stays there (PATCH 11)
    const R_MU = 1.5;         // a tip its spring presses on the ground slides only if pulled sideways harder than this times the press
    const R_REACH = 0.8;      // the tip is never nearer its root than this share of h (PATCH 8)
    const R_FRIC = 12.0;      // 1/s: how fast a point in contact takes up the capsule's sideways speed
    const R_PROW = 0.6;       // a moving capsule parts the grass to its sides
    const R_LEVMIN = 0.35;    // a touch near the root moves the point faster than the capsule: not more than 1 / this
    const R_SETIN = 0.8;      // s: time to take a set while held
    const R_SETOUT = 8.7;     // s: the set's e-fold of recovery (95% gone after 26 s)
    // not a number, or infinite: read from the bits (a compiler may take it that NaN never happens and fold a comparison)
    fn notNum(x: f32) -> bool { return (bitcast<u32>(x) & 0x7f800000u) == 0x7f800000u; }
    // a bend that is not a number, or wild, is read as none (PATCH 5)
    fn cleanB(b: vec2f, lim: f32) -> vec2f {
      var o = b;
      if (notNum(o.x) || abs(o.x) >= lim) { o.x = 0.0; }
      if (notNum(o.y) || abs(o.y) >= lim) { o.y = 0.0; }
      return o;
    }
    // the ground under a rod slopes: it is worked out in a frame sheared so that the ground is level
    fn shearTo(p: vec3f, g: vec2f) -> vec3f { return vec3f(p.x, p.y - dot(g, p.xz), p.z); }
    fn shearFrom(p: vec3f, g: vec2f) -> vec3f { return vec3f(p.x, p.y + dot(g, p.xz), p.z); }
    // where the middle and the tip of the stateless curve stand for a bend b (metres from the root)
    struct Pose { R1: vec3f, R2: vec3f };
    fn restPose(b: vec2f, h: f32) -> Pose {
      let m = length(b);
      let d = select(vec2f(1.0, 0.0), b / max(m, 1e-5), m > 1e-4);
      let ang = min(1.25 * m, 1.5); let a1 = 0.30 * ang;
      let hor1 = h * (0.29 * sin(a1) + 0.25 * sin(ang));
      return Pose(vec3f(d.x * hor1, h * (0.29 * cos(a1) + 0.25 * cos(ang)), d.y * hor1), vec3f(d.x * h * sin(ang), h * cos(ang), d.y * h * sin(ang)));
    }
    // the two chords (root to middle, middle to tip) of the stateless curve whose tip leans as this one does
    fn poseLengths(x2: vec3f, h: f32) -> vec2f {
      let l = max(length(x2), 1e-6);
      let ang = min(acos(clamp(x2.y / l, -1.0, 1.0)), 1.5);
      let q = cos(0.7 * ang);
      return h * sqrt(vec2f(0.1466 + 0.145 * q, 0.6466 - 0.435 * q));
    }
    // the exact step of a damped spring over t: y' = x y + y v, v' = z y + w v
    fn osc(w: f32, z: f32, t: f32) -> vec4f {
      let wd = w * sqrt(1.0 - z * z);
      let e = exp(-z * w * t); let c = cos(wd * t); let s = sin(wd * t);
      let k = z * w / wd;
      return vec4f(e * (c + k * s), e * s / wd, -e * s * w * w / wd, e * (c - k * s));
    }
    // the point of a capsule's axis (A + AB t) nearest to the chord O..X, and whether it is an inner point of the axis
    // (the side of a cylinder cannot be left along its own length). The parallel test is 1e-4, not the model's 1e-6:
    // in f32 the cancellation in den is about 1e-7 of aa e, and a calf beside an upright blade is near parallel all the time.
    struct Near { p: vec3f, inner: bool };
    fn axisNear(O: vec3f, X: vec3f, A: vec3f, AB: vec3f) -> Near {
      let e = dot(AB, AB);
      if (e < 1e-10) { return Near(A, false); }
      let d1 = X - O; let rr = O - A;
      let aa = dot(d1, d1); let bb = dot(d1, AB); let cc = dot(d1, rr); let ff = dot(AB, rr);
      let den = aa * e - bb * bb;
      var s = 0.5;
      if (den > 1e-4 * aa * e) { s = clamp((bb * ff - cc * e) / den, 0.0, 1.0); }
      let t = clamp((bb * s + ff) / e, 0.0, 1.0);
      return Near(A + AB * t, t > 0.02 && t < 0.98);
    }
    // Keep the chord O..x (length L) out of a capsule by turning it about O. Seen from O the capsule
    // hides a cone of directions; a chord inside the cone is turned to the cone's edge. If the ground
    // is in the way it is laid on the ground where it was pointing, and held there (trodden).
    //   cap: how far the end may still be moved in this substep (PATCH 10)
    //   hint, useHint: for the lower chord, the way from the root to the tip (PATCH 2d)
    struct Hit { x: vec3f, lever: f32, e: vec3f, moved: f32, marks: u32 };      // marks: 1 touched, 2 held to the ground
    fn chordOut(O: vec3f, x: vec3f, L: f32, dOld: vec3f, A: vec3f, AB: vec3f, r: f32, dC: vec3f, yMin: f32, side: f32, g: vec3f, cap: f32, hint: vec3f, useHint: bool) -> Hit {
      var o: Hit; o.marks = 0u;
      let nr = axisNear(O, x, A, AB);
      let c = nr.p - O;
      let dc = max(length(c), 1e-6); let a = c / dc;
      let X = x - O; let d = X / max(length(X), 1e-6);
      let sh = min(r / dc, 1.0); let ch = sqrt(max(1.0 - sh * sh, 0.0));
      let reach = L >= dc * ch;
      var cosNeed = ch;
      if (!reach) { cosNeed = clamp((dc * dc + L * L - r * r) / (2.0 * dc * max(L, 1e-6)), -1.0, 1.0); }
      let da = dot(d, a);
      if (da <= cosNeed + 1e-6) { return o; }
      let sinNeed = sqrt(max(1.0 - cosNeed * cosNeed, 0.0));
      // which way round: straight away from the axis of the cone ...
      var perp = d - a * da; var pl = length(perp);
      // ... unless the capsule has jumped past the chord in this step: then back the way it came. The old side is
      // believed only if the chord really stood on a side then (PATCH 2a: a shoe coming down on a blade went through it).
      let cOld = c - dC; let lo = max(length(cOld), 1e-6); let aOld = cOld / lo;
      let rf = dOld - aOld * dot(dOld, aOld); let rl = length(rf);
      let refOk = rl > 0.5 * min(r / lo, 1.0);
      if (refOk && dot(rf, perp) < 0.0) { perp = rf; pl = rl; }
      else if (!refOk && useHint && pl < 0.5 * sinNeed) {
        // PATCH 2d: the lower chord with no old side, near the middle of the cone, goes the way the tip lies
        var pt = hint - a * dot(hint, a);
        if (nr.inner) {
          let n3 = cross(a, AB); let nn = dot(n3, n3); let sg = dot(n3, pt);
          if (nn > 1e-12 && sg * sg > 0.0025 * nn) { pt = n3 * (sg / nn); } else { pt = vec3f(0.0); }
        }
        let ptl = length(pt);
        if (ptl > pl) { perp = pt; pl = ptl; }
      }
      if (pl < 0.02) {
        // PATCH 2b: dead centre. Off the side of a capsule the way out is across it; off a ball or an end, the lean.
        var n3 = vec3f(0.0); if (nr.inner) { n3 = cross(a, AB); }
        let nl = length(n3);
        if (nl * nl > 1e-4 * dot(AB, AB)) {
          let sg = dot(n3, g); var sgn = side; if (abs(sg) > 0.05 * nl) { sgn = sign(sg); }
          perp = n3 * sgn; pl = nl;
        } else {
          perp = g - a * dot(g, a); pl = length(perp);
          if (pl < 1e-4) { perp = cross(a, vec3f(0.0, 0.0, 1.0)); pl = max(length(perp), 1e-6); }
        }
      }
      // PATCH 2c: whatever was chosen is made square to the cone's axis (or the new direction is not of unit length)
      perp = perp - a * dot(perp, a); pl = length(perp);
      if (pl < 1e-3) { perp = g - a * dot(g, a); pl = length(perp); }
      if (pl < 1e-3) { perp = cross(a, vec3f(0.0, 0.0, 1.0)); pl = length(perp); }
      if (pl < 1e-3) { perp = cross(a, vec3f(1.0, 0.0, 0.0)); pl = max(length(perp), 1e-6); }
      var t = perp / pl;
      // a moving capsule parts the grass to its sides
      let mv = length(dC.xz);
      if (mv > 1e-7) {
        let sd = vec3f(-dC.z / mv, 0.0, dC.x / mv);
        let ts = dot(t, sd);
        var sg = side; if (abs(ts) > 0.08) { sg = sign(ts); }
        t = t + (sd - a * dot(sd, a)) * (R_PROW * sg * mv / max(r, 1e-3));
        t = t / max(length(t), 1e-6);
      }
      var dn = a * cosNeed + t * sinNeed;
      var pinned = false;
      let dy = yMin - O.y;
      if (dn.y * L < dy) {
        // the ground is in the way: it lies where it was pointing, and stays there. A chord already on the ground
        // at the start of the substep keeps that heading (PATCH 3: under a standing foot it crept round).
        let down = dOld.y * L <= dy + 0.002;
        var q = d; if (down) { q = dOld; }
        var hx = q.x; var hz = q.z; var hh = length(vec2f(hx, hz));
        if (hh < 0.05) { hx = dn.x; hz = dn.z; hh = length(vec2f(hx, hz)); }
        if (hh < 1e-5) { hx = g.x; hz = g.z; hh = 1.0; }
        let rh = sqrt(max(L * L - dy * dy, 0.0)) / hh;
        dn = vec3f(hx * rh / L, dy / L, hz * rh / L);
        pinned = true;
      }
      var xn = O + dn * L;
      var e = xn - x; let el = length(e);
      if (el > 1e-7) { e = e / el; } else { e = -a; }
      // PATCH 10: a touch moves the end no further than its allowance for this substep (a chord is a rigid lever,
      // and a capsule reaching the root would ask for any speed at all); what is left is turned out next substep
      var moved = el;
      if (el > cap) {
        let q = X + e * cap; let ql = max(length(q), 1e-6);
        xn = O + q * (L / ql);
        if (xn.y < yMin) { xn.y = yMin; }
        pinned = false; moved = cap;
      }
      o.x = xn; o.e = e; o.moved = moved;
      o.lever = 1.0; if (reach) { o.lever = clamp(dc * ch / L, R_LEVMIN, 1.0); }
      o.marks = 1u; if (pinned) { o.marks = 3u; }
      return o;
    }
    // what a touch does to a point's speed: none of it left against the push, and it rubs along with the capsule.
    // A point pinned to the ground has none at all (PATCH 4), and a touch gives at most R_VHIT.
    fn touchVel(v0: vec3f, vc: vec3f, h: Hit, fricK: f32) -> vec3f {
      if ((h.marks & 2u) != 0u) { return vec3f(0.0); }
      var v = v0;
      let need = min(dot(vc, h.e) / h.lever, R_VHIT);
      let vn = dot(v, h.e);
      if (vn < need) { v += h.e * (need - vn); }
      let rel = v - vc;
      return v - (rel - h.e * dot(rel, h.e)) * fricK;
    }
    // capsule i a share f of the way through this frame, seen from the root in the sheared frame
    // (dC, its movement per substep, is filled in once a frame by rodStep)
    struct Cap { A: vec3f, r: f32, AB: vec3f, dC: vec3f };
    fn capAt(i: u32, f: f32, root: vec3f, g: vec2f) -> Cap {
      let a0 = RU.cap[i * 4u]; let b0 = RU.cap[i * 4u + 1u].xyz; let a1 = RU.cap[i * 4u + 2u].xyz; let b1 = RU.cap[i * 4u + 3u].xyz;
      var c: Cap;
      c.A = shearTo(mix(a0.xyz, a1, f) - root, g);
      c.AB = shearTo(mix(b0, b1, f) - root, g) - c.A;
      c.r = a0.w;
      return c;
    }
    // which capsules could reach a rod of length h rooted at root this frame (one bit each)
    fn capMask(root: vec3f, h: f32) -> u32 {
      var m = 0u;
      for (var i = 0u; i < ${NCAP}u; i++) {
        let a0 = RU.cap[i * 4u]; let b0 = RU.cap[i * 4u + 1u].xyz; let a1 = RU.cap[i * 4u + 2u].xyz; let b1 = RU.cap[i * 4u + 3u].xyz;
        let AB = b1 - a1; let q = a1 - root;
        let t = clamp(-dot(q, AB) / max(dot(AB, AB), 1e-12), 0.0, 1.0);
        let far = max(length(a1 - a0.xyz), length(b1 - b0));
        if (length(q + AB * t) <= 1.2 * h + a0.w + far) { m |= 1u << i; }
      }
      return m;
    }
    // is a capsule's surface within R_ROOF of the chord O..X ? (a chord lying on the ground then stays there: PATCH 11)
    fn roofed(O: vec3f, X: vec3f, cs: ptr<function, array<Cap, ${NCAP}>>, nc: u32) -> bool {
      for (var j = 0u; j < nc; j++) {
        let cp = (*cs)[j];
        let p = axisNear(O, X, cp.A, cp.AB).p; let d = X - O; let w = p - O;
        let t = clamp(dot(w, d) / max(dot(d, d), 1e-12), 0.0, 1.0); let q = w - d * t; let lim = cp.r + R_ROOF;
        if (dot(q, q) < lim * lim) { return true; }
      }
      return false;
    }
    struct RodS { x1: vec3f, v1: vec3f, x2: vec3f, v2: vec3f, crease: vec2f, hits: u32 };
    // one frame of a rod of length h whose rest is the stateless curve for bend bT (plus its set).
    // A rod no capsule can reach (mask 0) takes one substep a frame and none of the capsule work.
    fn rodStep(s0: RodS, h: f32, bT0: vec2f, laid: f32, dt0: f32, root: vec3f, grad: vec2f, side: f32, mask: u32) -> RodS {
      var s = s0;
      var dt = 1e-4; if (dt0 > 1e-4) { dt = min(dt0, 0.05); }      // (written so that a NaN gives 1e-4)
      let yMin = min(R_YMIN, R_YMINH * h);
      s.crease = cleanB(s.crease, 4.0);
      let bT = cleanB(bT0, 100.0);
      let rest = restPose(cleanB(bT + s.crease, 100.0), h);
      let R1 = shearTo(rest.R1, grad); let R2 = shearTo(rest.R2, grad);
      let u = R1 / max(length(R1), 1e-6); let D0 = R2 - R1;
      var n = 1u; if (mask != 0u) { n = clamp(u32(ceil(dt * 120.0 - 0.01)), 1u, 4u); }
      let nf = f32(n); let dts = dt / nf;
      let w1 = 6.2831853 / (R_T0 * sqrt(h / R_HREF));
      let o1 = osc(w1, mix(R_Z1, 0.85, laid), dts); let o2 = osc(w1 * R_K2, mix(R_Z2, 0.85, laid), dts);      // (under a heap of others it swings less)
      let fricK = 1.0 - 1.0 / (1.0 + R_FRIC * dts);
      var g = vec3f(u.x, 0.0, u.z); let gl = length(g);
      if (gl > 1e-3) { g = g / gl; } else { g = vec3f(1.0, 0.0, 0.0); }
      // the capsules that can reach it, in their fixed order, with how far each moves in a substep
      var cs: array<Cap, ${NCAP}>; var cid: array<u32, ${NCAP}>; var nc = 0u; var dCmax = 0.0;
      for (var i = 0u; i < ${NCAP}u; i++) {
        if ((mask & (1u << i)) == 0u) { continue; }
        let a0 = RU.cap[i * 4u].xyz; let b0 = RU.cap[i * 4u + 1u].xyz; let a1 = RU.cap[i * 4u + 2u].xyz; let b1 = RU.cap[i * 4u + 3u].xyz;
        cid[nc] = i;
        cs[nc].dC = shearTo((a1 - a0 + b1 - b0) * (0.5 / nf), grad);
        dCmax = max(dCmax, max(length(shearTo(a1 - a0, grad)), length(shearTo(b1 - b0, grad))) / nf);
        nc++;
      }
      let allow = R_VTURN * dts + dCmax / R_LEVMIN;      // PATCH 10: how far a touch may move the middle in a substep
      var x1 = s.x1; var v1 = s.v1; var x2 = s.x2; var v2 = s.v2;
      var hits = 0u;
      for (var k = 0u; k < n; k++) {
        let f1 = f32(k + 1u) / nf;
        let x1o = x1; let x2o = x2;
        for (var j = 0u; j < nc; j++) { let cp = capAt(cid[j], f1, root, grad); cs[j].A = cp.A; cs[j].AB = cp.AB; cs[j].r = cp.r; }
        // PATCH 11: a middle lying on the ground under a capsule is held: no spring, no speed
        var hold1 = false;
        if (nc > 0u && x1.y <= yMin + 0.002) {
          hold1 = roofed(vec3f(0.0), x1, &cs, nc);
          // (a blade lying flat with a capsule over its upper half stays flat as a whole. Without this the middle springs
          // up under a shoe that holds only the tip, tilts the upper half into the shoe, and is laid flat again, several
          // times a second: found by the check of the port, 2026-11-15)
          if (!hold1 && x2.y <= yMin + 0.002) { hold1 = roofed(x1, x2, &cs, nc); }
        }
        // the middle: a spring to its resting place
        var y = x1 - R1;
        if (hold1) { v1 = vec3f(0.0); }
        else {
          x1 = R1 + y * o1.x + v1 * o1.y;
          v1 = y * o1.z + v1 * o1.w;
        }
        // the tip: its resting place is carried round by the middle
        let xm = (x1o + x1) * 0.5;
        let w = xm / max(length(xm), 1e-6);
        let c = dot(u, w); let kx = cross(u, w);
        let T2 = xm + D0 * c + cross(kx, D0) + kx * (dot(kx, D0) / max(1.0 + c, 0.05));
        y = x2 - T2;
        // and a tip its spring presses on the ground has the ground's friction; under a capsule it is held (PATCH 11)
        var hold2 = false;
        if (x2.y <= yMin + 0.002) {
          hold2 = y.y > 0.003 && dot(y.xz, y.xz) < R_MU * R_MU * y.y * y.y;
          if (!hold2 && nc > 0u) { hold2 = roofed(x1, x2, &cs, nc); }
        }
        if (hold2) { v2 = vec3f(0.0); }
        else {
          x2 = T2 + y * o2.x + v2 * o2.y;
          v2 = y * o2.z + v2 * o2.w;
        }
        var Ls = poseLengths(x2, h);
        var d1o = x1o / max(length(x1o), 1e-6);
        var d2o = x2o - x1o; d2o = d2o / max(length(d2o), 1e-6);
        var left1 = allow; var left2 = 2.0 * allow;      // (the tip has the middle's movement to follow as well)
        var stale = false; var touch1 = false; var touch2 = false;
        for (var it = 0; it < 2; it++) {
          stale = false;
          // PATCH 9: a capsule can change the pose a lot in one pass, and the lengths belong to the pose
          if (it > 0 && nc > 0u) { Ls = poseLengths(x2, h); }
          let L1 = Ls.x; let L2 = Ls.y;
          // the lengths: the upper one shared out (none of it to a held middle), then the lower one, minding the ground
          var d = x2 - x1; var l = max(length(d), 1e-6); let corr = (l - L2) / l;
          var ws = R_W1; if (hold1) { ws = 0.0; }
          x1 += d * (corr * ws); x2 -= d * (corr * (1.0 - ws));
          l = length(x1);
          if (l > 1e-6) { x1 = x1 * (L1 / l); } else { x1 = u * L1; }
          if (x1.y < yMin || hold1) {      // (a held middle is kept exactly on the floor)
            let hl = length(x1.xz); let rh = sqrt(max(L1 * L1 - yMin * yMin, 0.0));
            if (hl > 1e-6) { x1 = vec3f(x1.x * rh / hl, yMin, x1.z * rh / hl); } else { x1 = vec3f(g.x * rh, yMin, g.z * rh); }
          }
          // his limbs against the lower chord (turns the middle about the root). PATCH 13: pushed opposite ways by
          // two of them in one pass, it goes back to where it was at the start of the substep, with no speed.
          var eA = vec3f(0.0); var nA = 0u; var sq = false;
          let hint = x2 / max(length(x2), 1e-6);
          for (var j = 0u; j < nc; j++) {
            let cp = cs[j];
            let hit = chordOut(vec3f(0.0), x1, L1, d1o, cp.A, cp.AB, cp.r, cp.dC, yMin, side, g, left1, hint, true);
            if ((hit.marks & 1u) == 0u) { continue; }
            left1 = max(left1 - hit.moved, 0.0); if (hit.moved > 0.02 * h) { stale = true; }
            x1 = hit.x; v1 = touchVel(v1, cp.dC / dts, hit, fricK);
            hits++; touch1 = true;
            if (hit.moved > 1e-4) { if (nA > 0u && dot(eA, hit.e) < -0.2) { sq = true; } if (nA == 0u) { eA = hit.e; } nA++; }
          }
          if (sq) { x1 = d1o * L1; v1 = vec3f(0.0); if (x1.y < yMin) { x1.y = yMin; } }
          // the upper length again, the tip only, minding the ground
          d = x2 - x1; l = length(d);
          if (l > 1e-6) { d = d * (L2 / l); } else { d = vec3f(0.0, L2, 0.0); }
          if (x1.y + d.y < yMin || hold2) {
            let dy = yMin - x1.y;
            let hl = length(d.xz); let rh = sqrt(max(L2 * L2 - dy * dy, 0.0));
            if (hl > 1e-6) { d = vec3f(d.x * rh / hl, dy, d.z * rh / hl); } else { d = vec3f(g.x * rh, dy, g.z * rh); }
          }
          x2 = x1 + d;
          // his limbs against the upper chord (turns the tip about the middle)
          eA = vec3f(0.0); nA = 0u; sq = false;
          for (var j = 0u; j < nc; j++) {
            let cp = cs[j];
            let hit = chordOut(x1, x2, L2, d2o, cp.A, cp.AB, cp.r, cp.dC, yMin, side, g, left2, vec3f(0.0), false);
            if ((hit.marks & 1u) == 0u) { continue; }
            left2 = max(left2 - hit.moved, 0.0); if (hit.moved > 0.02 * h) { stale = true; }
            x2 = hit.x; v2 = touchVel(v2, cp.dC / dts, hit, fricK);
            touch2 = true;
            if ((hit.marks & 2u) != 0u && x1.y > yMin + 0.002) {
              // PATCH 7: trodden at the tip while the middle still stands: the whole blade goes down, pointing at
              // where its tip is held (it would otherwise run down through the foot, or fold back behind it)
              let tl = length(x2.xz);
              if (tl > 0.15 * h) {
                let ux = x2.x / tl; let uz = x2.z / tl; let rh = sqrt(max(L1 * L1 - yMin * yMin, 0.0));
                x1 = vec3f(ux * rh, yMin, uz * rh); x2 = vec3f(x1.x + ux * L2, yMin, x1.z + uz * L2);
                v1 = vec3f(0.0); stale = true;
                d1o = x1 / max(L1, 1e-6); d2o = vec3f(ux, 0.0, uz);
              }
            }
            hits++;
            if (hit.moved > 1e-4) { if (nA > 0u && dot(eA, hit.e) < -0.2) { sq = true; } if (nA == 0u) { eA = hit.e; } nA++; }
          }
          if (sq) {
            var q = x2o - x1; let ql = length(q);
            if (ql > 1e-6) { q = q * (L2 / ql); } else { q = d2o * L2; }
            x2 = x1 + q; v2 = vec3f(0.0);
            if (x2.y < yMin) { x2.y = yMin; }
          }
          // PATCH 8: the fold limit: the tip stays R_REACH h or more from the root, unless both chords are being crushed.
          // (Free motion never comes near it, so a rod no capsule can reach skips it.)
          let rho = R_REACH * h; let r2 = dot(x2, x2);
          if (nc > 0u && r2 < rho * rho && !(touch1 && touch2)) {
            stale = true;
            if (touch2) {
              // a capsule placed the tip: the middle gives way (the whole blade bows over)
              let rl = sqrt(max(r2, 0.0));
              var u2 = x1 / max(length(x1), 1e-6); if (rl > 1e-4) { u2 = x2 / rl; }
              if (u2.y * rho < yMin) {
                let hl = max(length(u2.xz), 1e-6); let rh = sqrt(max(rho * rho - yMin * yMin, 0.0));
                u2 = vec3f(u2.x / hl * rh / rho, yMin / rho, u2.z / hl * rh / rho);
              }
              let aa = (L1 * L1 - L2 * L2 + rho * rho) / (2.0 * rho); let hh = sqrt(max(L1 * L1 - aa * aa, 0.0));
              var nq = x1 - u2 * dot(x1, u2); var nl = length(nq);
              if (nl < 1e-4) { nq = vec3f(0.0, 1.0, 0.0) - u2 * u2.y; nl = length(nq); }
              if (nl < 1e-4) { nq = g; nl = 1.0; }
              x1 = u2 * aa + nq * (hh / nl);
              if (x1.y < yMin) { x1.y = yMin; }
              x2 = u2 * rho;
              let vn = dot(v2, u2); if (vn < 0.0) { v2 -= u2 * vn; }
            } else {
              // otherwise the tip is turned about the middle, straightening the blade
              let cf = clamp((rho * rho - L1 * L1 - L2 * L2) / max(2.0 * L1 * L2, 1e-9), -1.0, 1.0); let sf = sqrt(max(1.0 - cf * cf, 0.0));
              let e1 = x1 / max(length(x1), 1e-6); let d2 = x2 - x1;
              var wq = d2 - e1 * dot(d2, e1); var wl = length(wq);
              if (wl < 1e-4) { wq = g - e1 * dot(g, e1); wl = length(wq); }
              if (wl < 1e-4) { wq = vec3f(0.0, 1.0, 0.0) - e1 * e1.y; wl = max(length(wq), 1e-6); }
              var dn = e1 * cf + wq * (sf / wl);
              if (x1.y + dn.y * L2 < yMin) {
                let dy = yMin - x1.y; let hl = max(length(dn.xz), 1e-6); let rh = sqrt(max(L2 * L2 - dy * dy, 0.0));
                dn = vec3f(dn.x / hl * rh / L2, dy / L2, dn.z / hl * rh / L2);
              }
              let xn = x1 + dn * L2;
              var e = xn - x2; let el = length(e);
              if (el > 1e-7) { e = e / el; let vn = dot(v2, e); if (vn < 0.0) { v2 -= e * vn; } }
              x2 = xn;
            }
          }
        }
        // PATCH 9 (second half): the last pass moved a point far: both chords to the lengths of the pose it is in now
        if (stale) {
          let Lp = poseLengths(x2, h);
          let d = x2 - x1; let l2 = max(length(d), 1e-6); let l1 = max(length(x1), 1e-6);
          x1 = x1 * (Lp.x / l1); if (x1.y < yMin) { x1.y = yMin; }
          x2 = x1 + d * (Lp.y / l2); if (x2.y < yMin) { x2.y = yMin; }
        }
        // the speeds: take out what runs against the lengths and the ground
        var nrm = x2 - x1; nrm = nrm / max(length(nrm), 1e-6);
        var vr = dot(v2 - v1, nrm);
        v1 += nrm * (vr * R_W1); v2 -= nrm * (vr * (1.0 - R_W1));
        let n1 = x1 / max(length(x1), 1e-6);
        v1 -= n1 * dot(v1, n1);
        vr = dot(v2 - v1, nrm);
        v2 -= nrm * vr;
        if (hold1 && !touch1) { v1 = vec3f(0.0); }      // held and nothing pushed it: it has not moved
        if (hold2 && !touch2) { v2 = vec3f(0.0); }
        // PATCH 1: on the ground is read from where the point ends (within 2 mm of the floor), not from a flag
        if (x1.y <= yMin + 0.002 && v1.y < 0.0) { v1.y = 0.0; }
        if (x2.y <= yMin + 0.002 && v2.y < 0.0) { v2.y = 0.0; }
        var sp = length(v1); if (sp > R_VMAX) { v1 *= R_VMAX / sp; }
        sp = length(v2); if (sp > R_VMAX) { v2 *= R_VMAX / sp; }
      }
      // the set: taken while something holds it, let go slowly afterwards
      if (hits > 0u) {
        let hl = length(x2.xz); let l = max(length(x2), 1e-6);
        let m = acos(clamp(x2.y / l, -1.0, 1.0)) / 1.25;
        var a = vec2f(0.0); if (hl > 1e-6) { a = x2.xz / hl * m; }
        s.crease += (RU.step.y * (a - bT) - s.crease) * (dt / (R_SETIN + dt));
      } else { s.crease *= R_SETOUT / (R_SETOUT + dt); }
      // PATCH 5: nothing that is not a number is ever written
      let q = dot(x1, x1) + dot(x2, x2) + dot(v1, v1) + dot(v2, v2);
      if (notNum(q) || q >= 1e9) { x1 = R1; x2 = R2; v1 = vec3f(0.0); v2 = vec3f(0.0); }
      let cq = abs(s.crease.x) + abs(s.crease.y);
      if (notNum(cq) || cq >= 8.0) { s.crease = vec2f(0.0); }
      s.x1 = x1; s.v1 = v1; s.x2 = x2; s.v2 = v2; s.hits = hits;
      return s;
    }
    // the set the trodden grass has taken at p (the walker's grid)
    // (and, in z and w, how far the rods lying over p are pushed off their own rest, on average)
    fn setAt(p: vec2f) -> vec4f {
      let span = U.inter.x * U.inter.y;
      let e = abs(p - (U.inter.zw + U.inter.y * 0.5) * U.inter.x);
      if (max(e.x, e.y) > span * 0.48) { return vec4f(0.0); }
      return textureSampleLevel(setTex, sampRep, p / span, 0.0);
    }
  `;
  const LGen = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.COMPUTE, buffer: { type: 'storage' } }, { binding: 1, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 2, visibility: SS.COMPUTE, buffer: { type: 'storage' } }, { binding: 3, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 4, visibility: SS.COMPUTE, buffer: { type: 'uniform' } }, { binding: 5, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 6, visibility: SS.COMPUTE, buffer: { type: 'storage' } }, { binding: 7, visibility: SS.COMPUTE, buffer: { type: 'uniform' } },
    { binding: 8, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
  ] });
  const bgGen = lvUBO.map((u) => bgOf(LGen, [bladeBufs[0], bladeBufs[1], bladeBufs[2], bladeArgs, u, flowerBuf, rodBuf, rodUBO, leanBuf]));
  const genWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${MEADOW}
    ${BLADE}
    ${WINDFN}
    ${BENDFN}
    ${RODFN}
    struct Lv { origin: vec2i, level: u32, rodBase: u32, cell: f32, radius: f32, p2: f32, p3: f32 };
    struct Args { a: array<atomic<u32>, 24> };
    @group(2) @binding(5) var<storage, read_write> bFl: array<Blade>;
    @group(2) @binding(0) var<storage, read_write> bHi: array<Blade>;
    @group(2) @binding(1) var<storage, read_write> bMid: array<Blade>;
    @group(2) @binding(2) var<storage, read_write> bLo: array<Blade>;
    @group(2) @binding(3) var<storage, read_write> args: Args;
    @group(2) @binding(4) var<uniform> LV: Lv;
    @compute @workgroup_size(8, 8)
    fn gen(@builtin(global_invocation_id) gid: vec3u) {
      let N = u32(U.grass.y);
      if (gid.x >= N || gid.y >= N) { return; }
      let cell = LV.origin + vec2i(gid.xy);
      let h0 = pcg((bitcast<u32>(cell.x) * 73856093u) ^ pcg(bitcast<u32>(cell.y) * 19349663u + LV.level * 83492791u));
      let h1 = pcg(h0); let h2 = pcg(h1); let h3 = pcg(h2); let h4 = pcg(h3); let h5 = pcg(h4);
      let xz = (vec2f(cell) + vec2f(u01(h0), u01(h1))) * LV.cell;
      let dc = xz - U.camPos.xz;
      if (dot(dc, dc) > LV.radius * LV.radius) { return; }
      let cl = cabLocal(xz); if (cl.y < ${f1(CLIFF_Z + 0.35)}) { return; }
      let y = hAt(xz);
      if (y < YW - 0.55) { return; }
      let mid = vec3f(xz.x, y + 0.45, xz.y);
      let rr = -1.7;
      let seen = !(dot(U.fr0.xyz, mid) + U.fr0.w < rr || dot(U.fr1.xyz, mid) + U.fr1.w < rr || dot(U.fr2.xyz, mid) + U.fr2.w < rr || dot(U.fr3.xyz, mid) + U.fr3.w < rr);
      // inside the ring round the walker a blade is a rod, and goes on moving whether or not the eye is on it
      let r5 = u01(h5);
      let rW = distance(xz, RU.ring.xy);
      let Ri = RU.ring.z - 0.5 * r5;                        // (each blade has its own edge to the ring, so the edge is not a circle)
      let isRod = RU.ring.w > 0.0 && rW < Ri;
      if (!seen && !isRod) { return; }
      let d = distance(mid, U.camPos.xyz);
      // each blade has its own distance at which it is left out
      let keep = LV.radius * (0.5 + 0.5 * u01(h2));
      if (d > keep) { return; }
      var yk = 1.0; if (dot(cl, cl) < 2500.0) { yk = yardGrass(cl); if (yk < 0.12) { return; } }
      let g = groundAt(xz, y);
      let r3 = u01(h3); let r4 = u01(h4);
      let isReed = g.reed > 0.15 + 0.7 * r5;
      if (g.grass < 0.04 && !isReed) { return; }
      if (y < YW - 0.02 && !isReed) { return; }
      // blades grow in tufts: those of one tuft share a height, a lean and a shade of green
      let csz = 0.85; let cq = xz / csz; let ci = floor(cq);
      var best = 1e9; var bid = vec2f(0.0); var bc = vec2f(0.0);
      for (var j = -1; j <= 1; j++) { for (var i = -1; i <= 1; i++) {
        let c = ci + vec2f(f32(i), f32(j)); let cp = (c + 0.15 + 0.7 * hash22(c)) * csz; let dd = dot(cp - xz, cp - xz);
        if (dd < best) { best = dd; bid = c; bc = cp; }
      } }
      let ch = hash22(bid + vec2f(17.0, 5.0)); let ch2 = hash22(bid + vec2f(3.0, 71.0));
      var kind = 0u;
      // the meadow is lumpy: knee-high swells a few paces across, and here and there a tuft the others overtop
      let swell = nz(xz / 5.7).r * 0.65 + nz(xz / 2.1 + vec2f(0.4, 0.8)).g * 0.35;
      let low = step(0.80, ch2.y);
      var height = (0.15 + 0.60 * g.grass) * (0.62 + 0.50 * swell + 0.30 * ch.x) * (1.0 - 0.45 * low) * (0.72 + 0.46 * r3) * U.grass.z * yk * (1.0 - 0.55 * U.air.z);      // (the snow bows it)
      let buried = snowField(xz).x;
      var width = U.grass.w * (0.75 + 0.5 * r4);
      var stiff = 1.0;
      // here and there a taller stalk with a seed head
      if (g.grass > 0.45 && r5 > 0.982) { kind = 1u; height *= 1.38; width *= 0.9; stiff = 0.8; }
      if (isReed) { kind = 2u; height = (0.85 + 0.75 * r3) * (0.8 + 0.4 * ch.x); width = U.grass.w * 1.6; stiff = 0.55; }
      // and flowers, on stems that stand a little above the grass round them
      let r6 = u01(pcg(h5));
      var fkind = 0u;
      if (kind == 0u && r6 < 0.030 * flowerDensity(xz, g)) {
        kind = 3u; fkind = flowerKind(xz, r4);
        height = height * 1.12 + 0.07; width *= 0.55; stiff = 0.9;
      }
      // the blade shrinks into the ground over the last stretch before it is left out
      if (buried > 0.0 && height * 0.92 < buried + 0.05) { return; }
      let hFull = height;
      let fade = smoothstep(keep, keep * 0.86, d);
      height *= 0.35 + 0.65 * fade;
      // how it stands: a lean it shares with its tuft, a lean of its own, and the wind
      let la = ch.y * 6.2831853; let ra = r4 * 6.2831853;
      let tall = sat(height / 0.8);
      var bend = vec2f(cos(la), sin(la)) * (0.10 + 0.22 * ch2.x) * (0.5 + 0.7 * tall) + vec2f(cos(ra), sin(ra)) * 0.13;
      if (kind == 2u) { bend *= 0.35; }
      let lean0 = bend;
      // the wind: the spring where it stands, read a moment late and a little to one side, so no two blades move as one
      let wq = bendAt(xz + (vec2f(r3, r5) - 0.5) * 1.8 + (ch - 0.5) * 1.4, 0.02 + 0.10 * r4);
      let wb = wq.xy;
      let wl = length(wb);
      let t = U.camPos.w;
      // flutter: quicker in short blades, stronger in a gust
      let wdir = wb / max(wl, 1e-4);
      let ph = r3 * 43.0 + dot(xz, wdir) * 1.7;
      let om = (4.5 + 5.0 * r4) / (0.5 + tall);
      let fl = (sin(t * om + ph) * 0.6 + sin(t * om * 2.3 + ph * 1.7) * 0.4) * (0.04 + 0.26 * wl + 0.10 * wq.z) * (0.4 + 0.9 * sat(U.wind.z / 8.0));
      bend += (wb * (1.0 + 0.5 * fl) + vec2f(-wdir.y, wdir.x) * fl * 0.6) * stiff * (0.55 + 0.65 * tall);
      // where the walker has been, the grass is laid over his way and held down
      let tr = trampleAt(xz);
      bend = bend * (1.0 - 0.85 * sat(tr.z)) + tr.xy * (0.8 + 0.4 * r4);
      var cv = bendCurve(bend);
      var marks = 0u;
      if (isRod) {
        let M = ${ROD_M}u >> LV.level;
        let slot = LV.rodBase + (bitcast<u32>(cell.x) & (M - 1u)) + (bitcast<u32>(cell.y) & (M - 1u)) * M;
        let tag = h0 | 1u;
        let dtR = RU.step.x; let tickNow = bitcast<u32>(RU.step.z);
        let root = vec3f(xz.x, y, xz.y);
        let n4 = nrmAt(xz);
        let grad = -n4.xz / max(n4.y, 0.25);
        let st = rods[slot];
        var rs: RodS;
        rs.x1 = st.a.xyz; rs.v1 = vec3f(st.a.w, st.b.xy); rs.x2 = vec3f(st.b.zw, st.c.x); rs.v2 = st.c.yzw; rs.crease = st.crease; rs.hits = 0u;
        var want = tickNow; if (dtR > 0.0) { want = tickNow - 1u; }
        // a state that is not a blade (not a number, further than 4 lengths from its root, faster than 1000 m/s) is lost
        // (PATCH 5; read from the bits, as a compiler may fold a comparison that only a NaN fails)
        let far = 16.0 * hFull * hFull;
        let sum = dot(rs.x1, rs.x1) + dot(rs.v1, rs.v1) + dot(rs.x2, rs.x2) + dot(rs.v2, rs.v2) + dot(rs.crease, rs.crease);
        let wild = notNum(sum) || dot(rs.x1, rs.x1) >= far || dot(rs.x2, rs.x2) >= far || dot(rs.v1, rs.v1) >= 1e6 || dot(rs.v2, rs.v2) >= 1e6 || dot(rs.crease, rs.crease) >= 16.0;
        if (st.tag != tag || st.tick != want || wild) {
          // new to the ring (or lost): it starts in the pose it is being drawn in (a bend that is not a number: upright)
          let rp = restPose(cleanB(bend, 100.0), hFull);
          rs.x1 = shearTo(rp.R1, grad); rs.x2 = shearTo(rp.R2, grad); rs.v1 = vec3f(0.0); rs.v2 = vec3f(0.0); rs.crease = vec2f(0.0);
          marks |= 1u;
          atomicAdd(&args.a[17], 1u);
        }
        {
          // where it would rest: its own lean, and what a steady wind of this strength would add. (Not the
          // spring on the wind grid, which blades without state read: the rod's own weight makes the lag and the swing.)
          let Wf = textureSampleLevel(windTex, sampRep, (xz + (vec2f(r3, r5) - 0.5) * 1.8 + (ch - 0.5) * 1.4) / (U.windF.x * U.windF.y), 0.0);
          let we = windEq(Wf.xy); let wel = length(we); let wed = we / max(wel, 1e-4);
          let phR = r3 * 43.0 + dot(xz, wed) * 1.7;
          let flR = (sin(t * om + phR) * 0.6 + sin(t * om * 2.3 + phR * 1.7) * 0.4) * (0.04 + 0.26 * wel + 0.10 * Wf.z) * (0.4 + 0.9 * sat(U.wind.z / 8.0)) * RU.step.w;
          var bR = lean0 + (we * (1.0 + 0.5 * flR) + vec2f(-wed.y, wed.x) * flR * 0.6) * stiff * (0.55 + 0.65 * tall);
          // where he has been the grass has taken a set: that is where it rests now
          let sn = setAt(xz + (vec2f(r4, r3) - 0.5) * 0.035);
          bR = bR * (1.0 - 0.85 * sat(length(sn.xy))) + sn.xy * (0.8 + 0.4 * r4);
          // what lies over it presses it the same way
          let laid = smoothstep(0.12, 0.45, length(sn.zw)) * RU.land.w;
          if (dtR > 0.0) {
            var mask = 0u;
            if (distance(root, RU.box.xyz) < RU.box.w + hFull) { mask = capMask(root, hFull); }
            var side = -1.0; if ((h3 & 1u) == 1u) { side = 1.0; }
            if (RU.land.z > 0.0) {
              let dl = xz - RU.land.xy; let rl = length(dl);
              if (rl < 1.2) {
                let kk = 3.5 * RU.land.z * (1.0 - rl / 1.2) * (1.0 - rl / 1.2); let od = dl / max(rl, 0.05);
                rs.v1 += vec3f(od.x, 0.0, od.y) * (kk * 0.5); rs.v2 += vec3f(od.x, 0.0, od.y) * kk;
              }
            }
            rs = rodStep(rs, hFull, bR + sn.zw * (0.6 * laid), laid, dtR, root, grad, side, mask);
            rods[slot] = Rod(vec4f(rs.x1, rs.v1.x), vec4f(rs.v1.yz, rs.x2.xy), vec4f(rs.x2.z, rs.v2), rs.crease, tag, tickNow);
            if (rs.hits > 0u) { marks |= 2u; atomicAdd(&args.a[18], 1u); }
          }
          // what it adds to the heap: how far it is off where it would rest alone, laid where its middle and its tip are
          let tl = max(length(rs.x2), 1e-6); let thl = length(rs.x2.xz);
          var bNow = vec2f(0.0); if (thl > 1e-5) { bNow = rs.x2.xz / thl * (acos(clamp(rs.x2.y / tl, -1.0, 1.0)) * 0.8); }
          let dev = (bNow - bR) * (hFull * 0.5);
          leanAdd(xz + rs.x1.xz, vec3f(dev, hFull * 0.5)); leanAdd(xz + rs.x2.xz, vec3f(dev, hFull * 0.5));
        }
        atomicAdd(&args.a[16], 1u);
        // the rod's pose, mixed into the stateless one over the ring's outer metre
        let wRod = (1.0 - smoothstep(Ri - 1.0, Ri, rW)) * RU.ring.w;
        var c3 = 2.0 * rs.x1 - 0.5 * rs.x2; c3.y = max(c3.y, 0.0);
        cv.mid = mix(cv.mid, shearFrom(c3, grad) / hFull, wRod);
        cv.tip = mix(cv.tip, shearFrom(rs.x2, grad) / hFull, wRod);
        marks |= u32(wRod * 63.0) << 2u;
      }
      if (!seen) { return; }
      // wider with distance, to keep the cover up as blades are left out
      width *= max(1.0, d / (U.lod.x * 0.62));
      var rec: Blade;
      rec.pos = vec3f(xz.x, y - 0.01, xz.y); rec.height = height;
      rec.tip = cv.tip.xz; rec.tipY = cv.tip.y; rec.mid = cv.mid; rec.width = width;
      rec.face = r5 * 6.2831853;
      var tip = grassTip(xz, g.dry) * (0.82 + 0.36 * ch2.y) * (0.9 + 0.2 * r3);
      tip = mix(tip, vec3f(0.40, 0.40, 0.15), step(0.955, r4) * 0.65);                // a few blades have gone to straw
      rec.tint = pack4x8unorm(vec4f(tip * 1.6, g.dry));
      rec.misc = kind | (fkind << 8u) | (marks << 16u);
      // a blade on the far side of its tuft from the sun, or lower than those round it, stands in their shade
      let side = dot(xz - bc, U.sunDir.xz) / (csz * 0.5);
      let hollow = smoothstep(0.30, 0.62, swell) * (1.0 - 0.35 * low);
      let own = (0.80 + 0.20 * smoothstep(-0.7, 0.5, side)) * (0.62 + 0.38 * hollow);
      rec.shade = cloudShade(rec.pos) * shadowAt(rec.pos + vec3f(0.0, height * 0.6, 0.0)) * own;
      rec.rnd = r3;
      if (d < U.lod.y * (0.85 + 0.3 * r5)) { let i = atomicAdd(&args.a[1], 1u); if (i < ${CAP[0]}u) { bHi[i] = rec; } }
      else if (d < U.lod.z * (0.85 + 0.3 * r5)) { let i = atomicAdd(&args.a[5], 1u); if (i < ${CAP[1]}u) { bMid[i] = rec; } }
      else { let i = atomicAdd(&args.a[9], 1u); if (i < ${CAP[2]}u) { bLo[i] = rec; } }
      if (kind == 3u) { let i = atomicAdd(&args.a[13], 1u); if (i < ${CAPF}u) { bFl[i] = rec; } }
    }
    // (a list may have been offered more blades than it holds: draw only what was written)
    @compute @workgroup_size(1)
    fn clampCounts() {
      atomicStore(&args.a[1], min(atomicLoad(&args.a[1]), ${CAP[0]}u));
      atomicStore(&args.a[5], min(atomicLoad(&args.a[5]), ${CAP[1]}u));
      atomicStore(&args.a[9], min(atomicLoad(&args.a[9]), ${CAP[2]}u));
      atomicStore(&args.a[13], min(atomicLoad(&args.a[13]), ${CAPF}u));
    }
  `;
  const mGen = shader(genWGSL, 'grass-gen');
  const pGen = device.createComputePipeline({ layout: mkLayout(L0, LScene, LGen), compute: { module: mGen, entryPoint: 'gen' } });
  const pClamp = device.createComputePipeline({ layout: mkLayout(L0, LScene, LGen), compute: { module: mGen, entryPoint: 'clampCounts' } });

  const LBlade = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.VERTEX, buffer: { type: 'read-only-storage' } }] });
  const bgBlade = bladeBufs.map((b) => bgOf(LBlade, [b]));
  const bladeWGSL = (segs) => /* wgsl */`
    ${G0}
    ${MEADOW}
    ${BLADE}
    @group(2) @binding(0) var<storage, read> blades: array<Blade>;
    struct BV {
      @builtin(position) pos: vec4f,
      @location(0) wp: vec3f,
      @location(1) nrm: vec3f,
      @location(2) col: vec3f,
      @location(3) uvt: vec3f,      // across the blade (-1..1), along it (0 root .. 1 tip), how close it is (1 near .. 0 far)
      @location(4) lit: vec4f,      // direct light reaching it, shade from its neighbours, how much light comes through, sheen
      @location(5) lay: vec4f,      // how far it is laid over by the wind (0..1); its kind; how far it is a rod; marks (1 new to the ring, 2 touched)
      @location(6) lsh: f32,        // how much of the lantern's light gets to it past his body and the trunks
    };
    @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> BV {
      let b = blades[ii];
      let segs = ${segs}u;
      let row = min(vi >> 1u, segs);
      let side = select(-1.0, 1.0, (vi & 1u) == 1u);
      let t = f32(row) / f32(segs);
      let kind = b.misc & 255u;
      let up = vec3f(0.0, 1.0, 0.0);
      // the blade is a curve from root to tip, through the middle it was given
      let hl = length(b.tip);
      let m = atan2(hl, b.tipY) * 0.8;      // how far it is carried over, in the measure the wind uses
      let dir2 = select(vec2f(1.0, 0.0), b.tip / max(hl, 1e-5), hl > 1e-4);
      let dir = vec3f(dir2.x, 0.0, dir2.y);
      let h = b.height;
      let p0 = b.pos;
      let p2 = p0 + h * vec3f(b.tip.x, b.tipY, b.tip.y);
      let p1 = p0 + h * b.mid;
      let it = 1.0 - t;
      let P = it * it * p0 + 2.0 * it * t * p1 + t * t * p2;
      let Tg = normalize(2.0 * it * (p1 - p0) + 2.0 * t * (p2 - p1));
      // the flat of the blade: its own way when upright, across the bend when laid over,
      // and turned a little towards the eye so that no blade is seen edge on as a hair
      let s0 = vec3f(cos(b.face), 0.0, sin(b.face));
      var sp = vec3f(-dir.z, 0.0, dir.x); if (dot(sp, s0) < 0.0) { sp = -sp; }
      var s = normalize(mix(s0, sp, sat(m * 1.6)));
      let toEye = U.camPos.xyz - P; let dist = length(toEye); let vd = toEye / dist;
      var sv = cross(Tg, vd); sv = sv / max(length(sv), 1e-4); if (dot(sv, s) < 0.0) { sv = -sv; }
      let near = 1.0 - smoothstep(U.lod.y * 0.6, U.lod.z * 1.5, dist);
      s = normalize(mix(s, sv, mix(0.80, 0.30, near)));
      // its outline
      var wp = (1.0 - pow(t, 1.7)) * (0.78 + 0.22 * smoothstep(0.0, 0.22, t));
      if (kind == 1u) { wp = 0.30 + 1.25 * smoothstep(0.66, 0.80, t) * (1.0 - smoothstep(0.84, 1.0, t)); }      // a stalk and its seed head
      if (kind == 2u) { wp = 1.0 - smoothstep(0.55, 1.0, t); }                                                // a reed: a strap
      if (kind == 3u) { wp = 0.55; }                                                                          // a flower's stem
      var hw = b.width * 0.5 * wp;
      hw = max(hw, 0.62 * dist / U.res.z * step(0.001, wp));      // never thinner than a pixel or so
      if (row == segs) { hw = 0.0; }
      let n = normalize(cross(s, Tg));
      var o: BV;
      o.wp = P + s * (side * hw);
      o.pos = U.viewProj * vec4f(o.wp, 1.0);
      o.nrm = normalize(n + s * (side * 0.42));      // rounded across its width
      // colour: dark at the root, the tuft's own green above, a paler tip
      let tint = unpack4x8unorm(b.tint);
      let tipC = tint.rgb / 1.6;
      var col = mix(grassRoot(p0.xz), tipC, smoothstep(0.0, 0.70, t));
      col = mix(col, tipC * vec3f(1.25, 1.12, 0.80) + vec3f(0.03, 0.02, 0.0), smoothstep(0.80, 1.0, t) * 0.45);
      if (kind == 1u) { col = mix(tipC * vec3f(1.1, 1.0, 0.7), vec3f(0.50, 0.36, 0.17), smoothstep(0.60, 0.74, t)); }
      if (kind == 2u) { col = mix(vec3f(0.060, 0.170, 0.050), vec3f(0.230, 0.320, 0.090), smoothstep(0.0, 0.8, t)); col = mix(col, vec3f(0.33, 0.25, 0.12), smoothstep(0.86, 1.0, t)); }
      if (kind == 3u) { col = mix(grassRoot(p0.xz), vec3f(0.16, 0.30, 0.06), smoothstep(0.0, 0.6, t)); }
      // (what stands out of the snow is last summer's: straw, a little frost on its tips)
      col = mix(col, mix(vec3f(0.15, 0.115, 0.07), vec3f(0.36, 0.28, 0.17), t) * (0.7 + 0.6 * fract(b.face * 7.3)), U.air.w * 0.85);
      o.col = mix(col, vec3f(0.70, 0.75, 0.84), U.air.z * smoothstep(0.55, 1.0, t) * 0.45);
      o.lsh = lampShade(o.wp);
      o.uvt = vec3f(side * step(0.001, hw), t, near);
      // lower down a blade stands in the shade of the others
      let ao = mix(0.16, 1.0, pow(t, 0.85));
      o.lit = vec4f(b.shade, ao, mix(0.45, 1.0, t), 0.3 + 0.7 * t);
      o.lay = vec4f(smoothstep(0.38, 1.05, m) * (0.35 + 0.65 * t), f32(kind), f32((b.misc >> 18u) & 63u) / 63.0, f32((b.misc >> 16u) & 3u));
      return o;
    }
    @fragment fn fs(i: BV, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
      var N = normalize(i.nrm); if (!ff) { N = -N; }
      let V = normalize(U.camPos.xyz - i.wp);
      let L = U.sunDir.xyz;
      let ao = i.lit.y;
      let sun = sunLight() * i.lit.x * mix(0.30, 1.0, ao);
      // lit as part of the field (the land's own slope) as much as by its own facing
      let Nd = normalize(N * 0.5 + nrmAt(i.wp.xz).xyz * 0.8);
      let diff = sat(dot(Nd, L) * 0.70 + 0.30);
      // light coming through the blade when the sun is behind it
      let back = sat(-dot(N, L));
      let vl = sat(dot(V, -L));
      let trans = (0.50 * back + 1.10 * pow(vl, 3.0) * (0.3 + 0.7 * back)) * i.lit.z;
      var c = i.col * sun * diff + i.col * vec3f(1.10, 1.55, 0.45) * sun * trans;
      c += i.col * U.ambCol.rgb * (0.32 + 0.30 * Nd.y) * mix(0.35, 1.0, ao);
      c += i.col * mix(lampLight(i.wp, Nd, 0.55), snowLamp(i.wp, Nd), U.air.z) * mix(0.30, 1.0, ao) * i.lsh;
      // sheen: the waxy face of the blade catching the sun and the sky
      let Hh = normalize(L + V);
      let fr = pow(1.0 - sat(dot(N, V)), 4.0);
      // (wet grass is darker and shines more)
      c *= 1.0 - 0.22 * U.wx4.x;
      c += sun * pow(sat(dot(N, Hh)), 42.0) * 0.38 * i.lit.w * (1.0 + 2.0 * U.wx4.x);
      c += (U.skyZen.rgb + U.skyHor.rgb * 1.2 * U.wx4.x) * 0.5 * fr * sat(N.y + 0.3) * ao * i.lit.w * 0.6 * (1.0 + 1.6 * U.wx4.x);
      // laid over by a gust, a blade shows its flat to the sky: the pale flash that runs across a field with the wind
      c = c * (1.0 + 0.75 * i.lay.x) + (U.skyHor.rgb * 0.10 + sun * vec3f(0.20, 0.24, 0.13) * 0.4) * i.lay.x * ao;
      // a darker rib down the middle, seen only close to
      c *= 1.0 - 0.16 * (1.0 - smoothstep(0.0, 0.5, abs(i.uvt.x))) * i.uvt.z;
      // (round 4, after the check: a reed's foot, the last hand or two over the water, is wet and in the shade of the bed:
      // darker down to the waterline, as its image under it is. Lit alike to the water's face, a bed standing in the lake
      // ended in a hard bright horizontal cut, like a hedge hung over the water. wreedfoot: how dark at the waterline)
      if (i.lay.y > 1.5 && i.lay.y < 2.5) { c *= mix(${f1(num('wreedfoot', 0.5))}, 1.0, smoothstep(YW + 0.02, YW + 0.40, i.wp.y)); }
      if (U.misc.x == 3.0) {      // (a test view: rods magenta, those new to the ring white, those he is touching yellow)
        c = mix(c, vec3f(0.9, 0.1, 0.8) * (0.3 + 0.7 * i.uvt.y), i.lay.z * 0.8);
        if (i.lay.w == 1.0 || i.lay.w == 3.0) { c = vec3f(1.0); }
        if (i.lay.w >= 2.0) { c = vec3f(1.0, 0.9, 0.1); }
      }
      return vec4f(applyAir(c, i.wp), 1.0);
    }
  `;
  const pBlade = SEGS.map((s, k) => renderPipe({ label: 'blade' + k, code: bladeWGSL(s), layout: mkLayout(L0, LScene, LBlade), targets: [{ format: HDR }], topology: 'triangle-strip' }));
  // ---- flower heads: one small card at the tip of each flower stem (the stem itself is a blade)
  const flowerWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${MEADOW}
    ${BLADE}
    @group(2) @binding(0) var<storage, read> flowers: array<Blade>;
    struct FV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) wp: vec3f, @location(2) lit: vec4f, @location(3) @interpolate(flat) kind: u32, @location(4) nrm: vec3f };
    @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> FV {
      let b = flowers[ii];
      let up = vec3f(0.0, 1.0, 0.0);
      let tip = b.pos + b.height * vec3f(b.tip.x, b.tipY, b.tip.y);
      let p1 = b.pos + b.height * b.mid;
      let Tg = normalize(tip - p1);
      let kind = (b.misc >> 8u) & 255u;
      var size = 0.024;
      if (kind == 1u) { size = 0.017; } if (kind == 2u) { size = 0.040; } if (kind == 3u) { size = 0.021; } if (kind == 4u) { size = 0.016; }
      size *= 0.8 + 0.5 * b.rnd;
      let toEye = U.camPos.xyz - tip; let dist = length(toEye); let vd = toEye / dist;
      size *= max(1.0, pow(dist / (U.lod.x * 1.2), 0.75));
      size = max(size, 1.0 * dist / U.res.z);
      // the head looks up along its stem, and somewhat towards the eye
      let n = normalize(Tg * 0.75 + vd * 0.60 + up * 0.25);
      let ax = normalize(cross(n, vec3f(0.02, 1.0, 0.01)));
      let ay = cross(ax, n);
      let c = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
      var o: FV;
      o.wp = tip + (ax * c.x + ay * c.y) * size + n * 0.004;
      o.pos = U.viewProj * vec4f(o.wp, 1.0);
      o.uv = c; o.kind = kind; o.nrm = n;
      o.lit = vec4f(b.shade, b.rnd, size * U.res.z / dist, 0.0);      // z: half its size on screen, in pixels
      return o;
    }
    struct FOut { @location(0) c: vec4f, @builtin(sample_mask) mask: u32 };
    @fragment fn fs(i: FV) -> @location(0) vec4f {
      let r = length(i.uv); let a = atan2(i.uv.y, i.uv.x) + i.lit.y * 6.28;
      let px = max(i.lit.z, 0.5);                       // how many pixels to the edge
      let aa = 1.2 / px;
      var edge = 1.0; var heart = 0.26; var heartC = vec3f(0.85, 0.58, 0.04);
      let k = i.kind;
      if (k == 0u) { edge = 0.62 + 0.38 * pow(abs(cos(a * 6.5)), 0.6); }                                      // daisy: thirteen thin rays
      if (k == 1u) { edge = 0.80 + 0.20 * abs(cos(a * 2.5)); heart = 0.20; heartC = vec3f(0.95, 0.72, 0.05); }  // buttercup: five round petals
      if (k == 2u) { edge = 0.84 + 0.16 * abs(cos(a * 2.0)); heart = 0.24; heartC = vec3f(0.02, 0.015, 0.02); }  // poppy: four broad petals, a dark heart
      if (k == 3u) { edge = 0.66 + 0.34 * pow(abs(cos(a * 4.0)), 0.5); heart = 0.22; heartC = vec3f(0.10, 0.07, 0.45); }  // cornflower: ragged
      if (k == 4u) { edge = 0.90 + 0.10 * cos(a * 9.0); heart = 0.0; }                                         // clover: a round head
      // small on screen, a flower is just its colour
      edge = mix(edge, 0.95, smoothstep(5.0, 2.0, px));
      let al = 1.0 - smoothstep(edge - aa, edge, r);
      if (al < 0.02) { discard; }
      var col = flowerColor(k) * (0.82 + 0.36 * i.lit.y);
      col *= 1.0 - 0.25 * smoothstep(0.35, 1.0, r / edge) * step(3.0, px);              // petals shade towards their tips
      col = mix(col, heartC, (1.0 - smoothstep(heart - aa, heart, r)) * smoothstep(1.5, 3.5, px));
      let L = U.sunDir.xyz; let V = normalize(U.camPos.xyz - i.wp);
      let ndl = dot(i.nrm, L);
      // petals are thin: lit from the front, and glowing when the sun is behind them
      let sun = sunLight() * i.lit.x;
      var c = col * (sun * (0.35 + 0.65 * sat(ndl * 0.8 + 0.35)) + U.ambCol.rgb * 0.55 + lampLight(i.wp, i.nrm, 0.7) * lampShade(i.wp));
      c += col * sun * 0.9 * pow(sat(dot(V, -L)), 2.0);
      return vec4f(applyAir(c, i.wp), al);
    }
  `;
  const LFlower = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.VERTEX, buffer: { type: 'read-only-storage' } }] });
  const bgFlower = bgOf(LFlower, [flowerBuf]);
  const pFlower = (() => {
    const m = shader(flowerWGSL, 'flower');
    return device.createRenderPipeline({ label: 'flower', layout: mkLayout(L0, LScene, LFlower), vertex: { module: m, entryPoint: 'vs' },
      fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' }, multisample: { count: MSAA, alphaToCoverageEnabled: true },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' } });
  })();
  const grassStats = { hi: 0, mid: 0, lo: 0, flowers: 0, rods: 0, rodsNew: 0, rodsHit: 0, pending: false };
  // a check on the rods, for tests: reads every rod back and says how many are live (stepped in the last step),
  // how many hold a number that is not one, how many are below the ground, and how fast they are moving
  grassStats.rodAudit = async () => {
    const rb = device.createBuffer({ size: ROD_SLOTS * 64, usage: BU.COPY_DST | BU.MAP_READ });
    const e = device.createCommandEncoder(); e.copyBufferToBuffer(rodBuf, 0, rb, 0, ROD_SLOTS * 64); device.queue.submit([e.finish()]);
    const tk = rodTick;      // (the page may draw more frames before the copy comes back)
    await rb.mapAsync(GPUMapMode.READ);
    const f = new Float32Array(rb.getMappedRange().slice(0)), u = new Uint32Array(f.buffer); rb.unmap(); rb.destroy();
    const o = { live: 0, bad: 0, low: 0, fast: 0, vMax: 0, vMean: 0, creased: 0, tick: tk };
    for (let i = 0; i < ROD_SLOTS; i++) {
      const k = i * 16; if (u[k + 15] !== tk || !u[k + 14]) continue;
      o.live++;
      let ok = true; for (let j = 0; j < 14; j++) if (!isFinite(f[k + j])) ok = false;
      if (!ok) { o.bad++; continue; }
      if (f[k + 1] < 0.005 || f[k + 7] < 0.005) o.low++;
      const v = Math.max(Math.hypot(f[k + 3], f[k + 4], f[k + 5]), Math.hypot(f[k + 9], f[k + 10], f[k + 11]));
      o.vMean += v; if (v > o.vMax) o.vMax = v; if (v > 2) o.fast++;
      if (Math.hypot(f[k + 12], f[k + 13]) > 0.1) o.creased++;
    }
    o.vMean /= Math.max(o.live, 1);
    return o;
  };
  const argsRead = device.createBuffer({ size: 96, usage: BU.COPY_DST | BU.MAP_READ });
  function encodeGrassGen(enc) {
    const eye = camBasis.eye, N = cfg.N;
    for (let l = 0; l < GLEVELS; l++) {
      const cs = cfg.cell * (1 << l), dv = new DataView(lvData[l]);
      dv.setInt32(0, Math.round(eye[0] / cs) - N / 2, true); dv.setInt32(4, Math.round(eye[2] / cs) - N / 2, true);
      dv.setUint32(8, l, true); dv.setUint32(12, ROD_BASE[l], true); dv.setFloat32(16, cs, true); dv.setFloat32(20, cs * (N / 2 - 1), true);
      device.queue.writeBuffer(lvUBO[l], 0, lvData[l]);
    }
    device.queue.writeBuffer(bladeArgs, 0, bladeArgs0);
    writeRods();
    enc.clearBuffer(leanBuf);
    const p = enc.beginComputePass();
    p.setBindGroup(0, bg0); p.setBindGroup(1, bgScene[gridK]);
    p.setPipeline(pGen);
    const ng = Math.ceil(N / 8);
    for (let l = 0; l < GLEVELS; l++) { p.setBindGroup(2, bgGen[l]); p.dispatchWorkgroups(ng, ng); }
    p.setPipeline(pClamp); p.dispatchWorkgroups(1);
    p.end();
    if (!grassStats.pending && frameNo % 20 === 0) {
      enc.copyBufferToBuffer(bladeArgs, 0, argsRead, 0, 96);
      grassStats.pending = true; grassStats.want = true;
    }
  }
  function afterSubmitGrass() {
    if (!grassStats.want) return;
    grassStats.want = false;
    argsRead.mapAsync(GPUMapMode.READ).then(() => {
      const a = new Uint32Array(argsRead.getMappedRange());
      grassStats.hi = a[1]; grassStats.mid = a[5]; grassStats.lo = a[9]; grassStats.flowers = a[13];
      grassStats.rods = a[16]; grassStats.rodsNew = a[17]; grassStats.rodsHit = a[18];
      argsRead.unmap(); grassStats.pending = false;
    }).catch(() => { grassStats.pending = false; });
  }
  function drawGrass(p) {
    for (let k = 0; k < 3; k++) { p.setPipeline(pBlade[k]); p.setBindGroup(2, bgBlade[k]); p.drawIndirect(bladeArgs, k * 16); }
    if (!prof.noFlowers) { p.setPipeline(pFlower); p.setBindGroup(2, bgFlower); p.drawIndirect(bladeArgs, 48); }
  }

  // ------------------------------------------------------------------ the walker
  // A rigged figure (Patch's starter man, CC0: see grass-figure.js) with his clips blended by speed,
  // a hat, and a cloak of cloth. You steer him; left alone he tours the valley by himself.
  const quat = {
    mul: (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]],
    axis: (ax, ang) => { const s = Math.sin(ang / 2); return [ax[0] * s, ax[1] * s, ax[2] * s, Math.cos(ang / 2)]; },
  };
  function trsInto(out, o, t, q) {
    const x = q[0], y = q[1], z = q[2], w = q[3];
    out[o] = 1 - 2 * (y * y + z * z); out[o + 1] = 2 * (x * y + w * z); out[o + 2] = 2 * (x * z - w * y); out[o + 3] = 0;
    out[o + 4] = 2 * (x * y - w * z); out[o + 5] = 1 - 2 * (x * x + z * z); out[o + 6] = 2 * (y * z + w * x); out[o + 7] = 0;
    out[o + 8] = 2 * (x * z + w * y); out[o + 9] = 2 * (y * z - w * x); out[o + 10] = 1 - 2 * (x * x + y * y); out[o + 11] = 0;
    out[o + 12] = t[0]; out[o + 13] = t[1]; out[o + 14] = t[2]; out[o + 15] = 1;
  }
  function mulInto(out, oo, a, ao, b, bo) {      // out = a * b (4x4, column-major), each at an offset in its array
    for (let c = 0; c < 4; c++) {
      const b0 = b[bo + c * 4], b1 = b[bo + c * 4 + 1], b2 = b[bo + c * 4 + 2], b3 = b[bo + c * 4 + 3];
      for (let r = 0; r < 4; r++) out[oo + c * 4 + r] = a[ao + r] * b0 + a[ao + 4 + r] * b1 + a[ao + 8 + r] * b2 + a[ao + 12 + r] * b3;
    }
  }
  const xform = (m, o, p) => [m[o] * p[0] + m[o + 4] * p[1] + m[o + 8] * p[2] + m[o + 12], m[o + 1] * p[0] + m[o + 5] * p[1] + m[o + 9] * p[2] + m[o + 13], m[o + 2] * p[0] + m[o + 6] * p[1] + m[o + 10] * p[2] + m[o + 14]];
  function parseGLB(b64) {
    const bin = atob(b64), n = bin.length, bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) bytes[i] = bin.charCodeAt(i);
    const dv = new DataView(bytes.buffer);
    const jl = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jl)));
    const b0 = 20 + jl + 8, NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
    const acc = (i) => {
      const a = json.accessors[i], bv = json.bufferViews[a.bufferView], nc = NC[a.type], ct = a.componentType;
      const sz = ct === 5126 || ct === 5125 ? 4 : ct === 5123 ? 2 : 1;
      const stride = bv.byteStride || sz * nc, base = b0 + (bv.byteOffset || 0) + (a.byteOffset || 0);
      const out = ct === 5126 ? new Float32Array(a.count * nc) : ct === 5125 ? new Uint32Array(a.count * nc) : ct === 5123 ? new Uint16Array(a.count * nc) : new Uint8Array(a.count * nc);
      for (let k = 0; k < a.count; k++) for (let c = 0; c < nc; c++) {
        const o = base + k * stride + c * sz;
        out[k * nc + c] = ct === 5126 ? dv.getFloat32(o, true) : ct === 5125 ? dv.getUint32(o, true) : ct === 5123 ? dv.getUint16(o, true) : dv.getUint8(o);
      }
      return out;
    };
    return { json, acc };
  }
  const NJ = 65, FIGV = 48;
  let FIG = null;
  try {
    if (window.__FIGURE) {
      const man = parseGLB(window.__FIGURE.man), cl = parseGLB(window.__FIGURE.clips);
      const mj = man.json, skin = mj.skins[0];
      const parentOf = {}; mj.nodes.forEach((nd, i) => (nd.children || []).forEach((c) => { parentOf[c] = i; }));
      const jointOfNode = {}; skin.joints.forEach((nd, j) => { jointOfNode[nd] = j; });
      const joints = skin.joints.map((nd) => ({ name: mj.nodes[nd].name, parent: jointOfNode[parentOf[nd]] ?? -1, t: mj.nodes[nd].translation || [0, 0, 0], r: mj.nodes[nd].rotation || [0, 0, 0, 1] }));
      const J = {}; joints.forEach((j, i) => { J[j.name] = i; });
      const ibm = man.acc(skin.inverseBindMatrices);
      // one mesh of all his parts; each corner knows which part it belongs to
      const parts = [];
      let nv = 0, ni = 0;
      mj.meshes.forEach((m, mi) => { const pr = m.primitives[0]; const P = man.acc(pr.attributes.POSITION); parts.push({ mi, P, N: man.acc(pr.attributes.NORMAL), Jn: man.acc(pr.attributes.JOINTS_0), Wt: man.acc(pr.attributes.WEIGHTS_0), I: man.acc(pr.indices) }); nv += P.length / 3; ni += parts[parts.length - 1].I.length; });
      // the top of his head, for the hat
      let headTop = 0; for (const pt of parts) for (let k = 1; k < pt.P.length; k += 3) headTop = Math.max(headTop, pt.P[k]);
      // the hat: a shape turned about an upright axis, tipped back a little; it rides on the head bone
      const HSEG = 32, prof = [[0.0, 0.045], [0.045, 0.040], [0.082, 0.018], [0.100, -0.025], [0.1045, -0.056], [0.1050, -0.058], [0.1060, -0.087], [0.1065, -0.089], [0.150, -0.094], [0.250, -0.108], [0.335, -0.130], [0.352, -0.140]];
      const hatV = prof.length * (HSEG + 1), hatI = (prof.length - 1) * HSEG * 6;
      const vb = new ArrayBuffer((nv + hatV) * FIGV), vf = new Float32Array(vb), vu = new Uint8Array(vb), idx = new Uint32Array(ni + hatI);
      let v0 = 0, i0 = 0;
      for (const pt of parts) {
        const cnt = pt.P.length / 3;
        for (let k = 0; k < cnt; k++) {
          const o = (v0 + k) * 12;
          vf.set(pt.P.subarray(k * 3, k * 3 + 3), o); vf.set(pt.N.subarray(k * 3, k * 3 + 3), o + 3); vf.set(pt.Wt.subarray(k * 4, k * 4 + 4), o + 6);
          vu.set(pt.Jn.subarray(k * 4, k * 4 + 4), (v0 + k) * FIGV + 40); vf[o + 11] = pt.mi;
        }
        for (let k = 0; k < pt.I.length; k++) idx[i0 + k] = pt.I[k] + v0;
        v0 += cnt; i0 += pt.I.length;
      }
      {
        const tilt = -0.21, ct = Math.cos(tilt), st = Math.sin(tilt), cy = headTop - 0.040, cz = -0.022;
        for (let r = 0; r < prof.length; r++) for (let s2 = 0; s2 <= HSEG; s2++) {
          const a = s2 / HSEG * 2 * Math.PI, rad = prof[r][0] * (1 + 0.05 * Math.sin(a * 2 + 1) * (r > 7 ? 1 : 0)), yy = prof[r][1] + 0.085 + (r > 8 ? 0.012 * Math.sin(a * 3 + 0.5) : 0);
          let x = rad * Math.cos(a), y = yy, z = rad * Math.sin(a);
          const y2 = y * ct - z * st, z2 = y * st + z * ct;
          // the normal, from the profile's own slope
          const r0 = prof[Math.max(r - 1, 0)], r1 = prof[Math.min(r + 1, prof.length - 1)];
          let nr = -(r1[1] - r0[1]), ny = r1[0] - r0[0]; const nl = Math.hypot(nr, ny) || 1; nr /= nl; ny /= nl;
          if (ny < 0) { nr = -nr; ny = -ny; }
          let nx = nr * Math.cos(a), nz2 = nr * Math.sin(a);
          const ny2 = ny * ct - nz2 * st, nz3 = ny * st + nz2 * ct;
          const o = (v0 + r * (HSEG + 1) + s2) * 12;
          vf.set([x, cy + y2, cz + z2, nx, ny2, nz3, 1, 0, 0, 0], o);
          vu.set([J.Head, 0, 0, 0], (v0 + r * (HSEG + 1) + s2) * FIGV + 40); vf[o + 11] = r === 5 || r === 6 ? 8 : 7;
        }
        for (let r = 0; r < prof.length - 1; r++) for (let s2 = 0; s2 < HSEG; s2++) {
          const a = v0 + r * (HSEG + 1) + s2, b = a + HSEG + 1;
          idx.set([a, b, a + 1, a + 1, b, b + 1], i0); i0 += 6;
        }
      }
      const vbuf = device.createBuffer({ size: vb.byteLength, usage: BU.VERTEX | BU.COPY_DST }); device.queue.writeBuffer(vbuf, 0, vb);
      const ibuf = device.createBuffer({ size: idx.byteLength, usage: BU.INDEX | BU.COPY_DST }); device.queue.writeBuffer(ibuf, 0, idx);
      // the clips, by joint
      const cj = cl.json, cnames = cj.nodes.map((nd) => nd.name);
      const clips = {};
      for (const a of cj.animations) {
        if (!['Idle', 'Idle_LookAround', 'Walk', 'Run', 'Sprint', 'Jump_Start', 'Jump_Loop', 'Jump_Land'].includes(a.name)) continue;
        const c = { name: a.name, rot: new Array(NJ).fill(null), tr: new Array(NJ).fill(null), n: 0, dur: 0, speed: 0, off: 0 };
        for (const ch of a.channels) {
          const j = J[cnames[ch.target.node]]; if (j === undefined) continue;
          const sm = a.samplers[ch.sampler], vals = cl.acc(sm.output);
          if (!c.n) { const tm = cl.acc(sm.input); c.n = tm.length; c.dur = tm[tm.length - 1]; }
          if (ch.target.path === 'rotation') c.rot[j] = vals; else if (ch.target.path === 'translation') c.tr[j] = vals;
        }
        const rt = c.tr[J.root];
        if (rt) c.speed = Math.hypot(rt[rt.length - 3] - rt[0], rt[rt.length - 2] - rt[1], rt[rt.length - 1] - rt[2]) / c.dur;
        clips[a.name] = c;
      }
      FIG = { joints, J, ibm, vbuf, ibuf, indexCount: idx.length, clips, headTop };
    }
  } catch (e) { console.warn('the walker could not be loaded', e); FIG = null; }

  const figF = new Float32Array(16 + NJ * 16 + 4);
  const figUBO = device.createBuffer({ size: figF.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
  const pose = { q: new Float32Array(NJ * 4), pel: [0, 0, 0], local: new Float32Array(NJ * 16), world: new Float32Array(NJ * 16), model: new Float32Array(16) };
  // read a clip at a moment: its joint turns are added, weighted, into acc (and its hips' place into pel)
  function addClip(c, time, w, acc, pel, base) {
    if (w <= 0) return;
    const f = ((time / c.dur) % 1 + 1) % 1 * (c.n - 1), i0 = Math.floor(f), i1 = Math.min(i0 + 1, c.n - 1), t = f - i0;
    for (let j = 0; j < NJ; j++) {
      let x, y, z, ww;
      const r = j === FIG.J.root ? null : c.rot[j];
      if (r) { const a = i0 * 4, b = i1 * 4; let s = r[a] * r[b] + r[a + 1] * r[b + 1] + r[a + 2] * r[b + 2] + r[a + 3] * r[b + 3] < 0 ? -1 : 1; x = r[a] + (s * r[b] - r[a]) * t; y = r[a + 1] + (s * r[b + 1] - r[a + 1]) * t; z = r[a + 2] + (s * r[b + 2] - r[a + 2]) * t; ww = r[a + 3] + (s * r[b + 3] - r[a + 3]) * t; }
      else { x = base[j * 4]; y = base[j * 4 + 1]; z = base[j * 4 + 2]; ww = base[j * 4 + 3]; }
      const o = j * 4, s2 = acc[o] * x + acc[o + 1] * y + acc[o + 2] * z + acc[o + 3] * ww < 0 ? -w : w;
      acc[o] += x * s2; acc[o + 1] += y * s2; acc[o + 2] += z * s2; acc[o + 3] += ww * s2;
    }
    const pt = c.tr[FIG.J.pelvis];
    if (pt) for (let k = 0; k < 3; k++) pel[k] += w * (pt[i0 * 3 + k] + (pt[i1 * 3 + k] - pt[i0 * 3 + k]) * t);
    else for (let k = 0; k < 3; k++) pel[k] += w * FIG.joints[FIG.J.pelvis].t[k];
  }
  let basePose = null;
  let armHold = 0, armMask = null;      // (how far the lantern is out, and which joints are the arm that carries it)
  function solvePose(blend) {
    const q = pose.q; q.fill(0); pose.pel = [0, 0, 0];
    let tot = 0; for (const b of blend) tot += b[2];
    for (const b of blend) addClip(b[0], b[1], b[2] / tot, q, pose.pel, basePose);
    const { joints, J } = FIG;
    for (let j = 0; j < NJ; j++) {
      const o = j * 4; let l = Math.hypot(q[o], q[o + 1], q[o + 2], q[o + 3]);
      let r; if (j === J.root || l < 1e-6) r = joints[j].r; else r = [q[o] / l, q[o + 1] / l, q[o + 2] / l, q[o + 3] / l];
      if (armHold > 0 && armMask && armMask[j]) {
        const w = armHold * num('lamphold', 0.85), b = basePose, sg = r[0] * b[o] + r[1] * b[o + 1] + r[2] * b[o + 2] + r[3] * b[o + 3] < 0 ? -w : w;
        const x = r[0] * (1 - w) + b[o] * sg, y = r[1] * (1 - w) + b[o + 1] * sg, z = r[2] * (1 - w) + b[o + 2] * sg, ww = r[3] * (1 - w) + b[o + 3] * sg, ll = Math.hypot(x, y, z, ww) || 1;
        r = [x / ll, y / ll, z / ll, ww / ll];
      }
      trsInto(pose.local, j * 16, j === J.pelvis ? pose.pel : joints[j].t, r);
      if (joints[j].parent < 0) pose.world.set(pose.local.subarray(j * 16, j * 16 + 16), j * 16);
      else mulInto(pose.world, j * 16, pose.world, joints[j].parent * 16, pose.local, j * 16);
    }
  }
  const LEGS = {};      // (without the figure: where simple legs put each joint, see poseWalker)
  const jointPos = (name) => !FIG ? LEGS[name] || [player.x, player.y + 1, player.z] : xform(pose.model, 0, [pose.world[FIG.J[name] * 16 + 12], pose.world[FIG.J[name] * 16 + 13], pose.world[FIG.J[name] * 16 + 14]]);
  if (FIG) {
    // hands and whatever else a clip leaves alone rest as they do in the idle clip
    basePose = new Float32Array(NJ * 4);
    for (let j = 0; j < NJ; j++) { const r = FIG.clips.Idle.rot[j]; basePose.set(r ? r.subarray(0, 4) : FIG.joints[j].r, j * 4); }
    // where in its cycle each moving clip puts the left foot forward, so that blended clips step together
    for (const nm of ['Walk', 'Run', 'Sprint']) {
      const c = FIG.clips[nm]; let sx = 0, cx = 0;
      for (let k = 0; k < 24; k++) {
        solvePose([[c, k / 24 * c.dur, 1]]);
        const d = pose.world[FIG.J.foot_l * 16 + 14] - pose.world[FIG.J.foot_r * 16 + 14], a = k / 24 * 2 * Math.PI;
        sx += d * Math.sin(a); cx += d * Math.cos(a);
      }
      c.off = Math.atan2(sx, cx) / (2 * Math.PI);
    }
  }
  const START = [VDIR[0] * 6 - VDIR[1] * 2, VDIR[1] * 6 + VDIR[0] * 2];
  const player = { x: START[0], z: START[1], y: heightAt(START[0], START[1]), vx: 0, vy: 0, vz: 0, yaw: Math.atan2(VDIR[0], VDIR[1]), speed: 0, air: false, phase: 0, idleT: 0, jumpW: 0, jumpT: 0, lean: 0, depth: 0, footL: [0, 0, 0], footR: [0, 0, 0], on: !!FIG && params.get('walker') !== '0' };
  const keys = {};
  const SPEED = { walk: 1.45, run: 5.2, sprint: 7.0 };
  const tour = { on: params.get('tour') !== '0', mode: 'path', u: 8, t: 0, shot: 0, shotT: 0, gait: 'walk', gaitT: 6, yawOff: Math.PI, dist: 6, pitch: 0.12, shore: 0, home: [0, 0] };
  const pathW = (u) => lerp(8.28, 24 * Math.sin(u / 78 + 0.6) + 9 * Math.sin(u / 31) - 6, sstep(-35, 20, u));
  const pathPt = (u) => { const w = pathW(u); return [VDIR[0] * u - VDIR[1] * w, VDIR[1] * u + VDIR[0] * w]; };
  let lastInput = -100, camFollowT = 0;
  // which way the tour wants to go next (a unit vector) and how fast
  function tourSteer(dt) {
    tour.t += dt; tour.gaitT -= dt;
    if (tour.gaitT <= 0) { tour.gait = tour.gait === 'walk' ? 'run' : 'walk'; tour.gaitT = tour.gait === 'walk' ? 7 + 6 * Math.random() : 9 + 9 * Math.random(); }
    let tx, tz;
    const hHere = heightAt(player.x, player.z);
    if (tour.mode === 'path') {
      // down the footpath: aim at a point a few metres ahead on it
      const u = player.x * VDIR[0] + player.z * VDIR[1];
      tour.u = Math.max(tour.u, u + 5);
      [tx, tz] = pathPt(tour.u);
      if (tour.u > 345 || hHere < YW + 0.6) { tour.mode = 'toShore'; }
    } else if (tour.mode === 'toShore') {
      tx = LAKE_C[0]; tz = LAKE_C[1];
      if (hHere < YW + 0.05) { tour.mode = 'shore'; tour.shore = 0; }
    } else if (tour.mode === 'shore') {
      // along the water's edge, ankle deep: keep to the line where the bed is a hand below the surface
      const e = 1.5, gx = (heightAt(player.x + e, player.z) - heightAt(player.x - e, player.z)) / (2 * e), gz = (heightAt(player.x, player.z + e) - heightAt(player.x, player.z - e)) / (2 * e);
      const gl = Math.hypot(gx, gz) || 1, nx = gx / gl, nz2 = gz / gl;      // uphill
      const err = (YW - tourWade(tour, dt)) - hHere;                         // above zero: too deep, go uphill
      tx = player.x + (-nz2) * 6 + nx * clamp(err * 14, -5, 5); tz = player.z + nx * 6 + nz2 * clamp(err * 14, -5, 5);
      tour.shore += dt;
      if (tour.shore > 55) { tour.mode = 'home'; const a = Math.random() * 6.28; tour.home = [Math.cos(a) * 40, Math.sin(a) * 40]; }
    } else {
      tx = tour.home[0]; tz = tour.home[1];
      if (Math.hypot(player.x - tx, player.z - tz) < 25) { tour.mode = 'path'; tour.u = player.x * VDIR[0] + player.z * VDIR[1] + 5; }
    }
    const dx = tx - player.x, dz = tz - player.z, l = Math.hypot(dx, dz) || 1;
    return [dx / l, dz / l, tour.mode === 'shore' ? (tour.shoreRun ? SPEED.run : SPEED.walk) : SPEED[tour.gait]];
  }
  function stepPlayer(dt) {
    if (!player.on || dt <= 0) return;
    let wx2 = 0, wz2 = 0, want = 0;
    if (tour.on) { const s = tourSteer(dt); wx2 = s[0]; wz2 = s[1]; want = s[2]; }
    else {
      const f = [-Math.cos(cam.yaw), -Math.sin(cam.yaw)], r = [-f[1], f[0]];
      const mf = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0), mr = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
      wx2 = f[0] * mf + r[0] * mr; wz2 = f[1] * mf + r[1] * mr;
      const l = Math.hypot(wx2, wz2);
      if (l > 0) { wx2 /= l; wz2 /= l; want = keys.ShiftLeft || keys.ShiftRight ? SPEED.sprint : keys.AltLeft || keys.AltRight || keys.KeyC ? SPEED.walk : SPEED.run; }
    }
    // wading is slow going
    player.depth = Math.max(0, YW - heightAt(player.x, player.z));
    want = Math.min(want * (1 - 0.35 * sstep(0.15, 1.0, player.depth)), 7 - 5.9 * sstep(0.36, 0.52, player.depth));      // (free to just under the knee; thigh deep he goes no faster than 1.1 m/s, well under the water's wave speed; the fall between is steep, so he is not long at the speed of the waves themselves, where he would push a mound of water along)
    const tvx = wx2 * want, tvz = wz2 * want, acc = (want > 0 ? 13 : 16) * dt;
    const dvx = tvx - player.vx, dvz = tvz - player.vz, dl = Math.hypot(dvx, dvz);
    if (dl > acc) { player.vx += dvx / dl * acc; player.vz += dvz / dl * acc; } else { player.vx = tvx; player.vz = tvz; }
    let nx = player.x + player.vx * dt, nz2 = player.z + player.vz * dt;
    // not out of his depth, and not off the edge of the valley
    if (heightAt(nx, nz2) < YW - 1.05) { if (heightAt(nx, player.z) >= YW - 1.05) nz2 = player.z; else if (heightAt(player.x, nz2) >= YW - 1.05) nx = player.x; else { nx = player.x; nz2 = player.z; } }
    const rr = Math.hypot(nx, nz2); if (rr > 1500) { nx *= 1500 / rr; nz2 *= 1500 / rr; }
    if (typeof avoidTrunks === 'function') [nx, nz2] = avoidTrunks(nx, nz2);
    player.x = nx; player.z = nz2;
    player.speed = Math.hypot(player.vx, player.vz);
    const ground = heightAt(player.x, player.z);
    if (player.air) {
      player.vy -= 14 * dt; player.y += player.vy * dt;
      if (player.y <= ground) { player.y = ground; player.air = false; player.vy = 0; }
    } else {
      player.y = ground;
      if ((keys.Space && !tour.on) || (tour.on && tour.jump)) { tour.jump = false; player.air = true; player.vy = 5.2; player.jumpT = 0; }
    }
    // he turns to face the way he goes, and leans into the turn
    if (player.speed > 0.3) {
      const wantYaw = Math.atan2(player.vx, player.vz);
      let d = wantYaw - player.yaw; d = Math.atan2(Math.sin(d), Math.cos(d));
      const turn = clamp(d, -9 * dt, 9 * dt);
      player.yaw += turn;
      player.lean += (clamp(-turn / Math.max(dt, 1e-3) * player.speed * 0.012, -0.22, 0.22) - player.lean) * (1 - Math.exp(-dt * 6));
    } else player.lean *= Math.exp(-dt * 6);
  }
  function animatePlayer(dt) {
    if (!player.on) return;
    const C = FIG.clips, v = player.speed;
    let wI = 0, wW = 0, wR = 0, wS = 0;
    if (v < SPEED.walk) { wW = sstep(0.05, SPEED.walk, v); wI = 1 - wW; }
    else if (v < SPEED.run) { wR = (v - SPEED.walk) / (SPEED.run - SPEED.walk); wW = 1 - wR; }
    else { wS = clamp((v - SPEED.run) / (SPEED.sprint - SPEED.run), 0, 1); wR = 1 - wS; }
    // the stride: metres to a full cycle, by the mix of clips; the cycle runs at the rate that keeps his feet from sliding
    const mv = wW + wR + wS;
    if (mv > 0) {
      const stride = (wW * C.Walk.speed * C.Walk.dur * 1.05 + wR * C.Run.speed * C.Run.dur * 0.98 + wS * C.Sprint.speed * C.Sprint.dur) / mv;
      player.phase = (player.phase + Math.max(v / stride, 0.5 * wI) * dt) % 1;
    }
    player.idleT += dt;
    const blend = [];
    if (wI > 0) blend.push([C.Idle, player.idleT, wI]);
    if (wW > 0) blend.push([C.Walk, (player.phase + C.Walk.off) * C.Walk.dur, wW]);
    if (wR > 0) blend.push([C.Run, (player.phase + C.Run.off) * C.Run.dur, wR]);
    if (wS > 0) blend.push([C.Sprint, (player.phase + C.Sprint.off) * C.Sprint.dur, wS]);
    player.jumpW += ((player.air ? 1 : 0) - player.jumpW) * (1 - Math.exp(-dt * (player.air ? 16 : 9)));
    if (player.jumpW > 0.01) { player.jumpT += dt; for (const b of blend) b[2] *= 1 - player.jumpW; blend.push([C.Jump_Loop, player.jumpT, player.jumpW]); }
    armHold = sstep(0, 1, lamp.k);
    solvePose(blend);
    if (lamp.k > 0.002) raiseArm(sstep(0, 1, lamp.k));
    // where he stands in the world: turned to face his way, leaning into turns, sunk a little in tall grass
    const cy = Math.cos(player.yaw), sy = Math.sin(player.yaw), cl = Math.cos(player.lean), sl = Math.sin(player.lean);
    pose.model.set([cy * cl, sl, -sy * cl, 0, -cy * sl, cl, sy * sl, 0, sy, 0, cy, 0, player.x, player.y, player.z, 1]);
    figF.set(pose.model, 0);
    for (let j = 0; j < NJ; j++) mulInto(figF, 16 + j * 16, pose.world, j * 16, FIG.ibm, j * 16);
    figF.set([player.y, simTime, player.depth, 0], 16 + NJ * 16);
    device.queue.writeBuffer(figUBO, 0, figF);
    player.footL = jointPos('ball_l'); player.footR = jointPos('ball_r');
    stepLamp(dt);
  }
  // ---- the lantern (2026-11-16, the owner: "give the character a lantern they can pull in adn out for nice
  // lighting at night"). L or the Lantern button takes it out and puts it away; left alone it comes out by itself at
  // dusk and goes away at dawn. It hangs from his right hand on its handle and swings as a weight on a string does
  // (kept its length from the hand each step); the arm that carries it is brought forward and bent: everything from
  // the shoulder down is turned about the shoulder, everything from the elbow down about the elbow, after the clips.
  const lamp = { want: params.get('lamp') === '1', auto: !params.has('lamp'), k: 0, p: [0, 0, 0], v: [0, 0, 0], hand0: null, flick: 1, LEN: 0.21 };
  function toggleLamp() { lamp.want = !(lamp.k > 0.5); lamp.auto = false; }
  const ARM = FIG ? (() => {
    const chain = (name) => { const out = []; FIG.joints.forEach((j, i) => { let q = i; while (q >= 0 && q !== FIG.J[name]) q = FIG.joints[q].parent; if (q >= 0) out.push(i); }); return out; };
    // (the fingers of that hand, joint by joint, with all that each joint carries)
    const fing = ['index', 'middle', 'ring', 'pinky', 'thumb'].map((f) => [1, 2, 3].map((q) => ({ j: f + '_0' + q + '_r', next: f + '_0' + (q + 1) + (q === 3 ? '_leaf_r' : '_r'), list: chain(f + '_0' + q + '_r') })));
    return { up: chain('upperarm_r'), low: chain('lowerarm_r'), fing };
  })() : null;
  if (ARM) { armMask = new Uint8Array(NJ); for (const j of ARM.up) armMask[j] = 1; }
  // turn the joints in list about the point pivot, by ang about the unit axis ax (in the figure's own space)
  function turnChain(list, pivot, ax, ang) {
    const c = Math.cos(ang), sn = Math.sin(ang), t = 1 - c, [x, y, z] = ax, W = pose.world;
    const R = [t * x * x + c, t * x * y - sn * z, t * x * z + sn * y, t * x * y + sn * z, t * y * y + c, t * y * z - sn * x, t * x * z - sn * y, t * y * z + sn * x, t * z * z + c];
    for (const j of list) for (let col = 0; col < 4; col++) {
      const o = j * 16 + col * 4, pv = col === 3 ? pivot : [0, 0, 0];
      const vx = W[o] - pv[0], vy = W[o + 1] - pv[1], vz = W[o + 2] - pv[2];
      W[o] = R[0] * vx + R[1] * vy + R[2] * vz + pv[0]; W[o + 1] = R[3] * vx + R[4] * vy + R[5] * vz + pv[1]; W[o + 2] = R[6] * vx + R[7] * vy + R[8] * vz + pv[2];
    }
  }
  function raiseArm(k) {
    const W = pose.world, J = FIG.J, at = (n) => [W[J[n] * 16 + 12], W[J[n] * 16 + 13], W[J[n] * 16 + 14]];
    // (the figure faces +z: turning about x by a negative angle brings a hanging arm forward and up)
    const out = Math.sign(at('upperarm_r')[0] - at('upperarm_l')[0]) || 1;
    turnChain(ARM.up, at('upperarm_r'), [1, 0, 0], -num('lamparm', 0.62) * k);
    turnChain(ARM.up, at('upperarm_r'), [0, 0, 1], out * 0.16 * k);      // (and a little out from his side)
    turnChain(ARM.low, at('lowerarm_r'), [1, 0, 0], -num('lampelb', 0.85) * k);
    // his hand closes on the handle (2026-11-16: it hung open beside it). Which side of the hand is the palm is read
    // from the hand as it is: the fingers of a hand at rest are already a little curled towards it. Each finger
    // joint is then turned further that way, about the line across the finger; the thumb comes in over them.
    const hand = at('hand_r'), iB = at('index_01_r'), pB = at('pinky_01_r'), mB = at('middle_01_r');
    let pn = v3.norm(v3.cross(v3.sub(iB, pB), v3.sub(mB, hand)));
    { const m2 = at('middle_02_r'), mt = at('middle_04_leaf_r'), d1 = v3.norm(v3.sub(m2, mB)), off = v3.sub(v3.sub(mt, mB), v3.scale(d1, v3.dot(v3.sub(mt, mB), d1)));
      if (v3.dot(off, pn) < 0) pn = v3.scale(pn, -1); }
    const curl = [0.80, 1.00, 0.65];
    ARM.fing.forEach((f, fi) => f.forEach((q, qi) => {
      const p0 = at(q.j), dir = v3.norm(v3.sub(at(q.next), p0));
      // (the thumb turns towards the middle of the palm instead, and less)
      const to = fi === 4 ? v3.norm(v3.sub(v3.add(v3.lerp(hand, mB, 0.7), v3.scale(pn, 0.05)), p0)) : pn;
      const ax = v3.cross(dir, to), al = v3.len(ax);
      if (al > 1e-4) turnChain(q.list, p0, v3.scale(ax, 1 / al), (fi === 4 ? 0.45 : curl[qi]) * num('lampgrip', 1) * k);
    }));
    // (where the handle is held: in the fist, not at the wrist)
    lamp.gripF = v3.add(v3.lerp(hand, at('middle_01_r'), 0.92), v3.scale(pn, 0.035));
  }
  // what stands in its light: the trunks and bushes within 22 m of him (the nearest twelve), and his own body as
  // seven rounded rods (trunk, head, two for each leg, and the cloak down his back); not the arm that holds it
  const lampOccF = new Float32Array(48), lampCapF = new Float32Array(64);
  function lampCasters() {
    const near = [], cx = Math.floor(player.x / 8), cz = Math.floor(player.z / 8);
    for (let j = -3; j <= 3; j++) for (let i = -3; i <= 3; i++) {
      const a = lampOcc.get((cx + i) * 4096 + cz + j); if (!a) continue;
      for (let k = 0; k < a.length; k += 4) { const d = Math.hypot(a[k] - player.x, a[k + 1] - player.z); if (d < 22) near.push([d, a[k], a[k + 1], a[k + 2], a[k + 3]]); }
    }
    near.sort((p, q) => p[0] - q[0]);
    const nt = Math.min(near.length, 12); lampOccF.fill(0);
    for (let k = 0; k < nt; k++) lampOccF.set(near[k].slice(1), k * 4);
    const P = (n) => jointPos(n), fw = [Math.sin(player.yaw), 0, Math.cos(player.yaw)];
    const pel = P('pelvis'), nk = P('neck_01'), hd = P('Head');
    const caps = [[pel, nk, 0.17], [v3.add(hd, [0, 0.09, 0]), v3.add(hd, [0, 0.10, 0]), 0.12],
      [P('thigh_l'), P('calf_l'), 0.09], [P('calf_l'), P('foot_l'), 0.07], [P('thigh_r'), P('calf_r'), 0.09], [P('calf_r'), P('foot_r'), 0.07],
      [v3.add(nk, v3.scale(fw, -0.14)), v3.add(pel, v3.add(v3.scale(fw, -0.30), [0, -0.38, 0])), 0.27]];
    lampCapF.fill(0);
    caps.forEach((c, k) => { lampCapF.set([c[0][0], c[0][1], c[0][2], c[2], c[1][0], c[1][1], c[1][2], 0], k * 8); });
    uset('lcap', lampCapF); uset('ltr', lampOccF); uset('lampN', [caps.length, nt, prof.noLampShade ? 0 : 1, 0]);
    lamp.near = near;
  }
  function stepLamp(dt) {
    lampCasters();
    const target = lamp.auto ? (sky.night > 0.2 ? 1 : 0) : (lamp.want ? 1 : 0);
    lamp.k += (target - lamp.k) * (1 - Math.exp(-dt * 3.2));
    if (Math.abs(target - lamp.k) < 0.002) lamp.k = target;
    if ($('lamp')) $('lamp').classList.toggle('on', target > 0.5);
    if (!player.on || lamp.k <= 0.002) { uset('lamp', [0, -1e4, 0, 0]); uset('lampUp', [0, 1, 0, 0]); lamp.hand0 = null; lamp.rel = null; lamp.an0 = null; return; }
    const h = lamp.gripF ? xform(pose.model, 0, lamp.gripF) : jointPos('hand_r'), L = lamp.LEN;
    if (!lamp.hand0 || v3.len(v3.sub(h, lamp.hand0)) > 1.2) { lamp.p = [h[0], h[1] - L, h[2]]; lamp.v = [0, 0, 0]; lamp.hand0 = h; lamp.rel = null; lamp.an0 = null; }
    // (what it swings from: the hand's place relative to him, eased over a fifth of a second and put back on him. He
    // steadies it as anyone carrying a lantern does: swung from the hand itself it took every jolt of his stride)
    const pp = [player.x, player.y, player.z], rel = v3.sub(h, pp);
    if (!lamp.rel) lamp.rel = rel;
    lamp.rel = v3.lerp(lamp.rel, rel, 1 - Math.exp(-dt / num('lampsteady', 0.20)));
    const an = v3.add(pp, lamp.rel);
    if (!lamp.an0) lamp.an0 = an;
    const n = Math.max(1, Math.min(8, Math.ceil(dt / 0.006))), sd = dt / n, CMAX = Math.cos(num('lampmax', 1.05));
    // (how fast what it hangs from is moving: its swing dies away about that, not about the ground. Slowed against
    // the ground, it trailed behind him at a steady slant whenever he moved)
    const av = dt > 0 ? v3.scale(v3.sub(an, lamp.an0), 1 / dt) : [0, 0, 0];
    for (let q = 0; q < n && dt > 0; q++) {
      const hh = v3.lerp(lamp.an0, an, (q + 1) / n), p0 = lamp.p.slice();
      lamp.v[1] -= 9.81 * sd;
      for (let k = 0; k < 3; k++) lamp.p[k] += lamp.v[k] * sd;
      let dv = v3.sub(lamp.p, hh), l = v3.len(dv) || 1e-6;
      dv = v3.scale(dv, 1 / l);
      // (its hoop stops it at sixty degrees from hanging)
      if (-dv[1] < CMAX) { const hz = Math.hypot(dv[0], dv[2]) || 1e-6, sn = Math.sqrt(1 - CMAX * CMAX); dv = [dv[0] / hz * sn, -CMAX, dv[2] / hz * sn]; }
      lamp.p = v3.add(hh, v3.scale(dv, L));
      const dm = Math.exp(-sd * num('lampdamp', 3.4));
      for (let k = 0; k < 3; k++) lamp.v[k] = av[k] + ((lamp.p[k] - p0[k]) / sd - av[k]) * dm;
    }
    lamp.an0 = an; lamp.hand0 = h;
    // (it is drawn hanging from the hand itself, the way it hangs from the steadied place)
    const up = v3.norm(v3.sub(an, lamp.p)), e = sstep(0, 1, lamp.k), t = simTime;
    lamp.at = v3.sub(h, v3.scale(up, L)); lamp.swing = Math.acos(clamp(up[1], -1, 1));
    lamp.flick = 0.93 + 0.07 * (0.5 * Math.sin(t * 17.3) + 0.3 * Math.sin(t * 31.7 + 1.3) + 0.2 * Math.sin(t * 7.1 + 0.4));
    uset('lamp', [lamp.at[0], lamp.at[1], lamp.at[2], e * lamp.flick]); uset('lampUp', [up[0], up[1], up[2], e]);
  }
  // its shape: a base and a cap of dark metal, four posts, a glass with the flame in it, and the handle up to the hand
  const lampMesh = (() => {
    const d = [], idx = []; let n = 0;
    const V = (p, nn, mat) => { d.push(p[0], p[1], p[2], nn[0], nn[1], nn[2], mat); return n++; };
    const ring = (r0, y0, r1, y1, mat, sides = 12) => {
      const b = n, sl = Math.atan2(r0 - r1, y1 - y0);
      for (let k = 0; k <= sides; k++) { const a = k / sides * 6.2832, c = Math.cos(a), sn = Math.sin(a), nn = [c * Math.cos(sl), Math.sin(sl), sn * Math.cos(sl)]; V([c * r0, y0, sn * r0], nn, mat); V([c * r1, y1, sn * r1], nn, mat); }
      for (let k = 0; k < sides; k++) { const a = b + k * 2; idx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3); }
    };
    const disc = (r, y, up, mat) => { const b = n; V([0, y, 0], [0, up, 0], mat); for (let k = 0; k <= 12; k++) { const a = k / 12 * 6.2832; V([Math.cos(a) * r, y, Math.sin(a) * r], [0, up, 0], mat); } for (let k = 0; k < 12; k++) idx.push(b, b + 1 + k, b + 2 + k); };
    ring(0.058, -0.112, 0.058, -0.094, 0); disc(0.058, -0.112, -1, 0); disc(0.058, -0.094, 1, 0);          // the base
    ring(0.044, -0.094, 0.044, 0.078, 1);                                                              // the glass
    ring(0.062, 0.078, 0.062, 0.088, 0); ring(0.062, 0.088, 0.020, 0.128, 0); disc(0.062, 0.078, -1, 0);      // the cap
    for (let k = 0; k < 4; k++) {                                                                      // the posts
      const a = k / 4 * 6.2832 + 0.785, c = Math.cos(a), sn = Math.sin(a), r = 0.052, w = 0.0045, b = n;
      for (const [u, y] of [[-1, -0.094], [1, -0.094], [-1, 0.078], [1, 0.078]]) V([c * r - sn * w * u, y, sn * r + c * w * u], [c, 0, sn], 0);
      idx.push(b, b + 1, b + 2, b + 2, b + 1, b + 3);
    }
    {                                                                                                  // the handle: a hoop from the cap up to the hand
      const N = 14, b = n, top = 0.21, half = 0.062;
      for (let k = 0; k <= N; k++) { const a = k / N * Math.PI, x = Math.cos(a) * half, y = 0.118 + Math.sin(a) * (top - 0.118), nn = v3.norm([Math.cos(a), Math.sin(a), 0]); V([x, y, -0.004], nn, 0); V([x, y, 0.004], nn, 0); }
      for (let k = 0; k < N; k++) { const a = b + k * 2; idx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3); }
    }
    const vb = device.createBuffer({ size: d.length * 4, usage: BU.VERTEX | BU.COPY_DST }); device.queue.writeBuffer(vb, 0, new Float32Array(d));
    const ia = new Uint16Array(idx.length + (idx.length & 1)); ia.set(idx);
    const ib = device.createBuffer({ size: ia.byteLength, usage: BU.INDEX | BU.COPY_DST }); device.queue.writeBuffer(ib, 0, ia);
    return { vb, ib, count: idx.length };
  })();
  // the eye follows him; left alone on the tour it moves from one view to the next by itself
  const SHOTS = [[6.0, 0.13, Math.PI, 12], [9.0, 0.07, 2.25, 11], [4.2, 0.04, 0.55, 9], [15, 0.30, Math.PI - 0.55, 11], [5.0, 0.10, Math.PI + 0.5, 10], [58, 0.86, Math.PI + 0.2, 9], [7.5, 0.16, Math.PI - 0.9, 11], [3.6, 0.02, 3.6, 8]];
  function followCamera(dt) {
    if (!player.on || cam.free) return;
    const k = 1 - Math.exp(-dt * 9);
    cam.tx += (player.x - cam.tx) * k; cam.tz += (player.z - cam.tz) * k;
    cam.ty += (player.y + 1.32 - cam.ty) * (1 - Math.exp(-dt * 7));
    if (Math.hypot(player.x - cam.tx, player.z - cam.tz) > 30) { cam.tx = player.x; cam.tz = player.z; cam.ty = player.y + 1.32; }
    if (tour.on) {
      tour.shotT += dt;
      const s = SHOTS[tour.shot % SHOTS.length];
      if (tour.shotT > s[3]) { tour.shot++; tour.shotT = 0; }
      const e = 1 - Math.exp(-dt * 0.9);
      tour.dist += (s[0] - tour.dist) * e; tour.pitch += (s[1] - tour.pitch) * e;
      let d = s[2] - tour.yawOff; d = Math.atan2(Math.sin(d), Math.cos(d)); tour.yawOff += d * (1 - Math.exp(-dt * 0.6));
      const heading = Math.atan2(player.vz || Math.cos(player.yaw), player.vx || Math.sin(player.yaw));
      tour.head = tour.head === undefined ? heading : tour.head + Math.atan2(Math.sin(heading - tour.head), Math.cos(heading - tour.head)) * (1 - Math.exp(-dt * 0.8));
      cam.yaw = tour.head + tour.yawOff + 0.25 * Math.sin(tour.t * 0.11); cam.dist = tour.dist; cam.pitch = tour.pitch + 0.02 * Math.sin(tour.t * 0.17);
    }
  }
  addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
    keys[e.code] = true;
    if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) { e.preventDefault(); setTour(false); }
  });
  addEventListener('keyup', (e) => { keys[e.code] = false; });
  addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
  function setTour(on) {
    if (on && !tour.on) { tour.dist = cam.dist; tour.pitch = cam.pitch; tour.head = undefined; tour.yawOff = Math.PI; tour.shotT = 0; tour.mode = 'home'; tour.home = [player.x, player.z]; }
    tour.on = on; if ($('tour')) $('tour').classList.toggle('on', on);
  }
  if ($('tour')) $('tour').onclick = () => setTour(!tour.on);

  // ---- the cloak: a sheet of cloth pinned round his shoulders, hanging down his back
  const CW = 13, CH = 17, CN_ = CW * CH;
  const cloak = { p: new Float32Array(CN_ * 3), q: new Float32Array(CN_ * 3), nrm: new Float32Array(CN_ * 3), rest: new Float32Array(CN_ * 3), cons: [], tether: new Float32Array(CN_), ready: false,
    vdata: new Float32Array(CN_ * 8), vbuf: device.createBuffer({ size: CN_ * 32, usage: BU.VERTEX | BU.COPY_DST }), ibuf: null, indexCount: (CW - 1) * (CH - 1) * 6 };
  {
    // its shape at rest, in the figure's own space: a part of a cone, open at the front
    for (let r = 0; r < CH; r++) for (let c = 0; c < CW; c++) {
      const th = (c / (CW - 1) * 2 - 1) * 1.78, s = r * 0.066, out = [Math.sin(th), 0, -Math.cos(th)];
      const px = 0.188 * Math.sin(th), py = 1.540 - 0.035 * Math.sin(th) * Math.sin(th), pz = -0.020 - 0.135 * Math.cos(th);
      cloak.rest.set([px + out[0] * s * 0.30, py - s * 0.95, pz + out[2] * s * 0.30], (r * CW + c) * 3);
    }
    const dist = (a, b) => Math.hypot(cloak.rest[a * 3] - cloak.rest[b * 3], cloak.rest[a * 3 + 1] - cloak.rest[b * 3 + 1], cloak.rest[a * 3 + 2] - cloak.rest[b * 3 + 2]);
    const add = (a, b, k) => cloak.cons.push([a, b, dist(a, b), k]);
    for (let r = 0; r < CH; r++) for (let c = 0; c < CW; c++) {
      const i = r * CW + c;
      if (c + 1 < CW) add(i, i + 1, 1); if (r + 1 < CH) add(i, i + CW, 1);
      if (c + 1 < CW && r + 1 < CH) { add(i, i + CW + 1, 0.6); add(i + 1, i + CW, 0.6); }
      if (c + 2 < CW) add(i, i + 2, 0.25); if (r + 2 < CH) add(i, i + 2 * CW, 0.25);
      cloak.tether[i] = r * 0.066 * 1.04;
    }
    const idx = new Uint16Array(cloak.indexCount); let k = 0;
    for (let r = 0; r < CH - 1; r++) for (let c = 0; c < CW - 1; c++) { const i = r * CW + c; idx.set([i, i + CW, i + 1, i + 1, i + CW, i + CW + 1], k); k += 6; }
    cloak.ibuf = device.createBuffer({ size: idx.byteLength, usage: BU.INDEX | BU.COPY_DST }); device.queue.writeBuffer(cloak.ibuf, 0, idx);
  }
  // the wind where he stands, worked out here the way the coarse wind grid does it (mean wind and gusts)
  function windAtCPU(x, z) {
    let g = 0;
    for (const gu of gusts) {
      const dx = x - gu.x, dz = z - gu.z, al = dx * gu.dx + dz * gu.dz, ac = -dx * gu.dz + dz * gu.dx;
      const env = sstep(0, 2.5, gu.age) * sstep(gu.life, gu.life - 5, gu.age);
      g += gu.amp * env * (1 - sstep(-4, 3, al)) * Math.exp(Math.min(al, 0) / gu.len) * Math.exp(-ac * ac / (gu.rad * gu.rad));
    }
    const k = 1 + wx.gusty * (1.15 * g + 0.25 * Math.sin(simTime * 1.3 + x * 0.05) + 0.15 * Math.sin(simTime * 2.9 + z * 0.08));
    return [wx.wind[0] * k, wx.wind[1] * k];
  }
  const CAPS = [['pelvis', 'spine_02', 0.170], ['spine_02', 'neck_01', 0.165], ['clavicle_l', 'upperarm_l', 0.090], ['clavicle_r', 'upperarm_r', 0.090], ['thigh_l', 'calf_l', 0.105], ['thigh_r', 'calf_r', 0.105], ['calf_l', 'foot_l', 0.075], ['calf_r', 'foot_r', 0.075],
    ['upperarm_l', 'lowerarm_l', 0.070], ['upperarm_r', 'lowerarm_r', 0.070], ['lowerarm_l', 'hand_l', 0.055], ['lowerarm_r', 'hand_r', 0.055]];
  const pinM = new Float32Array(16);
  function stepCloak(dt) {
    if (!player.on) return;
    const { p, q, rest, cons } = cloak, J = FIG.J;
    // the collar rides on the bone of his upper chest
    mulInto(pinM, 0, pose.model, 0, figF, 16 + J.spine_03 * 16);
    const far = Math.hypot(p[0] - player.x, p[2] - player.z) > 4;
    if (!cloak.ready || far) {
      for (let i = 0; i < CN_; i++) { const w = xform(pinM, 0, [rest[i * 3], rest[i * 3 + 1], rest[i * 3 + 2]]); p.set(w, i * 3); q.set(w, i * 3); }
      cloak.ready = true;
    }
    if (dt <= 0) return;
    const caps = CAPS.map(([a, b, r]) => [jointPos(a), jointPos(b), r]);
    const wind = windAtCPU(player.x, player.z);
    const sub = 3, h = Math.min(dt, 1 / 30) / sub, damp = Math.pow(0.975, 60 * h * sub / sub);
    const pins = []; for (let c = 0; c < CW; c++) pins.push(xform(pinM, 0, [rest[c * 3], rest[c * 3 + 1], rest[c * 3 + 2]]));
    for (let s2 = 0; s2 < sub; s2++) {
      const tt = (s2 + 1) / sub;
      // normals, for the push of the air
      for (let r = 0; r < CH; r++) for (let c = 0; c < CW; c++) {
        const i = r * CW + c, a = (r * CW + Math.max(c - 1, 0)) * 3, b = (r * CW + Math.min(c + 1, CW - 1)) * 3, u = (Math.max(r - 1, 0) * CW + c) * 3, d = (Math.min(r + 1, CH - 1) * CW + c) * 3;
        const ex = p[b] - p[a], ey = p[b + 1] - p[a + 1], ez = p[b + 2] - p[a + 2], fx = p[d] - p[u], fy = p[d + 1] - p[u + 1], fz = p[d + 2] - p[u + 2];
        let nx = ey * fz - ez * fy, ny = ez * fx - ex * fz, nz2 = ex * fy - ey * fx; const l = Math.hypot(nx, ny, nz2) || 1;
        cloak.nrm[i * 3] = nx / l; cloak.nrm[i * 3 + 1] = ny / l; cloak.nrm[i * 3 + 2] = nz2 / l;
      }
      for (let i = 0; i < CN_; i++) {
        const o = i * 3;
        if (i < CW) {      // pinned: carried by the body
          const w = pins[i]; q[o] = p[o]; q[o + 1] = p[o + 1]; q[o + 2] = p[o + 2];
          p[o] += (w[0] - p[o]) * tt; p[o + 1] += (w[1] - p[o + 1]) * tt; p[o + 2] += (w[2] - p[o + 2]) * tt;
          continue;
        }
        const vx = (p[o] - q[o]) * damp, vy = (p[o + 1] - q[o + 1]) * damp, vz = (p[o + 2] - q[o + 2]) * damp;
        // the air pushes on the cloth where it meets it face on
        const rx = wind[0] - vx / h, ry = -vy / h, rz = wind[1] - vz / h;
        const nx = cloak.nrm[o], ny = cloak.nrm[o + 1], nz2 = cloak.nrm[o + 2], dn = (rx * nx + ry * ny + rz * nz2) * 1.9;
        const fl = 0.6 * Math.sin(simTime * 9 + i * 1.7) * Math.hypot(rx, rz) * 0.25;      // flutter
        q[o] = p[o]; q[o + 1] = p[o + 1]; q[o + 2] = p[o + 2];
        p[o] += vx + (nx * (dn + fl)) * h * h; p[o + 1] += vy + (-9.8 + ny * (dn + fl)) * h * h; p[o + 2] += vz + (nz2 * (dn + fl)) * h * h;
      }
      for (let it = 0; it < 4; it++) {
        for (const [a, b, len, kk] of cons) {
          const ao = a * 3, bo = b * 3, dx = p[bo] - p[ao], dy = p[bo + 1] - p[ao + 1], dz = p[bo + 2] - p[ao + 2], l = Math.hypot(dx, dy, dz) || 1e-6;
          const wa = a < CW ? 0 : 1, wb = b < CW ? 0 : 1; if (wa + wb === 0) continue;
          const corr = (l - len) / l * kk / (wa + wb);
          p[ao] += dx * corr * wa; p[ao + 1] += dy * corr * wa; p[ao + 2] += dz * corr * wa;
          p[bo] -= dx * corr * wb; p[bo + 1] -= dy * corr * wb; p[bo + 2] -= dz * corr * wb;
        }
        // cloth does not stretch: no point may be further from its pin than the cloth between them is long
        for (let i = CW; i < CN_; i++) {
          const o = i * 3, po = (i % CW) * 3, dx = p[o] - p[po], dy = p[o + 1] - p[po + 1], dz = p[o + 2] - p[po + 2], l = Math.hypot(dx, dy, dz), mx = cloak.tether[i];
          if (l > mx) { const s3 = mx / l; p[o] = p[po] + dx * s3; p[o + 1] = p[po + 1] + dy * s3; p[o + 2] = p[po + 2] + dz * s3; }
        }
        // it lies on his body, not in it
        for (let i = CW; i < CN_; i++) {
          const o = i * 3;
          for (const [a, b, r] of caps) {
            const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2], t = clamp(((p[o] - a[0]) * abx + (p[o + 1] - a[1]) * aby + (p[o + 2] - a[2]) * abz) / (abx * abx + aby * aby + abz * abz), 0, 1);
            const dx = p[o] - (a[0] + abx * t), dy = p[o + 1] - (a[1] + aby * t), dz = p[o + 2] - (a[2] + abz * t), l = Math.hypot(dx, dy, dz), rr = r + 0.012;
            if (l < rr && l > 1e-5) { const s3 = rr / l; p[o] = a[0] + abx * t + dx * s3; p[o + 1] = a[1] + aby * t + dy * s3; p[o + 2] = a[2] + abz * t + dz * s3; }
          }
          const g = heightAt(p[o], p[o + 2]) + 0.03; if (p[o + 1] < g) p[o + 1] = g;
        }
      }
    }
    // to the GPU: place, normal, and where on the cloth each point is
    const vd = cloak.vdata;
    for (let r = 0; r < CH; r++) for (let c = 0; c < CW; c++) {
      const i = r * CW + c, o = i * 8;
      vd[o] = p[i * 3]; vd[o + 1] = p[i * 3 + 1]; vd[o + 2] = p[i * 3 + 2]; vd[o + 3] = cloak.nrm[i * 3]; vd[o + 4] = cloak.nrm[i * 3 + 1]; vd[o + 5] = cloak.nrm[i * 3 + 2]; vd[o + 6] = c / (CW - 1); vd[o + 7] = r / (CH - 1);
    }
    device.queue.writeBuffer(cloak.vbuf, 0, vd);
  }

  // ---- drawing him
  const LFig = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: 'uniform' } }] });
  const bgFig = bgOf(LFig, [figUBO]);
  const CEL = /* wgsl */`
    // drawn as a film draws its people: a lit tone and a shade tone with a clean turn between them,
    // the shade lit by the sky and by the grass below, and a rim of light when the sun is behind
    fn celShade(alb: vec3f, N: vec3f, wp: vec3f, soft: f32) -> vec3f {
      let L = U.sunDir.xyz; let V = normalize(U.camPos.xyz - wp);
      let sh = shadowAt(wp + N * 0.03) * cloudShade(wp);
      let ndl = dot(N, L);
      let tone = smoothstep(-0.03 - soft, 0.13 + soft, ndl) * sh;
      let skyL = U.ambCol.rgb * (0.46 + 0.30 * N.y);
      let bounce = sunLight() * vec3f(0.07, 0.12, 0.03) * sat(0.5 - N.y * 0.6) * cloudShade(wp);
      let lit = sunLight() * (0.86 + 0.14 * sat(ndl)) + skyL * 0.45;
      var c = alb * mix(skyL * 0.90 + bounce, lit, tone);
      let rim = pow(1.0 - sat(dot(N, V)), 3.0) * sat(dot(-V, L) * 0.7 + 0.5) * sh;
      c += sunLight() * alb * rim * 1.3;
      c += alb * lampLight(wp, N, 0.35);
      // under water
      let depth = YW - wp.y;
      if (depth > 0.0) { c *= exp(-depth * 2.0 * vec3f(0.42, 0.085, 0.065)); }
      return c;
    }
  `;
  const figWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${CEL}
    struct Fig { model: mat4x4f, joints: array<mat4x4f, ${NJ}>, misc: vec4f };
    @group(2) @binding(0) var<uniform> F: Fig;
    struct VI { @location(0) pos: vec3f, @location(1) nrm: vec3f, @location(2) w: vec4f, @location(3) j: vec4u, @location(4) mat: f32 };
    struct VO { @builtin(position) pos: vec4f, @location(0) wp: vec3f, @location(1) nrm: vec3f, @location(2) rest: vec3f, @location(3) mat: f32 };
    fn skinM(v: VI) -> mat4x4f { return F.model * (F.joints[v.j.x] * v.w.x + F.joints[v.j.y] * v.w.y + F.joints[v.j.z] * v.w.z + F.joints[v.j.w] * v.w.w); }
    @vertex fn vs(v: VI) -> VO {
      let m = skinM(v);
      var o: VO; o.wp = (m * vec4f(v.pos, 1.0)).xyz; o.nrm = (m * vec4f(v.nrm, 0.0)).xyz; o.rest = v.pos; o.mat = v.mat;
      o.pos = U.viewProj * vec4f(o.wp, 1.0);
      return o;
    }
    @vertex fn vsShadow(v: VI) -> @builtin(position) vec4f { return U.shadowVP2 * (skinM(v) * vec4f(v.pos, 1.0)); }
    // the inked line round him: his own shape, swollen by a pixel or so, turned inside out and drawn dark behind him
    @vertex fn vsLine(v: VI) -> VO {
      let m = skinM(v);
      var o: VO; o.wp = (m * vec4f(v.pos, 1.0)).xyz; o.nrm = normalize((m * vec4f(v.nrm, 0.0)).xyz); o.rest = v.pos; o.mat = v.mat;
      let d = distance(o.wp, U.camPos.xyz);
      o.wp += o.nrm * clamp(1.5 * d / U.res.z, 0.0025, 0.03);
      o.pos = U.viewProj * vec4f(o.wp, 1.0);
      if (v.mat > 6.5) { o.pos = vec4f(0.0, 0.0, -1.0, 1.0); }      // (not the hat: it is a thin sheet, and its swollen copy would cover it)
      return o;
    }
    @fragment fn fsLine(i: VO) -> @location(0) vec4f {
      let ink = vec3f(0.045, 0.030, 0.035) * (U.ambCol.rgb * 0.5 + sunLight() * 0.3);
      return vec4f(applyAir(ink, i.wp), 1.0);
    }
    @fragment fn fs(i: VO, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
      var N = normalize(i.nrm); if (!ff) { N = -N; }
      let m = i32(i.mat + 0.5);
      var alb = vec3f(0.62, 0.40, 0.29);                                    // skin
      var soft = 0.03;
      if (m == 0 || m == 1) { alb = vec3f(0.035, 0.022, 0.015); }           // brows, lashes
      if (m == 2) { alb = vec3f(0.030, 0.022, 0.018); }                     // eyes
      if (m == 3) { alb = mix(vec3f(0.085, 0.070, 0.058), vec3f(0.62, 0.57, 0.46), smoothstep(0.985, 1.005, i.rest.y)); }      // trousers, shirt
      if (m == 5) { alb = vec3f(0.060, 0.038, 0.024); }                     // boots
      if (m == 6) { alb = vec3f(0.050, 0.030, 0.018); }                     // hair
      if (m == 7) {                                                          // the hat: straw, in rings
        let r = length(i.rest.xz);
        alb = vec3f(0.60, 0.46, 0.20) * (0.90 + 0.10 * sin(r * 230.0)) * (0.93 + 0.14 * nz(i.rest.xz * 3.0).r);
        if (!ff) { alb *= 0.62; }
        soft = 0.08;
      }
      if (m == 8) { alb = vec3f(0.33, 0.045, 0.040); }                      // its band
      return vec4f(applyAir(celShade(alb, N, i.wp, soft), i.wp), 1.0);
    }
  `;
  const figBuffers = [{ arrayStride: FIGV, attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }, { shaderLocation: 2, offset: 24, format: 'float32x4' },
    { shaderLocation: 3, offset: 40, format: 'uint8x4' }, { shaderLocation: 4, offset: 44, format: 'float32' }] }];
  const pFig = renderPipe({ label: 'figure', code: figWGSL, layout: mkLayout(L0, LScene, LFig), targets: [{ format: HDR }], buffers: figBuffers });
  const pFigLine = renderPipe({ label: 'figure-line', code: figWGSL, vs: 'vsLine', fs: 'fsLine', layout: mkLayout(L0, LScene, LFig), targets: [{ format: HDR }], buffers: figBuffers, cull: 'front' });
  const pFigShadow = renderPipe({ label: 'figure-shadow', code: figWGSL.replace('${SCENE_OFF}', ''), vs: 'vsShadow', layout: mkLayout(L0, LScene, LFig), targets: null, buffers: figBuffers, samples: 1, depthCompare: 'less', depthBias: 2, slope: 2.0 });
  const cloakWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${CEL}
    struct VI { @location(0) pos: vec3f, @location(1) nrm: vec3f, @location(2) uv: vec2f };
    struct VO { @builtin(position) pos: vec4f, @location(0) wp: vec3f, @location(1) nrm: vec3f, @location(2) uv: vec2f };
    @vertex fn vs(v: VI) -> VO { var o: VO; o.wp = v.pos; o.nrm = v.nrm; o.uv = v.uv; o.pos = U.viewProj * vec4f(v.pos, 1.0); return o; }
    @vertex fn vsShadow(v: VI) -> @builtin(position) vec4f { return U.shadowVP2 * vec4f(v.pos, 1.0); }
    @fragment fn fs(i: VO, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
      var N = normalize(i.nrm); if (!ff) { N = -N; }
      // crimson, with a pale hem; its lining is darker
      var alb = vec3f(0.42, 0.030, 0.035);
      alb = mix(alb, vec3f(0.60, 0.47, 0.24), smoothstep(0.925, 0.94, i.uv.y) * (1.0 - smoothstep(0.985, 1.0, i.uv.y)));
      // the weave, and soft folds running down from the shoulders
      alb *= 0.94 + 0.10 * nz(i.uv * vec2f(6.0, 9.0)).r;
      let V = normalize(U.camPos.xyz - i.wp);
      if (dot(N, V) < 0.0) { N = -N; }
      var c = celShade(alb, N, i.wp, 0.10);
      // light through the cloth when the sun is behind it
      c += sunLight() * alb * vec3f(1.6, 0.6, 0.5) * sat(-dot(N, U.sunDir.xyz)) * 0.35 * cloudShade(i.wp);
      return vec4f(applyAir(c, i.wp), 1.0);
    }
  `;
  const lampWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    struct VI { @location(0) pos: vec3f, @location(1) nrm: vec3f, @location(2) mat: f32 };
    struct VO { @builtin(position) pos: vec4f, @location(0) wp: vec3f, @location(1) nrm: vec3f, @location(2) mat: f32, @location(3) lp: vec3f };
    @vertex fn vs(v: VI) -> VO {
      let up = normalize(U.lampUp.xyz); let sc = U.lampUp.w;
      let sd = normalize(cross(up, vec3f(0.31, 0.0, 0.95))); let fw = cross(sd, up);
      var o: VO;
      o.wp = U.lamp.xyz + (sd * v.pos.x + up * v.pos.y + fw * v.pos.z) * sc;
      o.nrm = sd * v.nrm.x + up * v.nrm.y + fw * v.nrm.z; o.mat = v.mat; o.lp = v.pos;
      o.pos = U.viewProj * vec4f(o.wp, 1.0);
      if (sc <= 0.01) { o.pos = vec4f(0.0, 0.0, -1.0, 1.0); }
      return o;
    }
    @fragment fn fs(i: VO) -> @location(0) vec4f {
      let N = normalize(i.nrm);
      var c: vec3f;
      if (i.mat > 0.5) {
        // the glass: the flame behind it, brightest at its heart
        let hh = 1.0 - smoothstep(0.0, 0.085, abs(i.lp.y + 0.02));
        c = LAMP_C * (1.2 + 7.5 * hh * hh) * U.lamp.w + vec3f(0.012);
      } else {
        c = vec3f(0.040, 0.034, 0.028) * (U.ambCol.rgb * 0.6 + sunLight() * max(dot(N, U.sunDir.xyz), 0.0) * cloudShade(i.wp)) + LAMP_C * 0.05 * U.lamp.w;
      }
      return vec4f(applyAir(c, i.wp), 1.0);
    }
    // the air round it glows: a soft disc that faces the eye, added on
    struct HO { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
    @vertex fn vsHalo(@builtin(vertex_index) vi: u32) -> HO {
      let cq = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
      // (bigger in rain and mist, where there is more in the air to light)
      let r = (0.55 + 0.9 * U.wx3.x + 900.0 * U.wx.z) * U.lampUp.w;
      var o: HO; o.uv = cq;
      o.pos = U.viewProj * vec4f(U.lamp.xyz + (U.camRight.xyz * cq.x + U.camUp.xyz * cq.y) * r, 1.0);
      if (U.lamp.w <= 0.001) { o.pos = vec4f(0.0, 0.0, -1.0, 1.0); }
      return o;
    }
    @fragment fn fsHalo(i: HO) -> @location(0) vec4f {
      let r = length(i.uv); let a = (1.0 - smoothstep(0.0, 1.0, r));
      return vec4f(LAMP_C * (${f1(num('lamphalo', 0.16))} * a * a * a * U.lamp.w), 0.0);
    }
  `;
  const pLamp = renderPipe({ label: 'lantern', code: lampWGSL, layout: mkLayout(L0, LScene), targets: [{ format: HDR }], buffers: [{ arrayStride: 28, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }, { shaderLocation: 2, offset: 24, format: 'float32' }] }] });
  const pLampHalo = (() => {
    const m = shader(lampWGSL, 'lantern-halo');
    return device.createRenderPipeline({ label: 'lantern-halo', layout: mkLayout(L0, LScene), vertex: { module: m, entryPoint: 'vsHalo' },
      fragment: { module: m, entryPoint: 'fsHalo', targets: [{ format: HDR, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' }, multisample: { count: MSAA },
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' } });
  })();
  const cloakBuffers = [{ arrayStride: 32, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }, { shaderLocation: 2, offset: 24, format: 'float32x2' }] }];
  const pCloak = renderPipe({ label: 'cloak', code: cloakWGSL, layout: mkLayout(L0, LScene), targets: [{ format: HDR }], buffers: cloakBuffers });
  const pCloakShadow = renderPipe({ label: 'cloak-shadow', code: cloakWGSL, vs: 'vsShadow', layout: mkLayout(L0, LScene), targets: null, buffers: cloakBuffers, samples: 1, depthCompare: 'less', depthBias: 2, slope: 2.0 });
  function drawFigure(p, shadow) {
    if (!FIG || !player.on) return;
    p.setPipeline(shadow ? pFigShadow : pFig); p.setBindGroup(2, bgFig);
    p.setVertexBuffer(0, FIG.vbuf); p.setIndexBuffer(FIG.ibuf, 'uint32'); p.drawIndexed(FIG.indexCount);
    if (!shadow && !prof.noLine) { p.setPipeline(pFigLine); p.drawIndexed(FIG.indexCount); }
    p.setPipeline(shadow ? pCloakShadow : pCloak);
    p.setVertexBuffer(0, cloak.vbuf); p.setIndexBuffer(cloak.ibuf, 'uint16'); p.drawIndexed(cloak.indexCount);
    if (!shadow && lamp.k > 0.01) { p.setPipeline(pLamp); p.setVertexBuffer(0, lampMesh.vb); p.setIndexBuffer(lampMesh.ib, 'uint16'); p.drawIndexed(lampMesh.count); }
  }

  // ---- the hills' own shadows: from each place a ray is marched towards the light over the height map;
  // how nearly the land comes to blocking it gives a soft edge. Redone whenever the light has moved.
  const sunVisWGSL = /* wgsl */`
    ${G0}
    ${FST}
    @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let p = (fc.xy / ${f1(SVN)} - 0.5) * ${f1(SVSPAN)};
      let L = U.sunDir.xyz;
      let o = vec3f(p.x, hAt(p) + 1.2, p.y);
      var vis = 1.0; var t = 7.0;
      for (var i = 0; i < 44; i++) {
        let q = o + L * t;
        let clear = q.y - hAt(q.xz);
        vis = min(vis, 22.0 * clear / t + 0.5);
        if (vis <= 0.0 || q.y > 620.0) { break; }
        t *= 1.19;
      }
      return vec4f(clamp(vis, 0.0, 1.0));
    }
  `;
  const pSunVis = renderPipe({ label: 'sun-vis', code: sunVisWGSL, vs: 'vsFull', layout: mkLayout(L0), targets: [{ format: 'r8unorm' }], depth: 'none', samples: 1 });
  const sunVisState = { dir: [0, 0, 0] };
  function updateSunVis(enc) {
    const d = sunVisState.dir;
    if (Math.hypot(lightDir[0] - d[0], lightDir[1] - d[1], lightDir[2] - d[2]) < 0.004) return;
    sunVisState.dir = lightDir.slice();
    const p = enc.beginRenderPass({ colorAttachments: [{ view: sunVisView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 1, 1, 1] }] });
    p.setPipeline(pSunVis); p.setBindGroup(0, bg0); p.draw(3); p.end();
  }

  // ---- shadows: a small map round the walker, a wide one for the trees
  function lightMatrix(center, half, depth, texN) {
    const L = lightDir, f = [-L[0], -L[1], -L[2]];
    const s = v3.norm(v3.cross(f, Math.abs(L[1]) > 0.97 ? [1, 0, 0] : [0, 1, 0])), u = v3.cross(s, f);
    const texel = 2 * half / texN;
    const cx = Math.round(v3.dot(center, s) / texel) * texel, cy = Math.round(v3.dot(center, u) / texel) * texel, cz = v3.dot(center, f);
    const n = 0.1, fz = 2 * depth, k = 1 / (n - fz);
    return new Float32Array([s[0] / half, u[0] / half, -f[0] * k, 0, s[1] / half, u[1] / half, -f[1] * k, 0, s[2] / half, u[2] / half, -f[2] * k, 0, -cx / half, -cy / half, (cz - depth + n) * k, 1]);
  }
  function updateShadowMatrices() {
    const c = fromCab(1.5, -3);
    uset('shadowVP2', lightMatrix([c[0], CAB_Y + 1, c[1]], 25, 60, SHNEAR));
    uset('shadowVP', lightMatrix([cam.tx, cam.ty, cam.tz], 170, 400, SHN));
  }
  // what the cabin world stands in the yard, as bare triangles (x, y, z, counted from the cabin). uGrow: 0 while the
  // cabin is still an empty plot, 1 once it stands (its shadow grows with it)
  const casters = { n: 0, buf: null, grow: 1, ubo: device.createBuffer({ size: 16, usage: BU.UNIFORM | BU.COPY_DST }) };
  const LCast = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.VERTEX, buffer: { type: 'uniform' } }] });
  const bgCast = bgOf(LCast, [casters.ubo]);
  const castPipe = (vs) => renderPipe({ label: 'caster-' + vs, vs, layout: mkLayout(L0, LScene, LCast), targets: null, samples: 1, depthCompare: 'less', depthBias: 3, slope: 2.5,
    buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }], code: /* wgsl */`
    ${G0}
    @group(2) @binding(0) var<uniform> K: vec4f;
    fn place(v: vec3f) -> vec4f { let h = CAB + CABX * v.x + CABZ * v.z; return vec4f(h.x, ${CAB_Y.toFixed(4)} + v.y * K.x, h.y, 1.0); }
    @vertex fn vsNear(@location(0) v: vec3f) -> @builtin(position) vec4f { return U.shadowVP2 * place(v); }
    @vertex fn vsFar(@location(0) v: vec3f) -> @builtin(position) vec4f { return U.shadowVP * place(v); }
  ` });
  const pCastNear = castPipe('vsNear'), pCastFar = castPipe('vsFar');
  function setCasters(xyz) {
    if (casters.buf) casters.buf.destroy();
    casters.n = xyz.length / 3; casters.buf = casters.n ? device.createBuffer({ size: xyz.byteLength, usage: BU.VERTEX | BU.COPY_DST }) : null;
    if (casters.n) device.queue.writeBuffer(casters.buf, 0, xyz);
  }
  function drawCasters(p, pipe) {
    if (!casters.n || casters.grow <= 0.01) return;
    device.queue.writeBuffer(casters.ubo, 0, new Float32Array([casters.grow, 0, 0, 0]));
    p.setPipeline(pipe); p.setBindGroup(2, bgCast); p.setVertexBuffer(0, casters.buf); p.draw(casters.n);
  }
  // (the shadow passes may not look at the pictures they draw into: a second set of the scene's
  // pictures with other depth maps in their place)
  const dummyDepth = device.createTexture({ size: [4, 4], format: DEPTH, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING }).createView();
  const bgSceneShadow = [0, 1].map((k) => bgOf(LScene, [cloudPanoView[0], cloudPanoView[1], mtnA.createView(), mtnB.createView(), sampPano,
    windTex[k].createView(), bendTex[k].createView(), coarseTex.createView(), dummyDepth, sampCmp, trampleTex[k].createView(), rippleTex[k].createView(), dummyDepth, setTex[k].createView(), sunVisView]));
  function encodeShadows(enc) {
    let p = enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: shadowNearView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
    p.setBindGroup(0, bg0); p.setBindGroup(1, bgSceneShadow[gridK]);
    drawCasters(p, pCastNear);
    p.end();
    p = enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: shadowView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
    p.setBindGroup(0, bg0); p.setBindGroup(1, bgSceneShadow[gridK]);
    if (typeof drawFarShadowCasters === 'function') drawFarShadowCasters(p);
    drawCasters(p, pCastFar);
    p.end();
  }

  // ---- what his feet do to the grass: a fine grid round him (7 cm cells) of how far each bit of grass
  // is pushed over, as a spring with a memory. A foot lays the grass down away from itself; let go,
  // it swings back, but towards the set it has taken, which stands up again over half a minute.
  const trampUBO = device.createBuffer({ size: 96, usage: BU.UNIFORM | BU.COPY_DST });
  const trampWGSL = /* wgsl */`
    ${G0}
    ${FST}
    struct TrU { o: vec4f, footL: vec4f, footR: vec4f, body: vec4f, vel: vec4f, pad: vec4f };      // o: first cell now (x, z), last frame (x, z)
    @group(1) @binding(0) var<uniform> TR: TrU;
    @group(1) @binding(1) var texA: texture_2d<f32>;
    @group(1) @binding(2) var texB: texture_2d<f32>;
    @group(1) @binding(3) var texC: texture_2d<f32>;
    @group(1) @binding(4) var<storage, read> leanSum: array<i32>;
    fn cellOf(tx: vec2f, o: vec2f, n: f32) -> vec2f { let m = tx - o; return o + m - n * floor(m / n); }
    struct TOut { @location(0) a: vec4f, @location(1) b: vec4f };
    fn press(p: vec2f, f: vec4f, vd: vec2f, mv: f32, L: ptr<function, vec2f>, V: ptr<function, vec2f>, S: ptr<function, vec2f>, dt: f32) {
      // (2026-11-16, night: a foot laid every blade within 42 cm of it flat, away from itself. Standing, that was a
      // dark star of flat grass a metre across round each foot, wherever he stopped: "the flat ferns". A foot that
      // stands presses what is under its sole and leans what is beside it a little; the wide fan laid the way he
      // goes is for a foot that comes down at a walk. mv: 0 standing, 1 at a walk.)
      let dp = p - f.xz; let r = length(dp); let R = f.w * mix(${f1(num('standr', 0.5))}, 1.0, mv);
      if (r >= R || f.y > 0.30) { return; }
      let k = 1.0 - smoothstep(0.30 * R, R, r);
      let dir = normalize(dp / max(r, 1e-3) * 0.75 + vd * 0.65 + vec2f(1e-4, 0.0));
      let tgt = dir * (mix(0.10, 0.55, mv) + mix(1.30, 0.95, mv) * k);
      let kk = mix(k * k, k, mv);
      *L = mix(*L, tgt, kk); *V = *V * (1.0 - kk);
      *S = mix(*S, tgt * 0.80, kk * sat(dt * 14.0));
    }
    @fragment fn fs(@builtin(position) fc: vec4f) -> TOut {
      let n = ${f1(TRN)}; let cs = ${TRCELL};
      let cell = cellOf(floor(fc.xy), TR.o.xy, n);
      let p = (cell + 0.5) * cs;
      var L = vec2f(0.0); var V = vec2f(0.0); var S = vec2f(0.0); var Nl = vec2f(0.0);
      if (all(cell >= TR.o.zw) && all(cell < TR.o.zw + n) && U.misc.y > 3.0) {
        let a = textureLoad(texA, vec2i(fc.xy), 0); L = a.xy; V = a.zw;
        let b0 = textureLoad(texB, vec2i(fc.xy), 0); S = b0.xy; Nl = b0.zw;
      }
      // the rods of the near ring that lie over this cell: how far they are pushed off their own rest, on average
      // (the sums the grass pass made last frame; a mean of this frame's and the last, so that it does not flicker)
      let li = (u32(fc.x) + u32(fc.y) * ${TRN}u) * 4u;
      let sh = f32(leanSum[li + 2u]) / 1024.0;
      var Nn = vec2f(0.0);
      if (sh > 0.02) { Nn = vec2f(f32(leanSum[li]), f32(leanSum[li + 1u])) / (1024.0 * sh) * sat(sh / 0.6); }
      Nl = mix(Nl, Nn, 0.5);
      let dt = min(U.res.w, 0.034);
      S *= exp(-dt / 26.0);
      let h = hash21(cell); let om = 8.5 + 5.0 * h; let ze = 0.28 + 0.10 * fract(h * 5.7);
      V += (om * om * (S - L) - 2.0 * ze * om * V) * dt;
      L += V * dt;
      if (U.player.w > 0.5) {
        let sp = TR.body.w;
        let vd = TR.vel.xy / max(length(TR.vel.xy), 0.3);
        let mv = smoothstep(0.15, 1.0, length(TR.vel.xy)) * ${f1(1 - num('standstar', 0))} + ${f1(num('standstar', 0))};
        press(p, TR.footL, vd, mv, &L, &V, &S, dt);
        press(p, TR.footR, vd, mv, &L, &V, &S, dt);
        // his legs brushing through: a wider, lighter push that parts the grass as he goes
        let dp = p - TR.body.xz; let r = length(dp);
        let kb = (1.0 - smoothstep(0.20, 0.78, r)) * (0.25 + 0.75 * sat(sp / 3.0));
        let push = dp / max(r, 0.05) * 0.7 + vd * 0.5;
        V += push * kb * 26.0 * dt;
        // and what he has waded through stays leaning the way he went: a swath, not only footprints
        S = mix(S, normalize(push + vec2f(1e-4, 0.0)) * 0.95, kb * sat(sp) * sat(dt * 9.0));
      }
      let ll = length(L); if (ll > 1.45) { L *= 1.45 / ll; }
      var o: TOut; o.a = vec4f(L, V); o.b = vec4f(S, Nl);
      return o;
    }
  `;
  const mTramp = shader(trampWGSL, 'trample');
  const LTramp = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } }, { binding: 2, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } }, { binding: 3, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 4, visibility: SS.FRAGMENT, buffer: { type: 'read-only-storage' } },
  ] });
  const pTramp = device.createRenderPipeline({ layout: mkLayout(L0, LTramp), vertex: { module: mTramp, entryPoint: 'vsFull' }, fragment: { module: mTramp, entryPoint: 'fs', targets: [{ format: HDR }, { format: HDR }] } });
  const setViews = setTex.map(wv);
  const bgTramp = [0, 1].map((k) => bgOf(LTramp, [trampUBO, trampleViews[k], setViews[k], setViews[k], leanBuf]));
  const trampO = { now: [0, 0], prev: [0, 0] };
  function updateTrample(enc, dt) {
    trampO.prev = trampO.now.slice();
    const c = player.on ? [player.x, player.z] : [cam.tx, cam.tz];
    trampO.now = [Math.round(c[0] / TRCELL) - TRN / 2, Math.round(c[1] / TRCELL) - TRN / 2];
    uset('inter', [TRCELL, TRN, trampO.now[0], trampO.now[1]]);
    if (dt <= 0) return;
    const fl = player.footL, fr = player.footR, lift = (f) => f[1] - heightAt(f[0], f[2]) - 0.06;
    device.queue.writeBuffer(trampUBO, 0, new Float32Array([trampO.now[0], trampO.now[1], trampO.prev[0], trampO.prev[1],
      fl[0], player.air ? 9 : lift(fl), fl[2], 0.42, fr[0], player.air ? 9 : lift(fr), fr[2], 0.42, player.x, player.y, player.z, player.air ? 0 : player.speed, player.vx, player.vz, dt, 0, 0, 0, 0, 0]));
    const p = enc.beginRenderPass({ colorAttachments: [{ view: trampleViews[1 - gridK], loadOp: 'load', storeOp: 'store' }, { view: setViews[1 - gridK], loadOp: 'load', storeOp: 'store' }] });
    p.setPipeline(pTramp); p.setBindGroup(0, bg0); p.setBindGroup(1, bgTramp[gridK]); p.draw(3); p.end();
  }

  // ------------------------------------------------------------------ the lake
  // The bed is the land itself, tinted by the water over it where the ground is drawn. The surface
  // is one sheet laid over it: it mirrors the sky (clouds and mountains with it) and the hills,
  // lets the bed show through where it is shallow, and is ruffled by the same wind that moves the
  // grass, so a gust darkens the water as it crosses. Round the walker a small grid carries rings.
  const rippleWGSL = /* wgsl */`
    ${G0}
    ${FST}
    struct TrU { o: vec4f, footL: vec4f, footR: vec4f, body: vec4f, vel: vec4f, pad: vec4f, rip: vec4f, footY: vec4f };
    @group(1) @binding(0) var<uniform> TR: TrU;
    @group(1) @binding(1) var texA: texture_2d<f32>;
    @group(1) @binding(2) var texB: texture_2d<f32>;
    @group(1) @binding(3) var texC: texture_2d<f32>;
    fn cellOf(tx: vec2f, o: vec2f, n: f32) -> vec2f { let m = tx - o; return o + m - n * floor(m / n); }
    fn ld(i: vec2i) -> vec2f { let n = ${RPN}; return textureLoad(texA, vec2i((i.x % n + n) % n, (i.y % n + n) % n), 0).xy; }
    fn dip(p: vec2f, f: vec2f, r0: f32) -> f32 { let d = p - f; return exp(-dot(d, d) / (r0 * r0)); }
    @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
      let n = ${f1(RPN)}; let cs = ${RPCELL};
      let cell = cellOf(floor(fc.xy), TR.rip.xy, n);
      let p = (cell + 0.5) * cs;
      let depth = YW - hAt(p);
      if (depth < 0.015 || !(all(cell >= TR.rip.zw) && all(cell < TR.rip.zw + n)) || U.misc.y < 3.0) { return vec4f(0.0); }
      let i = vec2i(fc.xy);
      let a = ld(i);
      var h = a.x; var v = a.y;
      let dt = min(U.res.w, 0.025);
      let lap = ld(i + vec2i(1, 0)).x + ld(i - vec2i(1, 0)).x + ld(i + vec2i(0, 1)).x + ld(i - vec2i(0, 1)).x - 4.0 * h;
      let c = 1.5;
      v += c * c * lap / (cs * cs) * dt;
      v *= exp(-dt * 0.8);
      // feet in the water push it down and aside
      if (U.player.w > 0.5) {
        let sp = TR.body.w;
        if (TR.footY.x < YW + 0.03) { v -= dip(p, TR.footL.xz, 0.16) * (1.5 + 3.5 * sp) * dt * 4.0; }
        if (TR.footY.y < YW + 0.03) { v -= dip(p, TR.footR.xz, 0.16) * (1.5 + 3.5 * sp) * dt * 4.0; }
        if (TR.body.y < YW - 0.35) { v -= dip(p, TR.body.xz, 0.34) * (0.5 + 2.0 * sp) * dt * 3.0; }
      }
      h += v * dt;
      h *= exp(-dt * 0.12);
      return vec4f(h, v, 0.0, 0.0);
    }
  `;
  const mRipple = shader(rippleWGSL, 'ripple');
  const pRipple = device.createRenderPipeline({ layout: mkLayout(L0, LWind), vertex: { module: mRipple, entryPoint: 'vsFull' }, fragment: { module: mRipple, entryPoint: 'fs', targets: [{ format: HDR }] } });
  const ripUBO = device.createBuffer({ size: 128, usage: BU.UNIFORM | BU.COPY_DST });
  const bgRipple = [0, 1].map((k) => bgOf(LWind, [ripUBO, rippleViews[k], rippleViews[k], rippleViews[k]]));
  const ripO = { now: [0, 0], prev: [0, 0] };
  function updateRipples(enc, dt) {
    ripO.prev = ripO.now.slice();
    const c = player.on ? [player.x, player.z] : [cam.tx, cam.tz];
    ripO.now = [Math.round(c[0] / RPCELL) - RPN / 2, Math.round(c[1] / RPCELL) - RPN / 2];
    uset('water', [YW, RPCELL, ripO.now[0], ripO.now[1]]);
    if (dt <= 0) return;
    const fl = player.footL, fr = player.footR;
    device.queue.writeBuffer(ripUBO, 0, new Float32Array([0, 0, 0, 0, fl[0], 0, fl[2], 0, fr[0], 0, fr[2], 0, player.x, player.y, player.z, player.speed, player.vx, player.vz, dt, 0, 0, 0, 0, 0,
      ripO.now[0], ripO.now[1], ripO.prev[0], ripO.prev[1], player.on ? fl[1] : 1e3, player.on ? fr[1] : 1e3, 0, 0]));
    const p = enc.beginRenderPass({ colorAttachments: [{ view: rippleViews[1 - gridK], loadOp: 'load', storeOp: 'store' }] });
    p.setPipeline(pRipple); p.setBindGroup(0, bg0); p.setBindGroup(1, bgRipple[gridK]); p.draw(3); p.end();
  }
  // (?liquid=0: the lake as it was, with none of the real water below made or run)
  const LIQ = params.get('liquid') !== '0' && device.limits.maxSampledTexturesPerShaderStage >= 21;
  const LLake = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
  ] });
  // The lake's surface, as functions, so that the water standing proud of it (drawn by the real water's
  // composite, further down) can take the very same ruffle and the very same mirror and join it without a seam.
  // g, bu, bh: where the real water's sheet is bound in the shader that includes this.
  // (the lifted patch, see the mesh further down: points a side; the half sizes of its three rings in cells and their
  // strides, ?wmesh= for tests; round it, SKIRT_N square rings of SKIRT_SEG points a side, each twice the last)
  const PATCH_M = 353, PATCH_HALF = (PATCH_M - 1) / 2, SKIRT_N = 4, SKIRT_SEG = 8;
  const WMESH = (params.get('wmesh') || '48,96,176,1,2,4').split(',').map(Number);
  // (the light on foam: the sky's and the sun's together, each greyed. Foam is a neutral white: lit by the low sun's own
  // colour it read pink, and by the dusk sky's alone, mauve. x: how much of the sky's light, y: how much of the sun's)
  const FOAMLIGHT = /* wgsl */`
    fn foamLight(skyK: f32, sunK: f32) -> vec3f {
      let w = vec3f(0.30, 0.50, 0.20);
      let sun = sunLight();
      return mix(vec3f(dot(U.ambCol.rgb, w)), U.ambCol.rgb, 0.30) * skyK + mix(vec3f(dot(sun, w)), sun, 0.40) * sunK;
    }
  `;
  // What the lake mirrors (the body of lakeMirror after the rippled ray). Seen from low down the lake mirrors the
  // land near its skyline, and the ruffle tips the mirrored ray by a tenth or more. A yes-or-no answer (does the
  // mirrored ray hit the land?) made every facet all land or all sky: hard green islands with pale rims. Here the
  // ruffle is taken as what it mostly is at a few metres and beyond, many small facets in each bit of water seen, and
  // the land is a share: a near-calm ray (the real water's rings and his feet's rings in full, the wind's ruffle at 3%)
  // is marched the whole way and keeps how far it clears the land, or dips under it, as an angle (the least of height
  // over the land / distance); the edge is soft over a width that grows with the roughness; the rippled ray's own tilt
  // moves it a little, so the image is broken; and seen low, the facets tipped towards the eye (the ones seen) mirror
  // lower, so the land's image reaches further towards the eye. Soft in the mirrored ray's height: the image is
  // stretched towards the eye, in slivers across it. The sky is read along the same ray, blurred the same way.
  // ?mirror=old: the yes-or-no answer, as it was. (URL: wmirw the width per unit of roughness, wmirb how much the
  // rippled ray's tilt moves the edge, wmirg how much lower the seen facets mirror, wmirc the wind's ruffle in the
  // calm ray, wmir0 the least width; wmirdbg=1, 2, 3 shows the land's share, the rippled tilt x 10, the clearance x 10)
  const MIRROR_OLD = params.get('mirror') === 'old';
  const MIRROR_REEDS = params.get('wreeds') !== '0';      // (round 4: reeds in the mirror; ?wreeds=0 leaves them out, for tests)
  const MIRROR_SOFT = /* wgsl */`
      // (the calmer ray, and how much higher the rippled one looks)
      var Rl = reflect(-V, Nc); let Rr = reflect(-V, N).y - Rl.y; Rl.y = max(Rl.y, 0.015); Rl = normalize(Rl);
      // (seen low, the facets tipped towards the eye are the ones seen, and they mirror lower: the land's image reaches
      // further towards the eye than in a flat mirror, the way a ruffled lake stretches the far shore)
      let spread = rough * ${f1(num('wmirw', 0.4))};
      let dy = Rr * ${f1(num('wmirb', 0.06))} - spread * ${f1(num('wmirg', 0.5))} * (1.0 - smoothstep(0.04, 0.30, V.y));
      // (and wider where the calm normal is tipped: that is the real water's heap, trough and wake, small curved faces
      // that mirror a blurred image, not a sharp one; with the least width there they mirrored the bank as hard green
      // slivers with a bright blue rim behind his feet. wmirt: how much)
      let w = ${f1(num('wmir0', 0.006))} + spread + dist * 0.00012 + length(Nc0.xz) * ${f1(num('wmirt', 0.35))};
      // the sky, seen along the same broken ray, turned sideways a little by the ripples (wmira: how much; taken whole,
      // the moon's disc was cut by it into thin bright rings). Without the sun's disc: the glints, further on, keep
      // the rippled ray.
      // (and blurred over the same width as the land's edge: seen low, two looks, a little above and below; the band of
      // far mountains and haze just over the hills was mirrored sharp, as pale rims round the land)
      let ys = Rl.y + dy + rough * 0.10 * smoothstep(20.0, 200.0, dist);
      // (0.15 at first: then the straight side of a towering cloud was mirrored as a straight seam down the lake, blue
      // on one side and silver on the other; the ruffle turns the ray sideways as much as up, so more of it, and the
      // two looks are also set apart sideways)
      let Ra = mix(Rl.xz, R.xz, ${f1(num('wmira', 0.5))});
      var refl: vec3f;
      // (round 4: four looks, at every height of the eye, set apart by how far the ripples tip the ray here. Each bit
      // of water seen holds many small facets, each mirroring its own bit of sky: what the eye gets is the sky blurred
      // over the spread of their tilts. With one look, seen from above the low camera's 0.35, every facet of the ruffle
      // mirrored a crisp bit of a cloud or of blue sky: dark blue blobs with pale rims on pale water. wmirs: the spread
      // per unit of roughness, wmirk: per unit of the ripples' tilt, wmirq: the least)
      let tl = length(R - Rl);
      let bw = 0.8 * w + rough * ${f1(num('wmirs', 0.30))} + tl * ${f1(num('wmirk', 0.45))} + ${f1(num('wmirq', 0.015))};
      let sd = normalize(vec2f(-Ra.y, Ra.x) + vec2f(1e-5, 0.0)) * bw;
      let up = 0.6 * bw + 0.6 * w;
      // (three looks at the corners of a triangle; the first try had four, a few milliseconds dearer by rough timing on
      // a shared machine. wsky=2: two looks, side by side, wsky=4: four, for timing)
      let sA = skyAt(normalize(vec3f(Ra.x + sd.x, max(ys - 0.4 * up, 0.015), Ra.y + sd.y)), 0.0);
      let sB = skyAt(normalize(vec3f(Ra.x - sd.x, max(ys - 0.4 * up, 0.015), Ra.y - sd.y)), 0.0);
${num('wsky', 3) === 2 ? `      refl = 0.5 * (sA + sB);` : num('wsky', 3) === 4 ? `      refl = 0.25 * (sA + sB + skyAt(normalize(vec3f(Ra.x + 0.35 * sd.x, max(ys + up, 0.015), Ra.y + 0.35 * sd.y)), 0.0) + skyAt(normalize(vec3f(Ra.x - 0.35 * sd.x, max(ys + up, 0.015), Ra.y - 0.35 * sd.y)), 0.0));` : `      refl = (sA + sB + skyAt(normalize(vec3f(Ra.x, max(ys + 0.8 * up, 0.015), Ra.y)), 0.0)) / 3.0;`}
      if (V.y < 0.35) {
        // (seen low, only the real water's steep faces in his wake mirror the high sky, and at dusk its deep blue beside
        // the lake's pinks drew the wake as a dark blue channel with a bright blue rim: greyed a little, as in envAt)
        refl = mix(refl, vec3f(dot(refl, vec3f(0.30, 0.50, 0.20))), ${f1(num('wzgrey', 0.4))} * smoothstep(0.2, 0.7, ys) * (1.0 - smoothstep(0.1, 0.3, V.y)));
      }
      var t = 5.0; var hitT = -1.0; var m = 1.0; var mT = 5.0;
      // (round 4: reeds are land a reed's height taller, so a reed bed standing in the water has its image under it.
      // The march below starts 5 m out; a bed met sooner is looked for first, in short steps, near the shore only)
      ${MIRROR_REEDS ? `if (YW - hAt(wp.xz) < 1.0) {
        var tn = 0.2;
        for (var k = 0; k < 5; k++) {
          let q = wp + Rl * tn; let hq = hAt(q.xz); let top = hq + reedTop(q.xz, hq);
          if (q.y < top && hitT < 0.0) { hitT = tn; }
          let c = (q.y - top) / tn;
          if (c < m) { m = c; mT = tn; }
          tn *= 1.9;
        }
      }` : ''}
      for (var k = 0; k < 11; k++) {
        let q = wp + Rl * t;
        // (past the edge of the height map the land is the far hills of the sky's picture: the height there is the
        // edge's, held, and the land met there showed as a dark square on the water, edged where the map ends)
        if (any(abs(hmUV(q.xz) - 0.5) > vec2f(0.5))) { break; }
        if (hitT > 0.0 && hitT < 4.9 && m < -2.0 * w) { break; }      // (a reed bed met in the short steps, well under)
        let h0 = hAt(q.xz); let hq = h0${MIRROR_REEDS ? ' + reedTop(q.xz, h0)' : ''};
        if (q.y < hq && hitT < 0.0) { hitT = t; }
        let c = (q.y - hq) / t;
        if (c < m) { m = c; mT = t; }
        if (m < -3.0 * w) { break; }
        t *= 1.72;
      }
      let land = smoothstep(w, -w, m + dy);
      if (land > 0.002) {
        var q = wp + Rl * mT; q.y = hAt(q.xz);
        if (hitT > 0.0) {
          // (hitT from the short steps is under 5 m, from the long ones over: the step before it is a sixth or a
          // little under half of it back)
          var a = hitT / select(1.72, 1.9, hitT < 4.9); var b = hitT;
          for (var k = 0; k < 4; k++) { let mm = 0.5 * (a + b); let qq = wp + Rl * mm; let hh = hAt(qq.xz); if (qq.y < hh${MIRROR_REEDS ? ' + reedTop(qq.xz, hh)' : ''}) { b = mm; } else { a = mm; } }
          q = wp + Rl * b;
        }
        let n4 = nrmAt(q.xz); let f = fieldAt(q.xz);
        var hc = mix(grassRoot(q.xz), grassTip(q.xz, f.b), 0.55);
        hc = mix(hc, vec3f(0.030, 0.085, 0.035), f.r * 0.85);
        // (the beach is sand, not grass: the real water's heap and wake tip the calm ray onto the bank beside him, and
        // that showed as lime-green arcs and slivers at his feet)
        let sk = 1.0 - smoothstep(0.06, 0.40, q.y - YW + (nz(q.xz / 9.0).r - 0.5) * 0.24);
        hc = mix(hc, vec3f(0.44, 0.37, 0.25) * mix(0.55, 1.0, smoothstep(0.0, 0.14, q.y - YW)), sk);
        var lit = sunLight() * max(dot(n4.xyz, L), 0.0) * cloudShade(q) + U.ambCol.rgb * 0.5;
        ${MIRROR_REEDS ? `// (a reed's image: its stems and straps, the green of their lower half, seen from below and darker for it; a
        // reed stands up, so the sun on it is the sun's height, not the ground's slope)
        let rq = reedTop(q.xz, hAt(q.xz));
        if (rq > 0.0) {
          let rk = smoothstep(0.0, 0.5, rq);
          // (after the check: a little lighter, nearer the green of the reeds over it: as dark as it was, the image was a
          // dark band under a bright bed, and the bed still read as cut off at the waterline)
          hc = mix(hc, mix(vec3f(0.12, 0.22, 0.06), vec3f(0.27, 0.21, 0.12), U.air.w * 0.85) * (0.85 + 0.3 * nz(q.xz * 0.9).g), rk);
          lit = mix(lit, sunLight() * (0.32 + 0.38 * max(L.y, 0.0)) * cloudShade(q) + U.ambCol.rgb * 0.5, rk);
        }` : ''}
        hc = hc * lit;
        if (U.air.z > 0.004) { hc = mix(hc, snowLit(n4.xyz, cloudShade(q)), U.air.z * (1.0 - 0.55 * f.r) * (1.0 - sk)${MIRROR_REEDS ? ' * (1.0 - smoothstep(0.0, 0.5, reedTop(q.xz, hAt(q.xz))))' : ''}); }
        refl = mix(refl, applyAir(hc, q), land);
      }
      ${num('wmirdbg', 0) ? `{ let e = vec3f(land, Rr * 10.0, m * 10.0); o.c = vec3f(e[${num('wmirdbg', 0) - 1}]) * vec3f(1.0, 0.5, 0.25) + vec3f(-e[${num('wmirdbg', 0) - 1}]) * vec3f(0.25, 0.5, 1.0); o.R = R; return o; }` : ''}`;
  const LAKEFN = (g, bu, bh) => /* wgsl */`
    ${FOAMLIGHT}
    // the ruffled surface: three sizes of ripple running downwind
    fn waveH(p: vec2f) -> f32 {
      let t = U.camPos.w; let wd = normalize(U.wind.xy + vec2f(1e-4, 0.0));
      return nz(p / 6.1 - wd * t * 0.10).r * 0.50 + nz(p / 2.3 - wd * t * 0.22 + vec2f(0.3, 0.1)).g * 0.22 + nz(p / 0.83 - wd * t * 0.45 + vec2f(0.7, 0.4)).b * 0.09;
    }
    fn ripH(p: vec2f) -> f32 { return textureSampleLevel(rippleTex, sampRep, p / ${f1(RPN * RPCELL)}, 0.0).x; }
    // rain on the lake (2026-11-16): each cell of a grid has a drop fall in it now and then, at a new place in the
    // cell each time (as many cells as it rains hard); its ring runs out at about a third of a metre a second,
    // widens and dies before the cell's next drop. Gives the slope the rings add at p. Nothing is kept: where a
    // drop falls, and when, is a hash of its cell and of how many drops the cell has had.
    fn rainRings(p: vec2f, cell: f32, sd: u32) -> vec2f {
      let id = vec2i(floor(p / cell)); var s = vec2f(0.0);
      let t = U.camPos.w;
      for (var j = -1; j <= 1; j++) { for (var i = -1; i <= 1; i++) {
        let c = id + vec2i(i, j);
        let k0 = pcg(((u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u)) + sd); let k1 = pcg(k0); let k2 = pcg(k1);
        if (u01(k0) > U.wx3.x) { continue; }
        let per = 0.9 + 0.8 * u01(k1);
        let ph = t / per + u01(k2) * 23.0; let n = floor(ph); let age = ph - n;
        let k3 = pcg(k2 + u32(n) * 2654435761u); let k4 = pcg(k3);
        let d = p - (vec2f(c) + 0.15 + 0.7 * vec2f(u01(k3), u01(k4))) * cell; let r = length(d);
        let x = (r - (age * per * 0.32 + 0.006)) / (0.010 + 0.022 * age);
        if (abs(x) > 2.6) { continue; }
        s += d / max(r, 1e-4) * (-x * exp(-x * x)) * (1.0 - age) * (1.0 - age);
      } }
      return s;
    }
    ${LIQ ? `// (the real water's sheet: heights relative to its still level, on cells of the solver's frame; it repeats)
    struct LS {
      a: vec4f,      // solver origin x, z (world), sheet cell, sheet cells a side
      b: vec4f,      // box centre x, z (world), how much the sheet shows, out to (m)
      c: vec4f,      // how much the made-up rings give way, slope gain, the patch's first cell x, z
      d: vec4f,      // 1 while the patch is drawn (0: asleep, the square alone), its lift fades out from, to (m from the box), test view (heights times this)
      e: vec4f,      // slope gain in the land-or-sky test, slope taken over (cells) inside the box, outside it, the box's half size (m)
      f: vec4f,      // gain on the rings' focusing of sunlight on the bed (1: true), how bright it is drawn, -, -
    };
    @group(${g}) @binding(${bu}) var<uniform> LSU: LS;
    @group(${g}) @binding(${bh}) var<storage, read> lsh: array<vec4f>;
    fn shE(i: vec2i) -> f32 { let n = i32(LSU.a.w); return lsh[((i.y % n + n) % n) * n + (i.x % n + n) % n].x; }
    fn sheetH(p: vec2f) -> f32 {
      let g = (p - LSU.a.xy) / LSU.a.z - 0.5; let g0 = floor(g); let f = g - g0; let i = vec2i(g0);
      return mix(mix(shE(i), shE(i + vec2i(1, 0)), f.x), mix(shE(i + vec2i(0, 1)), shE(i + vec2i(1, 1)), f.x), f.y);
    }
    // the foam the sheet carries (z): churned and landed-on water
    fn shF(i: vec2i) -> f32 { let n = i32(LSU.a.w); return lsh[((i.y % n + n) % n) * n + (i.x % n + n) % n].z; }
    fn sheetFoam(p: vec2f) -> f32 {
      let g = (p - LSU.a.xy) / LSU.a.z - 0.5; let g0 = floor(g); let f = g - g0; let i = vec2i(g0);
      return mix(mix(shF(i), shF(i + vec2i(1, 0)), f.x), mix(shF(i + vec2i(0, 1)), shF(i + vec2i(1, 1)), f.x), f.y);
    }
    // how much of the sheet's height the lake's mesh is lifted by at p (all of it near the box, none at the patch's edge)
    fn liftK(p: vec2f) -> f32 { return LSU.b.z * (1.0 - smoothstep(LSU.d.y, LSU.d.z, length(p - LSU.b.xy))); }` : ''}
    // the lake's surface at p: its slopes (sl), the same with the wind's ruffle calmed (slc: what decides whether it
    // mirrors land or sky), how rough the wind makes it, how much of a gust is on it, and the foam the real water left
    struct LakeSurf { sl: vec2f, slc: vec2f, rough: f32, gust: f32, foam: f32, cau: f32 };
    fn lakeSurf(p: vec2f, dist: f32, depth: f32) -> LakeSurf {
      var o: LakeSurf;
      // the wind here: more of it, and more in a gust, roughens the water
      let cw = textureSampleLevel(coarseTex, sampRep, p / ${f1(WCN * WCCELL)}, 0.0);
      let rough = (0.07 + 0.035 * length(cw.xy) + 0.55 * cw.z * U.wind.w) * smoothstep(0.0, 0.5, depth + 0.05);
      let e = 0.06 + dist * 0.0035;
      let h0 = waveH(p);
      var sl = vec2f(h0 - waveH(p + vec2f(e, 0.0)), h0 - waveH(p + vec2f(0.0, e))) / e * rough;
      sl *= 1.0 / (1.0 + dist * 0.010);
      // the real water's sheet round the walker: its rings, and the water heaped at his legs. These are the true
      // slopes of the surface the mesh is lifted to (gain 1), added to the ruffle, which stays on everywhere.
      var ripK = 1.0; var foamA = 0.0; var real = vec2f(0.0); var cau = 1.0;
      ${LIQ ? `{
        let sd = length(p - LSU.b.xy);
        if (LSU.b.z > 0.0 && sd < LSU.b.w) {
          let ks = LSU.b.z * (1.0 - smoothstep(0.75 * LSU.b.w, LSU.b.w, sd));
          // (inside the box the slope is taken over a few cells: the particles' surface is grainy at one cell, and
          // that grain read as a rough, darker disc; outside it the sheet is smooth and its short rings are kept)
          let d = LSU.a.z * mix(LSU.e.y, LSU.e.z, smoothstep(0.55 * LSU.e.w, 0.95 * LSU.e.w, sd));
          let hx0 = sheetH(p - vec2f(d, 0.0)); let hx1 = sheetH(p + vec2f(d, 0.0)); let hz0 = sheetH(p - vec2f(0.0, d)); let hz1 = sheetH(p + vec2f(0.0, d));
          real = vec2f(hx0 - hx1, hz0 - hz1) / (2.0 * d) * ks * LSU.c.y;
          // sunlight focused on the bed by the rings (hybrid.js causWGSL: 1 / Jacobian, a quarter of the depth times the
          // surface's curvature); this is how the pool's rings are seen from above, through the water rather than on it
          let lap = (hx0 + hx1 + hz0 + hz1 - 4.0 * sheetH(p)) / (d * d) * liftK(p);
          cau = clamp(1.0 / max(abs(1.0 - 0.25 * max(depth, 0.0) * lap * LSU.f.x), 0.2), 0.35, 3.5);
          ripK = 1.0 - ks * LSU.c.x;      // (the made-up rings from his feet give way to the real ones)
          foamA = sheetFoam(p) * ks;
        }
      }` : ''}
      // rings from the walker's feet (made up: a wave equation on a 12 cm grid, see rippleWGSL; where the real water
      // is awake they give way to its own rings)
      let rs = ${f1(RPN * RPCELL)}; let re = abs(p - (U.water.zw + ${f1(RPN / 2)}) * U.water.y);
      var ring = vec2f(0.0);
      if (max(re.x, re.y) < rs * 0.47) {
        let k = (1.0 - smoothstep(rs * 0.38, rs * 0.47, max(re.x, re.y))) * ripK;
        let d = ${RPCELL};
${MIRROR_OLD ? `        let r0 = ripH(p);
        ring = vec2f(r0 - ripH(p + vec2f(d, 0.0)), r0 - ripH(p + vec2f(0.0, d))) / d * 2.2 * k;` : `        // (round 4: taken at 2.2 times their height and from one cell to the next, they were the first night's look: the
        // dent each footfall leaves mirrored the high sky as a deep blue disc with a sharp ring, and the sun glinted off
        // its rim in white specks; at 12 cm deep the real water woke and the look changed in one frame. Now as the real
        // water's are: across two cells, at their true height (wrg), no steeper than a low ring's face (wrmax, softly),
        // and a third of them in the calm ray (wrc: all of them there drew his wake, seen low into the sun, as a dark
        // stripe across the lake: each face tipped towards the eye mirrored less and showed the dark body))
        let rx = ripH(p - vec2f(d, 0.0)) - ripH(p + vec2f(d, 0.0)); let rz = ripH(p - vec2f(0.0, d)) - ripH(p + vec2f(0.0, d));
        ring = vec2f(rx, rz) / (2.0 * d) * ${f1(num('wrg', 1.0))} * k;
        ring = ring / (1.0 + length(ring) / ${f1(num('wrmax', 0.07))});`}
      }
      // rain: rings where the drops fall, close to (wrain: how steep; steeper, each ring mirrors a dark disc, as the
      // foot rings once did); further off, where a ring is under a pixel, the water is only rougher, and goes matte
      var rr = vec2f(0.0); var rrough = 0.0;
      if (U.wx3.x > 0.01) {
        let nk = (1.0 - smoothstep(10.0, 40.0, dist)) * smoothstep(0.03, 0.08, depth);
        if (nk > 0.0) { rr = (rainRings(p, 0.24, 0u) + rainRings(p + vec2f(3.7, 1.9), 0.41, 977u)) * ${f1(num('wrain', 1.0))} * nk; }
        rrough = ${f1(num('wrainr', 0.10))} * U.wx3.x * smoothstep(0.0, 0.5, depth + 0.05);
      }
      o.sl = sl + ring + real + rr; o.slc = sl * ${MIRROR_OLD ? '0.3' : f1(num('wmirc', 0.03))} + ring * ${MIRROR_OLD ? '0.3' : f1(num('wrc', 0.35))} + real${LIQ ? ' * LSU.e.x' : ''} + rr * 0.25; o.rough = rough + rrough; o.gust = cw.z; o.foam = foamA; o.cau = cau;
      return o;
    }
    // what the surface mirrors at wp, seen from the direction V: the sky, and the land where the mirrored ray runs
    // into it. N: its normal; Nc: the calmer normal that decides between land and sky. Also gives back the mirrored ray.
    struct LakeMirror { c: vec3f, R: vec3f };
    // (round 4) how far a face may tip the mirror. The real water's steep faces (a landing's crater, the heap under a
    // run's splash, the wake looking into the sun) are small curved faces; taken whole they tipped the mirrored ray
    // down onto the far bank (a dark green ring round a crater, a green arc under a splash) or up into the high sky
    // (a dark blue stripe along the wake, looking into the low sun, where the lake round it mirrors the far bank).
    // The tilt away from the eye is held so that the mirrored ray keeps a share of the eye's own height over the water
    // (wtipa), towards the eye so that it rises at most about as much again (wtipt), sideways to a fixed slope (wtips);
    // a tilt smaller than lo (the wind's ruffle: wtip0 for the rippled normal, wtipc for the calm one) is left as it was.
    fn tipLim(n: vec3f, V: vec3f, lo: f32) -> vec3f {
      let vl = max(length(V.xz), 0.05); let vd = -V.xz / vl; let vs = vec2f(-vd.y, vd.x);
      let t = n.xz / max(n.y, 0.05);
      var a = dot(t, vd); var b = dot(t, vs);
      let m = select(max(${f1(num('wtipt', 0.5))} * V.y / vl + 0.02, lo), max(${f1(num('wtipa', 0.30))} * V.y / vl, lo), a > 0.0);
      a = a / sqrt(1.0 + (a / m) * (a / m));
      let ms = max(${f1(num('wtips', 0.35))}, lo); b = b / sqrt(1.0 + (b / ms) * (b / ms));
      let tl = vd * a + vs * b;
      return normalize(vec3f(tl.x, 1.0, tl.y));
    }
    // (round 4) how tall the reeds stand over the ground at p (h: the ground's height there), as the mirror sees them:
    // a bed is a reed's height (wreedh) where the reed mask is high, nothing where there are none (groundAt: the blades
    // are reeds where its mask passes 0.15 to 0.85, at random)
    fn reedTop(p: vec2f, h: f32) -> f32 {
      let above = h - YW;
      if (above < -0.45 || above > 0.60) { return 0.0; }
      return ${f1(num('wreedh', 1.05))} * smoothstep(0.15, 0.55, groundAt(p, h).reed);
    }
    fn lakeMirror(wp: vec3f, V: vec3f, N0: vec3f, Nc0: vec3f, rough: f32, dist: f32) -> LakeMirror {
      var o: LakeMirror;
      let L = U.sunDir.xyz;
      ${MIRROR_OLD ? 'let N = N0; let Nc = Nc0;' : `let N = tipLim(N0, V, ${f1(num('wtip0', 0.06))}); let Nc = tipLim(Nc0, V, ${f1(num('wtipc', 0.02))});`}
      // (seen from far off the ripples are too small to see: they blur the mirror instead, and tip it up a little)
      var R = reflect(-V, N); R.y = max(R.y, 0.015) + rough * 0.10 * smoothstep(20.0, 200.0, dist); R = normalize(R);
${MIRROR_OLD ? `      var refl = skyAt(R, 0.35);
      // (whether it is land or sky is asked of a calmer mirror than the rippled one, so the land's image keeps its outline)
      var Rl = reflect(-V, Nc); Rl.y = max(Rl.y, 0.015); Rl = normalize(Rl);
      var t = 5.0; var hitT = -1.0;
      for (var k = 0; k < 11; k++) { let q = wp + Rl * t; if (q.y < hAt(q.xz)) { hitT = t; break; } t *= 1.72; }
      if (hitT > 0.0) {
        var a = hitT / 1.72; var b = hitT;
        for (var k = 0; k < 4; k++) { let m = 0.5 * (a + b); let q = wp + Rl * m; if (q.y < hAt(q.xz)) { b = m; } else { a = m; } }
        let q = wp + Rl * b;
        let n4 = nrmAt(q.xz); let f = fieldAt(q.xz);
        var hc = mix(grassRoot(q.xz), grassTip(q.xz, f.b), 0.55);
        hc = mix(hc, vec3f(0.030, 0.085, 0.035), f.r * 0.85);
        hc = hc * (sunLight() * max(dot(n4.xyz, L), 0.0) * cloudShade(q) + U.ambCol.rgb * 0.5);
        refl = applyAir(hc, q);
      }` : MIRROR_SOFT}
      o.c = refl; o.R = R;
      return o;
    }
    // the lake's surface as the eye sees it at wp: its colour (already times how much it hides) and how much it hides
    // of what is under it. s: lakeSurf there; N: its normal; Nc: the calmer normal (see lakeMirror).
    fn lakeLook(wp: vec3f, V: vec3f, dist: f32, depth: f32, s: LakeSurf, N: vec3f, Nc: vec3f) -> vec4f {
      let p = wp.xz;
      let rough = s.rough; let foamA = s.foam;
      let L = U.sunDir.xyz;
      let cs = cloudShade(wp) * landShade(p);
      // (seen low, how much it mirrors swings hard with each ripple's tilt: the three ruffles alone made hard-edged blobs
      // of bright sky and dark water, a camouflage over the whole lake against the sunset. Each bit of water seen also
      // holds ripples too small to draw, so part of it is taken from the calm surface: the blobs keep their place,
      // softer. wfavg: that part; ?mirror=old as it was)
      // (round 4: with the faces' tilts held as in lakeMirror, see tipLim: a steep face tipped towards the eye mirrors
      // far less, and the real water's wake seen low showed as a dark stripe)
      ${MIRROR_OLD ? 'let Nf = N; let Ncf = Nc;' : `let Nf = tipLim(N, V, ${f1(num('wtip0', 0.06))}); let Ncf = tipLim(Nc, V, ${f1(num('wtipc', 0.02))});`}
      let F = 0.02 + 0.98 * pow(1.0 - max(dot(Nf, V), 0.0), 5.0)${MIRROR_OLD ? '' : ` * (1.0 - ${f1(num('wfavg', 0.65))}) + (0.02 + 0.98 * pow(1.0 - max(dot(Ncf, V), 0.0), 5.0)) * ${f1(num('wfavg', 0.65))}`};
      // what the surface mirrors: the sky, and the land where the mirrored ray runs into it
      let mir = lakeMirror(wp, V, N, Nc, rough, dist);
      let refl = mir.c; let R = mir.R;
      // the body of the water: what light it sends back from within
      let way = depth / max(V.y, 0.18);
      let sA = 1.0 - exp(-way * 0.50);
      let body = vec3f(0.010, 0.060, 0.065) * (U.ambCol.rgb * 0.8 + sunLight() * 0.6 * cs);
      var c = refl * F + body * (1.0 - F) * sA;
      var al = F + (1.0 - F) * sA;
      // churned water is milky with fine bubbles under the surface, in patches (the flecks on top are the white water's)
      if (foamA > 0.01) {
        let mk = ${LIQ ? '0.22' : '0.30'} * smoothstep(0.05, 1.0, foamA) * (0.55 + 0.45 * nz(p * 2.7).g) * (1.0 - F);
        let milk = foamLight(0.40, cs * 0.28 * max(L.y, 0.1)) * vec3f(0.70, 0.86, 0.80);
        c = mix(c, milk, mk); al = mix(al, 1.0, mk);
        // and where it is thick, a soft body of foam on top, in rafts with open water between (the flecks are its grains)
        let lc = 0.6 * nz(p * 1.9 + vec2f(0.37, 0.11)).g + 0.4 * nz(p * 4.3).b;
        // (round 4, after the check: from thicker foam only, and less of it. Walking thigh deep, the thin foam his wake
        // leaves drew a pale speckled wedge behind him to the frame's edge, lighter than the lake round it, by day and at
        // dusk: the darker, softer near water of round 4 made it stand out. A splash's thick foam still shows its rafts)
        let fb = ${f1(num('wfbody', 0.34))} * smoothstep(0.62 - 0.22 * min(foamA, 1.0), 0.80, lc) * smoothstep(${f1(num('wfbody0', 0.3))}, 1.0, foamA) * (1.0 - F * 0.5);
        let fc = foamLight(0.55, cs * 0.42 * max(L.y, 0.05)) * 0.80;
        c = mix(c, fc, fb); al = mix(al, 1.0, fb);
      }
      // the bed under the rings, lit brighter and darker by the sunlight they focus (only the sun's light is focused;
      // the bed's own colour is not known here, so a light mud is taken, under the water the light has come down through)
      ${LIQ ? `if (s.cau != 1.0) {
        let bed = vec3f(0.25, 0.26, 0.20) * LSU.f.y * sunLight() * cs * max(L.y, 0.0) * exp(-depth * 0.5 / max(L.y, 0.2));
        // (kept below a sharp bright line where the focus is tight. Round 4: and softly: taken up to 2.2 times, the rings
        // after a splash drew thin bright yellow-green contours on the bed, like wire; a ring's focus on sand is a soft band)
        let fx = clamp(s.cau, 0.5, 2.2) - 1.0;
        c += bed * ${f1(num('wcauf', 0.6))} * fx / (1.0 + abs(fx)) * (1.0 - al);
      }` : ''}
      // the sun on the ripples
      let sp = max(dot(R, L), 0.0);
      // far off the pinpoint glint spreads (same energy), so ripples too small to see do not flash as dots
      let gn = mix(900.0, 150.0, smoothstep(8.0, 60.0, dist));
      c += sunLight() * cs * (pow(sp, gn) * 30.0 * gn / 900.0 + pow(sp, 90.0) * 0.5) * smoothstep(0.0, 0.3, depth);
      // (and the lantern on them: a warm path of glints towards it)
      { let ld = U.lamp.xyz - wp; let spl = max(dot(R, normalize(ld)), 0.0);
        c += lampGlow(wp) * lampShade(wp) * (pow(spl, 140.0) * 9.0 + pow(spl, 14.0) * 0.5) * smoothstep(0.0, 0.1, depth); }
      // a gust shows on the water as a darker, bluer patch racing across it
      let paw = sat(s.gust * U.wind.w * 1.2) * smoothstep(0.1, 0.6, depth);
      c = mix(c, c * vec3f(0.62, 0.74, 0.90) + U.skyZen.rgb * 0.05, paw * 0.55);
      ${MIRROR_OLD ? '' : `// (round 4) among reeds the water is darker: the stems shade it and break its mirror (their wet foot)
      if (depth < 0.47) {
        let rk = smoothstep(0.08, 0.45, groundAt(p, YW - depth).reed) * ${f1(num('wreedw', 0.5))};      // (after the check: out to the bed's ragged front)
        c *= 1.0 - rk; al = mix(al, 1.0, rk * 0.5);
      }`}
      // a thin bright line where the water laps the shore
      let lap = smoothstep(0.045, 0.0, depth + 0.012 * sin(U.camPos.w * 1.4 + p.x * 0.9 + p.y * 0.6)) * (0.5 + 0.5 * nz(p * 0.7).r);
      c += (U.ambCol.rgb * 0.45 + sunLight() * 0.35 * cs) * lap * 0.6; al = min(1.0, al + lap * 0.55);
      c = mix(c, airColor(wp) * al, airAmount(wp));
      return vec4f(c, al);
    }
  `;
  const waterWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${MEADOW}
    ${LAKEFN(2, 0, 1)}
    struct WV { @builtin(position) pos: vec4f, @location(0) wp: vec3f };
    ${LIQ ? `// One mesh: a patch on the sheet's own cells, travelling with the box and lifted by the sheet's height; round it
    // a skirt of flat square rings, each twice the size of the last; and the four corners of the lake's square.
    @vertex fn vs(@builtin(vertex_index) vi: u32) -> WV {
      var o: WV;
      let M = ${PATCH_M}u;
      if (vi >= M * M + 4u) {
        let q = vi - M * M - 4u; let r = q / ${4 * SKIRT_SEG}u; let k = q % ${4 * SKIRT_SEG}u;
        let t = f32(k % ${SKIRT_SEG}u) / ${f1(SKIRT_SEG)} * 2.0 - 1.0;
        var c = vec2f(t, -1.0);
        let side = k / ${SKIRT_SEG}u;
        if (side == 1u) { c = vec2f(1.0, t); } else if (side == 2u) { c = vec2f(-t, 1.0); } else if (side == 3u) { c = vec2f(-1.0, -t); }
        let ctr = LSU.a.xy + (LSU.c.zw + ${f1(PATCH_HALF + 0.5)}) * LSU.a.z;
        let p = ctr + c * (LSU.a.z * ${f1(WMESH[2])} * f32(2u << r));
        o.wp = vec3f(p.x, YW, p.y);
      } else if (vi >= M * M) {
        let k = vi - M * M;
        let c = vec2f(f32(k & 1u), f32((k >> 1u) & 1u)) * 2.0 - 1.0;
        o.wp = vec3f(LAKE_C.x + c.x * 480.0, YW, LAKE_C.y + c.y * 480.0);
      } else {
        let ci = vec2i(i32(vi % M), i32(vi / M)) + vec2i(LSU.c.zw);
        let p = LSU.a.xy + (vec2f(ci) + 0.5) * LSU.a.z;
        o.wp = vec3f(p.x, YW + shE(ci) * liftK(p), p.y);
      }
      o.pos = U.viewProj * vec4f(o.wp, 1.0);
      return o;
    }` : `@vertex fn vs(@builtin(vertex_index) vi: u32) -> WV {
      let c = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
      var o: WV; o.wp = vec3f(LAKE_C.x + c.x * 480.0, YW, LAKE_C.y + c.y * 480.0);
      o.pos = U.viewProj * vec4f(o.wp, 1.0);
      return o;
    }`}
    @fragment fn fs(i: WV${LIQ ? ', @builtin(front_facing) ff: bool' : ''}) -> @location(0) vec4f {
      let p = i.wp.xz;
      let toEye = U.camPos.xyz - i.wp; let dist = length(toEye); let V = toEye / dist;
      let depth = YW - hAt(p);
      if (depth < -0.02) { discard; }
      ${LIQ ? `// (the far side of a steep ring faces away from the eye: left out, or it would be laid over the near side.
      // Only where the mesh is lifted: the long triangles of the skirt reach behind the eye, and which way those face is not to be trusted.)
      if (!ff && LSU.d.x > 0.5 && liftK(p) > 0.0) { discard; }` : ''}
      let s = lakeSurf(p, dist, depth);
      let o = lakeLook(i.wp, V, dist, depth, s, normalize(vec3f(s.sl.x, 1.0, s.sl.y)), normalize(vec3f(s.slc.x, 1.0, s.slc.y)));
      ${LIQ ? `// (test view: the sheet's height, times LSU.d.w, as colour: red up, blue down)
      if (LSU.d.w > 0.0) { let e = clamp((i.wp.y - YW) * LSU.d.w, -0.3, 0.6); return vec4f(0.35 + e, 0.35 - abs(e) * 0.5, 0.35 - e, 1.0); }` : ''}
      return o;
    }
  `;
  const pWater = (() => {
    const m = shader(waterWGSL, 'water');
    // (with the real water: a list of triangles, drawn by index)
    return device.createRenderPipeline({ label: 'water', layout: LIQ ? mkLayout(L0, LScene, LLake) : mkLayout(L0, LScene), vertex: { module: m, entryPoint: 'vs' },
      fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
      primitive: LIQ ? { topology: 'triangle-list', cullMode: 'none', frontFace: 'ccw' } : { topology: 'triangle-strip', cullMode: 'none' }, multisample: { count: MSAA },
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' } });
  })();

  // ---- the lake's real water: the pool of hybrid.js, round the walker
  // A box of real liquid (particles on a 4 cm grid with a pressure solve, the solver of hybrid.js
  // copied with its tuned numbers) follows the walker while he is in deep enough water, so that
  // wading, running and jumping throw real water. Everywhere else the lake is the sheet above.
  // The solver works in its own frame: x and z measured from WO (a point in the middle of the lake,
  // which keeps the numbers small), y from YB, the box's floor, a false bottom 0.45 m under the
  // surface (the true bed is deeper wherever the box runs). Its body is the walker as capsules
  // (and a test ball). ?liquid=0: none of this is made or run, and the lake is as it was.
  // Stage 1 of the plan (grass-water.PLAN.md): the solver, and its water drawn roughly as lit discs.
  // Stage 2: the sheet round it, advanced exactly by FFT, so rings run out over the lake; the shore
  // takes them in; a tail after the box sleeps; slower wading.
  const WQ = {
    fast:     { dx: 0.05, G: 64, Gy: 40, iters: 10 },      // (round 4, F3: and fewer pressure sweeps: see the log grass-f.NOTES.md)
    balanced: { dx: 0.04, G: 80, Gy: 48 },
    high:     { dx: 0.03, G: 104, Gy: 64 },
  };
  const liquid = LIQ ? (() => {
    const wq = WQ[params.get('wq')] ? params.get('wq') : 'balanced';
    const dx = WQ[wq].dx, G = WQ[wq].G, Gy = WQ[wq].Gy, NH = 512;
    const TAU_S = 0.01;                        // the solver's unit of time (s): its velocities are cells per 0.01 s
    const LEVEL0 = 0.45, PAD = 2;              // depth of the box (m); solid rows under its floor
    const rho0 = 4;                            // particles per cell at rest
    const gC = 9.81 * TAU_S * TAU_S / dx;
    const dtS = 1 / 120, dtC = dtS / TAU_S;
    const ITERS = num('witers', WQ[wq].iters || 16), OMEGA = 1.8;             // (the splash is only as tall as the pressure solve is converged: NOTES.md)
    const KDENS = 0.05, FTHR = 0.5, TMIN = 0.05, SPONGE = 0.3;
    const L = G * dx, bandW = 8 * dx;
    const yTop = (Gy - PAD - 4) * dx;
    const NCELL = G * Gy * G;
    const hdx = Math.max(dx, 0.045);          // cell of the sheet the rim reads (all still water in this stage)
    const YCUT = Math.min(Gy, 4 * Math.ceil((PAD + (LEVEL0 + 0.8) / dx) / 4));
    const MAXSUB = 5;
    const nx = Math.round(G / Math.cbrt(1 / rho0)), sx = G / nx;
    let nLay = 0; for (let y = 0.5 * sx; y < LEVEL0 / dx; y += sx) nLay++;
    const sy = LEVEL0 / dx / nLay;
    const NP = nx * nx * nLay;
    const NRES = Math.round(NP * 0.6);
    const NT = NP + NRES;
    const SPLITFILL = 0.7, MERGE_S = 0.25;
    const PSTRIDE = 20;
    const WO = [Math.round(LAKE_C[0]), Math.round(LAKE_C[1])];      // the solver's origin in x and z (world metres)
    const YB = YW - LEVEL0;                                         // its floor (world height)
    const NCAP = 16, SLOT = 1280, SIMBYTES = 1200;                  // capsules; bytes per uniform slot; bytes of Sim
    const CAPFAT = num('capfat', 0.02);                             // limbs are this much fatter for the water (m): a 7 cm shin is under two cells
    const CAPVMAX = num('capv', 6);                                 // and a limb's speed is capped (m/s)
    const CAPVUP = num('capvup', 0.8);                              // and its speed upwards: a leg lifted out does not drag a column of water up with it
    // the bed in the solver (round 2): see BEDFN below
    const LVC = LEVEL0 / dx;                                        // the still level, in cells above the box's floor
    const DRYC = num('wdry', 1.5);                                  // a column that would hold less than this many cells of water holds none: it is sand
    const KERBROW = Math.ceil(LVC + num('wkerb', 1.5));             // and sand is solid up to this many cells above the box's floor: a kerb just above the water
    const BEACHC = num('wbeach', 3.5);                              // columns holding less than this many cells of water are the beach: they soak up water heaped on them (see resvWGSL)
    const BEACHE = num('wbeache', 0.006), BEACHK = num('wbeachk', 0.05);      // how far above the level before the beach soaks (m), and how fast

    const BUw = GPUBufferUsage;
    const storage = (bytes) => device.createBuffer({ size: bytes, usage: BUw.STORAGE | BUw.COPY_DST | BUw.COPY_SRC });
    const particleBuf = storage(NT * PSTRIDE * 4);
    {
      const a = new Float32Array(NT * PSTRIDE);
      for (let i = 0; i < NT; i++) { a[i * PSTRIDE + 1] = -10; a[i * PSTRIDE + 3] = 2; }      // all free until the box first wakes
      device.queue.writeBuffer(particleBuf, 0, a);
    }
    const gridBuf = storage(NCELL * 16), gridVBuf = storage(NCELL * 16), presBuf = storage(NCELL * 16), rhsBuf = storage(NCELL * 4);
    const colBuf = storage(G * G * 16), colTmp = storage(G * G * 16), colVelBuf = storage(G * G * 16);
    const hfBuf = storage(NH * NH * 16), hfVelBuf = storage(NH * NH * 16);      // the sheet: still and empty in this stage
    const depositBuf = storage(NH * NH * 4 + 16);      // (the last four numbers are not sheet cells: the white water counts itself there, see encodeSpray)
    const ownerBuf = storage(NT * 4);
    const ctrBuf = storage(48);
    const ctr0 = new Int32Array([0, 0, NRES, 0, 0, 0, 0, 0, NP * 8, 0, 0, 0]);
    const ctlBuf = storage(G * G * 4);
    const ctrRead = device.createBuffer({ size: 48, usage: BUw.COPY_DST | BUw.MAP_READ });
    const colRead = device.createBuffer({ size: G * G * 16, usage: BUw.COPY_DST | BUw.MAP_READ });
    const levelVals = new Float32Array(G * G);
    const col0 = new Float32Array(G * G * 4).map((_, i) => (i % 4 < 2 ? LEVEL0 : 0));
    device.queue.writeBuffer(colBuf, 0, col0);
    const simUBO = device.createBuffer({ size: SLOT * (MAXSUB + 2), usage: BUw.UNIFORM | BUw.COPY_DST });
    const simData = new ArrayBuffer(SLOT * (MAXSUB + 2));
    const simF = new Float32Array(simData), simI = new Int32Array(simData);
    const RSLOT = MAXSUB + 1;                  // the slot a fresh box is made from

    // ---- the solver's shaders (hybrid.js, pool side; sheet lookups wrap; the body is a set of capsules)
    const SIM = /* wgsl */`
      struct Sim {
        grid: vec4i,      // Gx, Gy, Gz, particle slots
        win: vec4f,       // box min x, min z, size L, cell size dx      (metres)
        p0: vec4f,        // dt, gravity, density-correction gain, rest density   (cells, tau)
        p1: vec4f,        // step stamp (2 or 3, alternating), pressure-solve top row, still-water level (m), band width (m)
        ball: vec4f,      // a sphere round the whole body (m): centre, radius
        ballVel: vec4f,   // w: sheet cell size (m)
        hf: vec4f,        // sheet min x, min z, NH, random seed
        body: vec4f,      // x: capsules in use, y: 1 when the bed rises through the box somewhere (0: the pool's flat floor everywhere)
        emitVel: vec4f,   // x: split when less than this much water surrounds a particle; y: no more splitting while this many are fine (0: no limit)
        misc: vec4f,      // top of grid (m), merge delay (s), sponge rate, column smoothing alpha
        prev: vec4f,      // box min x, min z one step ago (m); level the rim is held at (m); width of the controlled rim (m)
        cap: array<vec4f, ${NCAP * 4}>,   // per capsule: end a (m) and radius; end b; velocity at a; at b (cells / tau)
      };
      // kind: 0..0.5 liquid (for split particles it doubles as a time-submerged clock), 1 ballistic, 2 free slot.  aux: mass (1, or eighths)
      struct Particle { pos: vec3f, kind: f32, vel: vec3f, aux: f32, C: mat3x3f };
      const PAD: f32 = 2.0;
      const FP: f32 = 4000000.0;
      fn wrapi(a: i32, n: i32) -> i32 { let r = a % n; return select(r, r + n, r < 0); }
      fn toGrid(p: vec3f, dx: f32) -> vec3f { return vec3f(p.x / dx, p.y / dx + PAD, p.z / dx); }
      fn pcg(v: u32) -> u32 {
        let s = v * 747796405u + 2891336453u;
        let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
        return (w >> 22u) ^ w;
      }
      fn u01(v: u32) -> f32 { return f32(v) / 4294967296.0; }
      // the sheet cell under xz (the sheet repeats)
      fn hfCell(xz: vec2f) -> u32 {
        let NHs = i32(S.hf.z);
        let c = vec2i(floor((xz - S.hf.xy) / S.ballVel.w));
        return u32(wrapi(c.y, NHs) * NHs + wrapi(c.x, NHs));
      }
    `;
    const CELLIDX = /* wgsl */`
      fn cellIndex(c: vec3i) -> u32 {
        return u32((wrapi(c.z, S.grid.z) * S.grid.y + c.y) * S.grid.x + wrapi(c.x, S.grid.x));
      }
    `;
    // The body in the water: the walker's limbs and trunk as capsules (and the test ball, a capsule of no length).
    const BODYFN = /* wgsl */`
      struct BHit { d: f32, k: i32, t: f32 };
      // the nearest capsule to p: distance from its surface (m, negative inside), which, and where along it
      fn bodyHit(p: vec3f) -> BHit {
        var h: BHit; h.d = 1.0; h.k = -1; h.t = 0.0;
        let d0 = p - S.ball.xyz;
        if (dot(d0, d0) > S.ball.w * S.ball.w) { return h; }
        h.d = 1e9;
        for (var k = 0; k < i32(S.body.x); k++) {
          let A = S.cap[4 * k]; let ab = S.cap[4 * k + 1].xyz - A.xyz;
          let t = clamp(dot(p - A.xyz, ab) / max(dot(ab, ab), 1e-8), 0.0, 1.0);
          let d = length(p - (A.xyz + ab * t)) - A.w;
          if (d < h.d) { h.d = d; h.k = k; h.t = t; }
        }
        return h;
      }
      fn hitNormal(p: vec3f, h: BHit) -> vec3f {
        if (h.k < 0) { return vec3f(0.0, 1.0, 0.0); }
        let A = S.cap[4 * h.k].xyz;
        let d = p - (A + (S.cap[4 * h.k + 1].xyz - A) * h.t);
        let l = length(d);
        return select(vec3f(0.0, 1.0, 0.0), d / l, l > 1e-5);
      }
      fn hitVel(h: BHit) -> vec3f {
        if (h.k < 0) { return vec3f(0.0); }
        return mix(S.cap[4 * h.k + 2].xyz, S.cap[4 * h.k + 3].xyz, h.t);
      }
      // (round 4, after the check: and at p on its surface, with the outward throw of a landing foot (w of the two
      // speeds, cells / tau): a foot slapping down onto the bed through shallow water squeezes the water out from under
      // it sideways and up, faster than the foot came down. Without it the water only rose round the fattened feet at
      // a metre or two a second and its drops piled into one soft white ball beside him, with no ring and no sheets)
      fn hitVelAt(p: vec3f, h: BHit) -> vec3f {
        if (h.k < 0) { return vec3f(0.0); }
        let w = mix(S.cap[4 * h.k + 2].w, S.cap[4 * h.k + 3].w, h.t);
        var v = hitVel(h);
        if (w > 0.0) {
          let n = hitNormal(p, h); let nh = vec2f(n.x, n.z); let l = length(nh);
          if (l > 1e-3) { v += vec3f(nh.x / l, ${f1(num('wlandup', 0.8))}, nh.y / l) * w * smoothstep(0.0, 0.5, l); }
        }
        return v;
      }
      fn bodyDist(p: vec3f) -> f32 { return bodyHit(p).d; }
    `;
    // The bed of the lake in the solver (round 2, track BED). bedY is the land's height in the solver's frame, read
    // from the meadow's height map as its hAt reads it. The grid sees the bed as a staircase: every column is solid up
    // to the row nearest the bed at the column's middle, so each column has a flat floor on a cell boundary, as the
    // pool's floor is, and every tuned number of the solver keeps its meaning. A column that would hold less than DRYC
    // cells of water holds none: it is sand, solid up to a kerb just above the still level, and the lake's own sheet
    // shows the water over it. (Water a cell deep cannot be told from air by the pressure solve: it creeps and boils.)
    // Where the whole box stands over deep water (S.body.y is 0) none of this is asked and the solver is the pool's.
    const BEDFN = (b) => /* wgsl */`
      @group(0) @binding(${b}) var bedTex: texture_2d<f32>;
      fn bedY(xz: vec2f) -> f32 {
        let g = (xz + vec2f(${f1(WO[0])}, ${f1(WO[1])}) - ${f1(HM_MIN)}) / ${f1(HM_CELL)} - 0.5;
        let fl = floor(g); let f = g - fl; let i = vec2i(fl); let mx = vec2i(${HM_N - 1});
        let a = textureLoad(bedTex, clamp(i, vec2i(0), mx), 0).x;
        let b = textureLoad(bedTex, clamp(i + vec2i(1, 0), vec2i(0), mx), 0).x;
        let c = textureLoad(bedTex, clamp(i + vec2i(0, 1), vec2i(0), mx), 0).x;
        let d = textureLoad(bedTex, clamp(i + vec2i(1, 1), vec2i(0), mx), 0).x;
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y) - ${f1(YB)};
      }
      // the column whose middle is cxz. x: how many of its rows are solid (2, the pad under the floor, and up) | y: 1 where it is sand
      fn bedCol(cxz: vec2f) -> vec2i {
        if (S.body.y < 0.5) { return vec2i(2, 0); }
        let b = clamp(i32(floor(bedY(cxz) / S.win.w + 0.5)), 0, S.grid.y - 2);
        if (${f1(LVC)} - f32(b) < ${f1(DRYC)}) { return vec2i(2 + max(b, ${Math.min(KERBROW, Gy - 2)}), 1); }
        return vec2i(2 + b, 0);
      }
      fn colMid(xz: vec2f) -> vec2f { return (floor(xz / S.win.w) + 0.5) * S.win.w; }
    `;
    const p2gWGSL = /* wgsl */`
      ${SIM}
      struct Cell { vx: atomic<i32>, vy: atomic<i32>, vz: atomic<i32>, m: atomic<i32> };
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read_write> grid: array<Cell>;
      ${CELLIDX}
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= u32(S.grid.w)) { return; }
        let p = particles[id.x];
        if (p.kind > 0.5) { return; }
        let gp = toGrid(p.pos, S.win.w);
        let base = vec3i(floor(gp));
        let d = gp - vec3f(base) - 0.5;
        var w: array<vec3f, 3>;
        w[0] = 0.5 * (0.5 - d) * (0.5 - d);
        w[1] = 0.75 - d * d;
        w[2] = 0.5 * (0.5 + d) * (0.5 + d);
        for (var gx = 0; gx < 3; gx++) { for (var gy = 0; gy < 3; gy++) { for (var gz = 0; gz < 3; gz++) {
          let c = base + vec3i(gx - 1, gy - 1, gz - 1);
          if (c.y < 0 || c.y >= S.grid.y) { continue; }
          let weight = w[gx].x * w[gy].y * w[gz].z;
          let dist = vec3f(c) + 0.5 - gp;
          let wm = weight * p.aux;
          let mv = wm * (p.vel + p.C * dist);
          let i = cellIndex(c);
          atomicAdd(&grid[i].vx, i32(mv.x * FP));
          atomicAdd(&grid[i].vy, i32(mv.y * FP));
          atomicAdd(&grid[i].vz, i32(mv.z * FP));
          atomicAdd(&grid[i].m, i32(wm * FP));
        } } }
      }
    `;
    // (round 3) The same transfer, summed first in the workgroup's own memory. The particles are sorted by cell (every
    // SORT_EVERY frames), so the 256 of a workgroup lie in a short run of cells: a tile of whole rows of the box (every
    // x, TY rows of y, TZ of z) from the lowest row any of them touches holds all they give to most of them, and is added
    // to the grid once, one cell at a time. A particle whose 27 cells are not all in the tile adds to the grid itself, as
    // before. The sums are integers, so the grid gets exactly what it got before.
    const P2G_TY = G <= 85 ? 4 : 3, P2G_TZ = 3, P2G_TN = G * P2G_TY * P2G_TZ;      // (the tile: at most 16 KB of the workgroup's memory)
    const p2gTileWGSL = /* wgsl */`
      ${SIM}
      struct Cell { vx: atomic<i32>, vy: atomic<i32>, vz: atomic<i32>, m: atomic<i32> };
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read_write> grid: array<Cell>;
      ${CELLIDX}
      const TY: i32 = ${P2G_TY}; const TZ: i32 = ${P2G_TZ}; const TN: u32 = ${P2G_TN}u;
      var<workgroup> tile: array<atomic<i32>, ${P2G_TN * 4}>;
      var<workgroup> lowY: atomic<i32>;
      var<workgroup> lowZ: atomic<i32>;
      @compute @workgroup_size(256)
      fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) li: u32) {
        let Gx = S.grid.x; let Gz = S.grid.z;
        if (li == 0u) { atomicStore(&lowY, 1000000); atomicStore(&lowZ, 1000000); }
        workgroupBarrier();
        var live = id.x < u32(S.grid.w);
        if (live) { live = particles[id.x].kind <= 0.5; }      // (a free slot: only its kind is read)
        var p: Particle;
        if (live) { p = particles[id.x]; }
        let gp = toGrid(p.pos, S.win.w);
        let base = vec3i(floor(gp));
        if (live) { atomicMin(&lowY, base.y); atomicMin(&lowZ, wrapi(base.z, Gz)); }
        workgroupBarrier();
        let ty0 = atomicLoad(&lowY) - 1; let tz0 = wrapi(atomicLoad(&lowZ) - 1, Gz);
        if (live) {
          let inTile = base.y - 1 >= ty0 && base.y + 1 < ty0 + TY && wrapi(wrapi(base.z, Gz) - 1 - tz0, Gz) + 2 < TZ;
          let d = gp - vec3f(base) - 0.5;
          var w: array<vec3f, 3>;
          w[0] = 0.5 * (0.5 - d) * (0.5 - d);
          w[1] = 0.75 - d * d;
          w[2] = 0.5 * (0.5 + d) * (0.5 + d);
          for (var gx = 0; gx < 3; gx++) { for (var gy = 0; gy < 3; gy++) { for (var gz = 0; gz < 3; gz++) {
            let c = base + vec3i(gx - 1, gy - 1, gz - 1);
            if (c.y < 0 || c.y >= S.grid.y) { continue; }
            let weight = w[gx].x * w[gy].y * w[gz].z;
            let dist = vec3f(c) + 0.5 - gp;
            let wm = weight * p.aux;
            let mv = wm * (p.vel + p.C * dist);
            let q = vec4i(i32(mv.x * FP), i32(mv.y * FP), i32(mv.z * FP), i32(wm * FP));
            if (inTile) {
              let t = 4u * u32((wrapi(c.z - tz0, Gz) * TY + (c.y - ty0)) * Gx + wrapi(c.x, Gx));
              atomicAdd(&tile[t], q.x); atomicAdd(&tile[t + 1u], q.y); atomicAdd(&tile[t + 2u], q.z); atomicAdd(&tile[t + 3u], q.w);
            } else {
              let i = cellIndex(c);
              atomicAdd(&grid[i].vx, q.x); atomicAdd(&grid[i].vy, q.y); atomicAdd(&grid[i].vz, q.z); atomicAdd(&grid[i].m, q.w);
            }
          } } }
        }
        workgroupBarrier();
        if (ty0 > 100000) { return; }      // (no particle here: after the sort the free slots are all at the end)
        // (the tile into the grid: only its cells that were given something)
        for (var k = li; k < TN; k += 256u) {
          let q = vec4i(atomicLoad(&tile[4u * k]), atomicLoad(&tile[4u * k + 1u]), atomicLoad(&tile[4u * k + 2u]), atomicLoad(&tile[4u * k + 3u]));
          if (all(q == vec4i(0))) { continue; }
          let x = i32(k % u32(Gx)); let y = ty0 + i32((k / u32(Gx)) % u32(TY)); let z = wrapi(tz0 + i32(k / u32(Gx * TY)), Gz);
          if (y < 0 || y >= S.grid.y) { continue; }
          let i = u32((z * S.grid.y + y) * Gx + x);
          if (q.x != 0) { atomicAdd(&grid[i].vx, q.x); }
          if (q.y != 0) { atomicAdd(&grid[i].vy, q.y); }
          if (q.z != 0) { atomicAdd(&grid[i].vz, q.z); }
          if (q.w != 0) { atomicAdd(&grid[i].m, q.w); }
        }
      }
    `;
    const GRIDFN = /* wgsl */`
      fn idx3(x: i32, y: i32, z: i32) -> u32 { return u32((wrapi(z, S.grid.z) * S.grid.y + y) * S.grid.x + wrapi(x, S.grid.x)); }
    `;
    // grid velocities, the rim, cell types (0 air, 1 water, 2 floor, 3 body)
    const gridWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> gridI: array<vec4i>;
      @group(0) @binding(2) var<storage, read_write> gridV: array<vec4f>;
      @group(0) @binding(3) var<storage, read_write> P: array<vec4f>;
      @group(0) @binding(4) var<storage, read> hfState: array<vec4f>;
      @group(0) @binding(5) var<storage, read> hfVel: array<vec4f>;
      ${BODYFN}
      ${BEDFN(6)}
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let ncell = u32(S.grid.x * S.grid.y * S.grid.z);
        if (id.x >= ncell) { return; }
        let c = gridI[id.x];
        let m = f32(c.w) / FP;
        let dt = S.p0.x; let dx = S.win.w;
        let Gx = S.grid.x; let Gyy = S.grid.y;
        let x = i32(id.x) % Gx; let y = (i32(id.x) / Gx) % Gyy; let z = i32(id.x) / (Gx * Gyy);
        let iminx = i32(floor(S.win.x / dx + 0.5)); let iminz = i32(floor(S.win.y / dx + 0.5));
        let wx = iminx + wrapi(x - iminx, Gx); let wz = iminz + wrapi(z - iminz, S.grid.z);
        let wp = vec3f((f32(wx) + 0.5) * dx, (f32(y) + 0.5 - PAD) * dx, (f32(wz) + 0.5) * dx);
        var v = vec3f(0.0);
        let gy = S.p0.y;
        if (m > 1e-5) { v = vec3f(c.xyz) / FP / m; v.y -= gy * dt; }
        var kind = 0.0;
        let bh = bodyHit(wp);
        let bc = bedCol(wp.xz);
        var mOut = m;
        if (y < 2) { kind = 2.0; v.y = 0.0; }
        else if (y < bc.x) {
          // the bed. Water slides over its top as over the floor; where a cell is the face of a step (the column
          // beside it is open at this row) nothing goes into it. Its mass is written negative: that marks it as bed
          // for the passes that read the grid (g2p counts it as full; the column and reservoir passes do not see water in it)
          kind = 2.0; v.y = 0.0; mOut = -S.p0.w;
          if (m > 1e-5) {
            let e = vec2f(dx, 0.0);
            if (bedCol(wp.xz - e.xy).x <= y || bedCol(wp.xz + e.xy).x <= y) { v.x = 0.0; }
            if (bedCol(wp.xz - e.yx).x <= y || bedCol(wp.xz + e.yx).x <= y) { v.z = 0.0; }
          }
        }
        else if (bh.d < -0.25 * dx) { kind = 3.0; v = hitVel(bh); }
        else {
          if (y >= Gyy - 3) { v.y = min(v.y, 0.0); }
          // the rim of the working zone (a disc): eased towards what the sheet outside is doing
          let rel = wp.xz - S.win.xy; let Lw = S.win.z;
          let dEdge = min(min(min(rel.x, Lw - rel.x), min(rel.y, Lw - rel.y)), 0.5 * Lw - length(rel - vec2f(0.5 * Lw)));
          if (dEdge < S.p1.w && wp.y < S.p1.z + 3.0 * dx) {
            let q = 1.0 - clamp(dEdge / S.p1.w, 0.0, 1.0);
            let f = exp(-S.misc.z * q * q * q * dt);
            let hi = hfCell(wp.xz);
            // (the depth here: over a raised bed the flow's profile is that of the shallower water)
            let k0 = 8.0; let hD = max(S.p1.z - f32(bc.x - 2) * dx, dx);
            let dpt = clamp(S.p1.z - wp.y, 0.0, hD);
            let prof = cosh(k0 * (hD - dpt)) / cosh(k0 * hD) * (k0 * hD) / tanh(k0 * hD);
            let uh = hfVel[hi].xy * prof;
            let wv = hfState[hi].y * sinh(k0 * (hD - dpt)) / sinh(k0 * hD);
            let vt = vec3f(uh.x, wv, uh.y) * (0.01 / dx);
            if (m > 1e-5) {
              // (relax the velocity as it was before this step's gravity, then put gravity back)
              let gk = gy * dt;
              let vy0 = v.y + gk;
              v = vec3f(vt.x + (v.x - vt.x) * f, vt.y + (vy0 - vt.y) * f - gk, vt.z + (v.z - vt.z) * f);
            }
          }
          // (over sand there is no body of water: what flies over it is drops, see g2p)
          if (m >= ${FTHR} * S.p0.w && y < i32(S.p1.y) && bc.y == 0) { kind = 1.0; }
        }
        gridV[id.x] = vec4f(v, mOut);
        let qOld = P[id.x].x;
        var theta = 1.0;
        if (kind == 1.0 && y + 1 < Gyy) {
          let mUp = f32(gridI[id.x + u32(Gx)].w) / FP;
          theta = clamp((m + mUp) / S.p0.w - 0.5, ${TMIN}, 1.0);
        }
        P[id.x] = vec4f(select(0.0, qOld, kind == 1.0), theta, kind, 0.0);
      }
    `;
    const divWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> gridV: array<vec4f>;
      @group(0) @binding(2) var<storage, read> P: array<vec4f>;
      @group(0) @binding(3) var<storage, read_write> rhs: array<f32>;
      ${GRIDFN}
      fn nbVel(x: i32, y: i32, z: i32, own: vec3f) -> vec3f {
        if (y < 0) { return -own; }
        if (y >= S.grid.y) { return own; }
        let j = idx3(x, y, z); let t = P[j].z;
        if (t == 2.0) { return -own; }
        let g = gridV[j];
        if (t == 3.0) { return 2.0 * g.xyz - own; }
        if (g.w < 1e-4) { return own; }
        return g.xyz;
      }
      @compute @workgroup_size(4, 4, 4)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let x = i32(id.x); let y = i32(id.y); let z = i32(id.z);
        if (x >= S.grid.x || y >= S.grid.y || z >= S.grid.z) { return; }
        let i = idx3(x, y, z);
        if (P[i].z != 1.0) { return; }
        let g = gridV[i]; let v = g.xyz;
        let dv = 0.5 * ((nbVel(x + 1, y, z, v).x - nbVel(x - 1, y, z, v).x)
                      + (nbVel(x, y + 1, z, v).y - nbVel(x, y - 1, z, v).y)
                      + (nbVel(x, y, z + 1, v).z - nbVel(x, y, z - 1, v).z));
        var airNb = 0.0;
        if (P[idx3(x + 1, y, z)].z == 0.0) { airNb += 1.0; }
        if (P[idx3(x - 1, y, z)].z == 0.0) { airNb += 1.0; }
        if (P[idx3(x, y, z + 1)].z == 0.0) { airNb += 1.0; }
        if (P[idx3(x, y, z - 1)].z == 0.0) { airNb += 1.0; }
        if (y + 1 >= S.grid.y || P[idx3(x, y + 1, z)].z == 0.0) { airNb += 1.0; }
        let dens = g.w / S.p0.w - 1.0;
        var corr = clamp(dens, 0.0, 0.5);
        // Water that is too thin is drawn together again, but only inside the body of the water. hybrid.js leaves out the two
        // rows over the floor ("y > 3"), which read thin because no particles lie in the floor; so does the box here while it
        // stands over deep water. Where the bed rises through the box that is not enough: in water two or three cells deep
        // every row is one of those, nothing drew the water together, and standing still it swelled by a centimetre in a
        // minute (the bottom rows thinned by a tenth) while the rim trimmed and topped up without end. So there: the second
        // row is treated as the body is, and the row on the bed is drawn together when it holds less than 0.78 of a full
        // cell (at rest it holds 0.8). A cell beside the face of a step is left alone.
        let onBed = P[idx3(x, y - 1, z)].z == 2.0;
        if (S.body.y < 0.5) {
          if (airNb < 0.5 && !onBed && P[idx3(x, max(y - 2, 0), z)].z != 2.0) { corr = clamp(dens, -0.3, 0.5); }
        } else if (airNb < 0.5 && P[idx3(x + 1, y, z)].z != 2.0 && P[idx3(x - 1, y, z)].z != 2.0 && P[idx3(x, y, z + 1)].z != 2.0 && P[idx3(x, y, z - 1)].z != 2.0) {
          if (!onBed) { corr = clamp(dens, -0.3, 0.5); }
          else if (dens < 0.0) { corr = clamp(g.w / (${f1(num('wbedk', 0.78))} * S.p0.w) - 1.0, -0.3, 0.0); }
        }
        rhs[i] = dv - S.p0.z * corr / S.p0.x;
      }
    `;
    const sorWGSL = /* wgsl */`
      ${SIM}
      struct Col { c: vec4f };
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read_write> P: array<vec4f>;
      @group(0) @binding(2) var<storage, read> rhs: array<f32>;
      @group(0) @binding(3) var<uniform> C: Col;
      ${GRIDFN}
      @compute @workgroup_size(4, 4, 4)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let x = i32(id.x); let y = i32(id.y); let z = i32(id.z);
        if (x >= S.grid.x || y >= S.grid.y || z >= S.grid.z) { return; }
        if (((x + y + z) & 1) != i32(C.c.x)) { return; }
        let i = idx3(x, y, z);
        let c = P[i];
        if (c.z != 1.0) { return; }
        var sum = 0.0; var cnt = 0.0;
        var n = P[idx3(x + 1, y, z)]; if (n.z < 1.5) { cnt += 1.0; sum += n.x; }
        n = P[idx3(x - 1, y, z)];     if (n.z < 1.5) { cnt += 1.0; sum += n.x; }
        n = P[idx3(x, y, z + 1)];     if (n.z < 1.5) { cnt += 1.0; sum += n.x; }
        n = P[idx3(x, y, z - 1)];     if (n.z < 1.5) { cnt += 1.0; sum += n.x; }
        if (y + 1 < S.grid.y) {
          n = P[idx3(x, y + 1, z)];
          if (n.z < 0.5) { cnt += 1.0 / c.y; }
          else if (n.z < 1.5) { cnt += 1.0; sum += n.x; }
        } else { cnt += 1.0; }
        if (y > 0) { n = P[idx3(x, y - 1, z)]; if (n.z < 1.5) { cnt += 1.0; sum += n.x; } }
        if (cnt < 0.5) { return; }
        P[i].x = mix(c.x, (sum - rhs[i]) / cnt, C.c.y);
      }
    `;
    const gradWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read_write> gridV: array<vec4f>;
      @group(0) @binding(2) var<storage, read> P: array<vec4f>;
      ${GRIDFN}
      ${BODYFN}
      fn nbQ(x: i32, y: i32, z: i32, own: f32) -> f32 {
        if (y < 0) { return own; }
        if (y >= S.grid.y) { return 0.0; }
        let n = P[idx3(x, y, z)];
        if (n.z > 1.5) { return own; }
        return n.x;
      }
      @compute @workgroup_size(4, 4, 4)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let x = i32(id.x); let y = i32(id.y); let z = i32(id.z);
        if (x >= S.grid.x || y >= S.grid.y || z >= S.grid.z) { return; }
        let i = idx3(x, y, z);
        let c = P[i];
        if (c.z > 1.5) { return; }
        var g = gridV[i];
        if (g.w < 1e-5) { return; }
        let q = c.x;
        let k = select(0.5, 1.0, c.z == 0.0);
        g.x -= k * (nbQ(x + 1, y, z, q) - nbQ(x - 1, y, z, q));
        var qUp = nbQ(x, y + 1, z, q); var qDn = nbQ(x, y - 1, z, q);
        if (c.z == 1.0 && y + 1 < S.grid.y && P[idx3(x, y + 1, z)].z < 0.5) { qUp = q * (1.0 - 1.0 / c.y); }
        if (c.z == 0.0 && y > 0) { let b = P[idx3(x, y - 1, z)]; if (b.z == 1.0) { qDn = b.x / b.y; } }
        g.y -= k * (qUp - qDn);
        g.z -= k * (nbQ(x, y, z + 1, q) - nbQ(x, y, z - 1, q));
        if (y <= 2 || P[idx3(x, y - 1, z)].z == 2.0) { g.y = max(g.y, 0.0); }
        // (nor into the face of a step of the bed)
        if (S.body.y > 0.5) {
          if (P[idx3(x + 1, y, z)].z == 2.0) { g.x = min(g.x, 0.0); }
          if (P[idx3(x - 1, y, z)].z == 2.0) { g.x = max(g.x, 0.0); }
          if (P[idx3(x, y, z + 1)].z == 2.0) { g.z = min(g.z, 0.0); }
          if (P[idx3(x, y, z - 1)].z == 2.0) { g.z = max(g.z, 0.0); }
        }
        let dx = S.win.w;
        let iminx = i32(floor(S.win.x / dx + 0.5)); let iminz = i32(floor(S.win.y / dx + 0.5));
        let wx = iminx + wrapi(x - iminx, S.grid.x); let wz = iminz + wrapi(z - iminz, S.grid.z);
        let wp = vec3f((f32(wx) + 0.5) * dx, (f32(y) + 0.5 - PAD) * dx, (f32(wz) + 0.5) * dx);
        let bh = bodyHit(wp);
        if (bh.d < 0.75 * dx) {
          let nrm = hitNormal(wp, bh); let bv = hitVelAt(wp, bh);
          let vr = g.xyz - bv; let vn = dot(vr, nrm);
          if (vn < 0.0) { g = vec4f(bv + vr - nrm * vn, g.w); }
        }
        gridV[i] = g;
      }
    `;
    // grid to particle, splitting and merging (hybrid.js; the pour emitter left out)
    const g2pWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read_write> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read> gridV: array<vec4f>;
      @group(0) @binding(3) var<storage, read> hfState: array<vec4f>;
      @group(0) @binding(4) var<storage, read_write> deposit: array<atomic<i32>>;
      @group(0) @binding(5) var<storage, read_write> owner: array<atomic<u32>>;
      @group(0) @binding(6) var<storage, read_write> ctr: array<atomic<i32>>;
      @group(0) @binding(7) var<storage, read> ctl: array<f32>;
      ${CELLIDX}
      ${BODYFN}
      ${BEDFN(8)}
      fn octant(i: i32) -> vec3f {
        return vec3f(f32(i & 1), f32((i >> 1u) & 1), f32((i >> 2u) & 1)) * 2.0 - 1.0;
      }
      fn kill(p: ptr<function, Particle>, i: u32) {
        (*p).kind = 2.0; (*p).aux = 0.0; (*p).pos = vec3f(0.0, -10.0, 0.0); (*p).vel = vec3f(0.0); (*p).C = mat3x3f();
        particles[i] = *p;
        atomicStore(&owner[i], 4u + (u32(S.p1.x) & 1u));
        atomicAdd(&ctr[2], 1);
      }
      fn leave(p: ptr<function, Particle>, i: u32) {
        atomicSub(&ctr[8], i32(round((*p).aux * 8.0)));
        if ((*p).aux < 0.99) { atomicSub(&ctr[1], 1); }
        kill(p, i);
      }
      fn settle(p: ptr<function, Particle>, i: u32) {
        let m8 = i32(round((*p).aux * 8.0));
        atomicSub(&ctr[1], 1);
        let tot = atomicAdd(&ctr[0], m8) + m8;
        if (tot >= 8) {
          let prev = atomicSub(&ctr[0], 8);
          if (prev >= 8) {
            (*p).aux = 1.0; (*p).kind = 0.0;
            particles[i] = *p;
            return;
          }
          atomicAdd(&ctr[0], 8);
        }
        kill(p, i);
      }
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= u32(S.grid.w)) { return; }
        let dt = S.p0.x; let dx = S.win.w; let Lw = S.win.z; let level = S.p1.z;
        var seed = pcg(id.x * 7919u + u32(S.hf.w) * 104729u + 17u);
        let stamp = u32(S.p1.x);
        let own = atomicLoad(&owner[id.x]);
        if (own >= 4u) {
          if (own != 4u + (stamp & 1u)) { atomicStore(&owner[id.x], 0u); }
          return;
        }
        if (own == 0u) { return; }
        if (own == stamp) { return; }
        if (own > 1u) { atomicStore(&owner[id.x], 1u); }
        var p = particles[id.x];
        if (p.kind > 1.5) { return; }

        if (p.kind > 0.5) {
          // ---- ballistic droplet: free flight until it lands on the sheet
          p.vel.y -= S.p0.y * dt;
          p.pos += p.vel * dt * dx;
          let hi = hfCell(p.pos.xz);
          let surf = level + hfState[hi].x;
          let rel = p.pos.xz - S.win.xy;
          let dE = min(min(rel.x, Lw - rel.x), min(rel.y, Lw - rel.y));
          // (it lands on the higher of the water and the bed; on sand it is gone, with no mark on the sheet.
          // It joins the box's water again only over a column that holds water)
          var ground = surf; var sand = false; var wetCol = true;
          if (S.body.y > 0.5) {
            let bed = bedY(p.pos.xz);
            if (bed > surf - 0.01) { ground = max(surf, bed); sand = true; }
            wetCol = bedCol(colMid(p.pos.xz)).y == 0;
          }
          if (dE > 1.0 * dx && p.pos.y < S.misc.x - dx && p.pos.y > surf && wetCol) {
            p.kind = 0.0; p.C = mat3x3f();
          } else if (p.pos.y < ground) {
            if (!sand) { atomicAdd(&deposit[hi], i32(round(p.aux * 8.0))); }
            leave(&p, id.x); return;
          }
          particles[id.x] = p;
          return;
        }

        // ---- grid to particle (APIC)
        let oldY = p.pos.y; let oldXZ = p.pos.xz;
        let gp = toGrid(p.pos, dx);
        let base = vec3i(floor(gp));
        let d = gp - vec3f(base) - 0.5;
        var w: array<vec3f, 3>;
        w[0] = 0.5 * (0.5 - d) * (0.5 - d);
        w[1] = 0.75 - d * d;
        w[2] = 0.5 * (0.5 + d) * (0.5 + d);
        var v = vec3f(0.0);
        var B = mat3x3f();
        var fill = 0.0;
        for (var gx = 0; gx < 3; gx++) { for (var gy = 0; gy < 3; gy++) { for (var gz = 0; gz < 3; gz++) {
          let c = base + vec3i(gx - 1, gy - 1, gz - 1);
          let weight = w[gx].x * w[gy].y * w[gz].z;
          if (c.y < 2) { fill += weight * S.p0.w; }
          if (c.y < 0 || c.y >= S.grid.y) { continue; }
          let dist = vec3f(c) + 0.5 - gp;
          let gv = gridV[cellIndex(c)];
          if (c.y >= 2) { fill += weight * abs(gv.w); }      // (a cell of the bed has mass -rho0: it counts as full, as the floor does)
          let wv = gv.xyz * weight;
          v += wv;
          B += mat3x3f(wv * dist.x, wv * dist.y, wv * dist.z);
        } } }
        fill /= S.p0.w;
        let sp = length(v); let vmax = 2.0 / dt;
        if (sp > vmax) { v *= vmax / sp; }
        p.vel = v; p.C = B * 4.0;
        p.pos += v * dt * dx;
        if (p.pos.y < 0.25 * dx) { p.pos.y = 0.25 * dx; p.vel.y = max(p.vel.y, 0.0); }
        // the bed: each column's own floor. Water that has run into the face of a step, or the kerb of the sand, stays
        // in the column it was in (lifting it onto the step would walk water up the beach)
        var bcol = vec2i(2, 0); var bfl = 0.0;
        if (S.body.y > 0.5) {
          bcol = bedCol(colMid(p.pos.xz)); bfl = f32(bcol.x - 2) * dx;
          if (bcol.x > 2 && p.pos.y < bfl + 0.25 * dx) {
            let oc = bedCol(colMid(oldXZ));
            if (oc.x < bcol.x) { p.pos = vec3f(oldXZ.x, p.pos.y, oldXZ.y); bcol = oc; bfl = f32(oc.x - 2) * dx; }
            if (p.pos.y < bfl + 0.25 * dx) { p.pos.y = bfl + 0.25 * dx; p.vel.y = max(p.vel.y, 0.0); }
          }
        }
        // the body: water inside a limb is put back on its surface
        let bh = bodyHit(p.pos);
        if (bh.d < 0.0) {
          let nrm = hitNormal(p.pos, bh);
          let before = p.pos.xz;
          p.pos -= nrm * bh.d;
          let vr = p.vel - hitVelAt(p.pos, bh); let vn = dot(vr, nrm);
          if (vn < 0.0) { p.vel -= nrm * vn; }
          if (S.body.y > 0.5) {
            // (a foot on the bed does not press water into it, nor sideways into the face of a step or onto the sand)
            let c2 = bedCol(colMid(p.pos.xz));
            if (c2.x > bcol.x && p.pos.y < f32(c2.x - 2) * dx + 0.25 * dx) { p.pos = vec3f(before.x, p.pos.y, before.y); }
            else { bcol = c2; bfl = f32(c2.x - 2) * dx; }
            p.pos.y = max(p.pos.y, bfl + 0.25 * dx);
          }
        }
        // water that has come over sand is no part of the box's water: it flies on as drops and lands on the beach
        if (bcol.y == 1) { p.kind = 1.0; }
        let fine = p.aux < 0.99;
        if (p.pos.y > S.misc.x) { p.kind = 1.0; }
        let rel = p.pos.xz - S.win.xy;
        let dSq = min(min(rel.x, Lw - rel.x), min(rel.y, Lw - rel.y));
        let dE = min(dSq, 0.5 * Lw - length(rel - vec2f(0.5 * Lw)));
        if (dSq < 0.0) {
          if (p.pos.y > level + 2.5 * dx) { p.kind = 1.0; }
          else { atomicAdd(&ctr[7], 1); leave(&p, id.x); return; }
        } else if (dE < S.p1.w && p.kind < 0.5) {
          if (dE < S.prev.w) {
            let gc = vec2i(floor(p.pos.xz / dx));
            let pr = ctl[u32(wrapi(gc.y, S.grid.z) * S.grid.x + wrapi(gc.x, S.grid.x))];
            if (pr > 0.0) {
              seed = pcg(seed);
              if (u01(seed) < pr) { atomicAdd(&ctr[6], 1); leave(&p, id.x); return; }
            }
          }
          let hi = hfCell(p.pos.xz);
          let surf = level + hfState[hi].x;
          if (oldY >= surf && p.pos.y < surf && p.vel.y < -0.375 && dE > S.prev.w) { atomicAdd(&deposit[hi], i32(round(p.aux * 8.0))); }
        }
        // (the beach soaks up water heaped on it: see resvWGSL)
        if (S.body.y > 0.5 && p.kind < 0.5 && dSq >= 0.0 && dE >= S.prev.w && bcol.y == 0 && ${f1(LVC)} - f32(bcol.x - 2) < ${f1(BEACHC)}) {
          let gc = vec2i(floor(p.pos.xz / dx));
          let pr = ctl[u32(wrapi(gc.y, S.grid.z) * S.grid.x + wrapi(gc.x, S.grid.x))];
          if (pr > 0.0) {
            seed = pcg(seed);
            if (u01(seed) < pr) { atomicAdd(&ctr[6], 1); leave(&p, id.x); return; }
          }
        }

        if (p.kind < 0.5 && stamp > 0u) {
          let spd = length(p.vel) * dx / 0.01;
          let hs = hfCell(p.pos.xz);
          let bulk = level + hfState[hs].x;
          let above = (p.pos.y - bulk) / dx;
          if (fine) {
            if ((fill > 0.85 && above < 0.5) || spd < 0.35) { p.kind = min(p.kind + dt * 0.01, 0.45); } else { p.kind = 0.0; }
            if (p.kind >= S.misc.y) { settle(&p, id.x); return; }
          }
          if (S.emitVel.x > 0.0 && p.aux > 0.2 && dE > S.p1.w && spd > 0.6 && p.pos.y > level + 0.8 * dx && (fill < S.emitVel.x || above > 1.0)
              && atomicLoad(&ctr[2]) > ${Math.round(0.3 * NRES)} && (S.emitVel.y <= 0.0 || f32(atomicLoad(&ctr[1])) < S.emitVel.y)) {
            // ---- thin, fast water above the pool: split into eighths
            let used = i32(round((1.0 - p.aux) * 8.0));
            var made = 0;
            for (var t = 0; t < 24 && used + made < 7; t++) {
              seed = pcg(seed);
              let r = seed % u32(S.grid.w);
              if (atomicLoad(&owner[r]) != 0u) { continue; }
              let cas = atomicCompareExchangeWeak(&owner[r], 0u, stamp);
              if (!cas.exchanged) { continue; }
              seed = pcg(seed); let j1 = u01(seed);
              seed = pcg(seed); let j2 = u01(seed);
              seed = pcg(seed); let j3 = u01(seed);
              let o = octant(used + made) * 0.16 + (vec3f(j1, j2, j3) - 0.5) * 0.10;
              var ch: Particle;
              ch.pos = p.pos + o * dx; ch.vel = p.vel + p.C * o; ch.C = p.C; ch.kind = 0.0;
              seed = pcg(seed);
              ch.aux = 0.125 + u01(seed) / 256.0;
              particles[r] = ch;
              made++;
            }
            if (made > 0) {
              atomicSub(&ctr[2], made);
              p.aux -= f32(made) * 0.125;
              atomicAdd(&ctr[1], made + select(1, 0, fine));
              if (p.aux < 0.2) { let o = octant(7) * 0.16; p.pos += o * dx; p.vel += p.C * o; }
              seed = pcg(seed);
              p.aux = round(p.aux * 8.0) * 0.125 + u01(seed) / 256.0;
            }
          }
        }
        particles[id.x] = p;
      }
    `;
    // the rim as a reservoir held at the sheet's height; columns new to the box are filled outright
    const resvWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> gridV: array<vec4f>;
      @group(0) @binding(2) var<storage, read> hfState: array<vec4f>;
      @group(0) @binding(3) var<storage, read_write> particles: array<Particle>;
      @group(0) @binding(4) var<storage, read_write> owner: array<atomic<u32>>;
      @group(0) @binding(5) var<storage, read_write> ctr: array<atomic<i32>>;
      @group(0) @binding(6) var<storage, read_write> ctl: array<f32>;
      ${BEDFN(7)}
      fn hfEta(xz: vec2f) -> f32 { let hs = hfState[hfCell(xz)]; return hs.x - hs.w; }
      @compute @workgroup_size(8, 8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let Gx = S.grid.x; let Gz = S.grid.z; let Gyy = S.grid.y;
        if (i32(id.x) >= Gx || i32(id.y) >= Gz) { return; }
        let dx = S.win.w; let Lw = S.win.z;
        let x = i32(id.x); let z = i32(id.y);
        let iminx = i32(floor(S.win.x / dx + 0.5)); let iminz = i32(floor(S.win.y / dx + 0.5));
        let wx = iminx + wrapi(x - iminx, Gx); let wz = iminz + wrapi(z - iminz, Gz);
        let pminx = i32(floor(S.prev.x / dx + 0.5)); let pminz = i32(floor(S.prev.y / dx + 0.5));
        let isNew = wx < pminx || wx >= pminx + Gx || wz < pminz || wz >= pminz + Gz;
        let cxz = vec2f((f32(wx) + 0.5) * dx, (f32(wz) + 0.5) * dx);
        let rel = cxz - S.win.xy;
        let dE = min(min(min(rel.x, Lw - rel.x), min(rel.y, Lw - rel.y)), 0.5 * Lw - length(rel - vec2f(0.5 * Lw)));
        let ci = id.y * u32(Gx) + id.x;
        // The beach (round 2). The kerb at the sand is a wall, and water he pushes towards the shore has no way out there:
        // walking out of knee deep water it heaped 4.5 cm on the shallowest columns and the box came to hold a tenth more
        // water than it should. On a real beach that water runs up the sand and soaks away. So the shallowest columns
        // (less than BEACHC cells of water) anywhere in the box are trimmed as the rim is, never topped up, and only of
        // water standing more than BEACHE above the level.
        let bc = bedCol(cxz);
        let beach = !isNew && dE >= S.prev.w && bc.y == 0 && ${f1(LVC)} - f32(bc.x - 2) < ${f1(BEACHC)};
        if (!isNew && dE >= S.prev.w && !beach) { ctl[ci] = 0.0; return; }
        // the bed under this column: its floor (row r0, height fl). Sand holds no water: nothing is added there
        if (bc.y == 1) { ctl[ci] = 0.0; return; }
        let r0 = bc.x; let fl = f32(r0 - 2) * dx;
        let hT = clamp(S.prev.z + hfEta(cxz), fl + 2.0 * dx, (f32(Gyy) - PAD - 8.0) * dx);
        var seed = pcg(ci * 9781u + u32(S.hf.w) * 6271u + 3u);
        var n = 0; var y0 = fl; var trim = 0.0;
        if (isNew) {
          seed = pcg(seed);
          n = i32(floor((hT - fl) / dx * S.p0.w + u01(seed)));
        } else {
          var top = r0 - 1;
          for (var y = r0; y < Gyy; y++) {
            let m = gridV[(id.y * u32(Gyy) + u32(y)) * u32(Gx) + id.x].w;
            if (m < ${FTHR} * S.p0.w) { break; }
            top = y;
          }
          var rb = S.p0.w;
          var yb = max(top - 1, r0);
          if (S.body.y > 0.5) {
            // Where the bed rises through the box the columns are of every depth, and all must be measured alike, or
            // the sheet sees a step from one depth to the next (hybrid's measure takes the water's density from the
            // rows two and three under the top: in a column four cells deep one of those is the row on the floor, which
            // reads thin because no particles lie in the bed, and the height came out 3 mm high; three cells deep, 3 mm
            // low). So: every row under the top one is full (the floor row too), and the rest is taken at the density
            // still water has here
            rb = 0.99 * S.p0.w; yb = max(top, r0 + 1);
          } else if (top >= 5) {
            rb = 0.5 * (gridV[(id.y * u32(Gyy) + u32(top - 2)) * u32(Gx) + id.x].w + gridV[(id.y * u32(Gyy) + u32(top - 3)) * u32(Gx) + id.x].w);
            rb = clamp(rb, 0.8 * S.p0.w, 1.3 * S.p0.w);
          }
          var h = f32(yb) - 2.0;
          for (var y = yb; y <= min(top + 2, Gyy - 1); y++) {
            h += clamp(gridV[(id.y * u32(Gyy) + u32(y)) * u32(Gx) + id.x].w / rb, 0.0, 1.0);
          }
          if (top < r0) { h = f32(r0 - 2); }
          let H = h * dx;
          let e = hT - H;
          if (beach) {
            if (e < -${f1(BEACHE)}) { trim = clamp(${f1(BEACHK)} * (-e - ${f1(BEACHE)}) / max(H - fl, dx), 0.0, 0.2); }
          } else if (e > 0.003) {
            seed = pcg(seed);
            n = i32(floor(e / dx * S.p0.w * 0.12 + u01(seed)));
            y0 = clamp(H, fl, hT);
          } else if (e < -0.003) {
            trim = clamp(0.12 * (-e) / max(H - fl, dx), 0.0, 0.5);
          }
        }
        ctl[ci] = trim;
        n = min(n, 96);
        var made = 0;
        for (var k = 0; k < n; k++) {
          var slot = 0xffffffffu;
          for (var t = 0; t < 24; t++) {
            seed = pcg(seed);
            let r = seed % u32(S.grid.w);
            if (atomicLoad(&owner[r]) != 0u) { continue; }
            let cas = atomicCompareExchangeWeak(&owner[r], 0u, u32(S.p1.x));
            if (cas.exchanged) { slot = r; break; }
          }
          if (slot == 0xffffffffu) { continue; }
          seed = pcg(seed); let r1 = u01(seed);
          seed = pcg(seed); let r2 = u01(seed);
          seed = pcg(seed); let r3 = u01(seed);
          var q: Particle;
          q.pos = vec3f((f32(wx) + r1) * dx, max(fl + 0.3 * dx, y0 + (f32(k) + r2) / f32(max(n, 1)) * (hT - y0)), (f32(wz) + r3) * dx);
          if (isNew) {
            let sub = k % 4;
            let px = (f32(sub & 1) + 0.5 + 0.5 * (r1 - 0.5)) * 0.5;
            let pz = (f32(sub >> 1u) + 0.5 + 0.5 * (r3 - 0.5)) * 0.5;
            let py = f32(k / 4) + 0.25 + 0.5 * f32((sub & 1) ^ (sub >> 1u)) + 0.3 * (r2 - 0.5);
            q.pos = vec3f((f32(wx) + px) * dx, clamp(fl + py / (f32(n) * 0.25) * (hT - fl), fl + 0.3 * dx, hT), (f32(wz) + pz) * dx);
          }
          q.vel = vec3f(0.0); q.C = mat3x3f(); q.kind = 0.0; q.aux = 1.0;
          particles[slot] = q;
          made++;
        }
        if (made > 0) { atomicSub(&ctr[2], made); atomicAdd(&ctr[select(5, 4, isNew)], made); atomicAdd(&ctr[8], made * 8); }
        if (made < n) { atomicAdd(&ctr[3], n - made); }
      }
    `;
    // a fresh box of still water round a new centre
    const reinitWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read_write> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read_write> owner: array<atomic<u32>>;
      @group(0) @binding(3) var<storage, read_write> ctr: array<atomic<i32>>;
      ${BEDFN(4)}
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let i = id.x;
        if (i >= u32(S.grid.w)) { return; }
        let dx = S.win.w;
        var q: Particle;
        q.vel = vec3f(0.0); q.C = mat3x3f();
        if (i < ${NP}u) {
          let ix = i % ${nx}u; let iz = (i / ${nx}u) % ${nx}u; let j = i / ${nx * nx}u;
          var sd = pcg(i * 747u + 11u); let r1 = u01(sd) - 0.5;
          sd = pcg(sd); let r2 = u01(sd) - 0.5;
          sd = pcg(sd); let r3 = u01(sd) - 0.5;
          let sx = ${sx.toFixed(6)};
          q.pos = vec3f(S.win.x + (f32(ix) + 0.5 + 0.4 * r1) * sx * dx, max(0.3 * dx, ((f32(j) + 0.5) * ${sy.toFixed(6)} + 0.25 * ${sy.toFixed(6)} * r2) * dx), S.win.y + (f32(iz) + 0.5 + 0.4 * r3) * sx * dx);
          q.kind = 0.0; q.aux = 1.0;
          var keep = true;
          if (S.body.y > 0.5) {
            // over a raised bed the lattice fills from the bed to the surface: as many of its layers as that depth
            // holds (rounded up or down by chance, the same for a whole stack, so the water is as dense as elsewhere),
            // spread evenly over it; over sand, none. The slots not used are free, and the counters are put right
            let bc = bedCol(colMid(q.pos.xz));
            let fl = f32(bc.x - 2) * dx;
            let dep = ${f1(LEVEL0)} - fl;
            let nk = i32(floor(${nLay}.0 * dep / ${f1(LEVEL0)} + u01(pcg((ix * 7919u) ^ (iz * 104729u) ^ 0x9e3779b9u))));
            if (bc.y == 1 || i32(j) >= nk) { keep = false; }
            else if (bc.x > 2) { q.pos.y = fl + max(0.3 * dx, (f32(j) + 0.5 + 0.25 * r2) * dep / f32(nk)); }
          }
          if (keep) { atomicStore(&owner[i], 1u); }
          else {
            q.pos = vec3f(0.0, -10.0, 0.0); q.kind = 2.0; q.aux = 0.0;
            atomicStore(&owner[i], 0u);
            atomicAdd(&ctr[2], 1); atomicSub(&ctr[8], 8);
          }
        } else {
          q.pos = vec3f(0.0, -10.0, 0.0); q.kind = 2.0; q.aux = 0.0;
          atomicStore(&owner[i], 0u);
        }
        particles[i] = q;
      }
    `;
    // counting sort of the particles by grid cell, every SORT_EVERY frames (scattered memory slows every particle pass)
    const SORT_HEAD = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read_write> owner: array<atomic<u32>>;
      ${CELLIDX}
      fn bucket(i: u32) -> u32 {
        let own = atomicLoad(&owner[i]);
        let p = particles[i];
        if (own == 0u || own >= 4u || p.kind > 1.5) { return u32(S.grid.x * S.grid.y * S.grid.z); }
        let g = vec3i(floor(toGrid(p.pos, S.win.w)));
        return cellIndex(vec3i(g.x, clamp(g.y, 0, S.grid.y - 1), g.z));
      }
    `;
    const sortCountWGSL = /* wgsl */`
      ${SORT_HEAD}
      @group(0) @binding(3) var<storage, read_write> cnt: array<atomic<u32>>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= u32(S.grid.w)) { return; }
        atomicAdd(&cnt[bucket(id.x)], 1u);
      }
    `;
    const sortSumWGSL = /* wgsl */`
      @group(0) @binding(0) var<storage, read> src: array<u32>;
      @group(0) @binding(1) var<storage, read_write> dst: array<u32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= arrayLength(&dst)) { return; }
        let n = arrayLength(&src);
        var sum = 0u;
        for (var k = 0u; k < 64u; k++) { let j = id.x * 64u + k; if (j < n) { sum += src[j]; } }
        dst[id.x] = sum;
      }
    `;
    const sortPreWGSL = /* wgsl */`
      @group(0) @binding(0) var<storage, read> src: array<u32>;
      @group(0) @binding(1) var<storage, read_write> dst: array<u32>;
      @compute @workgroup_size(1)
      fn main() {
        var run = 0u;
        for (var k = 0u; k < arrayLength(&src); k++) { dst[k] = run; run += src[k]; }
      }
    `;
    const sortOffWGSL = /* wgsl */`
      @group(0) @binding(0) var<storage, read> src: array<u32>;
      @group(0) @binding(1) var<storage, read> coarse: array<u32>;
      @group(0) @binding(2) var<storage, read_write> dst: array<u32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= arrayLength(&dst)) { return; }
        let g = id.x / 64u;
        var off = coarse[g];
        for (var k = g * 64u; k < id.x; k++) { off += src[k]; }
        dst[id.x] = off;
      }
    `;
    const sortScatterWGSL = /* wgsl */`
      ${SORT_HEAD}
      @group(0) @binding(3) var<storage, read> off: array<u32>;
      @group(0) @binding(4) var<storage, read_write> cur: array<atomic<u32>>;
      @group(0) @binding(5) var<storage, read_write> outP: array<Particle>;
      @group(0) @binding(6) var<storage, read_write> outOwner: array<u32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= u32(S.grid.w)) { return; }
        let b = bucket(id.x);
        let dst = off[b] + atomicAdd(&cur[b], 1u);
        let live = b < u32(S.grid.x * S.grid.y * S.grid.z);
        var p = particles[id.x];
        if (!live) { p.kind = 2.0; p.aux = 0.0; p.pos = vec3f(0.0, -10.0, 0.0); p.vel = vec3f(0.0); p.C = mat3x3f(); }
        outP[dst] = p;
        outOwner[dst] = select(0u, 1u, live);
      }
    `;
    // bulk surface height per column; the body counts as water up to the level, so it is no pit
    const colWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> gridV: array<vec4f>;
      @group(0) @binding(2) var<storage, read_write> colH: array<vec4f>;
      @group(0) @binding(3) var<storage, read_write> colVel: array<vec4f>;      // surface flow (m/s), churn (1/s), 1 where water
      ${BODYFN}
      ${BEDFN(4)}
      @compute @workgroup_size(8, 8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let Gx = u32(S.grid.x); let Gz = u32(S.grid.z);
        if (id.x >= Gx || id.y >= Gz) { return; }
        let Gyy = S.grid.y;
        let dx = S.win.w;
        let iminx = i32(floor(S.win.x / dx + 0.5)); let iminz = i32(floor(S.win.y / dx + 0.5));
        let wx = iminx + wrapi(i32(id.x) - iminx, S.grid.x); let wz = iminz + wrapi(i32(id.y) - iminz, S.grid.z);
        let cxz = vec2f((f32(wx) + 0.5) * dx, (f32(wz) + 0.5) * dx);
        let bd = cxz - S.ball.xz;
        let nearBody = dot(bd, bd) < S.ball.w * S.ball.w;
        let lvlCells = S.p1.z / dx;
        let i = id.y * Gx + id.x;
        let old = colH[i];
        // the bed under this column: its floor is row r0. The bed counts as water (heights are measured from the box's
        // floor), and sand reads as still water at the level, so the sheet sees neither a pit nor a wall at the shore
        let bc = bedCol(cxz);
        if (bc.y == 1) { colVel[i] = vec4f(0.0); colH[i] = vec4f(old.x, S.p1.z, old.z, 0.0); return; }
        let r0 = bc.x;
        var inBody = false;
        var top = r0 - 1;
        for (var y = r0; y < Gyy; y++) {
          var m = gridV[(id.y * u32(Gyy) + u32(y)) * Gx + id.x].w;
          let yc = (f32(y) + 0.5 - PAD) * dx;
          if (nearBody && bodyDist(vec3f(cxz.x, yc, cxz.y)) < 0.0) { inBody = true; m = max(m, S.p0.w * clamp(lvlCells - f32(y - 2), 0.0, 1.0)); }
          if (m < ${FTHR} * S.p0.w) { break; }
          top = y;
        }
        var rb = S.p0.w;
        var yb = max(top - 1, r0);
        if (S.body.y > 0.5) {
          // (where the bed rises through the box every column is measured the same way whatever its depth: see the reservoir pass)
          rb = 0.99 * S.p0.w; yb = max(top, r0 + 1);
        } else if (top >= 5 && !inBody) {
          rb = 0.5 * (gridV[(id.y * u32(Gyy) + u32(top - 2)) * Gx + id.x].w + gridV[(id.y * u32(Gyy) + u32(top - 3)) * Gx + id.x].w);
          rb = clamp(rb, 0.8 * S.p0.w, 1.3 * S.p0.w);
        }
        var h = f32(yb) - 2.0;
        var air = 0.0;
        for (var y = yb; y < Gyy; y++) {
          var m = gridV[(id.y * u32(Gyy) + u32(y)) * Gx + id.x].w;
          let yc = (f32(y) + 0.5 - PAD) * dx;
          if (nearBody && bodyDist(vec3f(cxz.x, yc, cxz.y)) < 0.0) { m = max(m, S.p0.w * clamp(lvlCells - f32(y - 2), 0.0, 1.0)); }
          let fill = clamp(m / rb, 0.0, 1.0);
          if (y <= top + 2) { h += fill; } else { air += fill; }
        }
        if (top < r0) { h = f32(r0 - 2); }
        let H = h * S.win.w;
        {
          let yt = u32(max(top, r0));
          let vs = dx / 0.01;
          let c = gridV[(id.y * u32(Gyy) + yt) * Gx + id.x];
          var cv = vec4f(0.0);
          if (top >= r0 && c.w > 0.3 * S.p0.w) {
            let u = c.xyz * vs;
            var dsum = 0.0; var nn = 0.0;
            for (var k = 0; k < 4; k++) {
              let o = select(select(vec2i(0, 1), vec2i(0, -1), k == 3), select(vec2i(1, 0), vec2i(-1, 0), k == 1), k < 2);
              let nx2 = u32(wrapi(i32(id.x) + o.x, S.grid.x)); let nz2 = u32(wrapi(i32(id.y) + o.y, S.grid.z));
              let cn = gridV[(nz2 * u32(Gyy) + yt) * Gx + nx2];
              if (cn.w > 0.3 * S.p0.w) { dsum += length(cn.xyz * vs - u); nn += 1.0; }
            }
            let cb = gridV[(id.y * u32(Gyy) + max(yt, 4u) - 2u) * Gx + id.x];
            let sh = select(0.0, 0.5 * length(cb.xyz * vs - u), cb.w > 0.3 * S.p0.w);      // (a cell of the bed has negative mass: no shear is read against it)
            cv = vec4f(u.x, u.z, (dsum / max(nn, 1.0) + sh) / dx, 1.0);
            if (!(abs(cv.x) + abs(cv.y) + cv.z < 1e4)) { cv = vec4f(0.0); }
          }
          colVel[i] = cv;
        }
        colH[i] = vec4f(old.x, H, old.z, air * S.win.w);
      }
    `;
    // erode then dilate (5 x 5 columns): crown walls and jets are not the bulk
    const colErodeWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> colH: array<vec4f>;
      @group(0) @binding(2) var<storage, read_write> tmp: array<vec4f>;
      @compute @workgroup_size(8, 8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let Gx = S.grid.x; let Gz = S.grid.z;
        if (i32(id.x) >= Gx || i32(id.y) >= Gz) { return; }
        var m = 1e9;
        for (var a = -2; a <= 2; a++) { for (var b = -2; b <= 2; b++) {
          var sm = 0.0;
          for (var c = -1; c <= 1; c++) { for (var d = -1; d <= 1; d++) {
            sm += colH[u32(wrapi(i32(id.y) + b + d, Gz) * Gx + wrapi(i32(id.x) + a + c, Gx))].y;
          } }
          m = min(m, sm / 9.0);
        } }
        tmp[id.y * u32(Gx) + id.x] = vec4f(m, 0.0, 0.0, 0.0);
      }
    `;
    const colDilateWGSL = /* wgsl */`
      ${SIM}
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> tmp: array<vec4f>;
      @group(0) @binding(2) var<storage, read_write> colH: array<vec4f>;
      @compute @workgroup_size(8, 8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let Gx = S.grid.x; let Gz = S.grid.z;
        if (i32(id.x) >= Gx || i32(id.y) >= Gz) { return; }
        var m = -1e9;
        for (var a = -2; a <= 2; a++) { for (var b = -2; b <= 2; b++) {
          m = max(m, tmp[u32(wrapi(i32(id.y) + b, Gz) * Gx + wrapi(i32(id.x) + a, Gx))].x);
        } }
        let i = id.y * u32(Gx) + id.x;
        let c = colH[i];
        colH[i] = vec4f(mix(c.x, m, S.misc.w), c.y, mix(c.z, c.w + 0.2 * max(c.y - m, 0.0), 0.5), c.w);
      }
    `;

    // ---- the sheet: a height field of 512 x 512 cells of 4.5 cm (23 m, repeating) round the box, advanced
    // exactly once a frame in Fourier space (fftWGSL, propWGSL of hybrid.js), so the box's waves run out
    // over the lake as rings. Inside the box it copies the particles' bulk surface; water landing outside
    // the box dents it; the shore takes its waves in; far from the box it is eased back to still water.
    const fftWGSL = /* wgsl */`
      struct FP { N: u32, S: u32, dir: u32, pad: u32, sgn: f32, scale: f32, a: f32, b: f32 };
      @group(0) @binding(0) var<uniform> P: FP;
      @group(0) @binding(1) var<storage, read> src: array<vec4f>;
      @group(0) @binding(2) var<storage, read_write> dst: array<vec4f>;
      @compute @workgroup_size(8, 8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= P.N || id.y >= P.N) { return; }
        let i = select(id.y, id.x, P.dir == 0u);
        let hs = P.S / 2u;
        let ev = (i / P.S) * hs + (i % hs); let od = ev + P.N / 2u;
        var ie = id.y * P.N + ev; var io = id.y * P.N + od;
        if (P.dir == 1u) { ie = ev * P.N + id.x; io = od * P.N + id.x; }
        // two complex fields ride through the same transform: (eta, eta_t) in xy and, on the way
        // back, the water's horizontal velocity in zw
        let e = src[ie]; let q = src[io];
        let ang = P.sgn * 6.283185307179586 * f32(i % P.S) / f32(P.S);
        let w = vec2f(cos(ang), sin(ang));
        let r = e.xy + vec2f(w.x * q.x - w.y * q.y, w.x * q.y + w.y * q.x);
        let r2 = e.zw + vec2f(w.x * q.z - w.y * q.w, w.x * q.w + w.y * q.z);
        dst[id.y * P.N + id.x] = vec4f(r * P.scale, r2 * P.scale);
      }
    `;
    // (round 3) The same transform, a whole line at a time: one workgroup holds a row (dir 0) or a column (dir 1) of the
    // sheet in its own memory and runs every stage of it there, so a transform is two passes over the sheet, not
    // eighteen. Thread t makes the two outputs of one butterfly: at stage S its inputs are t and t + N/2 (the
    // pass above, ev and od, for i = (t / hs) S + t % hs and i + hs) and its outputs i and i + hs.
    const fftLineWGSL = /* wgsl */`
      struct FP { N: u32, S: u32, dir: u32, pad: u32, sgn: f32, scale: f32, a: f32, b: f32 };
      @group(0) @binding(0) var<uniform> P: FP;
      @group(0) @binding(1) var<storage, read> src: array<vec4f>;
      @group(0) @binding(2) var<storage, read_write> dst: array<vec4f>;
      var<workgroup> line: array<vec4f, ${NH}>;
      fn cm(w: vec2f, q: vec2f) -> vec2f { return vec2f(w.x * q.x - w.y * q.y, w.x * q.y + w.y * q.x); }
      @compute @workgroup_size(${NH / 2})
      fn main(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
        let N = ${NH}u; let t = lid.x; let k = wid.x;
        let a0 = select(k * N + t, t * N + k, P.dir == 1u);
        let a1 = select(k * N + t + N / 2u, (t + N / 2u) * N + k, P.dir == 1u);
        line[t] = src[a0]; line[t + N / 2u] = src[a1];
        workgroupBarrier();
        for (var S = 2u; S <= N; S = S * 2u) {
          let hs = S / 2u;
          let e = line[t]; let q = line[t + N / 2u];
          let m = t % hs; let i = (t / hs) * S + m;
          let ang = P.sgn * 6.283185307179586 * f32(m) / f32(S);
          let w = vec2f(cos(ang), sin(ang));
          let wq = vec4f(cm(w, q.xy), cm(w, q.zw));
          workgroupBarrier();
          line[i] = e + wq; line[i + hs] = e - wq;
          workgroupBarrier();
        }
        dst[a0] = line[t] * P.scale; dst[a1] = line[t + N / 2u] * P.scale;
      }
    `;
    // exact linear propagation of (eta, eta_t) in Fourier space: w^2 = g k tanh(k depth)
    const propWGSL = /* wgsl */`
      struct PP { N: u32, a: u32, b: u32, c: u32, p: vec4f };   // p: dt (s), dx (m), depth (m), viscosity
      @group(0) @binding(0) var<uniform> P: PP;
      @group(0) @binding(1) var<storage, read> src: array<vec4f>;
      @group(0) @binding(2) var<storage, read_write> dst: array<vec4f>;
      @compute @workgroup_size(8, 8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let N = P.N;
        if (id.x >= N || id.y >= N) { return; }
        let h = N / 2u;
        let mx = (N - id.x) % N; let my = (N - id.y) % N;
        let z = src[id.y * N + id.x].xy; let zm = src[my * N + mx].xy;
        let E = 0.5 * vec2f(z.x + zm.x, z.y - zm.y);
        let V = 0.5 * vec2f(z.y + zm.y, -(z.x - zm.x));
        let fx = f32(i32(id.x)) - select(0.0, f32(N), id.x > h);
        let fy = f32(i32(id.y)) - select(0.0, f32(N), id.y > h);
        let kg = sqrt(fx * fx + fy * fy);
        var E2 = vec2f(0.0); var V2 = vec2f(0.0); var W = vec2f(0.0);
        if (kg > 0.5 && id.x != h && id.y != h) {
          let k = kg * 6.283185307179586 / (f32(N) * P.p.y);
          let w = sqrt(9.81 * k * tanh(min(k * P.p.z, 20.0)));
          let dt = P.p.x; let c = cos(w * dt); let s = sin(w * dt);
          let r = kg / (0.5 * f32(N));
          let r2 = (r / 0.9) * (r / 0.9); let r8 = r2 * r2 * r2 * r2;
          let damp = exp(-P.p.w * k * k * dt - r8 * r8 * r8);
          E2 = (E * c + V * (s / w)) * damp;
          V2 = (V * c - E * (w * s)) * damp;
          // the horizontal flow, averaged over the depth, that goes with these waves: U = i k eta_t / (k^2 depth)
          let kx = fx * 6.283185307179586 / (f32(N) * P.p.y); let kz = fy * 6.283185307179586 / (f32(N) * P.p.y);
          var ph = V2 / (k * k * P.p.z);
          // (only for waves shorter than the box, as at sea in hybrid.js: the box moves with him, and a slow rise or
          // fall of the whole box read as a flow is handed back to the rim and cancels the inflow it needs: NOTES.md)
          ph *= smoothstep(${f1(num('uhp0', 1))}, ${f1(num('uhp1', 2))}, k);
          W = vec2f(-kz * ph.x - kx * ph.y, kx * ph.x - kz * ph.y);
        } else if (kg <= 0.5) { E2 = E * 0.99; }
        dst[id.y * N + id.x] = vec4f(E2.x - V2.y, E2.y + V2.x, W);
      }
    `;
    // the new state of the sheet (applyWGSL of hybrid.js, the pool's side, without the foam, which is stage 4)
    const applyWGSL = /* wgsl */`
      struct AP { a: vec4f, b: vec4f, c: vec4f, d: vec4f, e: vec4f };
      // a: sheet min x, z, NH, cell | b: box min x, z, L, rim | c: seconds, level, G, copy on (0..1)
      // d: height one landed particle adds, solver origin x, z (world), box cell | e: box centre x, z, easing from, to (m)
      @group(0) @binding(0) var<uniform> P: AP;
      @group(0) @binding(1) var<storage, read> zin: array<vec4f>;
      @group(0) @binding(2) var<storage, read_write> hf: array<vec4f>;
      @group(0) @binding(3) var<storage, read> colH: array<vec4f>;
      @group(0) @binding(4) var<storage, read_write> deposit: array<atomic<i32>>;
      @group(0) @binding(5) var<storage, read_write> vel: array<vec4f>;      // xy: flow under the sheet (m/s)
      @group(0) @binding(6) var heightTex: texture_2d<f32>;
      @group(0) @binding(7) var<storage, read> colVel: array<vec4f>;      // per box column: surface flow, churn (1/s)
      @group(0) @binding(8) var<uniform> FM: vec4f;                       // foam: keep time (s), churn from, full at (1/s), build rate (1/s)
      @group(0) @binding(9) var<storage, read> hfPrev: array<vec4f>;      // the sheet as it was before this pass (for carrying the foam)
      fn wrapi(a: i32, n: i32) -> i32 { let r = a % n; return select(r, r + n, r < 0); }
      fn prevFoam(I: i32, K: i32) -> f32 { let n = i32(P.a.z); return hfPrev[u32(wrapi(K, n) * n + wrapi(I, n))].z; }
      fn colAt(I: i32, K: i32) -> vec4f { let Gc = i32(P.c.z); return colH[u32(wrapi(K, Gc) * Gc + wrapi(I, Gc))]; }
      // not a number, or infinite (tested on the bits: the compiler may assume floats are always numbers)
      fn fBad(x: f32) -> bool { return (bitcast<u32>(x) & 0x7f800000u) == 0x7f800000u; }
      // the height of the land (the meadow's hAt)
      fn bedAt(p: vec2f) -> f32 {
        let g = (p - ${f1(HM_MIN)}) / ${f1(HM_CELL)} - 0.5;
        let fl = floor(g); let f = g - fl; let i = vec2i(fl); let mx = vec2i(${HM_N - 1});
        let a = textureLoad(heightTex, clamp(i, vec2i(0), mx), 0).x;
        let b = textureLoad(heightTex, clamp(i + vec2i(1, 0), vec2i(0), mx), 0).x;
        let c = textureLoad(heightTex, clamp(i + vec2i(0, 1), vec2i(0), mx), 0).x;
        let d = textureLoad(heightTex, clamp(i + vec2i(1, 1), vec2i(0), mx), 0).x;
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }
      @compute @workgroup_size(8, 8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let NH = u32(P.a.z);
        if (id.x >= NH || id.y >= NH) { return; }
        let i = id.y * NH + id.x;
        let z = zin[i]; let old = hf[i];
        var eta = z.x; var v = z.y;
        // water landing outside the box: a dent, and rings from it
        let dv = atomicExchange(&deposit[i], 0);
        eta += f32(dv & 0xFFFF) / 8.0 * P.d.x;
        let dx = P.a.w;
        let pos = P.a.xy + (vec2f(id.xy) + 0.5) * dx;
        // the copy of this point nearest the box (the sheet repeats)
        var rel = pos - P.b.xy; let Lw = P.b.z; let Ar = f32(NH) * dx;
        rel -= Ar * floor((rel - 0.5 * Lw + 0.5 * Ar) / Ar);
        let wp = P.b.xy + rel;
        // inside the core of the box the sheet copies the particles' bulk surface (relative to the box's own level)
        let dE = min(min(min(rel.x, Lw - rel.x), min(rel.y, Lw - rel.y)), 0.5 * Lw - length(rel - vec2f(0.5 * Lw)));
        let m = smoothstep(P.b.w * 0.8, P.b.w * 2.0, dE) * P.c.w;
        // foam on the water (z): it fades, and is made where drops land and where the box's water is churned
        let landed = f32(dv & 0xFFFF) / 8.0;
        // the foam is carried by the water (the box's surface flow inside it, the sheet's flow outside) and spreads
        // a little, so churn laid along a thin line opens into a band and rafts instead of staying a chalk line
        let Gc0 = i32(P.c.z);
        let cv = colVel[u32(wrapi(i32(floor(wp.y / P.d.w)), Gc0) * Gc0 + wrapi(i32(floor(wp.x / P.d.w)), Gc0))];
        let fl = mix(clamp(z.zw, vec2f(-1.0), vec2f(1.0)), clamp(cv.xy, vec2f(-1.5), vec2f(1.5)), m);
        let sp = vec2f(id.xy) - fl * P.c.x / dx;
        let s0 = floor(sp); let sf = sp - s0; let si = vec2i(s0);
        var fo = mix(mix(prevFoam(si.x, si.y), prevFoam(si.x + 1, si.y), sf.x), mix(prevFoam(si.x, si.y + 1), prevFoam(si.x + 1, si.y + 1), sf.x), sf.y);
        let ix = i32(id.x); let iy = i32(id.y);
        let nb = 0.25 * (prevFoam(ix + 1, iy) + prevFoam(ix - 1, iy) + prevFoam(ix, iy + 1) + prevFoam(ix, iy - 1));
        fo = mix(fo, nb, clamp(4.0 * FD * P.c.x / (dx * dx), 0.0, 0.5));
        var foam = fo * exp(-P.c.x / FM.x) + f32((dv >> 16u) & 0xFFFF) * 0.06 + landed * 0.03;
        if (m > 0.0) {
          foam += m * smoothstep(FM.y, FM.z, cv.z) * FM.w * P.c.x;
        }
        if (m > 0.0) {
          let I = i32(floor(wp.x / P.d.w)); let K = i32(floor(wp.y / P.d.w));
          var hs = 0.0;
          for (var a = -2; a <= 2; a++) { for (var b = -2; b <= 2; b++) {
            hs += (3.0 - abs(f32(a))) * (3.0 - abs(f32(b))) / 81.0 * colAt(I + a, K + b).x;
          } }
          let ed = clamp(hs - P.c.y, -0.9 * P.c.y, 0.4);
          let vd = clamp((ed - old.x) / max(P.c.x, 1e-4), -2.5, 2.5);
          eta = mix(eta, ed, m); v = mix(v, vd, m);
        }
        // far from the box the sheet is eased back to still water: it repeats, and he moves on
        let far = smoothstep(P.e.z, P.e.w, length(wp - P.e.xy)) * (1.0 - exp(-P.c.x / 0.35));
        // the shore takes the waves in: none over dry land, and they die away over the last 10 cm of depth
        let dep = ${f1(YW)} - bedAt(wp + P.d.yz);
        let wet = smoothstep(0.0, 0.10, dep);
        // A wave taller than a fifth of the water's depth breaks. The sheet's waves are exact and never would: what a
        // run through the shallows hands it (a trough and a ridge 10 cm tall in water 30 cm deep) would travel on as
        // a boat's wake for a dozen metres. Outside the part copied from the box, what stands beyond that limit is
        // taken off over a third of a second (the box's own surface is never touched).
        {
          let lim = ${f1(num('wbrk', 0.2))} * clamp(dep, 0.03, P.c.y);
          let ex = max(abs(eta) - lim, 0.0) * (1.0 - m);
          if (ex > 0.0) { let kb = 1.0 - exp(-P.c.x / 0.33); eta -= sign(eta) * ex * kb; v *= 1.0 - kb * ex / (ex + lim); }
        }
        let k = (1.0 - far) * wet;
        var etaN = clamp(eta, -0.9 * P.c.y, 0.6) * k;
        var vN = clamp(v, -6.0, 6.0) * k;
        var u = clamp(z.zw, vec2f(-4.0), vec2f(4.0)) * k;
        if (fBad(etaN + vN + u.x + u.y)) { etaN = 0.0; vN = 0.0; u = vec2f(0.0); }      // (one bad value would spread over the whole sheet)
        // w: slow running average of the height (about a second): the rim follows the waves but not this
        let avgN = mix(old.w, etaN, 1.0 - exp(-P.c.x / 1.0));
        var foamN = clamp(foam, 0.0, 2.0) * k;
        if (fBad(foamN)) { foamN = 0.0; }
        hf[i] = vec4f(etaN, vN, foamN, avgN);
        vel[i] = vec4f(u, min(landed, 8.0) * k, 0.0);      // z: how much water landed here this frame (eighths of a particle are 1/8)
      }
    `;
    // ---- layouts, pipelines, bind groups (all made now, so waking costs nothing)
    const VC = GPUShaderStage.COMPUTE;
    const eU = (b, dyn = false) => ({ binding: b, visibility: VC, buffer: { type: 'uniform', hasDynamicOffset: dyn } });
    const eS = (b, ro = true) => ({ binding: b, visibility: VC, buffer: { type: ro ? 'read-only-storage' : 'storage' } });
    const bgl = (entries) => device.createBindGroupLayout({ entries });
    const cpipe = (layout, code, label) => device.createComputePipeline({
      label, layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module: shader(code, label), entryPoint: 'main' } });
    const bgw = (layout, res) => device.createBindGroup({ layout, entries: res.map((r, i) => ({ binding: i, resource: r })) });
    const bf = (b, size) => (size ? { buffer: b, size } : { buffer: b });
    const lP2G = bgl([eU(0, true), eS(1), eS(2, false)]);
    const eT = (b) => ({ binding: b, visibility: VC, texture: { sampleType: 'unfilterable-float' } });      // (the meadow's height map: the bed)
    const bedView = heightTex.createView();
    const lGrid = bgl([eU(0, true), eS(1), eS(2, false), eS(3, false), eS(4), eS(5), eT(6)]);
    const lDiv = bgl([eU(0, true), eS(1), eS(2), eS(3, false)]);
    const lSor = bgl([eU(0, true), eS(1, false), eS(2), eU(3)]);
    const lGrad = bgl([eU(0, true), eS(1, false), eS(2)]);
    const lG2P = bgl([eU(0, true), eS(1, false), eS(2), eS(3), eS(4, false), eS(5, false), eS(6, false), eS(7), eT(8)]);
    const lResv = bgl([eU(0, true), eS(1), eS(2), eS(3, false), eS(4, false), eS(5, false), eS(6, false), eT(7)]);
    const lReinit = bgl([eU(0, true), eS(1, false), eS(2, false), eS(3, false), eT(4)]);
    const lCol = bgl([eU(0, true), eS(1), eS(2, false), eS(3, false), eT(4)]);
    const lColED = bgl([eU(0, true), eS(1), eS(2, false)]);
    const pP2GT = cpipe(lP2G, p2gTileWGSL, 'w-p2g-tile');
    const pP2G = cpipe(lP2G, p2gWGSL, 'w-p2g'), pGrid = cpipe(lGrid, gridWGSL, 'w-grid'), pDiv = cpipe(lDiv, divWGSL, 'w-divergence');
    const pSor = cpipe(lSor, sorWGSL, 'w-sor'), pGrad = cpipe(lGrad, gradWGSL, 'w-gradient'), pG2P = cpipe(lG2P, g2pWGSL, 'w-g2p');
    const pResv = cpipe(lResv, resvWGSL, 'w-reservoir'), pReinit = cpipe(lReinit, reinitWGSL, 'w-reinit');
    const pCol = cpipe(lCol, colWGSL, 'w-column'), pColE = cpipe(lColED, colErodeWGSL, 'w-column-erode'), pColD = cpipe(lColED, colDilateWGSL, 'w-column-dilate');
    const simU = bf(simUBO, SIMBYTES);
    const bgP2G = bgw(lP2G, [simU, bf(particleBuf), bf(gridBuf)]);
    const bgGrid = bgw(lGrid, [simU, bf(gridBuf), bf(gridVBuf), bf(presBuf), bf(hfBuf), bf(hfVelBuf), bedView]);
    const bgDiv = bgw(lDiv, [simU, bf(gridVBuf), bf(presBuf), bf(rhsBuf)]);
    const colU = [0, 1].map((c) => { const b = device.createBuffer({ size: 16, usage: BUw.UNIFORM | BUw.COPY_DST }); device.queue.writeBuffer(b, 0, new Float32Array([c, OMEGA, 0, 0])); return b; });
    const bgSor = colU.map((b) => bgw(lSor, [simU, bf(presBuf), bf(rhsBuf), bf(b)]));
    // (round 3) The pressure sweeps only where there is water. The box is cut into bricks of 4 x 4 x 4 cells; after the
    // grid pass a pass lists the bricks that hold a cell of water (below the pressure solve's top row), and each sweep
    // runs one workgroup a brick, one thread for each cell of the colour it updates. Air, sand and the solid floor,
    // most of the box, are not visited; the water's cells get the same sweeps as before, so the solve is the same.
    const BKX = G / 4, BKY = YCUT / 4, NBRK = BKX * BKY * (G / 4);
    const brickArgs = device.createBuffer({ size: 16, usage: BUw.STORAGE | BUw.INDIRECT | BUw.COPY_DST | BUw.COPY_SRC });
    device.queue.writeBuffer(brickArgs, 0, new Uint32Array([0, 1, 1, 0]));
    const brickBuf = storage(NBRK * 4);
    const brickScanWGSL = /* wgsl */`
      @group(0) @binding(0) var<storage, read> P: array<vec4f>;
      @group(0) @binding(1) var<storage, read_write> args: array<atomic<u32>, 4>;
      @group(0) @binding(2) var<storage, read_write> bricks: array<u32>;
      var<workgroup> wet: atomic<u32>;
      @compute @workgroup_size(4, 4, 4)
      fn main(@builtin(local_invocation_index) li: u32, @builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) wid: vec3u) {
        let i = (id.z * ${Gy}u + id.y) * ${G}u + id.x;
        if (P[i].z == 1.0) { atomicOr(&wet, 1u); }
        workgroupBarrier();
        if (li == 0u && atomicLoad(&wet) != 0u) {
          let k = atomicAdd(&args[0], 1u);
          bricks[k] = (wid.z * ${BKY}u + wid.y) * ${BKX}u + wid.x;
        }
      }
    `;
    // (the sweep of sorWGSL, its cell found from the brick list: the brick's 32 cells of this colour)
    const sorBrickWGSL = sorWGSL
      .replace('@group(0) @binding(3) var<uniform> C: Col;', '@group(0) @binding(3) var<uniform> C: Col;\n      @group(0) @binding(4) var<storage, read> bricks: array<u32>;')
      .replace('@compute @workgroup_size(4, 4, 4)\n      fn main(@builtin(global_invocation_id) id: vec3u) {\n        let x = i32(id.x); let y = i32(id.y); let z = i32(id.z);',
        `@compute @workgroup_size(32)
      fn main(@builtin(local_invocation_index) t: u32, @builtin(workgroup_id) wid: vec3u) {
        let b = bricks[wid.x];
        let lz = i32(t / 8u); let ly = i32((t / 2u) % 4u);
        let lx = 2 * i32(t % 2u) + ((ly + lz + i32(C.c.x)) & 1);
        let x = 4 * i32(b % ${BKX}u) + lx; let y = 4 * i32((b / ${BKX}u) % ${BKY}u) + ly; let z = 4 * i32(b / ${BKX * BKY}u) + lz;`);
    if (sorBrickWGSL === sorWGSL || !sorBrickWGSL.includes('bricks[wid.x]') || !sorBrickWGSL.includes('binding(4)')) throw new Error('sorBrickWGSL: the sweep\'s text has changed');
    // (and the grid is cleared for the next step by a pass of its own inside the solver's compute pass, which also sets
    // the brick count back to nothing: a clear outside the pass would end it, and every pass boundary costs a wait)
    const zeroWGSL = /* wgsl */`
      @group(0) @binding(0) var<storage, read_write> grid: array<vec4i>;
      @group(0) @binding(1) var<storage, read_write> args: array<u32, 4>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x == 0u) { args[0] = 0u; }
        if (id.x < ${NCELL}u) { grid[id.x] = vec4i(0); }
      }
    `;
    const lZero = bgl([eS(0, false), eS(1, false)]);
    const pZero = cpipe(lZero, zeroWGSL, 'w-zero');
    const bgZero = bgw(lZero, [bf(gridBuf), bf(brickArgs)]);
    const lBrickScan = bgl([eS(0), eS(1, false), eS(2, false)]);
    const lSorB = bgl([eU(0, true), eS(1, false), eS(2), eU(3), eS(4)]);
    const pBrickScan = cpipe(lBrickScan, brickScanWGSL, 'w-brick-scan'), pSorB = cpipe(lSorB, sorBrickWGSL, 'w-sor-bricks');
    const bgBrickScan = bgw(lBrickScan, [bf(presBuf), bf(brickArgs), bf(brickBuf)]);
    const bgSorB = colU.map((b) => bgw(lSorB, [simU, bf(presBuf), bf(rhsBuf), bf(b), bf(brickBuf)]));
    const bgGrad = bgw(lGrad, [simU, bf(gridVBuf), bf(presBuf)]);
    const bgG2P = bgw(lG2P, [simU, bf(particleBuf), bf(gridVBuf), bf(hfBuf), bf(depositBuf), bf(ownerBuf), bf(ctrBuf), bf(ctlBuf), bedView]);
    const bgResv = bgw(lResv, [simU, bf(gridVBuf), bf(hfBuf), bf(particleBuf), bf(ownerBuf), bf(ctrBuf), bf(ctlBuf), bedView]);
    const bgReinit = bgw(lReinit, [simU, bf(particleBuf), bf(ownerBuf), bf(ctrBuf), bedView]);
    const bgCol = bgw(lCol, [simU, bf(gridVBuf), bf(colBuf), bf(colVelBuf), bedView]);
    const bgColE = bgw(lColED, [simU, bf(colBuf), bf(colTmp)]), bgColD = bgw(lColED, [simU, bf(colTmp), bf(colBuf)]);
    // the sheet: forward transform, propagation, inverse transform, apply
    const fftBufs = [storage(NH * NH * 16), storage(NH * NH * 16)];
    const lFFT = bgl([eU(0), eS(1), eS(2, false)]);
    const pFFT = cpipe(lFFT, fftWGSL, 'w-fft'), pProp = cpipe(lFFT, propWGSL, 'w-propagate');
    const LG = Math.round(Math.log2(NH));
    const pFFTL = cpipe(lFFT, fftLineWGSL, 'w-fft-line');
    function fftChain(first, sgn, scale, byLine) {
      const passes = []; let src = first, k = 0;
      if (byLine) {
        for (let dir = 0; dir < 2; dir++) {
          const dst = src === fftBufs[0] ? fftBufs[1] : fftBufs[0];
          const ub = device.createBuffer({ size: 32, usage: BUw.UNIFORM | BUw.COPY_DST });
          const data = new ArrayBuffer(32);
          new Uint32Array(data, 0, 4).set([NH, 0, dir, 0]);
          new Float32Array(data, 16, 4).set([sgn, dir === 1 ? scale : 1, 0, 0]);
          device.queue.writeBuffer(ub, 0, data);
          passes.push(bgw(lFFT, [bf(ub), bf(src), bf(dst)]));
          src = dst;
        }
        return { passes, out: src };
      }
      for (let dir = 0; dir < 2; dir++) for (let S = 2; S <= NH; S *= 2) {
        k++;
        const dst = src === fftBufs[0] ? fftBufs[1] : fftBufs[0];
        const ub = device.createBuffer({ size: 32, usage: BUw.UNIFORM | BUw.COPY_DST });
        const data = new ArrayBuffer(32);
        new Uint32Array(data, 0, 4).set([NH, S, dir, 0]);
        new Float32Array(data, 16, 4).set([sgn, k === 2 * LG ? scale : 1, 0, 0]);
        device.queue.writeBuffer(ub, 0, data);
        passes.push(bgw(lFFT, [bf(ub), bf(src), bf(dst)]));
        src = dst;
      }
      return { passes, out: src };
    }
    const propUBO = device.createBuffer({ size: 32, usage: BUw.UNIFORM | BUw.COPY_DST });
    const fwd = fftChain(hfBuf, -1, 1), fwdL = fftChain(hfBuf, -1, 1, true);
    const propOut = fwd.out === fftBufs[0] ? fftBufs[1] : fftBufs[0];
    const bgProp = bgw(lFFT, [bf(propUBO), bf(fwd.out), bf(propOut)]);
    const inv = fftChain(propOut, 1, 1 / (NH * NH)), invL = fftChain(propOut, 1, 1 / (NH * NH), true);
    if (fwdL.out !== fwd.out || invL.out !== inv.out) throw new Error('fftChain: the two transforms end in different buffers');
    const lApply = bgl([eU(0), eS(1), eS(2, false), eS(3), eS(4, false), eS(5, false), { binding: 6, visibility: VC, texture: { sampleType: 'unfilterable-float' } }, eS(7), eU(8), eS(9)]);
    // (how fast the foam spreads, m^2/s; ?wfoamd=)
    const pApply = cpipe(lApply, applyWGSL.replace(/FD/g, num('wfoamd', 0.003).toFixed(5)), 'w-sheet-apply');
    const hfPrevBuf = storage(NH * NH * 16);
    const applyUBO = device.createBuffer({ size: 80, usage: BUw.UNIFORM | BUw.COPY_DST });
    const applyF = new Float32Array(20);
    // (foam: keep time, churn from and full at (1/s), build rate; hybrid.js FOAMGEN, pool side; ?wfoam=)
    const FOAMG = (params.get('wfoam') || '2.5,8,25,2.0').split(',').map(Number);
    const foamUBO = device.createBuffer({ size: 16, usage: BUw.UNIFORM | BUw.COPY_DST });
    device.queue.writeBuffer(foamUBO, 0, new Float32Array(FOAMG));
    const bgApply = bgw(lApply, [bf(applyUBO), bf(inv.out), bf(hfBuf), bf(colBuf), bf(depositBuf), bf(hfVelBuf), heightTex.createView(), bf(colVelBuf), bf(foamUBO), bf(hfPrevBuf)]);
    const SHEET_EASE = [4.5, 7.5];             // the sheet is eased back to still water between these distances from the box (m)
    const TAIL = 12;                           // seconds the sheet runs on after the box sleeps, so its rings die away
    const NBK = NCELL + 1, NBL = Math.ceil(NBK / 64), NSU = Math.ceil(NBL / 64);
    const SORT_EVERY = num('wsort', 30);
    const sCnt = storage(NBK * 4), sCur = storage(NBK * 4), sOff = storage(NBK * 4);
    const sBsum = storage(NBL * 4), sBoff = storage(NBL * 4), sSsum = storage(NSU * 4), sSoff = storage(NSU * 4);
    const particleB = storage(NT * PSTRIDE * 4), ownerB = storage(NT * 4);
    const lSortCount = bgl([eU(0, true), eS(1), eS(2, false), eS(3, false)]);
    const lSort2 = bgl([eS(0), eS(1, false)]);
    const lSort3 = bgl([eS(0), eS(1), eS(2, false)]);
    const lSortScatter = bgl([eU(0, true), eS(1), eS(2, false), eS(3), eS(4, false), eS(5, false), eS(6, false)]);
    const pSortCount = cpipe(lSortCount, sortCountWGSL, 'w-sort-count'), pSortSum = cpipe(lSort2, sortSumWGSL, 'w-sort-sum');
    const pSortPre = cpipe(lSort2, sortPreWGSL, 'w-sort-prefix'), pSortOff = cpipe(lSort3, sortOffWGSL, 'w-sort-offsets');
    const pSortScatter = cpipe(lSortScatter, sortScatterWGSL, 'w-sort-scatter');
    const bgSortCount = bgw(lSortCount, [simU, bf(particleBuf), bf(ownerBuf), bf(sCnt)]);
    const bgSortSumA = bgw(lSort2, [bf(sCnt), bf(sBsum)]), bgSortSumB = bgw(lSort2, [bf(sBsum), bf(sSsum)]);
    const bgSortPre = bgw(lSort2, [bf(sSsum), bf(sSoff)]);
    const bgSortOffA = bgw(lSort3, [bf(sBsum), bf(sSoff), bf(sBoff)]), bgSortOffB = bgw(lSort3, [bf(sCnt), bf(sBoff), bf(sOff)]);
    const bgSortScatter = bgw(lSortScatter, [simU, bf(particleBuf), bf(ownerBuf), bf(sOff), bf(sCur), bf(particleB), bf(ownerB)]);
    function encodeSort(enc, slotOff) {
      enc.clearBuffer(sCnt); enc.clearBuffer(sCur);
      const p = cpass(enc, 'sort');
      p.setPipeline(pSortCount); p.setBindGroup(0, bgSortCount, [slotOff]); p.dispatchWorkgroups(Math.ceil(NT / 64));
      p.setPipeline(pSortSum); p.setBindGroup(0, bgSortSumA); p.dispatchWorkgroups(Math.ceil(NBL / 64));
      p.setBindGroup(0, bgSortSumB); p.dispatchWorkgroups(Math.ceil(NSU / 64));
      p.setPipeline(pSortPre); p.setBindGroup(0, bgSortPre); p.dispatchWorkgroups(1);
      p.setPipeline(pSortOff); p.setBindGroup(0, bgSortOffA); p.dispatchWorkgroups(Math.ceil(NBL / 64));
      p.setBindGroup(0, bgSortOffB); p.dispatchWorkgroups(Math.ceil(NBK / 64));
      p.setPipeline(pSortScatter); p.setBindGroup(0, bgSortScatter, [slotOff]); p.dispatchWorkgroups(Math.ceil(NT / 64));
      p.end();
      enc.copyBufferToBuffer(particleB, 0, particleBuf, 0, NT * PSTRIDE * 4);
      enc.copyBufferToBuffer(ownerB, 0, ownerBuf, 0, NT * 4);
    }

    // ---- drawing (stage 1: rough). Water standing above the still surface, and all water in the air,
    // as small lit balls in the main pass, before the lake's sheet, so what is under the surface is
    // seen through it. The rim is hidden: there the box only hands water to and from the sheet.
    const LWD = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ] });
    const wdUBO = device.createBuffer({ size: 64, usage: BUw.UNIFORM | BUw.COPY_DST });
    const wdF = new Float32Array(16);
    const bgWD = bgOf(LWD, [wdUBO, particleBuf]);
    const dotsWGSL = /* wgsl */`
      ${G0}
      ${SCENE}
      struct Particle { pos: vec3f, kind: f32, vel: vec3f, aux: f32, C: mat3x3f };
      struct WD { o: vec4f, win: vec4f, k: vec4f, k2: vec4f };   // origin x, floor y, origin z, level | box min x, z, size, rim | dx, ball radius, -, - | -
      @group(2) @binding(0) var<uniform> R: WD;
      @group(2) @binding(1) var<storage, read> particles: array<Particle>;
      struct DV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) wp: vec3f, @location(2) fast: f32 };
      @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> DV {
        var o: DV; o.pos = vec4f(2.0, 2.0, 2.0, 1.0); o.uv = vec2f(0.0); o.wp = vec3f(0.0); o.fast = 0.0;
        let p = particles[ii];
        if (p.kind > 1.5) { return o; }
        let above = p.pos.y - R.o.w;
        let rel = p.pos.xz - R.win.xy; let Lw = R.win.z;
        let dE = min(min(min(rel.x, Lw - rel.x), min(rel.y, Lw - rel.y)), 0.5 * Lw - length(rel - vec2f(0.5 * Lw)));
        // (balls grow in as the water rises above the still level, and shrink away over the rim)
        var r = R.k.y * pow(clamp(p.aux, 0.1, 1.0), 0.3333) * smoothstep(-0.004, 0.022, above) * select(smoothstep(R.win.w, 1.6 * R.win.w, dE), 1.0, p.kind > 0.5);
        if (R.k.z > 0.5) { r = R.k.y; }      // (test: every particle, the rim and the depths too)
        if (r < 1e-4) { return o; }
        let wp = p.pos + R.o.xyz;
        let c = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
        let q = wp + (U.camRight.xyz * c.x + U.camUp.xyz * c.y) * r;
        o.pos = U.viewProj * vec4f(q, 1.0);
        o.uv = c; o.wp = wp;
        o.fast = length(p.vel) * R.k.x / 0.01;
        return o;
      }
      @fragment fn fs(i: DV) -> @location(0) vec4f {
        let r2 = dot(i.uv, i.uv);
        if (r2 > 1.0) { discard; }
        let V = normalize(U.camPos.xyz - i.wp);
        let N = normalize(U.camRight.xyz * i.uv.x + U.camUp.xyz * i.uv.y + V * sqrt(1.0 - r2));
        let L = U.sunDir.xyz;
        let sh = cloudShade(i.wp) * shadowAt(i.wp);
        let F = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
        let Rf = reflect(-V, N);
        // (what it mirrors: sky above, and near the horizon the dark wooded hills round the lake, as the lake does,
        // not the pale horizon sky, which made heaped water read as grey slabs)
        let hill = vec3f(0.030, 0.070, 0.035) * (sunLight() * 0.45 * cloudShade(i.wp) + U.ambCol.rgb * 0.5);
        let lakeC = vec3f(0.010, 0.050, 0.055) * (U.ambCol.rgb * 0.8 + sunLight() * 0.5 * sh);
        let refl = select(mix(hill, skyAt(vec3f(Rf.x, max(Rf.y, 0.02), Rf.z), 0.35), smoothstep(0.03, 0.30, Rf.y)), lakeC, Rf.y < 0.0);
        // clear water: what it lets through is the lake's own dark green-brown; light comes through thin water from behind
        let body = vec3f(0.020, 0.075, 0.072) * (U.ambCol.rgb * 0.9 + sunLight() * 0.7 * sh * (0.4 + 0.6 * max(dot(N, L), 0.0)));
        let back = sunLight() * sh * vec3f(0.10, 0.20, 0.16) * pow(max(dot(-V, L), 0.0), 6.0);
        var c = refl * F + (body + back) * (1.0 - F);
        c += sunLight() * sh * pow(max(dot(Rf, L), 0.0), 300.0) * 6.0;
        // fast water is churned with air: paler
        c = mix(c, (U.ambCol.rgb * 0.55 + sunLight() * sh * 0.45 * max(dot(N, L), 0.2)) * 0.85, 0.35 * smoothstep(1.2, 3.5, i.fast));
        return vec4f(applyAir(c, i.wp), 1.0);
      }
    `;
    const pDots = renderPipe({ label: 'w-dots', code: dotsWGSL, layout: mkLayout(L0, LScene, LWD), targets: [{ format: HDR }], topology: 'triangle-strip' });

    // ---- the look (stage 3): the water standing proud of the lake, and the water in the air, drawn as
    // hybrid.js draws its pool's splash. Each frame: the particles worth drawing are listed (cull); each
    // gets a shape from its neighbours, a flat disc in a sheet, a ball on its own, with holes, beads and
    // drops where a sheet tears (shape); they are ray-cast into a half-size depth layer and a thickness
    // layer; the depth is smoothed and normals made from it. Then, in the main pass just after the lake,
    // one full-screen pass shades that surface in the meadow's light and lays it over the picture,
    // depth-tested against the scene (so his legs stand in front of or behind it), faded out where it
    // sinks into the lake's own surface, which carries the bulk of the water (the sheet). Glassy where
    // thin, so what is behind shows through a crown; dark green-brown like the lake where thick.
    const ANI = [1.35, 0.42, 0.85, 0.55];
    const TEAR = [0.0, -2.6, 9, 0.55, 1.2, 0.42, 4.0, 9.0, 0.45, 0.8, 0.25, 0.05, 0.17, 0.8];
    const SAT = [0.45, 0.38, 0.5, 0.5];
    // (round 3, track A) torn water is white: the speeds (m/s) over which a torn lump, hole, edge or finger turns white;
    // how white any water thrown very fast is, and over which speeds (URL waer=a,b,c,d,e)
    const WAER = (params.get('waer') || '0.8,2.2,0.8,2.0,4.5').split(',').map(Number);
    // A cloud of drops in daylight, and water torn full of air, are white: each drop scatters the sun and the sky.
    // whiteLit is that light: the sun's (by cloud and shadow, sh), scattered most towards the way it was going, so
    // strongest looking towards the sun (silver against it), weaker sideways and back; nl is how much a dense body
    // faces the sun (0.5 for a loose cloud); and the sky's light, greyed (many drops add up the sky's colour to blue
    // or mauve otherwise). Nothing glows: with no sun on it, it is the grey of the sky's light.
    const WHITEW = /* wgsl */`
      fn whiteLit(V: vec3f, sh: f32, nl: f32) -> vec3f {
        let L = U.sunDir.xyz;
        let mu = max(dot(-V, L), 0.0);
        let ph = ${f1(num('wwsun', 0.55))} * (0.35 + 0.65 * nl) + ${f1(num('wwfwd', 1.0))} * pow(mu, 6.0) + 0.5 * pow(mu, 40.0) + 0.12 * pow(max(dot(V, L), 0.0), 4.0);
        let sun = sunLight();
        let w = vec3f(0.30, 0.50, 0.20);
        return mix(vec3f(dot(U.ambCol.rgb, w)), U.ambCol.rgb, ${f1(num('wwtint', 0.08))}) * ${f1(num('wwsky', 0.5))} + mix(vec3f(dot(sun, w)), sun, 0.75) * (sh * ph);
      }
    `;
    const ANIS = 12;                           // sums per grid cell for the shape pass
    const VBITS = Math.max(16, Math.ceil(Math.log2(NT + 1)));
    const VMASK = ((2 ** VBITS) - 1) >>> 0;
    const RAD = 0.62 * dx;                     // a whole particle's drawn radius (m)
    const visBuf = storage(NT * 4), shapeBuf = storage(NT * 48), aniBuf = storage(NCELL * ANIS * 4);
    const argsBuf = device.createBuffer({ size: 16, usage: BUw.STORAGE | BUw.INDIRECT | BUw.COPY_DST | BUw.COPY_SRC });
    const ruBuf = device.createBuffer({ size: 208, usage: BUw.UNIFORM | BUw.COPY_DST });
    const ruF = new Float32Array(52);
    const RUW = /* wgsl */`
      struct RU {
        o: vec4f,      // solver origin: world x, floor y, world z; still level (m above the floor)
        win: vec4f,    // box min x, min z, size, rim width (solver frame)
        misc: vec4f,   // particle radius (m), cell, sheet cell, sheet cells a side
        res: vec4f,    // half-size layers w, h; screen w, h
        eye: vec4f,    // camera position; near plane
        s: vec4f,      // camera right; tan of half the field of view
        u: vec4f,      // camera up; aspect
        f: vec4f,      // camera forward; focal length in half-size pixels
        flt: vec4f,    // smoothing: width, range, step, most pixels (m, m, m, px)
        k: vec4f,      // how much it shows; wrinkles; how fast thin water darkens what is behind (1/m); test view
        k2: vec4f,     // water this high above the lake's surface (cells) begins to show, and shows fully; and from here to here it goes from part of the lake to glass in the air
        sc: vec4f,     // the part of the screen copied for looking through the water: least x, y and most x, y (0..1)
        k3: vec4f,     // how far the view is bent through it; how strong the sun's glint on it; how white torn water is; how fast it hides what is behind (1/m)
      };
      @group(0) @binding(0) var<uniform> R: RU;
      fn wrapi(a: i32, n: i32) -> i32 { let r = a % n; return select(r, r + n, r < 0); }
      // camera space: x right, y up, z towards the eye (as hybrid.js), and the projection (reversed depth, far at infinity)
      fn toView(w: vec3f) -> vec3f { let d = w - R.eye.xyz; return vec3f(dot(d, R.s.xyz), dot(d, R.u.xyz), -dot(d, R.f.xyz)); }
      fn proj(v: vec3f) -> vec4f { return vec4f(v.x / (R.s.w * R.u.w), v.y / R.s.w, R.eye.w, -v.z); }
      // the line of sight through a point of the screen (uv 0..1, y down), per unit of distance along the view
      fn rayAt(uv: vec2f) -> vec3f { let n = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0); return R.f.xyz + R.s.xyz * (n.x * R.s.w * R.u.w) + R.u.xyz * (n.y * R.s.w); }
    `;
    const PARTW = /* wgsl */`struct Particle { pos: vec3f, kind: f32, vel: vec3f, aux: f32, C: mat3x3f };
      struct Shape { c: vec3f, bound: f32, q0: vec3f, sz: f32, q1: vec3f, pad: f32 };`;
    // the particles worth drawing: water in the air, and water standing above the sheet (in the rim, only well above it)
    const cullWGSL = /* wgsl */`
      ${RUW}
      ${PARTW}
      @group(0) @binding(1) var<storage, read> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read> hfState: array<vec4f>;
      @group(0) @binding(3) var<storage, read_write> visIdx: array<u32>;
      @group(0) @binding(4) var<storage, read_write> args: array<atomic<u32>>;
      @group(0) @binding(5) var<storage, read_write> ani: array<atomic<i32>>;
      fn hfXZ(xz: vec2f) -> vec4f { let NH = i32(R.misc.w); let c = vec2i(floor(xz / R.misc.z)); return hfState[u32(wrapi(c.y, NH) * NH + wrapi(c.x, NH))]; }
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= arrayLength(&visIdx)) { return; }
        let p = particles[id.x];
        if (p.kind > 1.5) { return; }
        let dxg = R.misc.y;
        if (p.kind < 0.5) {
          let rel = p.pos.xz - R.win.xy;
          let dE = min(min(min(rel.x, R.win.z - rel.x), min(rel.y, R.win.z - rel.y)), 0.5 * R.win.z - length(rel - vec2f(0.5 * R.win.z)));
          let surf = R.o.w + hfXZ(p.pos.xz).x;
          if (p.pos.y <= surf + select(1.0, -0.6, dE > R.win.w) * dxg) { return; }
          // add this particle to the sums kept by the eight grid cells round it (see the shape pass)
          let g = vec3f(p.pos.x / dxg, p.pos.y / dxg + 2.0, p.pos.z / dxg) - 0.5;
          let i0 = vec3i(floor(g)); let f = g - vec3f(i0);
          let uL = select(0.0, fract(p.aux * 8.0) * 32.0 - 0.5, p.aux < 0.99);
          for (var k = 0u; k < 8u; k++) {
            let o = vec3i(i32(k & 1u), i32((k >> 1u) & 1u), i32((k >> 2u) & 1u));
            let c = i0 + o;
            if (c.y < 0 || c.y >= ${Gy}) { continue; }
            let wv = mix(1.0 - f, f, vec3f(o));
            let w = wv.x * wv.y * wv.z * p.aux * 65536.0;
            let r = f - vec3f(o);
            let b = ${ANIS}u * u32((wrapi(c.z, ${G}) * ${Gy} + c.y) * ${G} + wrapi(c.x, ${G}));
            atomicAdd(&ani[b], i32(w));
            if (p.aux < 0.99) { atomicAdd(&ani[b + 10u], i32(w * uL)); atomicAdd(&ani[b + 11u], i32(w)); }
            atomicAdd(&ani[b + 1u], i32(w * r.x)); atomicAdd(&ani[b + 2u], i32(w * r.y)); atomicAdd(&ani[b + 3u], i32(w * r.z));
            atomicAdd(&ani[b + 4u], i32(w * r.x * r.x)); atomicAdd(&ani[b + 5u], i32(w * r.y * r.y)); atomicAdd(&ani[b + 6u], i32(w * r.z * r.z));
            atomicAdd(&ani[b + 7u], i32(w * r.x * r.y)); atomicAdd(&ani[b + 8u], i32(w * r.x * r.z)); atomicAdd(&ani[b + 9u], i32(w * r.y * r.z));
          }
        }
        let v = toView(p.pos + R.o.xyz);
        let cl = proj(v);
        let m = cl.w + 2.0 * R.misc.x;
        if (cl.w < 0.02 || abs(cl.x) > m || abs(cl.y) > m) { return; }
        let k = atomicAdd(&args[1], 1u);
        visIdx[k] = id.x;
      }
    `;
    // each listed particle's shape (hybrid.js aniWGSL, pool side, with its tearing: holes, beads, fingers, lone drops)
    const shapeWGSL = /* wgsl */`
      ${RUW}
      ${PARTW}
      @group(0) @binding(1) var<storage, read> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read_write> visIdx: array<u32>;
      @group(0) @binding(3) var<storage, read> args: array<u32>;
      @group(0) @binding(4) var<storage, read> ani: array<i32>;
      @group(0) @binding(5) var<storage, read_write> shape: array<Shape>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= args[1]) { return; }
        let slot = visIdx[id.x] & ${VMASK}u;
        let p = particles[slot];
        let rs = pow(clamp(p.aux, 0.125, 1.0), 0.3333);
        let r = R.misc.x * rs;
        var jit = 1.0;
        if (p.aux < 0.99) { jit = 0.7 + 0.6 * fract(p.aux * 8.0) * 32.0; }
        var t = 0.0; var mu = vec3f(0.0);
        var cxx = vec3f(0.0); var cxy = vec3f(0.0);
        var comp = 0.0; var nz = 0.0; var nzW = 0.0;
        let dxg = R.misc.y;
        if (p.kind < 0.5) {
          let g = vec3f(p.pos.x / dxg, p.pos.y / dxg + 2.0, p.pos.z / dxg) - 0.5;
          let i0 = vec3i(floor(g)); let f = g - vec3f(i0);
          var s0 = 0.0; var s1 = vec3f(0.0); var sd = vec3f(0.0); var so = vec3f(0.0); var sn = 0.0; var sf = 0.0;
          for (var k = 0u; k < 8u; k++) {
            let o = vec3i(i32(k & 1u), i32((k >> 1u) & 1u), i32((k >> 2u) & 1u));
            let c = i0 + o;
            if (c.y < 0 || c.y >= ${Gy}) { continue; }
            let wv = mix(1.0 - f, f, vec3f(o));
            let w = wv.x * wv.y * wv.z;
            let b = ${ANIS}u * u32((wrapi(c.z, ${G}) * ${Gy} + c.y) * ${G} + wrapi(c.x, ${G}));
            let m0 = f32(ani[b]);
            let m1 = vec3f(f32(ani[b + 1u]), f32(ani[b + 2u]), f32(ani[b + 3u]));
            let md = vec3f(f32(ani[b + 4u]), f32(ani[b + 5u]), f32(ani[b + 6u]));
            let mo = vec3f(f32(ani[b + 7u]), f32(ani[b + 8u]), f32(ani[b + 9u]));
            let d = vec3f(o) - f;
            s0 += w * m0;
            s1 += w * (m1 + m0 * d);
            sd += w * (md + 2.0 * m1 * d + m0 * d * d);
            so += w * (mo + vec3f(m1.x * d.y + m1.y * d.x, m1.x * d.z + m1.z * d.x, m1.y * d.z + m1.z * d.y) + m0 * vec3f(d.x * d.y, d.x * d.z, d.y * d.z));
            sn += w * f32(ani[b + 10u]); sf += w * f32(ani[b + 11u]);
          }
          if (s0 > 1.0) {
            mu = s1 / s0;
            cxx = sd / s0 - mu * mu;
            cxy = so / s0 - vec3f(mu.x * mu.y, mu.x * mu.z, mu.y * mu.z);
            comp = s0 / (65536.0 * p.aux);
            t = smoothstep(0.7, 2.0, comp);
            if (sf > 1.0) { nz = (sn / sf) * sqrt(12.0 * sf / (65536.0 * p.aux)); }
          }
          // the tearing noise over the 27 cells round it, so that neighbours agree and holes open over whole patches
          let cN = vec3i(round(g));
          var bn = 0.0; var b0 = 0.0;
          for (var k = 0; k < 27; k++) {
            let c = cN + vec3i(k % 3 - 1, (k / 3) % 3 - 1, k / 9 - 1);
            if (c.y < 0 || c.y >= ${Gy}) { continue; }
            let b = ${ANIS}u * u32((wrapi(c.z, ${G}) * ${Gy} + c.y) * ${G} + wrapi(c.x, ${G}));
            b0 += f32(ani[b + 11u]); bn += f32(ani[b + 10u]);
          }
          let own = p.aux * 65536.0;
          if (p.aux < 0.99) { b0 -= own; bn -= own * (fract(p.aux * 8.0) * 32.0 - 0.5); }
          if (b0 > 0.5 * own) { nzW = (bn / b0) * sqrt(12.0 * b0 / own); }
        }
        let C = mat3x3f(vec3f(cxx.x, cxy.x, cxy.y), vec3f(cxy.x, cxx.y, cxy.z), vec3f(cxy.y, cxy.z, cxx.z));
        var v = normalize(vec3f(0.61, 0.53, 0.59));
        for (var it = 0; it < 5; it++) { let cv = C * v; v = cv / max(length(cv), 1e-9); }
        let lam = max(dot(v, C * v), 1e-5);
        var hole = 0.0; var bead = 0.0; var fing = 0.0; var shedK = 0.0; var stretchL = 0.0; var tear = 0.0; var zn = 0.0; var aerK = 0.0;
        let spd = length(p.vel) * (dxg / 0.01);
        let vdir = p.vel / max(length(p.vel), 1e-6);
        if (p.kind < 0.5) {
          zn = 0.92 * nzW + 0.3 * nz;
          let rate = (p.C[0][0] + p.C[1][1] + p.C[2][2]) * 100.0;
          tear = clamp(max(max(1.0 - smoothstep(${TEAR[6].toFixed(2)}, ${TEAR[7].toFixed(2)}, comp), smoothstep(0.0, ${TEAR[2].toFixed(2)}, rate)), ${TEAR[13].toFixed(2)} * smoothstep(${TEAR[11].toFixed(3)}, ${TEAR[12].toFixed(3)}, p.pos.y - R.o.w)), 0.0, 1.0);
          let thr = mix(${TEAR[1].toFixed(2)}, ${TEAR[0].toFixed(2)}, tear);
          hole = smoothstep(thr + 0.25, thr - 0.25, zn) * t;
          let edge = smoothstep(thr - 0.15, thr + 0.15, zn) * smoothstep(thr + 0.75, thr + 0.3, zn) * smoothstep(0.1, 0.45, tear) * t;
          var nrm = normalize(vec3f(0.57, -0.61, 0.55));
          for (var it = 0; it < 6; it++) { let cv = lam * nrm - C * nrm; nrm = cv / max(length(cv), 1e-9); }
          let muT = mu - nrm * dot(mu, nrm);
          let rim = smoothstep(${TEAR[8].toFixed(2)}, ${TEAR[9].toFixed(2)}, length(muT) / sqrt(lam)) * t * (1.0 - hole);
          bead = max(edge, rim);
          fing = rim * smoothstep(-0.2, 0.7, zn) * smoothstep(0.6, 1.6, spd);
          shedK = clamp(max(edge * (0.4 + 0.6 * tear), max(0.7 * rim * smoothstep(0.5, 1.5, spd), 0.5 * hole)), 0.0, 1.0);
          stretchL = (1.0 - t) * smoothstep(1.0, 3.0, spd);
          // (how much of it is torn water full of air, white and not glass: a lone lump, a hole, a tearing edge, a
          // finger, when it is moving; and any water thrown very fast. A smooth sheet or heap, even a fast one, stays glass.)
          aerK = max(max(1.0 - t, hole), max(fing, edge)) * smoothstep(${f1(WAER[0])}, ${f1(WAER[1])}, spd);
          aerK = max(aerK, ${f1(WAER[2])} * smoothstep(${f1(WAER[3])}, ${f1(WAER[4])}, spd));
        } else {
          aerK = mix(0.6, 1.0, smoothstep(${f1(WAER[0])}, ${f1(WAER[1])}, spd));      // a droplet in free flight is torn water
        }
        let s1r = ${ANI[0].toFixed(3)} * r * (1.0 - 0.5 * bead); let smin = mix(${ANI[1].toFixed(3)}, ${TEAR[3].toFixed(3)}, bead) * r;
        let riso = ${TEAR[5].toFixed(3)} * r * jit;
        let rh = ${TEAR[10].toFixed(3)} * r * jit;
        let iso = mix(mix(riso * riso, smin * smin, t), rh * rh, hole);
        let k1 = t * (1.0 - hole) * s1r * s1r / lam;
        let el = (${TEAR[4].toFixed(3)} * fing + 0.7 * stretchL) * r;
        let kv = el * el;
        let a = k1 * C[0][0] + iso + kv * vdir.x * vdir.x; let b = k1 * C[1][0] + kv * vdir.x * vdir.y; let c2 = k1 * C[2][0] + kv * vdir.x * vdir.z;
        let d = k1 * C[1][1] + iso + kv * vdir.y * vdir.y; let e = k1 * C[2][1] + kv * vdir.y * vdir.z; let f2 = k1 * C[2][2] + iso + kv * vdir.z * vdir.z;
        let det = a * (d * f2 - e * e) - b * (b * f2 - c2 * e) + c2 * (b * e - c2 * d);
        var o: Shape;
        o.c = p.pos + mu * (${ANI[2].toFixed(3)} * t * (1.0 - hole) * dxg);
        o.bound = sqrt(k1 * lam + iso + kv);
        o.q0 = vec3f(d * f2 - e * e, a * f2 - c2 * c2, a * d - b * b) / det;
        o.q1 = vec3f(c2 * e - b * f2, b * e - c2 * d, b * c2 - a * e) / det;
        o.sz = rs; o.pad = t;
        {
          // a bead pinching off a finger's tip, or a smaller drop trailing one just broken off (a second ball; see vsPart)
          let uO = select(0.5, fract(p.aux * 8.0) * 32.0, p.aux < 0.99);
          if (fing > 0.25 && uO > ${SAT[0].toFixed(2)}) { o.pad = -(${SAT[1].toFixed(2)} * fing * rs); }
          else if (stretchL > 0.3 && uO < ${SAT[2].toFixed(2)}) { o.pad = -(10.0 + ${(SAT[3] * TEAR[5]).toFixed(3)} * jit * stretchL * rs); }
        }
        // a lone drop, or the drop left where a hole opened, is clear water (a negative size tells the composite)
        let clearK = max(max(1.0 - t, hole), 0.75 * fing);
        if (clearK > 0.35) { o.sz = -clearK; }
        // (the torn share rides in the same number: its size or clearness kept to sixteenths, plus up to 0.05 for the
        // share; the smoothing still reads the size from it, and the composite takes both apart again: see tagOf)
        o.sz = sign(o.sz) * (floor(abs(o.sz) * 16.0 + 0.5) / 16.0 + 0.05 * clamp(aerK, 0.0, 1.0));
        visIdx[id.x] = slot | (u32(shedK * ${2 ** (32 - VBITS) - 1}.0) << ${VBITS}u);
        shape[id.x] = o;
      }
    `;
    // the shapes ray-cast into the half-size layers (hybrid.js vsPart, fsPart, fsThick)
    const partWGSL = /* wgsl */`
      ${RUW}
      ${PARTW}
      @group(0) @binding(1) var<storage, read> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read> visIdx: array<u32>;
      @group(0) @binding(3) var<storage, read> shape: array<Shape>;
      struct PO { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) vc: vec3f, @location(2) rad: f32,
        @location(3) @interpolate(flat) q0: vec3f, @location(4) @interpolate(flat) q1: vec3f, @location(5) @interpolate(flat) q2: vec3f, @location(6) @interpolate(flat) szr: f32 };
      fn corner(vi: u32) -> vec2f {
        var C = array<vec2f, 6>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, 1.0));
        return C[vi];
      }
      @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> PO {
        var o: PO;
        let c = corner(vi % 6u);
        let a = shape[ii];
        if (vi >= 6u) {
          if (a.pad >= 0.0) { o.pos = vec4f(3.0, 3.0, 3.0, 1.0); return o; }
          let back = a.pad < -9.0;
          let Rr = R.misc.x * select(-a.pad, -a.pad - 10.0, back);
          let pv = particles[visIdx[ii] & ${VMASK}u].vel;
          let vd = pv / max(length(pv), 1e-6) * select(1.0, -1.0, back);
          let Qw = mat3x3f(vec3f(a.q0.x, a.q1.x, a.q1.y), vec3f(a.q1.x, a.q0.y, a.q1.z), vec3f(a.q1.y, a.q1.z, a.q0.z));
          let Ld = inverseSqrt(max(dot(vd, Qw * vd), 1e-9));
          let sc = a.c + vd * (Ld + 1.25 * Rr);
          let vcs = toView(sc + R.o.xyz);
          let iq = 1.0 / (Rr * Rr);
          o.q0 = vec3f(iq, 0.0, 0.0); o.q1 = vec3f(0.0, iq, 0.0); o.q2 = vec3f(0.0, 0.0, iq); o.szr = -1.0;
          o.pos = proj(vcs + vec3f(c * Rr, 0.0));
          o.uv = c; o.vc = vcs; o.rad = Rr;
          return o;
        }
        // the shape, turned to face the way the camera looks
        let Rv = transpose(mat3x3f(R.s.xyz, R.u.xyz, -R.f.xyz));
        let Q = Rv * mat3x3f(vec3f(a.q0.x, a.q1.x, a.q1.y), vec3f(a.q1.x, a.q0.y, a.q1.z), vec3f(a.q1.y, a.q1.z, a.q0.z)) * transpose(Rv);
        let vc = toView(a.c + R.o.xyz);
        let rad = a.bound;
        o.q0 = Q[0]; o.q1 = Q[1]; o.q2 = Q[2]; o.szr = a.sz;
        o.pos = proj(vc + vec3f(c * rad, 0.0));
        o.uv = c; o.vc = vc; o.rad = rad;
        return o;
      }
      fn shapeHit(i: PO) -> vec2f {
        let off = vec3f(i.uv * i.rad, 0.0);
        let d = normalize(i.vc + off);
        let Q = mat3x3f(i.q0, i.q1, i.q2);
        let Qd = Q * d;
        let A = dot(d, Qd); let B = dot(off, Qd); let Cq = dot(off, Q * off) - 1.0;
        let disc = B * B - A * Cq;
        if (disc < 0.0) { return vec2f(0.0, -1.0); }
        let sq = sqrt(disc);
        return vec2f((-B - sq) / A, 2.0 * sq / A);
      }
      struct PFO { @location(0) lin: f32, @location(1) sz: f32, @builtin(frag_depth) depth: f32 };
      @fragment fn fs(i: PO) -> PFO {
        let hit = shapeHit(i);
        if (hit.y < 0.0) { discard; }
        let vp = i.vc + vec3f(i.uv * i.rad, 0.0) + normalize(i.vc + vec3f(i.uv * i.rad, 0.0)) * hit.x;
        let clip = proj(vp);
        var o: PFO; o.lin = -vp.z; o.depth = clip.z / clip.w; o.sz = i.szr; return o;
      }
      @fragment fn fsThick(i: PO) -> @location(0) vec4f {
        let hit = shapeHit(i);
        if (hit.y < 0.0) { discard; }
        return vec4f(hit.y, 0.0, 0.0, 0.0);
      }
    `;
    // smoothing the depth layer (hybrid.js filterWGSL: narrow-range, so separate sheets stay apart)
    const wFilterWGSL = /* wgsl */`
      ${RUW}
      @group(0) @binding(1) var srcTex: texture_2d<f32>;
      @group(0) @binding(2) var sizeTex: texture_2d<f32>;
      @group(0) @binding(3) var<uniform> D: vec4i;
      @vertex fn vsFull(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f { let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u)); return vec4f(p * 2.0 - 1.0, 0.0, 1.0); }
      @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) f32 {
        let ip = vec2i(fc.xy);
        let zc = textureLoad(srcTex, ip, 0).r;
        if (zc > 1e5) { return zc; }
        let fsz = clamp(textureLoad(sizeTex, ip, 0).r, 0.3, 1.0);
        let rPix = clamp(R.flt.x * fsz * R.f.w / zc, 0.6, R.flt.w);
        let thr = R.flt.y * fsz; let mu = R.flt.z * fsz;
        let K = i32(ceil(rPix * 2.0));
        let size = vec2i(R.res.xy);
        var sum = 0.0; var wsum = 0.0;
        for (var k = -K; k <= K; k++) {
          let q = clamp(ip + D.xy * k, vec2i(0), size - 1);
          var z = textureLoad(srcTex, q, 0).r;
          let ws = exp(-f32(k * k) / (2.0 * rPix * rPix));
          if (z > zc + thr) { z = zc + mu; }
          else if (z < zc - thr) { continue; }
          sum += z * ws; wsum += ws;
        }
        return sum / max(wsum, 1e-6);
      }
      // normals from the smoothed depth (world space)
      fn wpos(ip: vec2i, z: f32) -> vec3f { return R.eye.xyz + rayAt((vec2f(ip) + 0.5) / R.res.xy) * z; }
      fn ld(ip: vec2i) -> f32 { return textureLoad(srcTex, clamp(ip, vec2i(0), vec2i(R.res.xy) - 1), 0).r; }
      @fragment fn fsNormal(@builtin(position) fc: vec4f) -> @location(0) vec4f {
        let ip = vec2i(fc.xy);
        let z = ld(ip);
        if (z > 1e5) { return vec4f(0.0, 1.0, 0.0, 0.0); }
        let p = wpos(ip, z);
        let zr = ld(ip + vec2i(1, 0)); let zl = ld(ip - vec2i(1, 0));
        let zd = ld(ip + vec2i(0, 1)); let zu = ld(ip - vec2i(0, 1));
        var ddx = wpos(ip + vec2i(1, 0), zr) - p;
        if (abs(zl - z) < abs(zr - z)) { ddx = p - wpos(ip - vec2i(1, 0), zl); }
        var ddy = wpos(ip + vec2i(0, 1), zd) - p;
        if (abs(zu - z) < abs(zd - z)) { ddy = p - wpos(ip - vec2i(0, 1), zu); }
        var n = normalize(cross(ddx, ddy));
        if (dot(n, R.eye.xyz - p) < 0.0) { n = -n; }
        return vec4f(n, 1.0);
      }
    `;
    // The composite (round 2, L2). It runs after the main pass, on the finished picture (T.hdr, already resolved),
    // which is first copied (lay.src), because clear water is seen by what it does to the picture behind it.
    // Water that stands only a little proud of the lake is part of the lake: one surface, shaded by the lake's own
    // lakeLook with the particles' normal eased into the lake's (so it joins with no seam), over what the picture
    // holds under the lake's surface there. Water well clear of the lake (a crown, a sheet, a jet, beads) is glass
    // in the air, as in hybrid.js: the picture behind it read where the water's normal and thickness bend the view
    // to, tinted a little by the lake's colours where it is thick, the outline of a lens, the sky and the hills
    // mirrored on it by the angle, the sun's glint. What stands in front of it (his legs, reeds, grass) is found
    // in the main pass's own depth (four samples a pixel: the share of them behind the water gives a soft edge).
    const LComp = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: MSAA > 1 } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 8, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    ] });
    // (the main pass's depth as a distance along the view; 0 in the depth is the sky, infinitely far)
    const SCENEZ = (g, b) => /* wgsl */`
      @group(${g}) @binding(${b}) var sceneZ: ${MSAA > 1 ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};
      const ZSAMPLES = ${MSAA > 1 ? MSAA : 1};
      fn sceneRaw(ip: vec2i, k: i32) -> f32 { return textureLoad(sceneZ, ip, ${MSAA > 1 ? 'k' : '0'}); }
    `;
    const compWGSL = /* wgsl */`
      ${G0}
      ${SCENE}
      ${MEADOW}
      ${RUW.replace('@group(0) @binding(0) var<uniform> R: RU;', '@group(2) @binding(0) var<uniform> R: RU;').replace(/fn wrapi[^\n]*\n/, '')}
      @group(2) @binding(1) var linTex: texture_2d<f32>;
      @group(2) @binding(2) var thickTex: texture_2d<f32>;
      @group(2) @binding(3) var nrmTex2: texture_2d<f32>;
      @group(2) @binding(4) var tagTex: texture_2d<f32>;
      @group(2) @binding(5) var srcTex: texture_2d<f32>;
      ${SCENEZ(2, 6)}
      ${LAKEFN(2, 7, 8)}
      const ABSL = vec3f(0.42, 0.085, 0.065);      // what a metre of the lake's water takes out of the light (as the bed under it is tinted)
      ${WHITEW}
      // (the particle layer's tag taken apart: its size, or minus its clearness, kept to sixteenths; and its torn share)
      fn tagOf(t: f32) -> vec2f {
        let m = abs(t); let q = floor(m * 16.0 + 0.001) / 16.0;
        return vec2f(sign(t) * q, clamp((m - q) / 0.05, 0.0, 1.0));
      }
      fn sceneLin(ip: vec2i, k: i32) -> f32 { return R.eye.w / max(sceneRaw(ip, k), 1e-7); }
      fn srcAt(uv: vec2f) -> vec3f { return textureSampleLevel(srcTex, sampClamp, clamp(uv, R.sc.xy, R.sc.zw), 0.0).rgb; }
      // what water in the air shows of what is round it in the direction d: the sky; low down the far shore and the
      // hills; below, the lake as it looks from above
      // (lens: 1 for what is bent into view through a bead or a rim. A lens shows a small, turned-over world, mostly
      // the pale sky low down and the land; given the zenith's own deep blue it showed as mauve specks.)
      fn envAt(P: vec3f, d0: vec3f, lens: f32) -> vec3f {
        let sh = cloudShade(P);
        let d = normalize(vec3f(d0.x, mix(d0.y, 0.25 * d0.y + 0.06 * sign(d0.y), lens * step(0.0, d0.y)), d0.z));
        var up = skyAt(vec3f(d.x, max(d.y, 0.02), d.z), 0.35);
        // (and the high sky a little greyed for any facet: a small bulge of water mirrors the zenith over a few pixels
        // only, beside the lake's pinks at dusk, and at full strength it made saturated blue-violet spots on a crown)
        up = mix(up, vec3f(dot(up, vec3f(0.30, 0.50, 0.20))), max(0.55 * lens, ${f1(num('wzgrey', 0.4))} * smoothstep(0.25, 0.8, d.y)));
        let land = vec3f(0.045, 0.125, 0.040) * (sunLight() * 0.55 * sh + U.ambCol.rgb * 0.5);
        let above = mix(land, up, smoothstep(0.02, 0.14, d.y));
        let Fd = 0.02 + 0.98 * pow(1.0 - min(-d.y, 1.0), 5.0);
        let body = vec3f(0.010, 0.060, 0.065) * (U.ambCol.rgb * 0.8 + sunLight() * 0.6 * sh);
        var dn = skyAt(vec3f(d.x, max(-d.y, 0.02), d.z), 0.35);
        dn = mix(dn, vec3f(dot(dn, vec3f(0.30, 0.50, 0.20))), 0.55 * lens);
        let below = mix(body, dn, Fd);
        return mix(below, above, smoothstep(-0.02, 0.02, d.y));
      }
      @vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f { let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u)); return vec4f(p * 2.0 - 1.0, 0.5, 1.0); }
      @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f {
        let uv = fc.xy / R.res.zw;
        let ipx = vec2i(fc.xy);
        // how far off the scene is at this pixel (each of its samples), and the furthest of them
        var sl: array<f32, 4>; var sFar = 0.0;
        for (var k = 0; k < 4; k++) { sl[k] = sceneLin(ipx, min(k, ZSAMPLES - 1)); sFar = max(sFar, sl[k]); }
        // the four nearest half-size samples that hold water in front of the scene, blended, and how much of the pixel they cover
        let fp = uv * R.res.xy - 0.5;
        let i0 = vec2i(floor(fp)); let f = fp - vec2f(i0);
        let mx = vec2i(R.res.xy) - 1;
        var zs = 0.0; var ws = 0.0; var aerS = 0.0;
        for (var j = 0; j < 2; j++) { for (var i = 0; i < 2; i++) {
          let z = textureLoad(linTex, clamp(i0 + vec2i(i, j), vec2i(0), mx), 0).r;
          let w = select(1.0 - f.x, f.x, i == 1) * select(1.0 - f.y, f.y, j == 1);
          if (z < 1e5 && z < sFar) { zs += z * w; ws += w; aerS += tagOf(textureLoad(tagTex, clamp(i0 + vec2i(i, j), vec2i(0), mx), 0).r).y * w; }
        } }
        if (ws < 0.02) { discard; }
        let lin = zs / ws;
        // (the share of the pixel's samples that lie behind the water: a soft edge against his legs, the reeds, the grass)
        var cov = 0.0;
        for (var k = 0; k < 4; k++) { cov += select(0.0, 0.25, lin < sl[k]); }
        let Tp = textureSampleLevel(thickTex, sampClamp, uv, 0.0).r;
        let r = R.misc.x; let dxm = R.misc.y;
        let wP = smoothstep(0.0, 0.6 * r, Tp) * smoothstep(0.0, 0.75, ws);
        let P = R.eye.xyz + rayAt(uv) * lin;
        // how far it stands above the lake's own surface (the lifted mesh), straight up: water sinking into that surface is the lake's to draw
        let surfY = YW + sheetH(P.xz) * liftK(P.xz);
        let sep = P.y - surfY;
        let ps = P - R.o.xyz;
        let rel = ps.xz - R.win.xy;
        let dE = min(min(min(rel.x, R.win.z - rel.x), min(rel.y, R.win.z - rel.y)), 0.5 * R.win.z - length(rel - vec2f(0.5 * R.win.z)));
        let show = wP * smoothstep(R.k2.x * dxm, R.k2.y * dxm, sep) * smoothstep(0.0, R.win.w, dE) * R.k.x * cov;
        if (R.k.w > 0.5 && R.k.w < 1.5) { return vec4f(clamp(sep * 5.0, 0.0, 1.0), Tp * 10.0, ws * cov, 1.0); }
        if (show < 0.004) { discard; }
        let wSep = smoothstep(0.3 * dxm, 1.6 * dxm, sep);                  // how far it has left the lake's surface: whose normal it has
        let air = smoothstep(R.k2.z * dxm, R.k2.w * dxm, sep);            // part of the lake (0), or glass in the air (1)
        let V = normalize(R.eye.xyz - P); let dist = length(R.eye.xyz - P);
        let L = U.sunDir.xyz;
        let sh = cloudShade(P) * shadowAt(P);
        let nS = normalize(textureSampleLevel(nrmTex2, sampClamp, uv, 0.0).xyz + vec3f(0.0, 1e-4, 0.0));
        // water in the air is never glassy-smooth: fine wrinkles catch the light
        var nD = nS;
        if (wSep > 0.01) {
          let q = P * 34.0;
          let wn = vec3f(vnoise(q.xy + q.z * 1.7), vnoise(q.yz + 17.0 - q.x * 1.3), vnoise(q.zx - 9.0 + q.y * 1.1)) - 0.5;
          let q2 = P * 90.0;
          let wn2 = vec3f(vnoise(q2.xy - q2.z), vnoise(q2.yz + 5.0 + q2.x), vnoise(q2.zx + 31.0 - q2.y)) - 0.5;
          nD = normalize(nS + (wn + 0.5 * wn2) * (R.k.y * wSep));
        }
        // ---- part of the lake: the lake's own look, with the lake's own ruffle where the water is low
        let depth = max(YW - hAt(P.xz), 0.0);      // (over the beach: as at the water's edge)
        let ls = lakeSurf(P.xz, dist, depth);
        var N = normalize(mix(normalize(vec3f(ls.sl.x, 1.0, ls.sl.y)), nD, wSep));
        let Nc = normalize(mix(normalize(vec3f(ls.slc.x, 1.0, ls.slc.y)), nS, wSep));
        // (the particles' normals are made from a half-size layer, and at a lobe's outline they lean away from the eye:
        // taken as they are, whole lobes mirrored the bright horizon like foil. Turned back to face the eye a little.)
        let nvP = dot(N, V);
        if (nvP < 0.18 * wSep) { N = normalize(N + V * (0.18 * wSep - nvP)); }
        var col = vec3f(0.0);
        let here = textureSampleLevel(srcTex, sampClamp, uv, 0.0).rgb;
        if (air < 0.999) {
          let lk = lakeLook(P, V, dist, depth, ls, N, Nc);
          // (what lies under it is the picture here: the lake's surface over its bed. That counts the lake's surface twice,
          // but only in the thin band where this water is still joining the lake, and there it hides most of what is under it.
          // Taking the lake's surface off the picture again was tried: where the lake behind is rough the sum does not
          // come out, and what was left over showed as violet specks.)
          let under = here * (1.0 - lk.a);
          col = lk.rgb + under;
          if (R.k.w > 3.5 && R.k.w < 4.5) { return vec4f(lk.rgb, 1.0); }
          if (R.k.w > 4.5 && R.k.w < 5.5) { return vec4f(under, 1.0); }
        }
        // (a lone drop, or what is left where a hole opened in a sheet, is a tiny lens: its surroundings bent hard,
        // upside down, a bright rim, a sharp glint. A negative size in the particle layer marks it.)
        let nv = vec2f(dot(nS, R.s.xyz), dot(nS, R.u.xyz));
        let tg = tagOf(textureLoad(tagTex, clamp(vec2i(uv * R.res.xy), vec2i(0), mx), 0).r);
        // (how much of it is torn water full of air: the four samples' share, blended)
        // (round 4: but a lone drop is a lens, not white: one drop scatters too little light to whiten anything, a cloud
        // of them does (the spray's drops). Drawn white, the real water's lone beads a few pixels across in front of him
        // were white dots on his trousers and cloak, hiding what was behind. wlone: how much less white a lone one is)
        let aer = clamp(aerS / max(ws, 1e-4), 0.0, 1.0) * R.k3.z * (1.0 - ${f1(num('wlone', 0.8))} * clamp(-tg.x, 0.0, 1.0));
        let dropK = clamp(-tg.x, 0.0, 1.0) * wSep * (1.0 - aer);
        let nh = max(dot(nD, normalize(V + L)), 0.0);
        if (dropK > 0.01 && air < 0.999) {
          let ndv = max(dot(nS, V), 0.0);
          let F = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);
          let T = envAt(P, normalize(-V - (nS - V * ndv) * 1.35), 1.0);
          let back = srcAt(uv + vec2f(nv.x / R.u.w, -nv.y) * (0.012 / max(lin * R.s.w, 0.2)));
          var dc = mix(back, T, 0.75) * vec3f(0.92, 0.97, 0.95) * (1.0 - 0.45 * smoothstep(0.45, 0.05, ndv));
          dc = mix(dc, envAt(P, reflect(-V, nS), 0.0), F * 0.85);
          let nhs = max(dot(nS, normalize(V + L)), 0.0);
          dc += sunLight() * sh * (pow(nhs, 1200.0) * 2.0 + 0.2 * pow(nhs, 250.0)) * R.k3.y;
          col = mix(col, applyAir(dc, P), dropK);
          if (R.k.w > 5.5 && R.k.w < 6.5) { return vec4f(dc * dropK, 1.0); }
        }
        // ---- glass in the air
        if (air > 0.001) {
          // what is behind it, where the water bends the view to (never to something that stands in front of the water)
          var bend = vec2f(-nv.x / R.u.w, nv.y) * (R.k3.x * min(Tp, 0.2) / max(lin * R.s.w, 0.2));
          let bl = length(bend); if (bl > 0.05) { bend *= 0.05 / bl; }
          var buv = clamp(uv + bend, R.sc.xy, R.sc.zw);
          if (sceneLin(vec2i(buv * R.res.zw), 0) < lin) { buv = uv; }
          var thin = srcAt(buv) * exp(-ABSL * (Tp * R.k.z));
          // (a little air is churned into it: a faint milkiness, in the light of the hour)
          thin = mix(thin, (U.ambCol.rgb * 0.55 + sunLight() * sh * 0.40) * vec3f(0.80, 0.90, 0.88), 0.04);
          // Where the water curves away from the eye (the outline of a bead, a rim, a finger, the edge of a hole) it
          // is a lens: light from far round it is bent into view, so it shows the lake and the sky turned over
          // instead of what is straight behind. That dark-and-bright outline is what makes clear water in the air
          // visible. (Not on the outermost pixel, where the half-size layers give no trustworthy normal.)
          let ndvS = max(dot(nS, V), 0.0);
          let lensA = 0.75 * smoothstep(0.85, 0.30, ndvS) * smoothstep(0.55, 0.95, ws) * smoothstep(0.25 * r, 0.7 * r, Tp);
          // (half of what the lens shows is the picture itself turned over, so that a bead in front of his cloak is
          // red, not a dark speck of lake)
          let turned = srcAt(uv + vec2f(nv.x / R.u.w, -nv.y) * (0.012 / max(lin * R.s.w, 0.2)));
          thin = mix(thin, mix(turned, envAt(P, normalize(-V - (nS - V * ndvS) * 1.35), 1.0), 0.5) * vec3f(0.92, 0.97, 0.95), lensA);
          // the mirror on it, by the angle
          let ndv = max(dot(nD, V), 0.18);      // (see the note on the particles' normals above)
          let F = 0.03 + 0.97 * pow(1.0 - ndv, 4.5);
          thin = mix(thin, envAt(P, reflect(-V, nD), 0.0), F);
          // the sun on it
          // (a tight sparkle, as the sun on the lake's own ripples is; hybrid.js's wider glint drew white blobs on a heap of water here)
          thin += sunLight() * sh * (2.0 * pow(nh, 1200.0) + 0.2 * pow(nh, 250.0) + 0.01 * pow(nh, 30.0)) * R.k3.y;
          col = mix(col, applyAir(thin, P), air);
        }
        // ---- torn water: white. Water torn into lumps, threads and holes, or thrown very fast, is full of air and
        // drops, and scatters the light as a cloud of drops does (whiteLit); smooth water stays glass. It is as opaque
        // as it is thick, and grainy (drops and threads with air between them, not plaster).
        if (aer > 0.01 && wSep > 0.01) {
          let nl = clamp(dot(nS, L) * 0.5 + 0.5, 0.0, 1.0);
          let qg = P * 70.0;
          let grain = mix(0.45, 1.0, smoothstep(0.30, 0.70, vnoise(qg.xy + qg.z * 1.3) * 0.6 + vnoise(qg.zx * 2.1 - qg.y) * 0.4));
          let wA = clamp(aer * wSep * (1.0 - exp(-Tp * R.k3.w)) * grain, 0.0, 1.0);
          col = mix(col, applyAir(whiteLit(V, sh, nl), P), wA);
          if (R.k.w > 6.5 && R.k.w < 7.5) { return vec4f(aer, wA, show, 1.0); }
        }
        if (R.k.w > 1.5 && R.k.w < 2.5) { return vec4f(wSep, air, show, 1.0); }
        if (R.k.w > 2.5) { return vec4f(nD * 0.5 + 0.5, 1.0); }
        return vec4f(col * show, show);
      }
    `;
    // the picture copied for it (only the part of the screen the box can cover)
    const blitWGSL = /* wgsl */`
      @group(0) @binding(0) var srcTex: texture_2d<f32>;
      @vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f { let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u)); return vec4f(p * 2.0 - 1.0, 0.5, 1.0); }
      @fragment fn fs(@builtin(position) fc: vec4f) -> @location(0) vec4f { return textureLoad(srcTex, vec2i(fc.xy), 0); }
    `;
    const VCF = GPUShaderStage.COMPUTE, VR = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const lCull = bgl([{ binding: 0, visibility: VCF, buffer: { type: 'uniform' } }, eS(1), eS(2), eS(3, false), eS(4, false), eS(5, false)]);
    const lShape = bgl([{ binding: 0, visibility: VCF, buffer: { type: 'uniform' } }, eS(1), eS(2, false), eS(3), eS(4), eS(5, false)]);
    const pCull = cpipe(lCull, cullWGSL, 'w-cull'), pShape = cpipe(lShape, shapeWGSL, 'w-shape');
    const bgCull = bgw(lCull, [bf(ruBuf), bf(particleBuf), bf(hfBuf), bf(visBuf), bf(argsBuf), bf(aniBuf)]);
    const bgShape = bgw(lShape, [bf(ruBuf), bf(particleBuf), bf(visBuf), bf(argsBuf), bf(aniBuf), bf(shapeBuf)]);
    const ro = (b) => ({ binding: b, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } });
    const lPart = bgl([{ binding: 0, visibility: VR, buffer: { type: 'uniform' } }, ro(1), ro(2), ro(3)]);
    const mPart = shader(partWGSL, 'w-part');
    const HALFZ = 'depth32float';
    const pPart = device.createRenderPipeline({ label: 'w-part', layout: mkLayout(lPart), vertex: { module: mPart, entryPoint: 'vs' },
      fragment: { module: mPart, entryPoint: 'fs', targets: [{ format: 'r32float' }, { format: 'r16float' }] },
      depthStencil: { format: HALFZ, depthWriteEnabled: true, depthCompare: 'greater' } });
    const pThick = device.createRenderPipeline({ label: 'w-thick', layout: mkLayout(lPart), vertex: { module: mPart, entryPoint: 'vs' },
      fragment: { module: mPart, entryPoint: 'fsThick', targets: [{ format: 'r16float', blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } }] } });
    const bgPart = bgw(lPart, [bf(ruBuf), bf(particleBuf), bf(visBuf), bf(shapeBuf)]);
    const tx = (b) => ({ binding: b, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } });
    const lFlt = bgl([{ binding: 0, visibility: VR, buffer: { type: 'uniform' } }, tx(1), tx(2), { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }]);
    const mFlt = shader(wFilterWGSL, 'w-filter');
    const pFlt = device.createRenderPipeline({ label: 'w-filter', layout: mkLayout(lFlt), vertex: { module: mFlt, entryPoint: 'vsFull' }, fragment: { module: mFlt, entryPoint: 'fs', targets: [{ format: 'r32float' }] } });
    const pNrm = device.createRenderPipeline({ label: 'w-normal', layout: mkLayout(lFlt), vertex: { module: mFlt, entryPoint: 'vsFull' }, fragment: { module: mFlt, entryPoint: 'fsNormal', targets: [{ format: 'rgba16float' }] } });
    const dirU = [[1, 0], [0, 1]].map((d) => { const b = device.createBuffer({ size: 16, usage: BUw.UNIFORM | BUw.COPY_DST }); device.queue.writeBuffer(b, 0, new Int32Array([d[0], d[1], 0, 0])); return b; });
    const pComp = (() => {
      const m = shader(compWGSL, 'w-comp');
      return device.createRenderPipeline({ label: 'w-comp', layout: mkLayout(L0, LScene, LComp), vertex: { module: m, entryPoint: 'vs' },
        fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
        primitive: { topology: 'triangle-list' } });
    })();
    const lBlit = bgl([{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } }]);
    const pBlit = (() => {
      const m = shader(blitWGSL, 'w-blit');
      return device.createRenderPipeline({ label: 'w-blit', layout: mkLayout(lBlit), vertex: { module: m, entryPoint: 'vs' }, fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR }] } });
    })();
    // the half-size layers and the copy of the picture, made again when the canvas changes size; the bind groups that
    // hold the page's own picture and depth (T) are made again whenever the page has made those again
    const lay = { w: 0, h: 0 };
    function makeLayers() {
      const fw = Math.max(1, Math.ceil(W / 2)), fh = Math.max(1, Math.ceil(H / 2));
      if (fw !== lay.w || fh !== lay.h || !lay.src || lay.src.width !== W || lay.src.height !== H) {      // (the copy is full size: an odd-to-even resize keeps the half size)
        if (lay.all) for (const t of lay.all) t.destroy();
        const mk = (format, w = fw, h = fh) => device.createTexture({ size: [w, h], format, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
        lay.linA = mk('r32float'); lay.linB = mk('r32float'); lay.tag = mk('r16float'); lay.thick = mk('r16float'); lay.nrm = mk('rgba16float'); lay.z = mk(HALFZ);
        lay.src = mk(HDR, W, H);
        lay.all = [lay.linA, lay.linB, lay.tag, lay.thick, lay.nrm, lay.z, lay.src];
        lay.v = {}; for (const k of ['linA', 'linB', 'tag', 'thick', 'nrm', 'z', 'src']) lay.v[k] = lay[k].createView();
        lay.bgH = bgw(lFlt, [bf(ruBuf), lay.v.linA, lay.v.tag, bf(dirU[0])]);
        lay.bgV = bgw(lFlt, [bf(ruBuf), lay.v.linB, lay.v.tag, bf(dirU[1])]);
        lay.bgN = bgw(lFlt, [bf(ruBuf), lay.v.linA, lay.v.tag, bf(dirU[0])]);
        lay.w = fw; lay.h = fh; lay.T = null; lay.ready = false;
      }
      if (lay.T !== T) {
        lay.T = T;
        lay.bgBlit = bgw(lBlit, [T.v.hdr]);
        lay.bgComp = bgw(LComp, [bf(ruBuf), lay.v.linA, lay.v.thick, lay.v.nrm, lay.v.tag, lay.v.src, T.v.depthMS, bf(lakeUBO), bf(hfBuf)]);
        lay.bgSDo = bgOf(LSDo, [sdUBO, sprayBuf, T.v.depthMS, lay.v.linA]);
      }
    }
    // wrinkles on water in the air; how fast thick water in the air takes the lake's tint (times the lake's own, per m);
    // heights above the lake's surface (cells): where it begins to show and shows fully (hybrid.js: 0.15, 1), and where it
    // goes from part of the lake to glass in the air (0.5, 1.5: the lifted mesh is the bulk of the water, so what stands
    // a few centimetres clear of it is a sheet or a bead; hybrid.js, whose pool shows clear either way, has 2.5, 6);
    // how far the view is bent through it; the sun's glint on it
    // (round 3, track A: how white torn water is drawn, 0..1; how fast it hides what is behind, per metre of its thickness)
    const WWH = num('wwh', 1), WWHT = num('wwht', 90);
    const WWR = num('wwr', 0.3), WAB = num('wab', 3), WS0 = num('ws0', 0.15), WS1 = num('ws1', 1.0), WL0 = num('wl0', 0.5), WL1 = num('wl1', 1.5), WBEND = num('wbend', 0.6), WGLINT = num('wglint', 6);
    // the part of the screen the box's water can cover (pixels: x, y, w, h), or null if none of it can be seen
    function boxRect() {
      const cb = camBasis;
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (let k = 0; k < 8; k++) {
        const d = [win.minx + (k & 1 ? L : 0) + WO[0] - cb.eye[0], YW + (k & 2 ? 1.5 : -0.3) - cb.eye[1], win.minz + (k & 4 ? L : 0) + WO[1] - cb.eye[2]];
        const fz = v3.dot(d, cb.f);
        if (fz < 0.3) return [0, 0, W, H];      // (the eye is in or beside the box: all of the screen)
        const px = (v3.dot(d, cb.s) / (fz * cb.th * cb.aspect) * 0.5 + 0.5) * W, py = (0.5 - v3.dot(d, cb.u) / (fz * cb.th) * 0.5) * H;
        x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
      }
      x0 = Math.max(0, Math.floor(x0) - 16); y0 = Math.max(0, Math.floor(y0) - 16); x1 = Math.min(W, Math.ceil(x1) + 16); y1 = Math.min(H, Math.ceil(y1) + 16);
      return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
    }
    function encodeLayers(enc) {
      if (wprof.wr === undefined) { wprof.wr = WWR; wprof.ab = WAB; wprof.s0 = WS0; wprof.s1 = WS1; wprof.l0 = WL0; wprof.l1 = WL1; wprof.bend = WBEND; wprof.glint = WGLINT; }
      makeLayers();
      const cb = camBasis; if (!cb) return;
      const flt = [1.1 * RAD, 4 * RAD, 0.8 * RAD, 14];
      // (the copy of the picture: the box's part of the screen and a margin for where the view is bent to)
      const rc = boxRect();
      lay.rect = rc;
      const cp = rc ? [Math.max(0, rc[0] - 96), Math.max(0, rc[1] - 96), Math.min(W, rc[0] + rc[2] + 96), Math.min(H, rc[1] + rc[3] + 96)] : [0, 0, 1, 1];
      lay.copy = [cp[0], cp[1], cp[2] - cp[0], cp[3] - cp[1]];
      // (the particles are drawn with their still level on the lake's: the box's own level, a centimetre off it, is never seen)
      ruF.set([WO[0], YW - st.levelRef, WO[1], st.levelRef, win.minx, win.minz, L, bandW, RAD, dx, hdx, NH, lay.w, lay.h, W, H,
        ...cb.eye, NEAR, ...cb.s, cb.th, ...cb.u, cb.aspect, ...cb.f, lay.h / 2 / cb.th, ...flt, st.state === 'on' ? 1 : Math.max(0, st.tailSim / TAILSIM), wprof.wr, wprof.ab, wprof.dbg || 0,
        wprof.s0, wprof.s1, wprof.l0, wprof.l1, (cp[0] + 0.5) / W, (cp[1] + 0.5) / H, (cp[2] - 0.5) / W, (cp[3] - 0.5) / H, wprof.bend, wprof.glint, wprof.wh ?? WWH, wprof.wht ?? WWHT]);
      device.queue.writeBuffer(ruBuf, 0, ruF);
      device.queue.writeBuffer(argsBuf, 0, new Uint32Array([12, 0, 0, 0]));
      enc.clearBuffer(aniBuf);
      {
        let p = cpass(enc, 'cull');
        p.setPipeline(pCull); p.setBindGroup(0, bgCull); p.dispatchWorkgroups(Math.ceil(NT / 64));
        p = cnext(enc, p, 'shape');
        p.setPipeline(pShape); p.setBindGroup(0, bgShape); p.dispatchWorkgroups(Math.ceil(NT / 64));
        p.end();
      }
      // (round 3) The layers are drawn and smoothed only over the box's part of the screen, and a margin wider than the
      // smoothing reaches: the composite is drawn only there. Outside it they keep their clear value, which is what
      // the passes would have left there (nothing). With the box off the screen they are not drawn at all; the cull
      // pass still runs, for the spray. (prof.oldLay: round 2's passes over the whole layer)
      if (!rc && !wprof.oldLay) { lay.ready = true; return; }
      const sc = rc && !wprof.oldLay ? (() => {
        const m = 64, x0 = Math.max(0, Math.floor(rc[0] / 2) - m), y0 = Math.max(0, Math.floor(rc[1] / 2) - m);
        const x1 = Math.min(lay.w, Math.ceil((rc[0] + rc[2]) / 2) + m), y1 = Math.min(lay.h, Math.ceil((rc[1] + rc[3]) / 2) + m);
        return [x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)];
      })() : [0, 0, lay.w, lay.h];
      {
        const p = enc.beginRenderPass(rdesc({ colorAttachments: [{ view: lay.v.linA, loadOp: 'clear', storeOp: 'store', clearValue: [1e6, 0, 0, 0] }, { view: lay.v.tag, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
          depthStencilAttachment: { view: lay.v.z, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard' } }, 'part'));
        p.setScissorRect(...sc); p.setPipeline(pPart); p.setBindGroup(0, bgPart); p.drawIndirect(argsBuf, 0); p.end();
      }
      {
        const p = enc.beginRenderPass(rdesc({ colorAttachments: [{ view: lay.v.thick, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }, 'thick'));
        p.setScissorRect(...sc); p.setPipeline(pThick); p.setBindGroup(0, bgPart); p.drawIndirect(argsBuf, 0); p.end();
      }
      for (let k = 0; k < 2; k++) {
        let p = enc.beginRenderPass(rdesc({ colorAttachments: [{ view: lay.v.linB, loadOp: 'clear', storeOp: 'store', clearValue: [1e6, 0, 0, 0] }] }, 'filter'));
        p.setScissorRect(...sc); p.setPipeline(pFlt); p.setBindGroup(0, lay.bgH); p.draw(3); p.end();
        p = enc.beginRenderPass(rdesc({ colorAttachments: [{ view: lay.v.linA, loadOp: 'clear', storeOp: 'store', clearValue: [1e6, 0, 0, 0] }] }, 'filter'));
        p.setScissorRect(...sc); p.setPipeline(pFlt); p.setBindGroup(0, lay.bgV); p.draw(3); p.end();
      }
      const p = enc.beginRenderPass(rdesc({ colorAttachments: [{ view: lay.v.nrm, loadOp: 'clear', storeOp: 'store' }] }, 'normals'));
      p.setScissorRect(...sc); p.setPipeline(pNrm); p.setBindGroup(0, lay.bgN); p.draw(3); p.end();
      lay.ready = true;
    }
    // (test: how many particles the cull pass listed for drawing last frame)
    async function drawCount() {
      const rb = device.createBuffer({ size: 16, usage: BUw.COPY_DST | BUw.MAP_READ });
      const enc = device.createCommandEncoder(); enc.copyBufferToBuffer(argsBuf, 0, rb, 0, 16); device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ); const n = new Uint32Array(rb.getMappedRange())[1]; rb.unmap(); rb.destroy(); return n;
    }
    // Does this frame's main pass have to keep its depth? (the passes after it look things up in it)
    function keepDepth() { return st.state !== 'off' && !wprof.noPost; }      // (prof.noPost, a test: nothing after the main pass, its depth not kept)
    // After the main pass: the picture is copied, the water in the air is laid over it, then the white water that is
    // in the air or afloat (drops, mist, flecks), each tested against the main pass's depth in its shader.
    // (a scissor rectangle kept inside the picture: the rectangles are made when the layers are, which may be a frame older)
    function clipR(r) { const x = Math.min(r[0], W - 1), y = Math.min(r[1], H - 1); return [x, y, Math.max(1, Math.min(r[2], W - x)), Math.max(1, Math.min(r[3], H - y))]; }
    function drawPost(enc) {
      const water = live() && !wprof.noDraw && !wprof.dots && !wprof.noPart && lay.ready && lay.rect;
      const spray = st.state !== 'off' && !wprof.noSpray && !wprof.noSprayDraw;
      if ((!water && !spray) || wprof.noPost) return;
      makeLayers();
      if (water) {
        const p = enc.beginRenderPass(rdesc({ colorAttachments: [{ view: lay.v.src, loadOp: 'load', storeOp: 'store' }] }, 'blit'));
        p.setScissorRect(...clipR(lay.copy));
        p.setPipeline(pBlit); p.setBindGroup(0, lay.bgBlit); p.draw(3); p.end();
      }
      const p = enc.beginRenderPass(rdesc({ colorAttachments: [{ view: T.v.hdr, loadOp: 'load', storeOp: 'store' }] }, 'post'));
      p.setBindGroup(0, bg0); p.setBindGroup(1, bgScene[gridK]);
      if (water) {
        p.setScissorRect(...clipR(lay.rect));
        p.setPipeline(pComp); p.setBindGroup(2, lay.bgComp); p.draw(3);
        p.setScissorRect(0, 0, W, H);
      }
      if (spray) drawSprayOver(p, water);
      p.end();
    }

    // ---- white water (stage 4): hybrid.js sprayWGSL, pool side. Particles that do not push on one another:
    // spray drops and mist torn off water in the air, flecks of foam afloat, bubbles under water. Free slots
    // are shed from the fast water the cull pass listed, become bubbles where water is driven fast under the
    // surface, or flecks where the sheet carries foam (made by churn and landing water in the apply pass).
    // Flecks drift with the water and die on dry land; drops that land make a fleck and add to the foam.
    // It runs while the box runs and through its tail (so what is in the air comes down); off: nothing.
    const NSPRAY = num('nspray', 120000);
    const WWL = { shA: 0.45, shB: 0.3, rate: 300, mist: 0.04, landFoam: 0.3, landLife: [0.6, 1.2], rNear: 1.6, rFar: 4.0, dNear: 9000, dFar: 2500, tau: 2.5, lamB: 10, bubV: 0.9 };
    for (const [k, v] of params) if (k.startsWith('ww_') && k.slice(3) in WWL && isFinite(+v)) WWL[k.slice(3)] = +v;      // (test: ?ww_rate=50)
    WWL.shC = 1 - WWL.shA - WWL.shB;
    const TEARSH = [0.6, 2.4, 0.5];
    const sprayBuf = storage(NSPRAY * 32);
    const spUBO = device.createBuffer({ size: 48, usage: BUw.UNIFORM | BUw.COPY_DST });
    const spF = new Float32Array(12);
    const sprayWGSL = /* wgsl */`
      ${SIM}
      // size says what it is: 0..3 a drop in the air (bigger number, bigger drop); below 0 a puff of mist (minus the life
      // it started with); 10..20 a fleck of foam afloat (10 + its size 0..1; vel.y holds the life it started with); 20..30 a bubble
      struct Spray { pos: vec3f, life: f32, vel: vec3f, size: f32 };
      struct SP { a: vec4f, b: vec4f, c: vec4f };      // a: seconds, wind x, z, seed | b: shedding on, the box's water counts, how much of the shedding is let through (0..1), - | c: solver origin x, floor y, z (world)
      @group(0) @binding(0) var<uniform> S: Sim;
      @group(0) @binding(1) var<storage, read> particles: array<Particle>;
      @group(0) @binding(2) var<storage, read> hfState: array<vec4f>;
      @group(0) @binding(3) var<storage, read_write> deposit: array<atomic<i32>>;
      @group(0) @binding(4) var<storage, read_write> spray: array<Spray>;
      @group(0) @binding(5) var<storage, read> visIdx: array<u32>;
      @group(0) @binding(6) var<storage, read> visArgs: array<u32>;
      @group(0) @binding(7) var<storage, read> gridV: array<vec4f>;
      @group(0) @binding(8) var<storage, read> hfVel: array<vec4f>;
      @group(0) @binding(9) var<uniform> SPU: SP;
      @group(0) @binding(10) var heightTex: texture_2d<f32>;
      ${CELLIDX}
      ${BODYFN}
      fn hfIndex(xz: vec2f) -> i32 { return i32(hfCell(xz)); }
      fn surfOf(h: vec4f) -> f32 { return S.p1.z + h.x; }
      // the land under a point of the solver's frame, in that frame (the meadow's hAt)
      fn bedS(xz: vec2f) -> f32 {
        let g = (xz + SPU.c.xz - ${f1(HM_MIN)}) / ${f1(HM_CELL)} - 0.5;
        let fl = floor(g); let f = g - fl; let i = vec2i(fl); let mx = vec2i(${HM_N - 1});
        let a = textureLoad(heightTex, clamp(i, vec2i(0), mx), 0).x;
        let b = textureLoad(heightTex, clamp(i + vec2i(1, 0), vec2i(0), mx), 0).x;
        let c = textureLoad(heightTex, clamp(i + vec2i(0, 1), vec2i(0), mx), 0).x;
        let d = textureLoad(heightTex, clamp(i + vec2i(1, 1), vec2i(0), mx), 0).x;
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y) - SPU.c.y;
      }
      fn gridVel(p: vec3f) -> vec4f {
        let rel = p.xz - S.win.xy;
        if (SPU.b.y < 0.5 || rel.x < 0.0 || rel.y < 0.0 || rel.x >= S.win.z || rel.y >= S.win.z) { return vec4f(0.0); }
        let g = toGrid(p, S.win.w) - 0.5;
        let i0 = vec3i(floor(g)); let f = g - vec3f(i0);
        var v = vec3f(0.0); var ws = 0.0;
        for (var k = 0; k < 8; k++) {
          let o = vec3i(k & 1, (k >> 1) & 1, (k >> 2) & 1);
          let c = i0 + o;
          if (c.y < 0 || c.y >= S.grid.y) { continue; }
          let q = gridV[cellIndex(c)];
          if (q.w < 0.3 * S.p0.w) { continue; }
          let w3 = mix(1.0 - f, f, vec3f(o));
          let w = w3.x * w3.y * w3.z;
          v += w * q.xyz; ws += w;
        }
        if (ws < 1e-3) { return vec4f(0.0); }
        let edge = clamp(min(min(rel.x, rel.y), S.win.z - max(rel.x, rel.y)) / S.win.w, 0.0, 1.0);
        return vec4f(v / ws * (S.win.w / 0.01), clamp(2.0 * ws, 0.0, 1.0) * edge);
      }
      // the sheet's height and flow, smoothly between its points (read at one point, foam stood in flat squares)
      fn hfAt(xz: vec2f) -> vec4f {
        let NH = i32(S.hf.z);
        let g = xz / S.ballVel.w - 0.5;
        let i0 = vec2i(floor(g)); let f = g - vec2f(i0);
        let x0 = wrapi(i0.x, NH); let x1 = wrapi(i0.x + 1, NH); let y0 = wrapi(i0.y, NH); let y1 = wrapi(i0.y + 1, NH);
        return mix(mix(hfState[u32(y0 * NH + x0)], hfState[u32(y0 * NH + x1)], f.x), mix(hfState[u32(y1 * NH + x0)], hfState[u32(y1 * NH + x1)], f.x), f.y);
      }
      fn surfAt(xz: vec2f) -> f32 { return surfOf(hfAt(xz)); }
      fn flowAt(xz: vec2f) -> vec2f {
        let NH = i32(S.hf.z);
        let g = xz / S.ballVel.w - 0.5;
        let i0 = vec2i(floor(g)); let f = g - vec2f(i0);
        let x0 = wrapi(i0.x, NH); let x1 = wrapi(i0.x + 1, NH); let y0 = wrapi(i0.y, NH); let y1 = wrapi(i0.y + 1, NH);
        return mix(mix(hfVel[u32(y0 * NH + x0)].xy, hfVel[u32(y0 * NH + x1)].xy, f.x), mix(hfVel[u32(y1 * NH + x0)].xy, hfVel[u32(y1 * NH + x1)].xy, f.x), f.y);
      }
      var<private> seed: u32;
      fn rnd() -> f32 { seed = pcg(seed); return u01(seed); }
      fn cellRnd(c: vec2i) -> f32 { return u01(pcg((u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u))); }
      fn patchN(p: vec2f) -> f32 {
        let i = vec2i(floor(p)); var f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(cellRnd(i), cellRnd(i + vec2i(1, 0)), f.x), mix(cellRnd(i + vec2i(0, 1)), cellRnd(i + vec2i(1, 1)), f.x), f.y);
      }
      // foam lies in lace: a pattern of bubble rafts and the open water between (two sizes of smooth bumps)
      fn lace(xz: vec2f) -> f32 { return 0.6 * patchN(xz * 9.0) + 0.4 * patchN(xz * 23.0 + 7.3); }
      // (round 2) flecks from landing drops and surfacing bubbles are taken in the same lace: more where the pattern is
      // high, none where it is low, so a landing leaves rafts and open water between, not a carpet or a line
      fn laceW(xz: vec2f) -> f32 { return ${num('wlacek', 1.8).toFixed(2)} * smoothstep(${num('wlace0', 0.42).toFixed(2)}, 0.78, lace(xz)); }
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= arrayLength(&spray)) { return; }
        var s = spray[id.x];
        let dt = SPU.a.x; let dx = S.win.w;
        if (dt <= 0.0) { return; }
        seed = pcg(id.x * 9973u + u32(SPU.a.w) * 6151u + 5u);
        let wind = vec3f(SPU.a.y, 0.0, SPU.a.z);
        if (s.life > 0.0) {
          let surf = surfAt(s.pos.xz);
          if (s.size >= 20.0) {
            // ---- a bubble: it rises, and the water round it carries it along
            let gv = gridVel(s.pos);
            let rise = 0.16 + 0.22 * fract(s.size);
            s.vel += (gv.xyz * gv.w + vec3f(0.0, rise, 0.0) - s.vel) * (1.0 - exp(-10.0 * dt));
            s.pos += s.vel * dt; s.life -= dt;
            let bed = bedS(s.pos.xz);
            s.pos.y = max(s.pos.y, bed + 0.01);
            if (bed > surf - 0.01) { s.life = 0.0; }
            else if (s.pos.y > surf - 0.003) {
              // at the surface it lies a while as a fleck of foam, then bursts (a trail behind him); some add to the
              // foam the sheet carries, which spreads and drifts, so the trail has a soft body round its grains
              if (rnd() < ${num('wbfoam', 0.35).toFixed(2)}) { atomicAdd(&deposit[hfIndex(s.pos.xz)], 65536); }
              let l = 0.8 + 2.0 * rnd();
              if (rnd() < 0.6 * laceW(s.pos.xz)) { s.size = 10.0 + fract(s.size); s.life = l; s.vel = vec3f(s.vel.x, l, s.vel.z); s.pos.y = surf; }
              else { s.life = 0.0; }
            }
          } else if (s.size >= 10.0) {
            // ---- a fleck of foam: it floats, and drifts with the water under it; on dry land it is gone
            let gv = gridVel(s.pos - vec3f(0.0, 0.6 * dx, 0.0));
            let fl = mix(flowAt(s.pos.xz), gv.xz, gv.w);
            // (each fleck also has a slow drift of its own, so they spread from where they were born instead of
            // gathering on the lines where the flow meets, which drew the trail as a few chalk lines)
            let hs = pcg(id.x * 747796405u + 12345u);
            let ha = u01(hs) * 6.2831853; let hm = ${num('wfdrift', 0.05).toFixed(3)} * (0.3 + 0.7 * u01(pcg(hs)));
            let v2 = mix(s.vel.xz, fl + wind.xz * 0.02 + hm * vec2f(cos(ha), sin(ha)), 1.0 - exp(-5.0 * dt));
            s.pos.x += v2.x * dt; s.pos.z += v2.y * dt;
            s.pos.y = surfAt(s.pos.xz);
            s.vel = vec3f(v2.x, s.vel.y, v2.y);
            s.life -= dt;
            if (bedS(s.pos.xz) > s.pos.y - 0.01) { s.life = 0.0; }
          } else {
            // ---- in the air. Mist is stopped by the air within a fraction of a second and carried down the wind;
            // drops fly on, the small ones slowed more than the big ones
            let mist = s.size < 0.0;
            s.vel += (wind - s.vel) * (1.0 - exp(-select(min(0.9 / max(s.size, 0.05), 5.0), 4.5, mist) * dt));
            s.vel.y -= 9.81 * dt * select(1.0, 0.28, mist);
            s.pos += s.vel * dt; s.life -= dt;
            let hw2 = hfAt(s.pos.xz);
            let surf2 = surfOf(hw2);
            let bed = bedS(s.pos.xz);
            if (s.pos.y < max(surf2, bed)) {
              if (mist || bed > surf2 - 0.01) { s.life = 0.0; }      // (on dry land a drop is just gone)
              else {
                let h2 = hfIndex(s.pos.xz);
                // (a drop that only hopped, shed by a heap of water and back in it a tenth of a second later, leaves no
                // mark: a run through the shallows sheds those by the hundred thousand, and each left a fleck: a white carpet)
                let hard = smoothstep(${f1(num('wland0', 0.8))}, ${f1(num('wland1', 1.8))}, -s.vel.y);      // (0.8 m/s: it fell 3 cm; 1.8: 16 cm)
                if (s.size > 1.2 && rnd() < hard) { atomicAdd(&deposit[h2], 65536); }      // a fat drop adds to the foam lying there
                if (rnd() < ${WWL.landFoam.toFixed(2)} * hard * laceW(s.pos.xz)) {
                  let l = ${WWL.landLife[0].toFixed(2)} + ${WWL.landLife[1].toFixed(2)} * rnd();
                  s.size = 10.0 + rnd(); s.life = l; s.vel = vec3f(s.vel.x * 0.25, l, s.vel.z * 0.25); s.pos.y = surf2;
                } else { s.life = 0.0; }
              }
            }
          }
          if (!(abs(s.pos.x) + abs(s.pos.y) + abs(s.pos.z) < 1e4)) { s.life = 0.0; }
        } else {
          // ---- a free slot looks for something to become
          let pick = rnd();
          let cnt = select(0u, visArgs[1], SPU.b.x > 0.5);
          if (pick < ${WWL.shA.toFixed(3)}) {
            if (cnt > 0u) {
              // shed by water in the air: the faster it moves and the further clear of the water, the more tears away
              seed = pcg(seed);
              let vtag = visIdx[seed % cnt];
              let p = particles[vtag & ${VMASK}u];
              let torn = f32(vtag >> ${VBITS}u) / ${2 ** (32 - VBITS) - 1}.0;
              let hw = hfAt(p.pos.xz);
              // (measured from the lower of the sheet and the still level: the ring of water thrown up round him
              // when he lands is copied into the sheet, and would otherwise count as lying on the water)
              let above = (p.pos.y - min(surfOf(hw), S.p1.z)) / dx;
              let v = p.vel * (dx / 0.01);
              let sp = length(v);
              let relp = p.pos.xz - S.win.xy;
              let dEp = min(min(min(relp.x, S.win.z - relp.x), min(relp.y, S.win.z - relp.y)), 0.5 * S.win.z - length(relp - vec2f(0.5 * S.win.z)));
              // (nor from water still on him, carried by an arm or the cloak: it tears off once it has left him)
              let inZone = select(0.0, 1.0, (dEp > S.p1.w || p.kind > 0.5) && bodyDist(p.pos) > ${num('wshb', 2.5).toFixed(2)} * dx);
              var lam = ${WWL.rate.toFixed(1)} * smoothstep(0.7, 2.6, sp) * smoothstep(0.5, 2.0, above) * pow(max(p.aux, 0.125), 0.3333) * inZone;
              lam *= ${TEARSH[0].toFixed(2)} + ${TEARSH[1].toFixed(2)} * torn;
              lam *= SPU.b.z;      // (the governor: water kept in the air for seconds on end by his running sheds less, see encodeSpray)
              if (p.kind < 1.5 && rnd() < lam * dt * f32(cnt) * ${(1 / (NSPRAY * WWL.shA)).toExponential(4)}) {
                let a = rnd() * 6.2831853; let zc = rnd() * 2.0 - 1.0; let r = rnd(); let r5 = rnd(); let cls = rnd();
                let rv = vec3f(sqrt(1.0 - zc * zc) * cos(a), zc, sqrt(1.0 - zc * zc) * sin(a));
                s.pos = p.pos + rv * 0.7 * dx * pow(max(p.aux, 0.125), 0.3333);
                if (cls < ${WWL.mist.toFixed(3)}) {
                  s.vel = v * (0.45 + 0.4 * r) + rv * (0.15 * sp + 0.2) + vec3f(0.0, 0.3, 0.0);
                  s.life = 0.5 + 0.9 * r5; s.size = -s.life;
                } else {
                  s.vel = v * (0.8 + 0.35 * r) + rv * (0.25 * sp + 0.3);
                  s.life = 0.4 + 1.0 * r;
                  s.size = 0.15 + 2.4 * r5 * r5 * r5 * r5;      // mostly fine drops, a few fat ones
                  if (rnd() < torn * ${TEARSH[2].toFixed(2)}) { s.size = 0.9 + 1.5 * r5 * r5; s.vel = v * (0.9 + 0.15 * r) + rv * (0.12 * sp + 0.15); }
                }
              }
            }
          } else if (pick < ${(WWL.shA + WWL.shB).toFixed(3)}) {
            // bubbles: where water is driven fast under the surface (his legs, a jet falling back) it drags air down
            seed = pcg(seed);
            let p = particles[seed % u32(S.grid.w)];
            if (SPU.b.x > 0.5 && p.kind < 0.5) {
              let v = p.vel * (dx / 0.01);
              let sp = length(v);
              if (p.pos.y < surfAt(p.pos.xz) - 0.6 * dx && sp > ${WWL.bubV.toFixed(2)}
                  && rnd() < ${(WWL.lamB * NT / (NSPRAY * WWL.shB)).toFixed(3)} * dt * smoothstep(${WWL.bubV.toFixed(2)}, ${(2 * WWL.bubV).toFixed(2)}, sp)) {
                let a = rnd() * 6.2831853; let zc = rnd() * 2.0 - 1.0; let r = rnd();
                let rv = vec3f(sqrt(1.0 - zc * zc) * cos(a), zc, sqrt(1.0 - zc * zc) * sin(a));
                // (scattered a little round where the leg passed, so the trail is a band, not a line per leg)
                let sc = sqrt(rnd()) * ${num('wbscat', 0.07).toFixed(3)}; let sa = rnd() * 6.2831853;
                s.pos = p.pos + rv * 0.6 * dx + vec3f(cos(sa) * sc, 0.0, sin(sa) * sc);
                s.vel = v * 0.6;
                s.life = 0.8 + 1.8 * r; s.size = 20.0 + rnd();
              }
            }
          } else {
            // foam: wherever foam lies on the water it is made of flecks, scattered as thickly as it is dense, in lace
            let near = rnd() < 0.7;
            let a = rnd() * 6.2831853;
            let rr = sqrt(rnd()) * select(${WWL.rFar.toFixed(2)}, ${WWL.rNear.toFixed(2)}, near);
            let xz = S.win.xy + 0.5 * S.win.z + rr * vec2f(cos(a), sin(a));
            let hi = hfIndex(xz);
            let hw = hfState[hi];
            let pf = select(${(WWL.dFar / WWL.tau * Math.PI * WWL.rFar ** 2 / (NSPRAY * WWL.shC * 0.3)).toFixed(4)}, ${(WWL.dNear / WWL.tau * Math.PI * WWL.rNear ** 2 / (NSPRAY * WWL.shC * 0.7)).toFixed(4)}, near);
            let fhit = hfVel[hi].z;      // (how much water has just landed here)
            let bed = bedS(xz);
            if (bed < surfOf(hw) - 0.02) {
              if (fhit > 0.25 && rnd() < pf * dt * min(fhit, 2.0) * 0.8) {
                // water landing punches the foam under: a cloud of bubbles that rise again
                let fl = hfVel[hi].xy;
                s.pos = vec3f(xz.x, surfOf(hw) - 0.015 - 0.09 * rnd(), xz.y);
                s.vel = vec3f(fl.x, 0.0, fl.y); s.life = 0.6 + 1.0 * rnd(); s.size = 20.0 + rnd();
              } else if (rnd() < pf * dt * smoothstep(0.05, 0.9, hw.z) * ${num('wfleck', 0.6).toFixed(3)}) {
                // (taken in where the lace pattern is above a threshold that falls as the foam thickens: rafts, then lace, then a few flecks)
                if (lace(xz) > 0.80 - 0.25 * min(hw.z, 1.0)) {
                  let l = ${(0.5 * WWL.tau).toFixed(2)} + ${WWL.tau.toFixed(2)} * rnd();
                  let fl = flowAt(xz);
                  s.pos = vec3f(xz.x, surfAt(xz), xz.y);
                  s.vel = vec3f(fl.x, l, fl.y); s.life = l; s.size = 10.0 + rnd() * min(1.0, 0.4 + hw.z);
                }
              }
            }
          }
        }
        // (it counts itself: drops and mist in the air, and flecks afloat)
        if (s.life > 0.0) { if (s.size < 10.0) { atomicAdd(&deposit[${NH * NH}], 1); } else if (s.size < 20.0) { atomicAdd(&deposit[${NH * NH + 1}], 1); } }
        spray[id.x] = s;
      }
    `;
    const lSpray = bgl([{ binding: 0, visibility: VCF, buffer: { type: 'uniform' } }, eS(1), eS(2), eS(3, false), eS(4, false), eS(5), eS(6), eS(7), eS(8),
      { binding: 9, visibility: VCF, buffer: { type: 'uniform' } }, { binding: 10, visibility: VCF, texture: { sampleType: 'unfilterable-float' } }]);
    const pSpray = cpipe(lSpray, sprayWGSL, 'w-spray');
    const bgSpray = bgw(lSpray, [{ buffer: simUBO, offset: MAXSUB * SLOT, size: SIMBYTES }, bf(particleBuf), bf(hfBuf), bf(depositBuf), bf(sprayBuf), bf(visBuf), bf(argsBuf), bf(gridVBuf), bf(hfVelBuf), bf(spUBO), heightTex.createView()]);
    // The governor (round 2). A splash sheds all the spray it can: 30,000 drops for the moment of a landing. Running
    // through the shallows keeps water in the air for as long as he runs, and shedding like that without end the spray
    // stood at 30,000 to 60,000 drops, each leaving a fleck where it fell: a white carpet round him. So the spray has a
    // store to spend (SPB.cap, in drops x seconds) that fills at SPB.fill a second and is spent by every drop in the air:
    // a burst (a landing, the first strides of a run) passes untouched, and a run that goes on settles at about
    // SPB.fill drops. The white water counts its own drops and flecks into two spare numbers at the end of
    // depositBuf; they are copied to ctr[9] and ctr[10] and come back with the solver's counters (stats.sprayN, fleckN).
    const SPB = { cap: num('wspcap', 30000), fill: num('wspfill', 8000), store: num('wspcap', 30000) };
    function encodeSpray(enc, dt, shed) {
      SPB.store = Math.max(0, Math.min(SPB.cap, SPB.store + dt * (SPB.fill - (live() ? stats.sprayN || 0 : 0))));
      stats.shedK = wprof.noGov ? 1 : Math.min(1, SPB.store / (0.3 * SPB.cap));
      spF.set([dt, wx.wind[0], wx.wind[1], st.frame % 8000000, shed ? 1 : 0, shed ? 1 : 0, stats.shedK, 0, WO[0], YB, WO[1], 0]);
      device.queue.writeBuffer(spUBO, 0, spF);
      if (wprof.noSpray) return;
      enc.clearBuffer(depositBuf, NH * NH * 4, 8);
      const p = cpass(enc, 'spray');
      p.setPipeline(pSpray); p.setBindGroup(0, bgSpray); p.dispatchWorkgroups(Math.ceil(NSPRAY / 64));
      p.end();
      enc.copyBufferToBuffer(depositBuf, NH * NH * 4, ctrBuf, 36, 8);
    }
    // Bubbles are drawn in the main pass, before the lake (so its surface tints them). Drops, mist and flecks are drawn
    // after it, on the finished picture and after the water in the air has been laid over it (drawPost), so they stand
    // in front of that water or show dimly through it, as in hybrid.js; what stands in front of them in the main
    // pass is found in its depth, in the shader. Drops are small bright beads, streaked by their motion; mist a faint
    // haze; flecks lie flat on the water, white where the sun is on them, in the meadow's light. None is drawn smaller
    // than a pixel: smaller ones are drawn at a pixel and fainter, so fine spray reads as a glitter, not as nothing.
    // (round 3, track A: how many drops each drawn drop stands for, URL wdk; mist's strength, URL wma)
    const WDK = num('wdk', 4), WMA = num('wma', 0.04);
    const sdUBO = device.createBuffer({ size: 48, usage: BUw.UNIFORM | BUw.COPY_DST });
    const sdF = new Float32Array(12);
    const LSD = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ] });
    const LSDo = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: MSAA > 1 } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
    ] });
    const sprayDrawWGSL = (over) => /* wgsl */`
      ${G0}
      ${SCENE}
      ${FOAMLIGHT}
      ${WHITEW}
      struct Spray { pos: vec3f, life: f32, vel: vec3f, size: f32 };
      struct SD { o: vec4f, k: vec4f, t: vec4f };      // where the solver's frame stands in the world (x, y, z); how much shows | test view, test: a kind left out, the layer of water in the air is there, near plane | test: 1 draws as before round 4 (wprof.sdold)
      @group(2) @binding(0) var<uniform> D: SD;
      @group(2) @binding(1) var<storage, read> spray: array<Spray>;
      ${over ? SCENEZ(2, 2) + '\n      @group(2) @binding(3) var waterLin: texture_2d<f32>;' : ''}
      struct SV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) wp: vec3f, @location(2) @interpolate(flat) kind: f32, @location(3) @interpolate(flat) a: f32,
        @location(4) @interpolate(flat) rpx: f32, @location(5) @interpolate(flat) lit: vec4f, @location(6) @interpolate(flat) air: vec4f };
      fn spr(vi: u32, ii: u32, under: bool) -> SV {
        var o: SV; o.pos = vec4f(2.0, 2.0, 2.0, 1.0); o.uv = vec2f(0.0); o.wp = vec3f(0.0); o.kind = 0.0; o.a = 0.0; o.rpx = 1.0;
        o.lit = vec4f(0.0); o.air = vec4f(0.0);
        let s = spray[ii];
        if (s.life <= 0.0 || (s.size >= 20.0) != under) { return o; }
        let wp = s.pos + D.o.xyz;
        // (round 4, after the check: the light on it and the air in front of it, worked out once a drop here and not for
        // each of its pixels: a landing's tens of thousands of drops, a few pixels each, made the frames after it 2 to 3
        // ms dearer, most of it the cloud shade, the two shadow maps and the sky in front taken again in every pixel.
        // A drop or a cloud of drops is a few centimetres at most: its light does not change across it)
        { let sh = cloudShade(wp) * shadowAt(wp); o.lit = vec4f(whiteLit(normalize(U.camPos.xyz - wp), sh, 0.5), sh); o.air = vec4f(airColor(wp), airAmount(wp)); }
        let c = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
        let dist = max(dot(wp - U.camPos.xyz, U.camFwd.xyz), 0.05);
        let px = dist / U.res.z;                   // one pixel, in metres, at this distance
        // (the least size drawn, in pixels: on the finished picture there is one sample a pixel, and a disc must always cover one)
        let least = ${over ? '0.75' : '0.6'};
        var r = 0.0; var a = 1.0; var q = wp;
        if (s.size >= 20.0) {
          r = 0.0015 + 0.003 * fract(s.size); a = 0.5 * clamp(s.life * 2.0, 0.0, 1.0); o.kind = 3.0;
        } else if (s.size >= 10.0) {
          // a fleck: a disc lying on the water, fading as it bursts
          // (3 mm to 1.5 cm, soft: grains of a raft, not sharp dots; sharp 2 to 8 mm dots in a line read as chalk)
          r = 0.003 + 0.012 * fract(s.size) * fract(s.size);
          // (and coming in over its first third of a second: flecks are born in a thin line along the ring a landing throws
          // up, and at full strength from their first frame they drew that line as a crisp white wiggle)
          a = 0.42 * smoothstep(0.0, 0.6, s.life) * smoothstep(0.0, ${num('wfin', 0.35).toFixed(2)}, s.vel.y - s.life);
          o.kind = 2.0;
          // (flecks are the grains of the foam's rafts: bright where the lake's own shader draws a raft, faint over the
          // open water between rafts (the same two sizes of noise), so a thick fall of them is lace and not a white plate,
          // and a line of them swept together by a ring is broken up)
          let lc = 0.6 * nz(wp.xz * 1.9 + vec2f(0.37, 0.11)).g + 0.4 * nz(wp.xz * 4.3).b;
          a *= mix(${num('wflo', 0.22).toFixed(2)}, 1.0, smoothstep(0.50, 0.70, lc));
          // (and thin on water that stands well above the lake's level: the ring a landing throws up sweeps the flecks
          // already afloat together on its crest, and at full strength they drew that crest as a crisp white line)
          a *= 1.0 - ${num('wfcr', 0.85).toFixed(2)} * smoothstep(0.025, 0.09, wp.y - YW);
          // (and a young fleck is a wider, fainter puff, its whitening spread over a few centimetres: the flecks a landing
          // makes are all born along one ring, and even coming in slowly they drew it as a thin bright thread)
          // (so is one that the water is sweeping along fast: the ring a landing throws up gathers the flecks afloat
          // on its crest and carries them out, and drawn as grains they made that crest a thin bright line)
          let sp = max(${num('wfsp', 0.07).toFixed(3)} * (1.0 - smoothstep(0.0, ${num('wfsa', 0.8).toFixed(2)}, s.vel.y - s.life)),
            ${num('wfsv', 0.08).toFixed(3)} * smoothstep(${num('wfv0', 0.2).toFixed(2)}, ${num('wfv1', 0.6).toFixed(2)}, length(s.vel.xz)));
          let r1 = sqrt(r * r + sp * sp);
          a *= max(r * r / (r1 * r1), ${num('wfsm', 0).toFixed(2)}); r = r1;      // (the same whitening, spread: a dense fall of them no longer piles up to a white plate)
          let rr = max(r, (least + 0.1) * px);
          a *= (r * r) / (rr * rr);
          q = wp + vec3f(c.x * rr, 0.002, c.y * rr);
          o.pos = U.viewProj * vec4f(q, 1.0); o.uv = c; o.wp = wp; o.a = a * D.o.w; o.rpx = rr / px;
          return o;
        } else if (s.size < 0.0) {
          let age = 1.0 - s.life / max(-s.size, 0.05);
          r = 0.02 + 0.07 * age; a = ${f1(WMA)} * smoothstep(0.0, 0.2, age) * (1.0 - age) * (1.0 - age); o.kind = 1.0;
          // (round 4: and thinner the further from him: see the drops below)
          if (D.t.x < 0.5) { a *= 1.0 - ${f1(num('wmf', 0.5))} * smoothstep(${f1(num('wdf0', 0.9))}, ${f1(num('wdf1', 3.0))}, length(wp.xz - U.player.xz)) * U.player.w; }
        } else {
          // A drop seen from a few metres is far under a pixel. Each one stands for a little cloud of WDK drops
          // (a footfall throws litres of water as drops of a millimetre or two: hundreds of thousands, where the
          // white water has a few thousand), drawn as a soft disc with the whole cloud's area of cover, so that many
          // add up to the right whiteness. Close to the eye, where a drop is itself a few pixels across, it is one drop,
          // drawn as a tiny lens (lw, passed on in its kind).
          r = 0.0007 + 0.0011 * s.size; a = smoothstep(0.0, 0.1, s.life);
          let lw = smoothstep(0.7, 2.0, r / px);
          // (round 4: and fewer the further from him it is: the fine drops that make up most of a cloud's count slow in
          // the air within a stride and fall back near where they were made; those thrown far are the few big ones.
          // Each standing for WDK drops wherever it flew, a sprint drew a broad grey-white haze behind him, like fog)
          // (round 4, after the check: and fewer the higher it is over the still water, for the same reason: what reaches
          // his knees and hips is the few big drops thrown hardest, and only some of the clouds there are drawn at all
          // (wdh: the share left out at the most). Each standing for WDK there, running shin deep the falling drops in
          // front of his legs drew his trousers in a mottled grey static from shin to hip; the low crown at his feet,
          // where the fine drops are, is drawn as before)
          let hgt = select(smoothstep(${f1(num('wdh0', 0.12))}, ${f1(num('wdh1', 0.45))}, wp.y - ${f1(YW)}) * U.player.w, 0.0, D.t.x > 0.5);
          if (fract(sin(f32(ii) * 12.9898) * 43758.5453) < ${f1(num('wdh', 0.75))} * hgt * (1.0 - lw)) { return o; }
          let far = select(max(smoothstep(${f1(num('wdf0', 0.9))}, ${f1(num('wdf1', 3.0))}, length(wp.xz - U.player.xz)) * U.player.w, hgt), 0.0, D.t.x > 0.5);
          let rp = r * sqrt(mix(mix(${f1(WDK)}, 1.0, far), 1.0, lw));     // the radius of the cloud's whole cover
          // (drawn this wide, a little open; round 3 after the checks: 2.2 rather than 1.6, and at least 1.3 pixels
          // across (see least), as softer and fainter dots of the same whole cover: sharp ones over the red cloak read as
          // white polka dots printed on it)
          let rs = mix(rp * ${f1(num('wdspread', 2.2))}, r, lw);
          a *= mix((rp * rp) / (rs * rs), 0.85, lw); r = rs; o.kind = 0.4 * lw;
        }
        var rr = max(r, select(least, ${f1(num('wdleast', 1.3))}, o.kind < 0.2) * px);
        a *= min((r * r) / (rr * rr), 1.0);
        var R = U.camRight.xyz; var Up = U.camUp.xyz;
        var e = vec2f(rr, rr);
        let old = D.t.x > 0.5;
        if (o.kind < 0.5) {
          // a drop is streaked along its path over a sixtieth of a second, across the eye
          // (round 4: and never longer than wdsl metres: sprinting, drops thrown at 8 to 10 m/s drew streaks a hand long
          // reaching far across the near water, which read as rain)
          let vv = s.vel - U.camFwd.xyz * dot(s.vel, U.camFwd.xyz);
          let l = select(min(length(vv) / 60.0, ${f1(num('wdsl', 0.06))}), length(vv) / 60.0, old);
          if (l > rr) { Up = vv / length(vv); R = normalize(cross(Up, U.camFwd.xyz)); e = vec2f(rr, 0.5 * l + rr); a *= rr / (0.5 * l + rr); }
        }
        // (round 4: no little cloud of drops is drawn denser than wdpk at its middle (fs: twice a there). A denser one is
        // drawn longer along its streak (up to wdst times), a little wider (up to wdw times the area), and what is left
        // over is dropped: fainter. Near the eye a cloud is a few pixels across and was drawn up to 0.4 dense: running
        // shin deep, his trousers and cloak were peppered hip to foot with white dots like snow-camouflage cloth; a
        // drop that near is a faint streak, a glint or nothing against cloth. And where many lay one over another, at
        // his feet and in a landing, they piled up to a soft glowing white ball that hid the real water's beads and
        // threads under it. Spread out with their whole cover kept, they made the ball wider and smoother still: so
        // the cover over the cap is let go, the dots stay small and faint, and a pile of them stays grainy)
        if (s.size >= 0.0 && s.size < 10.0 && !old) {
          let lw = o.kind / 0.4;
          let pk = a * mix(2.0, 1.0, lw);
          let g = mix(max(pk / ${f1(num('wdpk', 0.2))}, 1.0), 1.0, lw);
          // (stretched no longer than the longest streak: see wdsl)
          let gs = select(1.0, clamp(min(g, ${f1(num('wdst', 3.0))}), 1.0, max(1.0, (0.5 * ${f1(num('wdsl', 0.06))} + e.x) / e.y)), e.y > 1.5 * e.x);
          let gw = clamp(g / gs, 1.0, ${f1(num('wdw', 2.0))});
          if (D.t.w < 0.5) { e = vec2f(e.x, e.y * gs) * sqrt(gw); }      // (test: wprof.sdtight 1 leaves the clouds unspread)
          a /= g;
        }
        // (test: wprof.sdhide 1 or 2 leaves out the drops or the mist here, before they are drawn: see fs)
        if (D.k.y > 0.5 && abs(D.k.y - 1.0 - select(0.0, 1.0, o.kind > 0.5)) < 0.5) { return o; }
        q = wp + R * c.x * e.x + Up * c.y * e.y;
        o.pos = U.viewProj * vec4f(q, 1.0); o.uv = c; o.wp = wp; o.a = a * D.o.w; o.rpx = rr / px;
        return o;
      }
      @vertex fn vsUnder(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SV { return spr(vi, ii, true); }
      @vertex fn vsOver(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SV { return spr(vi, ii, false); }
      @fragment fn fs(i: SV) -> @location(0) vec4f {
        let r2 = dot(i.uv, i.uv);
        if (r2 > 1.0) { discard; }
        // (test: wprof.sdhide 1..4 leaves out drops, mist, flecks or bubbles)
        if (D.k.y > 0.5 && abs(D.k.y - 1.0 - select(select(select(0.0, 1.0, i.kind > 0.5), 2.0, i.kind > 1.5), 3.0, i.kind > 2.5)) < 0.5) { discard; }
        ${over ? `// hidden by what stands in front of it in the main pass: the share of the pixel's samples that are nearer the eye
        let ip = vec2i(i.pos.xy);
        var vis = 0.0;
        for (var k = 0; k < ZSAMPLES; k++) { vis += select(0.0, ${(1 / (MSAA > 1 ? MSAA : 1)).toFixed(4)}, i.pos.z > sceneRaw(ip, k)); }
        if (vis <= 0.0) { discard; }
        // and dim behind water in the air that is nearer the eye (flecks lie on the lake under the water heaped on it: more leeway)
        if (D.k.z > 0.5) {
          let zf = textureLoad(waterLin, clamp(ip / 2, vec2i(0), vec2i(textureDimensions(waterLin)) - 1), 0).r;
          let lee = select(0.10, 0.30, i.kind > 1.5);
          vis *= 1.0 - 0.8 * smoothstep(lee, lee + 0.25, D.k.w / i.pos.z - zf);
          // (round 4: and fainter where they lie in that water itself, within a few centimetres of its face: that is
          // where the drops are torn off, and the water there is drawn white and beaded where it tears. The two together
          // piled into a soft glowing white ball in a landing and at his feet, with the beads and threads lost under it)
          if (i.kind < 1.5 && D.t.x < 0.5) { vis *= 1.0 - ${f1(num('wdin', 0.35))} * (1.0 - smoothstep(0.04, 0.15, abs(D.k.w / i.pos.z - zf))); }
        }` : 'let vis = 1.0;'}
        let L = U.sunDir.xyz;
        let sh = i.lit.w;      // (see spr)
        let V = normalize(U.camPos.xyz - i.wp);
        var c = vec3f(0.0); var a = i.a * vis;
        if (i.kind > 2.5) {
          // a bubble under the water: a pale point, the lake's surface tints it
          c = foamLight(0.5, sh * 0.3); a *= 1.0 - r2;
        } else if (i.kind > 1.5) {
          // a fleck of foam: matte white, lit by the sun and the sky (kept below the glow)
          c = foamLight(0.62, sh * 0.48 * max(L.y, 0.05)) * 0.82;
          a *= smoothstep(1.0, 0.15, r2);
        } else if (i.kind > 0.5) {
          // mist: a soft haze of fine droplets, lit mostly by the sun (bright with the sun behind it); the sky's
          // light on it is greyed, since many overlapping puffs of the sky's blue add up to a blue column
          // (round 3: lit as the drops are, by whiteLit; its sky part is greyed for the same reason)
          c = i.lit.rgb;
          a *= exp(-3.0 * r2);
        } else {
          // a drop: a tiny lens: what is round it mirrored at its rim (the low sky and the land, greyed: a drop
          // shows a tiny inverted world, not the zenith's blue), the sun caught in it, light through it from behind
          let n = vec3f(i.uv, sqrt(1.0 - r2));
          let up = skyAt(normalize(vec3f(0.5 * n.x, 0.15, 0.5 * n.y)), 0.35);
          let ug = dot(up, vec3f(0.30, 0.50, 0.20));
          let cl = mix(vec3f(ug), up, 0.35) * (0.20 + 0.5 * r2) + sunLight() * sh * (0.30 + 1.6 * pow(max(dot(-V, L), 0.0), 10.0) + 0.6 * max(dot(V, L), 0.0) * 0.4);
          var al = 0.55 + 0.45 * r2;
          ${over ? '// (its edge, softened over a pixel: there is one sample a pixel here)\n          al *= smoothstep(1.0, 1.0 - min(0.9, 1.2 / i.rpx), sqrt(r2));' : ''}
          // (or, further off, a little cloud of drops (see spr): lit as a cloud of drops is, a soft disc)
          let lw = clamp(i.kind / 0.4, 0.0, 1.0);
          c = mix(i.lit.rgb, cl, lw);
          a *= mix(2.0 * (1.0 - r2), al, lw);
        }
        if (D.k.x > 0.5) { c = select(select(select(vec3f(1.0, 0.2, 0.2), vec3f(0.2, 1.0, 0.2), i.kind > 0.5), vec3f(0.2, 0.4, 1.0), i.kind > 1.5), vec3f(1.0, 1.0, 0.2), i.kind > 2.5); a = max(a, 0.6 * vis); }
        let k = clamp(a, 0.0, 1.0);
        // (a cloud of drops sends on most of the light it takes from what is behind it, scattered a little aside: it
        // whitens what is behind, it does not hide it as smoke does. Taken as hiding all it covered, a landing's cloud
        // in shadow, at dusk or against the sun was a dull grey veil over him up to his hat. whide: the share hidden)
        // (round 4: and what a cloud sends towards the eye is at most its own light, whiteLit, however many clouds lie one
        // over another. Each drawn sending k of c while hiding only k * whide of what is behind, overlapping clouds added
        // up to c / whide, over twice their own light: after a few seconds of running the spray at his feet piled into
        // soft glowing white balls. So each sends k * wsend, and wsend / whide is the most they add up to
        // (after the check: wsend 0.95, whide 0.6, so 1.6; at 0.85 and 0.7 a run's splash was a small grey veil, much
        // less white than before round 4. The balls were mostly a landing that threw its water up slowly in one heap:
        // see hitVelAt))
        var hide = 1.0; var send = 1.0;
        if (i.kind < 0.5) { let lw = clamp(i.kind / 0.4, 0.0, 1.0); hide = mix(${f1(num('whide', 0.6))}, 1.0, lw); send = mix(${f1(num('wsend', 0.95))}, 1.0, lw); }
        else if (i.kind < 1.5) { hide = ${f1(num('whide', 0.6))}; send = ${f1(num('wsend', 0.95))}; }
        // (test dials: wprof.sdsend, wprof.sdhidek; and wprof.sdold draws as before round 4)
        if (D.t.y > 0.0 && i.kind < 1.5) { send = mix(D.t.y, 1.0, clamp(i.kind / 0.4, 0.0, 1.0) * step(i.kind, 0.5)); }
        if (D.t.z > 0.0 && i.kind < 1.5) { hide = mix(D.t.z, 1.0, clamp(i.kind / 0.4, 0.0, 1.0) * step(i.kind, 0.5)); }
        if (D.t.x > 0.5) { send = 1.0; hide = select(select(1.0, 0.45, i.kind < 1.5), mix(0.45, 1.0, clamp(i.kind / 0.4, 0.0, 1.0)), i.kind < 0.5); }
        return vec4f(mix(c, i.air.rgb, i.air.w) * k * send, k * hide);
      }
    `;
    const SPBLEND = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
    const pSprayUnder = (() => {
      const m = shader(sprayDrawWGSL(false), 'w-spray-under');
      return device.createRenderPipeline({ label: 'w-spray-under', layout: mkLayout(L0, LScene, LSD), vertex: { module: m, entryPoint: 'vsUnder' },
        fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR, blend: SPBLEND }] },
        primitive: { topology: 'triangle-strip', cullMode: 'none' }, multisample: { count: MSAA },
        depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' } });
    })();
    const pSprayOver = (() => {
      const m = shader(sprayDrawWGSL(true), 'w-spray-over');
      return device.createRenderPipeline({ label: 'w-spray-over', layout: mkLayout(L0, LScene, LSDo), vertex: { module: m, entryPoint: 'vsOver' },
        fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR, blend: SPBLEND }] }, primitive: { topology: 'triangle-strip', cullMode: 'none' } });
    })();
    const bgSD = bgOf(LSD, [sdUBO, sprayBuf]);
    // (bubbles, in the main pass; this also sets what both spray drawings read)
    function drawSpray(p, under) {
      if (st.state === 'off' || wprof.noSpray || wprof.noSprayDraw) return;
      sdF.set([WO[0], YW - st.levelRef, WO[1], st.state === 'on' ? 1 : Math.min(1, st.tail / 2), wprof.sdbg ? 1 : 0, wprof.sdhide || 0, live() && lay.ready && !wprof.noPart ? 1 : 0, NEAR, wprof.sdold ? 1 : 0, wprof.sdsend || 0, wprof.sdhidek || 0, wprof.sdtight || 0]);
      device.queue.writeBuffer(sdUBO, 0, sdF);
      p.setPipeline(pSprayUnder); p.setBindGroup(2, bgSD); p.draw(4, NSPRAY);
    }
    // (drops, mist and flecks, after the main pass: see drawPost)
    function drawSprayOver(p) { p.setPipeline(pSprayOver); p.setBindGroup(2, lay.bgSDo); p.draw(4, NSPRAY); }
    // (test: what the white water holds now: drops, mist, flecks, bubbles, and flecks or bubbles on dry land)
    async function count(near) {
      const rb = device.createBuffer({ size: NSPRAY * 32, usage: BUw.COPY_DST | BUw.MAP_READ });
      const enc = device.createCommandEncoder(); enc.copyBufferToBuffer(sprayBuf, 0, rb, 0, NSPRAY * 32); device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const a = new Float32Array(rb.getMappedRange());
      const r = { spray: 0, mist: 0, fleck: 0, bubble: 0, dry: 0, bad: 0 };
      // (test: count(true) also gives the drops within 1 m of him by height over the still water, 10 cm a step)
      if (near) { r.up = new Array(12).fill(0); r.vy = new Array(8).fill(0); r.vh = new Array(8).fill(0); }
      for (let i = 0; i < NSPRAY; i++) {
        const o = i * 8, life = a[o + 3], size = a[o + 7];
        if (!(life > 0)) continue;
        if (!isFinite(a[o]) || !isFinite(a[o + 1]) || !isFinite(a[o + 2])) { r.bad++; continue; }
        const kind = size >= 20 ? 'bubble' : size >= 10 ? 'fleck' : size < 0 ? 'mist' : 'spray';
        r[kind]++;
        if (near && kind === 'spray' && Math.hypot(a[o] + WO[0] - player.x, a[o + 2] + WO[1] - player.z) < 1) r.up[Math.max(0, Math.min(11, Math.floor((a[o + 1] - st.levelRef) / 0.1)))]++;
        // (and by upward and sideways speed, 0.5 m/s a step, upward from -1 m/s)
        if (near && kind === 'spray' && Math.hypot(a[o] + WO[0] - player.x, a[o + 2] + WO[1] - player.z) < 1) {
          r.vy[Math.max(0, Math.min(7, Math.floor((a[o + 5] + 1) / 0.5)))]++; r.vh[Math.min(7, Math.floor(Math.hypot(a[o + 4], a[o + 6]) / 0.5))]++;
        }
        if (kind === 'fleck' || kind === 'bubble') { if (heightAt(a[o] + WO[0], a[o + 2] + WO[1]) > YW - 0.005) r.dry++; }
      }
      rb.unmap(); rb.destroy();
      return r;
    }

    // ---- the state on the CPU
    const snapMin = (c) => Math.round((c - L / 2) / dx) * dx;
    const win = { cx: 0, cz: 0, minx: 0, minz: 0, pminx: 0, pminz: 0 };
    const stats = { mass8: NP * 8, want8: NP * 8, err8: 0, massNow: NP * 8, wantThen: NP * 8, level: LEVEL0, free: NRES, fine: 0, banked: 0, spawnFail: 0, flow: [0, 0, 0, 0], depthMin: 0, bedOn: false };
    const ball = { on: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, r: 0.16, density: 0.8, hold: 0 };
    const st = { state: 'off', acc: 0, stepNo: 0, frame: 0, reinit: false, levelRef: LEVEL0, levelKnown: false, skipCopy: 0, colPending: false, colWin: null, ctrPending: false, n: 0, gen: 0, ctrGen: 0, tail: 0, tailSim: 0, show: 0, clearSheet: false };
    // (live dials for what his legs do in the shallows: see writeSim)
    const wprof = { capv: CAPVMAX, capvup: CAPVUP, caph0: num('caph0', 1.0), caphk: num('caphk', 1.35), thin0: num('thin0', 2.5), thin1: num('thin1', 5.0), think: num('think', 0.6), thinkFoot: num('thinkfoot', 0.25),
      // (round 4: a landing, see stepSim; landRad, after the check: how fast a landing foot throws the water out, m/s)
      landFat: num('wlandfat', 0.09), landV0: num('wlandv0', 1.5), landV1: num('wlandv1', 3.5), landT: num('wlandt', 0.12), landLeg: num('wlandleg', 0.5), landRad: num('wlandrad', 3.0),
      // (round 4, F2: the most particles split fine at once (0: no limit); the most solver steps in one frame)
      fineMax: num('wfinemax', 0), subMax: num('wsubmax', 3) };
    const SHALLOW = [0.5, 0.62];               // where the bed is less than the first depth (m) under him he is "in the shallows"; more than the second, in deep water (round 1's)
    const CAPHMAX = num('caphmax', 9);         // the most a limb gives the water sideways in the shallows (m/s)
    const FASTV = [num('wfast0', 1.8), num('wfast1', 2.4)];      // from the first speed to the second (m/s) he is "moving fast": above a walk (1.45 in the shallows), so walking keeps the mass control
    const TAILSIM = 1.2;                       // seconds the solver runs on into the tail, while what is in the air comes down (faded out)
    // the solver runs: in the water, and for a moment after he leaves it
    const live = () => st.state === 'on' || (st.state === 'tail' && st.tailSim > 0);
    // the walker's capsules: his body (as the cloak sees it) and his feet, out to the balls of the feet
    const WCAPS = CAPS.concat([['foot_l', 'ball_l', 0.06], ['foot_r', 'ball_r', 0.06]]);
    let capPrev = null, capNow = null;
    const toS = (p) => [p[0] - WO[0], p[1] - YB, p[2] - WO[1]];
    // ---- the bed on the CPU: what the shaders' bedCol gives, column by column, for the columns the box covers now.
    // Kept up as the box moves (only the columns that come in are worked out), it gives the water the box should hold
    // over this bed (stats.want8, in eighths of a particle) and says whether any of the bed rises through the box at all.
    const bedS = (sx, sz) => heightAt(sx + WO[0], sz + WO[1]) - YB;      // the land's height in the solver's frame
    // cells of water the column with these cell numbers holds at the still level (0: sand)
    function colDepth(ix, iz) {
      const b = Math.min(Gy - 2, Math.max(0, Math.floor(bedS((ix + 0.5) * dx, (iz + 0.5) * dx) / dx + 0.5)));
      return LVC - b < DRYC ? 0 : LVC - b;
    }
    const bedTab = { d: new Float32Array(G * G), ix: null, iz: null, sum: 0, nbed: 0 };
    function bedUpdate() {
      const ix = Math.round(win.minx / dx), iz = Math.round(win.minz / dx), t = bedTab;
      if (t.ix !== ix || t.iz !== iz) {
        const all = t.ix === null || Math.abs(ix - t.ix) >= G || Math.abs(iz - t.iz) >= G;
        const md = (a) => ((a % G) + G) % G;
        if (all) { t.sum = 0; t.nbed = 0; }
        for (let x = ix; x < ix + G; x++) {
          const inX = !all && x >= t.ix && x < t.ix + G;
          for (let z = iz; z < iz + G; z++) {
            if (inX && z >= t.iz && z < t.iz + G) continue;
            const k = md(z) * G + md(x), v = colDepth(x, z);
            if (!all) { t.sum -= t.d[k]; if (t.d[k] !== LVC) t.nbed--; }
            t.d[k] = v; t.sum += v; if (v !== LVC) t.nbed++;
          }
        }
        t.ix = ix; t.iz = iz;
      }
      stats.bedOn = t.nbed > 0 && !wprof.noBed;
      stats.want8 = stats.bedOn ? NP * 8 * t.sum / (G * G * LVC) : NP * 8;
    }
    // the least depth of water over the square the box would cover, centred on (x, z) (world)
    function minDepth(x, z) {
      let m = 1e9;
      for (let i = -2; i <= 2; i++) for (let k = -2; k <= 2; k++) m = Math.min(m, YW - heightAt(x + i * L * 0.26, z + k * L * 0.26));
      return m;
    }
    function stepBall(dt) {
      const b = ball, R = b.r, levelRef = st.levelRef;
      if (b.hold > 0) { b.hold -= dt; b.vx = b.vy = b.vz = 0; return; }
      const sub = Math.max(0, Math.min(1, (levelRef - (b.y - R)) / (2 * R)));
      const fv = sub * sub * (3 - 2 * sub);
      let ay = -9.81 + 9.81 * fv / b.density;
      const sp = Math.hypot(b.vx, b.vy, b.vz), kd = fv * 0.19 / (R * b.density), kl = 3.5 * fv;
      const ax = -(kd * sp + kl) * b.vx; ay -= (kd * sp + kl) * b.vy; const az = -(kd * sp + kl) * b.vz;
      const am = 1 / (1 + 0.5 * fv / b.density);
      b.vx += ax * am * dt; b.vy += ay * am * dt; b.vz += az * am * dt;
      b.x += b.vx * dt; b.y += b.vy * dt; b.z += b.vz * dt;
      const fl = Math.max(0, bedS(b.x, b.z));      // (it comes to rest on the bed)
      if (b.y < fl + R) { b.y = fl + R; if (b.vy < 0) b.vy = -0.12 * b.vy; }
    }
    // where the box should stand (solver frame): on the ball if there is one, else just ahead of the walker
    function follow(dead) {
      let tx, tz;
      if (ball.on) { tx = ball.x; tz = ball.z; }
      else { tx = player.x + player.vx * 0.12 - WO[0]; tz = player.z + player.vz * 0.12 - WO[1]; }
      win.cx = Math.max(tx - dead, Math.min(tx + dead, win.cx));
      win.cz = Math.max(tz - dead, Math.min(tz + dead, win.cz));
      win.pminx = win.minx; win.pminz = win.minz;
      win.minx = snapMin(win.cx); win.minz = snapMin(win.cz);
      if (Math.abs(win.minx - win.pminx) > 6 * dx || Math.abs(win.minz - win.pminz) > 6 * dx) { st.reinit = true; win.pminx = win.minx; win.pminz = win.minz; }
    }
    function writeSim(slot, sub, frac, dtF) {
      const o = slot * (SLOT / 4);
      bedUpdate();
      simI[o] = G; simI[o + 1] = Gy; simI[o + 2] = G; simI[o + 3] = NT;
      simF[o + 4] = win.minx; simF[o + 5] = win.minz; simF[o + 6] = L; simF[o + 7] = dx;
      simF[o + 8] = dtC; simF[o + 9] = gC; simF[o + 10] = KDENS; simF[o + 11] = rho0;
      simF[o + 12] = 2 + (st.stepNo & 1); simF[o + 13] = YCUT; simF[o + 14] = st.levelRef; simF[o + 15] = bandW;
      simF[o + 23] = hdx;
      simF[o + 24] = 0; simF[o + 25] = 0; simF[o + 26] = NH; simF[o + 27] = (st.frame * 16 + sub) % 8000000;
      simF[o + 32] = SPLITFILL; simF[o + 33] = wprof.fineMax; simF[o + 34] = 0; simF[o + 35] = 0;
      simF[o + 36] = yTop; simF[o + 37] = MERGE_S; simF[o + 38] = SPONGE / dtC; simF[o + 39] = 0.6;
      simF[o + 40] = win.pminx; simF[o + 41] = win.pminz;
      // the rim holds the amount of water in the box: its target rises when the box is short of water. (What it should
      // hold changes as the box moves over the bed, so the shortfall is taken when the count is: stats.err8, see readBack)
      // (While he moves fast the rim simply stands at the lake's level: the heap he pushes along is more water than the
      // still box holds, and a rim lowered to get rid of it digs a moat. The box's water is all new within a second then.)
      simF[o + 42] = st.levelRef * (1 + Math.max(-0.06, Math.min(0.06, stats.err8 / (NP * 8))) * (ball.on ? 1 : 1 - sstep(FASTV[0], FASTV[1], player.speed)));
      simF[o + 43] = 0.5 * bandW;
      // the body: capsules part-way from last frame's pose to this one's
      const caps = [];
      if (sub === 0) { stats.capV = 0; stats.capVy = 0; stats.capK = -1; }      // (test: the fastest capsule end this frame before the caps, m/s; which capsule; the fastest upward)
      if (capNow && !wprof.noBody) {
        const vs = TAU_S / dx;
        // What his legs do to shallow water (round 2). A walking foot swings at four times his walking speed (5.8 m/s at a
        // stroll, 11 at a run) and the capsules are fatter and blunter than a leg, which goes in toe first. Deep under
        // the surface that only stirs the water, and there (the bed 0.62 m down or more, where round 1 ran) nothing is
        // changed: every limb as fat as it was, and no faster to the water than 6 m/s. In the shallows the legs are at
        // the surface, and as they were: a stroll through shin-deep water sent a plume over his head, a run threw
        // less than the stroll, and at a run knee deep his swinging shins ploughed 300 litres along and left a boat's
        // wake. So, in the shallows:
        // - a leg or foot swinging faster than the water can answer (thin0 to thin1 m/s sideways) is thin to the
        //   water: it cuts through, as a real leg lifted or sliced forward does. Planted, or coming down, it is as fat
        //   as ever, so each footfall puts its foot into the water;
        // - what a limb gives the water sideways is no more than caph0 + caphk x his own speed: 3 m/s at a walk
        //   (a small fan at each step), 8 at a run (sheets ahead and to the sides). Downwards it is not capped by this.
        const shallow = ball.on ? 0 : 1 - sstep(SHALLOW[0], SHALLOW[1], player.depth);
        const hcap = Math.min(CAPHMAX, wprof.caph0 + wprof.caphk * player.speed);
        const hc = hcap + (wprof.capv - hcap) * (1 - shallow), tc = Math.max(wprof.capv, hc);
        for (let k = 0; k < capNow.length; k++) {
          const [a1, b1, r] = capNow[k], [a0, b0] = capPrev[k];
          const a = v3.lerp(a0, a1, frac), b = v3.lerp(b0, b1, frac);
          let vhMax = 0;
          const leg = (k >= 4 && k <= 7) || k >= 12;      // thighs, shins, feet
          const lk = leg ? shallow * (stats.land || 0) : 0;      // (a landing: what it gives the water sideways goes, see stepSim)
          const vel = (p0, p1) => {
            let v = v3.scale(v3.sub(p1, p0), 1 / Math.max(dtF, 1e-4));
            const l0 = v3.len(v); if (l0 > stats.capV) { stats.capV = l0; stats.capK = k; } stats.capVy = Math.max(stats.capVy, v[1]);
            const lh = Math.hypot(v[0], v[2]); vhMax = Math.max(vhMax, lh);
            if (lh > hc) { v[0] *= hc / lh; v[2] *= hc / lh; }
            if (lk > 0) { v[0] *= 1 - lk; v[2] *= 1 - lk; }
            const l = v3.len(v); if (l > tc) v = v3.scale(v, tc / l);
            v[1] = Math.min(v[1], wprof.capvup);
            return v3.scale(v, vs);
          };
          const va = vel(a0, a1), vb = vel(b0, b1);
          const thin = leg ? shallow * sstep(wprof.thin0, wprof.thin1, vhMax) * (k >= 12 ? wprof.thinkFoot : wprof.think) : 0;
          const fat = lk * wprof.landFat * (k >= 12 ? 1 : wprof.landLeg);      // (a landing: see stepSim; the feet most)
          // (and a landing foot throws the water out from under it: hitVelAt, wlandrad m/s outwards; the shins a little)
          const thr = lk * wprof.landRad * (k >= 12 ? 1 : 0.3) * vs;
          caps.push([a, b, (r + CAPFAT) * (1 - thin) + fat, va, vb, thr]);
        }
      }
      if (ball.on) { const vs = TAU_S / dx, c = [ball.x, ball.y, ball.z], v = [ball.vx * vs, ball.vy * vs, ball.vz * vs]; caps.push([c, c, ball.r, v, v]); }
      let cx = 0, cy = -1000, cz = 0, rad = 0;
      if (caps.length) {
        cx = cy = cz = 0;
        for (const c of caps) { cx += c[0][0] + c[1][0]; cy += c[0][1] + c[1][1]; cz += c[0][2] + c[1][2]; }
        cx /= 2 * caps.length; cy /= 2 * caps.length; cz /= 2 * caps.length;
        for (const c of caps) for (const e of [c[0], c[1]]) rad = Math.max(rad, Math.hypot(e[0] - cx, e[1] - cy, e[2] - cz) + c[2]);
        rad += 0.75 * dx + 0.02;
      }
      simF[o + 16] = cx; simF[o + 17] = cy; simF[o + 18] = cz; simF[o + 19] = rad;
      simF[o + 28] = Math.min(caps.length, NCAP); simF[o + 29] = stats.bedOn ? 1 : 0;
      for (let k = 0; k < Math.min(caps.length, NCAP); k++) {
        const [a, b, r, va, vb, thr = 0] = caps[k], q = o + 44 + k * 16;
        simF.set([a[0], a[1], a[2], r, b[0], b[1], b[2], 0, va[0], va[1], va[2], thr, vb[0], vb[1], vb[2], thr], q);
      }
    }
    // The real water is awake while he (or the test ball) stands in water over his ankles. With the bed in the solver
    // (round 2) the box no longer needs deep water all round it: only the depth where he stands counts.
    // (Waking, from 'off' or from the tail, takes 3.5 cm more water than staying awake: without a gap the box would
    // flap between 'on' and 'tail' as he walks along the water's edge, made afresh each time.)
    const WAKE_ON = num('wwake', 0.12), WAKE_OFF = num('wsleep', 0.085);
    function wake(dt) {
      if (!player.on && !ball.on) return false;
      const cx = ball.on ? ball.x + WO[0] : player.x, cz = ball.on ? ball.z + WO[1] : player.z;
      stats.depthMin = YW - heightAt(cx, cz);      // (the name is round 1's: it was the least depth under the whole box)
      return stats.depthMin >= (st.state === 'on' ? WAKE_OFF : WAKE_ON);
    }
    // ---- timing on the GPU (round 3, a test): with prof.ts set, every pass of the water is begun on its own and the
    // GPU's clock is read at its start and end; prof.gpu() gives the mean milliseconds of each, by name, over the
    // frames since prof.gpu(true) cleared them. Off (the default), passes are begun as before and nothing is read.
    const TSN = 256;
    const TQ = hasTS ? { qs: device.createQuerySet({ type: 'timestamp', count: TSN }), res: device.createBuffer({ size: TSN * 8, usage: BUw.QUERY_RESOLVE | BUw.COPY_SRC }),
      rd: device.createBuffer({ size: TSN * 8, usage: BUw.COPY_DST | BUw.MAP_READ }), n: 0, names: [], busy: false, acc: {}, frames: 0 } : null;
    function tsWrites() {
      if (!TQ || !wprof.ts || TQ.busy || TQ.n + 2 > TSN) return undefined;
      const i = TQ.n; TQ.n += 2;
      return { querySet: TQ.qs, beginningOfPassWriteIndex: i, endOfPassWriteIndex: i + 1 };
    }
    // a compute pass, timed under this name when timing is on
    function cpass(enc, name) {
      const t = tsWrites();
      if (!t) return enc.beginComputePass();
      TQ.names.push(name);
      return enc.beginComputePass({ timestampWrites: t });
    }
    // the next part of a compute pass: while timing, its own pass; otherwise the same pass goes on
    function cnext(enc, p, name) {
      if (!TQ || !wprof.ts || TQ.busy) return p;
      p.end(); return cpass(enc, name);
    }
    // a render pass descriptor, timed under this name when timing is on
    function rdesc(d, name) {
      const t = tsWrites();
      if (t) { TQ.names.push(name); d.timestampWrites = t; }
      return d;
    }
    // (at the start of a frame: last frame's clocks are resolved and read back)
    function tsFrame(enc) {
      if (!TQ || TQ.busy || TQ.n === 0) return;
      const n = TQ.n, names = TQ.names.slice();
      TQ.n = 0; TQ.names.length = 0; TQ.busy = true;
      enc.resolveQuerySet(TQ.qs, 0, n, TQ.res, 0);
      enc.copyBufferToBuffer(TQ.res, 0, TQ.rd, 0, n * 8);
      queueMicrotask(() => device.queue.onSubmittedWorkDone().then(() => TQ.rd.mapAsync(GPUMapMode.READ)).then(() => {
        const a = new BigUint64Array(TQ.rd.getMappedRange(0, n * 8));
        const f = {};
        for (let k = 0; k < names.length; k++) f[names[k]] = (f[names[k]] || 0) + Number(a[2 * k + 1] - a[2 * k]) / 1e6;
        for (const k in f) { (TQ.acc[k] = TQ.acc[k] || []).push(f[k]); }
        TQ.frames++;
        TQ.rd.unmap(); TQ.busy = false;
      }).catch(() => { TQ.busy = false; }));
    }
    // (round 3's savings each have a switch back to round 2's way, live on prof and from the URL, for paired timings)
    wprof.oldFft = num('wfftl', 1) < 0.5; wprof.oldSor = num('wbrick', 1) < 0.5; wprof.oldP2G = num('wp2gt', 1) < 0.5; wprof.oldLay = num('wlay', 1) < 0.5; wprof.oldPass = num('wpass', 1) < 0.5;
    wprof.r2 = (on = true) => { for (const k of ['oldFft', 'oldSor', 'oldP2G', 'oldLay', 'oldPass']) wprof[k] = on; };      // (all of round 2's ways at once; ?wr2=1)
    if (num('wr2', 0) > 0.5) wprof.r2(true);
    wprof.bricks = async () => [new Uint32Array(await grab(brickArgs, 16))[0], NBRK];      // (test: bricks of water in the last step, of all)
    // (test: one kernel queued reps times on its own, timed by the clock on this side; ms each. p2g adds into the grid,
    // which the next step clears; the sweeps move the pressures a little, which the next step's sweeps take up)
    wprof.micro = async (name, reps = 50) => {
      const off = [0], enc = device.createCommandEncoder(), p = enc.beginComputePass();
      for (let r = 0; r < reps; r++) {
        if (name === 'p2g') { p.setPipeline(pP2G); p.setBindGroup(0, bgP2G, off); p.dispatchWorkgroups(Math.ceil(NT / 64)); }
        else if (name === 'p2gt') { p.setPipeline(pP2GT); p.setBindGroup(0, bgP2G, off); p.dispatchWorkgroups(Math.ceil(NT / 256)); }
        else if (name === 'sor') { p.setPipeline(pSor); p.setBindGroup(0, bgSor[r & 1], off); p.dispatchWorkgroups(G / 4, YCUT / 4, G / 4); }
        else if (name === 'sorb') { p.setPipeline(pSorB); p.setBindGroup(0, bgSorB[r & 1], off); p.dispatchWorkgroupsIndirect(brickArgs, 0); }
        else if (name === 'fft') { p.setPipeline(pFFT); for (const b of fwd.passes) { p.setBindGroup(0, b); p.dispatchWorkgroups(NH / 8, NH / 8); } }
        else if (name === 'fftl') { p.setPipeline(pFFTL); for (const b of fwdL.passes) { p.setBindGroup(0, b); p.dispatchWorkgroups(NH); } }
        else if (name === 'grid') { p.setPipeline(pGrid); p.setBindGroup(0, bgGrid, off); p.dispatchWorkgroups(Math.ceil(NCELL / 64)); }
        else if (name === 'div') { p.setPipeline(pDiv); p.setBindGroup(0, bgDiv, off); p.dispatchWorkgroups(G / 4, YCUT / 4, G / 4); }
        else if (name === 'grad') { p.setPipeline(pGrad); p.setBindGroup(0, bgGrad, off); p.dispatchWorkgroups(G / 4, (YCUT + 4) / 4, G / 4); }
        else if (name === 'col') { p.setPipeline(pCol); p.setBindGroup(0, bgCol, [MAXSUB * SLOT]); p.dispatchWorkgroups(Math.ceil(G / 8), Math.ceil(G / 8)); }
        else if (name === 'solveB') { p.setPipeline(pSorB); for (let it = 0; it < ITERS; it++) { p.setBindGroup(0, bgSorB[0], off); p.dispatchWorkgroupsIndirect(brickArgs, 0); p.setBindGroup(0, bgSorB[1], off); p.dispatchWorkgroupsIndirect(brickArgs, 0); } }
        else if (name === 'solveO') { p.setPipeline(pSor); for (let it = 0; it < ITERS; it++) { p.setBindGroup(0, bgSor[0], off); p.dispatchWorkgroups(G / 4, YCUT / 4, G / 4); p.setBindGroup(0, bgSor[1], off); p.dispatchWorkgroups(G / 4, YCUT / 4, G / 4); } }
        else if (name === 'zero') { p.setPipeline(pZero); p.setBindGroup(0, bgZero); p.dispatchWorkgroups(Math.ceil(NCELL / 64)); }
        else if (name === 'scan') { p.setPipeline(pBrickScan); p.setBindGroup(0, bgBrickScan); p.dispatchWorkgroups(BKX, BKY, G / 4); }
        else if (name === 'g2p') { p.setPipeline(pG2P); p.setBindGroup(0, bgG2P, off); p.dispatchWorkgroups(Math.ceil(NT / 64)); }
        else if (name === 'resv') { p.setPipeline(pResv); p.setBindGroup(0, bgResv, off); p.dispatchWorkgroups(Math.ceil(G / 8), Math.ceil(G / 8)); }
        else if (name === 'sheet') { p.setPipeline(pFFTL); for (const b of fwdL.passes) { p.setBindGroup(0, b); p.dispatchWorkgroups(NH); } p.setPipeline(pProp); p.setBindGroup(0, bgProp); p.dispatchWorkgroups(NH / 8, NH / 8); p.setPipeline(pFFTL); for (const b of invL.passes) { p.setBindGroup(0, b); p.dispatchWorkgroups(NH); } }
        else if (name === 'apply') { p.setPipeline(pCopy); p.setBindGroup(0, bgCopyHF); p.dispatchWorkgroups(NH * NH / 64); p.setPipeline(pApply); p.setBindGroup(0, bgApply); p.dispatchWorkgroups(NH / 8, NH / 8); }
        else if (name === 'cull') { p.setPipeline(pCull); p.setBindGroup(0, bgCull); p.dispatchWorkgroups(Math.ceil(NT / 64)); p.setPipeline(pShape); p.setBindGroup(0, bgShape); p.dispatchWorkgroups(Math.ceil(NT / 64)); }
        else if (name === 'spray') { p.setPipeline(pSpray); p.setBindGroup(0, bgSpray); p.dispatchWorkgroups(Math.ceil(NSPRAY / 64)); }
        else if (name === 'none') { }
      }
      p.end();
      await device.queue.onSubmittedWorkDone();
      const t0 = performance.now();
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
      return +((performance.now() - t0) / reps).toFixed(4);
    };
    wprof.gpu = (clear) => {
      if (!TQ) return null;
      if (clear) { TQ.acc = {}; TQ.frames = 0; return {}; }
      const o = { frames: TQ.frames }; let sum = 0;
      // (the median frame of each: a pass's clock can start while the pass before it is still running, so a mean has stalls in it)
      for (const k in TQ.acc) { const v = TQ.acc[k].slice().sort((x, y) => x - y); o[k] = +v[v.length >> 1].toFixed(3); sum += o[k]; }
      o.sum = +sum.toFixed(3); return o;
    };
    // the sheet's frame: transform, propagate by dtH seconds, transform back, apply (copy: how much the box's surface is copied in)
    // (round 3: a copy of the sheet made by a pass of its own, so the whole sheet runs inside one compute pass)
    const copyWGSL = /* wgsl */`
      @group(0) @binding(0) var<storage, read> src: array<vec4f>;
      @group(0) @binding(1) var<storage, read_write> dst: array<vec4f>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id: vec3u) { if (id.x < ${NH * NH}u) { dst[id.x] = src[id.x]; } }
    `;
    const lCopy = bgl([eS(0), eS(1, false)]);
    const pCopy = cpipe(lCopy, copyWGSL, 'w-copy');
    const bgCopyHF = bgw(lCopy, [bf(hfBuf), bf(hfPrevBuf)]);
    // (pOpen: a compute pass already begun, which the sheet goes on in and ends)
    function encodeSheet(enc, dtH, copy, pOpen) {
      applyF.set([0, 0, NH, hdx, win.minx, win.minz, L, bandW, dtH, st.levelRef, G, copy,
        0.35 * dx * dx * dx / (rho0 * hdx * hdx), WO[0], WO[1], dx, win.minx + L / 2, win.minz + L / 2, SHEET_EASE[0], SHEET_EASE[1]]);
      device.queue.writeBuffer(applyUBO, 0, applyF);
      const d = new ArrayBuffer(32);
      new Uint32Array(d, 0, 4).set([NH, 0, 0, 0]);
      new Float32Array(d, 16, 4).set([dtH, hdx, st.levelRef, 2e-5]);
      device.queue.writeBuffer(propUBO, 0, d);
      if (wprof.noSheet) { if (pOpen) pOpen.end(); return; }
      const hw = NH / 8;
      const one = !wprof.oldPass;
      let p = pOpen ? cnext(enc, pOpen, 'fft') : cpass(enc, 'fft');
      // (prof.oldFft: round 2's transform, eighteen passes each way, the same numbers)
      const fftDo = (c, cL) => {
        if (!wprof.oldFft) { p.setPipeline(pFFTL); for (const b of cL.passes) { p.setBindGroup(0, b); p.dispatchWorkgroups(NH); } return; }
        p.setPipeline(pFFT); for (const b of c.passes) { p.setBindGroup(0, b); p.dispatchWorkgroups(hw, hw); }
      };
      fftDo(fwd, fwdL);
      p = cnext(enc, p, 'prop');
      p.setPipeline(pProp); p.setBindGroup(0, bgProp); p.dispatchWorkgroups(hw, hw);
      p = cnext(enc, p, 'ifft');
      fftDo(inv, invL);
      // (apply reads its neighbours' foam as it was, so it gets a copy of the sheet first)
      if (one) {
        p = cnext(enc, p, 'copy');
        p.setPipeline(pCopy); p.setBindGroup(0, bgCopyHF); p.dispatchWorkgroups(NH * NH / 64);
        p = cnext(enc, p, 'apply');
        p.setPipeline(pApply); p.setBindGroup(0, bgApply); p.dispatchWorkgroups(hw, hw);
        p.end();
        return;
      }
      p.end();
      enc.copyBufferToBuffer(hfBuf, 0, hfPrevBuf, 0, NH * NH * 16);
      const p2 = cpass(enc, 'apply');
      p2.setPipeline(pApply); p2.setBindGroup(0, bgApply); p2.dispatchWorkgroups(hw, hw);
      p2.end();
    }
    function step(enc, dt) {
      tsFrame(enc);
      stepSim(enc, dt);
      const lv = live();
      if (lv && !wprof.noDraw && !wprof.dots) encodeLayers(enc); else lay.ready = false;
      // (after the cull pass: the spray sheds from the water it listed)
      if (st.state !== 'off') encodeSpray(enc, Math.min(Math.max(dt, 0), 1 / 30), lv && lay.ready);
    }
    function stepSim(enc, dt) {
      st.frame++;
      readBack();
      const want = wake(dt);
      if (!want) {
        // asleep: the solver runs on for a moment (TAILSIM) while what is in the air comes down, drawn fading, then
        // stops; the sheet, the foam and the spray run on a while, so its rings and foam die away
        if (st.state === 'on') { st.state = 'tail'; st.tail = TAIL; st.tailSim = TAILSIM; }
        if (st.state !== 'tail') return;
        st.tail -= Math.max(dt, 0); st.tailSim -= Math.max(dt, 0);
        if (st.tail <= 0) { st.state = 'off'; st.tailSim = 0; return; }
        if (st.tailSim <= 0) {
          capNow = capPrev = null;
          if (dt > 0) encodeSheet(enc, Math.min(dt, 1 / 30), 0);
          return;
        }
      } else if (st.state === 'tail' && st.tailSim > 0) {
        st.state = 'on';      // (back in before the solver stopped: the box is still whole)
      } else if (st.state !== 'on') {
        // waking: a fresh box of still water where he stands (the sheet is cleared unless its rings are still running)
        st.clearSheet = st.state === 'off';
        if (st.state === 'off') { SPB.store = SPB.cap; stats.sprayN = 0; }
        st.state = 'on'; st.acc = 0;
        const tx = ball.on ? ball.x : player.x - WO[0], tz = ball.on ? ball.z : player.z - WO[1];
        win.cx = tx; win.cz = tz; win.minx = win.pminx = snapMin(tx); win.minz = win.pminz = snapMin(tz);
        st.reinit = true;
      }
      // the body's pose this frame
      if (player.on) {
        const now = WCAPS.map(([a, b, r]) => [toS(jointPos(a)), toS(jointPos(b)), r]);
        if (!capNow || dt <= 0 || Math.hypot(now[0][0][0] - capNow[0][0][0], now[0][0][2] - capNow[0][0][2]) > 1.0) capPrev = now; else capPrev = capNow;
        capNow = now;
      } else capNow = capPrev = null;
      stats.caps = capNow;      // (test: this frame's capsules, solver frame)
      // A landing (round 4, F1): while he comes down from a jump fast, his legs are fatter to the water (stats.land, 0..1,
      // dying away over landT once he is down). A shin and foot are under two cells across, so going in at 4 to 5 m/s they
      // pushed aside almost nothing: a standing jump into shin-deep water raised the water 14 cm. A limb going in that
      // fast drags an open cavity of air down behind it and a flat foot slaps a broad patch, so the water it throws aside
      // is that of something much fatter. Only coming down: a leg lifted out is as thin as before (no trousers of water).
      {
        const tgt = player.on && player.air ? sstep(wprof.landV0, wprof.landV1, -player.vy) : 0;
        stats.land = Math.max(tgt, (stats.land || 0) * Math.exp(-Math.max(dt, 0) / wprof.landT));
        if (stats.land < 1e-3) stats.land = 0;
      }
      let n = 0;
      if (dt > 0) {
        st.acc += dt;
        n = Math.floor(st.acc / dtS);
        // (round 4, F2: at most subMax steps a frame. A frame that ran long asks for more steps the next frame, which
        // runs longer still: at 120 Hz, where a frame is one step, a landing's long frames fed themselves for half a
        // second. Past subMax steps the water lets the time go, slowing for that moment instead.)
        const nMax = Math.max(1, Math.min(MAXSUB, wprof.subMax));
        if (n > nMax) { n = nMax; st.acc = Math.min(st.acc - n * dtS, 0.5 * dtS); } else st.acc -= n * dtS;
      }
      st.n = n;
      for (let s = 0; s < n; s++) {
        if (ball.on) stepBall(dtS);
        follow(ball.on ? 0.3 : 0.15);
        st.stepNo++;
        writeSim(s, s, (s + 1) / n, dt);
      }
      if (st.reinit) {
        st.reinit = false; st.levelKnown = false; st.levelRef = LEVEL0; st.skipCopy = 8;
        bedUpdate(); stats.mass8 = stats.massNow = stats.wantThen = stats.want8; stats.err8 = 0;
        st.gen++;      // (read-backs started before this belong to the old box)
        if (st.clearSheet) { enc.clearBuffer(hfBuf); enc.clearBuffer(hfVelBuf); enc.clearBuffer(depositBuf); st.clearSheet = false; }
        win.pminx = win.minx; win.pminz = win.minz;
        for (let s = 0; s < n; s++) { const o = s * (SLOT / 4); simF[o + 4] = simF[o + 40] = win.minx; simF[o + 5] = simF[o + 41] = win.minz; }
        writeSim(RSLOT, 15, 1, dt);
        device.queue.writeBuffer(ctrBuf, 0, ctr0);
        device.queue.writeBuffer(ctlBuf, 0, new Float32Array(G * G));
        device.queue.writeBuffer(colBuf, 0, col0);
        device.queue.writeBuffer(simUBO, RSLOT * SLOT, simData, RSLOT * SLOT, SIMBYTES);
        const p = enc.beginComputePass();
        p.setPipeline(pReinit); p.setBindGroup(0, bgReinit, [RSLOT * SLOT]); p.dispatchWorkgroups(Math.ceil(NT / 64));
        p.end();
      }
      writeSim(MAXSUB, 15, 1, dt);
      device.queue.writeBuffer(simUBO, 0, simData, 0, SLOT * (MAXSUB + 1));
      if (wprof.noSim) return;
      const pw = Math.ceil(NT / 64), cw = Math.ceil(NCELL / 64);
      const se = wprof.sortEvery || SORT_EVERY;      // (prof.sortEvery: a test)
      if (se > 0 && n > 0 && st.frame % se === 0) encodeSort(enc, 0);
      // (round 3: all the steps of a frame in one compute pass, the grid cleared inside it; prof.oldPass: round 2's way)
      let p = null;
      for (let s = 0; s < n; s++) {
        const BRICKS = !wprof.oldSor;      // (prof.oldSor: round 2's sweeps over the whole box)
        if (wprof.oldPass || !p) {
          if (p) p.end();
          enc.clearBuffer(gridBuf);
          if (BRICKS) enc.clearBuffer(brickArgs, 0, 4);
          p = cpass(enc, 'p2g');
        } else {
          p = cnext(enc, p, 'zero');
          p.setPipeline(pZero); p.setBindGroup(0, bgZero); p.dispatchWorkgroups(Math.ceil(NCELL / 64));
          p = cnext(enc, p, 'p2g');
        }
        const off = [s * SLOT];
        // (prof.oldP2G: round 2's transfer, every particle adding to the grid itself)
        if (wprof.oldP2G) { p.setPipeline(pP2G); p.setBindGroup(0, bgP2G, off); p.dispatchWorkgroups(pw); }
        else { p.setPipeline(pP2GT); p.setBindGroup(0, bgP2G, off); p.dispatchWorkgroups(Math.ceil(NT / 256)); }
        p = cnext(enc, p, 'grid');
        p.setPipeline(pGrid); p.setBindGroup(0, bgGrid, off); p.dispatchWorkgroups(cw);
        p = cnext(enc, p, 'div');
        p.setPipeline(pDiv); p.setBindGroup(0, bgDiv, off); p.dispatchWorkgroups(G / 4, YCUT / 4, G / 4);
        p = cnext(enc, p, 'sor');
        if (BRICKS) {
          p.setPipeline(pBrickScan); p.setBindGroup(0, bgBrickScan); p.dispatchWorkgroups(BKX, BKY, G / 4);
          p.setPipeline(pSorB);
          for (let it = 0; it < ITERS; it++) {
            p.setBindGroup(0, bgSorB[0], off); p.dispatchWorkgroupsIndirect(brickArgs, 0);
            p.setBindGroup(0, bgSorB[1], off); p.dispatchWorkgroupsIndirect(brickArgs, 0);
          }
        } else p.setPipeline(pSor);
        for (let it = 0; it < (BRICKS ? 0 : ITERS); it++) {
          p.setBindGroup(0, bgSor[0], off); p.dispatchWorkgroups(G / 4, YCUT / 4, G / 4);
          p.setBindGroup(0, bgSor[1], off); p.dispatchWorkgroups(G / 4, YCUT / 4, G / 4);
        }
        p = cnext(enc, p, 'grad');
        p.setPipeline(pGrad); p.setBindGroup(0, bgGrad, off); p.dispatchWorkgroups(G / 4, (YCUT + 4) / 4, G / 4);
        p = cnext(enc, p, 'g2p');
        p.setPipeline(pG2P); p.setBindGroup(0, bgG2P, off); p.dispatchWorkgroups(pw);
        p = cnext(enc, p, 'resv');
        p.setPipeline(pResv); p.setBindGroup(0, bgResv, off); p.dispatchWorkgroups(Math.ceil(G / 8), Math.ceil(G / 8));
      }
      if (p && wprof.oldPass) { p.end(); p = null; }
      if (n > 0) {
        const off = [MAXSUB * SLOT];
        p = p ? cnext(enc, p, 'col') : cpass(enc, 'col');
        p.setPipeline(pCol); p.setBindGroup(0, bgCol, off); p.dispatchWorkgroups(Math.ceil(G / 8), Math.ceil(G / 8));
        p.setPipeline(pColE); p.setBindGroup(0, bgColE, off); p.dispatchWorkgroups(Math.ceil(G / 8), Math.ceil(G / 8));
        p.setPipeline(pColD); p.setBindGroup(0, bgColD, off); p.dispatchWorkgroups(Math.ceil(G / 8), Math.ceil(G / 8));
        if (wprof.oldPass) { p.end(); p = null; }
        // (heights go to the sheet relative to the box's own level, so a rise or fall of the whole box is not seen as a wave)
        encodeSheet(enc, n * dtS, st.levelKnown && st.skipCopy === 0 ? 1 : 0, p);
        if (st.skipCopy > 0) st.skipCopy--;
        if (!st.colPending) { enc.copyBufferToBuffer(colBuf, 0, colRead, 0, G * G * 16); st.colPending = 'copied'; st.colWin = { x: win.minx, z: win.minz, gen: st.gen }; }
      }
      if (!st.ctrPending && st.frame % 6 === 0) { enc.copyBufferToBuffer(ctrBuf, 0, ctrRead, 0, 48); st.ctrPending = 'copied'; st.ctrGen = st.gen; st.ctrWant = stats.want8; }
    }
    // read back the counters and the column heights copied out last frame (that frame has been submitted)
    function readBack() {
      if (st.ctrPending === 'copied') {
        st.ctrPending = 'mapping';
        const gen = st.ctrGen, cw = st.ctrWant;
        ctrRead.mapAsync(GPUMapMode.READ).then(() => {
          const a = new Int32Array(ctrRead.getMappedRange());
          stats.banked = a[0]; stats.fine = a[1]; stats.free = a[2]; stats.spawnFail = a[3];
          stats.flow = [a[4], a[5], a[6], a[7]]; stats.sprayN = a[9]; stats.fleckN = a[10];
          // (the shortfall is the water the box should have held when this count was taken, less the count: both move as he walks over the bed)
          if (gen === st.gen) { stats.mass8 += 0.5 * (a[8] - stats.mass8); stats.massNow = a[8]; stats.wantThen = cw; stats.err8 += 0.5 * (cw - a[8] - stats.err8); }
          ctrRead.unmap(); st.ctrPending = false;
        }).catch(() => { st.ctrPending = false; });
      }
      if (st.colPending === 'copied') {
        st.colPending = 'mapping';
        const cwn = st.colWin;
        colRead.mapAsync(GPUMapMode.READ).then(() => {
          const a = new Float32Array(colRead.getMappedRange());
          // the still level as the particles see it: the middle half of the sorted heights over the core
          let cnt = 0;
          const i0 = Math.floor(cwn.x / dx + 0.5), k0 = Math.floor(cwn.z / dx + 0.5), bw = Math.round(bandW / dx) + 2, rc = G / 2 - bw;
          for (let k = bw; k < G - bw; k++) for (let i = bw; i < G - bw; i++) {
            if ((i + 0.5 - G / 2) ** 2 + (k + 0.5 - G / 2) ** 2 > rc * rc) continue;
            const I = ((i0 + i) % G + G) % G, K = ((k0 + k) % G + G) % G;
            if (stats.bedOn && colDepth(i0 + i, k0 + k) === 0) continue;      // (sand holds no water to measure)
            levelVals[cnt++] = a[(K * G + I) * 4];
          }
          colRead.unmap(); st.colPending = false;
          const sorted = levelVals.subarray(0, cnt).sort();
          let mid = 0; const q0 = Math.floor(cnt * 0.25), q1 = Math.ceil(cnt * 0.75);
          for (let i = q0; i < q1; i++) mid += sorted[i];
          const mean = mid / Math.max(1, q1 - q0);
          // (with only a sliver of the core wet, the heap round his legs would be read as the level: it is left as it was)
          if (Number.isFinite(mean) && st.state === 'on' && cwn.gen === st.gen && cnt >= 400) {
            stats.level = mean;
            // (While he moves fast the level is left as it was: running through the shallows he pushes a heap that covers
            // half the core, the middle of the heights read 4 cm high, the rim was held at that, and the still lake
            // behind him went into the sheet as a trench. The lake's level does not change while he runs.)
            const kf = ball.on ? 0.5 : 0.5 * (1 - sstep(FASTV[0], FASTV[1], player.speed));
            st.levelRef = st.levelKnown ? st.levelRef + kf * (mean - st.levelRef) : mean;
            st.levelKnown = true;
          } else if (st.state === 'on' && cwn.gen === st.gen) st.levelKnown = true;
        }).catch(() => { st.colPending = false; });
      }
    }
    // ---- the lake's surface as a mesh (round 2, L1). Near the box the lake is no longer a flat sheet with tilted
    // normals: it is a patch of PATCH_M x PATCH_M points standing on the sheet's own cells, each lifted by the
    // sheet's height there, so the water heaped at his shins, the hollow behind him, the ring a landing throws up
    // and the rings running out are the lake's own surface. The patch travels with the box in steps of four cells,
    // so a point of it never slides over the water (no line travels with it); its lift fades to nothing before
    // its edge, and from its edge points a skirt of long triangles runs out to the four corners of the lake's
    // square (shared points: no gap). Asleep, only the square is drawn: the lake as it was.
    const lakeUBO = device.createBuffer({ size: 112, usage: BUw.UNIFORM | BUw.COPY_DST });
    const lakeF = new Float32Array(28);
    wprof.rk = num('wrk', 1); wprof.sk = num('wsk', 1); wprof.sc = num('wsc', 1); wprof.ck = num('wck', 1.8); wprof.cb = num('wcb', 1);      // the made-up rings give way; the sheet's slopes at their true size, also in the land-or-sky test
    const WSD = [num('wsd', 2.5), num('wsd1', 1.0)];      // the slope is taken over this many cells inside the box, and outside it
    const LIFT_FADE = [num('wlf0', SHEET_EASE[1] - 0.6), num('wlf1', SHEET_EASE[1])];      // the lift fades out between these distances from the box (m)
    // (the finest version only close to: from the low camera every second cell draws the same picture, measured; the coarsest from far off)
    const LODR = [num('wlod0', 4.5), num('wlod1', 40)];
    const bgLake = bgOf(LLake, [lakeUBO, hfBuf]);
    // The patch is finest where the box is and coarser round it: three square rings, of every cell out to 2.2 m
    // from its middle, every second cell out to 4.3 m, every fourth out to 7.9 m (beyond the box the sheet's waves
    // are long and low: the coarser rings follow them to a fraction of a millimetre, and every ring's points keep to
    // fixed places on the water). Where a ring meets a finer one its squares are cut into fans, so no point of the
    // finer edge is left hanging (no cracks). Three versions: the one above for close to, and two coarser for further off
    // (the sheet inside the box is the bulk surface smoothed over about three cells, so every second cell loses nothing).
    const PM = PATCH_M, PHALF = PATCH_HALF;
    const PRING = WMESH.slice(0, 3);
    const PLOD = [WMESH.slice(3, 6), [2, 2, 4].map((v, k) => Math.max(v, WMESH[3 + k])), [4, 4, 4]], lakeMesh = { first: [], count: [] };
    const lakeIdx = (() => {
      // (points: the patch's, row by row; then the square's four corners, O: -x -z, O+1: +x -z, O+2: -x +z, O+3: +x +z;
      // then the skirt's rings, each going round from its -x -z corner)
      const O = PM * PM, SK = O + 4, NS = SKIRT_SEG, out = [];
      const corner = [[-1e7, -1e7], [1e7, -1e7], [-1e7, 1e7], [1e7, 1e7]];
      const round = (k, n, H) => { const sd = Math.floor(k / n) % 4, t = (k % n) / n * 2 - 1; return [[t, -1], [1, t], [-t, 1], [-1, -t]][sd].map((c) => PHALF + c * H); };
      const xz = (v) => (v >= SK ? round((v - SK) % (4 * NS), NS, PRING[2] * (2 << Math.floor((v - SK) / (4 * NS)))) : v >= O ? corner[v - O] : [v % PM, Math.floor(v / PM)]);
      // (every triangle is put in with the same sense, so that which side of it faces the eye can be told)
      const tri = (a, b, c) => {
        const A = xz(a), B = xz(b), C = xz(c);
        if ((B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]) < 0) out.push(a, b, c); else out.push(a, c, b);
      };
      const v = (i, j) => j * PM + i;
      // the band between two square loops of points, the inner with r times the points of the outer: fans from the outer points
      const band = (inner, ni, outer, no) => {
        const r = ni / no;
        for (let m = 0; m < 4 * no; m++) {
          for (let q = m * r; q < (m + 1) * r; q++) tri(outer(m), inner(q), inner((q + 1) % (4 * ni)));
          tri(outer(m), inner(((m + 1) * r) % (4 * ni)), outer((m + 1) % (4 * no)));
        }
      };
      for (const strides of PLOD) {
        lakeMesh.first.push(out.length);
        for (let k = 0; k < 3; k++) {
          const sK = strides[k], lo = PHALF - PRING[k], hi = PHALF + PRING[k];
          const sIn = k > 0 ? strides[k - 1] : sK, ilo = k > 0 ? PHALF - PRING[k - 1] : 1e9, ihi = k > 0 ? PHALF + PRING[k - 1] : -1e9;
          for (let j = lo; j < hi; j += sK) for (let i = lo; i < hi; i += sK) {
            if (i >= ilo && i < ihi && j >= ilo && j < ihi) continue;      // (the finer ring inside)
            const i1 = i + sK, j1 = j + sK;
            // does one of its sides lie along a finer ring's edge? Then fan from the far side's first point over that edge's points
            const inJ = j >= ilo && j < ihi, inI = i >= ilo && i < ihi;
            if (sIn < sK && inJ && i === ihi) { for (let q = j; q < j1; q += sIn) tri(v(i1, j), v(i, q), v(i, q + sIn)); tri(v(i1, j), v(i, j1), v(i1, j1)); }
            else if (sIn < sK && inJ && i1 === ilo) { for (let q = j; q < j1; q += sIn) tri(v(i, j), v(i1, q), v(i1, q + sIn)); tri(v(i, j), v(i1, j1), v(i, j1)); }
            else if (sIn < sK && inI && j === ihi) { for (let q = i; q < i1; q += sIn) tri(v(i, j1), v(q, j), v(q + sIn, j)); tri(v(i, j1), v(i1, j), v(i1, j1)); }
            else if (sIn < sK && inI && j1 === ilo) { for (let q = i; q < i1; q += sIn) tri(v(i, j), v(q, j1), v(q + sIn, j1)); tri(v(i, j), v(i1, j1), v(i1, j)); }
            else { tri(v(i, j), v(i, j1), v(i1, j)); tri(v(i1, j), v(i, j1), v(i1, j1)); }
          }
        }
        // the skirt: from the patch's edge to the first flat ring, ring to ring, and from the last ring to the square's corners.
        // (Long thin triangles straight from the patch's edge to the corners cost most of a millisecond: far off, dozens of them
        // cross each pixel, and each one runs the lake's whole shader there.)
        const sO = strides[2], e0 = PHALF - PRING[2], e1 = PHALF + PRING[2], ne = (e1 - e0) / sO;
        const edge = (q) => { const sd = Math.floor(q / ne), t = (q % ne) * sO; return [v(e0 + t, e0), v(e1, e0 + t), v(e1 - t, e1), v(e0, e1 - t)][sd]; };
        const ring = (r) => (m) => SK + r * 4 * NS + m;
        lakeMesh.skFirst = lakeMesh.skFirst || out.length;
        band(edge, ne, ring(0), NS);
        for (let r = 0; r + 1 < SKIRT_N; r++) band(ring(r), NS, ring(r + 1), NS);
        band(ring(SKIRT_N - 1), NS, (m) => [O, O + 1, O + 3, O + 2][m], 1);
        lakeMesh.count.push(out.length - lakeMesh.first[lakeMesh.first.length - 1]);
        lakeMesh.skCount = lakeMesh.skCount || out.length - lakeMesh.skFirst;
      }
      lakeMesh.first.push(out.length); lakeMesh.count.push(6);
      tri(O, O + 2, O + 1); tri(O + 1, O + 2, O + 3);      // asleep: the square alone
      const a = new Uint32Array(out), buf = device.createBuffer({ size: a.byteLength, usage: BUw.INDEX | BUw.COPY_DST });
      device.queue.writeBuffer(buf, 0, a);
      return buf;
    })();
    const WDOT = num('wdot', 0.75);
    function draw(p) {
      const show = st.state === 'on' ? 1 : st.state === 'tail' ? Math.min(1, st.tail / 2) : 0;
      st.show += (show - st.show) * (show > st.show ? 0.15 : 1);
      // the patch: centred on the box, on a cell that is a multiple of four (so that all its strides keep to the same points)
      const half = (PM - 1) / 2;
      const pcx = Math.round((win.minx + L / 2) / hdx / 4) * 4 - half, pcz = Math.round((win.minz + L / 2) / hdx / 4) * 4 - half;
      const bx = win.minx + L / 2 + WO[0], bz = win.minz + L / 2 + WO[1];
      let lod = 3;
      if (st.show > 0 && !wprof.noLift && camBasis) {
        const de = Math.hypot(camBasis.eye[0] - bx, camBasis.eye[1] - YW, camBasis.eye[2] - bz);
        lod = de < LODR[0] ? 0 : de < LODR[1] ? 1 : 2;
        if (wprof.lod !== undefined) lod = wprof.lod;
      }
      st.lakeLod = lod;
      lakeF.set([WO[0], WO[1], hdx, NH, bx, bz, wprof.noRings ? 0 : st.show, SHEET_EASE[1] + 0.5,
        wprof.rk, wprof.sk, pcx, pcz, lod < 3 && !wprof.noCull ? 1 : 0, LIFT_FADE[0], LIFT_FADE[1], wprof.hdbg || 0,
        wprof.sc, WSD[0], WSD[1], L / 2, wprof.ck, wprof.cb, 0, 0]);
      device.queue.writeBuffer(lakeUBO, 0, lakeF);
      if (st.state === 'on' && !wprof.noDraw && wprof.dots) {      // (test: the stage-1 balls instead of the surface)
        wdF.set([WO[0], YB, WO[1], st.levelRef, win.minx, win.minz, L, bandW, dx, WDOT * dx, wprof.all ? 1 : 0, 0, 0, 0, 0, 0]);
        device.queue.writeBuffer(wdUBO, 0, wdF);
        p.setPipeline(pDots); p.setBindGroup(2, bgWD); p.draw(4, NT);
      }
      drawSpray(p, true);
    }
    // the lake itself (called from the frame, where the flat sheet used to be drawn)
    function drawLake(p) {
      const k = st.lakeLod === undefined ? 3 : st.lakeLod;
      p.setPipeline(pWater); p.setBindGroup(2, bgLake); p.setIndexBuffer(lakeIdx, 'uint32');
      if (wprof.meshPart === 1) p.drawIndexed(lakeMesh.skCount, 1, lakeMesh.skFirst);      // (test: the skirt alone; 2: the patch alone)
      else if (wprof.meshPart === 2) p.drawIndexed(lakeMesh.skFirst - lakeMesh.first[0], 1, lakeMesh.first[0]);
      else p.drawIndexed(lakeMesh.count[k], 1, lakeMesh.first[k]);
    }
    // count every particle slot: splitting and merging must conserve water
    async function audit() {
      const bytes = NT * PSTRIDE * 4;
      const rb = device.createBuffer({ size: bytes, usage: BUw.COPY_DST | BUw.MAP_READ });
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(particleBuf, 0, rb, 0, bytes);
      device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const a = new Float32Array(rb.getMappedRange());
      // (dry: the box's own water found over sand, which should never be; sandAir: drops in flight over sand;
      // under: water more than half a cell under its column's floor)
      const r = { whole: 0, fine: 0, ballistic: 0, free: 0, bad: 0, mass: 0, ymax: -1, above10: 0, above25: 0, dry: 0, sandAir: 0, under: 0 };
      const cdc = new Map();
      for (let i = 0; i < NT; i++) {
        const kind = a[i * PSTRIDE + 3], m = a[i * PSTRIDE + 7];
        if (kind > 1.5) { r.free++; continue; }
        if (stats.bedOn) {
          const ix = Math.floor(a[i * PSTRIDE] / dx), iz = Math.floor(a[i * PSTRIDE + 2] / dx), key = ix * 65536 + iz;
          let cd = cdc.get(key); if (cd === undefined) { cd = colDepth(ix, iz); cdc.set(key, cd); }
          if (cd === 0) { if (kind < 0.5) r.dry++; else r.sandAir++; }
          else if (a[i * PSTRIDE + 1] < (LVC - cd - 0.5) * dx) r.under++;
        }
        if (!(m > 0.1) || !isFinite(a[i * PSTRIDE]) || !isFinite(a[i * PSTRIDE + 1]) || !isFinite(a[i * PSTRIDE + 2])) r.bad++;
        r.mass += m;
        if (m > 0.99) r.whole++; else r.fine++;
        if (kind > 0.5) r.ballistic++;
        const yy = a[i * PSTRIDE + 1] - st.levelRef;
        if (yy > r.ymax) r.ymax = yy;
        if (yy > 0.10) r.above10++; if (yy > 0.25) r.above25++;
      }
      rb.unmap(); rb.destroy();
      r.mass = +r.mass.toFixed(2); r.ymax = +r.ymax.toFixed(3);
      return r;
    }
    // (test: read a buffer back)
    async function grab(buf, bytes) {
      const rb = device.createBuffer({ size: bytes, usage: BUw.COPY_DST | BUw.MAP_READ });
      const enc = device.createCommandEncoder(); enc.copyBufferToBuffer(buf, 0, rb, 0, bytes); device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const a = rb.getMappedRange().slice(0); rb.unmap(); rb.destroy();
      return a;
    }
    // (test: the box's water by how deep its column is at the still level, in whole cells: how many columns of the core,
    // particles to a cell of that depth (4 at rest), and the column's measured height above the level in mm, raw and
    // smoothed. Columns within 0.5 m of him are left out. A flat row of heights means the sheet sees no step at the bed)
    async function bedStats() {
      const pa = new Float32Array(await grab(particleBuf, NT * PSTRIDE * 4)), ca = new Float32Array(await grab(colBuf, G * G * 16));
      const i0 = Math.round(win.minx / dx), k0 = Math.round(win.minz / dx), cnt = new Float32Array(G * G), md = (a) => ((a % G) + G) % G;
      for (let i = 0; i < NT; i++) {
        if (pa[i * PSTRIDE + 3] > 0.5) continue;
        const ix = Math.floor(pa[i * PSTRIDE] / dx), iz = Math.floor(pa[i * PSTRIDE + 2] / dx);
        if (ix < i0 || ix >= i0 + G || iz < k0 || iz >= k0 + G) continue;
        cnt[md(iz) * G + md(ix)] += pa[i * PSTRIDE + 7];
      }
      const out = {}, bw = Math.round(bandW / dx) + 2, rc = G / 2 - bw;
      for (let k = bw; k < G - bw; k++) for (let i = bw; i < G - bw; i++) {
        if ((i + 0.5 - G / 2) ** 2 + (k + 0.5 - G / 2) ** 2 > rc * rc) continue;
        const cd = colDepth(i0 + i, k0 + k), j = md(k0 + k) * G + md(i0 + i);
        if (Math.hypot((i0 + i + 0.5) * dx + WO[0] - player.x, (k0 + k + 0.5) * dx + WO[1] - player.z) < 0.5) continue;
        const key = cd === 0 ? 'sand' : Math.floor(cd);
        const o = out[key] || (out[key] = { cols: 0, perCell: 0, raw: 0, smooth: 0 });
        o.cols++; if (cd > 0) o.perCell += cnt[j] / cd; o.raw += ca[j * 4 + 1] - st.levelRef; o.smooth += ca[j * 4] - st.levelRef;
      }
      for (const k in out) { const o = out[k]; o.perCell = +(o.perCell / o.cols).toFixed(2); o.raw = +(o.raw / o.cols * 1000).toFixed(1); o.smooth = +(o.smooth / o.cols * 1000).toFixed(1); }
      return out;
    }
    // (test: the sheet's heights (mm) along x through the box's middle, every 'step' cells, out to 'n' each side)
    async function sheetLine(n = 40, stepC = 4, field = 0, dir = [1, 0]) {
      const rb = device.createBuffer({ size: NH * NH * 16, usage: BUw.COPY_DST | BUw.MAP_READ });
      const enc = device.createCommandEncoder(); enc.copyBufferToBuffer(hfBuf, 0, rb, 0, NH * NH * 16); device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const a = new Float32Array(rb.getMappedRange());
      const ci = Math.floor((win.minx + L / 2) / hdx), ck = Math.floor((win.minz + L / 2) / hdx), w = (i) => ((i % NH) + NH) % NH;
      const out = [];
      for (let j = -n; j <= n; j++) out.push(Math.round(a[(w(ck + Math.round(j * stepC * dir[1])) * NH + w(ci + Math.round(j * stepC * dir[0]))) * 4 + field] * 1000));
      let mx = 0; for (let i = 0; i < NH * NH; i++) mx = Math.max(mx, Math.abs(a[i * 4]));
      rb.unmap(); rb.destroy();
      return { line: out.join(' '), maxAbs: +(mx * 1000).toFixed(1), him: [+((player.x - WO[0] - win.minx - L / 2) / hdx / stepC).toFixed(1), +((player.z - WO[1] - win.minz - L / 2) / hdx / stepC).toFixed(1)] };
    }
    // test hooks: stand him where the water is this deep (and the box fits); drop the test ball
    // (ang given: stand him on the ray from the lake's middle at that angle (radians), coming in from the shore, at the
    // first place the water is that deep; the box no longer has to fit. Returns x, z, depth and the downhill direction there)
    function goto(depth = 0.75, ang) {
      // (round 4, after the check: a test ball left from drop() is taken out. The box follows the ball while it is in,
      // so a run started after a drop left the box behind and its splash died within a second)
      ball.on = false;
      if (ang !== undefined) {
        for (let rr = 320; rr > 0; rr -= 0.02) {
          const x = LAKE_C[0] + rr * Math.cos(ang), z = LAKE_C[1] + rr * Math.sin(ang), d = YW - heightAt(x, z);
          if (d >= depth) {
            if (tour.on) setTour(false);
            player.x = x; player.z = z; player.vx = player.vz = 0; player.y = heightAt(x, z);
            const e = 1, gx = heightAt(x + e, z) - heightAt(x - e, z), gz = heightAt(x, z + e) - heightAt(x, z - e), gl = Math.hypot(gx, gz) || 1;
            return [+x.toFixed(2), +z.toFixed(2), +d.toFixed(3), -gx / gl, -gz / gl];
          }
        }
        return null;
      }
      for (let rr = 0; rr < 260; rr += 1.5) for (let k = 0; k < 48; k++) {
        const a = k / 48 * 2 * Math.PI, x = LAKE_C[0] + rr * Math.cos(a), z = LAKE_C[1] + rr * Math.sin(a);
        const d = YW - heightAt(x, z);
        if (Math.abs(d - depth) < 0.03 && minDepth(x, z) > Math.min(depth - 0.12, LEVEL0 + 0.04)) {
          if (tour.on) setTour(false);
          player.x = x; player.z = z; player.vx = player.vz = 0; player.y = heightAt(x, z);
          return [+x.toFixed(2), +z.toFixed(2), +d.toFixed(3)];
        }
      }
      return null;
    }
    // (test: turn the eye so that W walks him along the shore with the lake on his right ('along'), on his left ('back'),
    // straight into the lake ('in') or straight out ('out'); 'side' looks at him from the lake, 'lake' from the land)
    function face(way = 'along') {
      const e = 1, gx = heightAt(player.x + e, player.z) - heightAt(player.x - e, player.z), gz = heightAt(player.x, player.z + e) - heightAt(player.x, player.z - e), gl = Math.hypot(gx, gz) || 1;
      const dn = [-gx / gl, -gz / gl];      // downhill
      const d = way === 'in' || way === 'lake' ? dn : way === 'out' || way === 'side' ? [-dn[0], -dn[1]] : way === 'back' ? [dn[1], -dn[0]] : [-dn[1], dn[0]];
      cam.yaw = Math.atan2(-d[1], -d[0]);
      return d;
    }
    // (test recipes for the shallows, used from the console as h.water.test.*: he walks, runs or sprints along the shore,
    // held to one depth by steering, from the place goto(depth, ang) gives (ang defaults to pi: an open beach).
    //   trial: the tallest water (m above the level), the most particles over 10 and 25 cm, and the white water's counts
    //   shot: one still from the camera as it is set, paused there.  strip: n frames dt apart.
    //   side: the same seen side-on from the lake, with the stage-1 balls (dots) or the normal drawing)
    const test = (() => {
      const H = () => window.__grass;
      const gaitKeys = (gait, on) => { for (const k of (gait === 'walk' ? ['KeyW', 'AltLeft'] : gait === 'sprint' ? ['KeyW', 'ShiftLeft'] : ['KeyW'])) keys[k] = on; };
      const steer = (target, way = 'back') => () => {
        const e = 1, gx = heightAt(player.x + e, player.z) - heightAt(player.x - e, player.z), gz = heightAt(player.x, player.z + e) - heightAt(player.x, player.z - e), gl = Math.hypot(gx, gz) || 1;
        const dn = [-gx / gl, -gz / gl], al = way === 'back' ? [dn[1], -dn[0]] : [-dn[1], dn[0]];
        const k = Math.max(-0.6, Math.min(0.6, (target - (YW - heightAt(player.x, player.z))) * 6));
        cam.yaw = Math.atan2(-(al[1] + dn[1] * k), -(al[0] + dn[0] * k));
      };
      async function start(gait, depth, secs, ang) {
        const h = H(); h.unsheet(); h.paused = false;
        goto(depth, ang); face('back'); await h.advance(1);
        gaitKeys(gait, true);
        const sf = steer(depth); await h.advance(secs, 60, sf);
        return sf;
      }
      async function trial(gait = 'run', depth = 0.25, secs = 1.0, ang = Math.PI) {
        const h = H(), sf = await start(gait, depth, 1.5, ang);
        let ym = 0, a10 = 0, a25 = 0, dm = 0; const n = Math.round(secs / 0.2);
        for (let i = 0; i < n; i++) { await h.advance(0.2, 60, sf); const a = await audit(); ym = Math.max(ym, a.ymax); a10 = Math.max(a10, a.above10); a25 = Math.max(a25, a.above25); dm += player.depth / n; }
        const c = await count(); gaitKeys(gait, false);
        return { gait, depth: +dm.toFixed(2), speed: +player.speed.toFixed(2), ym, a10, a25, spray: c.spray, mist: c.mist, fleck: c.fleck, bub: c.bubble, dry: c.dry, state: st.state };
      }
      const CROP = { x: 0.345, y: 0.42, w: 0.31, h: 0.38 };
      async function shot(gait = 'run', depth = 0.25, secs = 2.0, crop = CROP, ang = Math.PI) {
        const h = H(); await start(gait, depth, secs, ang);
        h.paused = true; await h.advance(0.02); await h.sheet(1, 0, crop, 1); h.paused = false; gaitKeys(gait, false);
        return { depth: +player.depth.toFixed(3), speed: +player.speed.toFixed(2) };
      }
      async function strip(gait = 'run', depth = 0.25, n = 6, dt = 1 / 15, cols = 3, secs = 2.0, crop = CROP, ang = Math.PI) {
        const h = H(), sf = await start(gait, depth, secs, ang);
        await h.sheet(n, dt, crop, cols, sf); gaitKeys(gait, false);
        return { depth: +player.depth.toFixed(3), speed: +player.speed.toFixed(2) };
      }
      async function side(gait = 'run', depth = 0.25, n = 4, dt = 1 / 20, cols = 2, dots = true, secs = 2.0, crop = { x: 0.25, y: 0.3, w: 0.5, h: 0.5 }, ang = Math.PI) {
        const h = H(), sf = await start(gait, depth, secs, ang);
        wprof.dots = dots; wprof.noSprayDraw = dots;
        // (keys are relative to the eye: with the eye turned a quarter turn, D is his way forward)
        const st2 = () => { sf(); keys.KeyW = false; keys.KeyD = true; cam.yaw -= Math.PI / 2; };
        const p0 = cam.pitch, d0 = cam.dist; cam.pitch = 0.12; cam.dist = 5.0;
        await h.advance(0.4, 60, st2); await h.sheet(n, dt, crop, cols, st2);
        keys.KeyD = false; gaitKeys(gait, false); wprof.dots = false; wprof.noSprayDraw = false; cam.pitch = p0; cam.dist = d0;
        const a = await audit();
        return { depth: +player.depth.toFixed(3), speed: +player.speed.toFixed(2), ymax: a.ymax, a10: a.above10, a25: a.above25 };
      }
      // map: the sheet from above, drawn over the page: red where it stands above the still level, blue below (full
      // colour at +-range m), green for the foam it carries; 'span' sheet cells a side, the box in the middle. Each call
      // adds a tile (four to a row); unmap() clears them. A disc, a square or a trench that travels with him shows here.
      let mapN = 0;
      async function map(range = 0.1, span = 256, label = '') {
        const a = new Float32Array(await grab(hfBuf, NH * NH * 16));
        let c = document.getElementById('wmap');
        if (!c) { c = document.createElement('canvas'); c.id = 'wmap'; c.style.cssText = 'position:fixed;left:0;top:0;z-index:100;width:100vw;height:100vh;background:#000'; document.body.appendChild(c); c.width = 1600; c.height = Math.round(1600 * innerHeight / innerWidth); mapN = 0; }
        const g = c.getContext('2d'), img = g.createImageData(span, span);
        const ci = Math.floor((win.minx + L / 2) / hdx), ck = Math.floor((win.minz + L / 2) / hdx), w = (i) => ((i % NH) + NH) % NH;
        for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
          const o = (w(ck + y - span / 2) * NH + w(ci + x - span / 2)) * 4, e = Math.max(-1, Math.min(1, a[o] / range)), q = (y * span + x) * 4;
          img.data[q] = 128 + 127 * e; img.data[q + 1] = 128 + 127 * Math.min(1, a[o + 2]) - 60 * Math.abs(e); img.data[q + 2] = 128 - 127 * e; img.data[q + 3] = 255;
        }
        const tmp = document.createElement('canvas'); tmp.width = tmp.height = span; tmp.getContext('2d').putImageData(img, 0, 0);
        const n = mapN++, S = 380;
        g.imageSmoothingEnabled = false; g.drawImage(tmp, (n % 4) * (S + 10), Math.floor(n / 4) * (S + 30) + 24, S, S);
        g.fillStyle = '#fff'; g.font = '18px monospace'; g.fillText(label + ' +-' + range + ' m, ' + (span * hdx).toFixed(1) + ' m wide', (n % 4) * (S + 10), Math.floor(n / 4) * (S + 30) + 18);
      }
      const unmap = () => { const c = document.getElementById('wmap'); if (c) c.remove(); mapN = 0; };
      return { trial, shot, strip, side, steer, gaitKeys, map, unmap };
    })();
    function drop(h = 1.3, x, z) {
      if (h === 0 || h === false) { ball.on = false; return; }
      if (x === undefined || z === undefined) {
        x = undefined;
        for (let k = 0; k < 16; k++) {
          const a = k / 16 * 2 * Math.PI, px = player.x + 4 * Math.cos(a), pz = player.z + 4 * Math.sin(a);
          if (minDepth(px, pz) >= LEVEL0 + 0.05) { x = px; z = pz; break; }
        }
        if (x === undefined) return null;
      }
      const sx2 = x - WO[0], sz2 = z - WO[1];
      // (if the box has to move to it, the ball is held still for a moment while the fresh water settles)
      const far = st.state === 'off' || Math.hypot(sx2 - win.cx, sz2 - win.cz) > 0.3;
      Object.assign(ball, { on: true, x: sx2, z: sz2, y: st.levelRef + h, vx: 0, vy: 0, vz: 0, hold: far ? 1.5 : 0 });
      return [+x.toFixed(2), +z.toFixed(2)];
    }
    return {
      step, draw, drawLake, drawPost, keepDepth, audit, count, goto, face, test, grab, bedStats, bufs: { particleBuf, colBuf, gridVBuf, presBuf, hfBuf, hfVelBuf, sprayBuf, ctlBuf }, drawCount, lay, drop, ball, sheetLine, win, stats, prof: wprof, WO, YB, colDepth, bedTab,
      cfg: { dx, G, Gy, NP, NT, NH, L, LEVEL0, YCUT, wq, DRYC, KERBROW, WAKE_ON, WAKE_OFF },
      get state() { return st.state; }, get level() { return st.levelRef; }, get steps() { return st.n; },
    };
  })() : null;
  function stepWater(enc, dt) { if (liquid) liquid.step(enc, dt); }
  function drawWater(p) { if (liquid) liquid.draw(p); }
  function drawLake(p) { if (liquid) liquid.drawLake(p); else { p.setPipeline(pWater); p.draw(4); } }
  function drawWaterPost(enc) { if (liquid) liquid.drawPost(enc); }
  function waterKeepsDepth() { return !!liquid && liquid.keepDepth(); }
  // The tour in the water: its stretch along the shore (55 s) walks ankle deep for 6 s, then keeps shin deep (0.25 m,
  // ?wshal=) for 24 s, walking 5 s and running 4 s by turns, where the real water wakes round his feet (round 2: the
  // bed is in the solver); then goes out thigh deep (?wtour=), wades and jumps every 8 s, and comes back to the edge
  // for the last 9 s. Returns the depth to keep to; sets tour.jump when he should jump and tour.shoreRun when he
  // should run. (?liquid=0: ankle deep at a walk, as before.)
  function tourWade(t, dt) {
    t.shoreRun = false;
    if (!liquid) return 0.12;
    const s = t.shore, shal = s > 6 && s < 30, deep = s >= 30 && s < 46;
    t.shoreRun = shal && (s - 6) % 9 > 5;
    if (deep && player.depth > 0.55 && !player.air) {
      t.wadeJ = (t.wadeJ || 0) + dt;
      if (t.wadeJ > 8) { t.wadeJ = 0; t.jump = true; }
    } else if (!deep) t.wadeJ = 0;
    return deep ? num('wtour', 0.75) : shal ? num('wshal', 0.25) : 0.12;
  }
  // (the test hooks: window.__grass.water, put there once the page has made window.__grass)

  // ------------------------------------------------------------------ trees
  // Two kinds, both built here point by point: a broad-crowned tree whose crown is a heap of lumpy
  // balls, and a fir of stacked skirts. Each has three versions, finer to coarser, and stands in the
  // land by the thousand: the woods are laid out once at start-up from the map of where forest grows,
  // sorted into squares of ground, and each square is drawn with the version its distance calls for.
  function icosphere(sub) {
    const t = (1 + Math.sqrt(5)) / 2;
    let v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map(v3.norm);
    let f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
    for (let s2 = 0; s2 < sub; s2++) {
      const cache = new Map(), nf = [];
      const mid = (a, b) => { const k = a < b ? a * 65536 + b : b * 65536 + a; if (!cache.has(k)) { cache.set(k, v.length); v.push(v3.norm(v3.add(v[a], v[b]))); } return cache.get(k); };
      for (const [a, b, c] of f) { const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a); nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]); }
      f = nf;
    }
    return { v, f };
  }
  const TREEV = 32;      // place (3), normal (3), how open to the sky, part (0 trunk, 1 and up leaves, with a phase for its sway)
  function meshBuilder() {
    const d = [], idx = [];
    return {
      d, idx, n: 0,
      vert(p, n, ao, part) { d.push(p[0], p[1], p[2], n[0], n[1], n[2], ao, part); return this.n++; },
      tri(a, b, c) { idx.push(a, b, c); },
      // a tube along a path of points with a radius at each
      tube(path, radii, sides, part) {
        const rings = [];
        for (let i = 0; i < path.length; i++) {
          const a = path[Math.max(i - 1, 0)], b = path[Math.min(i + 1, path.length - 1)], ax = v3.norm(v3.sub(b, a));
          const s2 = v3.norm(v3.cross(ax, Math.abs(ax[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])), u = v3.cross(s2, ax), ring = [];
          for (let k = 0; k < sides; k++) { const an = k / sides * 2 * Math.PI, nn = v3.add(v3.scale(s2, Math.cos(an)), v3.scale(u, Math.sin(an))); ring.push(this.vert(v3.add(path[i], v3.scale(nn, radii[i])), nn, 0.55 + 0.45 * i / (path.length - 1), part)); }
          rings.push(ring);
        }
        for (let i = 0; i + 1 < rings.length; i++) for (let k = 0; k < sides; k++) { const a = rings[i][k], b = rings[i][(k + 1) % sides], c = rings[i + 1][k], e = rings[i + 1][(k + 1) % sides]; this.tri(a, b, c); this.tri(b, e, c); }
      },
      finish() {
        const vb = device.createBuffer({ size: d.length * 4, usage: BU.VERTEX | BU.COPY_DST }); device.queue.writeBuffer(vb, 0, new Float32Array(d));
        const ib = device.createBuffer({ size: Math.ceil(idx.length / 2) * 8, usage: BU.INDEX | BU.COPY_DST }); device.queue.writeBuffer(ib, 0, new Uint32Array(idx));
        return { vb, ib, count: idx.length };
      },
    };
  }
  function buildBroadleaf(sub, nPuffs) {
    const R = rng(4242), M = meshBuilder();
    const Hh = 3.9, C = [0.3, Hh + 2.7, 0.1], RX = 4.4, RY = 3.2, Cn = [C[0], C[1] - 1.4, C[2]];
    M.tube([[0, -0.4, 0], [0.02, 0.5, 0], [0.10, 1.9, 0.05], [0.24, Hh, 0.08], [0.3, Hh + 1.6, 0.1]], [0.52, 0.36, 0.28, 0.22, 0.10], sub > 0 ? 8 : 5, 0);
    if (sub > 0) for (let b = 0; b < 3; b++) { const an = b * 2.1 + 0.4, o = [Math.cos(an), 0, Math.sin(an)]; M.tube([[0.2, Hh - 0.5, 0.07], v3.add([0.2, Hh + 0.5, 0.07], v3.scale(o, 1.2)), v3.add([0.2, Hh + 1.5, 0.07], v3.scale(o, 2.4))], [0.15, 0.11, 0.05], 5, 0); }
    const ico = icosphere(sub);
    // a big ball at the heart of the crown, and smaller ones all over its outside: a knobbly outline
    const puffs = [[C, 2.7]];
    for (let i = 1; i < 34; i++) {
      const y = R() * 1.35 - 0.38, an = R() * 2 * Math.PI, hr = Math.sqrt(Math.max(0.05, 1 - Math.min(1, y * y))), k = 0.70 + 0.16 * R();
      puffs.push([[C[0] + Math.cos(an) * hr * RX * k, C[1] + y * RY * k, C[2] + Math.sin(an) * hr * RX * k], 1.05 + 0.95 * R()]);
    }
    for (let i = 0; i < nPuffs; i++) {
      const [pc, pr] = puffs[i], ph = R() * 6.28, base = M.n;
      for (const v of ico.v) {
        const lump = 1 + (sub > 1 ? 0.15 : 0.0) * (Math.sin(v[0] * 4.1 + ph) * Math.sin(v[1] * 3.7 + ph * 1.3) + Math.sin(v[2] * 5.3 + ph * 0.7) * 0.6);
        const p = [pc[0] + v[0] * pr * lump, pc[1] + v[1] * pr * 0.84 * lump, pc[2] + v[2] * pr * lump];
        const far = v3.len(v3.sub(p, Cn)) / (RX * 1.05);
        const ao = clamp(0.20 + 0.80 * far * far, 0, 1) * (0.50 + 0.50 * clamp((p[1] - (C[1] - RY)) / (2 * RY), 0, 1));
        M.vert(p, v, ao, 1 + (i % 7) * 0.13);
      }
      for (const [a2, b2, c2] of ico.f) M.tri(base + a2, base + b2, base + c2);
    }
    return M.finish();
  }
  function buildFir(tiers, sides) {
    const M = meshBuilder(), Hh = 12;
    if (tiers > 1) M.tube(tiers > 4 ? [[0, -0.4, 0], [0, Hh * 0.2, 0], [0, Hh * 0.55, 0]] : [[0, -0.4, 0], [0, Hh * 0.3, 0]], tiers > 4 ? [0.26, 0.20, 0.10] : [0.26, 0.18], tiers > 4 ? 5 : 3, 0);
    for (let i = 0; i < tiers; i++) {
      const f = i / tiers, y0 = Hh * (0.13 + 0.80 * f), y1 = i === tiers - 1 ? Hh : y0 + Hh * (0.30 - 0.10 * f), r0 = Math.pow(1 - f, 0.85) * Hh * 0.215 + 0.22;
      const apex = M.vert([0, y1, 0], [0, 1, 0], 0.55 + 0.45 * f, 1 + i * 0.11), ring = [];
      for (let k = 0; k < sides; k++) {
        const an = (k + (i % 2) * 0.5) / sides * 2 * Math.PI, rr = r0 * (k % 2 ? 0.80 : 1.08), o = [Math.cos(an), 0, Math.sin(an)];
        ring.push(M.vert([o[0] * rr, y0 - (k % 2 ? 0 : 0.35), o[2] * rr], v3.norm([o[0], 0.55, o[2]]), (0.50 + 0.50 * f) * (k % 2 ? 0.75 : 1), 1 + i * 0.11));
      }
      for (let k = 0; k < sides; k++) M.tri(apex, ring[(k + 1) % sides], ring[k]);
    }
    return M.finish();
  }
  const treeMesh = { broad: [buildBroadleaf(2, 30), buildBroadleaf(1, 22), buildBroadleaf(0, 9)], fir: [buildFir(7, 10), buildFir(4, 6), buildFir(1, 5)] };
  const TREE_LOD = { broad: [70, 380], fir: [150, 520] }, TTILE = 320;
  const trees = { broad: { tiles: [], buf: null, n: 0 }, fir: { tiles: [], buf: null, n: 0 } };
  const trunks = new Map();
  const lampOcc = new Map();      // (for the lantern's shadows and the flying leaves: x, z, thickness, how high, by the same squares)
  const occPut = (x, z, r, top) => { const k = Math.floor(x / 8) * 4096 + Math.floor(z / 8); let a = lampOcc.get(k); if (!a) { a = []; lampOcc.set(k, a); } a.push(x, z, r, top); };
  function avoidTrunks(x, z) {
    const cx = Math.floor(x / 8), cz = Math.floor(z / 8);
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const a = trunks.get((cx + i) * 4096 + cz + j); if (!a) continue;
      for (let k = 0; k < a.length; k += 3) { const dx = x - a[k], dz = z - a[k + 1], d = Math.hypot(dx, dz); if (d < a[k + 2] && d > 1e-4) { x = a[k] + dx / d * a[k + 2]; z = a[k + 1] + dz / d * a[k + 2]; } }
    }
    return [x, z];
  }
  // ---- ferns and herbs wherever he goes (2026-11-16: laid out once they reached only 700 m from the start, there
  // being too many to keep for the whole land). They are worked out a square of ground at a time (PT across) as the
  // eye comes within their reach, always the same ones for the same square (the square's own number seeds them),
  // and written into a part of the broad trees' table kept free for them (POOL_T squares of POOL_S plants); a square
  // gone out of reach gives its place up to a new one. He walks through them.
  function clearOf(boxes, X, Z) {
    let k = 1;
    for (const [x, z, hx, hz, c, sn, rd, e, least = 0] of boxes) { const a = X - x, b = Z - z, d = Math.hypot(Math.max(Math.abs(a * c + b * sn) - hx, 0), Math.max(Math.abs(b * c - a * sn) - hz, 0)) - rd; k = Math.min(k, lerp(least, 1, sstep(0, e, d))); }
    return k;
  }
  const PT = 80, POOL_T = 36, POOL_S = 640, SMALL_FAR = 130;      // (130 m: at 240 a dense wood had 16,000 of them in reach, and listing them took 2.3 ms a frame)
  const offPath = (x, z, m) => { const u = x * VDIR[0] + z * VDIR[1], w = -x * VDIR[1] + z * VDIR[0]; return !(u > -36 && u < 370 && Math.abs(w - pathW(u)) < m) && Math.hypot(x - START[0], z - START[1]) > m + 1; };
  function smallOf(tx, tz) {
    const out = [], x0 = tx * PT, z0 = tz * PT;
    const add = (x, z, scale, which, yaw, tint, rnd) => {
      if (out.length >= POOL_S * 9 || x < x0 || x >= x0 + PT || z < z0 || z >= z0 + PT || x * x + z * z > 2760 * 2760) return;
      const y = heightAt(x, z); if (y < YW + 0.3 || !offPath(x, z, 2.5)) return;
      { const [X, Z] = toCab(x, z); if (Z < -28.5 || Math.hypot(X, Z + 3) < 15 || clearOf(yard, X, Z) < 0.7) return; }
      out.push(x, y - 0.02, z, scale, yaw, tint, rnd, 0, which);
    };
    // ferns in and round the woods
    { const R = rng(((Math.imul(tx, 73856093) ^ Math.imul(tz, 19349663)) ^ 0x51ed) >>> 0);
      for (let gz = 0; gz < PT; gz += 2.3) for (let gx = 0; gx < PT; gx += 2.3) {
        const x = x0 + gx + R() * 2.3, z = z0 + gz + R() * 2.3, pr = R(), sc = 0.85 + 0.60 * R(), wh = 8 + (R() < 0.5 ? 1 : 0), yaw = R() * 6.28, tint = 0.8 + 0.4 * R(), rnd = R();
        if (pr < 0.32 && fieldAt(x, z)[0] >= 0.03) add(x, z, sc, wh, yaw, tint, rnd);
      } }
    // patches: bracken on the open hillside (cells of 44 m, one in six) and drifts of tall herbs on the meadow (cells
    // of 30 m, three in ten). A patch belongs to its cell: every square it lies across takes its own part of it.
    const patch = (cell, share, n0, n1, rad, seed, which0, sc0, sc1, need) => {
      for (let cz = Math.floor((z0 - rad) / cell); cz <= Math.floor((z0 + PT + rad) / cell); cz++) for (let cx = Math.floor((x0 - rad) / cell); cx <= Math.floor((x0 + PT + rad) / cell); cx++) {
        const R = rng(((Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663)) ^ seed) >>> 0);
        if (R() > share) continue;
        const px = (cx + R()) * cell, pz = (cz + R()) * cell, n = n0 + Math.floor(R() * (n1 - n0));
        if (need && !need(px, pz)) continue;
        for (let q = 0; q < n; q++) {
          const a = R() * 6.28, rr = rad * Math.sqrt(R()), sc = sc0 + (sc1 - sc0) * R(), wh = which0 + (R() < 0.5 ? 1 : 0), yaw = R() * 6.28, tint = 0.8 + 0.4 * R(), rnd = R();
          add(px + Math.cos(a) * rr, pz + Math.sin(a) * rr, sc, wh, yaw, tint, rnd);
        }
      }
    };
    patch(44, 0.17, 16, 36, 7.5, 0x7a11, 8, 1.0, 1.6, null);
    patch(30, 0.30, 12, 28, 9, 0x3c0d, 10, 0.7, 1.3, (x, z) => fieldAt(x, z)[0] <= 0.12);
    return out;
  }
  // which squares' ferns and herbs are in the table now; called each frame with where the eye is
  function updateSmall(eye) {
    const B = trees.broad, P = B.pool; if (!P || prof.noPlants || !B.mesh) return;
    P.stamp++;
    const R = SMALL_FAR + PT * 0.72, want = [];
    for (let tz = Math.floor((eye[2] - R) / PT); tz <= Math.floor((eye[2] + R) / PT); tz++) for (let tx = Math.floor((eye[0] - R) / PT); tx <= Math.floor((eye[0] + R) / PT); tx++) {
      const cx = (tx + 0.5) * PT, cz = (tz + 0.5) * PT, d = Math.hypot(cx - eye[0], cz - eye[2]);
      if (d - PT * 0.72 > SMALL_FAR) continue;
      const key = tx * 8192 + tz, t = P.tiles.get(key);
      if (t) t.stamp = P.stamp; else want.push([d, tx, tz, key, cx, cz]);
    }
    if (want.length) {
      want.sort((a, b) => a[0] - b[0]);
      // (the first time, and after a leap, all at once; walking, a square or two a frame)
      let room = want.length > 12 ? want.length : 2;
      for (const [, tx, tz, key, cx, cz] of want) {
        if (room-- <= 0) break;
        let slot = P.free.pop();
        if (slot === undefined) { for (const [k, t] of P.tiles) if (t.stamp !== P.stamp) { slot = t.slot; P.tiles.delete(k); break; } }
        if (slot === undefined) break;
        const t0 = performance.now();
        const recs = smallOf(tx, tz), first = P.first + slot * POOL_S, cnt = recs.length / 9;
        for (let i = 0; i < cnt; i++) { for (let q = 0; q < 8; q++) B.src[(first + i) * 8 + q] = recs[i * 9 + q]; B.plant[first + i] = recs[i * 9 + 8] + 1; B.mesh[first + i] = NBROAD + recs[i * 9 + 8]; }
        P.tiles.set(key, { slot, first, count: cnt, cx, cz, cy: heightAt(cx, cz), far: SMALL_FAR, half: PT * 0.72, stamp: P.stamp });
        P.made++; P.ms = Math.max(P.ms || 0, performance.now() - t0);      // (the longest a square has taken to work out, ms: for a test)
      }
    }
    B.dtiles.length = 0; let n = 0;
    for (const t of P.tiles.values()) if (t.stamp === P.stamp && t.count) { B.dtiles.push(t); n += t.count; }
    trees.plantCount.small = n; trees.plantCount.squares = B.dtiles.length;
  }
  {
    const R = rng(777), lists = { broad: [], fir: [] };
    // (nothing of the woods on the sea side, nor within reach of the cabin's walls)
    const inYard = (x, z, r) => { const [X, Z] = toCab(x, z); return Z < -26 || Math.hypot(X, Z + 3) < r; };
    const put = (kind, x, z, scale) => {
      if (inYard(x, z, 21)) return;
      const y = heightAt(x, z); if (y < YW + 0.8) return;
      lists[kind].push([x, y - 0.15, z, scale, R() * 6.28, 0.8 + 0.4 * R(), R(), kind === 'fir' ? 1 : 0]);
      // (and remembered by the square of ground they stand in, so the walker can be kept out of their trunks)
      const k = Math.floor(x / 8) * 4096 + Math.floor(z / 8); let a = trunks.get(k); if (!a) { a = []; trunks.set(k, a); } a.push(x, z, (kind === 'fir' ? 0.30 : 0.50) * scale + 0.25);
      occPut(x, z, (kind === 'fir' ? 0.20 : 0.30) * scale, y + 30);
    };
    // a few placed by hand, along the vista (metres along it, metres across it, size)
    // (?orchard=1: instead of those, one of every grown tree in rows by the start, to look them over)
    const handPts = num('orchard', 0) ? Array.from({ length: 24 }, (_, k) => [24 + 19 * (k % 6), -30 + 19 * Math.floor(k / 6), 1])
      : [[38, -26, 1.30], [128, 52, 1.0], [141, 60, 0.78], [-70, 44, 1.15], [205, -78, 1.2], [214, -64, 0.85], [262, 100, 1.05], [300, -30, 0.9], [-30, -120, 1.1], [90, -150, 1.25], [100, -160, 0.8], [320, 150, 1.1]];
    for (const [u, w, sc] of handPts) put('broad', VDIR[0] * u - VDIR[1] * w, VDIR[1] * u + VDIR[0] * w, sc);
    const handSet = new Map(lists.broad.map((t, k) => [t, k + 1]));
    for (const [which, X, Z, sc] of opts.trees || []) {
      const [x, z] = fromCab(X, Z), L = which === 'fir' ? lists.fir : lists.broad, n = L.length; put(which === 'fir' ? 'fir' : 'broad', x, z, sc);
      if (which !== 'fir' && L.length > n) handSet.set(L[n], which + 1);
    }      // (each of these is given a grown tree of its own, in this order: see B.mesh)
    // the woods: one tree to a square of ground wherever forest grows, so the crowns close up; firs higher, broad crowns lower
    const SP = num('treesp', 5.2), HALF = 2700;
    for (let gz = -HALF; gz < HALF; gz += SP) for (let gx = -HALF; gx < HALF; gx += SP) {
      if (gx * gx + gz * gz > HALF * HALF) continue;
      const x = gx + R() * SP, z = gz + R() * SP;
      const f = fieldAt(x, z)[0];
      if (f < 0.04 || R() > f) continue;
      const h = heightAt(x, z);
      const fir = h > 60 + 30 * R();
      if (!fir && R() > 0.36) continue;                   // broad-crowned trees stand further apart
      put(fir ? 'fir' : 'broad', x, z, fir ? 0.65 + 0.75 * R() : 0.75 + 0.55 * R());
    }
    // ---- bushes (2026-11-16): laid out once, like the trees: a few by hand round the start, a belt of scrub where
    // woods end, clumps on the open meadow. Kept off the footpath. A bush stops the walker as a trunk does.
    const plants = [], R2 = rng(4242);
    const putPlant = (x, z, scale, which, cls) => {
      if (inYard(x, z, 17)) return;
      const y = heightAt(x, z); if (y < YW + (cls === 0 ? 0.9 : 0.3)) return;
      plants.push([x, y - 0.02, z, scale, R2() * 6.28, 0.8 + 0.4 * R2(), R2(), 0, which, cls]);
      if (cls === 0) { const k = Math.floor(x / 8) * 4096 + Math.floor(z / 8); let a = trunks.get(k); if (!a) { a = []; trunks.set(k, a); } a.push(x, z, 0.28 * scale + 0.15); occPut(x, z, 0.55 * scale, y + 1.5 * scale); }
    };
    // (which bush: hazel and thorn thicket at a wood's edge, gorse and thicket and rose in the open)
    const bushAt = (x, z, edge) => { const r = R2(), kd = edge ? (r < 0.5 ? 0 : r < 0.85 ? 1 : 3) : (r < 0.4 ? 2 : r < 0.75 ? 1 : 3); putPlant(x, z, 0.75 + 0.6 * R2(), kd + (R2() < 0.5 ? 4 : 0), 0); };
    if (params.get('plants') !== '0') {
      for (const [u, w, e] of [[27, -39, 1], [32, -34, 0], [50, -35, 0], [58, -21, 1], [15, 28, 0], [22, 32, 0], [67, 11, 1], [85, -13, 0], [91, -8, 0], [113, 31, 1], [150, -21, 0], [156, -16, 1], [-9, -15, 0], [-15, -10, 1], [44, 30, 0], [48, 34, 1]])
        { const x = VDIR[0] * u - VDIR[1] * w, z = VDIR[1] * u + VDIR[0] * w; if (offPath(x, z, 4)) bushAt(x, z, !!e); }
      const nHand = plants.length;
      for (let gz = -HALF; gz < HALF; gz += 7) for (let gx = -HALF; gx < HALF; gx += 7) {
        if (gx * gx + gz * gz > HALF * HALF) continue;
        const x = gx + R2() * 7, z = gz + R2() * 7, f = fieldAt(x, z)[0];
        if (f < 0.004 || f > 0.30 || R2() > 0.42 * (1 - Math.abs(f - 0.09) / 0.21) || !offPath(x, z, 4)) continue;
        bushAt(x, z, true);
      }
      for (let gz = -1500; gz < 1500; gz += 64) for (let gx = -1500; gx < 1500; gx += 64) {
        if (R2() > 0.22) continue;
        const cx = gx + R2() * 64, cz = gz + R2() * 64;
        if (fieldAt(cx, cz)[0] > 0.02 || heightAt(cx, cz) < YW + 2) continue;
        for (let q = 2 + Math.floor(R2() * 4); q > 0; q--) { const a = R2() * 6.28, rr = 1.5 + 6 * R2(), x = cx + Math.cos(a) * rr, z = cz + Math.sin(a) * rr; if (offPath(x, z, 4)) bushAt(x, z, false); }
      }
      // (no more than nine thousand bushes: the scrub is thinned evenly if there are more)
      { const keep = 9000; if (plants.length > keep) { const pr = (keep - nHand) / (plants.length - nHand); let o = nHand; for (let i = nHand; i < plants.length; i++) if (R2() < pr) plants[o++] = plants[i]; plants.length = o; } }
      const nBush = plants.length;
      trees.plantCount = { bushes: nBush, small: 0 };
    }
    for (const kind of ['broad', 'fir']) {
      const L = lists[kind], T = trees[kind], byTile = new Map();
      for (const t of L) { const k = Math.floor(t[0] / TTILE) + ',' + Math.floor(t[2] / TTILE); if (!byTile.has(k)) byTile.set(k, []); byTile.get(k).push(t); }
      const NP = kind === 'broad' ? plants.length + POOL_T * POOL_S : 0;
      const data = new Float32Array(Math.max(L.length + NP, 1) * 8); let o = 0;
      const hand = new Uint8Array(Math.max(L.length + NP, 1));
      for (const [k, arr] of byTile) {
        const [tx, tz] = k.split(',').map(Number);
        T.tiles.push({ first: o, count: arr.length, cx: (tx + 0.5) * TTILE, cz: (tz + 0.5) * TTILE, cy: heightAt((tx + 0.5) * TTILE, (tz + 0.5) * TTILE) });
        for (const t of arr) { data.set(t, o * 8); hand[o] = handSet.get(t) || 0; o++; }
      }
      T.hand = hand; T.nt = L.length;
      if (kind === 'broad') {
        // (the small plants after the trees, in squares of ground of their own, PT across; far: how far off a square's are drawn)
        T.ptiles = []; T.plant = new Uint8Array(Math.max(L.length + NP, 1));
        const byP = new Map();
        for (const t of plants) { const k = t[9] + ',' + Math.floor(t[0] / PT) + ',' + Math.floor(t[2] / PT); if (!byP.has(k)) byP.set(k, []); byP.get(k).push(t); }
        for (const [k, arr] of byP) {
          const [cls, tx, tz] = k.split(',').map(Number);
          T.ptiles.push({ first: o, count: arr.length, cx: (tx + 0.5) * PT, cz: (tz + 0.5) * PT, cy: heightAt((tx + 0.5) * PT, (tz + 0.5) * PT), far: cls ? 240 : 520, half: PT * 0.72 });
          for (const t of arr) { data.set(t.slice(0, 8), o * 8); T.plant[o] = t[8] + 1; o++; }
        }
        // (and after the bushes, the part kept free for the ferns and herbs of the squares near the eye: updateSmall)
        T.pool = params.get('plants') === '0' ? null : { first: o, tiles: new Map(), free: Array.from({ length: POOL_T }, (_, k) => POOL_T - 1 - k), stamp: 0, made: 0 };
        T.dtiles = [];
      }
      T.n = L.length + NP; T.data = data;
      T.buf = device.createBuffer({ size: data.byteLength, usage: BU.VERTEX | BU.COPY_DST }); device.queue.writeBuffer(T.buf, 0, data);
    }
    // the broad-crowned trees are few enough to be sorted one by one: nearest first, in three runs
    trees.broad.src = trees.broad.data.slice(); trees.broad.runs = [0, 0, trees.broad.nt];
  }
  const treeWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    struct TI { @location(0) pos: vec3f, @location(1) nrm: vec3f, @location(2) misc: vec2f, @location(3) ip: vec4f, @location(4) iq: vec4f };
    struct TO { @builtin(position) pos: vec4f, @location(0) wp: vec3f, @location(1) nrm: vec3f, @location(2) misc: vec4f, @location(3) op: vec3f, @location(4) gn: vec3f };
    fn place(v: TI) -> vec3f {
      let c = cos(v.iq.x); let s = sin(v.iq.x);
      var p = vec3f(v.pos.x * c + v.pos.z * s, v.pos.y, -v.pos.x * s + v.pos.z * c) * v.ip.w;
      // the wind: the whole tree leans and rocks, more the higher up; leaves shiver
      let W = textureSampleLevel(coarseTex, sampRep, v.ip.xz / ${f1(WCN * WCCELL)}, 0.0);
      let sp = length(W.xy); let wd = W.xy / max(sp, 1e-3);
      let t = U.camPos.w;
      let hy = max(p.y, 0.0) / (9.0 * v.ip.w);
      let rock = sin(t * (1.1 + 0.5 * v.iq.z) + v.iq.z * 40.0) * 0.35 + sin(t * 2.3 + v.iq.z * 17.0) * 0.15;
      let amt = (0.010 + 0.030 * sp) * (1.0 + rock) * hy * hy * v.ip.w;
      p += vec3f(wd.x, 0.0, wd.y) * amt * 2.4;
      if (v.misc.y >= 1.0) {
        let ph = fract(v.misc.y) * 50.0 + v.iq.z * 20.0;
        p += vec3f(sin(t * 3.1 + ph + p.y), 0.4 * sin(t * 4.3 + ph * 1.3), cos(t * 2.7 + ph + p.x)) * (0.010 + 0.016 * sp) * (0.4 + 1.2 * W.z);
      }
      return p + v.ip.xyz;
    }
    @vertex fn vs(v: TI) -> TO {
      var o: TO;
      o.wp = place(v);
      let c = cos(v.iq.x); let s = sin(v.iq.x);
      var n = v.nrm;
      // a broad crown is lit as one rounded mass as much as ball by ball
      if (v.iq.w < 0.5 && v.misc.y >= 1.0) { n = normalize(v.nrm * 0.45 + normalize(v.pos - vec3f(0.3, 5.2, 0.1)) * 0.65); }
      o.nrm = vec3f(n.x * c + n.z * s, n.y, -n.x * s + n.z * c);
      o.gn = vec3f(v.nrm.x * c + v.nrm.z * s, v.nrm.y, -v.nrm.x * s + v.nrm.z * c);
      o.misc = vec4f(v.misc.x, v.misc.y, v.iq.y, v.iq.w);
      o.op = v.pos;
      o.pos = U.viewProj * vec4f(o.wp, 1.0);
      return o;
    }
    @vertex fn vsShadow(v: TI) -> @builtin(position) vec4f { return U.shadowVP * vec4f(place(v), 1.0); }
    @fragment fn fs(i: TO) -> @location(0) vec4f {
      let N = normalize(i.nrm); let L = U.sunDir.xyz;
      let toEye = U.camPos.xyz - i.wp; let dist = length(toEye); let V = toEye / dist;
      let ao = i.misc.x; let fir = i.misc.w > 0.5;
      let cs = cloudShade(i.wp) * landShade(i.wp.xz);
      var c: vec3f; var al = 1.0;
      if (i.misc.y < 1.0) {
        // the trunk
        let bark = vec3f(0.115, 0.085, 0.062) * (0.75 + 0.5 * nz(vec2f(i.op.x * 2.0 + i.op.z * 2.0, i.op.y * 0.35)).r);
        c = bark * (sunLight() * sat(dot(N, L)) * cs * shadowAt(i.wp + N * 0.1) * 0.9 + U.ambCol.rgb * 0.45 * ao);
      } else {
        // close to, the outline of each ball of leaves is ragged: leaves and gaps, not a smooth edge
        let near = 1.0 - smoothstep(110.0, 220.0, dist);
        if (near > 0.0) {
          let edge = 1.0 - abs(dot(normalize(i.gn), V));
          let leaf = nz(i.op.xz * 1.9 + i.op.y * 1.3).r * 0.6 + nz(i.op.zy * 4.3 + i.op.x * 2.1).g * 0.4;
          al = mix(1.0, smoothstep(0.0, 0.14, leaf - (edge - 0.58) * 2.3), near);
        }
        // the crown is painted in three tones; the turn from one to the next is broken into clusters of leaves
        let cl = (nz(i.op.xz * 0.17 + i.op.y * 0.12).r - 0.5) * 0.9 + (nz(i.op.xy * 0.52 + i.op.z * 0.33).g - 0.5) * 0.55;
        let ndl = dot(N, L);
        let t1 = smoothstep(-0.18, 0.12, ndl + cl * 0.45);
        let t2 = smoothstep(0.28, 0.56, ndl + cl * 0.85);
        var dark = vec3f(0.016, 0.052, 0.020); var mid = vec3f(0.042, 0.135, 0.032); var lite = vec3f(0.120, 0.270, 0.050);
        if (fir) { dark = vec3f(0.012, 0.040, 0.028); mid = vec3f(0.028, 0.092, 0.046); lite = vec3f(0.075, 0.180, 0.070); }
        let tint = 0.80 + 0.40 * (i.misc.z - 0.8) / 0.4;
        let sun = sunLight() * cs;
        let skyL = U.ambCol.rgb * (0.40 + 0.35 * N.y);
        c = dark * skyL * 1.7 * (0.40 + 0.60 * ao);
        c = mix(c, mid * tint * (sun * 0.75 + skyL * 0.85) * (0.50 + 0.50 * ao), t1);
        c = mix(c, lite * tint * (sun * 1.0 + skyL * 0.6), t2 * (0.35 + 0.65 * ao));
        // the sun behind the crown shines through its edge
        let rim = pow(1.0 - sat(dot(N, V)), 2.5) * sat(dot(V, -L) * 0.8 + 0.25);
        c += lite * sun * rim * 1.5 * ao;
      }
      return vec4f(applyAir(c, i.wp), al);
    }
  `;
  const treeBuffers = [
    { arrayStride: TREEV, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }, { shaderLocation: 2, offset: 24, format: 'float32x2' }] },
    { arrayStride: 32, stepMode: 'instance', attributes: [{ shaderLocation: 3, offset: 0, format: 'float32x4' }, { shaderLocation: 4, offset: 16, format: 'float32x4' }] },
  ];
  const mTree = shader(treeWGSL, 'tree');
  const treePipe = (a2c) => device.createRenderPipeline({ label: a2c ? 'tree-near' : 'tree', layout: mkLayout(L0, LScene), vertex: { module: mTree, entryPoint: 'vs', buffers: treeBuffers },
    fragment: { module: mTree, entryPoint: 'fs', targets: [{ format: HDR }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' }, multisample: { count: MSAA, alphaToCoverageEnabled: a2c },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' } });
  const pTree = treePipe(false), pTreeNear = treePipe(true);
  const pTreeShadow = renderPipe({ label: 'tree-shadow', code: treeWGSL, vs: 'vsShadow', layout: mkLayout(L0, LScene), targets: null, buffers: treeBuffers, samples: 1, depthCompare: 'less', depthBias: 3, slope: 2.5 });
  // ---- grown trees (2026-11-15). A broad tree is grown here as a real tree: a trunk that forks into
  // six boughs, branches, twigs, and on every twig ten small cards, each a picture of a spray of
  // leaves, lying like shingles on one of eight masses of leaf. Inside each mass a small dark core,
  // and round the whole crown a hull that only shows from very far off. Every part has a rank: the
  // density at which it is left out with distance, so that any prefix of the triangles is a whole
  // tree (the triangles are stored by rank). The light of the sun is followed through the crown by
  // geometry: how far it travels inside the part's own mass and inside the crown before it gets out.
  // Every tree is grown now (stage 3): the twelve by hand, the broad woods and the firs (growFir); the trees
  // above (buildBroadleaf, buildFir) are drawn only when prof.treesOld = true puts the old trees back.
  const NTV = 28;      // floats a vertex: hinge (3); corner (3), rank; mass centre (3), radius; u, v, layer, random;
                       // pivot (3), phase; normal (3), kind (0 wood, 1 leaf card, 2 core, 3 hull); axis (3), weight; -
  const LEAF_LAYERS = 19, LEAF_N = 256, LEAF_MIPS = 9;      // (16, 17: a fern's frond; 18: a tall herb's head of flowers, seen from above)
  const CARD_L = 0.66, CARD_W = 0.46;
  // >>> skel
  // ---- a broad tree's skeleton, grown by one rule used over and over (2026-11-16, the owner: "maybe use some kind
  // of fractal like recursive pattern to build them? so they all look unique"). A limb runs out along a bent path,
  // throws side limbs as it goes and forks at its tip; each of those is a limb again, shorter and thinner, until
  // what is left is a twig, and twigs carry the leaves. What makes one tree an oak and the next a poplar is a handful
  // of numbers, its habit: how tall, how much clear trunk, whether the trunk runs to the top or breaks into limbs,
  // how far from upright the limbs set off and how hard they turn up to the light, how crooked they are, how far the
  // twigs hang. Every tree draws its own numbers from its seed.
  const TREE_KINDS = ['oak', 'lime', 'birch', 'elm', 'oak', 'thorn', 'poplar', 'oak', 'lime', 'birch', 'elm', 'oak',
    'thorn', 'lime', 'oak', 'birch', 'elm', 'oak', 'lime', 'poplar', 'oak', 'thorn', 'lime', 'oak'];
  function skelBroad(seed, kind) {
    const R = rng(seed), rr = (a, b) => a + (b - a) * R();
    const rdir = () => { for (;;) { const p = [R() * 2 - 1, R() * 2 - 1, R() * 2 - 1], l = v3.len(p); if (l > 0.05 && l <= 1) return v3.scale(p, 1 / l); } };
    // H: height (m); bole: the clear trunk, as a share of it; wide: the crown's radius, as a share of it; lead: the
    // trunk runs to the top; a0, a1: how far from upright the lowest and the highest limbs set off (rad); up: how hard
    // limbs turn up as they go; gnarl: how crooked; droop: how far the twigs hang; thick: the wood's thickness;
    // fork: how wide a limb's own side limbs set off; hue: the leaves' green (below 0 bluer, above 0 yellower);
    // bark: how pale the bark is; lean: how far the trunk leans, as a share of its height
    const hb = ({
      oak: () => ({ H: rr(10.5, 14.5), bole: rr(0.19, 0.29), wide: rr(0.42, 0.55), lead: 0, a0: rr(1.0, 1.3), a1: rr(0.2, 0.45), up: rr(0.25, 0.5), gnarl: rr(0.24, 0.36), droop: 0, thick: 1.2, fork: 1.0, hue: rr(-0.25, 0.1), bark: 0, lean: rr(0, 0.07) }),
      elm: () => ({ H: rr(13, 17), bole: rr(0.28, 0.38), wide: rr(0.34, 0.44), lead: 0, a0: rr(0.6, 0.8), a1: rr(0.12, 0.25), up: rr(-0.25, -0.1), gnarl: rr(0.12, 0.2), droop: rr(0.15, 0.4), thick: 0.95, fork: 0.8, hue: rr(-0.1, 0.2), bark: 0.1, lean: rr(0, 0.04) }),
      lime: () => ({ H: rr(11.5, 15.5), bole: rr(0.15, 0.25), wide: rr(0.3, 0.4), lead: 1, a0: rr(1.2, 1.45), a1: rr(0.45, 0.7), up: rr(0.2, 0.45), gnarl: rr(0.1, 0.18), droop: rr(0, 0.15), thick: 1.0, fork: 0.95, hue: rr(0.1, 0.4), bark: 0.05, lean: rr(0, 0.03) }),
      poplar: () => ({ H: rr(15, 19), bole: rr(0.07, 0.12), wide: rr(0.10, 0.13), lead: 1, a0: rr(0.34, 0.46), a1: rr(0.16, 0.26), up: rr(0.7, 1.0), gnarl: rr(0.05, 0.09), droop: 0, thick: 0.8, fork: 0.5, hue: rr(-0.35, -0.1), bark: 0.35, lean: rr(0, 0.02) }),
      birch: () => ({ H: rr(10, 14), bole: rr(0.28, 0.40), wide: rr(0.26, 0.34), lead: 1, a0: rr(0.85, 1.1), a1: rr(0.35, 0.55), up: rr(0.1, 0.3), gnarl: rr(0.1, 0.16), droop: rr(0.7, 1.1), thick: 0.6, fork: 0.85, hue: rr(0.35, 0.65), bark: 1, lean: rr(0, 0.06) }),
      thorn: () => ({ H: rr(5.5, 7.5), bole: rr(0.24, 0.34), wide: rr(0.5, 0.64), lead: 0, a0: rr(1.0, 1.3), a1: rr(0.3, 0.6), up: rr(0.2, 0.4), gnarl: rr(0.3, 0.42), droop: 0, thick: 1.25, fork: 1.05, hue: rr(-0.3, 0.05), bark: 0, lean: rr(0.02, 0.12) }),
      // (2026-11-16) bushes: many stems from the ground, no trunk to speak of; grown as a tree would be and then
      // made small (mini). cards: how many sprays of leaf; bloom: the share of its leaves that are flowers, and
      // their colour (1 white, 2 yellow, 3 pink); fade: how far off (m) it is no longer drawn
      hazel: () => ({ H: rr(7, 9), bole: rr(0.03, 0.06), wide: rr(0.34, 0.44), lead: 0, a0: rr(0.55, 0.8), a1: rr(0.10, 0.25), up: rr(0.1, 0.3), gnarl: rr(0.12, 0.2), droop: rr(0, 0.2), thick: 0.55, fork: 0.8, hue: rr(0.05, 0.3), bark: 0.15, lean: 0, mini: rr(0.30, 0.38), cards: 950, fade: 520 }),
      thicket: () => ({ H: rr(5.5, 7), bole: rr(0.04, 0.08), wide: rr(0.55, 0.7), lead: 0, a0: rr(0.9, 1.25), a1: rr(0.25, 0.5), up: rr(0.2, 0.4), gnarl: rr(0.3, 0.42), droop: 0, thick: 0.7, fork: 1.05, hue: rr(-0.25, 0.05), bark: 0, lean: 0, mini: rr(0.28, 0.34), cards: 950, bloom: rr(0.22, 0.36), bloomC: 1, fade: 520 }),
      gorse: () => ({ H: rr(5, 6.5), bole: rr(0.03, 0.06), wide: rr(0.5, 0.62), lead: 0, a0: rr(0.8, 1.1), a1: rr(0.2, 0.4), up: rr(0.4, 0.7), gnarl: rr(0.2, 0.3), droop: 0, thick: 0.6, fork: 0.9, hue: rr(-0.4, -0.2), bark: 0, lean: 0, mini: rr(0.22, 0.28), cards: 850, bloom: rr(0.40, 0.58), bloomC: 2, fade: 520 }),
      rose: () => ({ H: rr(4.5, 5.5), bole: rr(0.03, 0.05), wide: rr(0.8, 1.0), lead: 0, a0: rr(1.0, 1.35), a1: rr(0.4, 0.7), up: rr(-0.1, 0.1), gnarl: rr(0.2, 0.3), droop: rr(0.5, 0.9), thick: 0.5, fork: 0.9, hue: rr(-0.1, 0.2), bark: 0, lean: 0, mini: rr(0.22, 0.27), cards: 750, bloom: rr(0.10, 0.18), bloomC: 3, fade: 520 }),
    })[kind]();
    const H = hb.H, yF = hb.bole * H, depth = H - yF, Rc = hb.wide * H, rT = hb.thick * 0.026 * H;
    const TW = 0.90, RATIO = 0.62;      // (a limb shorter than this is a twig; a limb's own limbs are this share of its length)
    const along = (path, t) => { const f = clamp(t, 0, 1) * (path.length - 1), i = Math.min(Math.floor(f), path.length - 2); return v3.lerp(path[i], path[i + 1], f - i); };
    const thickOf = (len) => 0.026 * Math.pow(len, 1.6) * hb.thick;
    // the trunk: from under the ground to where it forks (or, with a leader, nearly to the top), leaning and a little crooked
    const la = R() * 6.283, leanV = [Math.cos(la) * hb.lean * H, 0, Math.sin(la) * hb.lean * H];
    const yTop = hb.lead ? H * rr(0.84, 0.9) : yF, nT = hb.lead ? 8 : 5, wig = [Math.cos(la + 1.9), 0, Math.sin(la + 1.9)], wph = R() * 6.283;
    const axisAt = (y) => { const f = clamp(y / H, 0, 1); return [leanV[0] * f * f, 0, leanV[2] * f * f]; };
    const trunk = { path: [], radii: [] };
    for (let i = 0; i < nT; i++) {
      const y = i === 0 ? -0.4 : i === 1 ? 0.45 : 0.45 + (yTop - 0.45) * (i - 1) / (nT - 2);
      const a = axisAt(y), s = i > 1 ? Math.sin(i * 1.9 + wph) * hb.gnarl * 0.3 : 0, f = clamp(y / yTop, 0, 1);
      trunk.path.push([a[0] + wig[0] * s, y, a[2] + wig[2] * s]);
      trunk.radii.push(rT * (i === 0 ? 1.9 : i === 1 ? 1.25 : hb.lead ? Math.max(1.05 - 0.93 * Math.pow(f, 1.15), 0.10) : 1.05 - 0.17 * f));
    }
    const limbs = [], tops = [];
    // one limb, and by the same rule all that grows from it
    const limb = (p0, dir, len, r0, level, top) => {
      const twig = len < TW || level >= 4;
      const node = { len, r0, r1: twig ? 0.004 : r0 * 0.6, level, twig, kids: [], top, path: [p0] };
      if (level === 1) { node.top = node; node.piv = [p0[0], p0[1], p0[2], 0.1 + R() * 6.2]; tops.push(node); }
      limbs.push(node);
      const segs = twig ? (hb.droop > 0.3 ? 2 : 1) : len > 2.4 ? 4 : 3;
      const side = v3.norm(v3.cross(dir, rdir())), bow = hb.gnarl * rr(0.5, 1.1);
      let d = dir, p = p0;
      for (let i = 1; i <= segs; i++) {
        // it bows to one side and back (the crook of an oak's limb), wanders, turns up to the light as it goes;
        // a twig hangs by its own weight
        const lift = twig ? -hb.droop * 1.1 : hb.up * (level === 1 ? 0.55 : 0.3) - hb.droop * 0.25 * (level >= 3 ? 1 : 0);
        d = v3.norm(v3.add(v3.add(v3.add(d, v3.scale(side, bow * (i % 2 ? 0.55 : -0.8))), v3.scale(rdir(), hb.gnarl * 0.4)), [0, lift * 2 / segs, 0]));
        p = v3.add(p, v3.scale(d, len / segs));
        node.path.push(p);
      }
      if (twig) return node;
      const dirAt = (t) => v3.norm(v3.sub(along(node.path, t + 0.12), along(node.path, t - 0.12)));
      const rAt = (t) => node.r0 + (node.r1 - node.r0) * t;
      const child = (t, ang, az, clen) => {
        const q = along(node.path, t), dq = dirAt(t);
        const e1 = v3.norm(v3.cross(dq, Math.abs(dq[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])), e2 = v3.cross(dq, e1);
        let cd = v3.add(v3.scale(dq, Math.cos(ang)), v3.scale(v3.add(v3.scale(e1, Math.cos(az)), v3.scale(e2, Math.sin(az))), Math.sin(ang)));
        // (not back into the tree and not at the ground: it leans away from the trunk's line, and a little up)
        const ax = axisAt(q[1]), out = v3.norm([q[0] - ax[0], 0.001, q[2] - ax[2]]);
        cd = v3.norm(v3.add(cd, v3.add(v3.scale(out, 0.30), [0, 0.22 + 0.25 * hb.up, 0])));
        if (q[1] + cd[1] * clen * 1.6 < yF * 0.75) cd = v3.norm(v3.add(cd, [0, 0.7, 0]));
        node.kids.push(limb(q, cd, clen, Math.min(rAt(t) * 0.8, thickOf(clen)), level + 1, node.top));
      };
      // side limbs along it, each turned about it from the last by about the golden angle
      const ns = clamp(Math.round(len / 1.15), 1, 3);
      let az = R() * 6.283;
      for (let k = 0; k < ns; k++) {
        const t = 0.32 + 0.56 * (k + rr(0.2, 0.8)) / ns;
        az += 2.4 + rr(-0.5, 0.5);
        child(t, rr(0.65, 1.0) * hb.fork, az, len * RATIO * rr(0.85, 1.12) * (1 - 0.28 * t));
      }
      // and the fork at its tip
      const nt = R() < 0.25 ? 3 : 2, az0 = R() * 6.283;
      for (let j = 0; j < nt; j++) child(1, rr(0.28, 0.6) * hb.fork, az0 + j * 6.283 / nt + rr(-0.4, 0.4), len * (RATIO + 0.08) * rr(0.85, 1.1));
      return node;
    };
    // how long a limb must be for all that grows from it to reach e metres (each generation adds about half the last)
    const first = (e) => e / 1.95;
    if (hb.lead) {
      // a leader: limbs all the way up it, each turned from the last by about the golden angle, the low ones long and
      // near level, the high ones short and steep
      const n1 = Math.round(kind === 'poplar' ? rr(14, 18) : kind === 'lime' ? rr(12, 16) : rr(10, 13));
      let az = R() * 6.283;
      for (let k = 0; k < n1; k++) {
        const t = (k + rr(0.15, 0.85)) / n1, y = yF + (yTop - yF) * Math.pow(t, 0.85);
        az += 2.4 + rr(-0.45, 0.45);
        const th = hb.a0 + (hb.a1 - hb.a0) * t + rr(-0.12, 0.12);
        const prof = (1 - 0.8 * Math.pow(t, 1.6)) * (0.7 + 0.3 * sstep(0, 0.25, t));
        // (and no limb's leaves stand higher than the tree)
        const e = Math.min(Rc * prof / Math.max(Math.sin(th), 0.25), (H - y) / Math.max(Math.cos(th), 0.3) + 0.5);
        const p0 = along(trunk.path, (1 + (y - 0.45) / (yTop - 0.45) * (nT - 2)) / (nT - 1));
        const len = first(e) * rr(0.85, 1.1), r0 = Math.min(thickOf(len) * 1.3, 0.75 * rT * Math.max(1.05 - 0.93 * Math.pow((y) / yTop, 1.15), 0.10));
        limb(p0, [Math.sin(th) * Math.cos(az), Math.cos(th), Math.sin(th) * Math.sin(az)], len, r0, 1, null);
      }
      // the leader's own top
      const tp = trunk.path[nT - 1], nt = 3;
      for (let j = 0; j < nt; j++) { const a = az + j * 2.1, th = rr(0.15, 0.5); limb(tp, [Math.sin(th) * Math.cos(a), Math.cos(th), Math.sin(th) * Math.sin(a)], first((H - yTop) * 1.15 + 0.5) * rr(0.9, 1.15), trunk.radii[nT - 1] * 0.8, 1, null); }
    } else {
      // no leader: the trunk breaks into three to five great limbs, one of them steep (the tree's top), the others
      // setting off wider; and now and then a low limb or two from the trunk below the fork
      const F = trunk.path[nT - 1], nf = (kind === 'elm' ? 3 : hb.mini ? 6 : 4) + Math.floor(R() * 2.4), a0 = R() * 6.283;
      for (let k = 0; k < nf; k++) {
        const az = a0 + k * 6.283 / nf + rr(-0.4, 0.4);
        const th = k === 0 ? hb.a1 * rr(0.5, 1.0) : rr(hb.a1 + 0.15, hb.a0);
        const e = 1 / Math.sqrt(Math.pow(Math.cos(th) / (0.88 * depth), 2) + Math.pow(Math.sin(th) / Rc, 2));
        const len = first(e) * rr(0.88, 1.08);
        limb(v3.add(F, [0, -0.25 * R(), 0]), [Math.sin(th) * Math.cos(az), Math.cos(th), Math.sin(th) * Math.sin(az)], len, Math.min(thickOf(len) * 1.3, trunk.radii[nT - 1] * 0.72), 1, null);
      }
      const nl = kind === 'elm' ? 0 : Math.floor(R() * 2.7);
      for (let k = 0; k < nl; k++) {
        const y = yF * rr(0.70, 0.92), az = a0 + 1.3 + k * 2.6 + rr(-0.5, 0.5), th = hb.a0 + rr(0.0, 0.2);
        const len = first(Rc * rr(0.6, 0.85)) * 1.0;
        limb(along(trunk.path, (1 + (y - 0.45) / (yTop - 0.45) * (nT - 2)) / (nT - 1)), [Math.sin(th) * Math.cos(az), Math.cos(th), Math.sin(th) * Math.sin(az)], len, Math.min(thickOf(len) * 1.2, rT * 0.5), 1, null);
      }
    }
    return { hb, H, trunk, limbs, tops, kind };
  }
  // The masses of leaf. A bough's twigs stand together as a clump: a limb with few enough twigs, close enough together,
  // is one mass; a bigger limb is taken apart into the limbs that grow from it. A stray twig or two joins the nearest.
  function massesOf(S) {
    const MASS_N = 34, MASS_R = Math.max(1.9, 0.19 * S.H), MIN_N = 8;
    const twigsOf = (b) => (b.twig ? [b] : b.kids.flatMap(twigsOf));
    const leafAt = (b) => v3.lerp(b.path[0], b.path[b.path.length - 1], 0.85);
    const ball = (tw) => {
      let c = [0, 0, 0]; for (const b of tw) c = v3.add(c, leafAt(b)); c = v3.scale(c, 1 / tw.length);
      let q = 0; for (const b of tw) { const dd = v3.len(v3.sub(leafAt(b), c)); q += dd * dd; }
      return { tw, c, r: Math.sqrt(q / tw.length) * 1.3 + 0.38 };
    };
    let ms = [];
    const gather = (b) => { const m = ball(twigsOf(b)); if (b.twig || (m.tw.length <= MASS_N && m.r <= MASS_R) || !b.kids.some((k) => !k.twig)) ms.push(m); else b.kids.forEach(gather); };
    S.tops.forEach(gather);
    for (;;) {
      ms.sort((a, b) => a.tw.length - b.tw.length);
      if (ms.length < 2 || ms[0].tw.length >= MIN_N) break;
      const m = ms.shift(); let best = 0, bd = 1e9;
      ms.forEach((o, k) => { const dd = v3.len(v3.sub(o.c, m.c)) - o.r; if (dd < bd) { bd = dd; best = k; } });
      ms[best] = ball([...ms[best].tw, ...m.tw]);
    }
    return ms;
  }
  // <<< skel
  // The tree itself, from its skeleton: bark on every limb, on every twig a dozen or so cards, each a picture of a
  // spray of leaves, lying like shingles on the mass of leaf its bough makes; inside each mass a dark core, and round
  // the whole crown a hull, lumpy as its masses are, that only shows from very far off. Every part has a rank: the
  // density at which it is left out with distance, so that any prefix of the triangles is a whole tree.
  const LEAF_SZ = { oak: 1.15, elm: 1.0, lime: 1.2, poplar: 0.9, birch: 0.8, thorn: 0.8, hazel: 1.0, thicket: 0.8, gorse: 0.62, rose: 0.78 };
  function growBroad(seed, kind, mi) {
    const S = skelBroad(seed, kind), hb = S.hb, R = rng(seed * 7 + 13), d = [], tail = [];
    let n = 0;
    const NOM = [0, 0, 0, 0];
    const vert = (c, off, rank, mass, uvl, piv, nk, axis) => {
      d.push(c[0], c[1], c[2], off[0], off[1], off[2], rank, mass[0], mass[1], mass[2], mass[3], uvl[0], uvl[1], uvl[2], uvl[3],
        piv[0], piv[1], piv[2], piv[3], nk[0], nk[1], nk[2], nk[3], axis[0], axis[1], axis[2], axis[3], mi);
      return n++;
    };
    const rdir = () => { for (;;) { const p = [R() * 2 - 1, R() * 2 - 1, R() * 2 - 1], l = v3.len(p); if (l > 0.05 && l <= 1) return v3.scale(p, 1 / l); } };
    // a tube along a path; its points carry the axis (hinge), the offset out to the bark, and how thick it is there
    const tube = (path, radii, sides, rank, piv, out) => {
      const rings = [], tris = [];
      for (let i = 0; i < path.length; i++) {
        const a = path[Math.max(i - 1, 0)], b = path[Math.min(i + 1, path.length - 1)], ax = v3.norm(v3.sub(b, a));
        const s2 = v3.norm(v3.cross(ax, Math.abs(ax[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])), u = v3.cross(s2, ax), ring = [];
        for (let k = 0; k < sides; k++) {
          const an = k / sides * 2 * Math.PI, nn = v3.add(v3.scale(s2, Math.cos(an)), v3.scale(u, Math.sin(an)));
          ring.push(vert(path[i], v3.scale(nn, radii[i]), rank, NOM, [k / sides, i / (path.length - 1), 0, radii[i]], piv, [nn[0], nn[1], nn[2], 0], [ax[0], ax[1], ax[2], i / (path.length - 1)]));
        }
        rings.push(ring);
      }
      for (let i = 0; i + 1 < rings.length; i++) for (let k = 0; k < sides; k++) { const a = rings[i][k], b = rings[i][(k + 1) % sides], c = rings[i + 1][k], e = rings[i + 1][(k + 1) % sides]; tris.push(a, b, c, b, e, c); }
      out.push(...tris);
      return tris;
    };
    const along = (path, t) => { const f = clamp(t, 0, 1) * (path.length - 1), i = Math.min(Math.floor(f), path.length - 2); return v3.lerp(path[i], path[i + 1], f - i); };
    // ---- the wood. The trunk never goes; a limb goes sooner the thinner it is.
    const trunkI = [], trunk4 = [], tp = S.trunk.path, tr = S.trunk.radii, nT = tp.length;
    tube(tp, tr, 10, 0.002, NOM, trunkI);
    { const pick = [0, 2, (nT + 1) >> 1, nT - 1]; tube(pick.map((i) => tp[i]), pick.map((i) => tr[i] * 0.95), 4, 0.002, NOM, trunk4); }
    for (const b of S.limbs) {
      const r0 = b.r0, rank = b.twig || r0 < 0.025 ? 0.55 : r0 < 0.05 ? 0.3 : r0 < 0.09 ? 0.16 : 0.05, np = b.path.length - 1;
      tail.push({ rank, tris: tube(b.path, b.path.map((_, i) => r0 + (b.r1 - r0) * i / np), rank >= 0.3 ? 3 : rank >= 0.16 ? 4 : 5, rank, b.top.piv, []) });
    }
    // ---- the leaves. Where each spray's stalk ends, first: along the outer part of its twig and a little past its
    // tip; then each mass knows its own middle and reach.
    const ms = massesOf(S), T = ms.reduce((a, m) => a + m.tw.length, 0), lsz = LEAF_SZ[kind];
    const NCARD = hb.cards || 4000;
    const NC = clamp(Math.round(Math.min(NCARD / Math.pow(Math.min(lsz, 1), 1.3), NCARD * 1.18) / T), hb.mini ? 5 : 8, 26);
    let lo = 1e9, hi = -1e9, sx = 0, sz = 0, nh = 0;
    for (const m of ms) {
      m.h = [];
      for (const b of m.tw) {
        const ts = b.path[0], te = b.path[b.path.length - 1], last = v3.sub(te, b.path[b.path.length - 2]), tdir = v3.norm(v3.sub(te, ts));
        for (let ci = 0; ci < NC; ci++) {
          const f = 0.32 + 0.98 * R();
          const base = f <= 1 ? along(b.path, f) : v3.add(te, v3.scale(last, (f - 1) * (b.path.length - 1)));
          m.h.push({ p: v3.add(base, v3.scale(rdir(), 0.34 * R())), tdir, piv: b.top.piv });
        }
      }
      let c = [0, 0, 0]; for (const q of m.h) c = v3.add(c, q.p); c = v3.scale(c, 1 / m.h.length);
      m.c = c; m.n = m.h.length;
    }
    let Cc = [0, 0, 0], nAll = 0; for (const m of ms) { Cc = v3.add(Cc, v3.scale(m.c, m.n)); nAll += m.n; } Cc = v3.scale(Cc, 1 / nAll);
    for (const m of ms) {
      const c = m.c, ds = m.h.map((q) => v3.len(v3.sub(q.p, c))).sort((a, b) => a - b);
      // (the leaves of a clump are its outside. A clump is drawn in to a billow no bigger than a share of the tree;
      // a spray that would stand deep inside it is moved out to its shell, to the side that faces out of the crown and
      // up more than to the side that faces in and down: so a clump is solid from outside, dark and open within)
      m.r = clamp(ds[Math.floor(ds.length * 0.9)] + 0.25, 0.9, Math.max(1.5, 0.13 * S.H));
      const outC = v3.norm(v3.sub(c, Cc));
      for (const q of m.h) {
        const dv = v3.sub(q.p, c), dl = v3.len(dv), r0 = m.r * 0.68, dn = dl > 1e-3 ? v3.scale(dv, 1 / dl) : rdir();
        if (dl < r0) q.p = v3.add(c, v3.scale(v3.norm(v3.add(v3.add(dn, v3.scale(outC, 0.55)), [0, 0.35, 0])), r0 + (m.r - r0) * R()));
        else if (dl > m.r) q.p = v3.add(c, v3.scale(dn, m.r * (0.9 + 0.15 * R())));
      }
      for (const q of m.h) { lo = Math.min(lo, q.p[1]); hi = Math.max(hi, q.p[1]); sx += q.p[0]; sz += q.p[2]; nh++; }
    }
    // the crown as a whole (for the light's way through it, and the far hull): its middle and its half-widths
    const C = [sx / nh, (lo + hi) / 2, sz / nh];
    let reach = 0; const hd = [];
    for (const m of ms) for (const q of m.h) { hd.push(Math.hypot(q.p[0] - C[0], q.p[2] - C[2])); reach = Math.max(reach, Math.hypot(q.p[0], q.p[2]) + 0.3); }
    hd.sort((a, b) => a - b);
    const RX = Math.max(1.2, hd[Math.floor(hd.length * 0.95)] * 0.92), RY = Math.max(1.2, (hi - lo) / 2 * 0.92);
    let layerSeq = 0;
    const cl = CARD_L * lsz, cw = CARD_W * lsz;
    for (const m of ms) {
      const mass = [m.c[0], m.c[1], m.c[2], m.r];
      for (const q of m.h) {
        const h = q.p, o = v3.norm(v3.sub(h, m.c));
        const ax0 = v3.norm(v3.add(v3.add(v3.add(v3.scale(o, 0.6), v3.scale(q.tdir, 0.4)), [0, -0.30 - 0.7 * hb.droop, 0]), v3.scale(rdir(), 0.35)));
        const n0 = v3.add(v3.add(o, [0, 0.25, 0]), v3.scale(rdir(), 0.5));
        const nn = v3.norm(v3.sub(n0, v3.scale(ax0, v3.dot(n0, ax0))));
        // (rolled in its own plane, and half of them mirrored, so no two sprays lie alike)
        const roll = (R() - 0.5) * 1.3, s0 = v3.cross(nn, ax0);
        const ax = v3.norm(v3.add(v3.scale(ax0, Math.cos(roll)), v3.scale(s0, Math.sin(roll))));
        const side = v3.scale(v3.norm(v3.cross(nn, ax)), R() < 0.5 ? -1 : 1);
        const cc = v3.add(h, v3.scale(ax, cl * 0.5));
        const rank = R() * 0.86, layer = (layerSeq++ * 7 + Math.floor(R() * 12)) % 12, rnd = R();
        const axis = [ax[0] * cl, ax[1] * cl, ax[2] * cl, 1], nk = [nn[0], nn[1], nn[2], 1];
        const base = n;
        for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) vert(cc, v3.add(v3.scale(side, (u - 0.5) * cw), v3.scale(ax, (v - 0.5) * cl)), rank, mass, [u, v, layer, rnd], q.piv, nk, axis);
        tail.push({ rank, tris: [base, base + 1, base + 2, base + 1, base + 3, base + 2] });
      }
    }
    // a dark core in each mass, carried by the same bough as its leaves (so it moves with them in the wind). From
    // further off, where a clump is a few pixels, the clumps are gathered into eight or fewer and each of those has
    // one core: the far tree costs what it did when it had eight masses.
    const cores1 = [], cores0 = [], hullI = [];
    { const ico = icosphere(1), ico0 = icosphere(0);
      const core = (c, r, piv, out) => { const base = n;
        for (const v of ico0.v) vert(c, v3.scale(v, r), 0, [c[0], c[1], c[2], r], [0.5, 0.5, 0, R()], piv, [v[0], v[1], v[2], 2], NOM);
        for (const [a, b, e] of ico0.f) out.push(base + a, base + b, base + e); };
      for (const m of ms) core(m.c, m.r, m.h[0].piv, cores1);
      const big = ms.map((m) => ({ c: m.c, r: m.r, piv: m.h[0].piv, w: m.r }));
      while (big.length > 8) {
        let bi = 0, bj = 1, br = 1e9;
        for (let i = 0; i < big.length; i++) for (let j = i + 1; j < big.length; j++) { const rr2 = Math.max((v3.len(v3.sub(big[i].c, big[j].c)) + big[i].r + big[j].r) / 2, big[i].r, big[j].r); if (rr2 < br) { br = rr2; bi = i; bj = j; } }
        const A = big[bi], B2 = big[bj], dd = v3.len(v3.sub(B2.c, A.c));
        const c = br <= A.r ? A.c : br <= B2.r ? B2.c : v3.lerp(A.c, B2.c, clamp((br - A.r) / Math.max(dd, 1e-3), 0, 1));
        big[bi] = { c, r: br, piv: A.w >= B2.w ? A.piv : B2.piv, w: Math.max(A.w, B2.w) }; big.splice(bj, 1);
      }
      for (const m of big) core(m.c, m.r * 0.94, m.piv, cores0);
      // the hull (seen only from very far off): out to wherever the masses reach, so a far tree keeps its own outline
      const base = n;
      for (const v of ico.v) {
        let e = 0.6; for (const m of ms) e = Math.max(e, v3.dot(v3.sub(m.c, C), v) + m.r * 0.85);
        vert(C, v3.scale(v, e), 0, [C[0], C[1], C[2], 0], [0.5, 0.5, 0, 0.5], [C[0], 0, C[2], 0], [v[0], v[1], v[2], 3], NOM);
      }
      for (const [a, b, c] of ico.f) hullI.push(base + a, base + b, base + c); }
    // two index lists: the near tree (fine cores, no hull) and the far one (hull, coarse cores); each is the parts
    // that never go first, then the limbs, twigs and cards by rank, so any prefix is a whole tree
    // (and a four-sided trunk for the middle and far trees, where the ten-sided one would be a pixel wide)
    // (a bush: every length of it made small: places, offsets, the masses, the pivots, the cards' own lengths)
    const mk = hb.mini || 1;
    if (mk !== 1) for (let i = 0; i < n; i++) { const o = i * NTV; for (const q of [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 15, 16, 17, 23, 24, 25]) d[o + q] *= mk; }
    const M = finishGrown(d, n, [[[0, cores1], [0.002, trunkI]], [[0, cores0], [0.002, trunk4]], [[0, hullI], [0, cores0], [0.002, trunk4]]], tail, reach * mk, hullI.length);
    return Object.assign(M, { kind, crown: [C[0] * mk, C[1] * mk, C[2] * mk, (hi + 0.3) * mk, RX * mk, RY * mk, RX * mk, hb.fade || 0, hb.hue, hb.bark, hb.bloom || 0, hb.bloomC || 0], twigs: T, masses: ms.length, cards: T * NC });
  }
  // the vertex and index buffers of a grown tree, and for each list the rank at which each run of its indices goes
  function finishGrown(d, n, heads, tail, reach, hullN) {
    tail.sort((a, b) => a.rank - b.rank);
    const idx = [], lists = [];
    for (const headL of heads) {
      const off = idx.length, groups = [...headL.map(([rank, tris]) => ({ rank, tris })), ...tail];
      const ranks = new Float32Array(groups.length), cum = new Int32Array(groups.length);
      groups.forEach((g, k) => { for (const t of g.tris) idx.push(t); ranks[k] = g.rank; cum[k] = idx.length - off; });
      lists.push({ off, len: idx.length - off, ranks, cum });
    }
    const vb = device.createBuffer({ size: d.length * 4, usage: BU.VERTEX | BU.COPY_DST }); device.queue.writeBuffer(vb, 0, new Float32Array(d));
    const ib = device.createBuffer({ size: Math.ceil(idx.length / 2) * 8, usage: BU.INDEX | BU.COPY_DST }); device.queue.writeBuffer(ib, 0, new Uint32Array(idx));
    return { vb, ib, near: lists[0], mid: lists[1] || lists[0], far: lists[2] || lists[0], count: lists[0].len, verts: n, reach, hullN };
  }
  // how many indices of a list to draw so that every part alive at density rho is in: the runs whose rank is under it
  function prefixOf(L, rho) {
    let lo = 0, hi = L.ranks.length;
    const r = Math.max(rho, 1e-6);
    while (lo < hi) { const m = (lo + hi) >> 1; if (L.ranks[m] < r) lo = m + 1; else hi = m; }
    return lo ? L.cum[lo - 1] : 0;
  }
  // (twenty-four of them, each grown from its own seed; ?tmesh=8 grows fewer)
  const NBROAD = clamp(Math.round(num('tmesh', TREE_KINDS.length)), 1, TREE_KINDS.length);
  const broadGrown = Array.from({ length: NBROAD }, (_, i) => growBroad(1000 + i * 37, TREE_KINDS[i], i));
  // ---- bushes, ferns and tall flowering herbs (2026-11-16, the owner: "we also need bushes and other plants not just
  // trees"). The bushes are grown by the trees' own rule. A fern is a ring of fronds, each two cards (it rises, then
  // arches over) with a frond's picture across both. A tall herb is two to four thin stems, each with a flat head of
  // small white flowers seen from above, smaller heads on side stalks, and a few leaves at its foot. They are meshes
  // among the broad trees' (after the twenty-four trees), drawn, thinned, shaded and moved by the wind as trees are.
  function growSmall(seed, kind, mi) {
    const R = rng(seed), d = [], tail = []; let n = 0;
    const NOM = [0, 0, 0, 0];
    const vert = (c, off, rank, mass, uvl, piv, nk, axis) => {
      d.push(c[0], c[1], c[2], off[0], off[1], off[2], rank, mass[0], mass[1], mass[2], mass[3], uvl[0], uvl[1], uvl[2], uvl[3],
        piv[0], piv[1], piv[2], piv[3], nk[0], nk[1], nk[2], nk[3], axis[0], axis[1], axis[2], axis[3], mi);
      return n++;
    };
    // a card from p along ax (L long, W wide), its face towards nn, showing v0..v1 of its picture's length
    const card = (p, ax, nn, L, W, layer, mass, piv, rank, v0, v1) => {
      const side = v3.norm(v3.cross(nn, ax)), cc = v3.add(p, v3.scale(ax, L * 0.5)), rnd = R(), base = n;
      const axis = [ax[0] * L, ax[1] * L, ax[2] * L, 1], nk = [nn[0], nn[1], nn[2], 1];
      for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) vert(cc, v3.add(v3.scale(side, (u - 0.5) * W), v3.scale(ax, (v - 0.5) * L)), rank, mass, [u, v0 + (v1 - v0) * v, layer, rnd], piv, nk, axis);
      tail.push({ rank, tris: [base, base + 1, base + 2, base + 1, base + 3, base + 2] });
    };
    const stem = (path, radii, piv, out) => {
      const rings = [];
      for (let i = 0; i < path.length; i++) {
        const a = path[Math.max(i - 1, 0)], b = path[Math.min(i + 1, path.length - 1)], ax = v3.norm(v3.sub(b, a));
        const s2 = v3.norm(v3.cross(ax, [1, 0, 0])), u = v3.cross(s2, ax), ring = [];
        for (let k = 0; k < 3; k++) { const an = k / 3 * 2 * Math.PI, nn = v3.add(v3.scale(s2, Math.cos(an)), v3.scale(u, Math.sin(an))); ring.push(vert(path[i], v3.scale(nn, radii[i]), 0.002, NOM, [k / 3, i / (path.length - 1), 0, 0], piv, [nn[0], nn[1], nn[2], 0], [ax[0], ax[1], ax[2], 0])); }
        rings.push(ring);
      }
      for (let i = 0; i + 1 < rings.length; i++) for (let k = 0; k < 3; k++) { const a = rings[i][k], b = rings[i][(k + 1) % 3], c = rings[i + 1][k], e = rings[i + 1][(k + 1) % 3]; out.push(a, b, c, b, e, c); }
    };
    // A frond (2026-11-16: it was two flat cards, and a fern of them was a star of flat plates). A strip of four
    // lengths along a rachis that leaves the plant's middle steeply (e0) and arches over until its tip droops (e1);
    // across it the two rows of leaflets slope down from the rachis, so it has a ridge along its middle and a
    // different light on each side of it; it is rolled a little about its own length. Its picture runs the whole
    // length of the strip. It is one stiff thing: it does not grow, turn to the eye or flutter as a spray of leaves
    // does (its corners carry no axis: see shapeOf), it heaves about the plant's foot on its own beat; and it is lit
    // by which way its own face looks, not as part of a ball of leaf (no mass).
    const frond = (p0, az, e0, e1, L, W, layer, rank, roll, keel) => {
      const NS = 4, h = [Math.cos(az), 0, Math.sin(az)], sd0 = [-Math.sin(az), 0, Math.cos(az)], rnd = R(), pv = [0, 0, 0, 0.1 + R() * 6.1];
      const rows = []; let p = p0, hi = p0[1];
      for (let i = 0; i <= NS; i++) {
        const t = i / NS, e = e0 + (e1 - e0) * Math.pow(t, 1.25), ax = [h[0] * Math.cos(e), Math.sin(e), h[2] * Math.cos(e)];
        let nn = v3.norm(v3.cross(sd0, ax));
        const sd = v3.norm(v3.add(v3.scale(sd0, Math.cos(roll)), v3.scale(nn, Math.sin(roll))));
        nn = v3.norm(v3.cross(sd, ax));
        const hw = W * 0.5, mk = (u, off, nr) => vert(p, off, rank, NOM, [u, t, layer, rnd], pv, [nr[0], nr[1], nr[2], 1], NOM);
        rows.push([mk(0, v3.add(v3.scale(sd, -hw), v3.scale(nn, -keel * hw)), v3.norm(v3.add(nn, v3.scale(sd, -0.45)))), mk(0.5, [0, 0, 0], nn),
          mk(1, v3.add(v3.scale(sd, hw), v3.scale(nn, -keel * hw)), v3.norm(v3.add(nn, v3.scale(sd, 0.45))))]);
        hi = Math.max(hi, p[1]);
        if (i < NS) { const e2 = e0 + (e1 - e0) * Math.pow((i + 0.5) / NS, 1.25); p = v3.add(p, v3.scale([h[0] * Math.cos(e2), Math.sin(e2), h[2] * Math.cos(e2)], L / NS)); }
      }
      const tris = [];
      for (let i = 0; i < NS; i++) { const a = rows[i], b = rows[i + 1]; tris.push(a[0], a[1], b[0], a[1], b[1], b[0], a[1], a[2], b[1], a[2], b[2], b[1]); }
      tail.push({ rank, tris });
      return [hi, p];
    };
    let reach = 0, top = 0; const wood = [];
    const piv = [0, 0, 0, 0.1 + R() * 6];
    let crown;
    if (kind === 'fern') {
      // (a shuttlecock of ten to fourteen fronds: each leaves the middle steeply and arches out and over)
      const nf = 10 + Math.floor(R() * 5), a0 = R() * 6.28;
      for (let k = 0; k < nf; k++) {
        const az = a0 + k * 2.4 + (R() - 0.5) * 0.5;
        const [hi, tip] = frond([Math.cos(az) * 0.025, 0.0, Math.sin(az) * 0.025], az, 1.05 + 0.40 * R(), -0.55 + 0.55 * R(), 0.72 + 0.30 * R(), 0.25 + 0.06 * R(), 16 + (k & 1), k < 5 ? 0.002 : R() * 0.7, (R() - 0.5) * 0.7, 0.30 + 0.25 * R());
        reach = Math.max(reach, Math.hypot(tip[0], tip[2])); top = Math.max(top, hi);
      }
      crown = [0, top * 0.5, 0, top, reach * 0.9, top * 0.6, reach * 0.9, SMALL_FAR, 0.05 + 0.3 * R(), 0, 0, 0];
    } else {
      const ns = 2 + Math.floor(R() * 3), a0 = R() * 6.28, mass = [0, 0.8, 0, 0.75];
      // (a head: a knot of flowers at its middle that faces up and, round it, six smaller knots that face out and up.
      // As one flat card it was a line seen edge on; this way it is a shallow dome from every side)
      const head = (at, h, sz, rank) => {
        const one = (c, nn, s2, rk) => { const sd = v3.norm(v3.cross(nn, [nn[2], 0.3, -nn[0]])), ax = v3.norm(v3.cross(sd, nn)), L = 0.373 * s2; card(v3.sub(c, v3.scale(ax, L * 0.5)), ax, nn, L, 0.26 * s2, 18, mass, piv, rk, 0, 1); };
        one(at, v3.norm([h[0] * 0.25, 1, h[2] * 0.25]), 0.62 * sz, rank);
        const a0 = R() * 6.28;
        for (let k = 0; k < 6; k++) { const a = a0 + k * 1.047 + (R() - 0.5) * 0.3, o = [Math.cos(a), 0, Math.sin(a)]; one([at[0] + o[0] * 0.105 * sz, at[1] - 0.030 * sz, at[2] + o[2] * 0.105 * sz], v3.norm([o[0] * 0.78, 0.62, o[2] * 0.78]), 0.42 * sz, k < 3 ? rank : Math.max(rank, 0.08 + 0.5 * R())); }
      };
      for (let k = 0; k < ns; k++) {
        const az = a0 + k * 2.2 + R(), H = 0.95 + 0.6 * R(), lean = 0.10 + 0.22 * R(), h = [Math.cos(az), 0, Math.sin(az)];
        const at = (t) => [h[0] * lean * H * t * t, H * t, h[2] * lean * H * t * t];
        stem([[0, -0.05, 0], at(0.5), at(1)], [0.011, 0.008, 0.005], piv, wood);
        head(at(1), h, 0.85 + 0.5 * R(), 0.002);
        // (one or two smaller heads on side stalks)
        const nsd = 1 + Math.floor(R() * 2);
        for (let q = 0; q < nsd; q++) {
          const t0 = 0.55 + 0.25 * R(), a2 = az + (q ? -1 : 1) * (1.0 + 0.8 * R()), h2 = [Math.cos(a2), 0, Math.sin(a2)], b0 = at(t0), ln = 0.22 + 0.16 * R();
          const b1 = [b0[0] + h2[0] * ln * 0.6, b0[1] + ln * 0.85, b0[2] + h2[2] * ln * 0.6];
          const tt = []; stem([b0, v3.lerp(b0, b1, 0.5), b1], [0.006, 0.005, 0.0035], piv, tt); tail.push({ rank: 0.15, tris: tt });
          head(b1, h2, 0.5 + 0.3 * R(), 0.15);
          top = Math.max(top, b1[1]);
        }
        top = Math.max(top, H); reach = Math.max(reach, lean * H + 0.2);
      }
      // (its leaves, low at its foot: cut like a fern's)
      const nl = 4 + Math.floor(R() * 3);
      for (let k = 0; k < nl; k++) { const [, tip] = frond([0, 0.0, 0], a0 + k * 2.4 + R() * 0.5, 0.55 + 0.45 * R(), -0.35 + 0.35 * R(), 0.34 + 0.12 * R(), 0.17, 16 + (k & 1), k < 2 ? 0.002 : R() * 0.7, (R() - 0.5) * 0.6, 0.3); reach = Math.max(reach, Math.hypot(tip[0], tip[2])); }
      crown = [0, top * 0.5, 0, top, Math.max(reach, 0.3) * 0.9, top * 0.55, Math.max(reach, 0.3) * 0.9, SMALL_FAR, 0.15, 0, 0, 0];
    }
    return Object.assign(finishGrown(d, n, [[[0, []], [0.002, wood]]], tail, reach, 0), { kind, crown, twigs: 0, masses: 1, cards: tail.length });
  }
  const PLANT_KINDS = ['hazel', 'thicket', 'gorse', 'rose', 'hazel', 'thicket', 'gorse', 'rose', 'fern', 'fern', 'umbel', 'umbel'];
  PLANT_KINDS.forEach((kind, k) => broadGrown.push(kind === 'fern' || kind === 'umbel' ? growSmall(3000 + k * 53, kind, broadGrown.length) : growBroad(2000 + k * 41, kind, broadGrown.length)));
  // A fir, grown the same way (2026-11-15, stage 3): a pole 12 m tall, whorls of drooping boughs round it, on every
  // bough flat sprays of needles fanned out along it, and inside a dark cone that is all that is left of it far off.
  // The same sizes as the old fir (buildFir), so the walker's trunk radius and the woods' look from afar still hold.
  const FCARD_L = CARD_L * 1.3, FCARD_W = CARD_W * 1.3;
  function growFir(seed, mi, own) {
    const R = rng(seed), d = [], tail = [];
    let n = 0;
    const NOM = [0, 0, 0, 0], Hh = 12;
    // (each fir's own habit: how far its boughs reach, how many whorls, how far the boughs droop, how high the lowest)
    const R0 = own ? 2.25 + 0.95 * R() : 2.75, W = own ? 11 + Math.floor(R() * 6) : 14, DK = own ? 0.6 + 1.0 * R() : 1, Y0 = own ? 2.7 + 1.7 * R() : 3.1;
    const vert = (c, off, rank, mass, uvl, piv, nk, axis) => {
      d.push(c[0], c[1], c[2], off[0], off[1], off[2], rank, mass[0], mass[1], mass[2], mass[3], uvl[0], uvl[1], uvl[2], uvl[3],
        piv[0], piv[1], piv[2], piv[3], nk[0], nk[1], nk[2], nk[3], axis[0], axis[1], axis[2], axis[3], mi);
      return n++;
    };
    const rdir = () => { for (;;) { const p = [R() * 2 - 1, R() * 2 - 1, R() * 2 - 1], l = v3.len(p); if (l > 0.05 && l <= 1) return v3.scale(p, 1 / l); } };
    const tube = (path, radii, sides, rank, piv) => {
      const rings = [], tris = [];
      for (let i = 0; i < path.length; i++) {
        const a = path[Math.max(i - 1, 0)], b = path[Math.min(i + 1, path.length - 1)], ax = v3.norm(v3.sub(b, a));
        const s2 = v3.norm(v3.cross(ax, Math.abs(ax[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])), u = v3.cross(s2, ax), ring = [];
        for (let k = 0; k < sides; k++) {
          const an = k / sides * 2 * Math.PI, nn = v3.add(v3.scale(s2, Math.cos(an)), v3.scale(u, Math.sin(an)));
          ring.push(vert(path[i], v3.scale(nn, radii[i]), rank, NOM, [k / sides, i / (path.length - 1), 0, 0], piv, [nn[0], nn[1], nn[2], 0], [ax[0], ax[1], ax[2], i / (path.length - 1)]));
        }
        rings.push(ring);
      }
      for (let i = 0; i + 1 < rings.length; i++) for (let k = 0; k < sides; k++) { const a = rings[i][k], b = rings[i][(k + 1) % sides], c = rings[i + 1][k], e = rings[i + 1][(k + 1) % sides]; tris.push(a, b, c, b, e, c); }
      return tris;
    };
    // the dark cone (six faces; the same in every fir)
    const coneI = [], CC = [0, 5.5, 0];
    { const apex = vert(CC, [0, Hh + 0.2 - CC[1], 0], 0, [CC[0], CC[1], CC[2], 3], [0.5, 0.5, 0, 0.5], [0, 0, 0, 0], [0, 1, 0, 2], NOM), ring = [];
      for (let k = 0; k < 6; k++) { const an = k / 6 * 2 * Math.PI, o = [Math.cos(an), 0, Math.sin(an)], nn = v3.norm([o[0], 0.42, o[2]]);
        ring.push(vert(CC, [o[0] * R0 * 0.82, 2.0 - CC[1], o[2] * R0 * 0.82], 0, [CC[0], CC[1], CC[2], 3], [0.5, 0.5, 0, (k * 0.37) % 1], [0, 0, 0, 0], [nn[0], nn[1], nn[2], 2], NOM)); }
      for (let k = 0; k < 6; k++) coneI.push(apex, ring[(k + 1) % 6], ring[k]); }
    // the pole
    const poleI = tube([[0, -0.4, 0], [0, 2.5, 0], [0, 6, 0], [0, 9.5, 0], [0, Hh + 0.2, 0]], [0.30, 0.20, 0.11, 0.05, 0.015], 6, 0.002, NOM);
    // fourteen whorls of boughs, wide and drooping low down, short and lifted at the top; flat sprays along each, and
    // sprays hanging from them (stage 4: the boughs are slim and taper to nothing, the whorls are uneven, four to six
    // boughs with one now and then missing, and the sprays are about half as many again, so the boughs read as
    // needle masses, not sticks)
    let reach = 0;
    const a0 = R() * 6.28;
    // (sz: the spray's size; the short boughs at the top carry smaller sprays, or the tip is one big flat rosette)
    const card = (h, ax, nn, mass, piv, rank, sz = 1) => {
      const side = v3.scale(v3.norm(v3.cross(nn, ax)), R() < 0.5 ? -1 : 1);
      const cL = FCARD_L * sz, cW = FCARD_W * sz;
      const cc = v3.add(h, v3.scale(ax, cL * 0.5));
      const layer = 12 + Math.floor(R() * 4), rnd = R();
      const axis = [ax[0] * cL, ax[1] * cL, ax[2] * cL, 1], nk = [nn[0], nn[1], nn[2], 1];
      const base = n;
      for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) vert(cc, v3.add(v3.scale(side, (u - 0.5) * cW), v3.scale(ax, (v - 0.5) * cL)), rank, mass, [u, v, layer, rnd], piv, nk, axis);
      tail.push({ rank, tris: [base, base + 1, base + 2, base + 1, base + 3, base + 2] });
      reach = Math.max(reach, Math.hypot(cc[0], cc[2]) + cL * 0.5);
    };
    let yPrev = 2.6;
    for (let i = 0; i < W; i++) {
      // (a fir in a wood has shed its lowest boughs: the first whorl is well above a walker's head, and above the
      // camera behind him, which otherwise sat inside the drooping boughs)
      const f = i / (W - 1), y = Math.max(yPrev + 0.35, Y0 + (11.6 - Y0) * Math.pow(f, 0.95) + (i ? (R() - 0.5) * 0.45 : 0)), rr = R0 * Math.pow(1 - f, 0.9) + 0.25;
      yPrev = y;
      const nb = i < W - 3 ? 4 + Math.floor(R() * 3) : 3;
      for (let b = 0; b < nb; b++) {
        const an = a0 + i * 2.4 + b * 2 * Math.PI / nb + (R() - 0.5) * 0.8, o = [Math.cos(an), 0, Math.sin(an)];
        if (i > 1 && i < W - 2 && R() < 0.12) continue;
        const len = rr * (0.80 + 0.30 * R());
        const p0 = [o[0] * 0.05, y, o[2] * 0.05];
        const tip = [o[0] * len, y - len * (0.20 + 0.15 * R()) * (1 - 0.6 * f) * DK, o[2] * len];
        const piv = [p0[0], p0[1], p0[2], R() * 6.28];
        const side0 = v3.norm(v3.cross([0, 1, 0], o));
        // (the finish: a bough is not a ruler-straight stick. It rises from the pole, arches and droops to its tip,
        // and wanders a little to the side, so from below it reads as a branch, not a wire; and it is slimmer)
        const lift = len * (0.16 + 0.10 * R()), wan = len * (R() - 0.5) * 0.16, wph = R() * 6.28;
        const at = (t) => v3.add(v3.add(v3.lerp(p0, tip, t), [0, lift * 4 * t * (1 - t) * (1 - 0.35 * t), 0]), v3.scale(side0, wan * Math.sin(t * 3.5 + wph) * t));
        const r0 = 0.024 + 0.014 * (1 - f);
        tail.push({ rank: 0.1, tris: tube([0, 0.25, 0.5, 0.75, 1].map(at), [r0, r0 * 0.55, 0.011, 0.006, 0.0025], 3, 0.1, piv) });
        const mass = [0, y - 0.2, 0, rr + 0.4];
        // (sprays get smaller on the short boughs near the top, and there they lift towards the leader: a spire,
        // not a flat rosette seen from above)
        const sz = Math.min(1, 0.45 + 0.55 * len / 1.3), top = sstep(0.72, 1.0, f);
        // flat sprays fanned out along the bough, from near the pole to past its tip
        const nc = Math.round(6 + 12 * len / R0);
        for (let ci = 0; ci < nc; ci++) {
          const t = 0.04 + 0.90 * (ci + R()) / nc;
          const fan = (R() - 0.5) * 2.2;
          const ax = v3.norm(v3.add(v3.add(v3.scale(o, Math.cos(fan)), v3.scale(side0, Math.sin(fan))), [0, -0.15 - 0.2 * R() + 0.9 * top, 0]));
          const n0 = v3.add(v3.add([0, 1 - 0.6 * top, 0], v3.scale(o, 0.35 + 0.5 * top)), v3.scale(rdir(), 0.4));
          card(at(t), ax, v3.norm(v3.sub(n0, v3.scale(ax, v3.dot(n0, ax)))), mass, piv, R() * 0.86, sz);
        }
        // sprays hanging from nearly the whole bough, a curtain that hides it from below and from the side
        const nh = Math.round(2 + 7 * len / R0);
        for (let ci = 0; ci < nh; ci++) {
          const t = 0.10 + 0.85 * (ci + R()) / nh;
          const sw = (R() - 0.5) * 1.2;
          const ax = v3.norm(v3.add(v3.add(v3.scale(o, 0.45), v3.scale(side0, sw * 0.5)), [0, -1.0, 0]));
          const n0 = v3.add(v3.scale(o, 0.8), v3.scale(rdir(), 0.5));
          card(at(t), ax, v3.norm(v3.sub(n0, v3.scale(ax, v3.dot(n0, ax)))), mass, piv, R() * 0.86, sz);
        }
      }
    }
    return Object.assign(finishGrown(d, n, [[[0, coneI], [0.002, poleI]]], tail, reach, coneI.length), { crown: [0, 6.4, 0, 12, R0 + 0.15, 5.9, R0 + 0.15, 0, 0, 0, 0, 0] });
  }
  // (six of them; the first is the fir as it was, and its cone stands for every far fir)
  const firGrown = [501, 602, 703, 804, 905, 1006].map((sd, k) => growFir(sd, broadGrown.length + k, k > 0));
  const allGrown = [...broadGrown, ...firGrown];

  // ---- the leaf pictures: sixteen layers of 256 x 256 (twelve sprays of broad leaves, four of needles), every
  // level of detail drawn here at start-up: the finest at sixteen samples a texel, each coarser one the
  // average of the one above, so a far card covers what its leaves would cover. a: coverage; r: the
  // leaf's tone; g: which leaf (a number of its own, 0..1); b: stalk.
  const leafTex = device.createTexture({ size: [LEAF_N, LEAF_N, LEAF_LAYERS], mipLevelCount: LEAF_MIPS, format: 'rgba8unorm', usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
  {
    const leafGenWGSL = /* wgsl */`
      ${NOISE}
      struct LO { @builtin(position) pos: vec4f, @location(0) @interpolate(flat) layer: u32 };
      @vertex fn vsFull(@builtin(vertex_index) i: u32, @builtin(instance_index) li: u32) -> LO {
        let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
        var o: LO; o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0); o.layer = li; return o;
      }
      fn rf(l: u32, k: u32) -> f32 { return u01(pcg(l * 7919u + k * 104729u + 17u)); }
      fn rot(d: vec2f, a: f32) -> vec2f { let c = cos(a); let s = sin(a); return vec2f(d.x * c - d.y * s, d.x * s + d.y * c); }
      // distance from p to the segment a-b
      fn segD(p: vec2f, a: vec2f, b: vec2f) -> f32 { let ab = b - a; let t = sat(dot(p - a, ab) / dot(ab, ab)); return length(p - a - ab * t); }
      // one leaf from base along dir: x how far along (0..1), y across as a share of its width; below zero outside
      fn leafAt(p: vec2f, base: vec2f, dir: vec2f, len: f32, hw: f32, needle: bool) -> vec3f {
        let q = p - base; let s = dot(q, dir) / len; let w = dot(q, vec2f(-dir.y, dir.x));
        if (s <= 0.0 || s >= 1.0) { return vec3f(-1.0, 0.0, 0.0); }
        var prof = pow(sin(PI * pow(s, 0.72)), 0.8);
        if (needle) { prof = pow(sin(PI * s), 0.25); }
        let ww = hw * prof;
        if (abs(w) >= ww) { return vec3f(-1.0, 0.0, 0.0); }
        return vec3f(1.0, s, w / ww);
      }
      // needles along one shoot a..b: tested only near the needles that can reach p (one every sp metres, both sides,
      // swept forward); the needles near the shoot's outer end are the light new growth. Writes into res.
      fn shootNeedles(p: vec2f, a: vec2f, b: vec2f, nl: f32, l: u32, seed: u32, res: ptr<function, vec4f>) {
        let ab = b - a; let L = length(ab); let dir = ab / L;
        let q = p - a; let s = dot(q, dir); let w = dot(q, vec2f(-dir.y, dir.x));
        if (abs(w) > nl + 0.004 || s < -0.01 || s > L + nl) { return; }
        if (abs(w) < 0.0018 && s > 0.0 && s < L) { *res = vec4f(1.0, 0.22, 0.0, 0.0); }       // the twig itself
        let sp = 0.0075;
        let kc = i32(floor(s / sp));
        for (var dk = -3; dk <= 1; dk++) {
          let k = kc + dk;
          if (k < 0 || f32(k) * sp > L) { continue; }
          let t = (f32(k) + 0.5) * sp;
          let pb = a + dir * min(t, L);
          let tip = t / L;
          for (var sd = 0u; sd < 3u; sd++) {
            let id = seed * 211u + u32(k) * 3u + sd;
            let r0 = rf(l, 1000u + id);
            // two needles out to the sides and one shorter forward (a needle seen end on, foreshortened)
            var ang = select(-1.0, 1.0, sd == 0u) * (0.75 + 0.45 * r0);
            var len = nl * (0.80 + 0.35 * rf(l, 3000u + id)) * (1.0 - 0.35 * tip * tip);
            if (sd == 2u) { ang = (r0 - 0.5) * 0.9; len *= 0.45; }
            let nd = normalize(rot(dir, ang));
            let lf = leafAt(p, pb, nd, len, 0.0021, true);
            if (lf.x > 0.0) {
              let tone = 0.28 + 0.30 * rf(l, 5000u + id) + 0.25 * lf.y + 0.30 * smoothstep(0.70, 1.0, tip);
              *res = vec4f(1.0, sat(tone), rf(l, 900u + id % 997u), 0.0);
            }
          }
        }
      }
      // a spray of a spruce: a stalk with shoots off it on both sides, longest at the base (so the spray tapers to
      // its tip), each shoot with two shorter side shoots, and needles all along every one of them
      fn needleSpray(p: vec2f, l: u32) -> vec4f {
        var res = vec4f(0.0);
        let bend = (rf(l, 1u) - 0.5) * 0.12;
        let top = 0.58 + 0.05 * rf(l, 2u);
        // (quick out: outside the spray's taper)
        if (p.y < -0.01 || p.y > top + 0.04 || abs(p.x - bend * p.y * p.y / 0.36) > 0.04 + 0.21 * (1.0 - p.y / top)) { return res; }
        shootNeedles(p, vec2f(0.0, 0.0), vec2f(bend * top * top / 0.36, top), 0.026, l, 1u, &res);
        let NS = 11u;
        for (var j = 0u; j < NS; j++) {
          let fj = f32(j);
          let y0 = 0.035 + (top - 0.10) * (fj + 0.35 * rf(l, 10u + j)) / f32(NS);
          let side = select(-1.0, 1.0, (j & 1u) == 0u);
          let b0 = vec2f(bend * y0 * y0 / 0.36, y0);
          let sdir = normalize(rot(vec2f(0.0, 1.0), -side * (0.62 + 0.30 * rf(l, 20u + j))));
          let slen = (0.07 + 0.13 * (1.0 - y0 / top)) * (0.85 + 0.30 * rf(l, 30u + j));
          let b1 = b0 + sdir * slen;
          shootNeedles(p, b0, b1, 0.024, l, 2u + j * 3u, &res);
          for (var m = 0u; m < 2u; m++) {
            let tm = 0.35 + 0.30 * f32(m) + 0.1 * rf(l, 40u + j * 2u + m);
            let c0 = mix(b0, b1, tm);
            let cdir = normalize(rot(sdir, select(1.0, -1.0, m == 0u) * (0.70 + 0.25 * rf(l, 60u + j * 2u + m))));
            shootNeedles(p, c0, c0 + cdir * slen * (0.45 - 0.12 * f32(m)), 0.020, l, 3u + j * 3u + m, &res);
          }
        }
        return res;
      }
      // the spray: p in metres, x across (-0.23..0.23), y along (0 at the stalk's end .. 0.66)
      // a fern's frond (16, 17): a stalk with narrow leaflets in pairs all the way up it, long low down and shortening
      // to the tip. A tall herb's head (18), seen from above: rays from its middle, each ending in a knot of small white
      // flowers (their tone is high: the tree's shader draws this layer's leaves as blossom).
      fn smallSpray(p: vec2f, l: u32) -> vec4f {
        var res = vec4f(0.0);
        if (l >= 18u) {
          let q = p - vec2f(0.0, 0.33); let r = length(q);
          if (r > 0.225) { return res; }
          let NR = 13.0; let ai = floor((atan2(q.y, q.x) / 6.2831853 + 0.5) * NR);
          for (var dk = -1; dk <= 1; dk++) {
            let k = ai + f32(dk); let ku = u32(((k % NR) + NR) % NR);
            let ang = (f32(ku) + 0.5) / NR * 6.2831853 - 3.14159265 + (rf(l, 10u + ku) - 0.5) * 0.25;
            let e = vec2f(cos(ang), sin(ang)) * (0.115 + 0.075 * rf(l, 30u + ku));
            if (segD(q, vec2f(0.0), e) < 0.0022) { res = vec4f(1.0, 0.35, 0.0, 1.0); }
            for (var m = 0u; m < 7u; m++) {
              let fa = f32(m) * 1.0472 + rf(l, 50u + ku) * 6.28;
              let fc = e + vec2f(cos(fa), sin(fa)) * select(0.023, 0.0, m == 0u);
              if (length(q - fc) < 0.0108) { res = vec4f(1.0, 0.80 + 0.2 * rf(l, 70u + ku * 7u + m), rf(l, 90u + ku * 7u + m), 0.0); }
            }
          }
          // (and a ring of smaller knots nearer its middle)
          for (var m = 0u; m < 6u; m++) {
            let fa = f32(m) * 1.0472 + 0.4; let fc = vec2f(cos(fa), sin(fa)) * 0.052;
            if (length(q - fc) < 0.016) { res = vec4f(1.0, 0.78 + 0.2 * rf(l, 200u + m), rf(l, 220u + m), 0.0); }
          }
          return res;
        }
        // (drawn for a strip about a metre long and a quarter of a metre wide, that is, stretched to twice its length:
        // the leaflets are close together and slender here so that they are so there. Each has a row of teeth)
        let bend = (rf(l, 1u) - 0.5) * 0.05; let top = 0.65;
        if (p.y < 0.0 || p.y > top + 0.005) { return res; }
        if (abs(p.x - bend * p.y * p.y / 0.36) < 0.0034 - 0.0022 * p.y / top) { res = vec4f(1.0, 0.3, 0.0, 1.0); }
        let sp = 0.0135; let kc = i32(floor(p.y / sp));
        for (var dk = -8; dk <= 0; dk++) {
          let k = kc + dk; if (k < 2) { continue; }
          let y0 = f32(k) * sp; if (y0 > top - 0.006) { continue; }
          let u = y0 / top;
          // (longest a third of the way up, short at the foot, running out to nothing at the tip)
          let ln = 0.222 * pow(sin(3.14159265 * clamp(0.10 + 0.90 * pow(u, 0.8), 0.0, 1.0)), 0.85) * (1.0 - 0.15 * u);
          let b0 = vec2f(bend * y0 * y0 / 0.36, y0);
          for (var sd = 0u; sd < 2u; sd++) {
            let id = u32(k) * 2u + sd;
            let dir = normalize(vec2f(select(-0.92, 0.92, sd == 0u), 0.30 + 0.16 * u + 0.06 * (rf(l, 500u + id) - 0.5)));
            let q = p - b0; let along = dot(q, dir) / ln; let across = dot(q, vec2f(-dir.y, dir.x));
            if (along <= 0.0 || along >= 1.0) { continue; }
            // a leaflet: slender, a little toothed along its edges, tapering to a point
            let hw = 0.0056 * pow(sin(3.14159265 * pow(along, 0.55)), 0.7) * (0.82 + 0.18 * abs(sin(along * ln * 620.0)));
            if (abs(across) < hw) {
              let tone = 0.42 + 0.22 * rf(l, 100u + id) + 0.20 * along - 0.14 * (1.0 - smoothstep(0.0, 0.3, abs(across) / hw));
              res = vec4f(1.0, sat(tone), rf(l, 300u + id), 0.0);
            }
          }
        }
        return res;
      }
      fn spray(p: vec2f, l: u32) -> vec4f {
        if (l >= 16u) { return smallSpray(p, l); }
        let needle = l >= 12u;
        if (needle) { return needleSpray(p, l); }
        var res = vec4f(0.0);       // covered, tone, leaf number, stalk
        let bend = (rf(l, 1u) - 0.5) * 0.10;
        let stalkTop = 0.50 + 0.06 * rf(l, 2u);
        let sx = bend * p.y * p.y / 0.36;
        // the stalk, thinning to the tip
        if (p.y > 0.0 && p.y < stalkTop && abs(p.x - sx) < 0.0042 - 0.0022 * p.y / stalkTop) { res = vec4f(1.0, 0.3, 0.0, 1.0); }
        let nsh = select(5u, 7u, needle);
        var id = 0u;
        for (var j = 0u; j < nsh; j++) {
          let fj = f32(j);
          let y0 = 0.05 + (stalkTop - 0.12) * (fj + 0.3 * rf(l, 10u + j)) / f32(nsh);
          let side = select(-1.0, 1.0, (j & 1u) == 0u);
          let b0 = vec2f(bend * y0 * y0 / 0.36, y0);
          let ang = side * (0.75 + 0.35 * rf(l, 20u + j));
          let sdir = normalize(rot(vec2f(0.0, 1.0), -ang));
          var slen = 0.10 + 0.04 * rf(l, 30u + j);
          if (needle) { slen = 0.13 + 0.05 * rf(l, 30u + j) - 0.05 * fj / f32(nsh); }
          let b1 = b0 + sdir * slen;
          if (segD(p, b0, b1) < 0.0026) { res = vec4f(1.0, 0.3, 0.0, 1.0); }
          if (needle) {
            // needles in pairs along the shoot, swept forward
            for (var k = 0u; k < 12u; k++) {
              let t = (f32(k) + 0.5) / 12.0;
              let pb = mix(b0, b1, t);
              for (var sd = 0u; sd < 2u; sd++) {
                let sg = select(-1.0, 1.0, sd == 0u);
                let nd = normalize(rot(sdir, sg * (0.95 + 0.25 * rf(l, 200u + j * 40u + k * 2u + sd))));
                let lf = leafAt(p, pb, nd, 0.030 + 0.008 * rf(l, 300u + j * 40u + k), 0.0024, true);
                if (lf.x > 0.0) { id = j * 40u + k * 2u + sd; res = vec4f(1.0, 0.45 + 0.25 * rf(l, 500u + id) + 0.15 * lf.y, rf(l, 900u + id), 0.0); }
              }
            }
          } else {
            // three or four leaves along the shoot, turning out to alternate sides, and one at its tip
            for (var k = 0u; k < 4u; k++) {
              let t = 0.22 + 0.24 * f32(k);
              var pb = mix(b0, b1, t);
              var nd = normalize(rot(sdir, select(-1.0, 1.0, (k & 1u) == 0u) * (0.70 + 0.30 * rf(l, 200u + j * 8u + k))));
              if (k == 3u) { nd = normalize(rot(sdir, (rf(l, 210u + j) - 0.5) * 0.3)); pb = b1 - sdir * 0.01; }
              let len = 0.078 + 0.030 * rf(l, 300u + j * 8u + k);
              let lf = leafAt(p, pb + nd * 0.006, nd, len, len * 0.30, false);
              if (lf.x > 0.0) {
                id = j * 8u + k;
                var tone = 0.30 + 0.45 * rf(l, 500u + id) + 0.15 * lf.y;
                tone -= 0.16 * (1.0 - smoothstep(0.03, 0.10, abs(lf.z)));                          // the midrib
                tone -= 0.06 * (1.0 - smoothstep(0.0, 0.12, abs(fract(lf.y * 7.0 + abs(lf.z) * 2.2) - 0.5)));    // veins
                tone -= 0.10 * smoothstep(0.75, 1.0, abs(lf.z));                                    // the rim
                res = vec4f(1.0, sat(tone), rf(l, 900u + id), 0.0);
              }
            }
          }
        }
        // leaves at the stalk's own tip
        if (!needle) {
          let tb = vec2f(bend * stalkTop * stalkTop / 0.36, stalkTop - 0.01);
          for (var k = 0u; k < 3u; k++) {
            let nd = normalize(rot(vec2f(0.0, 1.0), (f32(k) - 1.0) * 0.55 + (rf(l, 700u + k) - 0.5) * 0.2));
            let len = 0.075 + 0.02 * rf(l, 710u + k);
            let lf = leafAt(p, tb, nd, len, len * 0.30, false);
            if (lf.x > 0.0) { id = 60u + k; res = vec4f(1.0, sat(0.40 + 0.35 * rf(l, 500u + id) + 0.15 * lf.y - 0.16 * (1.0 - smoothstep(0.03, 0.10, abs(lf.z)))), rf(l, 900u + id), 0.0); }
          }
        } else {
          for (var k = 0u; k < 10u; k++) {
            let t = (f32(k) + 0.5) / 10.0;
            let pb = vec2f(bend * (stalkTop * (0.75 + 0.25 * t)) * (stalkTop * (0.75 + 0.25 * t)) / 0.36, stalkTop * (0.75 + 0.25 * t));
            for (var sd = 0u; sd < 2u; sd++) {
              let nd = normalize(rot(vec2f(0.0, 1.0), select(-1.0, 1.0, sd == 0u) * 0.8));
              let lf = leafAt(p, pb, nd, 0.028, 0.0024, true);
              if (lf.x > 0.0) { id = 400u + k * 2u + sd; res = vec4f(1.0, 0.5 + 0.2 * rf(l, 500u + id), rf(l, 900u + id), 0.0); }
            }
          }
        }
        return res;
      }
      @fragment fn fsLeaf(i: LO) -> @location(0) vec4f {
        let px = vec2f(${f1(CARD_W)}, ${f1(CARD_L)}) / ${f1(LEAF_N)};
        var acc = vec4f(0.0);
        for (var sy = 0; sy < 4; sy++) { for (var sx = 0; sx < 4; sx++) {
          let uv = (floor(i.pos.xy) + (vec2f(f32(sx), f32(sy)) + 0.5) / 4.0) * px;
          let s = spray(vec2f(uv.x - ${f1(CARD_W / 2)}, uv.y), i.layer);
          acc += vec4f(s.yzw * s.x, s.x);
        } }
        acc /= 16.0;
        return vec4f(acc.rgb / max(acc.a, 1e-4), acc.a);
      }
      @group(0) @binding(0) var up: texture_2d<f32>;
      @fragment fn fsDown(i: LO) -> @location(0) vec4f {
        let q = vec2i(floor(i.pos.xy)) * 2;
        var acc = vec4f(0.0); var plain = vec3f(0.0);
        for (var k = 0; k < 4; k++) { let t = textureLoad(up, q + vec2i(k & 1, k >> 1), 0); acc += vec4f(t.rgb * t.a, t.a); plain += t.rgb; }
        if (acc.a < 1e-4) { return vec4f(plain / 4.0, 0.0); }
        return vec4f(acc.rgb / acc.a, acc.a / 4.0);
      }
    `;
    const m = shader(leafGenWGSL, 'leaf-gen');
    const LDown = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.FRAGMENT, texture: { sampleType: 'float' } }] });
    const pLeaf = device.createRenderPipeline({ layout: mkLayout(), vertex: { module: m, entryPoint: 'vsFull' }, fragment: { module: m, entryPoint: 'fsLeaf', targets: [{ format: 'rgba8unorm' }] }, primitive: { topology: 'triangle-list' } });
    const pDown = device.createRenderPipeline({ layout: mkLayout(LDown), vertex: { module: m, entryPoint: 'vsFull' }, fragment: { module: m, entryPoint: 'fsDown', targets: [{ format: 'rgba8unorm' }] }, primitive: { topology: 'triangle-list' } });
    const enc = device.createCommandEncoder();
    const lv = (layer, mip) => leafTex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1, baseMipLevel: mip, mipLevelCount: 1 });
    for (let l = 0; l < LEAF_LAYERS; l++) {
      let p = enc.beginRenderPass({ colorAttachments: [{ view: lv(l, 0), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
      p.setPipeline(pLeaf); p.draw(3, 1, 0, l); p.end();
      for (let mp = 1; mp < LEAF_MIPS; mp++) {
        p = enc.beginRenderPass({ colorAttachments: [{ view: lv(l, mp), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
        p.setPipeline(pDown); p.setBindGroup(0, bgOf(LDown, [lv(l, mp - 1)])); p.draw(3, 1, 0, l); p.end();
      }
    }
    device.queue.submit([enc.finish()]);
  }

  // ---- the grown trees' own numbers and pictures (group 2)
  const TRU = new Float32Array(16);
  const TREE_K = num('tk', 1), TREE_D0 = num('td0', 30), TREE_E = num('te', 1.4), TREE_WIND = num('twind', 1);      // (read once)
  const treeUBO = device.createBuffer({ size: TRU.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
  const MESH_MAX = 48, meshUBO = device.createBuffer({ size: MESH_MAX * 48, usage: BU.UNIFORM | BU.COPY_DST });
  { const a = new Float32Array(MESH_MAX * 12);
    allGrown.forEach((M, i) => a.set(M.crown || [0, 6.4, 0, 12, 2.9, 5.9, 2.9, 0, 0, 0, 0, 0], i * 12));
    device.queue.writeBuffer(meshUBO, 0, a); }
  const leafSamp = device.createSampler({ addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4 });
  const LTree = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: SS.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 2, visibility: SS.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 3, visibility: SS.VERTEX | SS.FRAGMENT, buffer: { type: 'uniform' } },
  ] });
  const bgTree = bgOf(LTree, [treeUBO, leafTex.createView({ dimension: '2d-array' }), leafSamp, meshUBO]);
  const grownWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${WINDFN}
    ${BENDFN}
    // a: density scale k, full-density distance d0, falloff e, where the leaves start to go for good; b: debug view, wind
    // gain, core size in the shadow, full-density distance in the shadow; c: the shadow box's centre, where the last leaf
    // has gone; f: the same four numbers as a's d0, e and the two fades, for a fir
    struct TreeU { a: vec4f, b: vec4f, c: vec4f, f: vec4f };
    @group(2) @binding(0) var<uniform> TR: TreeU;
    @group(2) @binding(1) var leafTex: texture_2d_array<f32>;
    @group(2) @binding(2) var leafSamp: sampler;
    struct GI {
      @location(0) hinge: vec3f, @location(1) corner: vec4f, @location(2) mass: vec4f, @location(3) uvl: vec4f,
      @location(4) pivot: vec4f, @location(5) nk: vec4f, @location(6) axis: vec4f, @location(7) ip: vec4f, @location(8) iq: vec4f,
      @location(9) mid: f32,         // which grown tree this is (its number among the meshes)
    };
    struct GO {
      @builtin(position) pos: vec4f,
      @location(0) wp: vec3f,
      @location(1) uvl: vec4f,       // u, v, layer, the card's own random number
      @location(2) cn: vec3f,        // the card's (or the bark's) own normal
      @location(3) on: vec3f,        // outward from its mass
      @location(4) lit: vec4f,       // sun that gets through the crown, light from the sky, kind, tint
      @location(5) op: vec3f,        // where on the tree (its own metres), for the bark
      @location(6) lay: f32,         // how far the wind has laid the leaves over (0..1)
      @location(7) glow: f32,        // the sun that gets through to it leaf by leaf (light scattered on through the leaves)
      @location(8) air: vec4f,       // (far draws only) the air's colour and how much of it, worked out per point
      @location(10) lsh: f32,        // how much of the lantern's light gets to it past his body and the other trunks
      @location(9) sp: vec4f,        // this tree's own green (below 0 bluer, above 0 yellower), how pale its bark is, the share of its leaves that are flowers, their colour
    };
    // each grown tree's own numbers: c: the crown's middle and the tree's height; r: the crown's half-widths; k: its green, its bark
    struct MeshU { c: vec4f, r: vec4f, k: vec4f };
    @group(2) @binding(3) var<uniform> MS: array<MeshU, ${MESH_MAX}>;
    // every tree is also a little taller or shorter, wider or narrower than the one it was grown as (by its own number)
    fn stretchOf(r: f32) -> vec3f { let w = 0.92 + 0.18 * fract(r * 29.33); return vec3f(w, 0.88 + 0.26 * fract(r * 13.71), w); }
    fn hueOf(a: f32) -> vec3f { return select(mix(vec3f(1.0), vec3f(0.80, 0.96, 1.16), -a), mix(vec3f(1.0), vec3f(1.22, 1.08, 0.62), a), a > 0.0); }
    // how many of a tree's parts are left (0..1) at distance dj (already jittered per tree); the page works out the
    // same number to choose how many triangles to send (prefixOf), so the two must stay alike
    fn firKeep(dj: f32) -> f32 { return clamp(pow(${f1(1300)} / max(dj, 1.0), 1.5), 0.35, 1.0); }
    fn densityAt(dj: f32, fir: bool) -> f32 {
      let d0 = select(TR.a.y, TR.f.x, fir); let e = select(TR.a.z, TR.f.y, fir);
      return pow(min(1.0, TR.a.x * d0 / max(dj, 1.0)), e) * (1.0 - smoothstep(select(TR.a.w, TR.f.z, fir), select(TR.c.w, TR.f.w, fir), dj));
    }
    fn yawOf(v: vec3f, a: f32) -> vec3f { let c = cos(a); let s = sin(a); return vec3f(v.x * c + v.z * s, v.y, -v.x * s + v.z * c); }
    // how far along the ray o + t L (t > 0) lies inside the unit sphere: (in, out)
    fn through(o: vec3f, L: vec3f) -> vec2f {
      let A = dot(L, L); let B = dot(o, L); let C = dot(o, o) - 1.0;
      let disc = B * B - A * C;
      if (disc <= 0.0) { return vec2f(0.0); }
      let sq = sqrt(disc);
      return vec2f(max(0.0, (-B - sq) / A), max(0.0, (-B + sq) / A));
    }
    struct Shaped { wp: vec3f, hinge: vec3f, alive: f32, nrm: vec3f, lay: f32 };
    // q turned by a radians about the unit axis k
    fn rotAbout(q: vec3f, k: vec3f, a: f32) -> vec3f { let c = cos(a); let s = sin(a); return q * c + cross(k, q) * s + k * dot(k, q) * (1.0 - c); }
    // where a point of the tree is: thinned and grown with distance, turned a little towards the eye (in the shadow
    // pass: towards the sun, at full density, so the cast lace does not change as the eye moves), and in the wind.
    // The wind works from the leaf in: a card swings and turns on its stalk, its bough heaves about where it leaves
    // the trunk, and the whole tree leans from its foot. Each level reads the grass's own wind (bendAt) where it is,
    // so a gust that lays the grass over reaches the crown as it passes.
    fn shapeOf(v: GI, sh: bool, still: bool) -> Shaped {
      let kind = v.nk.w; let fir = v.iq.w > 0.5;
      let d = length(U.camPos.xyz - v.ip.xyz);
      let dj = d * (0.85 + 0.3 * v.iq.z);
      // (far firs are thinned by their own number, the survivors grown to keep the wood's cover; the page draws
      // each far square's firs in that order, only as many as can still be alive: firKeep)
      var s = v.ip.w;
      // (a bush, a fern, a herb is small: it dwindles to nothing by the distance its mesh gives)
      { let fd = MS[u32(v.mid + 0.5)].r.w; if (fd > 0.0) { s *= 1.0 - smoothstep(fd * 0.72, fd, d); } }
      if (fir && !sh) { let kp = firKeep(dj); s *= inverseSqrt(kp) * (1.0 - smoothstep(kp, kp + 0.06, v.iq.z)); }      // (a no-op while kp = 1: iq.z < 1)
      var rho = densityAt(dj, fir);
      // (the shadow has its own density, by distance from the middle of the shadow box, so the cast lace does not
      // change as the eye turns or orbits)
      let ds = length(TR.c.xz - v.ip.xz) * (0.85 + 0.3 * v.iq.z);
      if (sh) { rho = pow(min(1.0, TR.b.w / max(ds, 1.0)), select(TR.a.z, TR.f.y, fir)); }
      let r = v.corner.w;
      var sc = 1.0;
      if (r > 0.0) { sc = smoothstep(r, r * 1.163, rho); }
      var off = v.corner.xyz;
      // a core: none close to, where the leaves inside a mass make its dark heart; it swells as its leaves go.
      // (In the shadow it is always most of its mass, so the shadow is whole inside and lacy only at its edge.)
      if (kind > 1.5 && kind < 2.5) {
        // (further from the walker the shadow is mostly the cores', its lace thinning to a few big cards)
        if (sh) { off *= mix(select(TR.b.z, 0.62, fir), select(0.80, 0.75, fir), smoothstep(25.0, 110.0, ds)); }
        else {
          // (a fir's heart is dense: its cone fills in sooner, from 25 m)
          // (a broad tree's clumps are shells of leaf: the heart fills them from a dozen metres off)
          off *= select(0.55 * smoothstep(12.0, 45.0, d) + 0.45 * smoothstep(150.0, 700.0, d), 0.72 * smoothstep(25.0, 70.0, d) + 0.28 * smoothstep(150.0, 700.0, d), fir);
          // (a broad tree past 1,100 m keeps only its hull: its cores sink into it; a fir keeps its cone)
          if (!fir) { off *= 1.0 - smoothstep(1100.0, 1500.0, dj); }
        }
      }
      if (kind > 2.5) { off *= smoothstep(690.0, 950.0, dj); }                                  // the hull is the far tree
      let st = stretchOf(v.iq.z);
      let hinge = v.ip.xyz + yawOf(v.hinge * st, v.iq.x) * s;
      var offW = yawOf(off, v.iq.x) * s * sc;
      var N = yawOf(v.nk.xyz, v.iq.x);
      // (a spray of leaves is a card with an axis; a fern's frond is leaf too, but stiff, and carries none)
      let card = kind > 0.5 && kind < 1.5 && v.axis.w > 0.5;
      var g = 1.0;
      if (card) {
        // a card: grown as its neighbours are left out (the crown keeps its leaf area), never under a few pixels,
        // and turned up to a third of the way towards the eye about its own length, so none is seen edge on
        if (!sh) { g = clamp(max(inverseSqrt(max(rho, 1e-3)), 3.0 * d / (U.res.z * ${f1(CARD_W)} * s)), 1.0, 6.0); }
        else { g = clamp(inverseSqrt(max(rho, 1e-3)), 1.0, 5.0); }
        offW *= g;
        let ax = normalize(yawOf(v.axis.xyz, v.iq.x));
        let al = dot(offW, ax); let side = offW - ax * al; let w = length(side);
        if (w > 1e-6) {
          let sd = side / w; let vd = select(normalize(U.camPos.xyz - hinge), U.sunDir.xyz, sh);
          var sv = cross(ax, vd); sv = sv / max(length(sv), 1e-4); if (dot(sv, sd) < 0.0) { sv = -sv; }
          offW = ax * al + normalize(mix(sd, sv, 0.35)) * w;
        }
      }
      var p = hinge + offW;
      // ---- the wind
      // (leaf and bough motion fade out from 180 to 245 m: past 285 m, jittered, the still pipeline draws without them)
      let t = U.camPos.w; let gain = TR.b.y * (1.0 - smoothstep(180.0, 245.0, d));
      let root = v.ip.xyz;
      let calm = sat(U.wind.z / 8.0);
      let gw = U.wind.xy / max(U.wind.z, 1e-3);
      let wr = bendAt(root.xz, 0.45);
      let wd = normalize(wr.xy + gw * 0.05 + vec2f(1e-4, 0.0));
      let w3 = vec3f(wd.x, 0.0, wd.y);
      var lay = 0.0; var LL = 0.0;
      // a leaf: swings downwind on its stalk (up to 35 degrees) and flutters about its own length; when the air
      // lays it right over it shows its pale underside (lay)
      if (card && !still) {
        let rnd = v.uvl.w;
        let A = yawOf(v.axis.xyz, v.iq.x) * s * g;
        let stalk = hinge - A * 0.5;
        let Au = normalize(A);
        let wl = bendAt(hinge.xz + (vec2f(fract(rnd * 7.13), fract(rnd * 3.31)) - 0.5) * 2.2, 0.02 + 0.12 * rnd);
        let ll = length(wl.xy) * gain; LL = ll;
        lay = smoothstep(0.42, 0.95, ll + 0.15 * wl.z * ll);       // (a gust, not the steady breeze)
        let ph = rnd * 50.0 + dot(hinge.xz, wd) * 1.3;
        let om = 4.5 + 4.0 * rnd;
        let near = 1.0 - 0.75 * smoothstep(30.0, 110.0, d);       // (far off a flutter would only sparkle)
        let fl = (sin(t * om + ph) * 0.6 + sin(t * om * 2.3 + ph * 1.7) * 0.4) * near;
        let fl2 = (sin(t * om * 1.37 + ph * 2.1) * 0.6 + sin(t * om * 3.1 + ph * 0.6) * 0.4) * near;
        let wdn = normalize(vec3f(wd.x, -0.30, wd.y));
        let to = acos(clamp(dot(Au, wdn), -1.0, 1.0));
        let sw = clamp((0.04 + 0.55 * ll) * (1.0 + 0.40 * fl) * calm + 0.03 * fl * near, 0.0, min(0.61, to));
        let tw = clamp((0.06 + 0.70 * ll) * fl2, -0.75, 0.75) * (0.4 + 0.6 * calm);
        var q = rotAbout(p - stalk, Au, tw); N = rotAbout(N, Au, tw);
        var k = cross(Au, wdn); let kl = length(k);
        if (kl > 1e-3) { k /= kl; q = rotAbout(q, k, sw); N = rotAbout(N, k, sw); }
        p = stalk + q;
      }
      // a bough (and all it carries: branches, twigs, leaves, the core of its mass): heaves about where it leaves the
      // trunk, at 0.8 to 1.4 a second, the beat running downwind; downwind boughs dip, upwind ones lift
      if (v.pivot.w != 0.0 && !still) {
        let pv = root + yawOf(v.pivot.xyz * st, v.iq.x) * s;
        let wb = bendAt(pv.xz + vec2f(sin(v.pivot.w), cos(v.pivot.w)) * 1.5, 0.15 + 0.03 * v.pivot.w);
        let lb = length(wb.xy) * gain;
        let dp = p - pv; let rr = length(dp);
        let ph = v.pivot.w - dot(pv.xz, wd) * 0.35;
        let om = (0.8 + 0.6 * fract(v.pivot.w * 3.7)) * 6.2831853;
        let osc = sin(t * om + ph) * 0.7 + sin(t * om * 0.47 + ph * 1.7) * 0.3;
        var reach = min(rr / (3.5 * s), 1.4);
        // (a fern's frond is light and springy: it nods far more than a bough does, and most at its tip, so it bends)
        if (kind > 0.5 && kind < 1.5 && !card) { let fq = min(rr / (0.9 * s), 1.2); reach = 6.0 * fq * fq; }
        let th = (0.040 * lb + (0.006 + 0.035 * lb) * (0.6 + 0.4 * calm) * osc * (1.0 + 0.6 * wb.z)) * reach;
        let th2 = (0.004 + 0.018 * lb) * sin(t * om * 0.71 + ph * 2.3) * reach;
        let kx = vec3f(-wd.y, 0.0, wd.x);
        var q = rotAbout(dp, kx, -th);
        q = rotAbout(q, vec3f(0.0, 1.0, 0.0), th2);
        p = pv + q;
      }
      // the whole tree leans from its foot, more the higher up, and rocks slowly
      let lr = length(wr.xy) * TR.b.y;
      let hy = max(p.y - root.y, 0.0) / (MS[u32(v.mid + 0.5)].c.w * st.y * s);
      let rock = sin(t * (0.55 + 0.2 * v.iq.z) + v.iq.z * 40.0) * 0.6 + sin(t * 1.3 + v.iq.z * 17.0) * 0.4;
      { p += w3 * (0.30 * lr + (0.02 + 0.10 * lr) * rock * (1.0 + 0.5 * wr.z)) * hy * hy * s; }
      if (!card) { lay = smoothstep(0.42, 0.95, lr); }
      else { lay = mix(lay, smoothstep(0.42, 0.95, lr), smoothstep(180.0, 245.0, d)); }      // (far off: the whole crown's lay)
      if (TR.b.x == 3.0) { lay = select(lr, LL, card); }       // (debug: how hard the air leans, raw)
      var o: Shaped; o.wp = p; o.hinge = hinge; o.alive = sc; o.nrm = N; o.lay = lay;
      return o;
    }
    // far off (only cores, hulls and cones left: see drawGrownAll) the tree is still and its air is worked out per point
    @vertex fn vsFar(v: GI) -> GO {
      if (TR.b.x == 9.0) { var q: GO; q.wp = v.ip.xyz + yawOf(v.hinge + v.corner.xyz, v.iq.x) * v.ip.w; q.pos = U.viewProj * vec4f(q.wp, 1.0); q.on = v.nk.xyz; q.lit = vec4f(1.0, 1.0, 2.0, 1.0); return q; }
      var o = vsBody(v, true);
      o.air = vec4f(airColor(o.wp), airAmount(o.wp));
      return o;
    }
    @vertex fn vs(v: GI) -> GO { return vsBody(v, false); }
    @vertex fn vsStill(v: GI) -> GO { return vsBody(v, true); }
    fn vsBody(v: GI, still: bool) -> GO {
      var o: GO;
      let S = shapeOf(v, false, still);
      let kind = v.nk.w; let s = v.ip.w;
      o.wp = S.wp;
      o.pos = U.viewProj * vec4f(S.wp, 1.0);
      o.uvl = v.uvl;
      o.cn = S.nrm;
      o.lay = S.lay;
      let st = stretchOf(v.iq.z); let MM = MS[u32(v.mid + 0.5)];
      o.sp = MM.k;
      o.lsh = lampShade(S.wp);
      let mc = v.ip.xyz + yawOf(v.mass.xyz * st, v.iq.x) * s; let mr = v.mass.w * s;
      o.on = select(o.cn, normalize(S.hinge - mc + o.cn * 0.01), mr > 0.0);
      if (kind > 1.5) { o.on = o.cn; }
      // the sun's way out of the crown: through the part's own mass, then through the rest of the crown
      let L = U.sunDir.xyz;
      var a = 0.0; var dm = 1.0;
      if (mr > 0.0) { let tm = through((S.hinge - mc) / mr, L / mr); a = tm.y - tm.x; dm = length(S.hinge - mc) / mr; }
      let fir = v.iq.w > 0.5;
      let cc = v.ip.xyz + yawOf(MM.c.xyz * st, v.iq.x) * s; let cr = MM.r.xyz * st * s;
      let tc = through((S.hinge - cc) / cr, L / cr);
      let b = tc.y - tc.x;
      let dc = length((S.hinge - cc) / cr);
      // (the outer leaves of a mass, and the outer shell of the crown, are in the open)
      // (a small clump is as dense as a big one is deep: its own shade is scaled up)
      let km = clamp(2.1 * s / max(mr, 1e-3), 1.0, 1.7);
      var sunT = exp(-(0.45 * km * max(a - 0.50 * mr, 0.0) + 0.15 * max(b - 0.45 * cr.x, 0.0)));
      // (light through the leaves is passed on from leaf to leaf, so it carries further in than the direct sun)
      var glw = exp(-(0.22 * km * max(a - 0.50 * mr, 0.0) + 0.07 * max(b - 0.45 * cr.x, 0.0)));
      // (and the shadow of whatever stands between it and the sun beyond its own crown: neighbours, the hills)
      // (read past the reach of its own leaves, which go beyond the crown's ellipsoid, and past their sway)
      let cr2 = cr * vec3f(1.42, 1.32, 1.42);
      let tc2 = through((S.hinge - cc) / cr2, L / cr2);
      let past = shadowAt(S.hinge + L * (tc2.y + 0.8)) * cloudShade(S.hinge);
      sunT *= past; glw *= past;
      o.glow = glw;
      if (TR.b.x == 4.0) { sunT = landShade(S.hinge.xz); }
      if (TR.b.x == 5.0) { sunT = shadowAt(S.hinge + L * (tc2.y + 0.8)); }
      var depth = sat(0.5 * dm + 0.5 * dc);
      if (kind < 0.5) { depth = sat(dc); }
      var skyK = mix(0.40, 1.0, depth * depth);
      // (a core or hull: how far it has become the whole tree, so it is lit as the crown's outside, not its heart)
      if (kind > 1.5) { skyK = smoothstep(250.0, 700.0, length(U.camPos.xyz - v.ip.xyz)); }
      o.lit = vec4f(sunT, skyK, kind, v.iq.y + select(0.0, 10.0, fir));
      o.op = v.hinge + v.corner.xyz;
      if (S.alive <= 0.0) { o.pos = vec4f(0.0, 0.0, -1.0, 1.0); }      // left out: off the screen
      return o;
    }
    @vertex fn vsShadow(v: GI) -> GO {
      var o: GO;
      let S = shapeOf(v, true, false);
      o.pos = U.shadowVP * vec4f(S.wp, 1.0);
      o.lay = 0.0;
      o.uvl = v.uvl; o.lit = vec4f(0.0, 0.0, select(v.nk.w, 0.0, v.nk.w > 1.5), 0.0);
      if (S.alive <= 0.0 || v.nk.w > 2.5) { o.pos = vec4f(0.0, 0.0, -1.0, 1.0); }
      return o;
    }
    @fragment fn fsShadow(i: GO) {
      let tex = textureSample(leafTex, leafSamp, i.uvl.xy, i32(i.uvl.z + 0.5));
      if (i.lit.z > 0.5 && tex.a < 0.5) { discard; }
    }
    // the crown's three tones, broken leaf by leaf
    fn canopyTone(N: vec3f, cl: f32, tint: f32, sun: vec3f, skyL: vec3f, fir: bool) -> vec3f {
      let ndl = dot(N, U.sunDir.xyz);
      let t1 = smoothstep(-0.18, 0.12, ndl + cl * 0.45);
      let t2 = smoothstep(0.28, 0.56, ndl + cl * 0.85);
      var dark = vec3f(0.016, 0.052, 0.020); var mid = vec3f(0.042, 0.135, 0.032); var lite = vec3f(0.120, 0.270, 0.050);
      if (fir) { dark = vec3f(0.012, 0.040, 0.028); mid = vec3f(0.028, 0.092, 0.046); lite = vec3f(0.060, 0.152, 0.064); }      // (finish: fir lite a step darker; sunlit sprays from above read as pale cut-outs)
      var c = dark * skyL * 1.7;
      c = mix(c, mid * tint * (sun * 0.75 + skyL * 0.85), t1);
      c = mix(c, lite * tint * (sun * 1.0 + skyL * 0.6), t2);
      return c;
    }
    // the woods' greens drift over the valley (stage 4): patches some hundreds of metres across lean yellow or blue,
    // and tree to tree a little more, so a wood from above is not one green; the same in fs and fsFar
    // snow along the tops of the leaves
    fn snowed(c: vec3f, N: vec3f, sun: vec3f, k: f32) -> vec3f {
      if (max(U.air.z, U.air.w) < 0.004) { return c; }
      let dull = mix(c, vec3f(dot(c, vec3f(0.30, 0.55, 0.15))) * vec3f(1.12, 0.98, 0.78), U.air.w * 0.55);      // (the leaves under it are no longer summer's)
      return mix(dull, snowLit(N, max(sun.r, max(sun.g, sun.b)) / max(max(U.sunCol.r, max(U.sunCol.g, U.sunCol.b)) * U.sunCol.w, 1e-4)), U.air.z * k * smoothstep(-0.05, 0.65, N.y));
    }
    fn drift(wp: vec3f, fir: bool) -> vec3f {
      let n = (nz(wp.xz * 0.0025).r - 0.5) * 1.6 + (nz(wp.xz * 0.021 + 7.3).g - 0.5) * 0.9;
      let a = clamp(n, -1.0, 1.0) * select(1.0, 0.5, fir);
      return select(mix(vec3f(1.0), vec3f(0.88, 0.97, 1.14), -a), mix(vec3f(1.0), vec3f(1.13, 1.05, 0.72), a), a > 0.0);
    }
    @fragment fn fs(i: GO, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
      if (TR.b.x == 9.0) { return vec4f(0.02, 0.05, 0.02, 1.0); }      // (debug: flat, to time the vertex work alone)
      let tex = textureSample(leafTex, leafSamp, i.uvl.xy, i32(i.uvl.z + 0.5));
      let fw = fwidth(tex.a);
      let foot = max(length(dpdx(i.uvl.xy)), length(dpdy(i.uvl.xy))) * ${f1(LEAF_N)};
      let kind = i.lit.z;
      let L = U.sunDir.xyz;
      let V = normalize(U.camPos.xyz - i.wp);
      let sun = sunLight() * i.lit.x;
      let sky = i.lit.y;
      let fir = i.lit.w > 5.0;
      let tint = 0.80 + 0.40 * (i.lit.w - select(0.0, 10.0, fir) - 0.8) / 0.4;
      // (for a core: the leaf pictures laid on it from the side it faces most, in cells a card's size; worked out
      // here, outside the branches, so the slopes for the picture's level of detail are known)
      let Nw = normalize(i.on); let an = abs(Nw);
      var pc = vec2f(i.wp.x + i.wp.z * 0.37, i.wp.y);
      if (an.y > 0.62) { pc = i.wp.xz; } else if (an.x > an.z) { pc = vec2f(i.wp.z, i.wp.y); }
      let cs = pc / vec2f(${f1(CARD_W)}, ${f1(CARD_L)});
      let cdx = dpdx(cs); let cdy = dpdy(cs);
      var c: vec3f; var al = 1.0;
      if (kind < 0.5) {
        // bark
        let N = normalize(i.cn);
        let bn = nz(vec2f(i.op.x * 3.0 + i.op.z * 3.0, i.op.y * 0.5)).r * 0.6 + nz(vec2f(i.uvl.x * 7.0, i.op.y * 2.3)).g * 0.4;
        var bark = mix(vec3f(0.060, 0.052, 0.044), vec3f(0.135, 0.120, 0.100), bn);
        // (a birch's bark is pale with dark bands across it, a poplar's grey: on the trunk and the thick limbs, not the twigs)
        let band = smoothstep(0.50, 0.72, nz(vec2f(i.uvl.x * 1.5 + i.op.x, i.op.y * 2.6)).r);
        bark = mix(bark, mix(vec3f(0.46, 0.44, 0.40), vec3f(0.060, 0.052, 0.046), band), i.sp.y * smoothstep(0.015, 0.05, i.uvl.w));
        bark *= 1.0 - 0.45 * U.wx4.x;      // (wet bark is dark)
        c = bark * (sun * sat(dot(N, L)) * 0.9 + U.ambCol.rgb * (0.30 + 0.25 * N.y) * sky + lampLight(i.wp, N, 0.3) * i.lsh);
      } else if (kind < 1.5) {
        // a spray of leaves
        var Nc = normalize(i.cn); if (dot(Nc, V) < 0.0) { Nc = -Nc; }      // (the face towards the eye: half the cards are mirrored)
        let frondP = i.uvl.z > 15.5 && i.uvl.z < 17.5;
        var N = normalize(Nc * 0.35 + normalize(i.on) * 0.65);
        // (a fern's frond: lit by its own face, softened, as its leaflets are not all in its plane)
        if (frondP) { N = normalize(normalize(i.on) + vec3f(0.0, 0.5, 0.0)); }
        let cl = (i.uvl.w - 0.5) * 0.7 + (tex.r - 0.5) * 0.9;
        let skyL = U.ambCol.rgb * (0.50 + 0.40 * N.y) * sky;
        c = canopyTone(N, cl, tint, sun, skyL, fir);
        c += vec3f(0.050, 0.150, 0.036) * tint * lampLight(i.wp, N, 0.7) * i.lsh;
        // the sun through the leaf, when it is behind it
        let back = sat(-dot(Nc, L));
        let vl = sat(dot(V, -L));
        // (strongest looking into the sun, where the leaves round the crown's edge light up gold-green)
        let trans = (0.45 * back + 2.6 * pow(vl, 4.0) * (0.3 + 0.7 * back)) * select(select(1.0, 1.7, frondP), 0.45, fir);      // (needles pass less, a frond more)
        c += vec3f(0.050, 0.140, 0.020) * (0.7 + 0.6 * tex.r) * tint * vec3f(1.35, 1.55, 0.40) * sunLight() * i.glow * trans;
        // (the heart of a fern, where its fronds stand close together, is in their shade)
        if (frondP) { c *= mix(0.55, 1.0, smoothstep(0.02, 0.40, i.uvl.y)); }
        // a waxy leaf catches the sun
        let Hh = normalize(L + V);
        // (a wet leaf catches it far more, and shines pale with the sky where it is seen along its face)
        c += sun * pow(sat(dot(Nc, Hh)), 30.0) * 0.05 * tex.g * (1.0 + 5.0 * U.wx4.x);
        c += U.skyHor.rgb * 0.055 * U.wx4.x * pow(1.0 - abs(dot(Nc, V)), 3.0) * sky * (0.4 + 0.6 * tex.g);
        // laid over by a gust, leaf after leaf turns its pale underside up: the flash that runs through a crown with the wind
        let fl = sat((0.65 * i.lay - (tex.g * 0.6 + i.uvl.w * 0.4)) / 0.10) * (1.0 - tex.b) * select(1.0, 0.3, frondP);      // (a fern does not turn its leaves over)
        c = c * (1.0 + 0.55 * fl) + (U.skyHor.rgb * 0.09 + sun * vec3f(0.20, 0.24, 0.13) * 0.30) * fl * sky;
        // blossom: on a flowering bush a share of the leaves of every spray are flowers; a herb's head is all flowers
        { let herb = i.uvl.z > 17.5;
          let bk = select(step(1.0 - i.sp.z, fract(tex.g * 7.31 + i.uvl.w * 3.17)) * step(0.001, i.sp.z), 1.0, herb) * (1.0 - tex.b);
          if (bk > 0.0) {
            let bc = select(select(select(vec3f(0.78, 0.76, 0.72), vec3f(0.80, 0.58, 0.05), i.sp.w > 1.5), vec3f(0.82, 0.40, 0.52), i.sp.w > 2.5), vec3f(0.80, 0.80, 0.74), herb);
            c = mix(c, bc * (0.75 + 0.25 * tex.r) * (sun * 0.85 + skyL * 1.25 + lampLight(i.wp, N, 0.7)), bk);
          } }
        // the stalks
        c = mix(c, vec3f(0.09, 0.07, 0.045) * (sun * 0.4 + U.ambCol.rgb * 0.4 * sky), tex.b * 0.8);
        // the picture's edge: cut sharp at half cover while a leaf is still some pixels across (the edge smoothed over a
        // pixel); only when whole leaves are smaller than a pixel is the picture's true average cover used
        let sharp = sat((tex.a - 0.5) / max(fw, 1e-4) + 0.5);
        al = mix(sharp, tex.a, smoothstep(14.0, 40.0, foot));
        if (al < 0.01) { discard; }
      } else if (kind < 2.5) {
        // the dark heart of a mass, seen through its leaves from some way off: its edge broken and faded where it
        // turns away, so no round outline shows; paled a little as the wind lays the leaves over it
        let N = Nw;
        let cell = floor(cs);
        let hh = fract(sin(vec2f(dot(cell, vec2f(12.9898, 78.233)), dot(cell, vec2f(39.346, 11.135)))) * 43758.5453);
        var uv = cs - cell; if (hh.y > 0.5) { uv.x = 1.0 - uv.x; }
        let lt = textureSampleGrad(leafTex, leafSamp, uv, select(i32(floor(hh.x * 12.0)), 12 + i32(floor(hh.x * 4.0)), fir), cdx, cdy);
        // (far off, where the core has become the whole crown, it is lit as the crown's outside and closes up)
        // (and its tone no longer broken cell by cell, which far off would only sparkle: the same as fsFar there)
        let fo = i.lit.y;
        c = canopyTone(N, mix((hh.y - 0.5) * 0.7 + (lt.r - 0.5) * 0.9, (i.uvl.w - 0.5) * 0.7, fo), tint, sun * mix(0.6, 1.0, fo), U.ambCol.rgb * (0.40 + 0.35 * N.y) * mix(0.75, 0.9, fo), fir) * (1.0 + 0.5 * i.lay);
        let fc = abs(dot(N, V));
        // (a needle picture covers less of its card than a leaf one: a fir's cone takes it at a lower cover)
        let cov = select(smoothstep(0.30, 0.65, lt.a), smoothstep(0.01, 0.10, lt.a), fir);
        al = mix(cov, 1.0, fo) * smoothstep(mix(0.15, 0.02, fo), mix(0.45, 0.25, fo), fc);
        if (al < 0.01) { discard; }
      } else {
        let N = normalize(i.on);
        c = canopyTone(N, (nz(i.wp.xz * 0.05 + i.wp.y * 0.03).r - 0.5) * 0.9, tint, sun, U.ambCol.rgb * (0.40 + 0.35 * N.y) * 0.8, fir) * (1.0 + 0.4 * i.lay);
      }
      if (kind > 0.5) { c *= drift(i.wp, fir) * hueOf(i.sp.x) * (1.0 - 0.16 * U.wx4.x); }      // (and wet leaves are darker)
      if (kind > 0.5) { c = snowed(c, normalize(i.on), sun, 0.85); }
      // (nothing of a tree is drawn within a metre or so of the eye: it fades out, rather than filling the view)
      al *= smoothstep(0.7, 1.8, length(U.camPos.xyz - i.wp));
      if (TR.b.x == 1.0 || TR.b.x >= 4.0) { c = vec3f(i.lit.x, i.lit.y, 0.0) * 0.3; }
      if (TR.b.x == 2.0) { c = vec3f(i.lay, 0.05, 0.0) * 0.3; }
      if (TR.b.x == 6.0) { c = vec3f(i.glow, sat(dot(V, -L)), 0.0) * 0.3; }
      if (TR.b.x == 3.0) { let b = floor(i.lay * 5.0); c = select(select(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), b >= 1.0), vec3f(1.0, 1.0, 0.0), b >= 2.0), vec3f(1.0, 0.0, 0.0), b >= 3.0) * 2.0; return vec4f(c, 1.0); }
      return vec4f(applyAir(c, i.wp), al);
    }
    // far off: the core, hull or cone lit as one, the air from the vertex shader (fs gives the same colour there)
    @fragment fn fsFar(i: GO) -> @location(0) vec4f {
      let fir = i.lit.w > 5.0;
      let tint = 0.80 + 0.40 * (i.lit.w - select(0.0, 10.0, fir) - 0.8) / 0.4;
      let sun = sunLight() * i.lit.x;
      let N = normalize(i.on); let V = normalize(U.camPos.xyz - i.wp);
      var c: vec3f; var al = 1.0;
      if (i.lit.z < 2.5) {
        c = canopyTone(N, (i.uvl.w - 0.5) * 0.7, tint, sun, U.ambCol.rgb * (0.40 + 0.35 * N.y) * 0.9, fir) * (1.0 + 0.5 * i.lay);
        al = smoothstep(0.02, 0.25, abs(dot(N, V)));
      } else {
        c = canopyTone(N, (nz(i.wp.xz * 0.05 + i.wp.y * 0.03).r - 0.5) * 0.9, tint, sun, U.ambCol.rgb * (0.40 + 0.35 * N.y) * 0.8, fir) * (1.0 + 0.4 * i.lay);
      }
      c *= drift(i.wp, fir) * hueOf(i.sp.x) * (1.0 - 0.16 * U.wx4.x);
      c = snowed(c, N, sun, 0.85);
      if (TR.b.x == 9.0) { c = vec3f(0.02, 0.05, 0.02); }
      return vec4f(mix(c, i.air.rgb, i.air.a), al);
    }
  `;
  const grownBuffers = [
    { arrayStride: NTV * 4, attributes: [...[0, 1, 2, 3, 4, 5, 6].map((k) => ({ shaderLocation: k, offset: k === 0 ? 0 : 12 + (k - 1) * 16, format: k === 0 ? 'float32x3' : 'float32x4' })), { shaderLocation: 9, offset: 108, format: 'float32' }] },
    { arrayStride: 32, stepMode: 'instance', attributes: [{ shaderLocation: 7, offset: 0, format: 'float32x4' }, { shaderLocation: 8, offset: 16, format: 'float32x4' }] },
  ];
  const mGrown = shader(grownWGSL, 'tree-grown');
  const grownPipe = (a2c) => device.createRenderPipeline({ label: a2c ? 'grown-leaves' : 'grown-wood', layout: mkLayout(L0, LScene, LTree), vertex: { module: mGrown, entryPoint: 'vs', buffers: grownBuffers },
    fragment: { module: mGrown, entryPoint: 'fs', targets: [{ format: HDR }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' }, multisample: { count: MSAA, alphaToCoverageEnabled: a2c },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' } });
  const pGrown = grownPipe(true), pGrownLeaf = pGrown;
  const pGrownStill = device.createRenderPipeline({ label: 'grown-still', layout: mkLayout(L0, LScene, LTree), vertex: { module: mGrown, entryPoint: 'vsStill', buffers: grownBuffers },
    fragment: { module: mGrown, entryPoint: 'fs', targets: [{ format: HDR }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' }, multisample: { count: MSAA, alphaToCoverageEnabled: true },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' } });      // (alpha to coverage in both: wood is whole, the cores' edges fade)
  const pGrownFar = device.createRenderPipeline({ label: 'grown-far', layout: mkLayout(L0, LScene, LTree), vertex: { module: mGrown, entryPoint: 'vsFar', buffers: grownBuffers },
    fragment: { module: mGrown, entryPoint: 'fsFar', targets: [{ format: HDR }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' }, multisample: { count: MSAA, alphaToCoverageEnabled: true },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' } });
  const pGrownShadow = device.createRenderPipeline({ label: 'grown-shadow', layout: mkLayout(L0, LScene, LTree), vertex: { module: mGrown, entryPoint: 'vsShadow', buffers: grownBuffers },
    fragment: { module: mGrown, entryPoint: 'fsShadow', targets: [] }, primitive: { topology: 'triangle-list', cullMode: 'none' }, multisample: { count: 1 },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'less', depthBias: 3, depthBiasSlopeScale: 2.5 } });
  // ---- where each grown tree is drawn, and how much of it (stage 3). Every frame, on the shadow call (the first),
  // each tree in view is put in a run by its mesh and its distance band, and each run is drawn with as many of its
  // mesh's triangles as its nearest tree needs (prefixOf); further trees in the run leave out what they do not need
  // in the vertex shader. The broad trees are few enough (13,000) to go one by one; firs (330,000) one by one only in
  // squares of ground within reach of their sprays, beyond that a square at a time as their cones.
  // A governor eases the density down when the triangles sent pass a budget.
  const BANDS = [20, 30, 45, 60, 90, 120, 180, 285, 450, 690, 1000, 1500, 1e9], NBAND = BANDS.length, FAR_BAND = 8, MID_END = 10, STILL_BAND = 11;      // (band 8 starts at 285 m, 10 at 690, 11 at 1,000)
  const SH_BANDS = [12, 20, 30, 45, 60, 90, 130, 180, 260, 1e9], NSH = SH_BANDS.length;
  const BROAD_P = { d0: TREE_D0, e: TREE_E, fa: 750, fb: 1000 }, FIR_P = { d0: num('tfd0', 35), e: num('tfe', 1.6), fa: 350, fb: 500 };
  const SH_D0 = num('tsd0', 12), TRI_BUDGET = num('tbudget', 2.5e6), SH_BUDGET = num('tshbudget', 0.9e6);
  const OMNI_BUDGET = num('tobudget', 4e6), OMNI_WOOD = num('towood', 0.55), OMNI_R = 700, GOV_MIN = num('tgovmin', 0.32);      // (triangles all round the eye; how far round the eye they are counted)
  const FIR_NEAR = FIR_P.fb / 0.85 + 10;      // (past this no fir has anything but its cone)
  const NM = allGrown.length;
  const firKeepJS = (dj) => clamp(Math.pow(1300 / Math.max(dj, 1), 1.5), 0.35, 1);
  const rhoJS = (P, k, dj) => Math.pow(Math.min(1, k * P.d0 / Math.max(dj, 1)), P.e) * (1 - sstep(P.fa, P.fb, dj));
  {
    // which mesh each tree is: the twelve by hand as in stage 1 (by their order), the rest by their own number
    const B = trees.broad, F = trees.fir;
    B.mesh = new Uint8Array(B.n); let h = 0;
    // (a small plant is the mesh it was given, among those after the trees')
    for (let i = 0; i < B.n; i++) B.mesh[i] = B.plant[i] ? NBROAD + B.plant[i] - 1 : B.hand[i] ? (h++, (B.hand[i] - 1) % NBROAD) : Math.floor((B.src[i * 8 + 6] * 7.77 % 1) * NBROAD);
    // (the firs of each square in the order of their own number, so a far square can be drawn thinned: firKeep)
    for (const t of F.tiles) {
      const rows = []; for (let i = t.first; i < t.first + t.count; i++) rows.push(F.data.slice(i * 8, i * 8 + 8));
      rows.sort((a, b) => a[6] - b[6]); rows.forEach((r, k) => F.data.set(r, (t.first + k) * 8));
    }
    device.queue.writeBuffer(F.buf, 0, F.data);
    F.mesh = new Uint8Array(F.n);
    for (let i = 0; i < F.n; i++) F.mesh[i] = broadGrown.length + Math.floor((F.data[i * 8 + 6] * 5.31 % 1) * firGrown.length);
    const big = (B.n + F.n) * 32;
    trees.gm = { buf: device.createBuffer({ size: big, usage: BU.VERTEX | BU.COPY_DST }), out: new Float32Array((B.n + F.n) * 8), draws: [], tiles: [] };
    trees.gs = { buf: device.createBuffer({ size: big, usage: BU.VERTEX | BU.COPY_DST }), out: new Float32Array((B.n + F.n) * 8), draws: [] };
    trees.grown = { n: h };
    trees.gov = 1; trees.sgov = 1; trees.sortedAt = -1;
    trees.oc = new Int32Array(NM * NBAND); trees.om = new Float32Array(NM * NBAND);
    trees.key = new Int32Array(B.n + F.n); trees.who = new Int32Array(B.n + F.n);
  }
  const treeStats = { drawn: 0, grown: trees.grown.n, kinds: broadGrown.map((m) => m.kind), twigs: broadGrown.map((m) => m.twigs), masses: broadGrown.map((m) => m.masses), grownTris: broadGrown.map((m) => m.count / 3), grownVerts: broadGrown.map((m) => m.verts), grownReach: broadGrown.map((m) => +m.reach.toFixed(2)),
    firTris: firGrown.map((m) => m.count / 3), firVerts: firGrown.map((m) => m.verts), firReach: firGrown.map((m) => +m.reach.toFixed(2)), tris: 0, shadowTris: 0, bands: null, gov: 1, trees: 0, shadowTrees: 0 };
  // put candidate trees in runs: key = mesh * nb + band; returns the draws
  function bucket(G, n, nb, kdist) {
    const B = trees.broad, F = trees.fir, key = trees.key, who = trees.who, out = G.out;
    const cnt = new Int32Array(NM * nb), minD = new Float32Array(NM * nb).fill(1e9);
    for (let c = 0; c < n; c++) { const k = key[c]; cnt[k]++; }
    for (let c = 0; c < n; c++) { const k = key[c]; const dj = kdist[c]; if (dj < minD[k]) minD[k] = dj; }
    const at = new Int32Array(NM * nb); let o = 0;
    for (let k = 0; k < NM * nb; k++) { at[k] = o; o += cnt[k]; }
    const first = at.slice();
    for (let c = 0; c < n; c++) {
      const w = who[c], src = w < B.n ? B.src : F.data, i = (w < B.n ? w : w - B.n) * 8, o8 = at[key[c]]++ * 8;
      for (let q = 0; q < 8; q++) out[o8 + q] = src[i + q];
    }
    if (o) device.queue.writeBuffer(G.buf, 0, out.buffer, 0, o * 32);
    const draws = [];
    for (let k = 0; k < NM * nb; k++) if (cnt[k]) draws.push({ m: (k / nb) | 0, b: k % nb, first: first[k], n: cnt[k], minD: minD[k] });
    return draws;
  }
  // The triangles all round the eye, in view or not, at the density k (stage 4): the governor works from this, so the
  // density does not change as the walker turns on the spot. Counted a share of the squares of ground a frame, all
  // of them every OMNI_N frames, so it costs little; each tree is counted in the band its distance puts it in.
  const OMNI_N = 8;
  const OCC_NS = 96, OCC_R0 = 30, OCC_R1 = 150, OCC_D = 165, OCC_T = num('tocc', 3.5);      // (occlude(), below: slices, the band of crowns that hide, from where trees can be hidden, cover needed)
  const occOmni = new Float32Array(OCC_NS), occNext = new Float32Array(OCC_NS);
  function omniCount(k) {
    const B = trees.broad, F = trees.fir, eye = [cam.tx, cam.ty, cam.tz], oc = trees.oc, om = trees.om;      // (round the walker, not the orbiting eye)
    const t0 = performance.now();
    const ph = trees.omniPh = ((trees.omniPh ?? -1) + 1) % OMNI_N;
    if (ph === 0) { oc.fill(0); om.fill(1e9); occNext.fill(0); trees.ohid = 0; trees.oall = 0; }
    // (finish: the trees occlude() would leave out are not counted either, judged by the slices' cover of the last
    // full count, so inside a wood the density is set by what can be seen, as in the view)
    const eyeH = camBasis.eye[1] - heightAt(camBasis.eye[0], camBasis.eye[2]);
    const T = prof.noOcc || eyeH > 13 || !(OCC_T > 0) ? 1e9 : OCC_T * (1 + 3 * sstep(9, 13, eyeH)), dA = 2 * Math.PI / OCC_NS;
    const one = (src, tl, mesh0, meshOf) => {
      for (let t = ph; t < tl.length; t += OMNI_N) {
        const tile = tl[t];
        const dn = Math.hypot(tile.cx - eye[0], tile.cz - eye[2]) - TTILE * 0.72;
        if (dn > (mesh0 ? FIR_NEAR : OMNI_R)) continue;
        trees.oall += tile.count;
        for (let i = tile.first; i < tile.first + tile.count; i++) {
          const ex = src[i * 8] - eye[0], ey = src[i * 8 + 1] - eye[1], ez = src[i * 8 + 2] - eye[2];
          const dj = Math.sqrt(ex * ex + ey * ey + ez * ez) * (0.85 + 0.3 * src[i * 8 + 6]);
          const r = Math.hypot(ex, ez), a = Math.atan2(ez, ex) / dA;
          if (r >= OCC_R0 && r <= OCC_R1) {
            const half = Math.atan(allGrown[meshOf[i]].reach * src[i * 8 + 3] * (mesh0 ? 0.75 : 0.85) / r) / dA;
            for (let s = Math.floor(a - half); s <= Math.floor(a + half); s++) occNext[(s + OCC_NS * 2) % OCC_NS] += Math.min(1, Math.min(s + 1, a + half) - Math.max(s, a - half));
          } else if (r > OCC_D && dj > OCC_D) {
            const s = (Math.floor(a) + OCC_NS * 2) % OCC_NS;
            if (occOmni[s] > T && occOmni[(s + 1) % OCC_NS] > T && occOmni[(s + OCC_NS - 1) % OCC_NS] > T) { trees.ohid++; continue; }
          }
          let b = 0; while (dj >= BANDS[b]) b++;
          const kk = meshOf[i] * NBAND + b; oc[kk]++; if (dj < om[kk]) om[kk] = dj;
        }
      }
    };
    one(B.src, B.tiles, 0, B.mesh); one(F.data, F.tiles, 1, F.mesh);
    treeStats.omniMs = +(0.9 * (treeStats.omniMs || 0) + 0.1 * (performance.now() - t0)).toFixed(3);
    if (ph !== OMNI_N - 1) return;
    let o = 0;
    for (let kk = 0; kk < NM * NBAND; kk++) {
      if (!oc[kk]) continue;
      const mi = (kk / NBAND) | 0, b = kk % NBAND, M = allGrown[mi], fir = mi >= broadGrown.length, P = fir ? FIR_P : BROAD_P;
      const L = fir || b < FAR_BAND ? M.near : b < MID_END ? M.mid : M.far;
      o += oc[kk] * ((!fir && om[kk] >= 1500) ? M.hullN : prefixOf(L, rhoJS(P, k, om[kk]) * 1.02)) / 3;
    }
    trees.otris = o; trees.otrisGov = trees.gov;
    // (the share of the trees round about that are hidden: in a wood the trees left are near and cost more each, in
    // fill and in vertices, than the meadow's far ones, so the budget there is smaller)
    trees.ohidFrac = trees.ohid / Math.max(1, trees.oall);
    treeStats.hidden = +trees.ohidFrac.toFixed(3);
    occOmni.set(occNext);
  }
  let kdist = null;
  // Trees hidden inside a wood (finish). Seen from under the canopy, a tree far off is behind the crowns of the trees
  // 30 to 150 m away in its direction (the ones nearer than that are above it, and the grass hides the ground). In
  // each of OCC_NS slices of the turn round the eye, the crowns there add up how many times over they cover the
  // slice; a tree past OCC_D whose slice (and both neighbours) is covered OCC_T times over is not drawn. Where the
  // wood thins out towards the meadow the cover stays low and the far trees stay. Only while the eye is under the
  // treetops: from above every far tree is seen.
  const occCov = new Float32Array(OCC_NS);
  function occlude(n, farTiles) {
    const eye = camBasis.eye, B = trees.broad, F = trees.fir, key = trees.key, who = trees.who;
    const eyeH = eye[1] - heightAt(eye[0], eye[2]);
    treeStats.occluded = 0;
    if (prof.noOcc || eyeH > 13 || !(OCC_T > 0)) return n;
    const T = OCC_T * (1 + 3 * sstep(9, 13, eyeH)), dA = 2 * Math.PI / OCC_NS;
    const sec = (dx, dz) => (Math.floor((Math.atan2(dz, dx) / dA) + OCC_NS * 2) % OCC_NS);
    occCov.fill(0);
    for (let c = 0; c < n; c++) {
      const w = who[c], fir = w >= B.n;
      if (!fir && w >= B.nt) continue;      // (a bush, a fern, a herb hides nothing)
      const src = fir ? F.data : B.src, i = (fir ? w - B.n : w) * 8;
      const dx = src[i] - eye[0], dz = src[i + 2] - eye[2], r = Math.hypot(dx, dz);
      if (r < OCC_R0 || r > OCC_R1) continue;
      const M = allGrown[key[c] / NBAND | 0], half = Math.atan(M.reach * src[i + 3] * (fir ? 0.75 : 0.85) / r);      // (a crown is not solid to its very edge)
      const a = Math.atan2(dz, dx) / dA, s0 = Math.floor(a - half / dA), s1 = Math.floor(a + half / dA);
      for (let s = s0; s <= s1; s++) occCov[(s + OCC_NS * 2) % OCC_NS] += Math.min(1, Math.min(s + 1, a + half / dA) - Math.max(s, a - half / dA));
    }
    const hid = (s) => occCov[s] > T && occCov[(s + 1) % OCC_NS] > T && occCov[(s + OCC_NS - 1) % OCC_NS] > T;
    let m = 0;
    for (let c = 0; c < n; c++) {
      if (kdist[c] > OCC_D) {
        const w = who[c], fir = w >= B.n, src = fir ? F.data : B.src, i = (fir ? w - B.n : w) * 8;
        if (Math.hypot(src[i] - eye[0], src[i + 2] - eye[2]) > OCC_D && hid(sec(src[i] - eye[0], src[i + 2] - eye[2]))) continue;
      }
      key[m] = key[c]; who[m] = who[c]; kdist[m] = kdist[c]; m++;
    }
    // the far fir squares: hidden only if every slice they span is
    let t2 = 0;
    for (const tile of farTiles) {
      const dx = tile.cx - eye[0], dz = tile.cz - eye[2], r = Math.hypot(dx, dz), half = Math.atan(TTILE * 0.72 / r) + dA;
      const a = Math.atan2(dz, dx) / dA; let all = true;
      for (let s = Math.floor(a - half / dA); s <= Math.floor(a + half / dA) && all; s++) all = occCov[(s + OCC_NS * 2) % OCC_NS] > T;
      if (!all) farTiles[t2++] = tile;
    }
    farTiles.length = t2;
    treeStats.occluded = n - m;
    return m;
  }
  function sortGrown() {
    const B = trees.broad, F = trees.fir, key = trees.key, who = trees.who;
    if (!kdist) kdist = new Float32Array(B.n + F.n);
    const eye = camBasis.eye, pl = camBasis.planes;
    const k = TREE_K * trees.gov;
    // -- the eye's view
    let n = 0;
    const tStart = performance.now();
    omniCount(k);
    const take = (src, i, w, mesh, far) => {
      const x = src[i * 8], y = src[i * 8 + 1], z = src[i * 8 + 2], s = src[i * 8 + 3];
      const cy = y + 8.5 * s, r = 12 * s + 1;
      for (let q = 0; q < 4; q++) if (pl[q][0] * x + pl[q][1] * cy + pl[q][2] * z + pl[q][3] < -r) return;
      const ex = x - eye[0], ey = y - eye[1], ez = z - eye[2];
      const dj = Math.sqrt(ex * ex + ey * ey + ez * ez) * (0.85 + 0.3 * src[i * 8 + 6]);
      if (far && dj > far) return;
      let b = 0; while (dj >= BANDS[b]) b++;
      key[n] = mesh * NBAND + b; who[n] = w; kdist[n] = dj; n++;
    };
    const farTiles = [], R2 = TTILE * 0.75 + 20;
    const tileOut = (tile) => { for (let q = 0; q < 4; q++) if (pl[q][0] * tile.cx + pl[q][1] * tile.cy + pl[q][2] * tile.cz + pl[q][3] < -R2) return true; return false; };
    for (const tile of B.tiles) { if (tileOut(tile)) continue; for (let i = tile.first; i < tile.first + tile.count; i++) take(B.src, i, i, B.mesh[i]); }
    // (the small plants: only the squares near enough, and in view)
    const tm = treeStats.t || (treeStats.t = { trees: 0, plants: 0, hide: 0, runs: 0, shadow: 0 }), tk = (nm, t0) => { const t1 = performance.now(); tm[nm] = +(0.9 * tm[nm] + 0.1 * (t1 - t0)).toFixed(3); return t1; };
    let tq = tk('trees', tStart);
    updateSmall(eye);
    // (each plant of a square near enough and in view goes on the list by its distance alone: the square was tried
    // against the view, and trying every fern against it too cost more than drawing the few that are just outside)
    const plantTile = (tile) => {
      if (Math.hypot(tile.cx - eye[0], tile.cz - eye[2]) - tile.half > tile.far) return;
      for (let q = 0; q < 4; q++) if (pl[q][0] * tile.cx + pl[q][1] * tile.cy + pl[q][2] * tile.cz + pl[q][3] < -(tile.half + 42)) return;
      const src = B.src, far2 = tile.far * 1.18, mesh = B.mesh;
      for (let i = tile.first, e = tile.first + tile.count; i < e; i++) {
        const o8 = i * 8, ex = src[o8] - eye[0], ey = src[o8 + 1] - eye[1], ez = src[o8 + 2] - eye[2];
        const dj = Math.sqrt(ex * ex + ey * ey + ez * ez) * (0.85 + 0.3 * src[o8 + 6]);
        if (dj > far2) continue;
        let b = 0; while (dj >= BANDS[b]) b++;
        key[n] = mesh[i] * NBAND + b; who[n] = i; kdist[n] = dj; n++;
      }
    };
    // (the list of them is made afresh every third frame and kept between: who is near enough changes slowly. The
    // squares are tried against a view 30 m wider than the eye's, so turning does not find the list short)
    if (!prof.noPlants) {
      const PC = trees.pc || (trees.pc = { key: new Int32Array(POOL_T * POOL_S + 9600), who: new Int32Array(POOL_T * POOL_S + 9600), kd: new Float32Array(POOL_T * POOL_S + 9600), n: 0, age: 99 });
      if (++PC.age >= 3) {
        PC.age = 0; const n0 = n;
        for (const tile of B.ptiles) plantTile(tile); for (const tile of B.dtiles) plantTile(tile);
        PC.n = n - n0; PC.key.set(key.subarray(n0, n)); PC.who.set(who.subarray(n0, n)); PC.kd.set(kdist.subarray(n0, n));
      } else { key.set(PC.key.subarray(0, PC.n), n); who.set(PC.who.subarray(0, PC.n), n); kdist.set(PC.kd.subarray(0, PC.n), n); n += PC.n; }
    }
    for (const tile of F.tiles) {
      if (tileOut(tile)) continue;
      const dn = Math.hypot(tile.cx - eye[0], tile.cz - eye[2]) - TTILE * 0.72;
      if (dn > FIR_NEAR) { tile.drawN = Math.min(tile.count, Math.ceil(tile.count * (firKeepJS(dn * 0.85) + 0.06)) + 1); farTiles.push(tile); continue; }
      for (let i = tile.first; i < tile.first + tile.count; i++) take(F.data, i, B.n + i, F.mesh[i]);
    }
    tq = tk('plants', tq);
    n = occlude(n, farTiles);
    tq = tk('hide', tq);
    const G = trees.gm;
    G.draws = bucket(G, n, NBAND, kdist);
    tq = tk('runs', tq);
    let tris = 0;
    for (const D of G.draws) {
      const M = allGrown[D.m], fir = D.m >= broadGrown.length, P = fir ? FIR_P : BROAD_P;
      const L = fir || D.b < FAR_BAND ? M.near : D.b < MID_END ? M.mid : M.far;
      D.off = L.off;
      D.count = (!fir && D.minD >= 1500) ? M.hullN : prefixOf(L, rhoJS(P, k, D.minD) * 1.02);
      tris += D.count / 3 * D.n;
    }
    G.tiles = farTiles;
    let farFirs = 0; for (const t of farTiles) farFirs += t.drawN;
    tris += farFirs * firGrown[0].hullN / 3;
    treeStats.trees = n; treeStats.farFirs = farFirs;
    const otris = trees.otris ?? tris;
    // -- the shadow box: trees whose crown is inside it seen from the sun, thinned by distance from its middle
    const L = lightDir, f = [-L[0], -L[1], -L[2]];
    const sx = v3.norm(v3.cross(f, Math.abs(L[1]) > 0.97 ? [1, 0, 0] : [0, 1, 0])), ux = v3.cross(sx, f);
    const cx = cam.tx, cy0 = cam.ty, cz = cam.tz, HB = 170;
    let m = 0;
    const takeS = (src, i, w, mesh) => {
      const x = src[i * 8], y = src[i * 8 + 1] + 8.5 * src[i * 8 + 3], z = src[i * 8 + 2], r = 12 * src[i * 8 + 3];
      const dx = x - cx, dy = y - cy0, dz = z - cz;
      if (dx * dx + dz * dz > 255 * 255) return;      // (the box reaches 240 m from its middle at most)
      if (Math.abs(dx * sx[0] + dy * sx[1] + dz * sx[2]) > HB + r || Math.abs(dx * ux[0] + dy * ux[1] + dz * ux[2]) > HB + r) return;
      const ds = Math.sqrt(dx * dx + dz * dz) * (0.85 + 0.3 * src[i * 8 + 6]);
      let b = 0; while (ds >= SH_BANDS[b]) b++;
      key[m] = mesh * NSH + b; who[m] = w; kdist[m] = ds; m++;
    };
    for (const tile of B.tiles) {
      if (Math.hypot(tile.cx - cx, tile.cz - cz) > 255 + TTILE * 0.75) continue;
      for (let i = tile.first; i < tile.first + tile.count; i++) takeS(B.src, i, i, B.mesh[i]);
    }
    // (bushes cast shadows out to 140 m from the walker, ferns and herbs to 50 m)
    const plantTileS = (tile) => {
      if (Math.hypot(tile.cx - cx, tile.cz - cz) - tile.half > (tile.far > 300 ? 140 : 40)) return;
      for (let i = tile.first; i < tile.first + tile.count; i++) takeS(B.src, i, i, B.mesh[i]);
    };
    // (bushes cast shadows; ferns and herbs, down in the grass, do not: listing them for the shadow cost 0.9 ms)
    if (!prof.noPlants) { for (const tile of B.ptiles) plantTileS(tile); }
    for (const tile of F.tiles) {
      if (Math.hypot(tile.cx - cx, tile.cz - cz) > 255 + TTILE * 0.75) continue;
      for (let i = tile.first; i < tile.first + tile.count; i++) takeS(F.data, i, B.n + i, F.mesh[i]);
    }
    const S = trees.gs;
    S.draws = bucket(S, m, NSH, kdist);
    tk('shadow', tq);
    let stris = 0;
    for (const D of S.draws) {
      const M = allGrown[D.m], P = D.m >= broadGrown.length ? FIR_P : BROAD_P;
      const L = D.minD < 60 ? M.near : M.mid;
      D.off = L.off;
      D.count = prefixOf(L, Math.pow(Math.min(1, SH_D0 * trees.sgov / Math.max(D.minD, 1)), P.e) * 1.02);
      stris += D.count / 3 * D.n;
    }
    treeStats.shadowTrees = m; treeStats.shadowTris = Math.round(stris);
    treeStats.tris = Math.round(tris);
    treeStats.bands = G.draws.map((D) => [D.m, BANDS[D.b], D.n, D.count / 3]);
    // the governor: over the budget, the density eases down (to 0.4 at most) over a second or so; under, back up.
    // It is driven by the triangles all round the eye (otris), not those in view, so a crown does not thin or thicken
    // as the walker looks about (stage 4); the triangles in view only rein it in if they pass twice the budget.
    treeStats.omniTris = Math.round(otris);
    const ob = OMNI_BUDGET * (1 - (1 - OMNI_WOOD) * sstep(0.15, 0.6, trees.ohidFrac || 0));
    treeStats.omniBudget = Math.round(ob);
    const wo = Math.min(1, (trees.otrisGov ?? trees.gov) * Math.pow(ob / Math.max(otris, 1), 0.6));      // (the count goes about as k^1.6: a smaller step, or it rings)
    const wv = tris > 1.2 * TRI_BUDGET ? trees.gov * 1.2 * TRI_BUDGET / tris : 1;      // (finish: was 1.5; with the hidden trees left out it seldom bites)
    const want = Math.max(GOV_MIN, Math.min(wo, wv));
    // (a dead band, so small swings of the count, which goes in steps, do not keep the crowns breathing)
    // (finish: inside the band it still creeps to the target, slowly, so where it rests does not depend on where it came from)
    trees.gov += (want - trees.gov) * (Math.abs(want - trees.gov) > 0.03 || want === 1 || want === GOV_MIN ? (want < trees.gov ? 0.08 : 0.03) : 0.004);
    treeStats.gov = +trees.gov.toFixed(3);
    trees.sgovUsed = trees.sgov;      // (the shader must thin the casters with the same number the counts were made with)
    const swant = stris > SH_BUDGET ? Math.max(0.3, trees.sgov * SH_BUDGET / stris) : 1;
    trees.sgov += (swant - trees.sgov) * (swant < trees.sgov ? 0.08 : 0.03);
    treeStats.sgov = +trees.sgov.toFixed(3);
    return k;
  }
  // (the old trees' runs: used only while prof.treesOld is on)
  function sortBroad() {
    if (trees.newOn) return;
    const B = trees.broad, eye = camBasis.eye, n = B.nt, src = B.src, out = B.data, lod = TREE_LOD.broad;
    const cls = new Uint8Array(n), cnt = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const d = Math.hypot(src[i * 8] - eye[0], src[i * 8 + 2] - eye[2]); const c = d < lod[0] ? 0 : d < lod[1] ? 1 : 2; cls[i] = c; cnt[c]++;
    }
    const at = [0, cnt[0], cnt[0] + cnt[1]];
    for (let i = 0; i < n; i++) { const o = at[cls[i]]++ * 8; for (let k = 0; k < 8; k++) out[o + k] = src[i * 8 + k]; }
    B.runs = cnt.slice(0, 3);
    device.queue.writeBuffer(B.buf, 0, out);
  }
  function drawGrownAll(p, shadow) {
    const G = shadow ? trees.gs : trees.gm;
    p.setBindGroup(2, bgTree);
    p.setPipeline(shadow ? pGrownShadow : pGrown);
    p.setVertexBuffer(1, G.buf);
    let cur = -1, drawn = 0, pipe = null;
    for (const D of G.draws) {
      if (!D.count || (prof.treeBandMax != null && D.b > prof.treeBandMax)) continue;      // (a switch for measuring)
      // (past 1,000 m only cores, hulls and cones are left: the still, cheap pipeline)
      if (!shadow) { const want = D.b >= STILL_BAND ? pGrownFar : D.b >= FAR_BAND ? pGrownStill : pGrown; if (want !== pipe) { p.setPipeline(want); pipe = want; } }
      if (D.m !== cur) { const M = allGrown[D.m]; p.setVertexBuffer(0, M.vb); p.setIndexBuffer(M.ib, 'uint32'); cur = D.m; }
      p.drawIndexed(D.count, D.n, D.off, 0, D.first); drawn += D.n;
    }
    if (!shadow && G.tiles.length && !prof.noFarFirs) {
      // far firs: a square of ground at a time, each fir its cone
      const M = firGrown[0], F = trees.fir;
      if (prof.farFirOld) { const m = treeMesh.fir[2]; p.setPipeline(pTree); p.setBindGroup(1, bgScene[gridK]); p.setVertexBuffer(0, m.vb); p.setIndexBuffer(m.ib, 'uint32'); p.setVertexBuffer(1, F.buf); for (const t of G.tiles) p.drawIndexed(m.count, t.count, 0, 0, t.first); return drawn; }
      p.setPipeline(pGrownFar);
      p.setVertexBuffer(0, M.vb); p.setIndexBuffer(M.ib, 'uint32'); p.setVertexBuffer(1, F.buf);
      for (const t of G.tiles) { p.drawIndexed(M.hullN, t.drawN, 0, 0, t.first); drawn += t.drawN; }
    }
    return drawn;
  }
  function drawTrees(p, shadow) {
    if (prof.noTrees) return;
    const useNew = !prof.treesOld;
    if (useNew !== trees.newOn) { trees.newOn = useNew; if (!useNew) sortBroad(); }
    if (useNew) {
      // (sorted and the numbers written once a frame, on the first call: normally the shadow pass)
      if (trees.sortedAt !== frameNo) {
        trees.sortedAt = frameNo;
        const t0 = performance.now();
        const k = sortGrown();
        treeStats.sortMs = +(0.9 * (treeStats.sortMs || 0) + 0.1 * (performance.now() - t0)).toFixed(3);
        TRU.set([k, BROAD_P.d0, BROAD_P.e, BROAD_P.fa, prof.treeDebug || 0, prof.treeWind ?? TREE_WIND, prof.treeCoreCast ?? 0.35, SH_D0 * trees.sgovUsed,
          cam.tx, cam.ty, cam.tz, BROAD_P.fb, FIR_P.d0, FIR_P.e, FIR_P.fa, FIR_P.fb]);
        device.queue.writeBuffer(treeUBO, 0, TRU);
      }
      const drawn = drawGrownAll(p, shadow);
      if (!shadow) treeStats.drawn = drawn;
      return;
    }
    if (shadow) { TRU.set([TREE_K, TREE_D0, TREE_E, 1e9, prof.treeDebug || 0, prof.treeWind ?? TREE_WIND, prof.treeCoreCast ?? 0.35, 1e9, cam.tx, cam.ty, cam.tz, 2e9, 35, 1.6, 1e9, 2e9]); device.queue.writeBuffer(treeUBO, 0, TRU); }
    const eye = camBasis.eye;
    let drawn = 0;
    // the old trees (prof.treesOld): broad-crowned in three runs, nearest finest (in the shadow map: the two nearer runs, a step coarser)
    const B = trees.broad;
    if (B.n) {
      p.setVertexBuffer(1, B.buf);
      let first = 0;
      for (let l = 0; l < 3; l++) {
        const count = B.runs[l];
        if (count && !(shadow && l === 2)) {
          const m = treeMesh.broad[shadow ? Math.min(l + 1, 2) : l];
          p.setPipeline(shadow ? pTreeShadow : l < 2 ? pTreeNear : pTree);
          p.setVertexBuffer(0, m.vb); p.setIndexBuffer(m.ib, 'uint32'); p.drawIndexed(m.count, count, 0, 0, first); drawn += count;
        }
        first += count;
      }
    }
    // firs: by the square of ground they stand in
    const T = trees.fir, lod = TREE_LOD.fir;
    if (T.n) {
      p.setPipeline(shadow ? pTreeShadow : pTree);
      p.setVertexBuffer(1, T.buf);
      let cur = -1;
      const pl = camBasis.planes, R2 = TTILE * 0.75 + 20;
      for (const tile of T.tiles) {
        let dx = tile.cx - eye[0], dz = tile.cz - eye[2];
        if (shadow) { dx = tile.cx - cam.tx; dz = tile.cz - cam.tz; if (Math.hypot(dx, dz) > 170 + TTILE * 0.75) continue; }
        else {
          // out of sight to one side, or behind
          const cy = tile.cy;
          let out = false;
          for (let k = 0; k < 4 && !out; k++) if (pl[k][0] * tile.cx + pl[k][1] * cy + pl[k][2] * tile.cz + pl[k][3] < -R2) out = true;
          if (out) continue;
        }
        const d = Math.max(0, Math.hypot(dx, dz) - TTILE * 0.7);
        const l = shadow ? 1 : d < lod[0] ? 0 : d < lod[1] ? 1 : 2;
        if (l !== cur) { const m = treeMesh.fir[l]; p.setVertexBuffer(0, m.vb); p.setIndexBuffer(m.ib, 'uint32'); cur = l; }
        p.drawIndexed(treeMesh.fir[l].count, tile.count, 0, 0, tile.first); drawn += tile.count;
      }
    }
    if (!shadow) treeStats.drawn = drawn;
  }
  const drawFarShadowCasters = (p) => drawTrees(p, true);

  // ------------------------------------------------------------------ motes
  // Seeds and fluff adrift on the wind: each is where a hash of its number puts it in a box of air
  // round the eye, carried along by how far the air has travelled, lifted and pushed on by the gust
  // where it is. They catch the light when the sun is behind them. After dark some of them are
  // fireflies.
  const NMOTE = num('motes', 16000);
  const moteWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${WINDFN}
    ${BENDFN}
    struct MV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) col: vec4f };
    @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> MV {
      let h0 = pcg(ii * 2654435761u + 17u); let h1 = pcg(h0); let h2 = pcg(h1); let h3 = pcg(h2);
      let r = vec4f(u01(h0), u01(h1), u01(h2), u01(h3));
      let T = 46.0; let t = U.camPos.w;
      let fly = r.w < 0.22;                       // these are fireflies after dark
      let night = U.sunDir.w;
      var o: MV; o.pos = vec4f(0.0, 0.0, -1.0, 1.0); o.uv = vec2f(0.0); o.col = vec4f(0.0);
      if (fly && night < 0.05) { return o; }
      // carried by the air (fireflies fly their own way)
      let carry = select(0.75 + 0.5 * r.z, 0.03, fly);
      var q = vec3f(r.x, 0.0, r.y) * T + vec3f(U.air.x, 0.0, U.air.y) * carry;
      q += vec3f(sin(t * 0.61 + r.x * 40.0), 0.0, cos(t * 0.53 + r.y * 40.0)) * select(0.7, 1.6, fly);
      let c = U.camPos.xyz;
      var xz = c.xz + (fract((q.xz - c.xz) / T + 0.5) - 0.5) * T;
      let bd = bendAt(xz, 0.0);
      xz += bd.xy * 1.6 * select(1.0, 0.0, fly);                                    // a gust shoves them on
      let ground = hAt(xz);
      if (ground < YW - 0.2) { return o; }
      // most ride low over the grass; a gust lifts them
      let hh = select(0.35 + 9.0 * r.z * r.z * r.z + 1.4 * bd.z + 0.5 * sin(t * 0.8 + r.w * 50.0), 0.25 + 1.5 * r.z + 0.3 * sin(t * 1.3 + r.x * 30.0), fly);
      let p = vec3f(xz.x, ground + hh, xz.y);
      let toEye = c - p; let dist = length(toEye);
      let fade = (1.0 - smoothstep(T * 0.30, T * 0.48, dist)) * smoothstep(1.5, 5.0, dist);
      if (fade <= 0.0) { return o; }
      var size = select(0.0035 + 0.004 * r.w, 0.016, fly);
      size = max(size, 0.75 * dist / U.res.z);
      let cq = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
      let wp = p + (U.camRight.xyz * cq.x + U.camUp.xyz * cq.y) * size;
      o.pos = U.viewProj * vec4f(wp, 1.0); o.uv = cq;
      let L = U.sunDir.xyz; let V = toEye / dist;
      if (fly) {
        let pulse = pow(0.5 + 0.5 * sin(t * (1.6 + 2.0 * r.x) + r.y * 60.0), 4.0);
        o.col = vec4f(vec3f(0.75, 1.0, 0.25) * 3.5 * pulse, 1.0) * fade * smoothstep(0.05, 0.6, night);
      } else {
        // a speck of fluff: hardly there, until the sun is behind it
        let back = pow(sat(dot(V, -L)), 4.0);
        let lit = sunLight() * cloudShade(p) * (0.20 + 2.6 * back) + U.ambCol.rgb * 0.25 + lampGlow(p) * 2.5;
        o.col = vec4f(vec3f(1.0, 0.93, 0.74) * lit, 1.0) * fade * (0.16 + 0.30 * r.z) * (1.0 - 0.8 * night);
      }
      return o;
    }
    @fragment fn fs(i: MV) -> @location(0) vec4f {
      let r = length(i.uv);
      let a = 1.0 - smoothstep(0.35, 1.0, r);
      return i.col * a;
    }
  `;
  const pMote = (() => {
    const m = shader(moteWGSL, 'motes');
    return device.createRenderPipeline({ label: 'motes', layout: mkLayout(L0, LScene), vertex: { module: m, entryPoint: 'vs' },
      fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' }, multisample: { count: MSAA },
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' } });
  })();

  // ---- leaves and petals on the wind (2026-11-16, the owner: "we need foliage and leaves flying around or particles
  // flying, so its more atmospheric"). Like the seeds, each is where a hash of its number puts it in a box of air round
  // the eye, carried along by how far the air has travelled; it sinks slowly from above the treetops to the grass
  // again and again, sways from side to side as it comes down, and turns over and over about its own length, so it
  // flickers light and dark. Three in four are leaves (green, some yellow, a few brown), the rest petals, smaller and
  // pale. More of them are drawn the harder it blows, and more downwind of woods than over open meadow.
  const NLEAF = num('leaves', 14000);
  const NLIE = num('litter', 2600);      // (leaves that lie: on the grass, the path, the sand and the water)
  const leafWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${MEADOW}
    ${WINDFN}
    ${BENDFN}
    struct LV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) col: vec4f, @location(2) k: vec2f };
    @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> LV {
      let h0 = pcg(ii * 3266489917u + 71u); let h1 = pcg(h0); let h2 = pcg(h1); let h3 = pcg(h2); let h4 = pcg(h3); let h5 = pcg(h4);
      let r = vec4f(u01(h0), u01(h1), u01(h2), u01(h3)); let r2 = vec2f(u01(h4), u01(h5));
      var o: LV; o.pos = vec4f(0.0, 0.0, -1.0, 1.0); o.uv = vec2f(0.0); o.col = vec4f(0.0); o.k = vec2f(0.0);
      let T = 44.0; let HT = 11.0; let t = U.camPos.w;
      // (the last NLIE of them do not fly: they lie where they fell, each in its own place in the world)
      let lying = ii >= ${NLEAF}u;
      let petal = r.w > 0.75 && !lying;
      let c = U.camPos.xyz;
      let q = vec3f(r.x, 0.0, r.y) * T + vec3f(U.air.x, 0.0, U.air.y) * select(0.80 + 0.30 * r2.x, 0.0, lying);
      var xz = c.xz + (fract((q.xz - c.xz) / T + 0.5) - 0.5) * T;
      // (it sinks at half a metre to a metre a second, a petal slower; and sways as it comes)
      let fall = select(0.55 + 0.6 * r2.y, 0.30 + 0.3 * r2.y, petal);
      let ph = fract(r.z - t * fall / HT);
      let wd = normalize(U.wind.xy + vec2f(1e-4, 0.0));
      let sway = sin(t * (1.1 + 1.4 * r2.x) + r.x * 40.0) * (0.35 + 0.5 * r2.y);
      if (!lying) { xz += vec2f(-wd.y, wd.x) * sway + wd * 0.3 * cos(t * (0.9 + r2.y) + r.y * 30.0); }
      let ground = hAt(xz);
      if (ground < YW - 0.2 && !lying) { return o; }
      // (more of them downwind of trees: where the wood's map is high a little way upwind)
      let wood = fieldAt(xz - wd * 35.0).x;
      // (eased, not cut: a leaf that drifted over the edge of where there are leaves went out in one frame)
      let vis = smoothstep(0.0, 0.10, 0.36 + 0.9 * wood - fract(r2.x * 7.31 + r.z * 3.7));
      if (vis <= 0.0 && !lying) { return o; }
      let bd = bendAt(xz, 0.0);
      var p = vec3f(xz.x, ground + 0.15 + HT * ph + 0.6 * bd.z * U.wind.w, xz.y);
      var lieK = 1.0;
      if (lying) {
        if (U.air.w > 0.5 || snowField(xz).x > 0.02) { return o; }
        // on the water it floats, rocking a little on the ripples and edging downwind; on land it lies on the path and
        // the sand, or caught in the grass a hand or two up (more of them under and downwind of trees)
        let wet = YW - ground;
        if (wet > 0.03) {
          p = vec3f(xz.x, YW + 0.006 + 0.004 * sin(t * 1.7 + r.x * 40.0), xz.y);
          lieK = step(fract(r2.x * 5.3 + r.z), 0.30 + 0.5 * fieldAt(xz - wd * 60.0).x);
        } else {
          let g = groundAt(xz, ground);
          let inGrass = smoothstep(0.05, 0.4, g.grass) * (1.0 - g.path);
          p = vec3f(xz.x, ground + 0.015 + inGrass * (0.05 + 0.22 * r.z) * U.grass.z, xz.y) + vec3f(bd.x, 0.0, bd.y) * 0.12 * inGrass;
          lieK = step(fract(r2.x * 5.3 + r.z), 0.22 + 0.9 * wood) * step(-0.03, -wet + 0.0);
        }
        if (lieK <= 0.0) { return o; }
      } else {
        // (a flying leaf goes round the trunks and bushes near the walker, and round him: it used to go through them)
        for (var k = 0; k < i32(U.lampN.y); k++) {
          let tr = U.ltr[k]; let dd = p.xz - tr.xy; let dl = length(dd); let rad = tr.z + 0.30;
          if (p.y < tr.w && dl < rad) { let e = dd / max(dl, 1e-3) * rad; p = vec3f(tr.x + e.x, p.y, tr.y + e.y); }
        }
        { let dd = p.xz - U.player.xz; let dl = length(dd); let hy = p.y - U.player.y;
          if (U.player.w > 0.5 && hy > -0.2 && hy < 2.0 && dl < 0.5) { let e = dd / max(dl, 1e-3) * 0.5; p = vec3f(U.player.x + e.x, p.y, U.player.z + e.y); } }
      }
      let toEye = c - p; let dist = length(toEye);
      // (it fades in at the top of its fall and out as it reaches the grass, and with distance)
      let fade = (1.0 - smoothstep(T * 0.32, T * 0.48, dist)) * smoothstep(0.8, 2.5, dist) * select(smoothstep(0.0, 0.05, ph) * smoothstep(1.0, 0.93, ph) * vis, 1.0, lying);
      if (fade <= 0.0) { return o; }
      // its own turning: a long axis that swings slowly round, and the blade of the leaf spinning about it
      let a0 = r.x * 6.2832 + t * select(0.4 + 0.8 * r2.y, 0.0, lying); let tilt = (r2.x - 0.5) * select(1.6, 0.25, lying);
      let ax = normalize(vec3f(cos(a0) * cos(tilt), sin(tilt), sin(a0) * cos(tilt)));
      let b0 = normalize(cross(ax, vec3f(0.0, 1.0, 0.0) + vec3f(0.01, 0.0, 0.0))); let c0 = cross(ax, b0);
      // (one that lies is flat, its face up, and only stirs when a gust goes over)
      var sp = t * select(4.0 + 7.0 * r2.x, 9.0 + 8.0 * r2.x, petal) + r.y * 50.0;
      if (lying) { sp = 1.5708 + (r.y - 0.5) * 0.5 + 0.25 * bd.z * sin(t * 5.0 + r.x * 30.0); }
      let side = b0 * cos(sp) + c0 * sin(sp);
      let nrm = cross(ax, side);
      var len = select(0.045 + 0.04 * r.z, 0.014 + 0.012 * r.z, petal);
      let mn = 1.1 * dist / U.res.z;                      // (never under a pixel or so)
      let grow = max(1.0, mn / (len * 0.45));
      len *= grow;
      let cq = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
      let wp = p + ax * cq.y * len + side * cq.x * len * select(0.48, 0.75, petal);
      o.pos = U.viewProj * vec4f(wp, 1.0); o.uv = cq; o.k = vec2f(select(0.0, 1.0, petal), r2.y);
      // the leaf's colour: green, one in five yellow, one in eight brown; a petal white or pink
      var alb = mix(vec3f(0.070, 0.180, 0.035), vec3f(0.130, 0.250, 0.040), r.z);
      if (r2.x < 0.20) { alb = vec3f(0.42, 0.33, 0.045); }
      if (r2.x > 0.875) { alb = vec3f(0.19, 0.105, 0.040); }
      if (petal) { alb = mix(vec3f(0.86, 0.84, 0.80), vec3f(0.90, 0.55, 0.62), step(0.6, r2.x)); }
      let L = U.sunDir.xyz; let V = toEye / dist;
      let ndl = abs(dot(nrm, L));
      let sun = sunLight() * cloudShade(p) * shadowAt(p + vec3f(0.0, 0.05, 0.0));
      // (lit on the face it shows the sun, glowing when the sun is behind it)
      let lit = sun * (0.25 + 0.75 * ndl) + sun * vec3f(1.1, 1.4, 0.5) * 0.8 * pow(sat(dot(V, -L)), 3.0) * (1.0 - ndl * 0.5) + U.ambCol.rgb * 0.5 + lampGlow(p) * 1.4 * select(1.0, lampShade(p), lying);
      o.col = vec4f(applyAir(alb * lit, p), 1.0) * fade / (grow * grow);
      return o;
    }
    @fragment fn fs(i: LV) -> @location(0) vec4f {
      // a leaf: pointed at both ends, widest below its middle, a darker rib down it; a petal: an oval
      let y = i.uv.y * 0.5 + 0.5;
      let w = mix(pow(sin(3.14159 * pow(y, 0.75)), 0.8), sqrt(max(1.0 - i.uv.y * i.uv.y, 0.0)), i.k.x);
      let e = abs(i.uv.x) / max(w, 1e-3);
      let a = 1.0 - smoothstep(0.82, 1.0, e);
      if (a <= 0.01) { discard; }
      let rib = 1.0 - 0.22 * (1.0 - smoothstep(0.0, 0.14, abs(i.uv.x))) * (1.0 - i.k.x);
      return vec4f(i.col.rgb * rib, i.col.a) * a;
    }
  `;
  const pLeafFly = (() => {
    const m = shader(leafWGSL, 'leaves');
    return device.createRenderPipeline({ label: 'leaves', layout: mkLayout(L0, LScene), vertex: { module: m, entryPoint: 'vs' },
      fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' }, multisample: { count: MSAA },
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' } });
  })();
  // ---- rain: streaks falling round the eye. Like the motes, each is where a hash of its number puts it in a box of
  // air round the eye; it falls at 7 to 10 m/s and goes with the wind, and is drawn as long as it falls in a
  // fortieth of a second. As many are drawn as it rains hard.
  const NRAIN = num('rain', 42000);
  const rainWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    struct RV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) col: vec4f };
    @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> RV {
      let h0 = pcg(ii * 2246822519u + 101u); let h1 = pcg(h0); let h2 = pcg(h1); let h3 = pcg(h2);
      let r = vec4f(u01(h0), u01(h1), u01(h2), u01(h3));
      var o: RV; o.pos = vec4f(0.0, 0.0, -1.0, 1.0); o.uv = vec2f(0.0); o.col = vec4f(0.0);
      let B = vec3f(24.0, 15.0, 24.0); let t = U.camPos.w;
      let fall = 7.0 + 3.0 * r.w;
      let vel = vec3f(U.wind.x * 0.85, -fall, U.wind.y * 0.85);
      let q = r.xyz * B + vel * t;
      let c = U.camPos.xyz;
      let p = c + (fract((q - c) / B + 0.5) - 0.5) * B;
      if (p.y < max(hAt(p.xz), YW) + 0.02) { return o; }
      let toEye = c - p; let dist = length(toEye);
      let fade = (1.0 - smoothstep(B.x * 0.34, B.x * 0.49, dist)) * smoothstep(0.5, 1.6, dist);
      if (fade <= 0.0) { return o; }
      let dir = normalize(vel); let V = toEye / dist;
      let side = normalize(cross(dir, V));
      let wTrue = 0.0011 + 0.0009 * r.z; let w = max(wTrue, 0.55 * dist / U.res.z);
      let cq = vec2f(f32(vi & 1u) * 2.0 - 1.0, f32((vi >> 1u) & 1u));
      let wp = p + side * cq.x * w - dir * cq.y * fall * 0.025;
      o.pos = U.viewProj * vec4f(wp, 1.0); o.uv = vec2f(cq.x, cq.y * 2.0 - 1.0);
      // a drop is a lens: it shows the brightest of the sky; drawn wider than it is, it is that much fainter
      let lit = U.ambCol.rgb * 0.60 + U.skyHor.rgb * 0.5 + sunLight() * 0.25 * cloudShade(p) + lampGlow(p) * 3.5;
      o.col = vec4f(lit, 1.0) * fade * (0.20 + 0.25 * r.x) * min(1.0, wTrue / w * 3.0);
      return o;
    }
    @fragment fn fs(i: RV) -> @location(0) vec4f {
      return i.col * (1.0 - abs(i.uv.x)) * (1.0 - i.uv.y * i.uv.y);
    }
  `;
  const pRain = (() => {
    const m = shader(rainWGSL, 'rain');
    return device.createRenderPipeline({ label: 'rain', layout: mkLayout(L0, LScene), vertex: { module: m, entryPoint: 'vs' },
      fragment: { module: m, entryPoint: 'fs', targets: [{ format: HDR, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' }, multisample: { count: MSAA },
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' } });
  })();

  // @@SECTIONS@@

  // ------------------------------------------------------------------ the snow
  // snow.js's snow, lying on this valley. On the land lies a picture of how deep the snow is everywhere (SNOWLAND), and on
  // that the map of what has been done to it: how far its top has been pressed down or heaped up, how hard it is packed,
  // how much of it lies loose, at four scales round the walker. What a leg forces out of its place flies as grains and
  // clods and lands again as snow; what is heaped too steeply slumps; new snow fills old tracks. In a thaw it goes unevenly
  // (thaw.js's rules): thin snow and trodden snow first, sunny slopes before shaded ones.
  // None of it is made until it first snows; till then, and while it is being made, the ground is only painted white.
  const SQ = {
    fast:     { SN: 1024, grains: 1 << 16, flakes: 16000, drift: 9000,  march: 8,  tess: 1.4, box: 320, wide: 512 },
    balanced: { SN: 2048, grains: 1 << 17, flakes: 34000, drift: 18000, march: 12, tess: 0.9, box: 384, wide: 768 },
    high:     { SN: 2048, grains: 1 << 18, flakes: 60000, drift: 26000, march: 16, tess: 0.7, box: 384, wide: 768 },
  }[qname];
  const SN = num('sn', SQ.SN), SLV = 4, CS0 = 0.0125, SCELL = [CS0, CS0 * 4, CS0 * 16, CS0 * 64], SSPAN = SCELL.map((c) => c * SN);
  SQ.box = num('box', SQ.box); SQ.wide = num('wide', SQ.wide); SQ.tess = num('tess', SQ.tess);
  // the snow as a whole. a: how much of it has fallen 0..1; melt: metres gone since the thaw began (from level, sunlit
  // ground); wet: how full of water it is 0..1; fallen: metres fallen in all, for filling tracks; fall: how hard it is snowing 0..1;
  // cover: how white the trees and the far hills are 0..1; gust, lift, run: the wind's (see UDEF)
  // idle: seconds since it last snowed
  const pack = { a: 0, melt: 0, wet: 0, idle: 0, fallen: 0, fall: 0, cover: 0, gust: 0.5, lift: 0, run: 0, wipe: false };
  const LASTS = num('snowlasts', 60);
  let snow = null, snowComing = null, SDEPTH = null;
  function stepPack(dt) {
    const P = pack, w = clamp(wx.snowing || 0, 0, 1);
    P.fall += (w - P.fall) * (1 - Math.exp(-dt / 2.5));
    if (w > 0.05) {      // it lies deeper and deeper, more slowly as it goes, and covers what had begun to melt
      P.idle = 0; P.a += (1 - P.a) * (1 - Math.exp(-dt / 14)); P.melt *= Math.exp(-dt / 6); P.wet *= Math.exp(-dt / 5);
    } else if (P.a > 0) {
      // (it lies for a minute or so before the thaw sets in; rain does not wait, and eats it faster)
      P.idle += dt;
      const thaw = Math.max(sstep(LASTS, LASTS + 25, P.idle), Math.min(1, 3 * wx.v[4]));
      P.melt += dt * thaw * 0.0032 * (1 + 3 * P.melt) * (1 + 1.2 * wx.v[4]); P.wet += (thaw - P.wet) * (1 - Math.exp(-dt / 12));
      if (P.melt > 1.5 * P.a) { P.a = P.melt = 0; P.wipe = true; }
    } else P.wet *= Math.exp(-dt / 25);
    // gusts: the wind comes in slow heaves; a fresh one lifts dry snow off the ground
    P.gust = clamp(0.5 + wx.gusty * (0.32 * Math.sin(sky.cloudT * 0.41) + 0.22 * Math.sin(sky.cloudT * 0.97 + 1.3) + 0.14 * Math.sin(sky.cloudT * 2.3 + 0.4)), 0, 1);
    P.lift = sstep(4.5, 13, wx.speed * (0.7 + 0.6 * P.gust)) * (1 - P.wet) * sstep(0.05, 0.4, P.a);
    P.run += wx.speed * dt;
    // (far faster than life, so that it can be watched)
    P.fallen += dt * num('fillrate', 0.0016) * Math.pow(P.fall, 1.5) * (1 + 1.5 * P.lift);
    wx.snow = P.cover = sstep(0, 0.2, P.a) * (1 - sstep(0.02, 0.15, P.melt));
    wx.winter = sstep(0, 0.2, P.a) * (1 - sstep(0.14, 0.60, P.melt));      // (the grass stays brown until the last drifts are going)
    uset('snowA', [P.a, P.melt, P.wet, P.fallen]); uset('snowB', [P.fall, P.lift, P.gust, P.run]);
    if (P.a > 0 && !snowComing) snowComing = makeSnow().then((m) => { snow = m; }).catch((e) => { console.warn('[meadow] the snow could not be made:', e); });
  }
  // how deep the snow lies at a place (the same reading as the shaders' snowField), and how far a boot goes down into it
  function snowDepthAt(x, z) {
    if (!SDEPTH || pack.a <= 0) return 0;
    const n = SLAND, gx = ((x - CAB[0]) / (2 * SL_HALF) + 0.5) * n - 0.5, gz = ((z - CAB[1]) / (2 * SL_HALF) + 0.5) * n - 0.5;
    const fx = Math.floor(gx), fz = Math.floor(gz), tx = gx - fx, tz = gz - fz, c = (v) => clamp(v, 0, n - 1);
    const at = (k) => { const q = (i, j) => SDEPTH[(c(j) * n + c(i)) * 2 + k]; return (q(fx, fz) * (1 - tx) + q(fx + 1, fz) * tx) * (1 - tz) + (q(fx, fz + 1) * (1 - tx) + q(fx + 1, fz + 1) * tx) * tz; };
    const [X, Z] = toCab(x, z);
    const lies = at(0) * (Math.max(Math.abs(X), Math.abs(Z)) < SY_HALF ? clearOf(snowless, X, Z) : 1);
    return Math.max(lies * pack.a - pack.melt * at(1), 0);
  }
  const sinkOf = (d) => Math.max(0, Math.min(d * 0.72, 0.14 + 0.44 * d, 0.62));
  // how high over the ground a boot comes to rest: on the snow it has packed under it
  const footingAt = (x, z) => { const d = snowDepthAt(x, z); return d - sinkOf(d); };

  async function makeSnow() {
    device.pushErrorScope('out-of-memory'); device.pushErrorScope('validation');
    // ---- how deep the snow lies, everywhere, made once. The first picture is the valley: shin deep, with shallower and
    // deeper places and drifts the wind has laid, less among trees, on crests, on the trail and on steep ground, none in
    // the lake; ankle deep round the cabin. The second is the yard, finely: where something stands and no snow lies.
    // (first picture, x: metres of snow; y: wind crust 0..1; z: how fast the place melts, 1 being level sunlit ground; w: how
    // open to the wind. second, x: how much of that lies here 0..1)
    const landPic = device.createTexture({ size: [SLAND, SLAND, 2], format: HDR, usage: TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING });
    const landRead = device.createTexture({ size: [SLAND, SLAND], format: 'rg32float', usage: TU.RENDER_ATTACHMENT | TU.COPY_SRC });
    const noon = [-Math.sin(SUN_A0) * Math.sin(SUN_TILT), Math.cos(SUN_TILT), Math.cos(SUN_A0) * Math.sin(SUN_TILT)];
    const bakeWGSL = /* wgsl */`
      ${G0}
      ${FST}
      const BARE = array<vec4f, ${3 * Math.max(snowless.length, 1)}>(${(snowless.length ? snowless : [[0, 0, 0, 0, 1, 0, -1e6, 1]]).map((b) => [b.slice(0, 4), b.slice(4, 8), [b[8] || 0, 0, 0, 0]].map((v) => `vec4f(${v.map((q) => f1(q)).join(', ')})`).join(', ')).join(', ')});      // (see clearOf)
      const NOON = vec3f(${noon.map((v) => v.toFixed(5)).join(', ')});
      // snow the wind has heaped into long dunes, gentle on the side it comes from, sharp in their lee
      fn driftH(p: vec2f) -> f32 {
        let zone = smoothstep(0.46, 0.66, fbm(p / 150.0 + vec2f(7.3, 1.1), 3));
        let u = dot(p, WDIR); let v = dot(p, vec2f(-WDIR.y, WDIR.x));
        let q = vec2f(u / 10.5, v / 21.0) + vec2f(1.7, 4.2);
        let n = fbm(q, 3); let n2 = fbm(q - vec2f(0.55 * (n - 0.3), 0.0), 3);
        let q2 = vec2f(u / 3.4, v / 7.5) + vec2f(8.1, 0.4);
        return pow(sat((n2 - 0.36) / 0.36), 1.5) * 0.50 * zone + 0.085 * smoothstep(0.35, 0.9, vnoise(q2 - vec2f(0.4 * vnoise(q2 * 0.7), 0.0)));
      }
      struct Out { @location(0) pic: vec4f, @location(1) read: vec4f };
      @fragment fn fsLand(@builtin(position) fc: vec4f) -> Out {
        let p = CAB + (fc.xy / ${f1(SLAND)} - 0.5) * ${f1(2 * SL_HALF)};
        let y = hAt(p); let n = nrmAt(p); let f = textureSampleLevel(fieldTex, sampClamp, hmUV(p), 0.0);
        let cl = cabLocal(p); let r = length(cl + vec2f(0.0, 3.0));
        var d = 0.15 + 0.27 * smoothstep(0.36, 0.70, fbm(p / 62.0 + vec2f(2.2, 6.1), 3));
        d = (d * (1.0 - 0.45 * smoothstep(0.58, 0.85, n.w)) + driftH(p)) * (1.0 - 0.45 * f.r) * (1.0 - 0.35 * pathMask(p));
        d = mix(0.095 + 0.35 * driftH(p) * smoothstep(9.0, 20.0, r), d, smoothstep(16.0, 46.0, r));
        d *= (1.0 - smoothstep(0.24, 0.42, 1.0 - n.y + 0.05 * (vnoise(p / 7.0) - 0.5))) * smoothstep(0.02, 0.5, y - YW + 0.24 * (vnoise(p / 4.0) - 0.5));
        d *= mix(0.3, 1.0, smoothstep(${f1(CLIFF_Z)}, ${f1(CLIFF_Z + 3)}, cl.y));
        let crust = smoothstep(0.50, 0.66, fbm(p / 95.0 + vec2f(9.0, 3.3), 3)) * smoothstep(30.0, 60.0, r) * 0.8;
        let warm = clamp(1.0 + 1.5 * (dot(n.xyz, NOON) - NOON.y) - 0.35 * f.r + 0.5 * (fbm(p / 23.0 + vec2f(4.0, 7.0), 3) - 0.5), 0.45, 1.8);
        let open = sat(0.5 + (n.w - 0.5) * 1.6 - dot(n.xz, WDIR) * 1.2) * (1.0 - 0.7 * f.r);
        var o: Out; o.pic = vec4f(d, crust, warm, open); o.read = vec4f(d, warm, 0.0, 1.0); return o;
      }
      @fragment fn fsYard(@builtin(position) fc: vec4f) -> @location(0) vec4f {
        let l = (fc.xy / ${f1(SLAND)} - 0.5) * ${f1(2 * SY_HALF)};
        var k = 1.0; var at = BARE;
        for (var i = 0; i < ${snowless.length}; i++) {
          let a = at[3 * i]; let b = at[3 * i + 1]; let q = l - a.xy;
          let d = length(max(abs(vec2f(q.x * b.x + q.y * b.y, q.y * b.x - q.x * b.y)) - a.zw, vec2f(0.0))) - b.z;
          k = min(k, mix(at[3 * i + 2].x, 1.0, smoothstep(0.0, b.w, d * (0.65 + 0.7 * vnoise(l / 0.8) + 0.4 * vnoise(l / 0.27 + 5.0)))));      // (its edge is ragged)
        }
        return vec4f(k, 0.0, 0.0, 1.0);
      }
    `;
    const flat = { depth: 'none', samples: 1, vs: 'vsFull', layout: mkLayout(L0), code: bakeWGSL };
    const pLand = renderPipe({ ...flat, label: 'snow-land', fs: 'fsLand', targets: [{ format: HDR }, { format: 'rg32float' }] }), pYard = renderPipe({ ...flat, label: 'snow-yard', fs: 'fsYard', targets: [{ format: HDR }] });
    {
      const enc = device.createCommandEncoder(), layer = (k) => landPic.createView({ dimension: '2d', baseArrayLayer: k, arrayLayerCount: 1 });
      const draw = (pipe, views) => { const p = enc.beginRenderPass({ colorAttachments: views.map((view) => ({ view, loadOp: 'clear', storeOp: 'store' })) }); p.setPipeline(pipe); p.setBindGroup(0, bg0); p.draw(3); p.end(); };
      draw(pLand, [layer(0), landRead.createView()]); draw(pYard, [layer(1)]);
      const rb = device.createBuffer({ size: SLAND * SLAND * 8, usage: BU.COPY_DST | BU.MAP_READ });
      enc.copyTextureToBuffer({ texture: landRead }, { buffer: rb, bytesPerRow: SLAND * 8 }, [SLAND, SLAND]);
      device.queue.submit([enc.finish()]);
      rb.mapAsync(GPUMapMode.READ).then(() => { SDEPTH = new Float32Array(rb.getMappedRange().slice(0)); rb.destroy(); landRead.destroy(); }).catch(() => {});
    }

    // ---- the map, as the drawing passes see it: four layers (one per scale), each with a half-size copy
    const snowTex = device.createTexture({ size: [SN, SN, SLV], format: HDR, mipLevelCount: 2, usage: TU.TEXTURE_BINDING | TU.STORAGE_BINDING });
    const snowLayer = (L, m) => snowTex.createView({ dimension: '2d', baseArrayLayer: L, arrayLayerCount: 1, baseMipLevel: m, mipLevelCount: 1 });
    const MICRO = /* wgsl */`
      const CS0 = ${CS0}; const SSPAN0 = ${f1(SSPAN[0])};
    // what the wind has carved into the surface at the scale of a hand and a foot: low ridges that run with
    // the wind, and ripples across it. Metres. lod: the scale it is wanted at, counted as the snow map counts
    // its scales (0: 1.25 cm, each step twice as coarse); what is finer than that is left out.
    fn microAt(p: vec2f, lod: f32) -> f32 {
      if (lod > 7.5) { return 0.0; }
      let u = dot(p, WDIR); let v = dot(p, vec2f(-WDIR.y, WDIR.x));
      var m = (nzl(vec2f(u / 15.0, v / 8.5), max(lod - 1.6, 0.0)).r - 0.5) * 0.070 * (1.0 - smoothstep(5.0, 7.5, lod));
      if (lod < 3.0) { m += (nzl(vec2f(u / 2.1, v / 5.6), lod).a - 0.5) * 0.020 * (1.0 - smoothstep(1.2, 3.0, lod)); }
      return m;
    }
      // (less of it where the snow is thin)
      fn microK(d: f32) -> f32 { return sat(d / 0.16); }
      fn microIn(p: vec2f, lod: f32, d: f32) -> f32 { return microAt(p, lod) * microK(d); }
    `;
  const NG = num('grains', SQ.grains);             // grains in the air at once, at most
  const NCOL = 12;                                  // shapes the snow gives way to
  const BOXN = 512;                                 // the largest patch worked on at once (cells)
  const RHOMAX = 4.0;                               // packed snow is this many times as dense as fresh
  const DEPQ = 65536;                               // snow on its way down into the map is counted in 1/65536 m
  const GR_MIN = num('grmin', 0.004), GR_MAX = num('grmax', 0.034);
  // the mean volume of a grain (its radius is GR_MIN * (GR_MAX / GR_MIN) ^ (u cubed), u even on 0..1)
  const GVOL = (() => { let s = 0; const n = 2000; for (let i = 0; i < n; i++) { const u = (i + 0.5) / n, r = GR_MIN * Math.pow(GR_MAX / GR_MIN, u * u * u); s += 4 / 3 * Math.PI * r * r * r; } return s / n; })();
  const snowBuf = device.createBuffer({ size: SN * SN * 16, usage: BU.STORAGE | BU.COPY_SRC | BU.COPY_DST });
  const depBuf = device.createBuffer({ size: SN * SN * 4, usage: BU.STORAGE | BU.COPY_SRC });
  const lumpBuf = device.createBuffer({ size: SN * SN * 4, usage: BU.STORAGE | BU.COPY_SRC });
  const FT = 64, FN = SN / FT;                    // the map in tiles of 64 cells: a mark on each tile grains have landed on
  const flagBuf = device.createBuffer({ size: FN * FN * 4, usage: BU.STORAGE | BU.COPY_SRC });
  const flagRead = device.createBuffer({ size: FN * FN * 4, usage: BU.COPY_DST | BU.MAP_READ });
  const scratchBuf = device.createBuffer({ size: BOXN * BOXN * 16, usage: BU.STORAGE });
  const grainBuf = device.createBuffer({ size: NG * 32, usage: BU.STORAGE | BU.COPY_SRC });
  const ctlBuf = device.createBuffer({ size: 32, usage: BU.STORAGE | BU.COPY_SRC | BU.COPY_DST });
  const simF = new Float32Array(8 + NCOL * 16), simI = new Int32Array(simF.buffer);      // (o0 as whole numbers, the rest as floats)
  const simUBO = device.createBuffer({ size: simF.byteLength, usage: BU.UNIFORM | BU.COPY_DST });
  const NRECT = 96, RSTRIDE = 256;
  const rectData = new ArrayBuffer(NRECT * RSTRIDE), rectI = new Int32Array(rectData), rectF = new Float32Array(rectData);
  const rectUBO = device.createBuffer({ size: NRECT * RSTRIDE, usage: BU.UNIFORM | BU.COPY_DST });
  const LSim = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.COMPUTE, buffer: { type: 'uniform' } },
    { binding: 1, visibility: SS.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 48 } },
    { binding: 2, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 3, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 4, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 5, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 6, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 7, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
    { binding: 8, visibility: SS.COMPUTE, buffer: { type: 'storage' } },
  ] });
  const bgSim = device.createBindGroup({ layout: LSim, entries: [
    { binding: 0, resource: { buffer: simUBO } }, { binding: 1, resource: { buffer: rectUBO, size: 48 } },
    { binding: 2, resource: { buffer: snowBuf } }, { binding: 3, resource: { buffer: depBuf } }, { binding: 4, resource: { buffer: scratchBuf } },
    { binding: 5, resource: { buffer: grainBuf } }, { binding: 6, resource: { buffer: ctlBuf } }, { binding: 7, resource: { buffer: lumpBuf } }, { binding: 8, resource: { buffer: flagBuf } },
  ] });
  const LTex = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: SS.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 1, visibility: SS.COMPUTE, storageTexture: { access: 'write-only', format: HDR } },
  ] });
  // (scale s of the eight is layer s >> 1, copy s & 1)
  const entryView = (s) => snowLayer(s >> 1, s & 1);
  const bgHalve = []; for (let s = 0; s < 2 * SLV - 1; s++) bgHalve.push(bgOf(LTex, [entryView(s), entryView(s + 1)]));
  const bgStore = bgOf(LTex, [entryView(7), entryView(0)]);
  const bgInit = []; for (let L = 0; L < SLV; L++) bgInit.push(bgOf(LTex, [L < SLV - 1 ? entryView(2 * L + 2) : entryView(0), entryView(2 * L)]));
  // what fresh snowfall does to a cell that was touched when "fallen" metres less had fallen (shared by the
  // drawing passes, which show it, and by the simulation, which makes it so where it works)
  const FILLFN = /* wgsl */`
    fn fillSnow(s0: vec4f, fallenNow: f32) -> vec4f {
      var s = s0;
      if (s.w <= 0.0) { return s; }
      let fresh = max(fallenNow - max(s.w - 1.0, 0.0), 0.0);
      if (fresh <= 0.0) { return s; }
      if (s.x < 0.0) { s.x = min(s.x + fresh, 0.0); } else { s.x = max(s.x - fresh * 0.45, 0.0); }
      s.y *= 1.0 - sat(fresh / 0.035);
      s.z *= 1.0 - sat(fresh / 0.018);
      return s;
    }
  `;
  const SIMFN = /* wgsl */`
    ${MICRO}
    struct Col { a: vec4f, b: vec4f, pa: vec4f, pb: vec4f };
    // a: one end, radius. b: the other end; what it is (0 a rod with round ends, 1 a sole, 2 a ball).
    // pa, pb: where the ends were a frame ago; pb.w: 1 if it takes up the snow it rolls over.
    struct SimU { o0: vec4i, f: vec4f, cols: array<Col, ${NCOL}> };
    // o0: the first cell of the finest scale (x, z); the frame number; how many shapes.
    // f: dt; time; metres of snow fallen so far; how hard the wind lifts snow 0..1
    struct Rect { r: vec4i, q: vec4i, f: vec4f };      // r: first cell (x, z), cells across and down. q, f: as each pass needs
    struct Grain { p: vec3f, r: f32, v: vec3f, life: f32 };      // r below zero: fine snow in the air (a puff), -r its size
    @group(1) @binding(0) var<uniform> S: SimU;
    @group(1) @binding(1) var<uniform> R: Rect;
    @group(1) @binding(2) var<storage, read_write> snow: array<vec4f>;
    @group(1) @binding(3) var<storage, read_write> dep: array<atomic<i32>>;
    @group(1) @binding(4) var<storage, read_write> scratch: array<vec4f>;
    @group(1) @binding(5) var<storage, read_write> grains: array<Grain>;
    @group(1) @binding(6) var<storage, read_write> ctl: array<atomic<u32>, 8>;      // 0: next grain slot; 1: grains made; 2: grains alive; 3: grains landed
    @group(1) @binding(7) var<storage, read_write> lump: array<atomic<i32>>;        // (dep: loose snow on its way into the map; lump: clods, which land whole)
    @group(1) @binding(8) var<storage, read_write> flags: array<atomic<u32>>;      // a mark on each tile of the map that grains have changed
    const NG = ${NG}u; const DEPQ = ${f1(DEPQ)}; const RHOMAX = ${f1(RHOMAX)}; const LOOSE_RHO = 1.12;
    const GR_MIN = ${GR_MIN}; const GR_RATIO = ${f1(GR_MAX / GR_MIN)}; const GVOL = ${GVOL.toExponential(6)};
    fn cidx(c: vec2i) -> u32 { return u32(c.y & ${SN - 1}) * ${SN}u + u32(c.x & ${SN - 1}); }
    fn sidx(c: vec2i) -> u32 { return u32(c.y & ${BOXN - 1}) * ${BOXN}u + u32(c.x & ${BOXN - 1}); }
    fn inWin(c: vec2i) -> bool { return all(c >= S.o0.xy) && all(c < S.o0.xy + vec2i(${SN})); }
    fn cellP(c: vec2i) -> vec2f { return (vec2f(c) + 0.5) * CS0; }
    fn markTile(c: vec2i) { atomicStore(&flags[u32((c.y & ${SN - 1}) >> 6) * ${FN}u + u32((c.x & ${SN - 1}) >> 6)], 1u); }
    // how deep the snow lay here before anything touched it, with what the wind has carved into it
    fn bedAt(p: vec2f) -> vec4f { var f = snowField(p); f.x += microIn(p, 0.0, f.x); return f; }
    fn hashCell(c: vec2i, k: u32) -> u32 { return pcg((u32(c.x) * 73856093u) ^ pcg((u32(c.y) * 19349663u) ^ pcg(u32(S.o0.z) * 83492791u + k))); }
    fn newGrain(g: Grain) {
      let slot = atomicAdd(&ctl[0], 1u) % NG;
      grains[slot] = g;
      atomicAdd(&ctl[1], 1u);
    }
    fn grainSize(u: f32) -> f32 { return GR_MIN * pow(GR_RATIO, u * u * u); }
    // loose snow comes down on a column "depth" deep: how hard packed the whole is afterwards (what it weighs is kept)
    fn mixPack(pack: f32, depth: f32, added: f32) -> f32 {
      if (added <= 0.0) { return pack; }
      let d = max(depth, 0.0);
      let rho = ((1.0 + (RHOMAX - 1.0) * pack) * d + LOOSE_RHO * added) / max(d + added, 1e-5);
      return sat((rho - 1.0) / (RHOMAX - 1.0));
    }
  `;

  // ---- 1. what the shapes do to the snow. Each cell under a shape is pressed down to the shape's underside.
  // Some of the snow that was there is packed into what is left; the rest is forced out: squeezed up round the
  // edge of the shape if it came slowly, thrown as grains if it came fast or ploughed through.
  const stampWGSL = /* wgsl */`
    ${G0}
    ${SIMFN}
    struct Under { y: f32, edge: f32, away: vec2f, vel: vec3f, hit: bool };
    // the underside of a shape over the place q, the shape being a part t of the way from where it was to where it is
    fn underOf(c: Col, t: f32, q: vec2f) -> Under {
      var u: Under; u.hit = false; u.y = 1e9;
      let a = mix(c.pa.xyz, c.a.xyz, t); let b = mix(c.pb.xyz, c.b.xyz, t);
      let r = c.a.w; let kind = i32(c.b.w + 0.5);
      let ab = b.xz - a.xz; let l2 = max(dot(ab, ab), 1e-8);
      let s = clamp(dot(q - a.xz, ab) / l2, 0.0, 1.0);
      let dv = q - (a.xz + ab * s); let d = length(dv);
      if (d >= r) { return u; }
      u.vel = mix(c.a.xyz - c.pa.xyz, c.b.xyz - c.pb.xyz, s) / max(S.f.x, 1e-3);
      u.edge = r - d;
      u.away = dv / max(d, 1e-4);
      if (d < 1e-4) { u.away = normalize(u.vel.xz + vec2f(1e-4, 0.0)); }
      if (kind == 1) {
        // a sole: flat underneath, turned up a little at its edge, with a step between heel and tread
        let ed = smoothstep(r - 0.016, r, d);
        u.y = mix(a.y, b.y, s) + ed * ed * 0.024 + 0.008 * smoothstep(0.27, 0.31, s) * (1.0 - smoothstep(0.39, 0.43, s));
        u.hit = true;
      } else {
        // a rod with round ends (a ball, if both ends are in one place): the lowest of the balls along it that stand over q
        var y = 1e9;
        for (var k = 0; k < 7; k++) {
          let tt = select(f32(k) / 5.0, s, k == 6);
          let cc = mix(a, b, tt); let dd = distance(cc.xz, q);
          if (dd < r) { y = min(y, cc.y - sqrt(r * r - dd * dd)); }
        }
        u.y = y; u.hit = y < 1e8;
      }
      return u;
    }
    @compute @workgroup_size(8, 8) fn cs(@builtin(global_invocation_id) gid: vec3u) {
      if (gid.x >= u32(R.r.z) || gid.y >= u32(R.r.w)) { return; }
      let c = R.r.xy + vec2i(gid.xy);
      if (!inWin(c)) { return; }
      let p = cellP(c);
      var yc = 1e9; var best: Under; var bk = -1;
      let n = S.o0.w;
      for (var k = 0; k < n; k++) {
        let col = S.cols[k];
        let mn = min(min(col.a.xz, col.b.xz), min(col.pa.xz, col.pb.xz)) - col.a.w;
        let mx = max(max(col.a.xz, col.b.xz), max(col.pa.xz, col.pb.xz)) + col.a.w;
        if (any(p < mn) || any(p > mx)) { continue; }
        for (var j = 1; j <= 3; j++) {
          let u = underOf(col, f32(j) / 3.0, p);
          if (u.hit && u.y < yc) { yc = u.y; best = u; bk = k; }
        }
      }
      if (bk < 0) { return; }
      let i = cidx(c);
      var s = snow[i];
      let fld = bedAt(p);
      let base = hAt(p) + fld.x;
      let top = base + s.x;
      if (yc >= top - 0.0006) {
        // a boot coming up out of the snow fast flicks some of it into the air
        if (yc < top + 0.05 && best.vel.y > 1.4 && S.cols[bk].b.w > 0.5 && S.cols[bk].b.w < 1.5 && fld.x + s.x > 0.02) {
          let h0 = hashCell(c, 7u); let h1 = pcg(h0); let h2 = pcg(h1); let h3 = pcg(h2);
          if (u01(h0) < ${f1(num('flick', 0.10))} * sat(best.vel.y / 5.0)) {
            var g: Grain;
            let fine = u01(h1) < 0.6;
            g.r = select(grainSize(u01(h2) * 0.7), -(0.03 + 0.04 * u01(h2)), fine);
            g.life = select(9.0, 0.7 + 1.2 * u01(h3), fine);
            g.p = vec3f(p.x, max(yc, top) + 0.02, p.y);
            g.v = best.vel * (0.25 + 0.5 * u01(h3)) + (vec3f(u01(h1), u01(h2), u01(h3)) - 0.5) * 1.2;
            newGrain(g);
          }
        }
        return;
      }
      let ground = base - fld.x;
      let hs0 = length(best.vel.xz);
      let churn = sat(hs0 / max(length(best.vel), 0.25)) * smoothstep(0.3, 1.3, hs0);
      // (what a leg ploughs through is left churned: lumps and hollows a few centimetres high, not a level floor)
      let lumpy = (vnoise(p / 0.045) - 0.3) * 0.050 + (vnoise(p / 0.017 + vec2f(7.0, 3.0)) - 0.4) * 0.022;
      let low = max(yc + max(lumpy, 0.0) * churn * sat((top - yc) / 0.10), ground);
      let gone = top - low;
      if (gone <= 0.0) { return; }
      let d0 = max(top - ground, 0.0); let d1 = max(low - ground, 0.0);
      let col = S.cols[bk];
      let speed = length(best.vel); let hs = length(best.vel.xz);
      // moving sideways through the snow, a shape shoves it aside; coming down on it, it packs it; a hard blow scatters it
      let plough = sat(hs / max(speed, 0.25)) * smoothstep(0.3, 1.3, hs);
      var fout = mix(${f1(num('fout', 0.14))}, ${f1(num('foutp', 0.62))}, plough);
      fout = mix(fout, 0.85, smoothstep(3.0, 8.0, speed) * (1.0 - plough));
      let takes = col.pb.w > 0.5;
      if (takes) { fout = 0.97; }
      let rho0 = 1.0 + (RHOMAX - 1.0) * s.y;
      let mass0 = rho0 * d0;
      var rho1 = RHOMAX;
      if (d1 > 1e-4) { rho1 = min((mass0 - fout * gone * rho0) / d1, RHOMAX); }
      let mass1 = rho1 * d1;
      let outH = max(mass0 - mass1, 0.0) / LOOSE_RHO;          // metres of loose snow forced out of this cell
      s.x = low - base;
      s.y = sat((rho1 - 1.0) / (RHOMAX - 1.0));
      s.z = 0.0;
      s.w = 1.0 + S.f.z;
      snow[i] = s;
      if (takes || outH < 2e-5) { return; }
      let h0 = hashCell(c, 1u); let h1 = pcg(h0); let h2 = pcg(h1); let h3 = pcg(h2);
      // (what is ploughed aside goes half as clods that tumble a little way: the lumps along a trench)
      let thrown = max(smoothstep(${f1(num('throw0', 0.9))}, ${f1(num('throw1', 7.0))}, speed) * ${f1(num('throwk', 0.7))}, plough * ${f1(num('ploughk', 0.5))});
      // squeezed up round the edge of the shape
      let rimH = outH * (1.0 - thrown);
      let vdir = normalize(best.vel.xz + vec2f(1e-4, 0.0));
      if (rimH > 1e-5) {
        let dir = normalize(best.away + vdir * plough * 0.9);
        // (shared between the four cells round where it comes to rest, so that the heap is smooth and not a row of spikes)
        let tp = (p + dir * (best.edge + CS0 * (0.7 + (3.0 + 9.0 * plough) * u01(h0) * u01(h1)))) / CS0 - 0.5;
        let tc = vec2i(floor(tp)); let tf = tp - floor(tp);
        if (inWin(tc) && inWin(tc + vec2i(1))) {
          let k = rimH * DEPQ;
          atomicAdd(&dep[cidx(tc)], i32(k * (1.0 - tf.x) * (1.0 - tf.y)));
          atomicAdd(&dep[cidx(tc + vec2i(1, 0))], i32(k * tf.x * (1.0 - tf.y)));
          atomicAdd(&dep[cidx(tc + vec2i(0, 1))], i32(k * (1.0 - tf.x) * tf.y));
          atomicAdd(&dep[cidx(tc + vec2i(1, 1))], i32(k * tf.x * tf.y));
        }
      }
      // thrown
      let nf = outH * thrown * CS0 * CS0 / GVOL + u01(h1);
      let ng = min(i32(floor(nf)), 4);
      let big = pow(max(nf / 4.0, 1.0), 0.3333);          // (more than four grains' worth from one cell goes as larger clods)
      let rimP = p + best.away * (best.edge + 0.004);
      for (var k = 0; k < ng; k++) {
        let ha = pcg(h2 + u32(k) * 977u); let hb = pcg(ha); let hc = pcg(hb); let hd = pcg(hc);
        let rad = min(grainSize(u01(ha)) * big, 0.06);
        var g: Grain;
        g.r = rad; g.life = 9.0;
        g.p = vec3f(rimP.x, top + rad + 0.004 + 0.03 * u01(hd), rimP.y) + vec3f(u01(hb) - 0.5, 0.0, u01(hc) - 0.5) * 0.02;
        let side = best.away * (0.30 + 0.50 * u01(hb)) + vdir * plough * (0.50 + 0.60 * u01(hc)) + (vec2f(u01(hd), u01(ha)) - 0.5) * 0.30;
        g.v = vec3f(side.x, 0.12 + 0.40 * u01(hc) * u01(hd) + 0.16 * plough * u01(hb), side.y) * min(speed, 7.0) * (${f1(num('throwv', 0.16))} + 0.26 * u01(hd));
        newGrain(g);
      }
      // and a puff of fine snow with it
      let puff = smoothstep(1.0, 5.0, speed) * sat(gone / 0.04) * ${f1(num('puff', 0.45))} * (1.0 - 0.8 * plough);
      if (u01(h3) < puff) {
        let ha = pcg(h3); let hb = pcg(ha); let hc = pcg(hb);
        var g: Grain;
        g.r = -(0.035 + 0.05 * u01(ha)); g.life = 0.9 + 1.6 * u01(hb);
        g.p = vec3f(rimP.x, top + 0.03 + 0.05 * u01(hc), rimP.y);
        let side = best.away * (0.2 + 0.5 * u01(ha)) + vdir * plough * (0.3 + 0.5 * u01(hb));
        g.v = vec3f(side.x, 0.18 + 0.4 * u01(hc), side.y) * min(speed, 7.0) * 0.30;
        newGrain(g);
      }
    }
  `;

  // ---- 2. grains in the air. Each is a body: gravity, the drag of the air (more on small ones), the legs and the
  // balls in its way. When one comes down on the snow slowly enough it is put back into the map as loose snow, a
  // mound as wide as itself. Coming down hard, a big one breaks. On a slope too steep for loose snow to lie on, it
  // rolls on, and takes more snow with it.
  const grainWGSL = /* wgsl */`
    ${G0}
    ${SIMFN}
    fn putDown(p: vec2f, rad: f32) {
      let vol = 4.18879 * rad * rad * rad;
      let c0 = vec2i(floor(p / CS0));
      atomicAdd(&ctl[3], 1u);
      markTile(c0 - vec2i(6)); markTile(c0 + vec2i(6)); markTile(c0 + vec2i(6, -6)); markTile(c0 + vec2i(-6, 6));
      if (rad < ${f1(num('clod', 0.009))}) {
        // a small grain: a little loose snow on the cell it lands on and the ones beside it
        let f = p / CS0 - vec2f(c0) - 0.5; let sx = select(-1, 1, f.x > 0.0); let sz = select(-1, 1, f.y > 0.0);
        let wx = abs(f.x); let wz = abs(f.y);
        let k = vol / (CS0 * CS0) * DEPQ;
        atomicAdd(&dep[cidx(c0)], i32(k * (1.0 - wx) * (1.0 - wz)));
        atomicAdd(&dep[cidx(c0 + vec2i(sx, 0))], i32(k * wx * (1.0 - wz)));
        atomicAdd(&dep[cidx(c0 + vec2i(0, sz))], i32(k * (1.0 - wx) * wz));
        atomicAdd(&dep[cidx(c0 + vec2i(sx, sz))], i32(k * wx * wz));
        return;
      }
      // a clod lies where it lands, a rounded lump a little wider than it was
      let rb = rad * 1.5;
      let R = clamp(i32(rb / CS0 + 0.5), 1, 5);
      var sum = 0.0;
      for (var dz = -R; dz <= R; dz++) { for (var dx = -R; dx <= R; dx++) {
        let d = cellP(c0 + vec2i(dx, dz)) - p; sum += max(1.0 - dot(d, d) / (rb * rb), 0.0);
      } }
      let k = vol / (CS0 * CS0 * max(sum, 0.2)) * DEPQ;
      for (var dz = -R; dz <= R; dz++) { for (var dx = -R; dx <= R; dx++) {
        let c = c0 + vec2i(dx, dz);
        let d = cellP(c) - p; let w = max(1.0 - dot(d, d) / (rb * rb), 0.0);
        if (w > 0.0 && inWin(c)) { atomicAdd(&lump[cidx(c)], i32(k * w)); }
      } }
    }
    @compute @workgroup_size(64) fn cs(@builtin(global_invocation_id) gid: vec3u) {
      let i = gid.x; if (i >= NG) { return; }
      var g = grains[i];
      if (g.life <= 0.0) { return; }
      let dt = S.f.x;
      let puff = g.r < 0.0; let rad = abs(g.r);
      let h0 = pcg(i * 9781u + u32(S.o0.z) * 6271u); let h1 = pcg(h0); let h2 = pcg(h1);
      // the air near the ground: the wind, gustier higher up
      let gust = 0.55 + 0.9 * U.snowB.z;
      var air = vec3f(U.wind.x, 0.0, U.wind.y) * gust;
      if (puff) {
        // fine snow hangs in the air: the air carries it, stirs it, and it sinks slowly as it spreads
        let tw = vec3f(sin(g.p.z * 3.1 + S.f.y * 1.7 + f32(i)), 0.6 * cos(g.p.x * 2.7 + S.f.y * 1.3), cos(g.p.y * 3.7 - S.f.y * 1.9 + f32(i) * 0.37));
        air = air * 0.75 + tw * (0.25 + 0.06 * length(air));
        g.v += (air - g.v) * (1.0 - exp(-dt * 3.2));
        g.v.y -= 0.35 * dt;
        g.r -= dt * (0.11 + 0.05 * length(g.v));
        g.life -= dt;
        g.p += g.v * dt;
        let surf = hAt(g.p.xz) + snowField(g.p.xz).x;
        if (g.p.y < surf + 0.02) { g.p.y = surf + 0.02; g.v.y = abs(g.v.y) * 0.2; g.life -= dt * 2.0; }
        grains[i] = g;
        atomicAdd(&ctl[2], 1u);
        return;
      }
      g.v.y -= 9.81 * dt;
      let push = (air - g.v) * (1.0 - exp(-dt * 0.0065 / rad));      // (what the wind does to it this step)
      g.v += push;
      g.life -= dt;
      g.p += g.v * dt;
      // the legs and the balls
      let n = S.o0.w;
      for (var k = 0; k < n; k++) {
        let col = S.cols[k];
        let ab = col.b.xyz - col.a.xyz; let l2 = max(dot(ab, ab), 1e-8);
        let t = clamp(dot(g.p - col.a.xyz, ab) / l2, 0.0, 1.0);
        let cp = col.a.xyz + ab * t; let dv = g.p - cp; let d = length(dv);
        let rr = col.a.w + rad;
        if (d < rr && d > 1e-5) {
          let nn = dv / d;
          g.p = cp + nn * rr;
          let cv = mix(col.a.xyz - col.pa.xyz, col.b.xyz - col.pb.xyz, t) / max(dt, 1e-3);
          let vn = dot(g.v - cv, nn);
          if (vn < 0.0) { g.v -= nn * vn * 1.25; }
        }
      }
      let c = vec2i(floor(g.p.xz / CS0));
      if (!inWin(c) || g.life <= 0.0) {
        if (inWin(c)) { putDown(g.p.xz, rad); }
        g.life = 0.0; grains[i] = g; return;
      }
      let ci = cidx(c);
      let s = snow[ci];
      let bed = bedAt(g.p.xz).x; let base = hAt(g.p.xz) + bed;
      let surf = base + s.x + f32(atomicLoad(&dep[ci]) + atomicLoad(&lump[ci])) / DEPQ;
      if (g.p.y - rad * 0.7 < surf) {
        // it has run into a wall of snow (the side of a trench, a lump in its way): it stops at the foot of it and lies there
        let pen = surf - (g.p.y - rad * 0.7);
        if (pen > max(-g.v.y, 0.0) * dt * 1.5 + 0.02 + rad && dot(g.v.xz, g.v.xz) > 0.09) {
          putDown(g.p.xz - g.v.xz * dt, rad);
          g.life = 0.0; grains[i] = g;
          return;
        }
        // which way the snow faces here: the land (its normal leans downhill), and what has been done to the snow on it
        let nb = nrmAt(g.p.xz);
        let sx = snow[cidx(c + vec2i(3, 0))].x - snow[cidx(c - vec2i(3, 0))].x;
        let sz = snow[cidx(c + vec2i(0, 3))].x - snow[cidx(c - vec2i(0, 3))].x;
        let nn = normalize(vec3f(nb.x / nb.y - sx / (6.0 * CS0), 1.0, nb.z / nb.y - sz / (6.0 * CS0)));
        // (on the ground it is out of most of the wind)
        g.v -= push * 0.9;
        let vn = dot(g.v, nn);
        let sp = length(g.v);
        // too steep for it to lie on? (0.56 is 29 degrees, 0.72 is 36.) The snow as it is now decides whether it rolls on;
        // the land decides whether it takes more snow with it: only a real slope slides
        let steep = smoothstep(${f1(num('slide0', 0.56))}, ${f1(num('slide1', 0.72))}, length(nn.xz) / nn.y);
        let steepLand = smoothstep(${f1(num('slide0', 0.56))}, ${f1(num('slide1', 0.72))}, length(nb.xz) / nb.y);
        g.p.y = surf + rad * 0.7;
        // a big one that comes down hard breaks in two
        if (sp > 3.4 && rad > 0.011 && u01(h0) < 0.75) {
          g.r = rad * 0.77;
          var o = g;
          o.r = rad * 0.70;
          let j = (vec3f(u01(h1), u01(h2), u01(pcg(h2))) - 0.5) * sp * 0.6;
          o.v = (g.v - nn * vn * 1.3) * 0.5 + j; g.v = (g.v - nn * vn * 1.3) * 0.5 - j * 0.6;
          o.p += nn * 0.01;
          newGrain(o);
          if (u01(pcg(h1)) < 0.5) { var q = g; q.r = -(0.03 + 0.03 * u01(h2)); q.life = 0.7 + 0.8 * u01(h1); q.v = g.v * 0.4 + vec3f(0.0, 0.4, 0.0); newGrain(q); }
          grains[i] = g; atomicAdd(&ctl[2], 1u);
          return;
        }
        let depth = bed + s.x;
        if (steep > 0.0 && sp > 0.25 && g.life > 0.25) {
          // on a steep slope it rolls and slides on, down the slope, rubbing on the snow as it goes, and knocks loose
          // some of the top of the snow it crosses
          var tv = g.v - nn * vn;
          let tl = length(tv);
          tv *= max(tl - ${f1(num('rub', 0.38))} * 9.81 * nn.y * dt, 0.0) / max(tl, 1e-4);
          g.v = tv * (1.0 - 0.9 * dt) + nn * max(-vn, 0.0) * 0.25;
          let slab = ${f1(num('slab', 0.04))};
          let take = ${f1(num('entrain', 0.55))} * steepLand * dt * sat(sp / 2.0) * (1.0 - s.y) * S.f.w * smoothstep(-slab, -slab * 0.4, s.x);
          if (depth > 0.06 && u01(h1) < take) {
            let rad2 = grainSize(u01(h2) * 0.8);
            let vol = 4.18879 * rad2 * rad2 * rad2;
            // (taken thinly from a hand's breadth of snow, so that a slide leaves a smooth scar and not a pit for every grain)
            let k = vol / (CS0 * CS0) * DEPQ / 37.0;
            for (var dz = -3; dz <= 3; dz++) { for (var dx = -3; dx <= 3; dx++) {
              if (dx * dx + dz * dz <= 10) { atomicAdd(&dep[cidx(c + vec2i(dx, dz))], -i32(k)); }
            } }
            markTile(c - vec2i(3)); markTile(c + vec2i(3));
            var o = g; o.r = rad2; o.life = 1.5 + 2.5 * u01(h0);
            o.v = tv * (0.5 + 0.5 * u01(h0)) + (vec3f(u01(h1), u01(h2) + 0.6, u01(h0)) - 0.5) * 0.8;
            o.p += vec3f(u01(h2) - 0.5, 0.0, u01(h1) - 0.5) * 0.06 + nn * 0.01;
            newGrain(o);
            if (u01(pcg(h2)) < 0.35) { var q = o; q.r = -(0.05 + 0.07 * u01(h0)); q.life = 1.2 + 1.8 * u01(h1); q.v = tv * 0.6 + vec3f(0.0, 0.5, 0.0); newGrain(q); }
          }
          grains[i] = g; atomicAdd(&ctl[2], 1u);
          return;
        }
        if (sp < ${f1(num('stick', 1.3))} || u01(h0) < 0.45) {
          putDown(g.p.xz, rad);
          g.life = 0.0; grains[i] = g;
          return;
        }
        // else it bounces once, dully, and rolls
        let tv = g.v - nn * vn;
        g.v = tv * 0.55 + nn * max(-vn, 0.0) * 0.16;
      }
      grains[i] = g;
      atomicAdd(&ctl[2], 1u);
    }
  `;

  // ---- 3. loose snow slumps. Each cell is compared with the eight round it: where one stands higher than
  // the other by more than the snow there can hold, some moves down. Snow that has never been disturbed, or
  // has been packed, holds a wall; loose snow lies at about forty degrees. Worked from a copy, so that what
  // one cell gives is exactly what its neighbour takes.
  const relaxWGSL = /* wgsl */`
    ${G0}
    ${SIMFN}
    // how steep a wall of snow may stand (rise over run): fresh snow holds a nearly upright wall a boot deep,
    // packed snow and crust more; loose snow lies at about forty degrees
    fn firmRepose(pack: f32, crust: f32) -> f32 { return mix(${f1(num('wall', 2.3))}, 12.0, max(pack, crust)); }
    const REPOSE = ${f1(num('repose', 0.82))};
    // a thin ridge: its firm snow stands more than FIN above the snow behind it, which lies in a furrow at least FURROW deep (m);
    // FINREP: how steep what is left of it may lie
    const FIN = ${f1(num('fin', 0.02))}; const FURROW = ${f1(num('furrow', 0.06))}; const FINREP = ${f1(num('finrep', 0.45))};
    // a cell as the slumping sees it: with what has come down on it since it was last looked at
    struct Cell { h: f32, loose: f32, pack: f32, w: f32 };
    fn cellOf(i: u32, d0: f32) -> Cell {
      let s = snow[i];
      let dq = f32(atomicLoad(&dep[i])) / DEPQ; let lq = f32(atomicLoad(&lump[i])) / DEPQ;
      var c: Cell; c.h = s.x + dq + lq; c.loose = max(s.z + dq, 0.0); c.pack = s.y; c.w = s.w;
      if (dq + lq > 0.0) { c.pack = mixPack(s.y, d0 + s.x, dq + lq); }
      if (dq != 0.0 || lq != 0.0) { c.w = 1.0 + S.f.z; }
      return c;
    }
    @compute @workgroup_size(8, 8) fn cs1(@builtin(global_invocation_id) gid: vec3u) {
      if (gid.x >= u32(R.r.z) || gid.y >= u32(R.r.w)) { return; }
      let c = R.r.xy + vec2i(gid.xy);
      if (!inWin(c)) { return; }
      let i = cidx(c);
      let p = cellP(c);
      let nb = nrmAt(p); let gB = -nb.xz / nb.y;
      let fld = snowField(p);
      let me = cellOf(i, fld.x);
      let crust0 = sat(fld.y);
      var flow = 0.0; var gain = 0.0;
      var offs = array<vec2i, 8>(vec2i(-1, -1), vec2i(0, -1), vec2i(1, -1), vec2i(-1, 0), vec2i(1, 0), vec2i(-1, 1), vec2i(0, 1), vec2i(1, 1));
      for (var k = 0; k < 8; k++) {
        let o = offs[k];
        let g2 = vec2i(gid.xy) + o;
        if (g2.x < 0 || g2.y < 0 || g2.x >= R.r.z || g2.y >= R.r.w) { continue; }
        let cn = c + o;
        if (!inWin(cn)) { continue; }
        let j = cidx(cn);
        let it = cellOf(j, fld.x);
        let dist = length(vec2f(o)) * CS0;
        let diff = me.h - it.h - dot(gB, vec2f(o)) * CS0;         // above zero: this cell stands the higher
        let up = diff > 0.0;
        // the higher of the two decides how steep the snow may stand between them
        var hiC = it; if (up) { hiC = me; }
        // (each pair of cells has its own share of chance, the same seen from either side)
        let lo = min(i, j); let hi = max(i, j);
        let jit = 0.75 + 0.5 * u01(pcg((lo * 2654435761u) ^ pcg(hi)));
        let ad = abs(diff);
        if (ad > dist * FINREP * jit) {
          // what lies loose on the higher cell slides; the firm snow under it goes only if it stands as a wall too steep to hold
          var repL = REPOSE;
          var firm = firmRepose(hiC.pack, crust0 * (1.0 - sat(hiC.w)));
          // a wall stands only with snow behind it. Where the snow a hand's breadth or two behind the higher cell
          // (on the side away from the lower one) lies in a furrow too, and well below it, the higher cell is the
          // top of a thin ridge (what is left standing between the furrows of two legs). That falls in, loose and
          // firm alike, and lies flatter than snow that was merely heaped up; trodden snow holds better
          if (me.w > 0.0 || it.w > 0.0) {
            var hc = cn; var od = o;
            if (up) { hc = c; od = -o; }
            let b1 = hc + od * 8; let b2 = hc + od * 16;
            if (inWin(b1) && inWin(b2)) {
              let behind = min(snow[cidx(b1)].x, snow[cidx(b2)].x);
              if (behind < hiC.h - FIN && behind < -FURROW) { let fr = FINREP * (1.0 + 2.5 * hiC.pack); repL = min(repL, fr); firm = min(firm, fr); }
            }
          }
          let qL = min(max(ad - dist * repL * jit, 0.0) * 0.10, hiC.loose * 0.125);
          let qF = min(max(ad - dist * firm * jit, 0.0) * 0.10, max(fld.x + hiC.h, 0.0) * 0.125);
          let q = max(qL, qF);
          if (up) { flow += q; } else { gain += q; }
        }
      }
      var s = vec4f(me.h - flow + gain, me.pack, max(me.loose - flow, 0.0) + gain, me.w);
      if (gain > 0.0) { s.y = mixPack(me.pack, fld.x + me.h, gain); s.w = 1.0 + S.f.z; }
      scratch[sidx(c)] = s;
    }
    @compute @workgroup_size(8, 8) fn cs2(@builtin(global_invocation_id) gid: vec3u) {
      if (gid.x >= u32(R.r.z) || gid.y >= u32(R.r.w)) { return; }
      let c = R.r.xy + vec2i(gid.xy);
      if (!inWin(c)) { return; }
      let i = cidx(c);
      snow[i] = scratch[sidx(c)];
      atomicStore(&dep[i], 0); atomicStore(&lump[i], 0);
    }
  `;

  // ---- 4. to the pictures. Whatever has come down on a cell since it was last looked at is added to it; snowfall
  // since it was last touched is made part of it; and it is written where the drawing passes read it.
  const storeWGSL = /* wgsl */`
    ${G0}
    ${SIMFN}
    ${FILLFN}
    @group(2) @binding(0) var srcTex: texture_2d<f32>;
    @group(2) @binding(1) var dstTex: texture_storage_2d<rgba16float, write>;
    @compute @workgroup_size(8, 8) fn csStore(@builtin(global_invocation_id) gid: vec3u) {
      if (gid.x >= u32(R.r.z) || gid.y >= u32(R.r.w)) { return; }
      let c = R.r.xy + vec2i(gid.xy);
      if (!inWin(c)) { return; }
      let i = cidx(c);
      var s = snow[i];
      let dq = atomicExchange(&dep[i], 0); let lq = atomicExchange(&lump[i], 0);
      var changed = false;
      if (dq != 0 || lq != 0) {
        let d = f32(dq) / DEPQ; let l = f32(lq) / DEPQ;
        s.y = mixPack(s.y, bedAt(cellP(c)).x + s.x, d + l);
        s.x += d + l;
        s.z = max(s.z + d, 0.0);
        s.w = 1.0 + S.f.z; changed = true;
      }
      if (s.w > 0.0 && S.f.z > max(s.w - 1.0, 0.0) + 0.002) {
        s = fillSnow(s, S.f.z); s.w = 1.0 + S.f.z;
        if (abs(s.x) < 0.0005 && s.y < 0.01 && s.z < 0.0005) { s = vec4f(0.0); }
        changed = true;
      }
      // (never below the ground)
      let low = -bedAt(cellP(c)).x;
      if (s.x < low) { s.x = low; changed = true; }
      if (s.z > s.x - low) { s.z = max(s.x - low, 0.0); changed = true; }
      if (changed) { snow[i] = s; }
      textureStore(dstTex, vec2i(c.x & ${SN - 1}, c.y & ${SN - 1}), s);
    }
    @compute @workgroup_size(64) fn csClear(@builtin(global_invocation_id) gid: vec3u) { if (gid.x < ${FN * FN}u) { atomicStore(&flags[gid.x], 0u); } }
    // the next scale up: each cell the mean of the four under it (R.q.x, R.q.y: how many cells across the source and the destination pictures are, less one)
    @compute @workgroup_size(8, 8) fn csHalve(@builtin(global_invocation_id) gid: vec3u) {
      if (gid.x >= u32(R.r.z) || gid.y >= u32(R.r.w)) { return; }
      let c = R.r.xy + vec2i(gid.xy);
      let a = textureLoad(srcTex, (c * 2) & vec2i(R.q.x), 0);
      let b = textureLoad(srcTex, (c * 2 + vec2i(1, 0)) & vec2i(R.q.x), 0);
      let d = textureLoad(srcTex, (c * 2 + vec2i(0, 1)) & vec2i(R.q.x), 0);
      let e = textureLoad(srcTex, (c * 2 + vec2i(1, 1)) & vec2i(R.q.x), 0);
      var o = (a + b + d + e) * 0.25;
      o.w = max(max(a.w, b.w), max(d.w, e.w));
      textureStore(dstTex, c & vec2i(R.q.y), o);
    }
    // cells that have just come inside a scale's window as it follows the walker: what the next coarser scale
    // remembers of the place (R.q.x: 1 if there is a coarser scale; R.q.y: 1 for the finest scale, which also lives in the buffer)
    @compute @workgroup_size(8, 8) fn csInit(@builtin(global_invocation_id) gid: vec3u) {
      if (gid.x >= u32(R.r.z) || gid.y >= u32(R.r.w)) { return; }
      let c = R.r.xy + vec2i(gid.xy);
      var o = vec4f(0.0);
      if (R.q.x == 1) {
        let g = (vec2f(c) + 0.5) * 0.25 - 0.5;
        let fl = floor(g); let f = g - fl; let i0 = vec2i(fl); let m = vec2i(${SN - 1});
        let a = textureLoad(srcTex, i0 & m, 0); let b = textureLoad(srcTex, (i0 + vec2i(1, 0)) & m, 0);
        let d = textureLoad(srcTex, (i0 + vec2i(0, 1)) & m, 0); let e = textureLoad(srcTex, (i0 + vec2i(1, 1)) & m, 0);
        o = mix(mix(a, b, f.x), mix(d, e, f.x), f.y);
        o.w = max(max(a.w, b.w), max(d.w, e.w));
        if (abs(o.x) < 0.0004 && o.y < 0.004 && o.z < 0.0004) { o = vec4f(0.0); }
      }
      if (R.q.y == 1) { let i = cidx(c); snow[i] = o; atomicStore(&dep[i], 0); atomicStore(&lump[i], 0); }
      textureStore(dstTex, c & vec2i(${SN - 1}), o);
    }
  `;
    const later = [], made = {};
    const compute = (key, code, label, entryPoint, layout) => later.push(device.createComputePipelineAsync({ label, layout, compute: { module: shader(code, label), entryPoint } }).then((p) => { made[key] = p; }));
    const render = (key, d) => later.push(renderPipe({ ...d, later: true }).then((p) => { made[key] = p; }));
    const laySim = mkLayout(L0, LSim), laySimTex = mkLayout(L0, LSim, LTex);
    compute('stamp', stampWGSL, 'snow-stamp', 'cs', laySim); compute('grain', grainWGSL, 'snow-grains', 'cs', laySim);
    compute('relax1', relaxWGSL, 'snow-relax', 'cs1', laySim); compute('relax2', relaxWGSL, 'snow-relax2', 'cs2', laySim);
    compute('store', storeWGSL, 'snow-store', 'csStore', laySimTex); compute('halve', storeWGSL, 'snow-halve', 'csHalve', laySimTex);
    compute('init', storeWGSL, 'snow-init', 'csInit', laySimTex); compute('clear', storeWGSL, 'snow-clear', 'csClear', laySimTex);

    // ---- what the snow's drawing passes may look at (fewer pictures than the meadow's own passes, so that the map fits in)
    const LSnow = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: SS.VERTEX | SS.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 1, visibility: SS.VERTEX | SS.FRAGMENT, texture: { sampleType: 'depth' } }, { binding: 2, visibility: SS.VERTEX | SS.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: SS.VERTEX | SS.FRAGMENT, sampler: { type: 'comparison' } }, { binding: 4, visibility: SS.VERTEX | SS.FRAGMENT, texture: { sampleType: 'float' } },
    ] });
    const bgSnow = bgOf(LSnow, [snowTex.createView({ dimension: '2d-array' }), shadowView, shadowNearView, sampCmp, sunVisView]);
    const SCENE = /* wgsl */`
      ${MICRO}
      @group(1) @binding(0) var snowTex: texture_2d_array<f32>;
      @group(1) @binding(1) var shadowTex: texture_depth_2d;
      @group(1) @binding(2) var shadowNearTex: texture_depth_2d;
      @group(1) @binding(3) var sampCmp: sampler_comparison;
      @group(1) @binding(4) var sunVisTex: texture_2d<f32>;
      ${SHADEFN}
    // ---- the snow map. x: how far the surface stands above (or below) where it lay; y: how hard it is packed 0..1;
    // z: how thick the loose snow lying on it is (m); w: above zero if it has been touched (1 + the metres of snow that had fallen by then)
    fn snowC(L: i32) -> vec4f { if (L == 0) { return U.snowC0; } if (L == 1) { return U.snowC1; } if (L == 2) { return U.snowC2; } return U.snowC3; }
    // the finest scale that holds a place (0, 2, 4, 6; 8: none does), eased from one to the next towards each one's edge
    fn snowLodMin(p: vec2f) -> f32 {
      var l = 0.0;
      for (var L = 0; L < ${SLV}; L++) { let c = snowC(L); let e = max(abs(p.x - c.x), abs(p.y - c.y)) / c.z; l += 2.0 * smoothstep(0.80, 0.94, e); }
      return l;
    }
    fn snowS(p: vec2f, L: i32, m: f32) -> vec4f { return textureSampleLevel(snowTex, sampRep, p / (SSPAN0 * f32(1u << (2u * u32(L)))), L, m); }
    fn snowAt(p: vec2f, lod0: f32) -> vec4f {
      let lod = max(lod0, snowLodMin(p));
      if (lod >= 7.999) { return vec4f(0.0); }
      let L = i32(floor(lod * 0.5)); let m = lod - 2.0 * f32(L);
      var s: vec4f;
      if (m <= 1.0 || L == ${SLV - 1}) { s = snowS(p, L, min(m, 1.0)); }
      else { s = mix(snowS(p, L, 1.0), snowS(p, L + 1, 0.0), m - 1.0); }
      return s * (1.0 - smoothstep(7.0, 8.0, lod));
    }
    // one reading only, a little coarser than asked: for marches, where a soft answer is wanted anyway
    fn snowNear(p: vec2f, lod0: f32) -> f32 {
      let lod = max(lod0, snowLodMin(p));
      if (lod >= 7.999) { return 0.0; }
      let L = i32(floor(lod * 0.5 + 0.25)); let m = clamp(lod - 2.0 * f32(L), 0.0, 1.0);
      return snowS(p, min(L, ${SLV - 1}), m).x * (1.0 - smoothstep(7.0, 8.0, lod));
    }
    `;
    // ---- its surface. Nested square sheets of triangles round a point between the eye and the walker, each twice as coarse
    // and twice as wide as the last (cells of 1.25 cm at the finest: one corner to a cell of the map). Every sheet is
    // whole, and is pushed down where a finer one lies over it: no gaps to stitch. Towards its edge a sheet takes the
    // shape the next coarser one has, so nothing jumps as the sheets move. A sheet is cut into 64 tiles, and only the
    // tiles in view are drawn. The last one reaches 200 m; beyond, the ground itself is painted white.
  const TG = 512, TT = 64, TLEVELS = 7;
  const terrIdx = (() => {
    const n = TT + 1, a = new Uint32Array(TT * TT * 6); let k = 0;
    for (let z = 0; z < TT; z++) for (let x = 0; x < TT; x++) { const i = z * n + x; a[k++] = i; a[k++] = i + n; a[k++] = i + 1; a[k++] = i + 1; a[k++] = i + n; a[k++] = i + n + 1; }
    const b = device.createBuffer({ size: a.byteLength, usage: BU.INDEX | BU.COPY_DST }); device.queue.writeBuffer(b, 0, a); return b;
  })();
  const TILEMAX = TLEVELS * (TG / TT) * (TG / TT);
  const tileData = new Float32Array(TILEMAX * 4);
  const tileBuf = device.createBuffer({ size: tileData.byteLength, usage: BU.VERTEX | BU.COPY_DST });
  const terrStats = { tiles: 0, minLevel: 0 };
  const SNOWLOOK = /* wgsl */`
    ${FILLFN}
    // a crystal lies somewhere in each small cell of space, facing its own way; it flashes when it throws the sun at the eye
    fn glint(wp: vec3f, N: vec3f, Hv: vec3f, cell: f32) -> f32 {
      let ip = vec3i(floor(wp / cell));
      let h = pcg((u32(ip.x) * 73856093u) ^ pcg((u32(ip.y) * 19349663u) ^ pcg(u32(ip.z) * 83492791u)));
      let h2 = pcg(h); let h3 = pcg(h2);
      let f = normalize(N * 0.75 + (vec3f(u01(h), u01(h2), u01(h3)) - 0.5) * 1.6);
      return pow(sat(dot(f, Hv)), 1100.0);
    }
    fn snowF(p: vec2f, lod: f32) -> vec4f { return fillSnow(snowAt(p, lod), U.snowA.w); }
    struct SnowLit { col: vec3f, N: vec3f, cov: f32 };      // (cov: how much of the place the snow covers)
    // the colour of the snow at wp as the eye sees it (before the air between). fld: what snowField says of the place; gD: how
    // the snow's own depth slopes there
    fn snowLook(wp: vec3f, fld: vec4f, gD: vec2f, lod: f32, foot: f32, jit: f32) -> SnowLit {
      let p = wp.xz;
      let toEye = U.camPos.xyz - wp; let dist = length(toEye); let V = toEye / dist;
      let L = U.sunDir.xyz;
      let e = CS0 * exp2(lod);
      let nb = nrmAt(p);
      let s0 = snowF(p, lod);
      // which way it faces: the land, what the wind has carved, what has been done to it
      let gB = -nb.xz / max(nb.y, 0.05) + gD;
      let mk = microK(fld.x); let m0 = microAt(p, lod) * mk;
      let gM = (vec2f(microAt(p + vec2f(e, 0.0), lod), microAt(p + vec2f(0.0, e), lod)) * mk - m0) / e;
      let gS = vec2f(snowF(p + vec2f(e, 0.0), lod).x - snowF(p - vec2f(e, 0.0), lod).x, snowF(p + vec2f(0.0, e), lod).x - snowF(p - vec2f(0.0, e), lod).x) / (2.0 * e);
      let touched = sat(s0.w);
      var g = gB + gM * (1.0 - 0.7 * touched) + gS;
      let pack = s0.y; let loose = sat(s0.z / 0.012);
      let near = 1.0 - smoothstep(1.2, 2.6, lod);
      // a wall of snow is rough: crumbs and hollows on its face
      let steepK = smoothstep(0.7, 2.2, length(gS)) * (1.0 - smoothstep(2.0, 4.0, lod));
      if (steepK > 0.0) {
        // (the lumps are laid out along the wall and up it, not across the ground, or they would show as upright pleats)
        let ga = round(atan2(gS.y, gS.x) * 3.8197186) * 0.2617994; let gd = vec2f(cos(ga), sin(ga)); let tg = vec2f(-gd.y, gd.x);
        let q = vec2f(dot(p, tg), wp.y * 1.3) / 0.030; let n1 = vnoise(q);
        g += (tg * (vnoise(q + vec2f(0.8, 0.0)) - n1) + gd * (vnoise(q + vec2f(0.0, 0.8)) - n1)) * ${f1(num('wallrough', 3.0))} * steepK;
      }
      // loose snow is lumpy: crumbs smaller than the map can hold
      if (near > 0.0 && loose > 0.02) {
        let q = p / 0.012; let n1 = vnoise(q);
        g += vec2f(vnoise(q + vec2f(0.8, 0.0)) - n1, vnoise(q + vec2f(0.0, 0.8)) - n1) * 2.2 * loose * near;
      }
      // and fresh snow has a grain
      if (near > 0.0) { let q = p / 0.0045; let n1 = hash21(floor(q)); g += (vec2f(hash21(floor(q) + vec2f(1.0, 0.0)), hash21(floor(q) + vec2f(0.0, 1.0))) - n1) * 0.10 * near * (1.0 - 0.6 * pack); }
      let depthNow = fld.x + m0 + s0.x;
      // in a thaw: how full of water the snow is (thin snow soonest), and the pits that leaves in it
      let n1 = nzl(p / 3.7, lod); let n4 = nzl(vec2f(0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y) / 1.37, lod + 1.2);
      let wet = sat(U.snowA.z * (1.35 - 1.6 * smoothstep(0.02, 0.40, depthNow) + 0.9 * (n1.r - 0.4)));
      g += ((n4.rg - 0.5) * 0.09 + (n1.ra - 0.5) * 0.06) * wet * (1.0 - smoothstep(3.5, 5.5, lod));
      let N = normalize(vec3f(-g.x, 1.0, -g.y));
      let bare = 1.0 - smoothstep(0.0, 0.03, depthNow);
      let crust = fld.y * (1.0 - touched) * (1.0 - wet);
      // light
      let sh = shadowAt(wp + N * 0.015) * cloudShade(wp);
      // the snow's own small shadows, and how much snow the light has had to cross to get here
      var occ = 1.0; var thick = 0.0;
      let lxz = length(L.xz);
      let hc1 = snowF(p, lod + 2.6).x; let hc2 = snowF(p, lod + 4.6).x; let hc3 = snowF(p, lod + 6.2).x;
      // (where nothing has touched the snow for a hand's breadth round, a short march is enough: only the wind's ripples throw shadows there)
      let nsteps = select(${SQ.march}, 5, s0.w <= 0.0 && abs(hc1) + abs(hc2) < 0.0002);
      if (U.sunCol.w > 0.01 && lod < 6.5 && lxz > 0.05 && sh > 0.01) {
        let Lh = L.xz / lxz; let tanE = L.y / lxz;
        let y0 = s0.x + m0;
        var t = e * (0.85 + 0.45 * jit); var tp = 0.0;
        for (var k = 0; k < nsteps; k++) {
          let q = p + Lh * t;
          let lk = lod + f32(k) * 0.34;
          let yq = snowNear(q, lk) + microAt(q, lk + 1.0) * mk + dot(gB, Lh) * t;
          let clear = y0 + t * tanE + 0.004 - yq;
          occ = min(occ, sat(0.5 + clear / (t * 0.30 + 0.003)));
          if (clear < 0.0) { thick += t - tp; }
          tp = t; t *= ${SQ.march >= 12 ? '1.45' : '1.6'};
        }
      }
      // hollows: how far below the snow round about
      let cav = max(hc1 - s0.x, 0.0) * ${f1(num('ao1', 20))} + max(hc2 - s0.x, 0.0) * ${f1(num('ao2', 9))} + max(hc3 - s0.x, 0.0) * ${f1(num('ao3', 5))};
      let ao = 1.0 / (1.0 + cav);
      // what it is made of
      var alb = mix(vec3f(0.93, 0.945, 0.96), vec3f(0.78, 0.845, 0.92), pack * 0.85);          // packed snow is greyer and bluer
      alb = mix(alb, vec3f(0.965, 0.97, 0.975), loose * 0.7);
      alb = mix(alb, vec3f(0.60, 0.68, 0.76), wet * 0.55);                                      // (full of water it is grey and glassy)
      alb = mix(alb, vec3f(0.34, 0.33, 0.30), bare * 0.35);                                     // (and thin, it lets the ground show)
      let ndl = dot(N, L);
      let wrap = sat((ndl + 0.28) / 1.28);
      let shade = min(sh, occ);
      // light that has crossed a little snow comes out, bluer the further it went; so a shadow's edge is blue, and a thin rim glows
      var sun = snowSun() * wrap * pow(vec3f(shade), vec3f(1.32, 1.08, 1.0));
      sun += snowSun() * exp(-thick * vec3f(52.0, 30.0, 21.0)) * (1.0 - occ) * sh * 0.42 * step(0.0005, thick) * smoothstep(0.2, -0.1, ndl);
      let skyAmb = snowSky();
      let bounce = (snowSun() * sh * 0.15 * sat(L.y + 0.25) + skyAmb * 0.24) * (1.0 - ao);      // light the walls of a hollow throw into it
      let amb = skyAmb * (0.50 + 0.50 * N.y) * ao * mix(vec3f(0.80, 0.90, 1.0), vec3f(1.0), ao) + bounce;
      var col = alb * (sun + amb + snowLamp(wp, N) * mix(0.55, 1.0, ao));
      // looking towards a low sun the snow shines; a crust and a trodden floor shine more sharply
      let Hv = normalize(L + V);
      let ndh = sat(dot(N, Hv)); let fres = 0.25 + 0.75 * pow(1.0 - sat(dot(V, Hv)), 4.0);
      col += snowSun() * shade * fres * (pow(ndh, 22.0) * 0.16 + pow(ndh, 260.0) * (0.9 * crust + 0.12 * pack + 0.45 * wet));
      // single crystals flash
      if (shade > 0.05 && U.sunCol.w > 0.02) {
        let k = log2(max(foot * 1.5, 0.0009) / 0.0009); let k0 = floor(k);
        let c0 = 0.0009 * exp2(k0);
        let gl = mix(glint(wp, N, Hv, c0), glint(wp, N, Hv, c0 * 2.0), k - k0);
        col += snowSun() * shade * gl * ${f1(num('sparkle', 26))} * (1.0 - 0.7 * pack) * (1.0 - wet) / (1.0 + dist * 0.012);
      }
      // snow the wind is driving over the ground: snakes of it, on the open places
      let lift = U.snowB.y * (0.35 + 0.65 * fld.w);
      if (lift > 0.01 && lod < 9.0) {
        let u = dot(p, WDIR); let v = dot(p, vec2f(-WDIR.y, WDIR.x));
        let au = dot(U.air.xy, WDIR);
        let a = nz(vec2f((u - au * 0.9) / 37.0, v / 6.5)).g; let b = nz(vec2f((u - au * 1.25) / 13.0, v / 2.3 + a * 0.4)).r;
        let c = nz(vec2f((u - au * 0.6) / 140.0, v / 60.0)).b;
        let st = smoothstep(0.50, 0.80, a * 0.6 + b * 0.55 + (lift - 0.5) * 0.5) * smoothstep(0.30, 0.60, c + (lift - 0.5) * 0.6);
        col *= 1.0 - 0.10 * lift * (1.0 - st) * smoothstep(0.2, 0.6, c);                    // (the ground between the streamers is in their thin shade)
        col = mix(col, vec3f(0.95, 0.96, 0.975) * (snowSun() * (0.55 + 0.45 * sat(L.y)) * sh + skyAmb * 1.05), st * 0.72 * lift * (1.0 - bare * 0.5));
      }
      var o: SnowLit; o.col = col; o.N = N;
      // its edge is ragged, thinner than the map can say
      o.cov = smoothstep(0.0, 0.008, depthNow - 0.004 - 0.016 * (n1.b - 0.42) - 0.010 * (nzl(p / 0.61, lod + 2.4).b - 0.5));
      return o;
    }
  `;
  const terrainWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    ${SNOWLOOK}
    struct TV { @builtin(position) pos: vec4f, @location(0) wp: vec3f, @location(1) fld: vec4f, @location(2) gd: vec2f };
    @vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) inst: vec4f) -> TV {
      let lvl = inst.x; let cs = CS0 * exp2(lvl);
      let half = ${f1(TG / 2)} * cs;
      let c = floor(U.clip.xy / (cs * 2.0) + 0.5) * (cs * 2.0);
      let gq = vec2f(f32(vi % ${TT + 1}u), f32(vi / ${TT + 1}u)) + inst.yz * ${f1(TT)};
      let q = c + (gq - ${f1(TG / 2)}) * cs;
      let xz = q + 0.5 * CS0;
      let e = max(abs(q.x - c.x), abs(q.y - c.y)) / half;
      let lod = lvl + smoothstep(0.76, 0.94, e);         // towards its edge a sheet takes the shape the next coarser one has
      let fld = snowField(xz); let e1 = max(cs, 0.08);
      // (towards the last sheet's edge the snow thins out to nothing: from there on the ground itself is painted white)
      let out = 1.0 - smoothstep(0.62, 0.92, length(xz - U.clip.xy) / U.clip.w);
      let deep = (fld.x + microIn(xz, lod, fld.x) + fillSnow(snowAt(xz, lod), U.snowA.w).x) * out;
      var y = hAt(xz) + deep - 0.05 * (1.0 - smoothstep(0.0, 0.006, deep));
      if (lvl > U.clip.z + 0.5) {
        let csf = cs * 0.5;
        let cf = floor(U.clip.xy / (csf * 2.0) + 0.5) * (csf * 2.0);
        let din = half * 0.5 - max(abs(q.x - cf.x), abs(q.y - cf.y));
        if (din > 0.001) { y -= cs * 0.35 + 0.02 + 40.0 * max(din - 1.5 * cs, 0.0); }
      }
      var o: TV; o.wp = vec3f(xz.x, y, xz.y); o.pos = U.viewProj * vec4f(o.wp, 1.0);
      o.fld = fld; o.gd = vec2f(snowField(xz + vec2f(e1, 0.0)).x - fld.x, snowField(xz + vec2f(0.0, e1)).x - fld.x) / e1;
      return o;
    }
    @fragment fn fs(i: TV) -> @location(0) vec4f {
      let p = i.wp.xz; let dx = dpdx(p); let dy = dpdy(p);
      let cl = cabLocal(p); if (abs(cl.x) < ${f1(SEA_X)} && (cl.y < ${f1(CLIFF_Z)} || (cl.y < ${f1(CLIFF_Z + 2.5)} && i.wp.y < ${f1(CAB_Y - 0.8)}))) { discard; }
      let far = length(p - U.clip.xy) / U.clip.w; if (far > 0.92) { discard; }
      let a2 = dot(dx, dx); let b2 = dot(dy, dy);
      let foot = sqrt(sqrt(max(a2, b2) * max(min(a2, b2), 1e-12)));
      let lod = max(log2(foot / CS0) + ${f1(num('lodbias', 0.6))}, 0.0);
      let sl = snowLook(i.wp, i.fld, i.gd, lod, foot, fract(52.9829189 * fract(dot(i.pos.xy, vec2f(0.06711056, 0.00583715)))));
      if (sl.cov < 0.1) { discard; }
      var col = sl.col;
      if (U.misc.x == 7.0) { col = 0.5 + 0.5 * cos(vec3f(0.0, 2.1, 4.2) + lod * 1.2); }
      return vec4f(applyAir(col, i.wp), sl.cov * (1.0 - smoothstep(0.80, 0.92, far)));
    }
  `;
    render('sheet', { label: 'snow', code: terrainWGSL, layout: mkLayout(L0, LSnow), targets: [{ format: HDR, writeMask: 7 }], a2c: true,
      buffers: [{ arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] }] });
  // which tiles of which sheets are in view
  function cullTiles() {
    const eye = camBasis.eye, planes = camBasis.planes;
    const cxz = clipCentre();
    // the finest sheet worth drawing: one whose cells are not smaller than about half a pixel where it lies
    const dEye = Math.hypot(eye[0] - cxz[0], eye[1] - (heightAt(cxz[0], cxz[1]) + 1), eye[2] - cxz[1]);
    const px = Math.max(dEye - TG / 2 * CS0, 0.5) / (H / 2 / camBasis.th);
    const minLevel = clamp(Math.floor(Math.log2(Math.max(px * SQ.tess, CS0) / CS0)), 0, 6);
    let n = 0;
    const nt = TG / TT;
    for (let lvl = minLevel; lvl < TLEVELS; lvl++) {
      const cs = CS0 * Math.pow(2, lvl), c = [Math.floor(cxz[0] / (cs * 2) + 0.5) * cs * 2, Math.floor(cxz[1] / (cs * 2) + 0.5) * cs * 2];
      const csf = cs / 2, cf = [Math.floor(cxz[0] / (csf * 2) + 0.5) * csf * 2, Math.floor(cxz[1] / (csf * 2) + 0.5) * csf * 2];
      const ts = TT * cs, rad = ts * 0.72 + (lvl >= 7 ? ts * 0.6 + 60 : 1.5);
      for (let tz = 0; tz < nt; tz++) for (let tx = 0; tx < nt; tx++) {
        const x0 = c[0] + (tx * TT - TG / 2) * cs, z0 = c[1] + (tz * TT - TG / 2) * cs, mx = x0 + ts / 2, mz = z0 + ts / 2;
        // (a tile wholly under the finer sheet, with room to spare, is never seen)
        if (lvl > minLevel && x0 > cf[0] - TG / 4 * cs + 3 * cs && x0 + ts < cf[0] + TG / 4 * cs - 3 * cs && z0 > cf[1] - TG / 4 * cs + 3 * cs && z0 + ts < cf[1] + TG / 4 * cs - 3 * cs) continue;
        const my = heightAt(mx, mz);
        let vis = true;
        for (const pl of planes) if (pl[0] * mx + pl[1] * my + pl[2] * mz + pl[3] < -rad) { vis = false; break; }
        if (!vis) continue;
        tileData[n * 4] = lvl; tileData[n * 4 + 1] = tx; tileData[n * 4 + 2] = tz; tileData[n * 4 + 3] = 0; n++;
      }
    }
    device.queue.writeBuffer(tileBuf, 0, tileData, 0, Math.max(n, 1) * 4);
    terrStats.tiles = n; terrStats.minLevel = minLevel;
    uset('clip', [cxz[0], cxz[1], minLevel, TG / 2 * CS0 * Math.pow(2, TLEVELS - 1)]);
  }
  // the sheets are centred between the eye and the walker, so that the finest lies where his tracks are seen closest
  function clipCentre() {
    const eye = camBasis.eye;
    let dx = eye[0] - cam.tx, dz = eye[2] - cam.tz; const d = Math.hypot(dx, dz), m = Math.min(d * 0.5, 2.6);
    if (d > 1e-3) { dx *= m / d; dz *= m / d; }
    return [cam.tx + dx, cam.tz + dz];
  }
    // ---- grains, as they are seen: a lumpy ball of snow each, lit as snow; one smaller than a pixel is drawn a pixel wide and
    // that much fainter. Fine snow in the air is drawn after everything else, as soft puffs lit as a cloud is.
  const LGrain = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.VERTEX, buffer: { type: 'read-only-storage' } }] });
  const bgGrain = bgOf(LGrain, [grainBuf]);
  const grainDrawWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    struct Grain { p: vec3f, r: f32, v: vec3f, life: f32 };
    @group(2) @binding(0) var<storage, read> grains: array<Grain>;
    struct GV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) lit: vec3f, @location(2) amb: vec3f, @location(3) k: vec3f };
    @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> GV {
      var o: GV; o.pos = vec4f(0.0, 0.0, -1.0, 1.0); o.uv = vec2f(0.0); o.lit = vec3f(0.0); o.amb = vec3f(0.0); o.k = vec3f(0.0);
      let g = grains[ii];
      if (g.life <= 0.0 || g.r <= 0.0) { return o; }
      let dist = distance(g.p, U.camPos.xyz);
      let size = max(g.r, 0.65 * dist / U.res.z);
      let cq = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
      let wp = g.p + (U.camRight.xyz * cq.x + U.camUp.xyz * cq.y) * size;
      o.pos = U.viewProj * vec4f(wp, 1.0); o.uv = cq;
      let sh = shadowAt(g.p) * cloudShade(g.p);
      // down in a furrow it is in the furrow's shade, as the snow beside it is: less of the sky, and no sun once it is
      // deeper than the sun reaches
      let rel = g.p.y - hAt(g.p.xz) - snowField(g.p.xz).x;
      let below1 = max(snowAt(g.p.xz, 2.6).x - rel, 0.0); let below2 = max(snowAt(g.p.xz, 4.6).x - rel, 0.0);
      let ao = 1.0 / (1.0 + below1 * 20.0 + below2 * 9.0);
      let Ls = U.sunDir.xyz;
      let sunK = 1.0 - smoothstep(0.5, 1.5, below1 / (0.2 * Ls.y / max(length(Ls.xz), 0.05) + 0.01));
      let skyAmb = snowSky();
      o.lit = snowSun() * sh * sunK;
      o.amb = skyAmb * ao * mix(vec3f(0.80, 0.90, 1.0), vec3f(1.0), ao) + (snowSun() * sh * 0.15 * sat(Ls.y + 0.25) + skyAmb * 0.24) * (1.0 - ao);
      o.k = vec3f(u01(pcg(ii * 2654435761u)), min(1.0, (g.r / size) * (g.r / size)) * (1.0 - airAmount(g.p)), 0.0);
      return o;
    }
    @fragment fn fs(i: GV) -> @location(0) vec4f {
      // a lumpy outline
      let ang = atan2(i.uv.y, i.uv.x);
      let rim = 0.80 + 0.20 * sin(ang * 3.0 + i.k.x * 40.0) * sin(ang * 5.0 + i.k.x * 17.0);
      let r2 = dot(i.uv, i.uv) / (rim * rim);
      if (r2 > 1.0) { discard; }
      let nz2 = sqrt(1.0 - r2);
      let N = normalize(U.camRight.xyz * i.uv.x + U.camUp.xyz * i.uv.y - U.camFwd.xyz * nz2);
      let L = U.sunDir.xyz;
      let wrap = sat((dot(N, L) + 0.55) / 1.55);
      let c = vec3f(0.94, 0.95, 0.965) * (i.lit * (0.50 + 0.50 * wrap) + i.amb * (0.85 + 0.20 * N.y));
      return vec4f(c, i.k.y);
    }
    struct PV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) col: vec4f };
    @vertex fn vsPuff(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> PV {
      var o: PV; o.pos = vec4f(0.0, 0.0, -1.0, 1.0); o.uv = vec2f(0.0); o.col = vec4f(0.0);
      let g = grains[ii];
      if (g.life <= 0.0 || g.r >= 0.0) { return o; }
      let size = -g.r;
      let toEye = U.camPos.xyz - g.p; let dist = length(toEye);
      let cq = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
      let wp = g.p + (U.camRight.xyz * cq.x + U.camUp.xyz * cq.y) * size;
      o.pos = U.viewProj * vec4f(wp, 1.0); o.uv = cq;
      let L = U.sunDir.xyz; let V = toEye / max(dist, 1e-3);
      let sh = shadowAt(g.p) * cloudShade(g.p);
      // fine snow in the air is lit as a cloud is: bright all through, brightest towards the light
      let lit = snowSun() * sh * (0.50 + 1.1 * pow(sat(dot(V, -L)), 3.0)) + snowSky() * 0.85 + lampGlow(g.p) * 0.5;
      let a = ${f1(num('puffa', 0.22))} * sat(g.life / 0.6) * pow(0.045 / size, 1.3) * smoothstep(0.25, 0.9, dist) * (1.0 - airAmount(g.p));
      o.col = vec4f(lit * 0.95, 1.0) * min(a, 0.5);
      return o;
    }
    @fragment fn fsPuff(i: PV) -> @location(0) vec4f {
      let r = length(i.uv);
      let a = 1.0 - smoothstep(0.15, 1.0, r);
      return i.col * a * a;
    }
  `;
    const SOFT = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
    render('grains', { label: 'snow-grain-draw', code: grainDrawWGSL, layout: mkLayout(L0, LSnow, LGrain), targets: [{ format: HDR, writeMask: 7 }], topology: 'triangle-strip', a2c: true });
    render('puffs', { label: 'snow-puff-draw', code: grainDrawWGSL, vs: 'vsPuff', fs: 'fsPuff', layout: mkLayout(L0, LSnow, LGrain), targets: [{ format: HDR, blend: SOFT }], topology: 'triangle-strip', depth: 'test' });
    // ---- snow in the air. Falling flakes, and snow the wind drives along the ground: each is where a hash of its number puts
    // it in a box of air round the eye (the meadow's way with seeds and rain), so none of them is stored.
  const airWGSL = /* wgsl */`
    ${G0}
    ${SCENE}
    fn topAt(p: vec2f) -> f32 { return hAt(p) + snowField(p).x; }
    fn dayOnly(c: vec3f) -> vec3f { return c * snowK(); }      // (the light of the sky, as snow.js counts it)
    struct AV { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) col: vec4f };
    @vertex fn vsFlake(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> AV {
      let h0 = pcg(ii * 2246822519u + 101u); let h1 = pcg(h0); let h2 = pcg(h1); let h3 = pcg(h2);
      let r = vec4f(u01(h0), u01(h1), u01(h2), u01(h3));
      var o: AV; o.pos = vec4f(0.0, 0.0, -1.0, 1.0); o.uv = vec2f(0.0); o.col = vec4f(0.0);
      let B = vec3f(20.0, 13.0, 20.0); let t = U.camPos.w;
      let fall = 0.9 + 0.9 * r.w;
      // it falls, goes with the air, and wanders as it comes
      var q = r.xyz * B + vec3f(U.air.x * 0.9, -fall * t, U.air.y * 0.9);
      q.y += 0.6 * sin(U.air.x * 0.05 + r.x * 20.0) * U.snowB.y;
      q += vec3f(sin(t * (0.7 + r.x) + r.y * 40.0), 0.0, cos(t * (0.6 + r.y) + r.x * 40.0)) * (0.10 + 0.16 * r.z);
      let c = U.camPos.xyz;
      let p = c + (fract((q - c) / B + 0.5) - 0.5) * B;
      if (p.y < hAt(p.xz) + 0.01) { return o; }
      let toEye = c - p; let dist = length(toEye);
      let fade = (1.0 - smoothstep(B.x * 0.36, B.x * 0.49, dist)) * smoothstep(0.35, 1.2, dist);
      if (fade <= 0.0) { return o; }
      let sTrue = 0.0030 + 0.0045 * r.z * r.z; let size = max(sTrue, 1.15 * dist / U.res.z);
      let cq = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
      // (drawn as long as it travels in a fortieth of a second: in a gale, a streak)
      let V = toEye / dist;
      let vel = vec3f(U.wind.x * 0.9, -fall, U.wind.y * 0.9) * (0.55 + 0.9 * U.snowB.z);
      let sp = length(vel); let dirv = vel / max(sp, 1e-3);
      let side = normalize(cross(dirv, V));
      let up2 = cross(V, side);
      let wp = p + side * cq.x * size + (up2 * size + dirv * sp * 0.0125) * cq.y;
      o.pos = U.viewProj * vec4f(wp, 1.0); o.uv = cq;
      let L = U.sunDir.xyz;
      let lit = snowSun() * cloudShade(p) * (0.35 + 1.4 * pow(sat(dot(V, -L)), 4.0)) + dayOnly(U.ambCol.rgb) * mix(0.95, 0.42, step(0.62, r.y) * U.wx.x) + lampGlow(p) * 0.6;
      o.col = vec4f(lit, 1.0) * fade * (0.55 + 0.4 * r.x) * clamp((sTrue / size) * (sTrue / size) * 3.0, 0.35, 1.0) * (size / (size + sp * 0.0125 * 0.35));
      return o;
    }
    @vertex fn vsDrift(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> AV {
      let h0 = pcg(ii * 3266489917u + 77u); let h1 = pcg(h0); let h2 = pcg(h1); let h3 = pcg(h2);
      let r = vec4f(u01(h0), u01(h1), u01(h2), u01(h3));
      var o: AV; o.pos = vec4f(0.0, 0.0, -1.0, 1.0); o.uv = vec2f(0.0); o.col = vec4f(0.0);
      let lift = U.snowB.y;
      if (lift <= 0.01 || r.w > lift * 1.1) { return o; }
      let T = 44.0;
      let wl = max(length(U.wind.xy), 0.1); let wd = U.wind.xy / wl;
      // where it left the ground, and how far it has come since
      let c = U.camPos.xyz;
      var a = vec2f(r.x, r.y) * T + U.air.xy * 0.25;
      a = c.xz + (fract((a - c.xz) / T + 0.5) - 0.5) * T;
      let run = 7.0 + 10.0 * r.z;
      // (U.air.w: how far the wind has run in all. Not the time times the wind's speed now: that sent them backwards whenever the wind dropped)
      let s = fract(r.w * 7.0 + U.snowB.w * (0.7 + 0.5 * r.z) / run) * run;
      let xz = a + wd * s + vec2f(-wd.y, wd.x) * sin(s * 0.9 + r.x * 30.0) * 0.25;
      let ya = topAt(a); let yh = topAt(xz);
      // it skims the ground; where the ground falls away under it (the lee of a crest) it sails on, sinking slowly
      let y = max(yh, ya - 0.10 * s) + 0.02 + 0.38 * r.z * r.z * (0.4 + 0.6 * lift) + 0.05 * sin(s * 2.0 + r.y * 20.0) * r.z;
      let fld = snowField(a);
      let p = vec3f(xz.x, y, xz.y);
      let toEye = c - p; let dist = length(toEye);
      let fade = (1.0 - smoothstep(T * 0.33, T * 0.48, dist)) * smoothstep(0.6, 2.5, dist) * sin(s / run * PI);
      if (fade <= 0.0) { return o; }
      let V = toEye / dist;
      let along = normalize(vec3f(wd.x, (topAt(xz + wd * 0.5) - yh) * 2.0, wd.y));
      let side = normalize(cross(along, V));
      let cq = vec2f(f32(vi & 1u) * 2.0 - 1.0, f32((vi >> 1u) & 1u) * 2.0 - 1.0);
      let len = 0.55 + 1.1 * r.x; let wid = max(0.035 + 0.07 * r.y, 1.2 * dist / U.res.z);
      let wp = p + along * cq.y * len + side * cq.x * wid;
      o.pos = U.viewProj * vec4f(wp, 1.0); o.uv = cq;
      let L = U.sunDir.xyz;
      let lit = snowSun() * shadowAt(p) * cloudShade(p) * (0.45 + 1.3 * pow(sat(dot(V, -L)), 3.0)) + dayOnly(U.ambCol.rgb) * 0.8;
      o.col = vec4f(lit, 1.0) * fade * ${f1(num('drifta', 0.16))} * (0.35 + 0.65 * fld.w) * (0.5 + 0.5 * lift);
      return o;
    }
    @fragment fn fs(i: AV) -> @location(0) vec4f {
      let r = length(i.uv);
      return i.col * (1.0 - smoothstep(0.3, 1.0, r));
    }
    @fragment fn fsDrift(i: AV) -> @location(0) vec4f {
      return i.col * (1.0 - i.uv.x * i.uv.x) * (1.0 - i.uv.y * i.uv.y);
    }
  `;
    render('flakes', { label: 'snow-flakes', code: airWGSL, vs: 'vsFlake', layout: mkLayout(L0, LSnow), targets: [{ format: HDR, blend: SOFT }], topology: 'triangle-strip', depth: 'test' });
    render('drift', { label: 'snow-drift', code: airWGSL, vs: 'vsDrift', fs: 'fsDrift', layout: mkLayout(L0, LSnow), targets: [{ format: HDR, blend: SOFT }], topology: 'triangle-strip', depth: 'test' });

    const bad = device.popErrorScope(), full = device.popErrorScope();
    await Promise.all(later);
    const e = (await bad) || (await full); if (e) throw new Error(e.message);
    const { stamp: pStamp, grain: pGrain, relax1: pRelax1, relax2: pRelax2, store: pStore, halve: pHalve, init: pInit, clear: pClear } = made;
  // the shapes the snow gives way to: his soles (flat underneath), his shins and thighs (rods with round ends)
  function gatherColliders() {
    const out = [];
    if (player.on) {
      for (const sd of ['l', 'r']) {
        const f = jointPos('foot_' + sd), b = jointPos('ball_' + sd), k = jointPos('calf_' + sd), t = jointPos('thigh_' + sd);
        let ux = b[0] - f[0], uz = b[2] - f[2]; const l = Math.hypot(ux, uz) || 1; ux /= l; uz /= l;
        out.push({ id: 's' + sd, a: [f[0] - ux * 0.075, f[1] - 0.09, f[2] - uz * 0.075], b: [b[0] + ux * 0.085, b[1] - 0.03, b[2] + uz * 0.085], r: 0.053, kind: 1 });
        // (the shin stops a little above the ankle, so that in shallow snow only the sole leaves its mark)
        const sl = Math.hypot(k[0] - f[0], k[1] - f[1], k[2] - f[2]) || 1, lift = 0.075 / sl;
        out.push({ id: 'c' + sd, a: [f[0] + (k[0] - f[0]) * lift, f[1] + (k[1] - f[1]) * lift, f[2] + (k[2] - f[2]) * lift], b: k, r: 0.062, kind: 0 });
        out.push({ id: 't' + sd, a: k, b: t, r: 0.088, kind: 0 });
      }
    }
    return out.slice(0, NCOL);
  }
  // where each scale's window is (its first cell), and where it was last frame
  const snowWin = { o: SCELL.map(() => [0, 0]), ready: false };
  const winOrigin = (L, x, z) => [Math.round(x / SCELL[L] / 8) * 8 - SN / 2, Math.round(z / SCELL[L] / 8) * 8 - SN / 2];
  const colliders = { now: [], prev: [], n: 0 };
  const snowStats = { made: 0, alive: 0, landed: 0, rects: 0, busy: false, flagBusy: false, far: null, farT: 0 };
  const ctlRead = device.createBuffer({ size: 32, usage: BU.COPY_DST | BU.MAP_READ });
  function stepSnow(enc, dt) {
    let nr = 0;
    const jobs = [];
    const rect = (x, z, w, h, q0 = 0, q1 = 0) => {
      if (nr >= NRECT || w <= 0 || h <= 0) return -1;
      const o = nr * RSTRIDE / 4; rectI[o] = x; rectI[o + 1] = z; rectI[o + 2] = w; rectI[o + 3] = h; rectI[o + 4] = q0; rectI[o + 5] = q1;
      return nr++;
    };
    const job = (pipe, tex, r, w, h) => { if (r >= 0) jobs.push([pipe, tex, r, Math.ceil(w / 8), Math.ceil(h / 8)]); };
    // a patch of the finest scale has changed: copy it to its picture and on up through the coarser scales
    const publish = (x, z, w, h) => {
      job(pStore, bgStore, rect(x, z, w, h), w, h);
      let x0 = x, z0 = z, x1 = x + w, z1 = z + h;
      for (let s = 0; s < 2 * SLV - 1; s++) {
        x0 >>= 1; z0 >>= 1; x1 = (x1 + 1) >> 1; z1 = (z1 + 1) >> 1;
        const srcN = SN >> (s & 1), dstN = SN >> ((s + 1) & 1);
        job(pHalve, bgHalve[s], rect(x0, z0, x1 - x0, z1 - z0, srcN - 1, dstN - 1), x1 - x0, z1 - z0);
      }
    };
    // the windows follow the walker; cells that come into one are given what the next coarser scale remembers
    const cx = player.on ? player.x : cam.tx, cz = player.on ? player.z : cam.tz;
    for (let L = SLV - 1; L >= 0; L--) {
      const o = winOrigin(L, cx, cz), p = snowWin.o[L];
      if (snowWin.wipe) p[0] = o[0] + 9 * SN;      // (all of it has melted: the map starts again, clean)
      if (snowWin.ready && (o[0] !== p[0] || o[1] !== p[1])) {
        const strips = [];
        const dxc = o[0] - p[0], dzc = o[1] - p[1];
        if (Math.abs(dxc) >= SN || Math.abs(dzc) >= SN) strips.push([o[0], o[1], SN, SN]);
        else {
          if (dxc > 0) strips.push([p[0] + SN, o[1], dxc, SN]); else if (dxc < 0) strips.push([o[0], o[1], -dxc, SN]);
          if (dzc > 0) strips.push([o[0], p[1] + SN, SN, dzc]); else if (dzc < 0) strips.push([o[0], o[1], SN, -dzc]);
        }
        for (const [x, z, w, h] of strips) {
          // (in pieces no wider than a pass may be)
          for (let zz = 0; zz < h; zz += 1024) for (let xx = 0; xx < w; xx += 1024) {
            const ww = Math.min(1024, w - xx), hh = Math.min(1024, h - zz);
            job(pInit, bgInit[L], rect(x + xx, z + zz, ww, hh, L < SLV - 1 ? 1 : 0, L === 0 ? 1 : 0), ww, hh);
            const x0 = (x + xx) >> 1, z0 = (z + zz) >> 1, x1 = (x + xx + ww + 1) >> 1, z1 = (z + zz + hh + 1) >> 1;
            job(pHalve, bgHalve[2 * L], rect(x0, z0, x1 - x0, z1 - z0, SN - 1, SN / 2 - 1), x1 - x0, z1 - z0);
          }
        }
      }
      snowWin.o[L] = o;
      uset('snowC' + L, [(o[0] + SN / 2) * SCELL[L], (o[1] + SN / 2) * SCELL[L], SN / 2 * SCELL[L], 0]);
    }
    snowWin.ready = true; if (snowWin.wipe) snowWin.wipe = false;
    // the shapes: the walker's soles and legs
    const cols = gatherColliders();
    simI[0] = snowWin.o[0][0]; simI[1] = snowWin.o[0][1]; simI[2] = frameNo; simI[3] = cols.length;
    simF[4] = dt; simF[5] = simTime; simF[6] = pack.fallen; simF[7] = clamp(1.6 - snowStats.alive / (NG * 0.45), 0, 1);      // (the last: how much room there is for more grains)
    for (let k = 0; k < NCOL; k++) {
      const c = cols[k], o = 8 + k * 16;
      if (!c) { simF.fill(0, o, o + 16); continue; }
      const pc = colliders.prev[k] && colliders.prev[k].id === c.id && Math.hypot(colliders.prev[k].a[0] - c.a[0], colliders.prev[k].a[2] - c.a[2]) < 0.9 ? colliders.prev[k] : c;
      simF.set([c.a[0], c.a[1], c.a[2], c.r, c.b[0], c.b[1], c.b[2], c.kind, pc.a[0], pc.a[1], pc.a[2], 0, pc.b[0], pc.b[1], pc.b[2], c.takes ? 1 : 0], o);
    }
    colliders.prev = cols;
    device.queue.writeBuffer(simUBO, 0, simF);
    device.queue.writeBuffer(ctlBuf, 4, new Uint32Array([0, 0, 0]));
    // the patch worked on, round the walker
    const patches = [];
    const patchAt = (x, z, n) => { const h = n / 2; return [Math.round(x / CS0 / 8) * 8 - h, Math.round(z / CS0 / 8) * 8 - h, n, n]; };
    if (player.on) patches.push(patchAt(player.x, player.z, SQ.box));
    if (dt > 0 && !prof.noSim && (player.on || snowStats.alive > 0)) {      // (nobody about and nothing in the air: nothing to do)
      for (const pt of patches) job(pStamp, null, rect(...pt), pt[2], pt[3]);
      if (!prof.noGrains) jobs.push([pGrain, null, rect(0, 0, 1, 1), Math.ceil(NG / 64), 1]);
      for (let it = 0; it < num('relax', 2); it++) for (const pt of patches) {
        const r = rect(...pt);
        job(pRelax1, null, r, pt[2], pt[3]); job(pRelax2, null, r, pt[2], pt[3]);
      }
      // (and several times more close behind his legs, where what they leave standing between their furrows has
      // to fall in before he is a stride further on)
      if (player.on && !prof.noNear) {
        const pt = patchAt(player.x - Math.sin(player.yaw) * 0.3, player.z - Math.cos(player.yaw) * 0.3, num('nearbox', 96));
        for (let it = 0; it < num('relaxnear', 6); it++) { const r = rect(...pt); job(pRelax1, null, r, pt[2], pt[3]); job(pRelax2, null, r, pt[2], pt[3]); }
      }
      // (a wide patch round the walker is published every frame: grains may land anywhere in it)
      const wide = patchAt(cx, cz, SQ.wide);
      publish(...wide);
      for (const pt of patches.slice(player.on ? 1 : 0)) publish(...pt);
      // and wherever else grains have lately come down (a slide runs far): the part of the map they marked
      if (snowStats.far && frameNo - snowStats.farT < 5) publish(...snowStats.far);
    }
    device.queue.writeBuffer(rectUBO, 0, rectData, 0, Math.max(nr, 1) * RSTRIDE);
    if (jobs.length) {
      const p = enc.beginComputePass();
      p.setBindGroup(0, bg0);
      let lastPipe = null;
      for (const [pipe, tex, r, gx, gy] of jobs) {
        if (pipe !== lastPipe) { p.setPipeline(pipe); lastPipe = pipe; }
        p.setBindGroup(1, bgSim, [r * RSTRIDE]);
        if (tex) p.setBindGroup(2, tex);
        p.dispatchWorkgroups(gx, gy);
      }
      p.end();
    }
    snowStats.rects = nr;
    // every few frames, read back how many grains there are, and which tiles of the map they have landed on
    if (frameNo % 6 === 0 && !snowStats.busy) { enc.copyBufferToBuffer(ctlBuf, 0, ctlRead, 0, 32); snowStats.want = true; }
    if (dt > 0 && frameNo % 3 === 0 && !snowStats.flagBusy) {
      enc.copyBufferToBuffer(flagBuf, 0, flagRead, 0, FN * FN * 4);
      const p = enc.beginComputePass(); p.setBindGroup(0, bg0); p.setBindGroup(1, bgSim, [0]); p.setBindGroup(2, bgStore); p.setPipeline(pClear); p.dispatchWorkgroups(Math.ceil(FN * FN / 64)); p.end();
      snowStats.flagWant = true;
    }
  }
  function afterSubmitSnow() {
    if (!snowStats.want) return;
    snowStats.want = false; snowStats.busy = true;
    ctlRead.mapAsync(GPUMapMode.READ).then(() => {
      const u = new Uint32Array(ctlRead.getMappedRange());
      snowStats.made = u[1]; snowStats.alive = u[2]; snowStats.landed = u[3]; snowStats.head = u[0];
      ctlRead.unmap(); snowStats.busy = false;
    }).catch(() => { snowStats.busy = false; });
  }
  function afterSubmitFlags() {
    if (!snowStats.flagWant) return;
    snowStats.flagWant = false; snowStats.flagBusy = true;
    const o = snowWin.o[0].slice();
    const wc = [Math.round((player.on ? player.x : cam.tx) / CS0), Math.round((player.on ? player.z : cam.tz) / CS0)], wh = SQ.wide / 2 - 8;
    flagRead.mapAsync(GPUMapMode.READ).then(() => {
      const u = new Uint32Array(flagRead.getMappedRange());
      // the marked tiles, as cells of the world: the smallest square round them all
      let x0 = 1e9, z0 = 1e9, x1 = -1e9, z1 = -1e9;
      for (let tz = 0; tz < FN; tz++) for (let tx = 0; tx < FN; tx++) if (u[tz * FN + tx]) {
        const wxc = o[0] + (((tx * FT - o[0]) % SN) + SN) % SN, wzc = o[1] + (((tz * FT - o[1]) % SN) + SN) % SN;
        if (wxc >= wc[0] - wh && wxc + FT <= wc[0] + wh && wzc >= wc[1] - wh && wzc + FT <= wc[1] + wh) continue;      // (inside the patch round the walker, which is published anyway)
        if (wxc < x0) x0 = wxc; if (wzc < z0) z0 = wzc; if (wxc + FT > x1) x1 = wxc + FT; if (wzc + FT > z1) z1 = wzc + FT;
      }
      flagRead.unmap(); snowStats.flagBusy = false;
      if (x1 > x0) { snowStats.far = [x0, z0, Math.min(x1 - x0, SN), Math.min(z1 - z0, SN)]; snowStats.farT = frameNo; }
    }).catch(() => { snowStats.flagBusy = false; });
  }
    bg0 = mkBg0(globalsUBO, landPic.createView({ dimension: '2d-array' }));
    return {
      snowWin, snowStats, terrStats, snowBuf, depBuf, lumpBuf, grainBuf,
      cull: cullTiles,
      step(enc, dt) { if (pack.wipe) { snowWin.wipe = true; pack.wipe = false; } stepSnow(enc, dt); },
      after() { afterSubmitSnow(); afterSubmitFlags(); },
      drawSheet(p) {
        if (prof.noSheet || !terrStats.tiles) return;
        p.setPipeline(made.sheet); p.setBindGroup(1, bgSnow); p.setVertexBuffer(0, tileBuf); p.setIndexBuffer(terrIdx, 'uint32'); p.drawIndexed(TT * TT * 6, terrStats.tiles);
      },
      drawGrains(p) {
        if (prof.noGrainDraw || !(player.on || snowStats.alive > 0)) return;
        p.setPipeline(made.grains); p.setBindGroup(1, bgSnow); p.setBindGroup(2, bgGrain); p.draw(4, NG);
      },
      drawAir(p) {
        p.setBindGroup(1, bgSnow);
        if (!prof.noGrainDraw && (player.on || snowStats.alive > 0)) { p.setPipeline(made.puffs); p.setBindGroup(2, bgGrain); p.draw(4, NG); }
        const nd = prof.noDrift ? 0 : Math.floor(SQ.drift * Math.min(1, pack.lift * 1.2)); if (nd > 0) { p.setPipeline(made.drift); p.draw(4, nd); }
        const nf = prof.noFlakes ? 0 : Math.floor(SQ.flakes * Math.min(1, pack.fall * 1.15)); if (nf > 0) { p.setPipeline(made.flakes); p.draw(4, nf); }
      },
    };
  }

  // ------------------------------------------------------------------ the frame
  function writeGlobals(dt) {
    uset('grass', [cfg.cell, cfg.N, num('gh', 1), num('gw', 0.0115)]);
    uset('lod', [GRASS_R0, num('hi', 9), num('mid', 34), GLEVELS]);
    uset('misc', [debugMode, frameNo, 0, 0]);
    uset('tune', [num('glow', 0.11), num('t1', 0), num('t2', 0), num('t3', 0)]);
    device.queue.writeBuffer(globalsUBO, 0, UF);
  }
  let fps = 60;
  // ------------------------------------------------------------------ sound (2026-11-16)
  // The page had none. Rain is a hiss of noise that follows how hard it rains, with a lower patter under it when it
  // rains hard; the wind is a low rush that follows its speed; thunder is a burst of low noise a second or more after
  // a flash (the further off, the later, the duller and the longer), that comes and goes as it dies. All of it is made
  // here by WebAudio from four seconds of noise: nothing is loaded. A browser will not let a page make sound until it
  // has been clicked or a key pressed, so it starts then. (?sound=0: none; ?vol=0.5)
  const snd = { on: params.get('sound') !== '0', ctx: null, pend: [], prevFlash: 0, thunders: 0 };
  function sndStart() {
    if (!snd.on) return;
    if (snd.ctx) { if (snd.ctx.state === 'suspended' && !document.hidden) snd.ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
    const ctx = snd.ctx = new AC();
    const len = ctx.sampleRate * 4, buf = snd.buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    snd.master = ctx.createGain(); snd.master.gain.value = num('vol', 0.5);
    snd.an = ctx.createAnalyser(); snd.an.fftSize = 2048;      // (only so a test can read how loud it is)
    snd.master.connect(snd.an); snd.master.connect(ctx.destination);
    const loop = (type, freq, q, rate) => {
      const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.playbackRate.value = rate;
      const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
      const g = ctx.createGain(); g.gain.value = 0;
      src.connect(f); f.connect(g); g.connect(snd.master); src.start();
      return { g, f };
    };
    snd.rain = loop('highpass', 1900, 0.4, 1); snd.patter = loop('bandpass', 650, 0.7, 0.83); snd.wind = loop('lowpass', 300, 0.9, 0.61);
  }
  // (far: 0 overhead .. 1 far off)
  function sndThunder(far) {
    const ctx = snd.ctx; if (!ctx || ctx.state !== 'running') return;
    const t0 = ctx.currentTime;
    const src = ctx.createBufferSource(); src.buffer = snd.buf; src.loop = true; src.playbackRate.value = 0.45 + 0.3 * Math.random();
    const f = ctx.createBiquadFilter(); f.type = 'lowpass';
    f.frequency.setValueAtTime(950 - 650 * far, t0); f.frequency.exponentialRampToValueAtTime(70, t0 + 3.5 + 3 * far);
    const g = ctx.createGain(), peak = 1.7 * (1 - 0.6 * far);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(peak, t0 + 0.04 + 0.3 * far);
    let t = t0 + 0.3, a = peak;
    for (let k = 0; k < 6; k++) { a *= 0.45 + 0.4 * Math.random(); t += 0.35 + 0.5 * Math.random(); g.gain.exponentialRampToValueAtTime(Math.max(a, 0.001), t); }
    g.gain.exponentialRampToValueAtTime(0.0001, t + 2.5);
    src.connect(f); f.connect(g); g.connect(snd.master); src.start(t0); src.stop(t + 2.6);
    snd.thunders++;
  }
  function updateSound() {
    // a flash is heard a second or more later (two flashes close together are one clap)
    if (wx.flash > snd.prevFlash + 0.2 && !(snd.pend.length && simTime - snd.pend[snd.pend.length - 1].at0 < 0.6)) {
      const far = Math.random(); snd.pend.push({ at0: simTime, at: simTime + 0.9 + 3.6 * far, far });
    }
    snd.prevFlash = wx.flash;
    while (snd.pend.length && snd.pend[0].at <= simTime) { const e = snd.pend.shift(); if (snd.on && !paused) sndThunder(e.far); }
    if (!snd.ctx) return;
    const tc = snd.ctx.currentTime, on = snd.on && !paused ? 1 : 0, rain = Math.min(1, wx.v[4]);
    snd.rain.g.gain.setTargetAtTime(on * 0.17 * rain, tc, 0.4);
    snd.patter.g.gain.setTargetAtTime(on * 0.22 * rain * rain, tc, 0.4);
    snd.wind.g.gain.setTargetAtTime(on * 0.020 * Math.min(wx.speed, 16) * (0.75 + 0.25 * Math.sin(simTime * 0.7) * wx.gusty), tc, 0.6);
    snd.wind.f.frequency.setTargetAtTime(170 + 24 * wx.speed, tc, 1.0);
  }
  snd.start = sndStart; snd.thunder = sndThunder;
  // (how loud what is playing is, from the analyser: for a test)
  snd.level = () => { if (!snd.an) return 0; const a = new Float32Array(snd.an.fftSize); snd.an.getFloatTimeDomainData(a); let q = 0; for (const v of a) q += v * v; return Math.sqrt(q / a.length); };
  addEventListener('pointerdown', sndStart); addEventListener('keydown', sndStart);
  addEventListener('visibilitychange', () => { if (snd.ctx) { if (document.hidden) snd.ctx.suspend(); else if (snd.on) snd.ctx.resume(); } });

  const prof = {};
  // the legs of whoever is walking: hips, knees, feet and toes on a plain stride, by how far they have come
  let gait = 0;
  function poseWalker(dt) {
    if (!player.on) return;
    const v = player.speed, run = sstep(2, 5, v), amp = 0.36 * sstep(0.05, 1.2, v) * (1 + 0.55 * run);
    gait += v * dt / (1.35 + 1.0 * run) * Math.PI * 2;
    const f = [Math.sin(player.yaw), Math.cos(player.yaw)], r = [f[1], -f[0]];
    const at = (side, fwd, up) => { const x = player.x + r[0] * side + f[0] * fwd, z = player.z + r[1] * side + f[1] * fwd; return [x, player.y + up, z]; };
    for (const [k, sd, ph] of [['_l', -0.10, 0], ['_r', 0.10, Math.PI]]) {
      const c = Math.cos(gait + ph), up = Math.max(0, -Math.sin(gait + ph)) * (0.14 + 0.16 * run) * sstep(0.05, 0.6, v), fw = c * amp;
      const foot = at(sd, fw, 0), g = heightAt(foot[0], foot[2]) + footingAt(foot[0], foot[2]) - player.y;
      LEGS['thigh' + k] = at(sd, 0, 0.92); LEGS['calf' + k] = at(sd, fw * 0.5 + 0.06 + up * 0.7, 0.50 + up * 0.5);
      LEGS['foot' + k] = at(sd, fw - 0.03, 0.09 + g + up); LEGS['ball' + k] = at(sd, fw + 0.13, 0.03 + g + up * 0.7);
      LEGS['clavicle' + k] = at(sd * 0.6, 0, 1.42); LEGS['upperarm' + k] = at(sd * 1.9, 0, 1.38);
      LEGS['lowerarm' + k] = at(sd * 2.3, -c * amp * 0.35, 1.10); LEGS['hand' + k] = at(sd * 2.4, -c * amp * 0.8 + 0.08, 0.86);
    }
    LEGS.pelvis = at(0, 0, 0.95); LEGS.spine_02 = at(0, 0.02, 1.18); LEGS.spine_03 = at(0, 0.02, 1.30); LEGS.neck_01 = at(0, 0.03, 1.48);
    player.footL = LEGS.ball_l; player.footR = LEGS.ball_r;
  }
  function tick(dt, now) {
    resize();
    frameNo++;
    const sdt = paused ? 0 : dt;
    simTime += sdt;
    updateSky(sdt); stepPack(sdt);
    poseWalker(sdt);
    updateCamera(sdt);
    const lying = snow && pack.a > 0;      // (the snow is worked on and drawn only while some lies)
    if (lying) snow.cull(); else uset('clip', [0, 0, 0, 0]);
    updateShadowMatrices();
    uset('player', [player.x, player.y, player.z, player.on ? 1 : 0]); uset('playerV', [player.vx, player.vy, player.vz, player.speed]);
    const enc = device.createCommandEncoder();
    updatePano(enc, dt);
    updateWind(enc, sdt);
    updateTrample(enc, sdt);
    updateRipples(enc, sdt);
    stepWater(enc, sdt);
    if (lying) snow.step(enc, sdt);
    if (sdt > 0) gridK = 1 - gridK;                 // the grids just written are now the ones to read
    writeGlobals(sdt);
    if (frameNo % 20 === 1) sortBroad();
    updateSunVis(enc);
    encodeShadows(enc);
    if (!prof.noGrass) encodeGrassGen(enc);
    {
      const p = enc.beginRenderPass({
        colorAttachments: [{ view: T.v.sceneMS, resolveTarget: T.v.hdr, loadOp: 'clear', storeOp: 'discard', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: T.v.depthMS, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
      });
      p.setBindGroup(0, bg0); if (lying) snow.drawSheet(p); p.setBindGroup(1, bgScene[gridK]);
      p.setPipeline(pTerrain); p.setIndexBuffer(terrIdx, 'uint32'); p.drawIndexed(TG * TG * 6, TLEVELS);
      drawTrees(p, false);
      drawFigure(p, false);
      if (!prof.noGrass) drawGrass(p);
      if (lying) { snow.drawGrains(p); p.setBindGroup(1, bgScene[gridK]); }
      p.setPipeline(pSky); p.draw(3);
      drawWater(p);
      drawLake(p);
      { const nm = prof.noMotes ? 0 : Math.floor(NMOTE * (1 - (wx.snow || 0))); if (nm > 0) { p.setPipeline(pMote); p.draw(4, nm); } }
      // (leaves: a few in a calm, all of them in a gale)
      { const nl = prof.noLeaves ? 0 : Math.floor(NLEAF * (1 - (wx.snow || 0)) * clamp(0.10 + 0.90 * Math.pow(wx.speed / 10, 1.6), 0.08, 1)); if (nl > 0) { p.setPipeline(pLeafFly); p.draw(4, nl); }
        if (!prof.noLeaves && NLIE > 0) { p.setPipeline(pLeafFly); p.draw(4, NLIE, 0, NLEAF); } }
      if (lamp.k > 0.01 && player.on) { p.setPipeline(pLampHalo); p.draw(4); }
      { const nr = prof.noRain ? 0 : Math.floor(NRAIN * Math.min(1, wx.v[4])); if (nr > 0) { p.setPipeline(pRain); p.draw(4, nr); } }
      if (lying) snow.drawAir(p);
      p.end();
    }
    drawWaterPost(enc);
    encodeBloom(enc);
    {
      const p = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
      p.setViewport(0, 0, W, H, 0, 1); p.setScissorRect(0, 0, W, H); p.setPipeline(pPost); p.setBindGroup(0, T.bgPost); p.draw(3);
      p.setViewport(0, H, W, H, 0, 1); p.setScissorRect(0, H, W, H); p.setPipeline(pDepthOut); p.setBindGroup(0, T.bgDepth); p.draw(3); p.end();
    }
    device.queue.submit([enc.finish()]);
    afterSubmitGrass(); if (lying) snow.after();
  }
  let last = performance.now(), manual = false;
  function frame(now) {
    const dtReal = Math.min(0.05, (now - last) / 1000); last = now;
    if (!manual) { fps = 0.95 * fps + 0.05 / Math.max(dtReal, 1e-4); tick(dtReal, now); }
    requestAnimationFrame(frame);
  }
  function drawHud() {
    const hh = Math.floor(sky.tod), mm = Math.floor((sky.tod - hh) * 60);
    hud.innerHTML = `<span><b>${fps.toFixed(0)}</b> frames a second</span><span class="extra">${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} · wind ${wx.speed.toFixed(1)} m/s</span><span class="extra">${((grassStats.hi + grassStats.mid + grassStats.lo) / 1000).toFixed(0)} thousand blades · ${(grassStats.flowers / 1000).toFixed(1)} thousand flowers</span>`;
    const hint = $('hint');
    if (hint) {
      const want = tour.on ? 'tour' : 'walk';
      if (hint.dataset.mode !== want) {
        hint.dataset.mode = want;
        hint.innerHTML = tour.on ? 'He is walking by himself. Press <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> to take over, or drag to look round · <kbd>G</kbd> sends a gust · <kbd>1</kbd> to <kbd>6</kbd> set the hour'
          : '<kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> walk · <kbd>Shift</kbd> sprint · <kbd>Alt</kbd> stroll · <kbd>Space</kbd> jump · drag to look · scroll to zoom · <kbd>G</kbd> gust · <kbd>L</kbd> lantern · <kbd>T</kbd> tour · <kbd>F</kbd> full window';
      }
    }
    if ($('tod') && document.activeElement !== $('tod')) { $('tod').value = sky.tod; $('todLabel').textContent = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`; }
  }

  // ------------------------------------------------------------------ looking around
  let dragging = false, lastX = 0, lastY = 0;
  canvas.addEventListener('pointerdown', (e) => { dragging = true; lastX = e.clientX; lastY = e.clientY; canvas.setPointerCapture(e.pointerId); canvas.focus(); });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (tour.on) setTour(false);
    cam.yaw += (e.clientX - lastX) * 0.005; cam.pitch += (e.clientY - lastY) * 0.004; lastX = e.clientX; lastY = e.clientY;
  });
  canvas.addEventListener('pointerup', () => { dragging = false; });
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); if (tour.on) setTour(false); cam.dist *= Math.exp(e.deltaY * 0.0012); }, { passive: false });
  if ($('tod')) $('tod').oninput = (e) => { sky.tod = +e.target.value; };
  if ($('daycycle')) { $('daycycle').checked = sky.cycle; $('daycycle').onchange = (e) => { sky.cycle = e.target.checked; }; }
  if ($('sound')) { $('sound').checked = snd.on; $('sound').onchange = (e) => { snd.on = e.target.checked; if (snd.on) sndStart(); else if (snd.ctx) snd.ctx.suspend(); }; }
  if ($('weather')) { $('weather').value = wx.name; $('weather').onchange = (e) => { setWeather(e.target.value); }; }
  if ($('windSel')) { $('windSel').value = wx.windName; $('windSel').onchange = (e) => { wx.windName = e.target.value; }; }
  if ($('gust')) $('gust').onclick = () => spawnGust(true);
  if ($('lamp')) $('lamp').onclick = () => toggleLamp();
  if ($('play')) $('play').onclick = () => { paused = !paused; $('play').textContent = paused ? 'Play' : 'Pause'; };
  if ($('full')) $('full').onclick = () => { document.body.classList.toggle('full'); };
  const setView = (dist, pitch) => { setTour(false); cam.dist = dist; cam.pitch = pitch; };
  if ($('view1')) $('view1').onclick = () => setView(5.5, 0.07);
  if ($('view2')) $('view2').onclick = () => setView(75, 0.95);
  // "To the lake" (and ?lake=1): stands him shin deep on the open beach, where the real water wakes round his feet,
  // with the low camera turned along the shore
  function toLake() {
    setTour(false);
    if (liquid) { liquid.goto(0.25, Math.PI); liquid.face('along'); }
    else { player.x = 224.95; player.z = 101.37; player.vx = player.vz = 0; player.y = heightAt(player.x, player.z); }
    setView(5.5, 0.07);
  }
  if ($('lake')) $('lake').onclick = toLake;
  addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) return;
    if (e.code === 'KeyG') spawnGust(true);
    if (e.code === 'KeyF') document.body.classList.toggle('full');
    if (e.code === 'KeyT') setTour(!tour.on);
    if (e.code === 'KeyL') toggleLamp();
    const hours = { Digit1: 9.5, Digit2: 13, Digit3: 15.1, Digit4: 17.35, Digit5: 18.1, Digit6: 23 };
    if (hours[e.code] !== undefined) sky.tod = hours[e.code];
  });
  if (params.get('full') === '1') document.body.classList.add('full');

  // ------------------------------------------------------------------ what the cabin world is given
  const D3 = (e, i) => [CAB_X[0] * e[i] + CAB_Z[0] * e[i + 2], e[i + 1], CAB_X[1] * e[i] + CAB_Z[1] * e[i + 2]];      // (a direction, turned from its axes to ours)
  sky.cycle = false; tour.on = false; player.on = false; prof.noFlash = true;
  // the colour the picture has at the end of all its passes, for a light of c (the shaders' own sums, done here)
  function shown(c) {
    c = c.map((q) => q * UF[UOFF.ambCol + 3] * 0.92);
    const x = Math.min(...c), off = x < 0.08 ? x - 6.25 * x * x : 0.04; c = c.map((q) => q - off);
    const pk = Math.max(...c);
    if (pk >= 0.76) { const np = 1 - 0.24 * 0.24 / (pk + 0.24 - 0.76), g = 1 - 1 / (0.15 * (pk - np) + 1); c = c.map((q) => lerp(q * np / pk, np, g)); }
    c = c.map((q) => { q = Math.pow(Math.max(q, 0), 1 / 2.2); return lerp(q, q * q * (3 - 2 * q), 0.42); });
    const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; return c.map((q) => clamp(lerp(l, q, 1.1), 0, 1));
  }
  const at3 = (n) => [UF[UOFF[n]], UF[UOFF[n] + 1], UF[UOFF[n] + 2]];
  // the sky in the direction d, without its clouds (the shaders' skyBase)
  function skyLight(d) {
    const zen = at3('skyZen'), hor0 = at3('skyHor'), glow = at3('skyGlow'), gk = UF[UOFF.skyGlow + 3], y = clamp(d[1], 0, 1), hl = Math.hypot(d[0], d[2]) || 1, sl = Math.hypot(sun[0], sun[2]) || 1;
    const sa = Math.max((d[0] * sun[0] + d[2] * sun[2]) / hl / sl, 0), sd = Math.max(v3.dot(d, sun), 0), kz = Math.pow(y, 0.42), kg = gk * (0.38 * Math.pow(sd, 28) + 0.10 * Math.pow(sd, 5) + 0.40 * Math.pow(sa, 6) * Math.exp(-y * 9));
    const air = clamp(pack.fall * 1.6, 0, 1) * (1 - 0.62 * Math.exp(-UF[UOFF.wx + 2] * 420 / Math.max(d[1], 0.02))), am = at3('ambCol'), su = at3('sunCol'), K = snowK();      // (and the snow in the air before it)
    return [0, 1, 2].map((i) => lerp(lerp(lerp(hor0[i], glow[i], gk * Math.pow(sa, 3) * 0.75), zen[i], kz) + glow[i] * kg, (am[i] * 0.84 + su[i] * UF[UOFF.sunCol + 3] * 0.15) * K, air));
  }
  // (the shaders' snowK)
  function snowK() { const c = wx.v[0], n = sky.night; return 0.57 * (1 + 0.85 * c * c * (1 - 0.5 * n)) / (1 + 0.18 * c * (1 - n)); }
  const api = {
    device, canvas, cam, sky, wx, prof, cfg, player, pano, gusts, spawnGust, trees, treeStats, grassStats, errors, liquid, setCasters, casters, DEPTH_MAX,
    get simTime() { return simTime; }, get size() { return [W, H]; }, get gpuBusy() { return busy; },
    // heights and places as the cabin world counts them
    heightAt: (X, Z) => { const [x, z] = fromCab(X, Z); return heightAt(x, z) - CAB_Y; },
    // where someone stands: on the ground, or on the snow a boot has packed; and how much slower it is to walk there (1: not at all)
    standAt: (X, Z) => { const [x, z] = fromCab(X, Z); return heightAt(x, z) + footingAt(x, z) - CAB_Y; },
    paceAt: (X, Z) => 1 - 0.74 * sstep(0.10, 0.56, sinkOf(snowDepthAt(...fromCab(X, Z)))),
    snowAt: (X, Z) => snowDepthAt(...fromCab(X, Z)),
    // the snow: a (0..1) lies at once, melted metres of it gone; the promise is kept when it can be drawn (or could not be made)
    pack, get snow() { return snow; },
    setSnow(a, melted = 0) { pack.a = a; pack.melt = melted; pack.idle = melted > 0 ? 1e3 : 0; pack.wet = melted > 0 ? 1 : 0; pack.wipe = true; stepPack(0); return snowComing || Promise.resolve(); },
    lakeLevel: YW - CAB_Y,
    avoidTrunks: (X, Z) => { const [x, z] = fromCab(X, Z); return toCab(...avoidTrunks(x, z)); },
    // where the light is, as the cabin world counts directions; which (sun or moon) and how strong
    // what lights the valley's snow (the shaders' snowSun, snowSky), for the snow on the roof: shown brings it to the screen's brightness
    snowLight() {
      const c = wx.v[0], K = snowK();
      const sun = v3.scale(at3('sunCol'), UF[UOFF.sunCol + 3] * 1.5 * K), am = at3('ambCol'), ze = at3('skyZen'), ho = at3('skyHor');
      return { sun, sky: [0, 1, 2].map((i) => (am[i] * 0.36 + ze[i] * 0.60 * (1 + 1.2 * c * c) + ho[i] * 0.20) * K), shown: UF[UOFF.ambCol + 3] * 0.92, wet: pack.wet };
    },
    light() { const d = lightDir; return { dir: [d[0] * CAB_X[0] + d[2] * CAB_X[1], d[1], d[0] * CAB_Z[0] + d[2] * CAB_Z[1]], col: at3('sunCol'), k: UF[UOFF.sunCol + 3], night: sky.night, el: sky.el, amb: at3('ambCol'), open: sky.exposure }; },
    // the clear sky's colour on the screen, looking along (X, Y, Z)
    skyShown(X, Y, Z) { return shown(skyLight(v3.norm([CAB_X[0] * X + CAB_Z[0] * Z, Y, CAB_X[1] * X + CAB_Z[1] * Z]))); },
    setWeather(name, now) { setWeather(name); if (now) { pano.phase = 'first'; wx.v = WXS[wx.cur].slice(); wx.wet = wx.v[4] > 0.05 ? 1 : 0; wx.speed = WINDS[wx.windName][0]; wx.gusty = WINDS[wx.windName][1]; } },
    // sets the sky for an hour of the day without drawing (so whoever asks for its colours next gets that hour's)
    at(hour) { sky.tod = ((hour % 24) + 24) % 24; updateSky(0); },
    // the cabin world's lamps: [{ p: [x, y, z], reach, c: [r, g, b], fade, dir: [x, y, z] or null, cone: cos of its half angle }]
    setLights(list) {
      const on = list.filter((l) => Math.max(...l.c) > 0.004).slice(0, 8), out = []; let x0 = 0, z0 = 0, far = 0;
      const ps = on.map((l) => { const [x, z] = fromCab(l.p[0], l.p[2]); x0 += x / on.length; z0 += z / on.length; return [x, l.p[1] + CAB_Y, z]; });
      on.forEach((l, i) => {
        const p = ps[i], d = l.dir ? D3(l.dir, 0) : [0, -1, 0]; far = Math.max(far, Math.hypot(p[0] - x0, p[2] - z0) + l.reach);
        out.push(...p, l.reach, ...l.c, l.fade || 2, ...d, l.dir ? l.cone : -2);
      });
      uset('lightsN', [on.length, x0, z0, far]); if (out.length) uset('lights', out);
    },
    strike(k = 1) { wx.flash = k; wx.flashA = Math.random() * 6.283; },
    // draws one frame into the canvas. v: W, H (the picture's size), m (the camera's matrixWorld), tan (of half its field of view),
    // aspect, focus (what it looks at: x, y, z), walker (null, or x, z of who walks), hour, snowing 0..1
    frame(dt, v) {
      EYE.W = v.W; EYE.H = v.H; EYE.th = v.tan; EYE.aspect = v.aspect;
      const m = v.m, p = D3(m, 12), b = D3(m, 8);
      EYE.s = D3(m, 0); EYE.u = D3(m, 4); EYE.f = [-b[0], -b[1], -b[2]]; EYE.eye = [p[0] + CAB[0], p[1] + CAB_Y, p[2] + CAB[1]];
      const fc = fromCab(v.focus[0], v.focus[2]); cam.tx = fc[0]; cam.ty = v.focus[1] + CAB_Y; cam.tz = fc[1];
      sky.tod = ((v.hour % 24) + 24) % 24; wx.snowing = v.snowing || 0;
      { const jump = Math.abs(((sky.tod - lastHour + 36) % 24) - 12); if (jump > 1) pano.phase = 'first'; lastHour = sky.tod; }      // (the clouds are painted a piece at a time: all at once when the hour jumps)
      if (v.walker) {
        const [x, z] = fromCab(v.walker[0], v.walker[1]), jump = !player.on || Math.hypot(x - player.x, z - player.z) > 0.9;      // (farther than anyone runs in a frame: put there, not walked)
        const k = dt > 0 ? 1 / dt : 0; let vx = jump ? 0 : (x - player.x) * k, vz = jump ? 0 : (z - player.z) * k;
        const e = 1 - Math.exp(-dt * 12); player.vx += (vx - player.vx) * e; player.vz += (vz - player.vz) * e;
        player.on = true; player.x = x; player.z = z; { const g = heightAt(x, z); player.y = g + footingAt(x, z); player.depth = Math.max(0, YW - g); } player.speed = Math.hypot(player.vx, player.vz);
        if (player.speed > 0.3) player.yaw = Math.atan2(player.vx, player.vz);
      } else { player.on = false; player.speed = 0; }
      busy++; tick(dt, performance.now());
      device.queue.onSubmittedWorkDone().then(() => { busy--; });
    },
    destroy() { device.destroy(); },
  };
  let busy = 0, lastHour = 0;
  api.bootMs = Math.round(performance.now() - bootT0);
  return api;
};
