// qem.rs — Exact Garland-Heckbert Quadric Error Metrics (QEM) simplifier with strict group-boundary locking.
// Locking all exterior boundary vertices guarantees 100% watertight seams between sibling Cluster Groups across DAG LODs.

use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};
use crate::attrs::VertexAttrs;

#[derive(Clone, Copy, Default, Debug)]
pub struct Quadric {
    // Symmetric 4x4 matrix upper triangle:
    // a00, a01, a02, a03, a11, a12, a13, a22, a23, a33
    pub m: [f64; 10],
}

impl Quadric {
    pub fn from_plane(a: f64, b: f64, c: f64, d: f64) -> Self {
        Self {
            m: [
                a * a, a * b, a * c, a * d,
                b * b, b * c, b * d,
                c * c, c * d,
                d * d,
            ],
        }
    }

    pub fn add(&self, o: &Self) -> Self {
        let mut r = [0.0f64; 10];
        for i in 0..10 {
            r[i] = self.m[i] + o.m[i];
        }
        Self { m: r }
    }

    pub fn eval(&self, p: [f64; 3]) -> f64 {
        let [x, y, z] = p;
        let q = &self.m;
        let v = q[0] * x * x
            + 2.0 * q[1] * x * y
            + 2.0 * q[2] * x * z
            + 2.0 * q[3] * x
            + q[4] * y * y
            + 2.0 * q[5] * y * z
            + 2.0 * q[6] * y
            + q[7] * z * z
            + 2.0 * q[8] * z
            + q[9];
        v.max(0.0)
    }

    /// Solve optimal contraction point or fall back to best of endpoints / midpoint.
    pub fn optimal_point(&self, p1: [f64; 3], p2: [f64; 3]) -> ([f64; 3], f64) {
        let q = &self.m;
        let det = q[0] * (q[4] * q[7] - q[5] * q[5])
            - q[1] * (q[1] * q[7] - q[5] * q[2])
            + q[2] * (q[1] * q[5] - q[4] * q[2]);

        let mid = [
            0.5 * (p1[0] + p2[0]),
            0.5 * (p1[1] + p2[1]),
            0.5 * (p1[2] + p2[2]),
        ];
        let mut best_p = mid;
        let mut best_e = self.eval(mid);

        for cand in [p1, p2] {
            let e = self.eval(cand);
            if e < best_e {
                best_e = e;
                best_p = cand;
            }
        }

        if det.abs() > 1e-10 {
            let inv = 1.0 / det;
            let rhs = [-q[3], -q[6], -q[8]];
            let c00 = q[4] * q[7] - q[5] * q[5];
            let c01 = q[2] * q[5] - q[1] * q[7];
            let c02 = q[1] * q[5] - q[2] * q[4];
            let c11 = q[0] * q[7] - q[2] * q[2];
            let c12 = q[2] * q[1] - q[0] * q[5];
            let c22 = q[0] * q[4] - q[1] * q[1];
            let opt = [
                (c00 * rhs[0] + c01 * rhs[1] + c02 * rhs[2]) * inv,
                (c01 * rhs[0] + c11 * rhs[1] + c12 * rhs[2]) * inv,
                (c02 * rhs[0] + c12 * rhs[1] + c22 * rhs[2]) * inv,
            ];
            // Reject wildly extrapolated vertices (>2x edge length from midpoint)
            let edge_len2 = (p1[0] - p2[0]).powi(2) + (p1[1] - p2[1]).powi(2) + (p1[2] - p2[2]).powi(2);
            let dist_mid2 = (opt[0] - mid[0]).powi(2) + (opt[1] - mid[1]).powi(2) + (opt[2] - mid[2]).powi(2);
            if dist_mid2 <= edge_len2 * 4.0 {
                let e = self.eval(opt);
                if e < best_e {
                    best_e = e;
                    best_p = opt;
                }
            }
        }
        (best_p, best_e)
    }
}

#[derive(Clone, Copy)]
struct CollapseCand {
    cost: f64,
    u: usize,
    v: usize,
    pos: [f64; 3],
    stamp_u: u32,
    stamp_v: u32,
}

impl PartialEq for CollapseCand {
    fn eq(&self, other: &Self) -> bool { self.cost == other.cost }
}
impl Eq for CollapseCand {}
impl PartialOrd for CollapseCand {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> { Some(self.cmp(other)) }
}
impl Ord for CollapseCand {
    fn cmp(&self, other: &Self) -> Ordering {
        other.cost.partial_cmp(&self.cost).unwrap_or(Ordering::Equal)
    }
}

