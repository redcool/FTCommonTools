// dag.rs — 3D Morton 128-Tri Cluster Partitioner + Hierarchical Watertight Cluster DAG Builder.
// Enforces strict Nanite DAG Cut invariants:
//   - child.parent_error == group.error
//   - parent.self_error == group.error
//   - parent.self_error > child.self_error (monotonic)

use std::collections::HashMap;
use crate::qem::{recompute_normals, simplify_boundary_locked};

pub const MAX_TRIS_PER_CLUSTER: usize = 128;
pub const MAX_VERTS_PER_CLUSTER: usize = 64;

#[derive(Clone, Debug)]
pub struct DagCluster {
    #[allow(dead_code)]
    pub id: u32,
    pub lod_level: u32,
    pub group_id: u32,
    pub positions: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub local_indices: Vec<u8>,
    pub aabb_min: [f32; 3],
    pub aabb_max: [f32; 3],
    pub bound_sphere: [f32; 4],   // cx, cy, cz, radius
    pub cone_and_cutoff: [f32; 4], // nx, ny, nz, cutoff
    pub self_error: f32,
    pub parent_error: f32,
    pub morton_code: u32,
}

pub struct BuiltNaniteDag {
    pub clusters: Vec<DagCluster>,
    pub group_count: u32,
    pub max_lod_level: u32,
    pub total_lod0_tris: u32,
    pub root_sphere: [f32; 4],
}

fn expand_bits_10(mut v: u32) -> u32 {
    v &= 0x0000_03FF;
    v = (v | (v << 16)) & 0x0300_00FF;
    v = (v | (v << 8)) & 0x0300_F00F;
    v = (v | (v << 4)) & 0x030C_30C3;
    v = (v | (v << 2)) & 0x0924_9249;
    v
}

pub fn morton3d(p: [f32; 3], min: [f32; 3], inv_ext: [f32; 3]) -> u32 {
    let nx = ((p[0] - min[0]) * inv_ext[0]).clamp(0.0, 1.0);
    let ny = ((p[1] - min[1]) * inv_ext[1]).clamp(0.0, 1.0);
    let nz = ((p[2] - min[2]) * inv_ext[2]).clamp(0.0, 1.0);
    let ix = (nx * 1023.0) as u32;
    let iy = (ny * 1023.0) as u32;
    let iz = (nz * 1023.0) as u32;
    expand_bits_10(ix) | (expand_bits_10(iy) << 1) | (expand_bits_10(iz) << 2)
}

pub fn compute_bounds(positions: &[[f32; 3]]) -> ([f32; 3], [f32; 3], [f32; 4]) {
    if positions.is_empty() {
        return ([0.0; 3], [0.0; 3], [0.0, 0.0, 0.0, 0.0]);
    }
    let mut mn = [f32::INFINITY; 3];
    let mut mx = [f32::NEG_INFINITY; 3];
    for p in positions {
        for k in 0..3 {
            mn[k] = mn[k].min(p[k]);
            mx[k] = mx[k].max(p[k]);
        }
    }
    let c = [0.5 * (mn[0] + mx[0]), 0.5 * (mn[1] + mx[1]), 0.5 * (mn[2] + mx[2])];
    let mut r2 = 0.0f32;
    for p in positions {
        let d2 = (p[0] - c[0]).powi(2) + (p[1] - c[1]).powi(2) + (p[2] - c[2]).powi(2);
        if d2 > r2 { r2 = d2; }
    }
    (mn, mx, [c[0], c[1], c[2], r2.sqrt().max(1e-4)])
}

fn compute_normal_cone(positions: &[[f32; 3]], local_indices: &[u8]) -> [f32; 4] {
    let mut tri_norms: Vec<[f32; 3]> = Vec::with_capacity(local_indices.len() / 3);
    let mut avg = [0.0f64; 3];
    for tri in local_indices.chunks_exact(3) {
        let p0 = positions[tri[0] as usize];
        let p1 = positions[tri[1] as usize];
        let p2 = positions[tri[2] as usize];
        let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        let nx = e1[1] * e2[2] - e1[2] * e2[1];
        let ny = e1[2] * e2[0] - e1[0] * e2[2];
        let nz = e1[0] * e2[1] - e1[1] * e2[0];
        let len = (nx * nx + ny * ny + nz * nz).sqrt();
        if len > 1e-8 {
            let n = [nx / len, ny / len, nz / len];
            avg[0] += n[0] as f64;
            avg[1] += n[1] as f64;
            avg[2] += n[2] as f64;
            tri_norms.push(n);
        }
    }
    let alen = (avg[0] * avg[0] + avg[1] * avg[1] + avg[2] * avg[2]).sqrt();
    if alen < 1e-6 || tri_norms.is_empty() {
        return [0.0, 1.0, 0.0, 1.0]; // Conservative non-cullable cone
    }
    let axis = [(avg[0] / alen) as f32, (avg[1] / alen) as f32, (avg[2] / alen) as f32];
    let mut min_dot = 1.0f32;
    for n in &tri_norms {
        let d = axis[0] * n[0] + axis[1] * n[1] + axis[2] * n[2];
        if d < min_dot { min_dot = d; }
    }
    let sin_half = (1.0 - (min_dot.clamp(-1.0, 1.0)).powi(2)).max(0.0).sqrt();
    // Standard meshoptimizer cone cutoff: if dot(viewDir, axis) >= cutoff => backfacing
    let cutoff = if min_dot <= 0.1 { 1.0 } else { sin_half.min(0.99) };
    [axis[0], axis[1], axis[2], cutoff]
}

