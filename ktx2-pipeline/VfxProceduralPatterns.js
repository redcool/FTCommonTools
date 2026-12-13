// VfxProceduralPatterns.js — 废土 PowerVFX 6 套程序化像素生成纯核心子单元。
// 遵循 SPEC-ENG-KISS-001 规范：零文件系统/子进程依赖、零 DOM 依赖、零反向导入调度器。
// 涵盖：
//   1. generateDissolveRustNoiseRgba  — 256×256 无缝 Perlin-Worley 废土锈蚀消融噪点
//   2. generateSmokeFlipbook4x4Rgba   — 512×512 4×4=16 帧炮口硝烟/废土尘爆 Flipbook
//   3. generateSparkRadialMaskRgba    — 128×128 软核径向高光与 0 伤冷铁跳弹（VFX-DEFLECT-0）柔边遮罩
//   4. generateScanHexRingRgba        — 256×256 奥森扫描（BoxScan）战术六边形脉冲/波纹遮罩
//   5. generateTrailSlashMaskRgba     — 256×256 刀光/弹道拖尾渐变与噪点 Alpha 遮罩（对接 TrailRenderer uTrailMap）
//   6. generateBoxDecalAtlas2x2Rgba   — 512×512 2×2 弹痕/焦痕/油渍/划痕贴花图集

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function smoothstep(edge0, edge1, x) {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * 确定性 2D 整数格点哈希（支持周期取模，保证四边严格无缝平铺）。
 */
function hashPeriodic2D(ix, iy, periodX, periodY, seed) {
  const px = ((ix % periodX) + periodX) % periodX;
  const py = ((iy % periodY) + periodY) % periodY;
  let n = Math.imul(px, 374761393) + Math.imul(py, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/**
 * 周期无缝 2D 平滑值噪声（类 Perlin 插值）。
 */
function periodicValueNoise(u, v, freqX, freqY, seed) {
  const fx = u * freqX;
  const fy = v * freqY;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);

  const v00 = hashPeriodic2D(x0, y0, freqX, freqY, seed);
  const v10 = hashPeriodic2D(x0 + 1, y0, freqX, freqY, seed);
  const v01 = hashPeriodic2D(x0, y0 + 1, freqX, freqY, seed);
  const v11 = hashPeriodic2D(x0 + 1, y0 + 1, freqX, freqY, seed);
  return lerp(lerp(v00, v10, sx), lerp(v01, v11, sx), sy);
}

/**
 * 多倍频周期 FBM（严格四边无缝）。
 */
function periodicFbm(u, v, baseFreq, octaves, seed) {
  let sum = 0;
  let amp = 0.5;
  let ampSum = 0;
  let freq = baseFreq;
  for (let oct = 0; oct < octaves; oct += 1) {
    sum += periodicValueNoise(u, v, freq, freq, seed + oct * 31) * amp;
    ampSum += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return ampSum > 0 ? sum / ampSum : 0;
}

/**
 * 周期无缝 2D Worley 细胞噪声（返回最近特征点归一化距离 [0, 1]）。
 */
function periodicWorley(u, v, cellFreq, seed) {
  const fx = u * cellFreq;
  const fy = v * cellFreq;
  const cx = Math.floor(fx);
  const cy = Math.floor(fy);
  let minDistSq = 999;

  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const gx = cx + dx;
      const gy = cy + dy;
      const jx = hashPeriodic2D(gx, gy, cellFreq, cellFreq, seed + 17);
      const jy = hashPeriodic2D(gx, gy, cellFreq, cellFreq, seed + 53);
      const diffX = fx - (gx + jx);
      const diffY = fy - (gy + jy);
      const distSq = diffX * diffX + diffY * diffY;
      if (distSq < minDistSq) {
        minDistSq = distSq;
      }
    }
  }
  return clamp01(Math.sqrt(minDistSq));
}

/**
 * 1. 生成 256×256 无缝 Perlin-Worley 废土锈蚀消融噪点 RGBA8。
 */
export function generateDissolveRustNoiseRgba(size = 256) {
  const pixelCount = size * size;
  const rRaw = new Float32Array(pixelCount);
  const gRaw = new Float32Array(pixelCount);
  const bRaw = new Float32Array(pixelCount);

  let minR = Infinity;
  let maxR = -Infinity;
  let minG = Infinity;
  let maxG = -Infinity;
  let minB = Infinity;
  let maxB = -Infinity;

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const idx = y * size + x;

      const fbm = periodicFbm(u, v, 4, 5, 101);
      const worleyMacro = 1.0 - periodicWorley(u, v, 6, 203);
      const worleyFine = 1.0 - periodicWorley(u, v, 14, 307);
      const warp = periodicFbm(u + 0.19, v + 0.37, 6, 4, 409);

      const primary = fbm * 0.62 + worleyMacro * 0.28 + worleyFine * 0.10;
      const rustPit = worleyFine * 0.65 + periodicFbm(u, v, 12, 3, 503) * 0.35;

      rRaw[idx] = primary;
      gRaw[idx] = rustPit;
      bRaw[idx] = warp;
      if (primary < minR) minR = primary;
      if (primary > maxR) maxR = primary;
      if (rustPit < minG) minG = rustPit;
      if (rustPit > maxG) maxG = rustPit;
      if (warp < minB) minB = warp;
      if (warp > maxB) maxB = warp;
    }
  }

  const rgba = new Uint8Array(pixelCount * 4);
  const spanR = Math.max(1e-5, maxR - minR);
  const spanG = Math.max(1e-5, maxG - minG);
  const spanB = Math.max(1e-5, maxB - minB);

  for (let i = 0; i < pixelCount; i += 1) {
    const off = i * 4;
    rgba[off] = Math.round(clamp01((rRaw[i] - minR) / spanR) * 255);
    rgba[off + 1] = Math.round(clamp01((gRaw[i] - minG) / spanG) * 255);
    rgba[off + 2] = Math.round(clamp01((bRaw[i] - minB) / spanB) * 255);
    rgba[off + 3] = 255;
  }

  return { width: size, height: size, rgba };
}

