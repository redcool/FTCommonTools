#!/usr/bin/env node
// ft-vm-bake.mjs — 独立 Agent 友好 VirtualMesh (.ftvm v2) 命令行烘焙工具（支持单资产 GLB/JSON/stdin/Rust程序化 + 64m 场景分块全烘焙 + 内容哈希增量重烘 + 资产体检，FTCommonTools v0.2.3.0 · <=275L）。
// 零外部依赖，严格 JSON 输入/输出，供人类美术管线、CI 与任意 AI Agent 一键传参调用！

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildVirtualMeshDagToFtvm } from './VirtualMeshDagBuilder.js';
import { parseFtvgHeaderAndTables } from './FtvmBinaryFormat.js';
import { extractMergedMeshFromGlb } from './FtvmGlbReader.js';
import { runRustVirtualMeshBaker } from './bake-virtual-mesh.mjs';

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function validateRawMesh(mesh, label) {
  if (!mesh?.positions || !mesh?.indices) throw new Error(`${label} 缺少 positions/indices`);
  if (mesh.positions.length < 9 || mesh.positions.length % 3 !== 0) throw new Error(`${label} positions 长度非法（须为 3 的倍数且 >=9）`);
  if (mesh.indices.length < 3 || mesh.indices.length % 3 !== 0) throw new Error(`${label} indices 长度非法（须为 3 的倍数且 >=3）`);
  return mesh;
}

function loadMeshInput(inputPath, stdinMesh = null) {
  if (stdinMesh) {
    return validateRawMesh({
      positions: new Float32Array(stdinMesh.positions),
      indices: new Uint32Array(stdinMesh.indices),
      uvs: Array.isArray(stdinMesh.uvs) ? new Float32Array(stdinMesh.uvs) : null,
    }, 'stdin_json');
  }
  const abs = path.resolve(inputPath);
  const ext = path.extname(abs).toLowerCase();
  if (ext === '.glb') return validateRawMesh(extractMergedMeshFromGlb(fs.readFileSync(abs)), abs);
  if (ext === '.json') {
    const obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!Array.isArray(obj.positions) || !Array.isArray(obj.indices)) throw new Error(`JSON 网格缺少 positions/indices: ${abs}`);
    return validateRawMesh({
      positions: new Float32Array(obj.positions),
      indices: new Uint32Array(obj.indices),
      uvs: Array.isArray(obj.uvs) ? new Float32Array(obj.uvs) : null,
    }, abs);
  }
  throw new Error(`不支持的输入格式（仅支持 .glb / .json / procedural / --stdin-json）: ${abs}`);
}

function transformAndMergeMeshes(items) {
  const posOut = [], uvOut = [], idxOut = [];
  let hasUv = false;
  for (const it of items) {
    const base = posOut.length / 3;
    const px = it.position?.[0] || 0, py = it.position?.[1] || 0, pz = it.position?.[2] || 0;
    const sc = it.scale != null ? Number(it.scale) : 1.0;
    const ry = Number(it.rotationY || 0), c = Math.cos(ry), s = Math.sin(ry);
    const p = it.mesh.positions;
    const vCnt = p.length / 3;
    if (it.mesh.uvs && it.mesh.uvs.length >= vCnt * 2) hasUv = true;
    for (let i = 0; i < vCnt; i += 1) {
      const lx = p[i * 3] * sc, ly = p[i * 3 + 1] * sc, lz = p[i * 3 + 2] * sc;
      posOut.push(px + lx * c + lz * s, py + ly, pz - lx * s + lz * c);
      if (it.mesh.uvs && i * 2 + 1 < it.mesh.uvs.length) uvOut.push(it.mesh.uvs[i * 2], it.mesh.uvs[i * 2 + 1]);
      else uvOut.push(lx * 0.25, lz * 0.25);
    }
    const idx = it.mesh.indices;
    for (let k = 0; k < idx.length; k += 1) idxOut.push(base + idx[k]);
  }
  return { positions: new Float32Array(posOut), indices: new Uint32Array(idxOut), uvs: hasUv ? new Float32Array(uvOut) : null };
}

/** 体检 .ftvm v2 二进制或 chunk-manifest.json 并返回结构化 JSON 摘要。 */
export function inspectFtvmPath(inputPath) {
  const abs = path.resolve(inputPath);
  if (abs.toLowerCase().endsWith('.json')) {
    const manifest = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return { ok: true, mode: 'inspect', kind: 'scene_manifest', path: abs, ...manifest };
  }
  const bytes = fs.readFileSync(abs);
  const parsed = parseFtvgHeaderAndTables(bytes);
  const rootPages = parsed.pageTable.filter((p) => p.lodMax >= parsed.header.maxLodLevel).length;
  return {
    ok: true, mode: 'inspect', kind: 'ftvm_asset', path: abs,
    version: parsed.header.version,
    hasUv: parsed.header.hasUv,
    clusterCount: parsed.header.clusterCount,
    maxLodLevel: parsed.header.maxLodLevel,
    totalLod0Tris: parsed.header.totalLod0Tris,
    pageCount: parsed.pageTable.length,
    rootPageCount: rootPages,
    byteLength: bytes.byteLength,
    sha256: sha256Hex(bytes),
    pages: parsed.pageTable.map((p, idx) => ({
      pageId: idx, byteOffset: p.byteOffset, byteLength: p.byteLength,
      lodMin: p.lodMin, lodMax: p.lodMax, isRoot: p.lodMax >= parsed.header.maxLodLevel,
    })),
  };
}

