#!/usr/bin/env node
// bake-chunk-hlod.mjs — FTCommonTools 离线 100m 区块静态 HLOD 合并减面与共享低清 KTX2 烘焙 CLI。
// 用法：
//   node bake-chunk-hlod.mjs --manifest <区块清单json> --output <输出目录> [--target-ratio 0.25] [--texture-size 256] [--skip-existing]

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bakeChunksHlodBatch } from './ChunkHlodBaker.js';

/**
 * 解析命令行参数。
 * @param {string[]} argv - 命令行参数列表。
 * @returns {object} 解析结果。
 */
export function parseBakeChunkHlodArgs(argv) {
  const parsed = {
    manifestPath: '',
    outputDirectory: '',
    targetRatio: 0.25,
    textureSize: 256,
    skipExisting: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      parsed.help = true;
    } else if (token === '--manifest' || token === '-m') {
      parsed.manifestPath = argv[++index] || '';
    } else if (token === '--output' || token === '-o') {
      parsed.outputDirectory = argv[++index] || '';
    } else if (token === '--target-ratio') {
      const value = Number(argv[++index]);
      if (!Number.isFinite(value) || value <= 0 || value >= 1) {
        throw new Error(`非法 --target-ratio 值：${value}（必须在 (0, 1) 区间）`);
      }
      parsed.targetRatio = value;
    } else if (token === '--texture-size') {
      const value = Number(argv[++index]);
      if (![64, 128, 256, 512].includes(value)) {
        throw new Error(`非法 --texture-size 值：${value}（仅支持 64/128/256/512）`);
      }
      parsed.textureSize = value;
    } else if (token === '--skip-existing') {
      parsed.skipExisting = true;
    } else {
      throw new Error(`未识别的命令行参数：${token}`);
    }
  }

  return parsed;
}

/**
 * 打印帮助说明。
 * @returns {void}
 */
function printUsage() {
  console.log([
    'FTCommonTools 离线 100m 区块 HLOD 烘焙工具（bake-chunk-hlod.mjs）',
    '',
    '用法：',
    '  node bake-chunk-hlod.mjs --manifest <chunkList.json> --output <输出目录> [选项]',
    '',
    '选项：',
    '  --target-ratio <0.05..0.95> 目标保留三角面比例（默认 0.25，即压降约 75%）',
    '  --texture-size <256|512>    共享低清 etc1s KTX2 边长（默认 256）',
    '  --skip-existing             产物合法且配置一致时增量跳过',
    '  --help                      显示帮助信息',
  ].join('\n'));
}

/**
 * CLI 执行主入口。
 * @param {string[]} argv - 参数数组。
 * @returns {Promise<number>} 退出码。
 */
export async function runBakeChunkHlodCli(argv = process.argv.slice(2)) {
  const args = parseBakeChunkHlodArgs(argv);
  if (args.help) {
    printUsage();
    return 0;
  }
  if (!args.manifestPath || !args.outputDirectory) {
    printUsage();
    throw new Error('缺少必需参数 --manifest 或 --output');
  }

  const result = await bakeChunksHlodBatch(args);
  const { summary } = result.manifest;
  console.log(
    JSON.stringify({
      ok: true,
      totalChunks: summary.totalChunks,
      bakedCount: summary.bakedCount,
      skippedCount: summary.skippedCount,
      totalSourceDrawCalls: summary.totalSourceDrawCalls,
      totalHlodDrawCalls: summary.totalHlodDrawCalls,
      totalSourceTriangles: summary.totalSourceTriangles,
      totalHlodTriangles: summary.totalHlodTriangles,
      overallReductionRatio: summary.overallReductionRatio,
      totalGlbBytes: summary.totalGlbBytes,
      totalKtx2DiskBytes: summary.totalKtx2DiskBytes,
      manifestWritten: true,
    })
  );
  return 0;
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  runBakeChunkHlodCli().catch((error) => {
    console.error(`[bake-chunk-hlod] 执行失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