/**
 * 2. 生成 512×512（4×4 = 16 帧）炮口硝烟/废土尘爆 Flipbook 序列 RGBA8。
 */
export function generateSmokeFlipbook4x4Rgba(size = 512) {
  const cols = 4;
  const rows = 4;
  const cellSize = size / cols;
  const rgba = new Uint8Array(size * size * 4);

  for (let frame = 0; frame < cols * rows; frame += 1) {
    const col = frame % cols;
    const row = Math.floor(frame / cols);
    const life = frame / (cols * rows - 1);

    const radiusScale = lerp(0.46, 0.84, Math.pow(life, 0.65));
    const overallOpacity = (1.0 - smoothstep(0.62, 1.0, life)) * smoothstep(0.0, 0.08, life + 0.05);
    const dissolveCut = smoothstep(0.42, 0.98, life) * 0.56;
    const swirlAngle = life * 0.85;
    const cosA = Math.cos(swirlAngle);
    const sinA = Math.sin(swirlAngle);

    for (let cy = 0; cy < cellSize; cy += 1) {
      const ny = ((cy + 0.5) / cellSize) * 2 - 1;
      for (let cx = 0; cx < cellSize; cx += 1) {
        const nx = ((cx + 0.5) / cellSize) * 2 - 1;
        const dist = Math.hypot(nx, ny);

        const borderGuard = 1.0 - smoothstep(0.76, 0.92, dist);
        const rx = nx * cosA - ny * sinA;
        const ry = nx * sinA + ny * cosA;

        const u = rx * 0.42 + 0.5 + frame * 0.073;
        const v = ry * 0.42 + 0.5 - life * 0.32;
        const cloudFbm = periodicFbm(u - Math.floor(u), v - Math.floor(v), 4, 4, 601);
        const billowWorley = 1.0 - periodicWorley(u - Math.floor(u), v - Math.floor(v), 5, 709);

        const radialCore = 1.0 - smoothstep(radiusScale * 0.25, radiusScale, dist);
        const rawDensity = radialCore * (0.48 + 0.52 * (cloudFbm * 0.65 + billowWorley * 0.35));
        const eroded = smoothstep(dissolveCut, dissolveCut + 0.36, rawDensity);
        const alpha = clamp01(eroded * borderGuard * overallOpacity * 1.18);

        const topLight = clamp01(-ny * 0.45 + 0.52 + (billowWorley - 0.5) * 0.35);
        const shadeR = lerp(0.24, 0.62, topLight);
        const shadeG = lerp(0.23, 0.58, topLight);
        const shadeB = lerp(0.21, 0.52, topLight);

        const px = col * cellSize + cx;
        const py = row * cellSize + cy;
        const off = (py * size + px) * 4;
        rgba[off] = Math.round(shadeR * 255);
        rgba[off + 1] = Math.round(shadeG * 255);
        rgba[off + 2] = Math.round(shadeB * 255);
        rgba[off + 3] = Math.round(alpha * 255);
      }
    }
  }

  return { width: size, height: size, cols, rows, frameCount: cols * rows, rgba };
}

