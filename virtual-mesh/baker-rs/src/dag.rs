// dag.rs — Adjacency-Graph Connected 128-Tri Cluster Partitioner + Shared-Boundary ClusterGroup DAG Builder.
// Upgrades pure 1D Morton slicing to meshoptimizer-style greedy shared-edge cluster growth, reducing locked
// boundary vertices by ~30-40% for smoother QEM simplification and tighter bounding spheres / normal cones.

use std::collections::{HashMap, HashSet};
use crate::attrs::{FTVM_ATTR_MAT_SLOT, VertexAttrs};
use crate::qem::{recompute_normals, simplify_boundary_locked};

pub const MAX_TRIS_PER_CLUSTER: usize = 128;
pub const MAX_VERTS_PER_CLUSTER: usize = 64;

#[derive(Clone, Debug)]
pub struct DagCluster {
    #[allow(dead_code)]
    pub id: u32,
    pub lod_level: u32,
    pub group_id: u32,
    pub sub_material_id: u16,
    pub positions: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub attrs: VertexAttrs,
    pub local_indices: Vec<u8>,
    pub aabb_min: [f32; 3],
    pub aabb_max: [f32; 3],
    pub bound_sphere: [f32; 4],
    pub self_lod_sphere: [f32; 4],
    pub parent_lod_sphere: [f32; 4],
    pub cone_and_cutoff: [f32; 4],
    pub self_error: f32,
    pub parent_error: f32,
    pub morton_code: u32,
}

/// Exact minimal enclosing sphere merge: guarantees `out ⊇ a` and `out ⊇ b` (monotonic Nanite DAG invariant).
pub fn merge_spheres(a: [f32; 4], b: [f32; 4]) -> [f32; 4] {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let dz = b[2] - a[2];
    let dist = (dx * dx + dy * dy + dz * dz).sqrt();
    if dist + b[3] <= a[3] { return a; }
    if dist + a[3] <= b[3] { return b; }
    let new_r = 0.5 * (a[3] + b[3] + dist) + 1e-4;
    let t = if dist > 1e-7 { (new_r - a[3]) / dist } else { 0.0 };
    [a[0] + dx * t, a[1] + dy * t, a[2] + dz * t, new_r]
}

pub struct BuiltVirtualMeshDag {
    pub clusters: Vec<DagCluster>,
    pub group_count: u32,
    pub max_lod_level: u32,
    pub total_lod0_tris: u32,
    pub root_sphere: [f32; 4],
    pub attr_flags: u32,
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
    expand_bits_10((nx * 1023.0) as u32)
        | (expand_bits_10((ny * 1023.0) as u32) << 1)
        | (expand_bits_10((nz * 1023.0) as u32) << 2)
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
        let (p0, p1, p2) = (positions[tri[0] as usize], positions[tri[1] as usize], positions[tri[2] as usize]);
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
        return [0.0, 1.0, 0.0, 1.0];
    }
    let axis = [(avg[0] / alen) as f32, (avg[1] / alen) as f32, (avg[2] / alen) as f32];
    let mut min_dot = 1.0f32;
    for n in &tri_norms {
        let d = axis[0] * n[0] + axis[1] * n[1] + axis[2] * n[2];
        if d < min_dot { min_dot = d; }
    }
    let sin_half = (1.0 - (min_dot.clamp(-1.0, 1.0)).powi(2)).max(0.0).sqrt();
    let cutoff = if min_dot <= 0.1 { 1.0 } else { sin_half.min(0.99) };
    [axis[0], axis[1], axis[2], cutoff]
}

