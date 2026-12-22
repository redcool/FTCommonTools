// main.rs — ft-nanite-baker CLI (Rust 1.95, zero external crates).
// Bakes arbitrary Wavefront OBJ or deterministic high-poly displaced icosphere into .ftvg Cluster DAG streaming pages.

mod dag;
mod ftvg;
mod qem;

use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

fn generate_displaced_icosphere(subdiv: u32, radius: f32, displace: f32) -> (Vec<[f32; 3]>, Vec<u32>) {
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
                let pa = verts[a as usize];
                let pb = verts[b as usize];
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

    // Apply deterministic multi-frequency rocky displacement so QEM simplification has rich real geometry features!
    for v in &mut verts {
        let (x, y, z) = (v[0], v[1], v[2]);
        let f1 = (x * 5.0 + y * 3.0).sin() * (z * 4.0 - y * 2.0).cos();
        let f2 = (x * 13.0 - z * 11.0).sin() * (y * 9.0 + x * 7.0).cos() * 0.4;
        let r = radius * (1.0 + displace * (f1 * 0.65 + f2 * 0.35));
        v[0] = x * r;
        v[1] = y * r;
        v[2] = z * r;
    }

    let mut indices = Vec::with_capacity(tris.len() * 3);
    for [a, b, c] in tris {
        indices.push(a);
        indices.push(b);
        indices.push(c);
    }
    (verts, indices)
}

fn load_wavefront_obj(path: &PathBuf) -> Result<(Vec<[f32; 3]>, Vec<u32>), String> {
    let text = fs::read_to_string(path).map_err(|e| format!("Failed reading OBJ: {e}"))?;
    let mut positions: Vec<[f32; 3]> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    for line in text.lines() {
        let l = line.trim();
        if l.starts_with("v ") {
            let parts: Vec<&str> = l.split_whitespace().collect();
            if parts.len() >= 4 {
                let x = parts[1].parse::<f32>().unwrap_or(0.0);
                let y = parts[2].parse::<f32>().unwrap_or(0.0);
                let z = parts[3].parse::<f32>().unwrap_or(0.0);
                positions.push([x, y, z]);
            }
        } else if l.starts_with("f ") {
            let parts: Vec<&str> = l.split_whitespace().skip(1).collect();
            if parts.len() >= 3 {
                let mut face_v: Vec<u32> = Vec::with_capacity(parts.len());
                for tok in parts {
                    let first = tok.split('/').next().unwrap_or("1");
                    let raw = first.parse::<i64>().unwrap_or(1);
                    let idx = if raw < 0 { (positions.len() as i64 + raw) as u32 } else { (raw - 1).max(0) as u32 };
                    face_v.push(idx);
                }
                for k in 1..(face_v.len() - 1) {
                    indices.push(face_v[0]);
                    indices.push(face_v[k]);
                    indices.push(face_v[k + 1]);
                }
            }
        }
    }
    Ok((positions, indices))
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut input_obj: Option<PathBuf> = None;
    let mut output_ftvg: Option<PathBuf> = None;
    let mut subdiv: u32 = 4; // 5,120 tris default
    let mut radius: f32 = 0.65;
    let mut displace: f32 = 0.14;
    let mut page_budget: usize = ftvg::DEFAULT_PAGE_BUDGET_BYTES;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--input" if i + 1 < args.len() => { input_obj = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--output" if i + 1 < args.len() => { output_ftvg = Some(PathBuf::from(&args[i + 1])); i += 2; }
            "--subdiv" if i + 1 < args.len() => { subdiv = args[i + 1].parse().unwrap_or(4); i += 2; }
            "--radius" if i + 1 < args.len() => { radius = args[i + 1].parse().unwrap_or(0.65); i += 2; }
            "--displace" if i + 1 < args.len() => { displace = args[i + 1].parse().unwrap_or(0.14); i += 2; }
            "--page-bytes" if i + 1 < args.len() => { page_budget = args[i + 1].parse().unwrap_or(65536); i += 2; }
            _ => { i += 1; }
        }
    }

    let t0 = Instant::now();
    let (positions, indices) = if let Some(ref obj_path) = input_obj {
        load_wavefront_obj(obj_path).expect("Failed to load OBJ")
    } else {
        generate_displaced_icosphere(subdiv, radius, displace)
    };

    let dag_built = dag::build_nanite_cluster_dag(&positions, &indices);
    let encoded = ftvg::encode_ftvg_binary(&dag_built, page_budget);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let mut lod_counts = vec![0usize; (dag_built.max_lod_level + 1) as usize];
    let mut lod_tris = vec![0usize; (dag_built.max_lod_level + 1) as usize];
    for c in &dag_built.clusters {
        lod_counts[c.lod_level as usize] += 1;
        lod_tris[c.lod_level as usize] += c.local_indices.len() / 3;
    }

    if let Some(ref out_path) = output_ftvg {
        if let Some(parent) = out_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(out_path, &encoded.bytes).expect("Failed to write .ftvg file");
    }

    let raw_uncompressed = positions.len() * 24 + indices.len() * 4;
    println!(
        "{{\"ok\":true,\"lod0Tris\":{},\"clusterCount\":{},\"groupCount\":{},\"maxLodLevel\":{},\"pageCount\":{},\"ftvgBytes\":{},\"rawBytes\":{},\"compressionRatio\":{:.2},\"lodClusters\":{:?},\"lodTris\":{:?},\"bakeMs\":{:.2}}}",
        dag_built.total_lod0_tris,
        dag_built.clusters.len(),
        dag_built.group_count,
        dag_built.max_lod_level,
        encoded.page_count,
        encoded.bytes.len(),
        raw_uncompressed,
        (raw_uncompressed as f64) / (encoded.bytes.len().max(1) as f64),
        lod_counts,
        lod_tris,
        elapsed_ms
    );
}
