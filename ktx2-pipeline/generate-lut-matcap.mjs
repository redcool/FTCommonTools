#!/usr/bin/env node
// generate-lut-matcap.mjs — 废土双舞台 ColorGrading Strip LUT（256×16 无 Mip）与 MatCap（64×64）离线生成 CLI。
// 用法：
//   node generate-lut-matcap.mjs --luts-dir <LUT输出目录> --matcaps-dir <MatCap输出目录> [--skip-existing]

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateLutKtx2Set,
  generateMatcapKtx2Set,
} from './LutAndMatcapGenerator.js';

export function parseGenerateLutMatcapCliArgs(argv) {
  const parsed = {
    lutsDir: '',
    matcapsDir: '',
    matcapSize: 64,
    useNativeAstc: false,
    skipExisting: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      parsed.help = true;
    } else if (token === '--luts-dir') {
      parsed.lutsDir = argv[++i] || '';
    } else if (token === '--matcaps-dir') {
      parsed.matcapsDir = argv[++i] || '';
    } else if (token === '--matcap-size') {
      parsed.matcapSize = Number(argv[++i]) || 64;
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
    'FTCommonTools 离线废土 LUT 与 MatCap 生成工具（generate-lut-matcap.mjs）',
    '',
    '用法：',
    '  node generate-lut-matcap.mjs --luts-dir <目录> --matcaps-dir <目录> [--skip-existing]',
    '',
    '选项：',
    '  --luts-dir <目录>      输出 4 套 256×16 无 Mip Strip LUT 及 lut-manifest.json',
    '  --matcaps-dir <目录>   输出 3 套 64×64 低饱和废土 MatCap 及 matcap-manifest.json',
    '  --matcap-size <整数>   MatCap 边长（默认 64）',
    '  --skip-existing        若目标 .ktx2 合法则增量跳过',
  ].join('\n'));
}

export async function runGenerateLutMatcapCli(argv = process.argv.slice(2)) {
  const args = parseGenerateLutMatcapCliArgs(argv);
  if (args.help) {
    printUsage();
    return 0;
  }
  if (!args.lutsDir && !args.matcapsDir) {
    printUsage();
    throw new Error('至少需要提供 --luts-dir 或 --matcaps-dir 之一');
  }

  const output = { ok: true };
  if (args.lutsDir) {
    const lutResult = await generateLutKtx2Set({
      outputDir: args.lutsDir,
      skipExisting: args.skipExisting,
    });
    output.luts = lutResult.manifest.summary;
  }
  if (args.matcapsDir) {
    const matcapResult = await generateMatcapKtx2Set({
      outputDir: args.matcapsDir,
      size: args.matcapSize,
      useNativeAstc: args.useNativeAstc,
      skipExisting: args.skipExisting,
    });
    output.matcaps = matcapResult.manifest.summary;
  }

  console.log(JSON.stringify(output));
  return 0;
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  runGenerateLutMatcapCli().catch((error) => {
    console.error(`[generate-lut-matcap] 执行失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