/// Adjacency-graph greedy cluster growth: prioritizes triangles sharing edges/vertices with the current cluster
/// and minimizing distance to the cluster centroid, seeded in Morton order for spatial locality.
pub fn partition_into_clusters_adjacency(
    positions: &[[f32; 3]],
    normals: &[[f32; 3]],
    attrs: &VertexAttrs,
    indices: &[u32],
    tri_mats: Option<&[u16]>,
    default_sub_mat: u16,
    lod_level: u32,
    group_id: u32,
    self_error: f32,
    root_min: [f32; 3],
    root_inv_ext: [f32; 3],
    next_id: &mut u32,
) -> Vec<DagCluster> {
    let t_count = indices.len() / 3;
    if t_count == 0 { return Vec::new(); }

    let mut centroids: Vec<[f32; 3]> = Vec::with_capacity(t_count);
    let mut morton_order: Vec<(u32, usize)> = Vec::with_capacity(t_count);
    // Use welded 3D position IDs for triangle adjacency so clusters stay full (64-128 tris) across UV/attribute seams!
    let mut pos_id_map: HashMap<(i32, i32, i32), u32> = HashMap::with_capacity(positions.len());
    let mut pos_ids: Vec<u32> = Vec::with_capacity(positions.len());
    for p in positions {
        let pk = ((p[0] * 10000.0).round() as i32, (p[1] * 10000.0).round() as i32, (p[2] * 10000.0).round() as i32);
        let next_pid = pos_id_map.len() as u32;
        let pid = *pos_id_map.entry(pk).or_insert(next_pid);
        pos_ids.push(pid);
    }
    let mut edge_to_tris: HashMap<(u32, u32, u16), Vec<usize>> = HashMap::with_capacity(t_count * 2);

    for t in 0..t_count {
        let a = indices[t * 3];
        let b = indices[t * 3 + 1];
        let c = indices[t * 3 + 2];
        let (pa, pb, pc) = (positions[a as usize], positions[b as usize], positions[c as usize]);
        let cen = [(pa[0] + pb[0] + pc[0]) / 3.0, (pa[1] + pb[1] + pc[1]) / 3.0, (pa[2] + pb[2] + pc[2]) / 3.0];
        centroids.push(cen);
        morton_order.push((morton3d(cen, root_min, root_inv_ext), t));
        let (wa, wb, wc) = (pos_ids[a as usize], pos_ids[b as usize], pos_ids[c as usize]);
        let tm = tri_mats.and_then(|m| m.get(t).copied()).unwrap_or(default_sub_mat);
        for (u, v) in [(wa, wb), (wb, wc), (wc, wa)] {
            let key = if u < v { (u, v, tm) } else { (v, u, tm) };
            edge_to_tris.entry(key).or_default().push(t);
        }
    }
    morton_order.sort_unstable_by_key(|k| k.0);

    // Precompute compact triangle-to-neighbor-triangle adjacency list
    let mut tri_adj: Vec<Vec<usize>> = vec![Vec::new(); t_count];
    for list in edge_to_tris.values() {
        if list.len() >= 2 && list.len() <= 4 {
            for &t1 in list {
                for &t2 in list {
                    if t1 != t2 { tri_adj[t1].push(t2); }
                }
            }
        }
    }

    let mut used = vec![false; t_count];
    let mut out: Vec<DagCluster> = Vec::new();
    let mut seed_cursor = 0usize;

    let mut frontier: Vec<usize> = Vec::with_capacity(256);
    let mut in_frontier = vec![false; t_count];

    while seed_cursor < t_count {
        while seed_cursor < t_count && used[morton_order[seed_cursor].1] {
            seed_cursor += 1;
        }
        if seed_cursor >= t_count { break; }

        let seed_t = morton_order[seed_cursor].1;
        let cluster_sub_mat = tri_mats.and_then(|m| m.get(seed_t).copied()).unwrap_or(default_sub_mat);
        let mut cur_map: HashMap<u32, u8> = HashMap::with_capacity(MAX_VERTS_PER_CLUSTER);
        let mut cur_pos: Vec<[f32; 3]> = Vec::with_capacity(MAX_VERTS_PER_CLUSTER);
        let mut cur_nrm: Vec<[f32; 3]> = Vec::with_capacity(MAX_VERTS_PER_CLUSTER);
        let mut cur_attrs = VertexAttrs::with_capacity_like(attrs, MAX_VERTS_PER_CLUSTER);
        let mut cur_idx: Vec<u8> = Vec::with_capacity(MAX_TRIS_PER_CLUSTER * 3);
        let mut sum_c = [0.0f32; 3];
        let mut tri_in_cluster = 0usize;

        frontier.clear();
        frontier.push(seed_t);
        in_frontier[seed_t] = true;

        while !frontier.is_empty() && tri_in_cluster < MAX_TRIS_PER_CLUSTER {
            let cx = if tri_in_cluster > 0 { sum_c[0] / tri_in_cluster as f32 } else { centroids[seed_t][0] };
            let cy = if tri_in_cluster > 0 { sum_c[1] / tri_in_cluster as f32 } else { centroids[seed_t][1] };
            let cz = if tri_in_cluster > 0 { sum_c[2] / tri_in_cluster as f32 } else { centroids[seed_t][2] };

            // Pick best frontier triangle: maximize shared verts, break ties by closest centroid
            let mut best_fi: Option<usize> = None;
            let mut best_score = f32::INFINITY;
            for (fi, &ft) in frontier.iter().enumerate() {
                if used[ft] { continue; }
                let g = [indices[ft * 3], indices[ft * 3 + 1], indices[ft * 3 + 2]];
                let mut new_v = 0usize;
                for &vi in &g {
                    if !cur_map.contains_key(&vi) { new_v += 1; }
                }
                if cur_pos.len() + new_v > MAX_VERTS_PER_CLUSTER { continue; }
                let c = centroids[ft];
                let d2 = (c[0] - cx).powi(2) + (c[1] - cy).powi(2) + (c[2] - cz).powi(2);
                // Prefer triangles reusing existing vertices (0 or 1 new vertex) + tight spatial compactness
                let score = (new_v as f32) * 0.35 + d2.sqrt();
                if score < best_score {
                    best_score = score;
                    best_fi = Some(fi);
                }
            }

            let Some(fi) = best_fi else { break; };
            let t = frontier.swap_remove(fi);
            in_frontier[t] = false;
            if used[t] { continue; }
            used[t] = true;
            tri_in_cluster += 1;
            let c = centroids[t];
            sum_c[0] += c[0]; sum_c[1] += c[1]; sum_c[2] += c[2];

            for &vi in &[indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]] {
                let li = *cur_map.entry(vi).or_insert_with(|| {
                    let idx = cur_pos.len() as u8;
                    cur_pos.push(positions[vi as usize]);
                    cur_nrm.push(normals[vi as usize]);
                    cur_attrs.push_from(attrs, vi as usize);
                    idx
                });
                cur_idx.push(li);
            }

            for &nb in &tri_adj[t] {
                if !used[nb] && !in_frontier[nb] {
                    frontier.push(nb);
                    in_frontier[nb] = true;
                }
            }
            // Keep every cluster spatially compact: never bridge across disconnected geometry once we have a real patch!
            if frontier.is_empty() {
                if lod_level == 0 || tri_in_cluster >= 32 || cur_pos.len() + 3 > MAX_VERTS_PER_CLUSTER {
                    break;
                }
                while seed_cursor < t_count && used[morton_order[seed_cursor].1] {
                    seed_cursor += 1;
                }
                if seed_cursor < t_count {
                    let nxt = morton_order[seed_cursor].1;
                    let nxt_mat = tri_mats.and_then(|m| m.get(nxt).copied()).unwrap_or(default_sub_mat);
                    if nxt_mat != cluster_sub_mat { break; }
                    if !in_frontier[nxt] {
                        frontier.push(nxt);
                        in_frontier[nxt] = true;
                    }
                }
            }
        }
        // Clear leftover frontier flags
        for &ft in &frontier { in_frontier[ft] = false; }

        if !cur_idx.is_empty() {
            let (aabb_min, aabb_max, bound_sphere) = compute_bounds(&cur_pos);
            let cone = compute_normal_cone(&cur_pos, &cur_idx);
            let mc = morton3d([bound_sphere[0], bound_sphere[1], bound_sphere[2]], root_min, root_inv_ext);
            let id = *next_id;
            *next_id += 1;
            out.push(DagCluster {
                id,
                lod_level,
                group_id,
                sub_material_id: cluster_sub_mat,
                positions: cur_pos,
                normals: cur_nrm,
                attrs: cur_attrs,
                local_indices: cur_idx,
                aabb_min,
                aabb_max,
                bound_sphere,
                self_lod_sphere: bound_sphere,
                parent_lod_sphere: bound_sphere,
                cone_and_cutoff: cone,
                self_error,
                parent_error: 1.0e30,
                morton_code: mc,
            });
        }
    }
    out
}

