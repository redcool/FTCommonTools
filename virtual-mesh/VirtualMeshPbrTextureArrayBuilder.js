// VirtualMeshPbrTextureArrayBuilder.js — 零依赖无缝废土科幻 PBR 纹理数组生成器与全 Mip 链 GPU 上传器（Albedo + ORM + Tangent Normal, 8层×256²×9 Mip，FTCommonTools v0.2.5.0 · <=235L）。
// 零 Three.js/DOM 静态依赖、零跨模块 import；同时支持游戏侧直接传入自研 KTX2/BC7/ASTC/RGBA8 GPUTexture 阵列覆盖默认材质纹理！

const TAU = Math.PI * 2;
const clamp01 = (v) => (v < 0 ? 0 : (v > 1 ? 1 : v));

function periodicHash(ix, iy, period, seed) {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function periodicNoise(u, v, freq, seed) {
  const x = u * freq, y = v * freq;
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = periodicHash(ix, iy, freq, seed);
  const b = periodicHash(ix + 1, iy, freq, seed);
  const c = periodicHash(ix, iy + 1, freq, seed);
  const d = periodicHash(ix + 1, iy + 1, freq, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function fbmPeriodic(u, v, baseFreq, seed) {
  return periodicNoise(u, v, baseFreq, seed) * 0.55
    + periodicNoise(u, v, baseFreq * 2, seed + 17) * 0.30
    + periodicNoise(u, v, baseFreq * 4, seed + 31) * 0.15;
}

/** 生成单层 256×256 无缝 PBR 贴图（Albedo sRGB + ORM [AO,Rough,Metal,EmissiveMask] + Tangent Normal）。 */
function synthesizePbrLayer(layerId, size) {
  const pxCount = size * size;
  const albedo = new Uint8Array(pxCount * 4);
  const orm = new Uint8Array(pxCount * 4);
  const height = new Float32Array(pxCount);

  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const idx = y * size + x;
      const o4 = idx * 4;
      const n1 = fbmPeriodic(u, v, 8, layerId * 13 + 3);
      const n2 = periodicNoise(u, v, 32, layerId * 19 + 7);
      let r = 0.65, g = 0.62, b = 0.58, ao = 0.92, rough = 0.78, metal = 0.04, emis = 0.0, h = n1 * 0.4 + n2 * 0.15;

      if (layerId === 0) { // 0 废土浇筑混凝土（板缝 + 拉杆螺栓孔 + 斑驳风化）
        const gx = Math.min(u * 2 % 1, 1 - (u * 2 % 1));
        const gy = Math.min(v * 2 % 1, 1 - (v * 2 % 1));
        const seam = (gx < 0.022 || gy < 0.022) ? 1.0 : 0.0;
        const bx = ((u * 4 + 0.5) % 1) - 0.5, by = ((v * 4 + 0.5) % 1) - 0.5;
        const bolt = (bx * bx + by * by) < 0.0045 ? 1.0 : 0.0;
        const streak = periodicNoise(u, v * 0.25, 16, 41) * 0.14;
        const tint = 0.72 + n1 * 0.24 - streak - seam * 0.28 - bolt * 0.22;
        r = tint * 0.96; g = tint * 0.92; b = tint * 0.85;
        ao = 1.0 - seam * 0.48 - bolt * 0.35 - (1 - n1) * 0.12;
        rough = 0.72 + n2 * 0.18 + seam * 0.12; metal = 0.03;
        h = 0.6 + n1 * 0.22 + n2 * 0.08 - seam * 0.45 - bolt * 0.30;
      } else if (layerId === 1) { // 1 铆钉锈蚀装甲钢（交错钢板 + 凸起铆钉 + 锈斑双材质 Rough/Metal）
        const row = Math.floor(v * 2);
        const uu = (u * 2 + (row & 1) * 0.5) % 1;
        const vv = (v * 2) % 1;
        const seam = (Math.min(uu, 1 - uu) < 0.024 || Math.min(vv, 1 - vv) < 0.024) ? 1.0 : 0.0;
        const rx = ((uu * 8) % 1) - 0.5, ry = ((vv * 8) % 1) - 0.5;
        const nearEdge = (uu < 0.12 || uu > 0.88 || vv < 0.12 || vv > 0.88) && !seam;
        const rivet = (nearEdge && (rx * rx + ry * ry) < 0.075) ? 1.0 : 0.0;
        const rust = clamp01((n1 - 0.44 + seam * 0.28) * 2.6);
        const steel = 0.58 + n2 * 0.16;
        r = steel * (1 - rust) + (0.64 + n2 * 0.15) * rust;
        g = steel * 0.94 * (1 - rust) + (0.31 + n2 * 0.10) * rust;
        b = steel * 0.88 * (1 - rust) + (0.16 + n2 * 0.06) * rust;
        if (seam) { r *= 0.45; g *= 0.45; b *= 0.45; }
        ao = 1.0 - seam * 0.55 - rust * 0.18;
        rough = 0.30 + rust * 0.58 + n2 * 0.08;
        metal = 0.92 * (1 - rust * 0.82);
        h = 0.55 + rivet * 0.35 - seam * 0.48 - rust * 0.12 + n2 * 0.06;
      } else if (layerId === 2) { // 2 峡谷层状红岩（水平沉积层理 + 侵蚀裂纹）
        const warp = Math.sin(u * TAU * 2) * 0.06 + n1 * 0.12;
        const strata = 0.5 + 0.5 * Math.sin((v + warp) * TAU * 6);
        const crack = n2 < 0.12 ? (0.12 - n2) * 6.0 : 0.0;
        r = 0.72 + strata * 0.22 - crack * 0.35;
        g = 0.44 + strata * 0.16 - crack * 0.28;
        b = 0.29 + strata * 0.10 - crack * 0.20;
        ao = 0.95 - crack * 0.45 - (1 - strata) * 0.16;
        rough = 0.82 + (1 - strata) * 0.14; metal = 0.02;
        h = 0.35 + strata * 0.42 + n1 * 0.25 - crack * 0.45;
      } else if (layerId === 3) { // 3 战术拉丝暗钢（机械肋条 + 细拉丝金属微纹）
        const brush = periodicNoise(u * 0.25, v, 64, 73) * 0.12;
        const gx = Math.min(u * 4 % 1, 1 - (u * 4 % 1));
        const gy = Math.min(v * 2 % 1, 1 - (v * 2 % 1));
        const groove = (gx < 0.04 || gy < 0.03) ? 1.0 : 0.0;
        const base = 0.52 + brush + n1 * 0.14 - groove * 0.26;
        r = base * 0.86; g = base * 0.92; b = base * 1.02;
        ao = 1.0 - groove * 0.45;
        rough = 0.26 + brush * 1.1 + groove * 0.35; metal = 0.94 - groove * 0.25;
        h = 0.65 - groove * 0.42 + brush * 0.25;
      } else if (layerId === 4) { // 4 科幻能量信标（暗钢装甲框 + 发光青蓝能量导管）
        const bandV = Math.abs(((v * 4) % 1) - 0.5);
        const bandU = Math.abs(((u * 4) % 1) - 0.5);
        const conduit = (bandV < 0.11 || (bandU < 0.06 && bandV < 0.34)) ? 1.0 : 0.0;
        const pulse = 0.78 + 0.22 * Math.sin(u * TAU * 4);
        if (conduit > 0.5) {
          r = 0.32; g = 0.92 * pulse; b = 1.0;
          ao = 1.0; rough = 0.16; metal = 0.10; emis = 1.0; h = 0.35;
        } else {
          const base = 0.34 + n1 * 0.16;
          r = base * 0.85; g = base * 0.94; b = base * 1.06;
          ao = 0.88 + n1 * 0.12; rough = 0.32 + n2 * 0.12; metal = 0.86; emis = 0.0; h = 0.72 + n2 * 0.08;
        }
      } else if (layerId === 5) { // 5 荒漠风蚀沙波纹 + 碎砾
        const ripple = 0.5 + 0.5 * Math.sin((u * 5 + v * 1.5 + n1 * 0.35) * TAU);
        const pebble = n2 > 0.87 ? 1.0 : 0.0;
        r = 0.78 + ripple * 0.14 - pebble * 0.22;
        g = 0.66 + ripple * 0.12 - pebble * 0.20;
        b = 0.50 + ripple * 0.10 - pebble * 0.16;
        ao = 0.86 + ripple * 0.14 - pebble * 0.15;
        rough = 0.86 + n2 * 0.12; metal = 0.0;
        h = 0.4 + ripple * 0.34 + pebble * 0.25 + n2 * 0.08;
      } else if (layerId === 6) { // 6 氧化铜绿工业壳（铜板 + 缝隙铜绿锈蚀）
        const gx = Math.min(u * 2 % 1, 1 - (u * 2 % 1));
        const gy = Math.min(v * 2 % 1, 1 - (v * 2 % 1));
        const seam = (gx < 0.025 || gy < 0.025) ? 1.0 : 0.0;
        const patina = clamp01((n1 - 0.38 + seam * 0.35) * 2.3);
        r = 0.72 * (1 - patina) + 0.34 * patina;
        g = 0.54 * (1 - patina) + 0.66 * patina;
        b = 0.42 * (1 - patina) + 0.56 * patina;
        if (seam) { r *= 0.5; g *= 0.5; b *= 0.5; }
        ao = 1.0 - seam * 0.45 - patina * 0.12;
        rough = 0.34 + patina * 0.48; metal = 0.88 * (1 - patina * 0.72);
        h = 0.62 - seam * 0.45 + n1 * 0.16;
      } else { // 7 焦黑玄武岩与微红炉渣裂缝
        const crack = clamp01((0.26 - n1) * 5.0);
        r = 0.30 + n2 * 0.12 + crack * 0.65;
        g = 0.29 + n2 * 0.10 + crack * 0.24;
        b = 0.28 + n2 * 0.10 + crack * 0.04;
        ao = 0.90 - crack * 0.25;
        rough = 0.74 + n2 * 0.20 - crack * 0.3; metal = 0.15; emis = crack * 0.85;
        h = 0.68 - crack * 0.55 + n2 * 0.18;
      }

      albedo[o4] = Math.round(clamp01(r) * 255);
      albedo[o4 + 1] = Math.round(clamp01(g) * 255);
      albedo[o4 + 2] = Math.round(clamp01(b) * 255);
      albedo[o4 + 3] = 255;
      orm[o4] = Math.round(clamp01(ao) * 255);
      orm[o4 + 1] = Math.round(clamp01(rough) * 255);
      orm[o4 + 2] = Math.round(clamp01(metal) * 255);
      orm[o4 + 3] = Math.round(clamp01(emis) * 255);
      height[idx] = h;
    }
  }

  // 从周期高度图用 Sobel 中心差分生成切线空间法线贴图（100% 无缝平铺）
  const normal = new Uint8Array(pxCount * 4);
  const mask = size - 1;
  const strength = 2.8;
  for (let y = 0; y < size; y += 1) {
    const ym = (y - 1) & mask, yp = (y + 1) & mask;
    for (let x = 0; x < size; x += 1) {
      const xm = (x - 1) & mask, xp = (x + 1) & mask;
      const dx = (height[y * size + xp] - height[y * size + xm]) * strength;
      const dy = (height[yp * size + x] - height[ym * size + x]) * strength;
      let nx = -dx, ny = -dy, nz = 1.0;
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv; ny *= inv; nz *= inv;
      const o4 = (y * size + x) * 4;
      normal[o4] = Math.round((nx * 0.5 + 0.5) * 255);
      normal[o4 + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normal[o4 + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normal[o4 + 3] = 255;
    }
  }
  return { albedo, orm, normal };
}

function downsampleRgbaBox2x(src, srcSize, isNormal = false) {
  const dstSize = Math.max(1, srcSize >> 1);
  const dst = new Uint8Array(dstSize * dstSize * 4);
  for (let y = 0; y < dstSize; y += 1) {
    const sy0 = Math.min(srcSize - 1, y * 2), sy1 = Math.min(srcSize - 1, y * 2 + 1);
    for (let x = 0; x < dstSize; x += 1) {
      const sx0 = Math.min(srcSize - 1, x * 2), sx1 = Math.min(srcSize - 1, x * 2 + 1);
      const i00 = (sy0 * srcSize + sx0) * 4, i10 = (sy0 * srcSize + sx1) * 4;
      const i01 = (sy1 * srcSize + sx0) * 4, i11 = (sy1 * srcSize + sx1) * 4;
      const o4 = (y * dstSize + x) * 4;
      if (isNormal) {
        let nx = (src[i00] + src[i10] + src[i01] + src[i11]) * 0.25 / 127.5 - 1;
        let ny = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1]) * 0.25 / 127.5 - 1;
        let nz = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2]) * 0.25 / 127.5 - 1;
        const inv = 1 / (Math.hypot(nx, ny, nz) || 1);
        dst[o4] = Math.round((nx * inv * 0.5 + 0.5) * 255);
        dst[o4 + 1] = Math.round((ny * inv * 0.5 + 0.5) * 255);
        dst[o4 + 2] = Math.round((nz * inv * 0.5 + 0.5) * 255);
        dst[o4 + 3] = 255;
      } else {
        dst[o4] = (src[i00] + src[i10] + src[i01] + src[i11] + 2) >> 2;
        dst[o4 + 1] = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1] + 2) >> 2;
        dst[o4 + 2] = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2] + 2) >> 2;
        dst[o4 + 3] = (src[i00 + 3] + src[i10 + 3] + src[i01 + 3] + src[i11 + 3] + 2) >> 2;
      }
    }
  }
  return dst;
}