/**
 * 3. 生成 128×128 软核径向高光与 0 伤冷铁跳弹（VFX-DEFLECT-0）柔边遮罩 RGBA8。
 */
export function generateSparkRadialMaskRgba(size = 128) {
  const rgba = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x += 1) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const r = Math.hypot(nx, ny);
      const edgeMask = 1.0 - smoothstep(0.78, 0.94, r);

      const hotCore = Math.exp(-r * r * 14.0);
      const softHalo = Math.exp(-r * r * 3.6) * 0.62;
      const axisFlareX = Math.exp(-Math.abs(ny) * 14.0) * Math.exp(-r * r * 5.0) * 0.24;
      const axisFlareY = Math.exp(-Math.abs(nx) * 14.0) * Math.exp(-r * r * 5.0) * 0.24;

      const intensity = clamp01((hotCore + softHalo + axisFlareX + axisFlareY) * edgeMask);
      const alpha = clamp01(Math.pow(intensity, 0.85));

      const rCol = clamp01(lerp(0.86, 1.0, hotCore));
      const gCol = clamp01(lerp(0.82, 0.99, hotCore));
      const bCol = clamp01(lerp(0.74, 0.96, hotCore));

      const off = (y * size + x) * 4;
      rgba[off] = Math.round(rCol * 255);
      rgba[off + 1] = Math.round(gCol * 255);
      rgba[off + 2] = Math.round(bCol * 255);
      rgba[off + 3] = Math.round(alpha * 255);
    }
  }

  return { width: size, height: size, rgba };
}

/**
 * 计算点 (px, py) 到正六边形蜂窝网格边缘的精确无锯齿距离。
 */
function hexGridEdgeDistance(px, py) {
  const sX = 1.0;
  const sY = 1.7320508;
  const hX = 0.5;
  const hY = 0.8660254;

  const modPos = (v, m) => ((v % m) + m) % m;
  const ax = modPos(px, sX) - hX;
  const ay = modPos(py, sY) - hY;
  const bx = modPos(px - hX, sX) - hX;
  const by = modPos(py - hY, sY) - hY;

  const gx = (ax * ax + ay * ay) < (bx * bx + by * by) ? ax : bx;
  const gy = (ax * ax + ay * ay) < (bx * bx + by * by) ? ay : by;

  const absX = Math.abs(gx);
  const absY = Math.abs(gy);
  const edgeDist = Math.max(absX * 0.8660254 + absY * 0.5, absY);
  return 0.5 - edgeDist;
}