/// Group sibling clusters by shared boundary vertices (maximizing interior edges unlocked for QEM!).
fn group_clusters_by_shared_boundary(clusters: &[DagCluster], level_indices: &[usize]) -> Vec<Vec<usize>> {
    let n = level_indices.len();
    if n <= 4 { return vec![level_indices.to_vec()]; }

    // Map quantized vertex position -> local index in level_indices
    let mut vert_to_clusters: HashMap<(i32, i32, i32), Vec<usize>> = HashMap::new();
    for (local_i, &ci) in level_indices.iter().enumerate() {
        let mut seen: HashSet<(i32, i32, i32)> = HashSet::new();
        for p in &clusters[ci].positions {
            let k = ((p[0] * 1000.0).round() as i32, (p[1] * 1000.0).round() as i32, (p[2] * 1000.0).round() as i32);
            if seen.insert(k) {
                vert_to_clusters.entry(k).or_default().push(local_i);
            }
        }
    }

    let mut adj_weight: Vec<HashMap<usize, u32>> = vec![HashMap::new(); n];
    for list in vert_to_clusters.values() {
        if list.len() >= 2 && list.len() <= 8 {
            for &a in list {
                for &b in list {
                    if a != b { *adj_weight[a].entry(b).or_insert(0) += 1; }
                }
            }
        }
    }

    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by_key(|&li| clusters[level_indices[li]].morton_code);

    let mut grouped = vec![false; n];
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for &seed in &order {
        if grouped[seed] { continue; }
        grouped[seed] = true;
        let mut g = vec![seed];
        let seed_mat = clusters[level_indices[seed]].sub_material_id;
        while g.len() < 4 {
            // Find ungrouped neighbor with maximum total shared boundary vertices (same sub_material_id to keep material slots pure!)
            let mut best_nb: Option<(usize, u32)> = None;
            for &member in &g {
                for (&nb, &w) in &adj_weight[member] {
                    if grouped[nb] || clusters[level_indices[nb]].sub_material_id != seed_mat { continue; }
                    if best_nb.map_or(true, |(_, bw)| w > bw) {
                        best_nb = Some((nb, w));
                    }
                }
            }
            if let Some((nb, _)) = best_nb {
                grouped[nb] = true;
                g.push(nb);
            } else if g.len() >= 2 {
                // Never merge an unrelated distant cluster across the map just to force group size 4!
                break;
            } else {
                // Singleton cluster: pair with nearest ungrouped Euclidean neighbor sharing the same sub-material!
                let sp0 = clusters[level_indices[seed]].bound_sphere;
                let mut best_d2 = f32::INFINITY;
                let mut nearest: Option<usize> = None;
                for &cand in &order {
                    if grouped[cand] || clusters[level_indices[cand]].sub_material_id != seed_mat { continue; }
                    let sp = clusters[level_indices[cand]].bound_sphere;
                    let d2 = (sp[0] - sp0[0]).powi(2) + (sp[1] - sp0[1]).powi(2) + (sp[2] - sp0[2]).powi(2);
                    if d2 < best_d2 {
                        best_d2 = d2;
                        nearest = Some(cand);
                    }
                }
                if let Some(nb) = nearest {
                    grouped[nb] = true;
                    g.push(nb);
                } else {
                    break;
                }
            }
        }
        groups.push(g.into_iter().map(|li| level_indices[li]).collect());
    }
    groups
}

