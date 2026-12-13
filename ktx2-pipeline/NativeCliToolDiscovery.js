// NativeCliToolDiscovery.js — 隔离 `<studio_root>/tools-bin/` 自动探测与原生 toktx / astcenc 子进程实压封装（ktx2-pipeline 子模块）。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KTX2_SUPERCOMPRESSION_SCHEMES,
  KTX2_VK_FORMATS,
  calculateCompressedBlockLevelBytes,
  encodeKtx2Container,
  validateKtx2Buffer,
} from './Ktx2ContainerCodec.js';
import { encodePngBuffer } from './PngPixelCodec.js';

const ASTC_FILE_MAGIC = new Uint8Array([0x13, 0xab, 0xa1, 0x5c]);
const ASTC_HEADER_BYTES = 16;

/**
 * 解析离线原生工具隔离目录（`<studio_root>/tools-bin`）候选搜索列表（零硬编码盘符、零跨模块依赖）。
 * 优先级：显式 options.toolsBinDir > env.FT_TOOLS_BIN_DIR > 相对工作区根 `../tools-bin` > 当前工作目录 `tools-bin`。
 * @param {object} [options] - 可选覆盖参数。
 * @returns {Array<{ dir: string, source: 'env-tools-bin' | 'tools-bin' }>} 去重后的候选目录列表。
 */
export function resolveNativeToolsBinDirectories(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const candidates = [];
  const seen = new Set();

  const addCandidate = (rawDir, source) => {
    if (!rawDir) return;
    const resolved = path.resolve(rawDir);
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ dir: resolved, source });
  };

  if (options.toolsBinDir) {
    addCandidate(options.toolsBinDir, 'tools-bin');
  }
  if (env && env.FT_TOOLS_BIN_DIR) {
    addCandidate(env.FT_TOOLS_BIN_DIR, 'env-tools-bin');
  }

  // FTCommonTools/ktx2-pipeline/NativeCliToolDiscovery.js 向上两级为 <studio_root>
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  addCandidate(path.resolve(currentDir, '../..', 'tools-bin'), 'tools-bin');
  addCandidate(path.resolve(cwd, 'tools-bin'), 'tools-bin');

  return candidates;
}

/**
 * 返回当前平台/架构下原生工具的优先文件名列表（astcenc 按 SIMD 指令集优先选择）。
 * @param {'toktx' | 'astcenc' | 'basisu' | 'ffmpeg'} toolId - 工具标识。
 * @returns {string[]} 候选文件名。
 */
function getNativeToolCandidateNames(toolId) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  if (toolId === 'astcenc') {
    if (process.arch === 'arm64') {
      return [`astcenc-neon${ext}`, `astcenc${ext}`];
    }
    if (process.platform === 'darwin') {
      return ['astcenc', 'astcenc-avx2', 'astcenc-sse4.1', 'astcenc-sse2', 'astcenc-neon'];
    }
    return [`astcenc-avx2${ext}`, `astcenc-sse4.1${ext}`, `astcenc-sse2${ext}`, `astcenc${ext}`];
  }
  return [`${toolId}${ext}`];
}

/**
 * 递归枚举工具目录（深度 <= 3）中匹配目标文件名的候选路径。
 * @param {string} rootDir - 搜索根目录。
 * @param {string[]} preferredNames - 按优先级排序的文件名列表。
 * @returns {string[]} 按优先级排序的匹配文件绝对路径。
 */
function findCandidateBinariesInDirectory(rootDir, preferredNames) {
  if (!existsSync(rootDir)) return [];
  const collected = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        collected.push(fullPath);
      }
    }
  };
  walk(rootDir, 0);

  const ordered = [];
  for (const name of preferredNames) {
    const lower = name.toLowerCase();
    for (const filePath of collected) {
      if (path.basename(filePath).toLowerCase() === lower) {
        ordered.push(filePath);
      }
    }
  }
  return ordered;
}

/**
 * 执行指定命令探测是否可用并提取首行版本字符串。
 * @param {string} executablePath - 命令名或绝对路径。
 * @param {string[]} args - 版本参数。
 * @returns {{ ok: boolean, version: string | null }} 探测结果。
 */
function probeExecutableVersion(executablePath, args) {
  const result = spawnSync(executablePath, args, {
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
    timeout: 5000,
  });
  if (result.error || result.status !== 0) {
    return { ok: false, version: null };
  }
  const combined = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const firstLine = combined.split(/\r?\n/).find((line) => line.trim().length > 0) || 'detected';
  return { ok: true, version: firstLine.trim() };
}

/**
 * 按 env.FT_TOOLS_BIN_DIR -> <studio_root>/tools-bin/ -> 系统 PATH 顺序探测单个原生工具。
 * @param {'toktx' | 'astcenc' | 'basisu' | 'ffmpeg'} toolId - 工具标识。
 * @param {string[]} versionArgs - 版本探测参数。
 * @param {Array<{ dir: string, source: string }>} toolsBinCandidates - tools-bin 候选目录。
 * @param {boolean} [includePath=true] - 是否允许回退探测系统 PATH。
 * @returns {{ available: boolean, executablePath: string | null, version: string | null, source: string | null }} 探测结果。
 */