/// Partition mesh triangles into Morton-ordered clusters of <=128 tris & <=64 local vertices.
pub fn partition_into_clusters(
    positions: &[[f32; 3]],
    normals: &[[f32; 3]],
    indices: &[u32],
    lod_level: u32,
    group_id: u32,
    self_error: f32,
    root_min: [f32; 3],
    root_inv_ext: [f32; 3],
    next_id: &mut u32,
) -> Vec<DagCluster> {
    let t_count = indices.len() / 3;
    if t_count == 0 { return Vec::new(); }

    let mut tri_keys: Vec<(u32, usize)> = (0..t_count)
        .map(|t| {
            let p0 = positions[indices[t * 3] as usize];
            let p1 = positions[indices[t * 3 + 1] as usize];
            let p2 = positions[indices[t * 3 + 2] as usize];
            let c = [(p0[0] + p1[0] + p2[0]) / 3.0, (p0[1] + p1[1] + p2[1]) / 3.0, (p0[2] + p1[2] + p2[2]) / 3.0];
            (morton3d(c, root_min, root_inv_ext), t)
        })
        .collect();
    tri_keys.sort_unstable_by_key(|k| k.0);

    let mut out: Vec<DagCluster> = Vec::new();
    let mut cur_map: HashMap<u32, u8> = HashMap::new();
    let mut cur_pos: Vec<[f32; 3]> = Vec::new();
    let mut cur_nrm: Vec<[f32; 3]> = Vec::new();
    let mut cur_idx: Vec<u8> = Vec::new();

    let flush = |cur_map: &mut HashMap<u32, u8>,
                 cur_pos: &mut Vec<[f32; 3]>,
                 cur_nrm: &mut Vec<[f32; 3]>,
                 cur_idx: &mut Vec<u8>,
                 out: &mut Vec<DagCluster>,
                 next_id: &mut u32| {
        if cur_idx.is_empty() { return; }
        let (aabb_min, aabb_max, bound_sphere) = compute_bounds(cur_pos);
        let cone = compute_normal_cone(cur_pos, cur_idx);
        let mc = morton3d([bound_sphere[0], bound_sphere[1], bound_sphere[2]], root_min, root_inv_ext);
        let id = *next_id;
        *next_id += 1;
        out.push(DagCluster {
            id,
            lod_level,
            group_id,
            positions: std::mem::take(cur_pos),
            normals: std::mem::take(cur_nrm),
            local_indices: std::mem::take(cur_idx),
            aabb_min,
            aabb_max,
            bound_sphere,
            cone_and_cutoff: cone,
            self_error,
            parent_error: f32::MAX,
            morton_code: mc,
        });
        cur_map.clear();
    };

    for &(_, t) in &tri_keys {
        let g = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
        let mut new_verts = 0usize;
        for &vi in &g {
            if !cur_map.contains_key(&vi) { new_verts += 1; }
        }
        if (cur_idx.len() / 3) >= MAX_TRIS_PER_CLUSTER || (cur_pos.len() + new_verts) > MAX_VERTS_PER_CLUSTER {
            flush(&mut cur_map, &mut cur_pos, &mut cur_nrm, &mut cur_idx, &mut out, next_id);
        }
        for &vi in &g {
            let li = *cur_map.entry(vi).or_insert_with(|| {
                let idx = cur_pos.len() as u8;
                cur_pos.push(positions[vi as usize]);
                cur_nrm.push(normals[vi as usize]);
                idx
            });
            cur_idx.push(li);
        }
    }
    flush(&mut cur_map, &mut cur_pos, &mut cur_nrm, &mut cur_idx, &mut out, next_id);
    out
}

/// Weld multiple sibling clusters into one merged mesh by millimeter-quantized vertex positions
/// so shared interior edges between sibling clusters become collapsible while group exterior stays locked!
fn weld_cluster_group(clusters: &[&DagCluster]) -> (Vec<[f32; 3]>, Vec<u32>) {
    let mut weld_map: HashMap<(i32, i32, i32), u32> = HashMap::new();
    let mut pos: Vec<[f32; 3]> = Vec::new();
    let mut idx: Vec<u32> = Vec::new();
    for c in clusters {
        for &li in &c.local_indices {
            let p = c.positions[li as usize];
            let key = ((p[0] * 10000.0).round() as i32, (p[1] * 10000.0).round() as i32, (p[2] * 10000.0).round() as i32);
            let vi = *weld_map.entry(key).or_insert_with(|| {
                let id = pos.len() as u32;
                pos.push(p);
                id
            });
            idx.push(vi);
        }
    }
    (pos, idx)
}