/** 统一编程与 CLI 核心入口：支持 asset / scene / incremental / inspect 四模式。 */
export function runVirtualMeshBakeTool(options = {}) {
  const t0 = performance.now();
  const mode = String(options.mode || 'asset').toLowerCase();

  if (mode === 'inspect') {
    if (!options.input) throw new Error('inspect 模式必须指定 --input <file.ftvm|chunk-manifest.json>');
    return inspectFtvmPath(options.input);
  }

  if (mode === 'asset') {
    if (!options.output) throw new Error('asset 模式必须指定 --output <out.ftvm>');
    const outAbs = path.resolve(options.output);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    if (options.input === 'procedural') {
      const res = runRustVirtualMeshBaker({
        mode: 'asset', outputPath: outAbs,
        subdiv: Number(options.subdiv || 4), displace: Number(options.displace || 0.14),
      });
      return { ...res, mode: 'asset', engine: 'rust_native', elapsedMs: Number((performance.now() - t0).toFixed(2)) };
    }
    const mesh = loadMeshInput(options.input, options.stdinMesh || null);
    const ftvmBytes = buildVirtualMeshDagToFtvm({
      positions: mesh.positions,
      indices: mesh.indices,
      uvs: mesh.uvs || null,
      pageBudgetBytes: Number(options.pageBytes || 32768),
    });
    fs.writeFileSync(outAbs, ftvmBytes);
    const parsed = parseFtvgHeaderAndTables(ftvmBytes);
    return {
      ok: true, mode: 'asset', engine: 'isomorphic_qem_dag',
      input: options.input || 'stdin_json', output: outAbs,
      version: parsed.header.version, clusterCount: parsed.header.clusterCount,
      maxLodLevel: parsed.header.maxLodLevel, lod0Tris: parsed.header.totalLod0Tris,
      pageCount: parsed.pageTable.length, byteLength: ftvmBytes.byteLength,
      sha256: sha256Hex(ftvmBytes), elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  if (mode === 'scene' || mode === 'incremental') {
    if (!options.outDir) throw new Error(`${mode} 模式必须指定 --out-dir <dir>`);
    const outDirAbs = path.resolve(options.outDir);
    fs.mkdirSync(outDirAbs, { recursive: true });

    // 未给 manifest JSON 时自动直走 Rust 1.95 多核 64m 场景分块烘焙器
    if (!options.manifest) {
      const [dcx, dcz] = String(options.dirtyChunk || '0,0').split(',').map(Number);
      const res = runRustVirtualMeshBaker({
        mode, outDir: outDirAbs, subdiv: Number(options.subdiv || 3),
        chunkSize: Number(options.chunkSize || 64), dirtyCx: dcx || 0, dirtyCz: dcz || 0,
      });
      return { ...res, mode, engine: 'rust_native', elapsedMs: Number((performance.now() - t0).toFixed(2)) };
    }

    const manifestAbs = path.resolve(options.manifest);
    const manifestDir = path.dirname(manifestAbs);
    const sceneSpec = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
    const chunkSize = Math.max(8, Number(options.chunkSize || sceneSpec.chunkSize || 64));
    const pageBytes = Number(options.pageBytes || sceneSpec.pageBudgetBytes || 32768);
    const manifestOutPath = path.join(outDirAbs, 'chunk-manifest.json');
    const prevManifest = mode === 'incremental' && fs.existsSync(manifestOutPath)
      ? JSON.parse(fs.readFileSync(manifestOutPath, 'utf8'))
      : null;
    const prevChunkMap = new Map((prevManifest?.chunks || []).map((c) => [c.key, c]));
    const forcedDirtySet = new Set(options.dirtyChunks ? String(options.dirtyChunks).split(';').map((s) => s.trim()).filter(Boolean) : []);

    // 将场景物体按 (cx, cz) 64m 空间网格归桶
    const meshCache = new Map();
    const buckets = new Map();
    for (const obj of sceneSpec.objects || []) {
      const pos = obj.position || [0, 0, 0];
      const cx = Math.floor((pos[0] || 0) / chunkSize);
      const cz = Math.floor((pos[2] || 0) / chunkSize);
      const key = `chunk_${cx}_${cz}`;
      let mesh = null, meshHash = '';
      if (obj.mesh) {
        const mPath = path.resolve(manifestDir, obj.mesh);
        if (!meshCache.has(mPath)) {
          const loaded = loadMeshInput(mPath);
          meshCache.set(mPath, { mesh: loaded, hash: sha256Hex(fs.readFileSync(mPath)) });
        }
        ({ mesh, hash: meshHash } = meshCache.get(mPath));
      } else if (Array.isArray(obj.positions) && Array.isArray(obj.indices)) {
        mesh = { positions: new Float32Array(obj.positions), indices: new Uint32Array(obj.indices) };
        meshHash = sha256Hex(JSON.stringify([obj.positions.length, obj.indices.length, obj.positions[0], obj.positions[obj.positions.length - 1]]));
      } else {
        throw new Error(`场景对象 ${obj.id || '?'} 缺少 mesh 路径或 positions/indices`);
      }
      if (!buckets.has(key)) buckets.set(key, { key, cx, cz, items: [] });
      buckets.get(key).items.push({ id: obj.id || '', position: pos, rotationY: obj.rotationY || 0, scale: obj.scale ?? 1, mesh, meshHash });
    }

    const chunks = [], bakedKeys = [], skippedKeys = [];
    for (const [key, bucket] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const contentHash = sha256Hex(JSON.stringify(bucket.items.map((x) => [x.id, x.meshHash, x.position, x.rotationY, x.scale])));
      const fileName = `${key}.ftvm`;
      const filePath = path.join(outDirAbs, fileName);
      const prev = prevChunkMap.get(key);
      const isForced = forcedDirtySet.has(key) || forcedDirtySet.has(`${bucket.cx},${bucket.cz}`);
      if (mode === 'incremental' && !isForced && prev && prev.contentHash === contentHash && fs.existsSync(filePath)) {
        chunks.push(prev);
        skippedKeys.push(key);
        continue;
      }
      const merged = transformAndMergeMeshes(bucket.items);
      const ftvmBytes = buildVirtualMeshDagToFtvm({ positions: merged.positions, indices: merged.indices, uvs: merged.uvs || null, pageBudgetBytes: pageBytes });
      fs.writeFileSync(filePath, ftvmBytes);
      const parsed = parseFtvgHeaderAndTables(ftvmBytes);
      chunks.push({
        key, cx: bucket.cx, cz: bucket.cz, file: fileName, contentHash,
        objectCount: bucket.items.length, lod0Tris: parsed.header.totalLod0Tris,
        clusterCount: parsed.header.clusterCount, maxLodLevel: parsed.header.maxLodLevel,
        pageCount: parsed.pageTable.length, byteLength: ftvmBytes.byteLength,
      });
      bakedKeys.push(key);
    }

    const outManifest = { schemaVersion: 1, chunkSize, totalChunks: chunks.length, chunks };
    fs.writeFileSync(manifestOutPath, JSON.stringify(outManifest, null, 2));
    return {
      ok: true, mode, engine: 'isomorphic_scene_chunk_baker', outDir: outDirAbs, manifestPath: manifestOutPath,
      chunkSize, totalChunks: chunks.length, bakedChunks: bakedKeys.length, skippedChunks: skippedKeys.length,
      bakedKeys, skippedKeys, elapsedMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
  throw new Error(`未知 mode: ${mode}（支持 asset | scene | incremental | inspect）`);
}

function parseCliArgs(argv) {
  const opts = { mode: 'asset', json: true };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--stdin-json') opts.stdinJson = true;
    else if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--input' || a === '-i') opts.input = argv[++i];
    else if (a === '--output' || a === '-o') opts.output = argv[++i];
    else if (a === '--manifest' || a === '-m') opts.manifest = argv[++i];
    else if (a === '--out-dir') opts.outDir = argv[++i];
    else if (a === '--chunk-size') opts.chunkSize = Number(argv[++i]);
    else if (a === '--page-bytes') opts.pageBytes = Number(argv[++i]);
    else if (a === '--dirty-chunk' || a === '--dirty-chunks') { opts.dirtyChunk = argv[++i]; opts.dirtyChunks = opts.dirtyChunk; }
    else if (a === '--subdiv') opts.subdiv = Number(argv[++i]);
    else if (a === '--displace') opts.displace = Number(argv[++i]);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'ft-vm-bake — FTCommonTools VirtualMesh (.ftvm v2) 独立命令行烘焙工具（Agent & 美术管线通用）',
      '用法:',
      '  ft-vm-bake --mode asset --input <mesh.glb|mesh.json|procedural> --output <out.ftvm> [--page-bytes 32768]',
      '  ft-vm-bake --mode asset --stdin-json --output <out.ftvm>   (从 stdin 传入 {"positions":[...],"indices":[...]})',
      '  ft-vm-bake --mode scene --manifest <scene.json> --out-dir <chunksDir> [--chunk-size 64]',
      '  ft-vm-bake --mode incremental --manifest <scene.json> --out-dir <chunksDir> [--dirty-chunks 0,0]',
      '  ft-vm-bake --mode inspect --input <asset.ftvm|chunk-manifest.json>',
    ].join('\n'));
    process.exit(0);
  }
  if (opts.stdinJson) {
    const chunks = [];
    for await (const ch of process.stdin) chunks.push(ch);
    opts.stdinMesh = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  try {
    const result = runVirtualMeshBakeTool(opts);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2)}\n`);
    process.exit(1);
  }
}