pub struct SimplifyResult {
    pub positions: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub attrs: VertexAttrs,
    pub indices: Vec<u32>,
    pub geometric_error: f32,
    #[allow(dead_code)]
    pub locked_boundary_verts: usize,
}

/// Boundary-locked Garland-Heckbert QEM simplifier with full multi-attribute interpolation (UV0..3, Color0..3, Skin4, Tangent).
/// Any edge belonging to only 1 triangle in this group is locked so adjacent DAG groups & UV seams remain 100% watertight.
pub fn simplify_boundary_locked(
    in_positions: &[[f32; 3]],
    in_indices: &[u32],
    in_attrs: &VertexAttrs,
    target_tris: usize,
    allow_unlock_boundary: bool,
) -> SimplifyResult {
    let v_count = in_positions.len();
    let t_count = in_indices.len() / 3;
    if t_count <= target_tris || v_count < 4 {
        let norms = recompute_normals(in_positions, in_indices);
        return SimplifyResult {
            positions: in_positions.to_vec(),
            normals: norms,
            attrs: in_attrs.clone(),
            indices: in_indices.to_vec(),
            geometric_error: 0.0,
            locked_boundary_verts: 0,
        };
    }

    let mut pos: Vec<[f64; 3]> = in_positions.iter().map(|p| [p[0] as f64, p[1] as f64, p[2] as f64]).collect();
    let mut cur_attrs = in_attrs.clone();
    let mut tris: Vec<[usize; 3]> = (0..t_count)
        .map(|t| [in_indices[t * 3] as usize, in_indices[t * 3 + 1] as usize, in_indices[t * 3 + 2] as usize])
        .collect();
    let mut tri_alive = vec![true; t_count];

    // 1. Identify group exterior boundary edges (incidence == 1) and lock both endpoints.
    let mut edge_counts: HashMap<(usize, usize), u32> = HashMap::with_capacity(t_count * 2);
    for tri in &tris {
        for k in 0..3 {
            let a = tri[k];
            let b = tri[(k + 1) % 3];
            let key = if a < b { (a, b) } else { (b, a) };
            *edge_counts.entry(key).or_insert(0) += 1;
        }
    }
    let mut locked = vec![false; v_count];
    if !allow_unlock_boundary {
        for (&(a, b), &cnt) in &edge_counts {
            if cnt == 1 {
                locked[a] = true;
                locked[b] = true;
            }
        }
    }
    let locked_boundary_verts = locked.iter().filter(|&&b| b).count();

    // 2. Build area-weighted vertex quadrics, adjacency & per-vertex normal-divergence (curvature) for accurate silhouette error.
    let mut quadrics = vec![Quadric::default(); v_count];
    let mut vert_tris: Vec<Vec<usize>> = vec![Vec::new(); v_count];
    let mut vert_area = vec![0.0f64; v_count];
    let mut vert_norm_sum = vec![[0.0f64; 3]; v_count];
    let mut tri_norms: Vec<[f64; 3]> = vec![[0.0, 1.0, 0.0]; t_count];
    for (ti, tri) in tris.iter().enumerate() {
        let (p0, p1, p2) = (pos[tri[0]], pos[tri[1]], pos[tri[2]]);
        let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        let nx = e1[1] * e2[2] - e1[2] * e2[1];
        let ny = e1[2] * e2[0] - e1[0] * e2[2];
        let nz = e1[0] * e2[1] - e1[1] * e2[0];
        let len = (nx * nx + ny * ny + nz * nz).sqrt();
        if len > 1e-12 {
            let a = nx / len;
            let b = ny / len;
            let c = nz / len;
            let d = -(a * p0[0] + b * p0[1] + c * p0[2]);
            let area = 0.5 * len;
            tri_norms[ti] = [a, b, c];
            let mut q = Quadric::from_plane(a, b, c, d);
            for m_val in &mut q.m { *m_val *= area; }
            for &vi in tri {
                quadrics[vi] = quadrics[vi].add(&q);
                vert_area[vi] += area;
                vert_norm_sum[vi][0] += nx;
                vert_norm_sum[vi][1] += ny;
                vert_norm_sum[vi][2] += nz;
            }
        }
        for &vi in tri {
            vert_tris[vi].push(ti);
        }
    }
    let init_pos = pos.clone();
    let init_quadrics = quadrics.clone();
    // Compute per-vertex normal divergence (0 on flat terrain, ~1.0 on sharp statue folds/creases/thin silhouettes).
    let mut vert_curvature = vec![0.0f64; v_count];
    for vi in 0..v_count {
        let s = vert_norm_sum[vi];
        let sl = (s[0] * s[0] + s[1] * s[1] + s[2] * s[2]).sqrt();
        if sl > 1e-12 {
            let avg = [s[0] / sl, s[1] / sl, s[2] / sl];
            let mut min_dot = 1.0f64;
            for &ti in &vert_tris[vi] {
                let tn = tri_norms[ti];
                let d = avg[0] * tn[0] + avg[1] * tn[1] + avg[2] * tn[2];
                if d < min_dot { min_dot = d; }
            }
            vert_curvature[vi] = (1.0 - min_dot).clamp(0.0, 1.5);
        }
        if locked[vi] {
            vert_curvature[vi] = vert_curvature[vi].max(0.5);
        }
    }

    // Union-Find redirect + version stamps
    let mut parent: Vec<usize> = (0..v_count).collect();
    let mut stamps = vec![0u32; v_count];

    fn find(parent: &mut [usize], mut x: usize) -> usize {
        while parent[x] != x {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        x
    }

    // 3. Push initial collapsible edges into min-heap.
    let mut heap: BinaryHeap<CollapseCand> = BinaryHeap::with_capacity(edge_counts.len());
    for &(u, v) in edge_counts.keys() {
        if locked[u] && locked[v] { continue; }
        let q = quadrics[u].add(&quadrics[v]);
        let (opt_p, cost) = if locked[u] {
            (pos[u], q.eval(pos[u]))
        } else if locked[v] {
            (pos[v], q.eval(pos[v]))
        } else {
            q.optimal_point(pos[u], pos[v])
        };
        heap.push(CollapseCand { cost, u, v, pos: opt_p, stamp_u: 0, stamp_v: 0 });
    }

    let mut alive_tris = t_count;
    let mut max_err_sq = 0.0f64;

    while alive_tris > target_tris {
        let Some(cand) = heap.pop() else { break; };
        let u = find(&mut parent, cand.u);
        let v = find(&mut parent, cand.v);
        if u == v || stamps[u] != cand.stamp_u || stamps[v] != cand.stamp_v {
            continue;
        }
        if locked[u] && locked[v] {
            continue;
        }

        // Collapse v -> u (reject collapses that violate link condition, create degenerate slivers, or fold/invert any incident triangle normal!)
        let target_pos = if locked[u] { pos[u] } else if locked[v] { pos[v] } else { cand.pos };
        let mut flips_normal = false;
        let mut nb_u: Vec<usize> = Vec::new();
        let mut shared_tris = 0usize;
        for &ti in &vert_tris[u] {
            if !tri_alive[ti] { continue; }
            let a = find(&mut parent, tris[ti][0]);
            let b = find(&mut parent, tris[ti][1]);
            let c = find(&mut parent, tris[ti][2]);
            if a == v || b == v || c == v { shared_tris += 1; }
            for &w in &[a, b, c] {
                if w != u && w != v && !nb_u.contains(&w) { nb_u.push(w); }
            }
        }
        let mut common_nb: Vec<usize> = Vec::new();
        for &ti in &vert_tris[v] {
            if !tri_alive[ti] { continue; }
            let a = find(&mut parent, tris[ti][0]);
            let b = find(&mut parent, tris[ti][1]);
            let c = find(&mut parent, tris[ti][2]);
            for &w in &[a, b, c] {
                if w != u && w != v && nb_u.contains(&w) && !common_nb.contains(&w) { common_nb.push(w); }
            }
        }
        if shared_tris == 0 || common_nb.len() != shared_tris {
            flips_normal = true;
        }
        'flip_check: for &root_v in &[u, v] {
            if flips_normal { break; }
            for &ti in &vert_tris[root_v] {
                if !tri_alive[ti] { continue; }
                let a = find(&mut parent, tris[ti][0]);
                let b = find(&mut parent, tris[ti][1]);
                let c = find(&mut parent, tris[ti][2]);
                if a == b || b == c || c == a { continue; }
                let has_u = a == u || b == u || c == u;
                let has_v = a == v || b == v || c == v;
                if has_u && has_v { continue; } // triangle collapses to degenerate
                let p0 = pos[a]; let p1 = pos[b]; let p2 = pos[c];
                let n0 = if a == u || a == v { target_pos } else { p0 };
                let n1 = if b == u || b == v { target_pos } else { p1 };
                let n2 = if c == u || c == v { target_pos } else { p2 };
                let oe1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
                let oe2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
                let onx = oe1[1] * oe2[2] - oe1[2] * oe2[1];
                let ony = oe1[2] * oe2[0] - oe1[0] * oe2[2];
                let onz = oe1[0] * oe2[1] - oe1[1] * oe2[0];
                let olen = (onx * onx + ony * ony + onz * onz).sqrt();
                let ne1 = [n1[0] - n0[0], n1[1] - n0[1], n1[2] - n0[2]];
                let ne2 = [n2[0] - n0[0], n2[1] - n0[1], n2[2] - n0[2]];
                let ne3 = [n2[0] - n1[0], n2[1] - n1[1], n2[2] - n1[2]];
                let nnx = ne1[1] * ne2[2] - ne1[2] * ne2[1];
                let nny = ne1[2] * ne2[0] - ne1[0] * ne2[2];
                let nnz = ne1[0] * ne2[1] - ne1[1] * ne2[0];
                let nlen = (nnx * nnx + nny * nny + nnz * nnz).sqrt();
                let perim_sq = ne1[0]*ne1[0] + ne1[1]*ne1[1] + ne1[2]*ne1[2]
                    + ne2[0]*ne2[0] + ne2[1]*ne2[1] + ne2[2]*ne2[2]
                    + ne3[0]*ne3[0] + ne3[1]*ne3[1] + ne3[2]*ne3[2];
                if nlen < (perim_sq * 0.0025).max(1e-6) {
                    flips_normal = true;
                    break 'flip_check;
                }
                let init_n = tri_norms[ti];
                let dot_init = (init_n[0] * nnx + init_n[1] * nny + init_n[2] * nnz) / nlen;
                let dot_cur = if olen > 1e-12 { (onx * nnx + ony * nny + onz * nnz) / (olen * nlen) } else { 1.0 };
                if dot_init < 0.45 || dot_cur < 0.35 {
                    flips_normal = true;
                    break 'flip_check;
                }
            }
        }
        if flips_normal {
            continue;
        }
        // Interpolate all vertex attributes along segment pos[u] -> pos[v] matching target_pos!
        let blend_t = if locked[u] {
            0.0f32
        } else if locked[v] {
            1.0f32
        } else {
            let ex = pos[v][0] - pos[u][0];
            let ey = pos[v][1] - pos[u][1];
            let ez = pos[v][2] - pos[u][2];
            let len2 = ex * ex + ey * ey + ez * ez;
            if len2 > 1e-12 {
                let proj = ((target_pos[0] - pos[u][0]) * ex + (target_pos[1] - pos[u][1]) * ey + (target_pos[2] - pos[u][2]) * ez) / len2;
                proj.clamp(0.0, 1.0) as f32
            } else {
                0.5f32
            }
        };
        cur_attrs.blend_into(u, v, blend_t);
        pos[u] = target_pos;
        locked[u] = locked[u] || locked[v];
        quadrics[u] = quadrics[u].add(&quadrics[v]);
        parent[v] = u;
        stamps[u] += 1;
        stamps[v] += 1;
        if cand.cost > max_err_sq {
            max_err_sq = cand.cost;
        }

        // Merge v's triangles into u and mark degenerate triangles dead.
        let v_list = std::mem::take(&mut vert_tris[v]);
        for ti in v_list {
            if !tri_alive[ti] { continue; }
            for k in 0..3 {
                if find(&mut parent, tris[ti][k]) == u {
                    tris[ti][k] = u;
                }
            }
            let t = tris[ti];
            if t[0] == t[1] || t[1] == t[2] || t[2] == t[0] {
                tri_alive[ti] = false;
                alive_tris -= 1;
            } else {
                vert_tris[u].push(ti);
            }
        }
        // Also prune degenerate triangles already in vert_tris[u]
        let mut neighbors: Vec<usize> = Vec::new();
        for &ti in &vert_tris[u] {
            if !tri_alive[ti] { continue; }
            for k in 0..3 {
                tris[ti][k] = find(&mut parent, tris[ti][k]);
            }
            let t = tris[ti];
            if t[0] == t[1] || t[1] == t[2] || t[2] == t[0] {
                tri_alive[ti] = false;
                alive_tris -= 1;
            } else {
                for &nv in &t {
                    if nv != u { neighbors.push(nv); }
                }
            }
        }
        neighbors.sort_unstable();
        neighbors.dedup();
        for nv in neighbors {
            if locked[u] && locked[nv] { continue; }
            let q = quadrics[u].add(&quadrics[nv]);
            let (opt_p, cost) = if locked[u] {
                (pos[u], q.eval(pos[u]))
            } else if locked[nv] {
                (pos[nv], q.eval(pos[nv]))
            } else {
                q.optimal_point(pos[u], pos[nv])
            };
            heap.push(CollapseCand { cost, u, v: nv, pos: opt_p, stamp_u: stamps[u], stamp_v: stamps[nv] });
        }
    }

    // 4. Measure true world-space geometric error across ALL moved vertices (including survivors!):
    // combine area-normalized point-to-plane RMS with curvature-weighted silhouette displacement, and use
    // the 95th-percentile moved-vertex deviation so single degenerate sliver spikes never lock a whole patch at LOD 0!
    let mut vert_errs: Vec<f64> = Vec::with_capacity(v_count);
    for vi in 0..v_count {
        let surv = find(&mut parent, vi);
        let p_new = pos[surv];
        let p_old = init_pos[vi];
        let dx = p_new[0] - p_old[0];
        let dy = p_new[1] - p_old[1];
        let dz = p_new[2] - p_old[2];
        let disp = (dx * dx + dy * dy + dz * dz).sqrt();
        if disp <= 1e-9 { continue; }
        let plane_rms = if vert_area[vi] > 1e-12 {
            (init_quadrics[vi].eval(p_new) / vert_area[vi]).sqrt()
        } else {
            0.0
        };
        let silhouette_err = disp * (0.28 * vert_curvature[vi]);
        vert_errs.push(plane_rms.max(silhouette_err));
    }
    let mut max_world_err = if !vert_errs.is_empty() {
        vert_errs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
        let idx95 = ((vert_errs.len() - 1) * 95) / 100;
        vert_errs[idx95]
    } else {
        0.0
    };
    if max_world_err <= 1e-6 {
        max_world_err = (max_err_sq / 6.0).sqrt();
    }

    // 5. Compact surviving vertices, attributes, and triangles.
    let mut remap: HashMap<usize, u32> = HashMap::new();
    let mut out_pos: Vec<[f32; 3]> = Vec::new();
    let mut out_attrs = VertexAttrs::with_capacity_like(&cur_attrs, v_count);
    let mut out_idx: Vec<u32> = Vec::with_capacity(alive_tris * 3);
    for (ti, &alive) in tri_alive.iter().enumerate() {
        if !alive { continue; }
        let t = [find(&mut parent, tris[ti][0]), find(&mut parent, tris[ti][1]), find(&mut parent, tris[ti][2])];
        if t[0] == t[1] || t[1] == t[2] || t[2] == t[0] { continue; }
        for &vi in &t {
            let next_id = *remap.entry(vi).or_insert_with(|| {
                let id = out_pos.len() as u32;
                out_pos.push([pos[vi][0] as f32, pos[vi][1] as f32, pos[vi][2] as f32]);
                out_attrs.push_from(&cur_attrs, vi);
                id
            });
            out_idx.push(next_id);
        }
    }
    let out_normals = recompute_normals(&out_pos, &out_idx);
    SimplifyResult {
        positions: out_pos,
        normals: out_normals,
        attrs: out_attrs,
        indices: out_idx,
        geometric_error: max_world_err as f32,
        locked_boundary_verts,
    }
}