/**
 * 4. 生成 256×256 奥森扫描（BoxScan）战术六边形脉冲/扫描波纹遮罩 RGBA8。
 */
export function generateScanHexRingRgba(size = 256) {
  const rgba = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x += 1) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const r = Math.hypot(nx, ny);
      const angle = Math.atan2(ny, nx);

      const outerFade = 1.0 - smoothstep(0.84, 0.96, r);
      const hexDist = hexGridEdgeDistance(nx * 6.5, ny * 6.5);
      const hexLine = 1.0 - smoothstep(0.018, 0.055, Math.abs(hexDist));

      const mainRing = Math.exp(-Math.pow((r - 0.78) / 0.048, 2));
      const midRing = Math.exp(-Math.pow((r - 0.52) / 0.026, 2)) * 0.65;
      const innerRing = Math.exp(-Math.pow((r - 0.26) / 0.020, 2)) * 0.45;
      const pulseWave = clamp01(mainRing + midRing + innerRing);

      const sectorPhase = Math.abs(Math.sin(angle * 6.0));
      const tickMask = smoothstep(0.965, 0.995, sectorPhase)
        * smoothstep(0.64, 0.68, r)
        * (1.0 - smoothstep(0.82, 0.86, r));

      const hexMasked = clamp01(hexLine * (0.22 + 0.78 * mainRing + 0.35 * midRing) * outerFade);
      const ringMasked = clamp01((pulseWave + tickMask * 0.55) * outerFade);
      const combined = clamp01(Math.max(ringMasked, hexMasked * 0.85));
      const alpha = clamp01(Math.max(ringMasked * 0.95, hexMasked * 0.72) * outerFade);

      const off = (y * size + x) * 4;
      rgba[off] = Math.round(hexMasked * 255);
      rgba[off + 1] = Math.round(ringMasked * 255);
      rgba[off + 2] = Math.round(combined * 255);
      rgba[off + 3] = Math.round(alpha * 255);
    }
  }

  return { width: size, height: size, rgba };
}

/**
 * 5. 生成 256×256 刀光/弹道拖尾渐变与噪点侵蚀 Alpha 遮罩 RGBA8（对接 TrailRenderer uTrailMap）：
 *    - U 方向：u=0 刀锋/弹头最亮（带前缘微收口防硬切），向 u=1 尾迹平滑衰减并叠加条纹 FBM 撕裂感；
 *    - V 方向：v=0.5 刀脊高光核心，上下边沿（v <= 0.06 或 v >= 0.94）严格归零防拖尾硬边；
 *    - RGB 采用中性冷白→微暖低饱和金属梯度，便于着色器按武器/弹种自由乘色。
 */
export function generateTrailSlashMaskRgba(size = 256) {
  const rgba = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size;
    const across = Math.abs(v - 0.5) * 2.0; // 0 = 中心脊, 1 = 上下边
    const vEdgeGuard = 1.0 - smoothstep(0.76, 0.94, across);
    const coreRidge = Math.pow(clamp01(1.0 - across), 1.85);
    const bladeRim = Math.exp(-Math.pow((across - 0.34) / 0.14, 2)) * 0.42;

    for (let x = 0; x < size; x += 1) {
      const u = (x + 0.5) / size; // 0 = 头部, 1 = 尾部
      const headSoftLead = smoothstep(0.0, 0.045, u);
      const tailFade = Math.pow(1.0 - smoothstep(0.06, 0.96, u), 1.35);

      // 沿 U 方向拉伸的刀风条纹 FBM（在尾部撕裂更明显，头部保持锐利连贯）
      const streakNoise = periodicFbm(u * 0.5, v, 4, 4, 811);
      const fineSpark = periodicFbm(u, v, 8, 3, 919);
      const streakFactor = lerp(0.86 + 0.14 * streakNoise, 0.35 + 0.85 * streakNoise, smoothstep(0.18, 0.88, u));
      const tailErosion = smoothstep(u * 0.55 - 0.12, u * 0.55 + 0.24, streakNoise * 0.78 + fineSpark * 0.22 + (1.0 - u) * 0.45);

      const profile = clamp01((coreRidge * 0.95 + bladeRim * (1.0 - u * 0.45)) * streakFactor);
      const alpha = clamp01(headSoftLead * tailFade * vEdgeGuard * tailErosion * (0.45 + 0.75 * profile));

      const hotHead = (1.0 - smoothstep(0.0, 0.35, u)) * coreRidge;
      const rCol = clamp01(lerp(0.84, 1.0, hotHead));
      const gCol = clamp01(lerp(0.80, 0.98, hotHead));
      const bCol = clamp01(lerp(0.74, 0.95, hotHead));

      const off = (y * size + x) * 4;
      rgba[off] = Math.round(rCol * 255);
      rgba[off + 1] = Math.round(gCol * 255);
      rgba[off + 2] = Math.round(bCol * 255);
      rgba[off + 3] = Math.round(alpha * 255);
    }
  }

  return { width: size, height: size, rgba };
}

