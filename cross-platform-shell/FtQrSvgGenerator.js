// FtQrSvgGenerator.js — 零外部依赖纯 JS ISO/IEC 18004 QR Code（Version 1~10, ECC-L/M, Byte Mode）矩阵与离线 SVG 生成器（<=300L）。
// 零 Node 专属模块依赖（浏览器与 Node 双端通用），100% 离线输出紧凑 <svg> 与 data:image/svg+xml URI，供真机扫码直连预览与远程 Debugger。

const EXP_TABLE = new Uint8Array(512);
const LOG_TABLE = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP_TABLE[i] = x;
    LOG_TABLE[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP_TABLE[i] = EXP_TABLE[i - 255];
})();

// ISO/IEC 18004 Table 9 (Version 1~10): [ecCwPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw]
const VERSION_BLOCKS = Object.freeze({
  L: Object.freeze([
    null, [7, 1, 19, 0, 0], [10, 1, 34, 0, 0], [15, 1, 55, 0, 0], [20, 1, 80, 0, 0], [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0], [20, 2, 78, 0, 0], [24, 2, 97, 0, 0], [30, 2, 116, 0, 0], [18, 2, 68, 2, 69],
  ]),
  M: Object.freeze([
    null, [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0], [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44],
  ]),
});

const ALIGN_CENTERS = Object.freeze([
  null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
]);

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP_TABLE[LOG_TABLE[a] + LOG_TABLE[b]]);

function buildRsGenerator(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = EXP_TABLE[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly.subarray(1);
}

function computeRsRemainder(data, gen) {
  const rem = new Uint8Array(gen.length);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[gen.length - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j += 1) rem[j] ^= gfMul(gen[j], factor);
    }
  }
  return rem;
}

function selectVersionAndEcc(byteLen, requestedEcc, minVer, maxVer, autoFallbackEcc) {
  const eccOrder = requestedEcc === 'M' && autoFallbackEcc !== false ? ['M', 'L'] : [requestedEcc];
  for (const ecc of eccOrder) {
    const table = VERSION_BLOCKS[ecc];
    for (let v = minVer; v <= maxVer; v += 1) {
      const [, g1B, g1D, g2B, g2D] = table[v];
      const totalDataCw = g1B * g1D + g2B * g2D;
      const headerBits = 4 + (v < 10 ? 8 : 16);
      if (headerBits + byteLen * 8 <= totalDataCw * 8) {
        return { version: v, ecc, spec: table[v], totalDataCw };
      }
    }
  }
  throw new Error(`QR Byte Mode 容量超限（${byteLen} 字节超过 Version ${maxVer} 上限）`);
}

function buildCodewords(utf8Bytes, version, spec, totalDataCw) {
  const [ecCw, g1B, g1D, g2B, g2D] = spec;
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(utf8Bytes.length, version < 10 ? 8 : 16);
  for (let i = 0; i < utf8Bytes.length; i += 1) pushBits(utf8Bytes[i], 8);

  const capBits = totalDataCw * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = new Uint8Array(totalDataCw);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i + k];
    dataCw[byteIdx++] = b;
  }
  for (let padIdx = 0; byteIdx < totalDataCw; padIdx += 1) {
    dataCw[byteIdx++] = padIdx % 2 === 0 ? 0xec : 0x11;
  }

  const gen = buildRsGenerator(ecCw);
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < g1B + g2B; b += 1) {
    const len = b < g1B ? g1D : g2D;
    const block = dataCw.subarray(offset, offset + len);
    offset += len;
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, gen));
  }

  const out = [];
  const maxDataLen = Math.max(g1D, g2D);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) {
      if (col < dataBlocks[b].length) out.push(dataBlocks[b][col]);
    }
  }
  for (let col = 0; col < ecCw; col += 1) {
    for (let b = 0; b < ecBlocks.length; b += 1) out.push(ecBlocks[b][col]);
  }
  return out;
}

function drawFunctionPatterns(size, version, grid, isFunc) {
  const setMod = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r * size + c] = dark ? 1 : 0;
    isFunc[r * size + c] = 1;
  };
  const drawFinder = (topR, leftC) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setMod(topR + dr, leftC + dc, inOuter && (onRing || inCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    setMod(6, i, i % 2 === 0);
    setMod(i, 6, i % 2 === 0);
  }
  setMod(4 * version + 9, 8, true);

  const centers = ALIGN_CENTERS[version];
  const last = centers.length - 1;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      const cr = centers[i], cc = centers[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setMod(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      isFunc[8 * size + i] = 1;
      isFunc[i * size + 8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) isFunc[8 * size + (size - 1 - i)] = 1;
  for (let i = 0; i < 7; i += 1) isFunc[(size - 1 - i) * size + 8] = 1;

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setMod(b, a, bit);
      setMod(a, b, bit);
    }
  }
}