function resolveSingleNativeTool(toolId, versionArgs, toolsBinCandidates, includePath = true) {
  const names = getNativeToolCandidateNames(toolId);

  for (const { dir, source } of toolsBinCandidates) {
    const subDir = path.join(dir, toolId);
    const searchOrder = [subDir, dir];
    for (const searchDir of searchOrder) {
      const files = findCandidateBinariesInDirectory(searchDir, names);
      for (const candidatePath of files) {
        const probe = probeExecutableVersion(candidatePath, versionArgs);
        if (probe.ok) {
          return {
            available: true,
            executablePath: candidatePath,
            version: probe.version,
            source,
          };
        }
      }
    }
  }

  if (includePath) {
    for (const name of names) {
      const probe = probeExecutableVersion(name, versionArgs);
      if (probe.ok) {
        return {
          available: true,
          executablePath: name,
          version: probe.version,
          source: 'path',
        };
      }
    }
  }

  return { available: false, executablePath: null, version: null, source: null };
}

/**
 * 探测原生外部 BasisU/KTX2/ASTC 编码工具（toktx / astcenc / basisu）与 ffmpeg。
 * 自动按 env.FT_TOOLS_BIN_DIR -> 相对工作区根 ../tools-bin/ -> 系统 PATH 顺序发现并校验可执行版本。
 * @param {object} [options] - 可选配置（支持 toolsBinDir / env / cwd / includePath）。
 * @returns {{
 *   toktxAvailable: boolean,
 *   toktxPath: string | null,
 *   toktxVersion: string | null,
 *   toktxSource: string | null,
 *   astcencAvailable: boolean,
 *   astcencPath: string | null,
 *   astcencVersion: string | null,
 *   astcencSource: string | null,
 *   basisuAvailable: boolean,
 *   basisuPath: string | null,
 *   ffmpegAvailable: boolean,
 *   ffmpegPath: string | null
 * }} 探测结果。
 */
export function detectExternalKtx2Tools(options = {}) {
  const toolsBinDirs = resolveNativeToolsBinDirectories(options);
  const includePath = options.includePath !== false;

  const toktx = resolveSingleNativeTool('toktx', ['--version'], toolsBinDirs, includePath);
  const astcenc = resolveSingleNativeTool('astcenc', ['-version'], toolsBinDirs, includePath);
  const basisu = resolveSingleNativeTool('basisu', ['-version'], toolsBinDirs, includePath);
  const ffmpeg = resolveSingleNativeTool('ffmpeg', ['-version'], toolsBinDirs, includePath);

  return {
    toktxAvailable: toktx.available,
    toktxPath: toktx.executablePath,
    toktxVersion: toktx.version,
    toktxSource: toktx.source,
    astcencAvailable: astcenc.available,
    astcencPath: astcenc.executablePath,
    astcencVersion: astcenc.version,
    astcencSource: astcenc.source,
    basisuAvailable: basisu.available,
    basisuPath: basisu.executablePath,
    ffmpegAvailable: ffmpeg.available,
    ffmpegPath: ffmpeg.executablePath,
  };
}

/**
 * 尝试调用探测到的原生 toktx（优先 tools-bin/toktx/toktx(.exe)，次选 PATH）生成硬件 BasisU（UASTC/ETC1S）KTX2 产物。
 * @param {string} inputPath - 源 PNG 路径。
 * @param {string} outputPath - 目标 KTX2 路径。
 * @param {{ profile: 'uastc' | 'etc1s', textureType: 'albedo' | 'normal' | 'orm', toktxPath?: string | null }} options - 编码参数。
 * @returns {boolean} 成功返回 true。
 */
export function tryInvokeExternalToktx(inputPath, outputPath, { profile, textureType, toktxPath }) {
  const executable = toktxPath || 'toktx';
  const args = ['--t2', '--genmipmap'];
  if (profile === 'etc1s') {
    args.push('--encode', 'etc1s', '--qlevel', '128', '--clevel', '2');
  } else {
    args.push('--encode', 'uastc', '--uastc_quality', '2', '--zcmp', '5');
  }

  if (textureType === 'normal') {
    args.push('--assign_oetf', 'linear', '--normal_mode', '--normalize');
  } else if (textureType === 'orm') {
    args.push('--assign_oetf', 'linear');
  } else {
    args.push('--assign_oetf', 'srgb');
  }

  args.push(outputPath, inputPath);
  const result = spawnSync(executable, args, { stdio: 'pipe', windowsHide: true, timeout: 60000 });
  return !result.error && result.status === 0 && existsSync(outputPath);
}

/**
 * 将 ASTC 块规格与色彩空间映射为 Khronos KTX2 Vulkan 格式码。
 * @param {'4x4' | '6x6' | '8x8'} astcBlockSize - 块规格。
 * @param {'srgb' | 'linear'} colorSpace - 色彩空间。
 * @returns {number} Vulkan 格式常量。
 */