/**
 * 6. 生成 512×512（2×2 = 4 格）箱庭/废土地面与装甲战斗贴花图集 RGBA8：
 *    - 格 (0,0)：弹痕/弹孔凹坑与放射状微裂纹；
 *    - 格 (1,0)：炮火爆炸焦痕与低饱和炭黑烟熏；
 *    - 格 (0,1)：机油/液压油暗褐流动油渍；
 *    - 格 (1,1)：三道平行金属利刃/机甲爪痕划伤；
 *    每格四周（max(|nx|,|ny|) >= 0.92）严格 alpha=0，彻底杜绝 Mip 与双线性跨格渗色。
 */
export function generateBoxDecalAtlas2x2Rgba(size = 512) {
  const cols = 2;
  const rows = 2;
  const cellSize = size / cols;
  const rgba = new Uint8Array(size * size * 4);

  for (let cell = 0; cell < 4; cell += 1) {
    const col = cell % cols;
    const row = Math.floor(cell / cols);

    for (let cy = 0; cy < cellSize; cy += 1) {
      const ny = ((cy + 0.5) / cellSize) * 2 - 1;
      for (let cx = 0; cx < cellSize; cx += 1) {
        const nx = ((cx + 0.5) / cellSize) * 2 - 1;
        const r = Math.hypot(nx, ny);
        const angle = Math.atan2(ny, nx);
        const boxBorder = 1.0 - smoothstep(0.78, 0.92, Math.max(Math.abs(nx), Math.abs(ny)));
        const u = (cx + 0.5) / cellSize;
        const v = (cy + 0.5) / cellSize;

        let rCol = 0.12;
        let gCol = 0.11;
        let bCol = 0.10;
        let alpha = 0;

        if (cell === 0) {
          // 格 0：弹痕/弹孔焦环 + 放射裂纹
          const nNoise = periodicFbm(u, v, 6, 4, 1103);
          const craterCore = 1.0 - smoothstep(0.14, 0.30, r + (nNoise - 0.5) * 0.08);
          const scorchRing = (1.0 - smoothstep(0.24, 0.72, r + (nNoise - 0.5) * 0.16)) * 0.78;
          const crackSpoke = Math.pow(Math.abs(Math.sin(angle * 4.5 + nNoise * 2.2)), 14.0)
            * smoothstep(0.18, 0.28, r) * (1.0 - smoothstep(0.50, 0.80, r));
          const rimHighlight = Math.exp(-Math.pow((r - 0.31) / 0.045, 2)) * 0.32;
          alpha = clamp01(Math.max(craterCore, scorchRing * 0.85, crackSpoke * 0.9) * boxBorder);
          const tone = clamp01(0.08 + rimHighlight * (1.0 - craterCore * 0.7) + (1.0 - craterCore) * 0.14);
          rCol = tone * 1.06;
          gCol = tone * 0.98;
          bCol = tone * 0.90;
        } else if (cell === 1) {
          // 格 1：爆炸焦痕/烟熏灼斑
          const fbm = periodicFbm(u, v, 5, 5, 1201);
          const worley = 1.0 - periodicWorley(u, v, 8, 1307);
          const distortedR = r + (fbm - 0.5) * 0.36;
          const blastCore = 1.0 - smoothstep(0.16, 0.64, distortedR);
          const sootHalo = (1.0 - smoothstep(0.40, 0.88, distortedR)) * (0.45 + 0.55 * worley);
          alpha = clamp01(Math.max(blastCore * 0.95, sootHalo * 0.72) * boxBorder);
          const emberTint = Math.exp(-Math.pow((distortedR - 0.34) / 0.12, 2)) * 0.16;
          rCol = clamp01(0.07 + emberTint * 1.4 + fbm * 0.08);
          gCol = clamp01(0.06 + emberTint * 0.6 + fbm * 0.07);
          bCol = clamp01(0.06 + fbm * 0.06);
        } else if (cell === 2) {
          // 格 2：机油/液压油暗褐油渍
          const fbm = periodicFbm(u, v, 4, 4, 1409);
          const blotch = 1.0 - periodicWorley(u, v, 4, 1511);
          const puddleField = (1.0 - smoothstep(0.28, 0.78, r + (fbm - 0.5) * 0.42)) * (0.62 + 0.38 * blotch);
          const puddleMask = smoothstep(0.26, 0.42, puddleField);
          const sheen = smoothstep(0.55, 0.85, fbm * 0.6 + blotch * 0.4) * 0.14;
          alpha = clamp01(puddleMask * 0.88 * boxBorder);
          rCol = 0.08 + sheen * 0.85;
          gCol = 0.07 + sheen * 0.78;
          bCol = 0.06 + sheen * 1.15;
        } else {
          // 格 3：三道平行斜向重金属划痕/爪痕
          const rotX = nx * 0.78 + ny * 0.62;
          const rotY = -nx * 0.62 + ny * 0.78;
          const scratchNoise = periodicFbm(u, v, 10, 3, 1607);
          const offsets = [-0.26, 0.0, 0.26];
          let scratchMask = 0;
          let metalEdge = 0;
          for (let k = 0; k < offsets.length; k += 1) {
            const halfLen = k === 1 ? 0.74 : 0.62;
            const along = Math.abs(rotX) / halfLen;
            const taper = 1.0 - smoothstep(0.35, 1.0, along);
            const dy = Math.abs(rotY - offsets[k] + (scratchNoise - 0.5) * 0.035);
            const width = 0.022 + taper * 0.038;
            const groove = (1.0 - smoothstep(width * 0.35, width, dy)) * taper;
            const burr = Math.exp(-Math.pow((dy - width * 1.05) / 0.018, 2)) * taper * 0.65;
            if (groove > scratchMask) scratchMask = groove;
            if (burr > metalEdge) metalEdge = burr;
          }
          alpha = clamp01(Math.max(scratchMask * 0.96, metalEdge * 0.75) * boxBorder);
          const bright = clamp01(0.10 + metalEdge * 0.58 - scratchMask * 0.06);
          rCol = bright * 1.02;
          gCol = bright * 1.00;
          bCol = bright * 0.96;
        }

        const px = col * cellSize + cx;
        const py = row * cellSize + cy;
        const off = (py * size + px) * 4;
        rgba[off] = Math.round(clamp01(rCol) * 255);
        rgba[off + 1] = Math.round(clamp01(gCol) * 255);
        rgba[off + 2] = Math.round(clamp01(bCol) * 255);
        rgba[off + 3] = Math.round(alpha * 255);
      }
    }
  }

  return { width: size, height: size, cols, rows, decalCount: 4, rgba };
}