pub fn recompute_normals(positions: &[[f32; 3]], indices: &[u32]) -> Vec<[f32; 3]> {
    let mut acc = vec![[0.0f64; 3]; positions.len()];
    for tri in indices.chunks_exact(3) {
        let (a, b, c) = (tri[0] as usize, tri[1] as usize, tri[2] as usize);
        let (p0, p1, p2) = (positions[a], positions[b], positions[c]);
        let e1 = [(p1[0] - p0[0]) as f64, (p1[1] - p0[1]) as f64, (p1[2] - p0[2]) as f64];
        let e2 = [(p2[0] - p0[0]) as f64, (p2[1] - p0[1]) as f64, (p2[2] - p0[2]) as f64];
        let nx = e1[1] * e2[2] - e1[2] * e2[1];
        let ny = e1[2] * e2[0] - e1[0] * e2[2];
        let nz = e1[0] * e2[1] - e1[1] * e2[0];
        for idx in [a, b, c] {
            acc[idx][0] += nx;
            acc[idx][1] += ny;
            acc[idx][2] += nz;
        }
    }
    acc.into_iter()
        .map(|n| {
            let l = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
            if l > 1e-12 {
                [(n[0] / l) as f32, (n[1] / l) as f32, (n[2] / l) as f32]
            } else {
                [0.0, 1.0, 0.0]
            }
        })
        .collect()
}
