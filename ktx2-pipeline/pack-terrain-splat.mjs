#!/usr/bin/env node
// pack-terrain-splat.mjs — FTCommonTools Phase F1 地形 BaseMap + 4-Splat 双档 KTX2 套图离线打包 CLI。
// 用法：
//   node pack-terrain-splat.mjs --biome wasteland_steelbone --output <输出目录> [--tier both|low_power|full_pbr] [--base-size 512] [--splat-size 512] [--skip-existing]

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packTerrainSplatSet } from './TerrainSplatPacker.js';

/**
 * 解析命令行参数。
 * @param {string[]} argv - 命令行参数列表。
 * @returns {object} 解析后的参数对象。
 */
export function parsePackTerrainSplatArgs(argv) {
  const parsed = {
    biomeId: 'wasteland_steelbone',
    outputDirectory: '',
    configPath: null,
    tier: 'both',
    baseMapSize: 512,
    splatSize: 512,
    weightSize: 512,
    ormChannelOrder: 'ORM',
    weightProfile: 'uastc',
    skipExisting: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      parsed.help = true;
    } else if (token === '--biome' || token === '-b') {
      parsed.biomeId = argv[++index] || 'wasteland_steelbone';
    } else if (token === '--output' || token === '-o') {
      parsed.outputDirectory = argv[++index] || '';
    } else if (token === '--config' || token === '-c') {
      parsed.configPath = argv[++index] || null;
    } else if (token === '--tier') {
      parsed.tier = argv[++index] || 'both';
    } else if (token === '--base-size') {
      parsed.baseMapSize = Number(argv[++index]);
    } else if (token === '--splat-size') {
      parsed.splatSize = Number(argv[++index]);
    } else if (token === '--weight-size') {
      parsed.weightSize = Number(argv[++index]);
    } else if (token === '--orm-order') {
      parsed.ormChannelOrder = argv[++index] || 'ORM';
    } else if (token === '--weight-profile') {
      parsed.weightProfile = argv[++index] || 'uastc';
    } else if (token === '--skip-existing') {
      parsed.skipExisting = true;
    } else {
      throw new Error(`未识别的命令行参数：${token}`);
    }
  }

  return parsed;
}

/**
 * 打印帮助信息。
 * @returns {void}
 */
function printUsage() {
  console.log([
    'FTCommonTools 地形 BaseMap + 4-Splat 双档 KTX2 打包工具（pack-terrain-splat.mjs）',
    '',
    '用法：',
    '  node pack-terrain-splat.mjs --biome <生态ID> --output <输出目录> [选项]',
    '',
    '选项：',
    '  --config <json>            可选外部套图配方 JSON（指定自定义 4 层贴图路径）',
    '  --tier <both|low_power|full_pbr> 输出档位（默认 both，同时生成并索引省电/高配双档）',
    '  --base-size <512|1024>     BaseMap 分辨率（默认 512）',
    '  --splat-size <256|512|1024> 4 层细节图分辨率（默认 512）',
    '  --weight-size <256|512>    4 通道权重图分辨率（默认 512，强制 uastc 与 R+G+B+A=255）',
    '  --skip-existing            已存在合法套图时增量跳过',
    '  --help                     显示帮助',
  ].join('\n'));
}

/**
 * CLI 主入口。
 * @param {string[]} argv - 参数数组。
 * @returns {Promise<number>} 进程退出码。
 */
export async function runPackTerrainSplatCli(argv = process.argv.slice(2)) {
  const args = parsePackTerrainSplatArgs(argv);
  if (args.help) {
    printUsage();
    return 0;
  }
  if (!args.outputDirectory) {
    printUsage();
    throw new Error('缺少必需参数 --output');
  }

  let configOverrides = {};
  if (args.configPath) {
    const resolvedConfig = path.resolve(args.configPath);
    const configDir = path.dirname(resolvedConfig);
    const rawConfig = JSON.parse(await readFile(resolvedConfig, 'utf8'));
    const resolveOptPath = (rel) => (rel ? (path.isAbsolute(rel) ? rel : path.resolve(configDir, rel)) : null);
    configOverrides = {
      ...rawConfig,
      baseAlbedoPath: resolveOptPath(rawConfig.baseAlbedoPath),
      splatWeightPath: resolveOptPath(rawConfig.splatWeightPath),
      layers: Array.isArray(rawConfig.layers)
        ? rawConfig.layers.map((layer) => ({
          ...layer,
          albedoPath: resolveOptPath(layer.albedoPath),
          normalPath: resolveOptPath(layer.normalPath),
          ormPath: resolveOptPath(layer.ormPath),
        }))
        : undefined,
    };
  }

  const result = await packTerrainSplatSet({
    ...configOverrides,
    biomeId: args.biomeId,
    outputDirectory: args.outputDirectory,
    tier: args.tier,
    baseMapSize: args.baseMapSize,
    splatSize: args.splatSize,
    weightSize: args.weightSize,
    ormChannelOrder: args.ormChannelOrder,
    weightProfile: args.weightProfile,
    skipExisting: args.skipExisting,
  });

  console.log(
    JSON.stringify({
      ok: true,
      biomeId: result.manifest.biomeId,
      ormChannelOrder: result.manifest.ormChannelOrder,
      totalTextures: result.manifest.summary.totalTextures,
      packedCount: result.manifest.summary.packedCount,
      skippedCount: result.manifest.summary.skippedCount,
      lowPowerVramBytes: result.manifest.summary.lowPowerVramBytes,
      lowPowerWithin3Mb: result.manifest.tiers.low_power.within3MbBudget,
      fullPbrVramBytes: result.manifest.summary.fullPbrVramBytes,
      fullPbrVramSavingRatio: result.manifest.summary.fullPbrVramSavingRatio,
      manifestWritten: true,
    })
  );
  return 0;
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  runPackTerrainSplatCli().catch((error) => {
    console.error(`[pack-terrain-splat] 执行失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