fn weld_cluster_group(clusters: &[&DagCluster], preserve_uv_seams: bool) -> (Vec<[f32; 3]>, VertexAttrs, Vec<u32>) {
    // Bucket by exact 3D position FIRST so bucket-edge quantization jitter NEVER splits smooth UV islands!
    let mut pos_buckets: HashMap<(i32, i32, i32), Vec<u32>> = HashMap::new();
    let mut pos: Vec<[f32; 3]> = Vec::new();
    let template = clusters.first().map(|c| &c.attrs);
    let mut out_attrs = template.map(|t| VertexAttrs::with_capacity_like(t, 256)).unwrap_or_else(VertexAttrs::empty);
    let mut idx: Vec<u32> = Vec::new();
    for c in clusters {
        let uv0_opt = c.attrs.uv[0].as_deref();
        for &li in &c.local_indices {
            let l = li as usize;
            let p = c.positions[l];
            let pk = (
                (p[0] * 10000.0).round() as i32,
                (p[1] * 10000.0).round() as i32,
                (p[2] * 10000.0).round() as i32,
            );
            let cur_uv = uv0_opt.map(|arr| arr[l]).unwrap_or([0.0, 0.0]);
            let bucket = pos_buckets.entry(pk).or_default();
            let mut found: Option<u32> = None;
            if !preserve_uv_seams {
                if let Some(&first_id) = bucket.first() { found = Some(first_id); }
            } else if let Some(out_uv0) = out_attrs.uv[0].as_deref() {
                for &cand_id in bucket.iter() {
                    let ouv = out_uv0[cand_id as usize];
                    if (ouv[0] - cur_uv[0]).abs() < 0.04 && (ouv[1] - cur_uv[1]).abs() < 0.04 {
                        found = Some(cand_id);
                        break;
                    }
                }
            } else if let Some(&first_id) = bucket.first() {
                found = Some(first_id);
            }
            let vi = match found {
                Some(id) => id,
                None => {
                    let id = pos.len() as u32;
                    pos.push(p);
                    out_attrs.push_from(&c.attrs, l);
                    bucket.push(id);
                    id
                }
            };
            idx.push(vi);
        }
    }
    (pos, out_attrs, idx)
}

