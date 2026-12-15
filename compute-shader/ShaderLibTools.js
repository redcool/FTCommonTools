// ShaderLibTools.js — FTCommonTools/compute-shader 模块化 WGSL Compute + GLSL 300 es 着色器公共函数库与去重拼装器（<= 280L，中层单一真源）。
// 职责：
//   1. 提供模块化可按需拼装的 CS_LIB_WGSL（thread/noise/normal/viewport/culling）与 GLSL300_COMMON_LIB；
//   2. composeShaderSource 支持拓扑去重拼接与 `// [FTShaderLib: <module>]` 源码段标记便于调试定位行号；
//   3. 100% 保留原 GlslWgslCommonSnippets.js / ShaderLibTools.js 全部具名导出，做到零破坏演进。

export const GLSL300_COMMON_IGN_SNIPPET = /* glsl */ `
float ftIgnNoise(vec2 pixelCoord) {
  return fract(52.9829189 * fract(dot(pixelCoord, vec2(0.06711056, 0.00583715))));
}
`;

export const GLSL300_COMMON_OCT_NORMAL_SNIPPET = /* glsl */ `
vec2 ftEncodeOctNormal(vec3 n) {
  vec3 v = n / max(1e-6, abs(n.x) + abs(n.y) + abs(n.z));
  vec2 oct = v.z >= 0.0 ? v.xy : (1.0 - abs(v.yx)) * vec2(v.x >= 0.0 ? 1.0 : -1.0, v.y >= 0.0 ? 1.0 : -1.0);
  return oct * 0.5 + 0.5;
}

vec3 ftDecodeOctNormal(vec2 rg) {
  vec2 f = rg * 2.0 - 1.0;
  vec3 n = vec3(f.x, f.y, 1.0 - abs(f.x) - abs(f.y));
  float t = clamp(-n.z, 0.0, 1.0);
  n.xy += vec2(n.x >= 0.0 ? -t : t, n.y >= 0.0 ? -t : t);
  return normalize(n);
}
`;

export const GLSL300_COMMON_DRS_UV_CLAMP_SNIPPET = /* glsl */ `
vec2 ftClampDrsUvWithBounds(vec2 uv, vec2 halfTexel, vec2 drsUvMax) {
  return clamp(uv, halfTexel, max(halfTexel, drsUvMax - halfTexel));
}
`;

export const GLSL300_COMMON_LUMA_SMOOTHSTEP_SNIPPET = /* glsl */ `
float ftLumaRec709(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float ftSafeSmoothstep(float edge0, float edge1, float x) {
  float t = clamp((x - edge0) / max(1e-5, edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
`;

export const GLSL300_COMMON_LIB = Object.freeze({
  noise: /* glsl */ `${GLSL300_COMMON_IGN_SNIPPET}
float ftHash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
`,
  normal: GLSL300_COMMON_OCT_NORMAL_SNIPPET,
  viewport: /* glsl */ `${GLSL300_COMMON_DRS_UV_CLAMP_SNIPPET}
${GLSL300_COMMON_LUMA_SMOOTHSTEP_SNIPPET}
vec3 ftLinearToSrgb(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
}

vec3 ftSrgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}
`,
});

export const WGSL_COMMON_IGN_SNIPPET = /* wgsl */ `
fn ftIgnNoise(pixelCoord: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(pixelCoord, vec2<f32>(0.06711056, 0.00583715))));
}
`;

export const WGSL_COMMON_OCT_NORMAL_SNIPPET = /* wgsl */ `
fn ftEncodeOctNormal(nIn: vec3<f32>) -> vec2<f32> {
  let v = nIn / max(1e-6, abs(nIn.x) + abs(nIn.y) + abs(nIn.z));
  let sx = select(-1.0, 1.0, v.x >= 0.0);
  let sy = select(-1.0, 1.0, v.y >= 0.0);
  let folded = vec2<f32>((1.0 - abs(v.y)) * sx, (1.0 - abs(v.x)) * sy);
  let oct = select(folded, v.xy, v.z >= 0.0);
  return oct * 0.5 + vec2<f32>(0.5);
}

fn ftDecodeOctNormal(rg: vec2<f32>) -> vec3<f32> {
  let f = rg * 2.0 - vec2<f32>(1.0);
  var n = vec3<f32>(f.x, f.y, 1.0 - abs(f.x) - abs(f.y));
  let t = clamp(-n.z, 0.0, 1.0);
  n.x = n.x + select(t, -t, n.x >= 0.0);
  n.y = n.y + select(t, -t, n.y >= 0.0);
  return normalize(n);
}
`;

export const WGSL_COMMON_DRS_UV_CLAMP_SNIPPET = /* wgsl */ `
fn ftClampDrsUvWithBounds(uv: vec2<f32>, halfTexel: vec2<f32>, drsUvMax: vec2<f32>) -> vec2<f32> {
  return clamp(uv, halfTexel, max(halfTexel, drsUvMax - halfTexel));
}
`;

export const WGSL_COMMON_LUMA_SMOOTHSTEP_SNIPPET = /* wgsl */ `
fn ftLumaRec709(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn ftSafeSmoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
  let t = clamp((x - edge0) / max(1e-5, edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
`;