function buildMipChain(baseRgba, size, isNormal = false) {
  const mips = [baseRgba];
  let cur = baseRgba, curSize = size;
  while (curSize > 1) {
    cur = downsampleRgbaBox2x(cur, curSize, isNormal);
    curSize = Math.max(1, curSize >> 1);
    mips.push(cur);
  }
  return mips;
}

/** 生成全 8 层 256×256 含完整 9 级 Mip 链的默认废土 PBR 纹理数组 CPU 数据（零 DOM/GPU 依赖，单测可直跑）。 */
export function generateDefaultWastelandPbrTextureArrayData({ size = 256, layerCount = 8 } = {}) {
  const s = 1 << Math.round(Math.log2(Math.max(32, Math.min(512, size))));
  const mipLevels = Math.round(Math.log2(s)) + 1;
  const layers = [];
  for (let l = 0; l < layerCount; l += 1) {
    const base = synthesizePbrLayer(l, s);
    layers.push({
      albedoMips: buildMipChain(base.albedo, s, false),
      ormMips: buildMipChain(base.orm, s, false),
      normalMips: buildMipChain(base.normal, s, true),
    });
  }
  return { size: s, layerCount, mipLevels, layers };
}

/** 将默认或外部传入的 PBR 纹理数组上传为 WebGPU texture_2d_array + 各向异性三线性采样器。 */
export function createWebGpuVirtualMeshPbrTextureArrays(device, { size = 256, layerCount = 8, customTextures = null } = {}) {
  if (customTextures?.albedoArrayView && customTextures?.ormArrayView && customTextures?.normalArrayView && customTextures?.pbrSampler) {
    return {
      ...customTextures,
      ownsTextures: false,
      layerCount: customTextures.layerCount || layerCount,
      mipLevels: customTextures.mipLevels || 1,
      size: customTextures.size || size,
      dispose() {},
    };
  }
  const data = generateDefaultWastelandPbrTextureArrayData({ size, layerCount });
  const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
  const desc = { size: [data.size, data.size, data.layerCount], mipLevelCount: data.mipLevels, format: 'rgba8unorm', usage };
  const albedoArrayTex = device.createTexture(desc);
  const ormArrayTex = device.createTexture(desc);
  const normalArrayTex = device.createTexture(desc);

  for (let l = 0; l < data.layerCount; l += 1) {
    const layer = data.layers[l];
    let w = data.size;
    for (let m = 0; m < data.mipLevels; m += 1) {
      const bpr = w * 4;
      device.queue.writeTexture({ texture: albedoArrayTex, mipLevel: m, origin: [0, 0, l] }, layer.albedoMips[m], { bytesPerRow: bpr, rowsPerImage: w }, [w, w, 1]);
      device.queue.writeTexture({ texture: ormArrayTex, mipLevel: m, origin: [0, 0, l] }, layer.ormMips[m], { bytesPerRow: bpr, rowsPerImage: w }, [w, w, 1]);
      device.queue.writeTexture({ texture: normalArrayTex, mipLevel: m, origin: [0, 0, l] }, layer.normalMips[m], { bytesPerRow: bpr, rowsPerImage: w }, [w, w, 1]);
      w = Math.max(1, w >> 1);
    }
  }

  const pbrSampler = device.createSampler({
    addressModeU: 'repeat', addressModeV: 'repeat',
    magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear',
    maxAnisotropy: 8,
  });

  return {
    albedoArrayTex, ormArrayTex, normalArrayTex,
    albedoArrayView: albedoArrayTex.createView({ dimension: '2d-array' }),
    ormArrayView: ormArrayTex.createView({ dimension: '2d-array' }),
    normalArrayView: normalArrayTex.createView({ dimension: '2d-array' }),
    pbrSampler, ownsTextures: true,
    size: data.size, layerCount: data.layerCount, mipLevels: data.mipLevels,
    dispose() { albedoArrayTex.destroy(); ormArrayTex.destroy(); normalArrayTex.destroy(); },
  };
}
