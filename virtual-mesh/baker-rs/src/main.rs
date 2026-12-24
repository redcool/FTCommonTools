// main.rs — ft-virtual-mesh-baker CLI (Rust 1.95, 0 external crates).
// Modes:
//   --mode asset       : Single-object .obj or procedural high-poly mesh -> .ftvm
//   --mode scene       : Multi-core 64m spatial chunk grid full-scene bake -> out-dir/chunk_*.ftvm + chunk-manifest.json
//   --mode incremental : Content-hash dirty check, re-baking ONLY modified 64m chunk(s)!

mod attrs;
mod chunk;
mod dag;
mod ftvm;
mod gltf;
mod qem;

use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

use crate::attrs::{generate_auto_uv0, VertexAttrs};
use crate::gltf::{load_gltf_or_glb, LoadedMesh};

fn generate_displaced_icosphere(subdiv: u32, radius: f32, displace: f32, seed_offset: f32) -> (Vec<[f32; 3]>, Vec<u32>) {
    let t = (1.0 + 5.0f32.sqrt()) * 0.5;
    let raw_v = [
        [-1.0, t, 0.0], [1.0, t, 0.0], [-1.0, -t, 0.0], [1.0, -t, 0.0],
        [0.0, -1.0, t], [0.0, 1.0, t], [0.0, -1.0, -t], [0.0, 1.0, -t],
        [t, 0.0, -1.0], [t, 0.0, 1.0], [-t, 0.0, -1.0], [-t, 0.0, 1.0],
    ];
    let norm = |p: [f32; 3]| -> [f32; 3] {
        let l = (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt().max(1e-6);
        [p[0] / l, p[1] / l, p[2] / l]
    };
    let mut verts: Vec<[f32; 3]> = raw_v.into_iter().map(norm).collect();
    let mut tris: Vec<[u32; 3]> = vec![
        [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
        [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
        [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
        [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
    ];
    for _ in 0..subdiv.min(7) {
        let mut mid_cache: HashMap<(u32, u32), u32> = HashMap::new();
        let mut next_tris: Vec<[u32; 3]> = Vec::with_capacity(tris.len() * 4);
        let mut get_mid = |a: u32, b: u32, verts: &mut Vec<[f32; 3]>| -> u32 {
            let key = if a < b { (a, b) } else { (b, a) };
            *mid_cache.entry(key).or_insert_with(|| {
                let (pa, pb) = (verts[a as usize], verts[b as usize]);
                let m = norm([(pa[0] + pb[0]) * 0.5, (pa[1] + pb[1]) * 0.5, (pa[2] + pb[2]) * 0.5]);
                let id = verts.len() as u32;
                verts.push(m);
                id
            })
        };
        for [a, b, c] in tris {
            let ab = get_mid(a, b, &mut verts);
            let bc = get_mid(b, c, &mut verts);
            let ca = get_mid(c, a, &mut verts);
            next_tris.push([a, ab, ca]);
            next_tris.push([b, bc, ab]);
            next_tris.push([c, ca, bc]);
            next_tris.push([ab, bc, ca]);
        }
        tris = next_tris;
    }
    for v in &mut verts {
        let (x, y, z) = (v[0], v[1], v[2]);
        let f1 = (x * 5.0 + y * 3.0 + seed_offset).sin() * (z * 4.0 - y * 2.0).cos();
        let f2 = (x * 13.0 - z * 11.0).sin() * (y * 9.0 + x * 7.0 + seed_offset).cos() * 0.4;
        let r = radius * (1.0 + displace * (f1 * 0.65 + f2 * 0.35));
        v[0] = x * r; v[1] = y * r; v[2] = z * r;
    }
    let mut indices = Vec::with_capacity(tris.len() * 3);
    for [a, b, c] in tris { indices.push(a); indices.push(b); indices.push(c); }
    (verts, indices)
}

/// Generate a multi-chunk Houdini-style wasteland scene (4x4 64m chunks = 256m x 256m) with optional single-chunk edit seed.
fn generate_procedural_chunked_scene(subdiv: u32, dirty_chunk_cx: Option<i32>, dirty_chunk_cz: Option<i32>) -> (Vec<[f32; 3]>, Vec<u32>) {
    let mut all_pos: Vec<[f32; 3]> = Vec::new();
    let mut all_idx: Vec<u32> = Vec::new();
    for cz in -2..2 {
        for cx in -2..2 {
            let is_dirty = dirty_chunk_cx == Some(cx) && dirty_chunk_cz == Some(cz);
            let seed = (cx as f32) * 3.7 + (cz as f32) * 5.3 + if is_dirty { 99.0 } else { 0.0 };
            let (vp, vi) = generate_displaced_icosphere(subdiv, 14.0, if is_dirty { 0.28 } else { 0.16 }, seed);
            let base_x = (cx as f32 + 0.5) * 64.0;
            let base_z = (cz as f32 + 0.5) * 64.0;
            let base_v = all_pos.len() as u32;
            for p in vp {
                all_pos.push([p[0] + base_x, p[1] + 6.0, p[2] + base_z]);
            }
            for idx in vi {
                all_idx.push(base_v + idx);
            }
        }
    }
    (all_pos, all_idx)
}

fn load_wavefront_obj(path: &PathBuf) -> Result<LoadedMesh, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("Failed reading OBJ: {e}"))?;
    let mut raw_pos: Vec<[f32; 3]> = Vec::new();
    let mut raw_col: Vec<[u8; 4]> = Vec::new();
    let mut has_col = false;
    let mut raw_uv: Vec<[f32; 2]> = Vec::new();
    let mut positions: Vec<[f32; 3]> = Vec::new();
    let mut out_uv: Vec<[f32; 2]> = Vec::new();
    let mut out_col: Vec<[u8; 4]> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    let mut v_cache: HashMap<(u32, i32), u32> = HashMap::new();

    for line in text.lines() {
        let l = line.trim();
        if l.starts_with("v ") {
            let parts: Vec<&str> = l.split_whitespace().collect();
            if parts.len() >= 4 {
                raw_pos.push([
                    parts[1].parse().unwrap_or(0.0),
                    parts[2].parse().unwrap_or(0.0),
                    parts[3].parse().unwrap_or(0.0),
                ]);
                if parts.len() >= 7 {
                    has_col = true;
                    raw_col.push([
                        (parts[4].parse::<f32>().unwrap_or(1.0).clamp(0.0, 1.0) * 255.0).round() as u8,
                        (parts[5].parse::<f32>().unwrap_or(1.0).clamp(0.0, 1.0) * 255.0).round() as u8,
                        (parts[6].parse::<f32>().unwrap_or(1.0).clamp(0.0, 1.0) * 255.0).round() as u8,
                        255,
                    ]);
                } else {
                    raw_col.push([255, 255, 255, 255]);
                }
            }
        } else if l.starts_with("vt ") {
            let parts: Vec<&str> = l.split_whitespace().collect();
            if parts.len() >= 3 {
                // OBJ UV origin is bottom-left; flip V to match WebGPU/glTF top-left!
                raw_uv.push([parts[1].parse().unwrap_or(0.0), 1.0 - parts[2].parse::<f32>().unwrap_or(0.0)]);
            }
        } else if l.starts_with("f ") {
            let parts: Vec<&str> = l.split_whitespace().skip(1).collect();
            if parts.len() >= 3 {
                let mut face_v: Vec<u32> = Vec::with_capacity(parts.len());
                for tok in parts {
                    let mut segs = tok.split('/');
                    let raw_v: i64 = segs.next().unwrap_or("1").parse().unwrap_or(1);
                    let vi = if raw_v < 0 { (raw_pos.len() as i64 + raw_v) as u32 } else { (raw_v - 1).max(0) as u32 };
                    let ti: i32 = match segs.next() {
                        Some(s) if !s.is_empty() => {
                            let rt: i64 = s.parse().unwrap_or(0);
                            if rt < 0 { (raw_uv.len() as i64 + rt) as i32 } else { (rt - 1) as i32 }
                        }
                        _ => -1,
                    };
                    let id = *v_cache.entry((vi, ti)).or_insert_with(|| {
                        let nid = positions.len() as u32;
                        positions.push(raw_pos.get(vi as usize).copied().unwrap_or([0.0; 3]));
                        if ti >= 0 {
                            out_uv.push(raw_uv.get(ti as usize).copied().unwrap_or([0.0, 0.0]));
                        } else if !raw_uv.is_empty() {
                            out_uv.push([0.0, 0.0]);
                        }
                        if has_col {
                            out_col.push(raw_col.get(vi as usize).copied().unwrap_or([255, 255, 255, 255]));
                        }
                        nid
                    });
                    face_v.push(id);
                }
                for k in 1..(face_v.len() - 1) {
                    indices.push(face_v[0]);
                    indices.push(face_v[k]);
                    indices.push(face_v[k + 1]);
                }
            }
        }
    }
    let mut attrs = VertexAttrs::empty();
    if !raw_uv.is_empty() && out_uv.len() == positions.len() { attrs.uv[0] = Some(out_uv); }
    if has_col && out_col.len() == positions.len() { attrs.color[0] = Some(out_col); }
    Ok(LoadedMesh { positions, indices, attrs, tri_materials: None })
}

fn load_input_mesh(path: &PathBuf) -> Result<LoadedMesh, String> {
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
    if ext == "gltf" || ext == "glb" {
        load_gltf_or_glb(path)
    } else {
        load_wavefront_obj(path)
    }
}

fn normalize_mesh_height(positions: &mut [[f32; 3]], target_height: f32) {
    if positions.is_empty() || target_height <= 0.0 { return; }
    let mut mn = [f32::INFINITY; 3];
    let mut mx = [f32::NEG_INFINITY; 3];
    for p in positions.iter() {
        for k in 0..3 { mn[k] = mn[k].min(p[k]); mx[k] = mx[k].max(p[k]); }
    }
    let cx = 0.5 * (mn[0] + mx[0]);
    let cz = 0.5 * (mn[2] + mx[2]);
    let h = (mx[1] - mn[1]).max(1e-5);
    let sc = target_height / h;
    for p in positions.iter_mut() {
        p[0] = (p[0] - cx) * sc;
        p[1] = (p[1] - mn[1]) * sc;
        p[2] = (p[2] - cz) * sc;
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut mode = String::from("asset");
    let mut input_path: Option<PathBuf> = None;
    let mut output_path: Option<PathBuf> = None;
    let mut out_dir: Option<PathBuf> = None;
    let mut subdiv: u32 = 4;
    let mut radius: f32 = 0.65;
    let mut displace: f32 = 0.14;
    let mut chunk_size: f32 = 64.0;
    let mut page_budget: usize = ftvm::DEFAULT_PAGE_BUDGET_BYTES;
    let mut dirty_cx: Option<i32> = None;
    let mut dirty_cz: Option<i32> = None;
    let mut auto_uv = String::from("off");
    let mut norm_height: f32 = 0.0;
    let mut collider_out: Option<PathBuf> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--mode" if i + 1 < args.len() => { mode = args[i + 1].clone(); i += 2; }
            "--input" if i + 1 < args.len() => { input_path = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--output" if i + 1 < args.len() => { output_path = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--out-dir" if i + 1 < args.len() => { out_dir = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--subdiv" if i + 1 < args.len() => { subdiv = args[i + 1].parse().unwrap_or(4); i += 2; }
            "--radius" if i + 1 < args.len() => { radius = args[i + 1].parse().unwrap_or(0.65); i += 2; }
            "--displace" if i + 1 < args.len() => { displace = args[i + 1].parse().unwrap_or(0.14); i += 2; }
            "--chunk-size" if i + 1 < args.len() => { chunk_size = args[i + 1].parse().unwrap_or(64.0); i += 2; }
            "--page-bytes" if i + 1 < args.len() => { page_budget = args[i + 1].parse().unwrap_or(65536); i += 2; }
            "--dirty-cx" if i + 1 < args.len() => { dirty_cx = args[i + 1].parse().ok(); i += 2; }
            "--dirty-cz" if i + 1 < args.len() => { dirty_cz = args[i + 1].parse().ok(); i += 2; }
            "--auto-uv" if i + 1 < args.len() => { auto_uv = args[i + 1].clone(); i += 2; }
            "--normalize-height" if i + 1 < args.len() => { norm_height = args[i + 1].parse().unwrap_or(0.0); i += 2; }
            "--export-collider" if i + 1 < args.len() => { collider_out = Some(PathBuf::from(&args[i + 1])); i += 2; }
            _ => { i += 1; }
        }
    }

    if mode == "scene" || mode == "incremental" {
        let dir = out_dir.expect("--out-dir required for scene/incremental mode");
        let (positions, indices) = if let Some(ref p) = input_path {
            let m = load_input_mesh(p).expect("Failed to load scene mesh");
            (m.positions, m.indices)
        } else {
            generate_procedural_chunked_scene(subdiv, dirty_cx, dirty_cz)
        };
        let rep = chunk::bake_scene_chunks_parallel(
            &positions, &indices, chunk_size, &dir, mode == "incremental", page_budget,
        );
        println!(
            "{{\"ok\":true,\"mode\":\"{}\",\"chunkSizeMeters\":{},\"totalChunks\":{},\"bakedChunks\":{},\"skippedChunks\":{},\"totalLod0Tris\":{},\"totalClusters\":{},\"totalBytes\":{},\"bakeMs\":{:.2},\"bakedKeys\":{:?}}}",
            mode, rep.chunk_size_m, rep.total_chunks, rep.baked_chunks, rep.skipped_chunks,
            rep.total_lod0_tris, rep.total_clusters, rep.total_bytes, rep.elapsed_ms, rep.baked_keys
        );
        return;
    }

    let t0 = Instant::now();
    let mut loaded = if let Some(ref p) = input_path {
        load_input_mesh(p).expect("Failed to load input mesh")
    } else {
        let (positions, indices) = generate_displaced_icosphere(subdiv, radius, displace, 0.0);
        LoadedMesh { positions, indices, attrs: VertexAttrs::empty(), tri_materials: None }
    };
    if norm_height > 0.0 {
        normalize_mesh_height(&mut loaded.positions, norm_height);
    }
    if loaded.attrs.uv[0].is_none() && matches!(auto_uv.as_str(), "box" | "smart" | "cylindrical" | "spherical") {
        generate_auto_uv0(&mut loaded.positions, &mut loaded.indices, &mut loaded.attrs, &auto_uv);
    }
    let dag_built = dag::build_virtual_mesh_dag(&loaded.positions, &loaded.indices, &loaded.attrs, loaded.tri_materials.as_deref());
    let encoded = ftvm::encode_ftvm_binary(&dag_built, page_budget);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let mut lod_counts = vec![0usize; (dag_built.max_lod_level + 1) as usize];
    let mut lod_tris = vec![0usize; (dag_built.max_lod_level + 1) as usize];
    for c in &dag_built.clusters {
        lod_counts[c.lod_level as usize] += 1;
        lod_tris[c.lod_level as usize] += c.local_indices.len() / 3;
    }
    if let Some(ref out_p) = output_path {
        if let Some(parent) = out_p.parent() { let _ = fs::create_dir_all(parent); }
        fs::write(out_p, &encoded.bytes).expect("Failed writing .ftvm");
    }
    if let Some(ref col_p) = collider_out {
        // 同源低模物理碰撞导出：取 DAG 最粗层（若过少则退一级），与渲染几何 100% 同源零偏移
        let target_lod = if lod_tris[dag_built.max_lod_level as usize] >= 8 || dag_built.max_lod_level == 0 {
            dag_built.max_lod_level
        } else {
            dag_built.max_lod_level - 1
        };
        let mut c_pos: Vec<f32> = Vec::new();
        let mut c_idx: Vec<u32> = Vec::new();
        let mut mn = [f32::INFINITY; 3];
        let mut mx = [f32::NEG_INFINITY; 3];
        for c in &dag_built.clusters {
            if c.lod_level != target_lod { continue; }
            let base = (c_pos.len() / 3) as u32;
            for p in &c.positions {
                for k in 0..3 { mn[k] = mn[k].min(p[k]); mx[k] = mx[k].max(p[k]); }
                c_pos.push((p[0] * 10000.0).round() * 0.0001);
                c_pos.push((p[1] * 10000.0).round() * 0.0001);
                c_pos.push((p[2] * 10000.0).round() * 0.0001);
            }
            for &li in &c.local_indices { c_idx.push(base + li as u32); }
        }
        if let Some(parent) = col_p.parent() { let _ = fs::create_dir_all(parent); }
        let json = format!(
            "{{\"schemaVersion\":1,\"sourceLod\":{},\"vertexCount\":{},\"triCount\":{},\"aabbMin\":[{:.4},{:.4},{:.4}],\"aabbMax\":[{:.4},{:.4},{:.4}],\"positions\":{:?},\"indices\":{:?}}}\n",
            target_lod, c_pos.len() / 3, c_idx.len() / 3, mn[0], mn[1], mn[2], mx[0], mx[1], mx[2], c_pos, c_idx
        );
        fs::write(col_p, json).expect("Failed writing .collider.json");
    }
    println!(
        "{{\"ok\":true,\"mode\":\"asset\",\"attrFlags\":{},\"lod0Tris\":{},\"clusterCount\":{},\"groupCount\":{},\"maxLodLevel\":{},\"pageCount\":{},\"ftvmBytes\":{},\"lodClusters\":{:?},\"lodTris\":{:?},\"bakeMs\":{:.2}}}",
        dag_built.attr_flags, dag_built.total_lod0_tris, dag_built.clusters.len(), dag_built.group_count,
        dag_built.max_lod_level, encoded.page_count, encoded.bytes.len(), lod_counts, lod_tris, elapsed_ms
    );
}
