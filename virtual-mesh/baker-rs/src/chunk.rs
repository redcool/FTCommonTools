// chunk.rs — Multi-Core 64m Spatial Chunk Scene Baker + Content-Hash Dirty Incremental Re-Bake.
// Designed for the Agent-Whitebox -> Houdini Procedural Scene -> Incremental Chunk VirtualMesh workflow:
//   - Partitions scene triangles into deterministic 64m x 64m grid chunks;
//   - Computes 128-bit content hash per chunk;
//   - In incremental mode, skips all unchanged chunks and re-bakes ONLY dirty chunk(s) across CPU cores via std::thread::scope!

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::thread;
use std::time::Instant;

use crate::attrs::VertexAttrs;
use crate::dag::build_virtual_mesh_dag;
use crate::ftvm::encode_ftvm_binary;

fn fnv1a_128_chunk(positions: &[[f32; 3]], indices: &[u32]) -> String {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0xaf63dc4c8601ec8c;
    for p in positions {
        for &f in p {
            let b = f.to_bits() as u64;
            h1 = (h1 ^ b).wrapping_mul(0x100000001b3);
            h2 = (h2 ^ b.rotate_left(17)).wrapping_mul(0x100000001b3);
        }
    }
    for &idx in indices {
        h1 = (h1 ^ (idx as u64)).wrapping_mul(0x100000001b3);
        h2 = (h2 ^ ((idx as u64).rotate_left(11))).wrapping_mul(0x100000001b3);
    }
    format!("{:016x}{:016x}", h1, h2)
}

/// Parse previous chunk hashes from chunk-manifest.json (zero external JSON crate needed).
fn load_prev_chunk_hashes(manifest_path: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(text) = fs::read_to_string(manifest_path) else { return map; };
    for line in text.lines() {
        let l = line.trim();
        if let (Some(ki), Some(hi)) = (l.find("\"chunkKey\":\""), l.find("\"contentHash\":\"")) {
            let ks = &l[ki + 12..];
            let hs = &l[hi + 15..];
            if let (Some(ke), Some(he)) = (ks.find('"'), hs.find('"')) {
                map.insert(ks[..ke].to_string(), hs[..he].to_string());
            }
        }
    }
    map
}

pub struct ChunkBakeReport {
    pub chunk_size_m: f32,
    pub total_chunks: usize,
    pub baked_chunks: usize,
    pub skipped_chunks: usize,
    pub total_lod0_tris: u64,
    pub total_clusters: u64,
    pub total_bytes: u64,
    pub elapsed_ms: f64,
    pub baked_keys: Vec<String>,
}

