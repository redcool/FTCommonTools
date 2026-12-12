#!/usr/bin/env node
// pack-ktx2.mjs — FTCommonTools 离线 KTX2 纹理打包与法线 XY 双通道预处理 CLI。
// 用法：
//   node pack-ktx2.mjs --input <源图或目录> --output <目标ktx2或目录> [--profile uastc|etc1s] [--type auto|albedo|normal|orm|dual_normal] [--astc-block 4x4|6x6|8x8] [--detail-normal <路径>] [--skip-existing] [--fallback-js] [--manifest <路径>]

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packTexturesBatch } from './Ktx2TexturePacker.js';

/**
 * 解析 CLI 命令行参数。
 * @param {string[]} argv - 命令行参数列表（不含 node 与脚本路径）。
 * @returns {object} 解析后的参数对象。
 */
export function parsePackKtx2CliArgs(argv) {
  const parsed = {
    input: '',
    output: '',
    profile: 'uastc',
    textureType: 'auto',
    astcBlock: null,
    detailNormalPath: null,
    toolsBinDir: null,
    skipExisting: false,
    fallbackJs: false,
    manifestPath: null,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      parsed.help = true;
    } else if (token === '--input' || token === '-i') {
      parsed.input = argv[++index] || '';
    } else if (token === '--output' || token === '-o') {
      parsed.output = argv[++index] || '';
    } else if (token === '--profile' || token === '-p') {
      parsed.profile = argv[++index] || 'uastc';
    } else if (token === '--type' || token === '-t') {
      parsed.textureType = argv[++index] || 'auto';
    } else if (token === '--astc-block') {
      parsed.astcBlock = argv[++index] || null;
    } else if (token === '--detail-normal') {
      parsed.detailNormalPath = argv[++index] || null;
    } else if (token === '--tools-bin') {
      parsed.toolsBinDir = argv[++index] || null;
    } else if (token === '--manifest' || token === '-m') {
      parsed.manifestPath = argv[++index] || null;
    } else if (token === '--skip-existing') {
      parsed.skipExisting = true;
    } else if (token === '--fallback-js') {
      parsed.fallbackJs = true;
    } else {
      throw new Error(`未识别的命令行参数：${token}`);
    }
  }

  return parsed;
}

/**
 * 打印 CLI 使用说明。
 * @returns {void}
 */
function printUsage() {
  console.log([
    'FTCommonTools 离线 KTX2 纹理打包工具（pack-ktx2.mjs）',
    '',
    '用法：',
    '  node pack-ktx2.mjs --input <文件或目录> --output <ktx2文件或目录> [选项]',
    '',
    '选项：',
    '  --profile <uastc|etc1s>                       编码档位（默认 uastc）',
    '  --type <auto|albedo|normal|orm|dual_normal>   纹理语义类型（默认 auto，按文件名自动推断）',
    '  --astc-block <4x4|6x6|8x8>                    移动端 ASTC 块规格（dual_normal 强锁 4x4，拒绝 6x6/8x8）',
    '  --detail-normal <路径>                        当 --type dual_normal 时指定第二张细节法线图（写入 BA 通道）',
    '  --tools-bin <目录>                            显式指定原生 CLI 工具目录（默认自动探测 FT_TOOLS_BIN_DIR -> ../tools-bin -> PATH）',
    '  --skip-existing                               若目标 .ktx2 合法且不早于源文件则增量跳过',
    '  --fallback-js                   强制走零外部依赖的确定性纯 JS 离线回退打包',
    '  --manifest <路径>               输出 ktx2-manifest.json 路径（目录模式默认写至输出目录）',
    '  --help                          显示帮助信息',
  ].join('\n'));
}

/**
 * CLI 主入口函数。
 * @param {string[]} argv - 命令行参数数组。
 * @returns {Promise<number>} 进程退出码。
 */
export async function runPackKtx2Cli(argv = process.argv.slice(2)) {
  const args = parsePackKtx2CliArgs(argv);
  if (args.help) {
    printUsage();
    return 0;
  }
  if (!args.input || !args.output) {
    printUsage();
    throw new Error('缺少必需参数 --input 或 --output');
  }
  if (!['uastc', 'etc1s'].includes(args.profile)) {
    throw new Error(`非法 --profile 值：${args.profile}（仅支持 uastc | etc1s）`);
  }
  if (!['auto', 'albedo', 'normal', 'orm', 'dual_normal'].includes(args.textureType)) {
    throw new Error(`非法 --type 值：${args.textureType}（仅支持 auto | albedo | normal | orm | dual_normal）`);
  }
  if (args.astcBlock && !['4x4', '6x6', '8x8'].includes(args.astcBlock.toLowerCase())) {
    throw new Error(`非法 --astc-block 值：${args.astcBlock}（仅支持 4x4 | 6x6 | 8x8）`);
  }

  const result = await packTexturesBatch(args);
  const { summary } = result.manifest;
  console.log(
    JSON.stringify({
      ok: true,
      totalTextures: summary.totalTextures,
      packedCount: summary.packedCount,
      skippedCount: summary.skippedCount,
      encodersUsed: summary.encodersUsed,
      totalDiskBytes: summary.totalDiskBytes,
      totalRgba8Bytes: summary.totalRgba8Bytes,
      totalBc7Bytes: summary.totalBc7Bytes,
      totalAstc4x4Bytes: summary.totalAstc4x4Bytes,
      totalAstc6x6Bytes: summary.totalAstc6x6Bytes,
      totalAstc8x8Bytes: summary.totalAstc8x8Bytes,
      overallVramSavingRatio: summary.overallVramSavingRatio,
      manifestWritten: Boolean(result.manifestPath),
    })
  );
  return 0;
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  runPackKtx2Cli().catch((error) => {
    console.error(`[pack-ktx2] 执行失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