/// Build complete hierarchical watertight Cluster DAG (LOD0 → LOD_MAX root).
pub fn build_nanite_cluster_dag(positions: &[[f32; 3]], indices: &[u32]) -> BuiltNaniteDag {
    let normals = recompute_normals(positions, indices);
    let (root_min, root_max, root_sphere) = compute_bounds(positions);
    let root_inv_ext = [
        1.0 / (root_max[0] - root_min[0]).max(1e-5),
        1.0 / (root_max[1] - root_min[1]).max(1e-5),
        1.0 / (root_max[2] - root_min[2]).max(1e-5),
    ];

    let mut next_id = 0u32;
    let mut all_clusters: Vec<DagCluster> = Vec::new();
    let lod0 = partition_into_clusters(
        positions, &normals, indices, 0, 0, 0.0, root_min, root_inv_ext, &mut next_id,
    );
    let total_lod0_tris = (indices.len() / 3) as u32;
    let mut current_level_indices: Vec<usize> = (0..lod0.len()).collect();
    all_clusters.extend(lod0);

    let mut group_id = 1u32;
    let mut lod_level = 0u32;

    while current_level_indices.len() > 1 && lod_level < 10 {
        // Order current level by Morton code so spatially adjacent clusters are grouped together.
        current_level_indices.sort_by_key(|&ci| all_clusters[ci].morton_code);

        let mut next_level_indices: Vec<usize> = Vec::new();
        let next_lod = lod_level + 1;
        let is_final_merge = current_level_indices.len() <= 4;

        let mut cursor = 0usize;
        while cursor < current_level_indices.len() {
            let remaining = current_level_indices.len() - cursor;
            let take = if remaining <= 4 { remaining } else if remaining == 5 { 3 } else { 4 };
            let slice = &current_level_indices[cursor..cursor + take];
            cursor += take;

            let refs: Vec<&DagCluster> = slice.iter().map(|&ci| &all_clusters[ci]).collect();
            let (merged_pos, merged_idx) = weld_cluster_group(&refs);
            let merged_tris = merged_idx.len() / 3;
            let target_tris = if is_final_merge {
                (merged_tris / 2).clamp(16, MAX_TRIS_PER_CLUSTER)
            } else {
                (merged_tris / 2).max(24)
            };

            let mut simp = simplify_boundary_locked(&merged_pos, &merged_idx, target_tris, is_final_merge);
            // If locked boundary prevented reaching target_tris on small cluster groups, allow gentle boundary unlock on upper LODs
            if (simp.indices.len() / 3) >= (merged_tris * 85 / 100) && next_lod >= 2 {
                simp = simplify_boundary_locked(&merged_pos, &merged_idx, target_tris, true);
            }

            let max_child_err = slice.iter().map(|&ci| all_clusters[ci].self_error).fold(0.0f32, f32::max);
            // 归一化 QEM 表面偏差误差（单顶点 QEM 叠加 ~6 个邻面，需按 RMS 归一化并结合半径单调递增，确保 1.5px 误差阈值在 25m~260m 平滑展开全部 LOD0~LOD8）
            let norm_qem = (simp.geometric_error * 0.14).clamp(root_sphere[3] * 0.015, root_sphere[3] * 0.18);
            let target_step = root_sphere[3] * 0.032 * (1.42f32).powi((next_lod as i32) - 1);
            let group_err = (max_child_err + norm_qem.min(target_step * 1.35).max(target_step * 0.75)).max(max_child_err + 1e-4);

            for &ci in slice {
                all_clusters[ci].parent_error = group_err;
            }

            let parents = partition_into_clusters(
                &simp.positions, &simp.normals, &simp.indices,
                next_lod, group_id, group_err, root_min, root_inv_ext, &mut next_id,
            );
            group_id += 1;

            let base = all_clusters.len();
            for offset in 0..parents.len() {
                next_level_indices.push(base + offset);
            }
            all_clusters.extend(parents);
        }

        if next_level_indices.len() >= current_level_indices.len() {
            break;
        }
        lod_level = next_lod;
        current_level_indices = next_level_indices;
    }

    // Root clusters have parent_error = f32::MAX (1e30 in GPU buffer so they are always valid fallback at infinity)
    for &ci in &current_level_indices {
        all_clusters[ci].parent_error = 1.0e30;
    }

    BuiltNaniteDag {
        clusters: all_clusters,
        group_count: group_id,
        max_lod_level: lod_level,
        total_lod0_tris,
        root_sphere,
    }
}