pub fn bake_scene_chunks_parallel(
    positions: &[[f32; 3]],
    indices: &[u32],
    chunk_size_m: f32,
    out_dir: &Path,
    incremental: bool,
    page_budget: usize,
) -> ChunkBakeReport {
    let t0 = Instant::now();
    let _ = fs::create_dir_all(out_dir);
    let cs = chunk_size_m.max(8.0);
    let manifest_path = out_dir.join("chunk-manifest.json");
    let prev_hashes = if incremental { load_prev_chunk_hashes(&manifest_path) } else { HashMap::new() };

    // 1. Partition triangles into deterministic (cx, cz) spatial chunks by triangle centroid
    let mut buckets: HashMap<(i32, i32), Vec<[u32; 3]>> = HashMap::new();
    for tri in indices.chunks_exact(3) {
        let (a, b, c) = (tri[0], tri[1], tri[2]);
        let (pa, pb, pc) = (positions[a as usize], positions[b as usize], positions[c as usize]);
        let mx = (pa[0] + pb[0] + pc[0]) / 3.0;
        let mz = (pa[2] + pb[2] + pc[2]) / 3.0;
        let cx = (mx / cs).floor() as i32;
        let cz = (mz / cs).floor() as i32;
        buckets.entry((cx, cz)).or_default().push([a, b, c]);
    }

    struct ChunkTask {
        key: String,
        cx: i32,
        cz: i32,
        pos: Vec<[f32; 3]>,
        idx: Vec<u32>,
        hash: String,
        dirty: bool,
    }

    let mut tasks: Vec<ChunkTask> = Vec::with_capacity(buckets.len());
    let mut keys_sorted: Vec<(i32, i32)> = buckets.keys().copied().collect();
    keys_sorted.sort_unstable();

    for (cx, cz) in keys_sorted {
        let tris = &buckets[&(cx, cz)];
        let mut remap: HashMap<u32, u32> = HashMap::new();
        let mut cpos: Vec<[f32; 3]> = Vec::new();
        let mut cidx: Vec<u32> = Vec::with_capacity(tris.len() * 3);
        for &[a, b, c] in tris {
            for vi in [a, b, c] {
                let li = *remap.entry(vi).or_insert_with(|| {
                    let id = cpos.len() as u32;
                    cpos.push(positions[vi as usize]);
                    id
                });
                cidx.push(li);
            }
        }
        let key = format!("chunk_{}_{}", cx, cz);
        let hash = fnv1a_128_chunk(&cpos, &cidx);
        let file_exists = out_dir.join(format!("{}.ftvm", key)).exists();
        let dirty = !incremental || !file_exists || prev_hashes.get(&key).map(|h| h != &hash).unwrap_or(true);
        tasks.push(ChunkTask { key, cx, cz, pos: cpos, idx: cidx, hash, dirty });
    }

    // 2. Bake dirty chunks in parallel across available CPU cores using std::thread::scope (0 external crates!)
    let next_task_idx = Mutex::new(0usize);
    let results: Mutex<Vec<(String, i32, i32, String, u32, u32, u64, bool)>> = Mutex::new(Vec::new());
    let workers = thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(tasks.len().max(1));

    thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| {
                loop {
                    let ti = {
                        let mut guard = next_task_idx.lock().unwrap();
                        if *guard >= tasks.len() { break; }
                        let i = *guard;
                        *guard += 1;
                        i
                    };
                    let task = &tasks[ti];
                    let out_path = out_dir.join(format!("{}.ftvm", task.key));
                    if !task.dirty {
                        let sz = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                        results.lock().unwrap().push((
                            task.key.clone(), task.cx, task.cz, task.hash.clone(),
                            (task.idx.len() / 3) as u32, 0, sz, false,
                        ));
                        continue;
                    }
                    let empty_attrs = VertexAttrs::empty();
                    let dag = build_virtual_mesh_dag(&task.pos, &task.idx, &empty_attrs, None);
                    let enc = encode_ftvm_binary(&dag, page_budget);
                    let _ = fs::write(&out_path, &enc.bytes);
                    results.lock().unwrap().push((
                        task.key.clone(), task.cx, task.cz, task.hash.clone(),
                        dag.total_lod0_tris, dag.clusters.len() as u32, enc.bytes.len() as u64, true,
                    ));
                }
            });
        }
    });

    let mut rows = results.into_inner().unwrap();
    rows.sort_by(|a, b| a.0.cmp(&b.0));

    let mut manifest = String::from("{\n  \"schema\": \"ft-virtual-mesh-chunk-manifest-v1\",\n");
    manifest.push_str(&format!("  \"chunkSizeMeters\": {},\n  \"chunks\": [\n", cs));
    let mut baked_chunks = 0usize;
    let mut skipped_chunks = 0usize;
    let mut total_lod0_tris = 0u64;
    let mut total_clusters = 0u64;
    let mut total_bytes = 0u64;
    let mut baked_keys: Vec<String> = Vec::new();

    for (idx, (key, cx, cz, hash, tris, clu, bytes, was_baked)) in rows.iter().enumerate() {
        if *was_baked { baked_chunks += 1; baked_keys.push(key.clone()); } else { skipped_chunks += 1; }
        total_lod0_tris += *tris as u64;
        total_clusters += *clu as u64;
        total_bytes += *bytes;
        let comma = if idx + 1 < rows.len() { "," } else { "" };
        manifest.push_str(&format!(
            "    {{\"chunkKey\":\"{}\",\"cx\":{},\"cz\":{},\"file\":\"{}.ftvm\",\"contentHash\":\"{}\",\"lod0Tris\":{},\"bytes\":{}}}{}\n",
            key, cx, cz, key, hash, tris, bytes, comma
        ));
    }
    manifest.push_str("  ]\n}\n");
    let _ = fs::write(&manifest_path, manifest);

    ChunkBakeReport {
        chunk_size_m: cs,
        total_chunks: rows.len(),
        baked_chunks,
        skipped_chunks,
        total_lod0_tris,
        total_clusters,
        total_bytes,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        baked_keys,
    }
}
