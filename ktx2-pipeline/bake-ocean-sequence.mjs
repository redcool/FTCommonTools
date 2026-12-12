#!/usr/bin/env node
// bake-ocean-sequence.mjs — 64 帧无缝循环海面（Blender 5.2+ Ocean Modifier / 纯 JS JONSWAP 回退）离线烘焙 CLI。
// 用法：
//   node bake-ocean-sequence.mjs --output <输出目录> [--tiers mobile,pc] [--frames 64] [--backend auto|blender|js] [--skip-existing]

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bakeOceanSequenceSet } from './OceanSequenceBaker.js';

/**
 * 解析 CLI 参数。
 * @param {string[]} argv - 参数数组。
 * @returns {object} 解析结果。
 */
export function parseBakeOceanCliArgs(argv) {
  const parsed = {
    outputDir: '',
    tiers: ['mobile', 'pc'],
    frameCount: 64,
    width: null,
    height: null,
    backend: 'auto',
    loopPeriodSeconds: 8,
    spatialSizeMeters: 50,
    seed: 7,
    useNativeAstc: false,
    skipExisting: false,
    manifestPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      parsed.help = true;
    } else if (token === '--output' || token === '-o') {
      parsed.outputDir = argv[++i] || '';
    } else if (token === '--tiers') {
      parsed.tiers = String(argv[++i] || 'mobile,pc')
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
    } else if (token === '--frames') {
      parsed.frameCount = Number(argv[++i]);
    } else if (token === '--width') {
      parsed.width = Number(argv[++i]);
    } else if (token === '--height') {
      parsed.height = Number(argv[++i]);
    } else if (token === '--backend') {
      parsed.backend = String(argv[++i] || 'auto').toLowerCase();
    } else if (token === '--loop-period') {
      parsed.loopPeriodSeconds = Number(argv[++i]);
    } else if (token === '--spatial-size') {
      parsed.spatialSizeMeters = Number(argv[++i]);
    } else if (token === '--seed') {
      parsed.seed = Number(argv[++i]);
    } else if (token === '--manifest' || token === '-m') {
      parsed.manifestPath = argv[++i] || null;
    } else if (token === '--native-astc') {
      parsed.useNativeAstc = true;
    } else if (token === '--skip-existing') {
      parsed.skipExisting = true;
    } else {
      throw new Error(`未识别的命令行参数：${token}`);
    }
  }

  return parsed;
}

function printUsage() {
  console.log([
    'FTCommonTools 离线 64 帧海面序列烘焙工具（bake-ocean-sequence.mjs）',
    '',
    '用法：',
    '  node bake-ocean-sequence.mjs --output <输出目录> [选项]',
    '',
    '选项：',
    '  --tiers <mobile,pc>           输出档位（mobile=128²×64 ASTC 8×8；pc=256²×64 ASTC 6×6）',
    '  --frames <整数>               数组帧数（默认 64）',
    '  --backend <auto|blender|js>   烘焙后端（默认 auto：优先无头 Blender 5.2+，缺失时回退纯 JS JONSWAP）',
    '  --loop-period <秒>            无缝循环周期（默认 8 秒）',
    '  --spatial-size <米>           空间平铺周期（默认 50 米）',
    '  --seed <整数>                 频谱确定性随机种子（默认 7）',
    '  --skip-existing               目标 .ktx2 合法且规格一致时跳过',
    '  --manifest <路径>             自定义清单路径（默认 <output>/ocean-sequence-manifest.json）',
  ].join('\n'));
}

export async function runBakeOceanCli(argv = process.argv.slice(2)) {
  const args = parseBakeOceanCliArgs(argv);
  if (args.help) {
    printUsage();
    return 0;
  }
  if (!args.outputDir) {
    printUsage();
    throw new Error('缺少必需参数 --output');
  }
  if (!['auto', 'blender', 'js'].includes(args.backend)) {
    throw new Error(`非法 --backend 值：${args.backend}（仅支持 auto | blender | js）`);
  }

  const result = await bakeOceanSequenceSet(args);
  console.log(
    JSON.stringify({
      ok: true,
      totalVariants: result.manifest.summary.totalVariants,
      packedCount: result.manifest.summary.packedCount,
      skippedCount: result.manifest.summary.skippedCount,
      totalDiskBytes: result.manifest.summary.totalDiskBytes,
      variants: result.manifest.entries.map((entry) => ({
        id: entry.id,
        tier: entry.tier,
        size: `${entry.width}x${entry.height}x${entry.layerCount}`,
        levels: entry.levelCount,
        astcBlock: entry.astcBlockSize,
        vkFormat: entry.vkFormat,
        encoderUsed: entry.encoderUsed,
        backend: entry.backend,
        loopClosureMaxDelta: entry.loopClosureMaxDelta,
        fileByteSize: entry.fileByteSize,
        estimatedMobileGpuMiB: entry.estimatedMobileGpuMiB,
        skipped: entry.skipped,
      })),
    })
  );
  return 0;
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  runBakeOceanCli().catch((error) => {
    console.error(`[bake-ocean-sequence] 执行失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