export const CS_LIB_WGSL = Object.freeze({
  thread: /* wgsl */ `
fn ftIsOutOfBounds1D(idx: u32, count: u32) -> bool {
  return idx >= count;
}

fn ftIsOutOfBounds2D(xy: vec2<u32>, dims: vec2<u32>) -> bool {
  return xy.x >= dims.x || xy.y >= dims.y;
}

fn ftIsOutOfBounds3D(xyz: vec3<u32>, dims: vec3<u32>) -> bool {
  return xyz.x >= dims.x || xyz.y >= dims.y || xyz.z >= dims.z;
}

fn ftFlatIndex2D(xy: vec2<u32>, strideX: u32) -> u32 {
  return xy.y * strideX + xy.x;
}

fn ftPixelCenterUv(xy: vec2<u32>, activeSize: vec2<u32>) -> vec2<f32> {
  return (vec2<f32>(xy) + vec2<f32>(0.5)) / max(vec2<f32>(1.0), vec2<f32>(activeSize));
}
`,
  noise: /* wgsl */ `${WGSL_COMMON_IGN_SNIPPET}
fn ftHash12(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
  p3 = p3 + vec3<f32>(dot(p3, p3.yzx + vec3<f32>(33.33)));
  return fract((p3.x + p3.y) * p3.z);
}

fn ftHashCurl3D(p: vec3<f32>, t: f32) -> vec3<f32> {
  return vec3<f32>(
    sin(p.y * 2.1 + t * 3.1),
    cos(p.z * 2.3 + t * 2.7),
    sin(p.x * 1.9 - t * 2.9)
  );
}
`,
  normal: /* wgsl */ `${WGSL_COMMON_OCT_NORMAL_SNIPPET}
fn ftPackPixelKey10_10_12(srcX: u32, srcY: u32, distQuantized12: u32) -> u32 {
  return ((min(4095u, distQuantized12) << 20u) | ((srcY & 0x3ffu) << 10u) | (srcX & 0x3ffu));
}

fn ftUnpackPixelKeyXY(packedKey: u32) -> vec2<u32> {
  return vec2<u32>(packedKey & 0x3ffu, (packedKey >> 10u) & 0x3ffu);
}
`,
  viewport: /* wgsl */ `${WGSL_COMMON_DRS_UV_CLAMP_SNIPPET}
${WGSL_COMMON_LUMA_SMOOTHSTEP_SNIPPET}
fn ftLinearToSrgb(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2));
}

fn ftSrgbToLinear(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2));
}
`,
  culling: /* wgsl */ `
fn ftAabbOutsideFrustum(minP: vec3<f32>, maxP: vec3<f32>, planes: array<vec4<f32>, 6>) -> bool {
  for (var i: u32 = 0u; i < 6u; i = i + 1u) {
    let p = planes[i];
    let pv = vec3<f32>(
      select(minP.x, maxP.x, p.x >= 0.0),
      select(minP.y, maxP.y, p.y >= 0.0),
      select(minP.z, maxP.z, p.z >= 0.0)
    );
    if (dot(p.xyz, pv) + p.w < 0.0) { return true; }
  }
  return false;
}

fn ftSphereOutsideFrustum(center: vec3<f32>, radius: f32, planes: array<vec4<f32>, 6>) -> bool {
  for (var i: u32 = 0u; i < 6u; i = i + 1u) {
    let pl = planes[i];
    if (dot(pl.xyz, center) + pl.w < -radius) { return true; }
  }
  return false;
}

fn ftBackfaceConeCulled(center: vec3<f32>, radius: f32, coneAxis: vec3<f32>, coneCutoff: f32, cameraPos: vec3<f32>) -> bool {
  if (coneCutoff >= 0.999) { return false; }
  let viewVec = center - cameraPos;
  let dist = length(viewVec);
  return dist > radius + 0.0001 && dot(viewVec / dist, coneAxis) >= coneCutoff + radius / dist;
}
`,
});

export function evaluateIgnNoiseCpu(pixelX, pixelY) {
  const dotVal = Number(pixelX) * 0.06711056 + Number(pixelY) * 0.00583715;
  const inner = dotVal - Math.floor(dotVal);
  const outer = 52.9829189 * inner;
  return outer - Math.floor(outer);
}

export function evaluateLumaRec709Cpu(r, g, b) {
  return 0.2126 * Number(r) + 0.7152 * Number(g) + 0.0722 * Number(b);
}

const MODULE_CANONICAL_ORDER = Object.freeze(['thread', 'noise', 'normal', 'viewport', 'culling']);

export function composeShaderSource({
  target = 'wgsl',
  modules = [],
  sharedStructs = [],
  header = '',
  body = '',
} = {}) {
  const isGlsl = String(target).toLowerCase() === 'glsl300' || String(target).toLowerCase() === 'glsl';
  const lib = isGlsl ? GLSL300_COMMON_LIB : CS_LIB_WGSL;

  const requestedSet = new Set();
  if (Array.isArray(modules)) {
    for (let i = 0; i < modules.length; i += 1) {
      const name = String(modules[i] || '').trim().toLowerCase();
      if (name && Object.prototype.hasOwnProperty.call(lib, name)) requestedSet.add(name);
    }
  }

  const orderedModules = MODULE_CANONICAL_ORDER.filter((m) => requestedSet.has(m));
  const parts = [];

  if (header && String(header).trim()) parts.push(String(header).trimEnd());

  if (Array.isArray(sharedStructs)) {
    const seenStructs = new Set();
    for (let i = 0; i < sharedStructs.length; i += 1) {
      const block = String(sharedStructs[i] || '').trim();
      if (!block || seenStructs.has(block)) continue;
      seenStructs.add(block);
      parts.push(block);
    }
  }

  for (let i = 0; i < orderedModules.length; i += 1) {
    const modName = orderedModules[i];
    parts.push(`// [FTShaderLib: ${modName}]\n${lib[modName].trim()}`);
  }

  if (body && String(body).trim()) {
    parts.push(`// [FTShaderLib: body]\n${String(body).trim()}`);
  }

  return `${parts.join('\n\n')}\n`;
}
