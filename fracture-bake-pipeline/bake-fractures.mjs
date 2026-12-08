// bake-fractures.mjs — M1.3-B 离线预破碎 VAT 烘焙 CLI 入口。
// 用法示例：
//   node bake-fractures.mjs --shared-root ../../SharedAssets --manifest fracture-manifest.json --skip-existing --update-catalog
//   node bake-fractures.mjs --shared-root ../../SharedAssets --asset-id synty-apocalypse/SM_Prop_Barrel_01 --name barrel_fracture --pieces 12 --frames 48 --update-catalog

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bakeFracturesBatch } from './FractureBakeOrchestrator.js';

function parseCliArgs(argv) {
  const opts = {
    sharedRoot: '',
    outputDir: '',
    manifest: '',
    assetId: '',
    name: '',
    input: '',
    mode: 'auto',
    encoding: 'float16',
    pieces: 12,
    frames: 48,
    fps: 30,
    impulse: 4.5,
    seed: 20261209,
    skipExisting: true,
    force: false,
    updateCatalog: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--shared-root' && argv[i + 1]) opts.sharedRoot = argv[++i];
    else if (tok === '--output-dir' && argv[i + 1]) opts.outputDir = argv[++i];
    else if (tok === '--manifest' && argv[i + 1]) opts.manifest = argv[++i];
    else if (tok === '--asset-id' && argv[i + 1]) opts.assetId = argv[++i];
    else if (tok === '--name' && argv[i + 1]) opts.name = argv[++i];
    else if (tok === '--input' && argv[i + 1]) opts.input = argv[++i];
    else if (tok === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (tok === '--encoding' && argv[i + 1]) opts.encoding = argv[++i];
    else if (tok === '--pieces' && argv[i + 1]) opts.pieces = parseInt(argv[++i], 10) || 12;
    else if (tok === '--frames' && argv[i + 1]) opts.frames = parseInt(argv[++i], 10) || 48;
    else if (tok === '--fps' && argv[i + 1]) opts.fps = parseInt(argv[++i], 10) || 30;
    else if (tok === '--impulse' && argv[i + 1]) opts.impulse = Number(argv[++i]) || 4.5;
    else if (tok === '--seed' && argv[i + 1]) opts.seed = parseInt(argv[++i], 10) || 20261209;
    else if (tok === '--skip-existing') opts.skipExisting = true;
    else if (tok === '--force') {
      opts.force = true;
      opts.skipExisting = false;
    } else if (tok === '--update-catalog') opts.updateCatalog = true;
    else if (tok === '--json') opts.json = true;
  }
  return opts;
}

async function runCliIfDirect() {
  const currentFilePath = fileURLToPath(import.meta.url);
  if (process.argv[1] && path.resolve(process.argv[1]) !== path.resolve(currentFilePath)) {
    return;
  }

  const opts = parseCliArgs(process.argv.slice(2));
  let targets = [];

  if (opts.manifest) {
    const manifestData = JSON.parse(await readFile(path.resolve(opts.manifest), 'utf8'));
    targets = Array.isArray(manifestData.targets) ? manifestData.targets : [];
  } else if (opts.name) {
    let sourceGlbRelative = '';
    if (opts.assetId && opts.sharedRoot && !opts.input) {
      const catPath = path.join(path.resolve(opts.sharedRoot), 'catalog.json');
      if (existsSync(catPath)) {
        const cat = JSON.parse(await readFile(catPath, 'utf8'));
        const entry = (cat.entries || []).find((e) => e.id === opts.assetId);
        if (entry) sourceGlbRelative = entry.glbPath || entry.outputPath || '';
      }
    }
    targets = [
      {
        name: opts.name,
        sourceAssetId: opts.assetId,
        inputGlbPath: opts.input || undefined,
        sourceGlbRelative,
        pieces: opts.pieces,
        frames: opts.frames,
        fps: opts.fps,
        impulse: opts.impulse,
        seed: opts.seed,
      },
    ];
  } else {
    process.stderr.write(
      '用法：node bake-fractures.mjs --shared-root <SharedAssets目录> (--manifest <json> | --name <名称> --asset-id <id>) [--mode auto|blender|deterministic] [--encoding float16|float32] [--skip-existing] [--force] [--update-catalog]\n'
    );
    process.exitCode = 1;
    return;
  }

  const summary = await bakeFracturesBatch({
    sharedRoot: opts.sharedRoot,
    outputDir: opts.outputDir,
    targets,
    mode: opts.mode,
    encoding: opts.encoding,
    skipExisting: opts.skipExisting,
    force: opts.force,
    updateCatalog: opts.updateCatalog,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[fracture-bake-pipeline] 烘焙完成：总计 ${summary.totalProcessed} 件（新烘 ${summary.bakedCount} / 查库跳过 ${summary.skippedCount}）\n`
    );
    for (const r of summary.results) {
      process.stdout.write(
        `  - ${r.fractureId} [${r.status}/${r.mode}]: ${r.pieceCount} pcs × ${r.frameCount}f @ ${r.fps}fps (${r.encoding}, fvat=${(r.fvatByteSize / 1024).toFixed(1)}KB, glb=${(r.piecesByteSize / 1024).toFixed(1)}KB, maxDisp=${r.maxDisplacement}m)\n`
      );
    }
  }
}

runCliIfDirect().catch((err) => {
  process.stderr.write(`[fracture-bake-pipeline] ERROR: ${err.message}\n`);
  process.exitCode = 1;
});