function writeFormatBits(grid, size, ecc, mask) {
  const data5 = ((ecc === 'L' ? 0b01 : 0b00) << 3) | mask;
  let rem = data5;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data5 << 10) | rem) ^ 0x5412;
  const bitAt = (idx) => (bits >>> idx) & 1;

  for (let i = 0; i <= 5; i += 1) grid[i * size + 8] = bitAt(i);
  grid[7 * size + 8] = bitAt(6);
  grid[8 * size + 8] = bitAt(7);
  grid[8 * size + 7] = bitAt(8);
  for (let i = 9; i < 15; i += 1) grid[8 * size + (14 - i)] = bitAt(i);

  for (let i = 0; i < 8; i += 1) grid[8 * size + (size - 1 - i)] = bitAt(i);
  for (let i = 8; i < 15; i += 1) grid[(size - 15 + i) * size + 8] = bitAt(i);
}

function evalMaskBit(mask, r, c) {
  if (mask === 0) return (r + c) % 2 === 0;
  if (mask === 1) return r % 2 === 0;
  if (mask === 2) return c % 3 === 0;
  if (mask === 3) return (r + c) % 3 === 0;
  if (mask === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
  if (mask === 5) return ((r * c) % 2) + ((r * c) % 3) === 0;
  if (mask === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
  return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
}

function computePenalty(grid, size) {
  let score = 0;
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    let runH = 1, runV = 1;
    for (let c = 0; c < size; c += 1) {
      if (grid[r * size + c]) darkCount += 1;
      if (c > 0) {
        runH = grid[r * size + c] === grid[r * size + c - 1] ? runH + 1 : 1;
        if (runH === 5) score += 3;
        else if (runH > 5) score += 1;
        runV = grid[c * size + r] === grid[(c - 1) * size + r] ? runV + 1 : 1;
        if (runV === 5) score += 3;
        else if (runV > 5) score += 1;
      }
      if (r < size - 1 && c < size - 1) {
        const v = grid[r * size + c];
        if (v === grid[r * size + c + 1] && v === grid[(r + 1) * size + c] && v === grid[(r + 1) * size + c + 1]) {
          score += 3;
        }
      }
    }
  }
  const k = Math.floor(Math.abs(darkCount * 20 - size * size * 10) / (size * size));
  return score + k * 10;
}

/** 编码 UTF-8 字符串为 QR 0/1 矩阵（Version 1~10, ECC L/M, Byte Mode）。 */
export function encodeQrMatrix(text, options = {}) {
  const raw = String(text ?? '');
  if (!raw.length) throw new Error('QR 编码文本不能为空');
  const utf8 = new TextEncoder().encode(raw);
  const reqEcc = String(options.ecc || 'M').toUpperCase() === 'L' ? 'L' : 'M';
  const minVer = Math.max(1, Math.min(10, Number(options.minVersion) || 1));
  const maxVer = Math.max(minVer, Math.min(10, Number(options.maxVersion) || 10));
  const { version, ecc, spec, totalDataCw } = selectVersionAndEcc(utf8.length, reqEcc, minVer, maxVer, options.autoFallbackEcc);
  const codewords = buildCodewords(utf8, version, spec, totalDataCw);
  const size = 17 + 4 * version;
  const baseGrid = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);
  drawFunctionPatterns(size, version, baseGrid, isFunc);

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunc[r * size + c]) continue;
        const bit = bitIdx < totalBits ? (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0;
        baseGrid[r * size + c] = bit;
        bitIdx += 1;
      }
    }
    upward = !upward;
  }

  let bestMask = 0, bestPenalty = Infinity, bestModules = null;
  for (let m = 0; m < 8; m += 1) {
    const candidate = new Uint8Array(baseGrid);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFunc[r * size + c] && evalMaskBit(m, r, c)) candidate[r * size + c] ^= 1;
      }
    }
    writeFormatBits(candidate, size, ecc, m);
    const pen = computePenalty(candidate, size);
    if (pen < bestPenalty) {
      bestPenalty = pen;
      bestMask = m;
      bestModules = candidate;
    }
  }
  return { version, size, ecc, mask: bestMask, byteLength: utf8.length, modules: bestModules };
}

/** 渲染离线紧凑 SVG 二维码字符串与 data:image/svg+xml URI（零外部字体或图像依赖）。 */
export function renderQrSvg(text, options = {}) {
  const qr = encodeQrMatrix(text, options);
  const margin = Math.max(0, Math.min(16, Number.isFinite(Number(options.margin)) ? Math.floor(Number(options.margin)) : 4));
  const pixelSize = Math.max(64, Math.min(2048, Math.floor(Number(options.pixelSize) || 220)));
  const darkColor = /^#[0-9A-Fa-f]{3,8}$/.test(String(options.darkColor || '')) ? options.darkColor : '#0f172a';
  const lightColor = /^#[0-9A-Fa-f]{3,8}$/.test(String(options.lightColor || '')) ? options.lightColor : '#ffffff';
  const viewSize = qr.size + margin * 2;
  const pathParts = [];
  for (let r = 0; r < qr.size; r += 1) {
    for (let c = 0; c < qr.size; c += 1) {
      if (qr.modules[r * qr.size + c]) pathParts.push(`M${c + margin},${r + margin}h1v1h-1z`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img" aria-label="FT QR Code"><rect width="100%" height="100%" fill="${lightColor}"/><path d="${pathParts.join('')}" fill="${darkColor}"/></svg>`;
  const dataUri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  return { ...qr, margin, viewSize, pixelSize, svg, dataUri };
}