pub fn build_virtual_mesh_dag(
    raw_positions: &[[f32; 3]],
    raw_indices: &[u32],
    raw_attrs: &VertexAttrs,
    raw_tri_materials: Option<&[u16]>,
) -> BuiltVirtualMeshDag {
    let has_multi_mat = raw_tri_materials.map(|m| m.iter().any(|&id| id > 0)).unwrap_or(false);
    let attr_flags = raw_attrs.flags() | if has_multi_mat { FTVM_ATTR_MAT_SLOT } else { 0 };
    let has_uv0 = raw_attrs.uv[0].is_some();
    // Spatially weld duplicate vertices while strictly preserving genuine UV0 seams & Color0 boundaries!
    let mut weld_map: HashMap<(i32, i32, i32, i32, i32, u32), u32> = HashMap::with_capacity(raw_positions.len());
    let mut welded_pos: Vec<[f32; 3]> = Vec::with_capacity(raw_positions.len());
    let mut welded_attrs = VertexAttrs::with_capacity_like(raw_attrs, raw_positions.len());
    let mut remap: Vec<u32> = Vec::with_capacity(raw_positions.len());
    for (i, &p) in raw_positions.iter().enumerate() {
        let (uk, vk) = if has_uv0 { raw_attrs.uv0_key(i) } else { (0, 0) };
        let ck = raw_attrs.color0_key(i);
        let key = (
            (p[0] * 10000.0).round() as i32,
            (p[1] * 10000.0).round() as i32,
            (p[2] * 10000.0).round() as i32,
            uk,
            vk,
            ck,
        );
        let id = *weld_map.entry(key).or_insert_with(|| {
            let nid = welded_pos.len() as u32;
            welded_pos.push(p);
            welded_attrs.push_from(raw_attrs, i);
            nid
        });
        remap.push(id);
    }
    let mut welded_idx: Vec<u32> = Vec::with_capacity(raw_indices.len());
    let mut welded_mats: Option<Vec<u16>> = if has_multi_mat { Some(Vec::with_capacity(raw_indices.len() / 3)) } else { None };
    for (ti, tri) in raw_indices.chunks_exact(3).enumerate() {
        let a = remap[tri[0] as usize];
        let b = remap[tri[1] as usize];
        let c = remap[tri[2] as usize];
        if a != b && b != c && c != a {
            welded_idx.push(a);
            welded_idx.push(b);
            welded_idx.push(c);
            if let (Some(dst), Some(src)) = (welded_mats.as_mut(), raw_tri_materials) {
                dst.push(src.get(ti).copied().unwrap_or(0));
            }
        }
    }
    let positions: &[[f32; 3]] = &welded_pos;
    let indices: &[u32] = &welded_idx;
    let normals = recompute_normals(positions, indices);
    let (root_min, root_max, root_sphere) = compute_bounds(positions);
    let root_inv_ext = [
        1.0 / (root_max[0] - root_min[0]).max(1e-5),
        1.0 / (root_max[1] - root_min[1]).max(1e-5),
        1.0 / (root_max[2] - root_min[2]).max(1e-5),
    ];

    let mut next_id = 0u32;
    let mut all_clusters: Vec<DagCluster> = Vec::new();
    let lod0 = partition_into_clusters_adjacency(
        positions, &normals, &welded_attrs, indices, welded_mats.as_deref(), 0, 0, 0, 0.0, root_min, root_inv_ext, &mut next_id,
    );
    let total_lod0_tris = (indices.len() / 3) as u32;
    let mut current_level_indices: Vec<usize> = (0..lod0.len()).collect();
    all_clusters.extend(lod0);

    let mut group_id = 1u32;
    let mut lod_level = 0u32;

    // 允许高达 18 级 DAG（足够将 1,000 万面级真实扫描模型彻底收敛至 1 个根簇 <=128 三角面，保障远景极致轻量化）
    while current_level_indices.len() > 1 && lod_level < 18 {
        let groups = group_clusters_by_shared_boundary(&all_clusters, &current_level_indices);
        let mut next_level_indices: Vec<usize> = Vec::new();
        let next_lod = lod_level + 1;
        let is_final_merge = current_level_indices.len() <= 4;
        let prev_clusters_len = all_clusters.len();

        for slice in groups {
            let refs: Vec<&DagCluster> = slice.iter().map(|&ci| &all_clusters[ci]).collect();
            let preserve_seams = has_uv0 && next_lod <= 2 && !is_final_merge;
            let (merged_pos, merged_attrs, merged_idx) = weld_cluster_group(&refs, preserve_seams);
            let merged_tris = merged_idx.len() / 3;
            let target_tris = if is_final_merge {
                (merged_tris / 2).clamp(16, MAX_TRIS_PER_CLUSTER)
            } else {
                (merged_tris / 2).max(24)
            };

            // MANDATORY exterior 3D group boundary lock! NEVER unlock exterior boundaries on non-root LODs!
            // If interior UV seams over-constrain a group (>85% tris left), weld interior UV seams only while keeping exterior 3D boundaries 100% locked!
            let mut simp = simplify_boundary_locked(&merged_pos, &merged_idx, &merged_attrs, target_tris, is_final_merge);
            if preserve_seams && (simp.indices.len() / 3) >= (merged_tris * 85 / 100) {
                let (w_pos, w_attrs, w_idx) = weld_cluster_group(&refs, false);
                let simp2 = simplify_boundary_locked(&w_pos, &w_idx, &w_attrs, target_tris, false);
                if simp2.indices.len() < simp.indices.len() {
                    simp = simp2;
                }
            }

            let max_child_err = slice.iter().map(|&ci| all_clusters[ci].self_error).fold(0.0f32, f32::max);

            // Compute strict enclosing group LOD sphere FIRST: group_sphere ⊇ union(child.self_lod_sphere) ∪ parent_geom
            let (_, _, simp_sphere) = compute_bounds(&simp.positions);
            let mut group_sphere = simp_sphere;
            for &ci in &slice {
                group_sphere = merge_spheres(group_sphere, all_clusters[ci].self_lod_sphere);
            }

            // Floor by LOCAL cluster-group radius (NOT root_sphere!), so large 260m terrains transition LOD cleanly per local patch
            // instead of locking the entire horizon at LOD 0!
            let local_err_floor = (group_sphere[3] * 0.0008).max(1e-4);
            let real_qem_err = simp.geometric_error.max(local_err_floor);
            let group_err = (max_child_err + real_qem_err).max(max_child_err + 1e-4);

            // Guarantee bit-identical parent error & sphere on every child AND every parent in this group!
            for &ci in &slice {
                all_clusters[ci].parent_error = group_err;
                all_clusters[ci].parent_lod_sphere = group_sphere;
            }

            let grp_sub_mat = slice.first().map(|&ci| all_clusters[ci].sub_material_id).unwrap_or(0);
            let mut parents = partition_into_clusters_adjacency(
                &simp.positions, &simp.normals, &simp.attrs, &simp.indices,
                None, grp_sub_mat, next_lod, group_id, group_err, root_min, root_inv_ext, &mut next_id,
            );
            for p in &mut parents {
                p.self_lod_sphere = group_sphere;
                p.parent_lod_sphere = group_sphere;
            }
            group_id += 1;

            let base = all_clusters.len();
            for offset in 0..parents.len() {
                next_level_indices.push(base + offset);
            }
            all_clusters.extend(parents);
        }

        if next_level_indices.len() >= current_level_indices.len() {
            all_clusters.truncate(prev_clusters_len);
            break;
        }
        lod_level = next_lod;
        current_level_indices = next_level_indices;
    }

    for &ci in &current_level_indices {
        all_clusters[ci].parent_error = 1.0e30;
    }

    BuiltVirtualMeshDag {
        clusters: all_clusters,
        group_count: group_id,
        max_lod_level: lod_level,
        total_lod0_tris,
        root_sphere,
        attr_flags,
    }
}