export function resolveAstcVkFormat(astcBlockSize, colorSpace) {
  const isSrgb = colorSpace === 'srgb';
  if (astcBlockSize === '8x8') {
    return isSrgb
      ? KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_SRGB_BLOCK
      : KTX2_VK_FORMATS.VK_FORMAT_ASTC_8x8_UNORM_BLOCK;
  }
  if (astcBlockSize === '6x6') {
    return isSrgb
      ? KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_SRGB_BLOCK
      : KTX2_VK_FORMATS.VK_FORMAT_ASTC_6x6_UNORM_BLOCK;
  }
  return isSrgb
    ? KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_SRGB_BLOCK
    : KTX2_VK_FORMATS.VK_FORMAT_ASTC_4x4_UNORM_BLOCK;
}

/**
 * 使用探测到的原生 ARM astcenc 将已正确降采样（含双法线独立 3D Mip 重归一）的完整 Mip 链编码为真硬件 ASTC 块并封装为 KTX2。
 * @param {object} params - 编码参数。
 * @returns {Promise<{ ktx2Buffer: Uint8Array, vkFormat: number } | null>} 成功返回真实硬件 ASTC KTX2 缓冲，失败返回 null 自动回退纯 JS。
 */
export async function tryEncodeMipChainViaAstcenc({
  mipChain,
  width,
  height,
  astcBlockSize,
  colorSpace,
  channelLayout,
  profile,
  textureType,
  desktopTarget,
  mobileTarget,
  astcencPath,
  astcencVersion,
  normalRoundTrip,
  dualNormalRoundTrip,
}) {
  if (!astcencPath) return null;
  const vkFormat = resolveAstcVkFormat(astcBlockSize, colorSpace);
  const modeFlag = colorSpace === 'srgb' ? '-cs' : '-cl';
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ft-astcenc-pack-'));

  try {
    const ktx2Levels = [];
    for (const mip of mipChain) {
      const pngPath = path.join(tempDir, `mip_${mip.levelIndex}.png`);
      const astcPath = path.join(tempDir, `mip_${mip.levelIndex}.astc`);
      await writeFile(pngPath, encodePngBuffer(mip.rgba, mip.width, mip.height));

      const args = [modeFlag, pngPath, astcPath, astcBlockSize, '-medium', '-silent'];
      const res = spawnSync(astcencPath, args, { stdio: 'pipe', windowsHide: true, timeout: 60000 });
      if (res.error || res.status !== 0 || !existsSync(astcPath)) {
        return null;
      }

      const rawAstc = await readFile(astcPath);
      if (rawAstc.byteLength <= ASTC_HEADER_BYTES) {
        return null;
      }
      for (let i = 0; i < ASTC_FILE_MAGIC.length; i += 1) {
        if (rawAstc[i] !== ASTC_FILE_MAGIC[i]) {
          return null;
        }
      }

      const blockPayload = new Uint8Array(
        rawAstc.buffer,
        rawAstc.byteOffset + ASTC_HEADER_BYTES,
        rawAstc.byteLength - ASTC_HEADER_BYTES
      ).slice();
      const expectedBytes = calculateCompressedBlockLevelBytes(mip.width, mip.height, vkFormat);
      if (expectedBytes > 0 && blockPayload.byteLength !== expectedBytes) {
        return null;
      }

      ktx2Levels.push({
        data: blockPayload,
        uncompressedByteLength: blockPayload.byteLength,
      });
    }

    const extraMetadata = {
      ft_backend: 'astcenc',
      ft_encoder_used: 'astcenc',
      ft_encoder_version: astcencVersion || 'astcenc',
      ft_texture_type: textureType,
      ft_astc_block_size: astcBlockSize,
      ft_desktop_target: desktopTarget,
      ft_mobile_target: mobileTarget,
    };
    if (normalRoundTrip) {
      extraMetadata.ft_normal_max_error = normalRoundTrip.maxError.toFixed(6);
      extraMetadata.ft_normal_interior_max_error = normalRoundTrip.interiorMaxError.toFixed(6);
      extraMetadata.ft_normal_rms_error = normalRoundTrip.rmsError.toFixed(6);
    }
    if (dualNormalRoundTrip) {
      extraMetadata.ft_dual_normal_main_rms_error = dualNormalRoundTrip.main.rmsError.toFixed(6);
      extraMetadata.ft_dual_normal_detail_rms_error = dualNormalRoundTrip.detail.rmsError.toFixed(6);
      extraMetadata.ft_dual_normal_main_max_error = dualNormalRoundTrip.main.maxError.toFixed(6);
      extraMetadata.ft_dual_normal_detail_max_error = dualNormalRoundTrip.detail.maxError.toFixed(6);
    }

    const ktx2Buffer = encodeKtx2Container({
      pixelWidth: width,
      pixelHeight: height,
      levels: ktx2Levels,
      vkFormat,
      typeSize: 1,
      supercompressionScheme: KTX2_SUPERCOMPRESSION_SCHEMES.ZLIB,
      profile,
      channelLayout,
      colorSpace,
      extraMetadata,
    });

    const validation = validateKtx2Buffer(ktx2Buffer, { requireFtMetadata: true });
    if (!validation.valid) {
      return null;
    }
    return { ktx2Buffer, vkFormat };
  } catch {
    return null;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
