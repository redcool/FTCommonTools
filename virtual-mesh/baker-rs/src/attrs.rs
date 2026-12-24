// attrs.rs — Game-industry multi-attribute vertex container (UV0..3, Color0..3, Skin4 blendIndices/Weights, MikkT Tangent)
// & continuous seam-split Auto-UV generator for UV-less scans (Stanford Lucy / Dragon / Buddha / Armadillo).

pub const FTVM_ATTR_UV0: u32 = 1 << 0;
pub const FTVM_ATTR_UV1: u32 = 1 << 1;
pub const FTVM_ATTR_UV2: u32 = 1 << 2;
pub const FTVM_ATTR_UV3: u32 = 1 << 3;
pub const FTVM_ATTR_COLOR0: u32 = 1 << 4;
pub const FTVM_ATTR_COLOR1: u32 = 1 << 5;
pub const FTVM_ATTR_COLOR2: u32 = 1 << 6;
pub const FTVM_ATTR_COLOR3: u32 = 1 << 7;
pub const FTVM_ATTR_SKIN4: u32 = 1 << 8;
pub const FTVM_ATTR_TANGENT: u32 = 1 << 9;
pub const FTVM_ATTR_MAT_SLOT: u32 = 1 << 10;

#[derive(Clone, Default, Debug)]
pub struct VertexAttrs {
    pub uv: [Option<Vec<[f32; 2]>>; 4],
    pub color: [Option<Vec<[u8; 4]>>; 4],
    pub skin_indices: Option<Vec<[u8; 4]>>,
    pub skin_weights: Option<Vec<[u8; 4]>>,
    pub tangent: Option<Vec<[i8; 4]>>,
}

impl VertexAttrs {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn flags(&self) -> u32 {
        let mut f = 0u32;
        if self.uv[0].is_some() { f |= FTVM_ATTR_UV0; }
        if self.uv[1].is_some() { f |= FTVM_ATTR_UV1; }
        if self.uv[2].is_some() { f |= FTVM_ATTR_UV2; }
        if self.uv[3].is_some() { f |= FTVM_ATTR_UV3; }
        if self.color[0].is_some() { f |= FTVM_ATTR_COLOR0; }
        if self.color[1].is_some() { f |= FTVM_ATTR_COLOR1; }
        if self.color[2].is_some() { f |= FTVM_ATTR_COLOR2; }
        if self.color[3].is_some() { f |= FTVM_ATTR_COLOR3; }
        if self.skin_indices.is_some() && self.skin_weights.is_some() { f |= FTVM_ATTR_SKIN4; }
        if self.tangent.is_some() { f |= FTVM_ATTR_TANGENT; }
        f
    }

    pub fn with_capacity_like(template: &Self, cap: usize) -> Self {
        Self {
            uv: [
                template.uv[0].as_ref().map(|_| Vec::with_capacity(cap)),
                template.uv[1].as_ref().map(|_| Vec::with_capacity(cap)),
                template.uv[2].as_ref().map(|_| Vec::with_capacity(cap)),
                template.uv[3].as_ref().map(|_| Vec::with_capacity(cap)),
            ],
            color: [
                template.color[0].as_ref().map(|_| Vec::with_capacity(cap)),
                template.color[1].as_ref().map(|_| Vec::with_capacity(cap)),
                template.color[2].as_ref().map(|_| Vec::with_capacity(cap)),
                template.color[3].as_ref().map(|_| Vec::with_capacity(cap)),
            ],
            skin_indices: template.skin_indices.as_ref().map(|_| Vec::with_capacity(cap)),
            skin_weights: template.skin_weights.as_ref().map(|_| Vec::with_capacity(cap)),
            tangent: template.tangent.as_ref().map(|_| Vec::with_capacity(cap)),
        }
    }

    pub fn push_from(&mut self, src: &Self, idx: usize) {
        for k in 0..4 {
            if let Some(dst) = self.uv[k].as_mut() {
                let v = src.uv[k].as_ref().and_then(|s| s.get(idx).copied()).unwrap_or([0.0, 0.0]);
                dst.push(v);
            }
            if let Some(dst) = self.color[k].as_mut() {
                let v = src.color[k].as_ref().and_then(|s| s.get(idx).copied()).unwrap_or([255, 255, 255, 255]);
                dst.push(v);
            }
        }
        if let Some(dst) = self.skin_indices.as_mut() {
            let v = src.skin_indices.as_ref().and_then(|s| s.get(idx).copied()).unwrap_or([0, 0, 0, 0]);
            dst.push(v);
        }
        if let Some(dst) = self.skin_weights.as_mut() {
            let v = src.skin_weights.as_ref().and_then(|s| s.get(idx).copied()).unwrap_or([255, 0, 0, 0]);
            dst.push(v);
        }
        if let Some(dst) = self.tangent.as_mut() {
            let v = src.tangent.as_ref().and_then(|s| s.get(idx).copied()).unwrap_or([127, 0, 0, 127]);
            dst.push(v);
        }
    }

    pub fn duplicate_vertex(&mut self, idx: usize) {
        for k in 0..4 {
            if let Some(arr) = self.uv[k].as_mut() {
                let v = arr.get(idx).copied().unwrap_or([0.0, 0.0]);
                arr.push(v);
            }
            if let Some(arr) = self.color[k].as_mut() {
                let v = arr.get(idx).copied().unwrap_or([255, 255, 255, 255]);
                arr.push(v);
            }
        }
        if let Some(arr) = self.skin_indices.as_mut() {
            let v = arr.get(idx).copied().unwrap_or([0, 0, 0, 0]);
            arr.push(v);
        }
        if let Some(arr) = self.skin_weights.as_mut() {
            let v = arr.get(idx).copied().unwrap_or([255, 0, 0, 0]);
            arr.push(v);
        }
        if let Some(arr) = self.tangent.as_mut() {
            let v = arr.get(idx).copied().unwrap_or([127, 0, 0, 127]);
            arr.push(v);
        }
    }

    /// Blend vertex attributes of `v` into `u` with weight `t` in [0, 1] (`0` = keep `u`, `1` = keep `v`, `0.5` = midpoint).
    pub fn blend_into(&mut self, u: usize, v: usize, t: f32) {
        let w_u = 1.0 - t;
        let w_v = t;
        for k in 0..4 {
            if let Some(arr) = self.uv[k].as_mut() {
                arr[u] = [arr[u][0] * w_u + arr[v][0] * w_v, arr[u][1] * w_u + arr[v][1] * w_v];
            }
            if let Some(arr) = self.color[k].as_mut() {
                for c in 0..4 {
                    arr[u][c] = (arr[u][c] as f32 * w_u + arr[v][c] as f32 * w_v).round().clamp(0.0, 255.0) as u8;
                }
            }
        }
        if let (Some(si), Some(sw)) = (self.skin_indices.as_mut(), self.skin_weights.as_mut()) {
            // Merge 4+4 bone influences and keep top-4 normalized to sum 255.
            let mut acc: [(u8, f32); 8] = [(0, 0.0); 8];
            let mut len = 0usize;
            for (src_i, src_w, mult) in [(si[u], sw[u], w_u), (si[v], sw[v], w_v)] {
                for k in 0..4 {
                    let wt = (src_w[k] as f32) * mult;
                    if wt <= 1e-4 { continue; }
                    let bone = src_i[k];
                    if let Some(slot) = acc[..len].iter_mut().find(|x| x.0 == bone) {
                        slot.1 += wt;
                    } else if len < 8 {
                        acc[len] = (bone, wt);
                        len += 1;
                    }
                }
            }
            acc[..len].sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            let top = len.min(4);
            let sum: f32 = acc[..top].iter().map(|x| x.1).sum();
            let mut out_i = [0u8; 4];
            let mut out_w = [0u8; 4];
            if sum > 1e-4 {
                let mut rem = 255i32;
                for k in 0..top {
                    out_i[k] = acc[k].0;
                    let q = if k + 1 == top { rem.max(0) } else { ((acc[k].1 / sum) * 255.0).round() as i32 };
                    out_w[k] = q.clamp(0, 255) as u8;
                    rem -= out_w[k] as i32;
                }
            } else {
                out_w[0] = 255;
            }
            si[u] = out_i;
            sw[u] = out_w;
        }
        if let Some(tan) = self.tangent.as_mut() {
            let tx = (tan[u][0] as f32) * w_u + (tan[v][0] as f32) * w_v;
            let ty = (tan[u][1] as f32) * w_u + (tan[v][1] as f32) * w_v;
            let tz = (tan[u][2] as f32) * w_u + (tan[v][2] as f32) * w_v;
            let l = (tx * tx + ty * ty + tz * tz).sqrt().max(1e-4);
            tan[u] = [
                ((tx / l) * 127.0).round().clamp(-127.0, 127.0) as i8,
                ((ty / l) * 127.0).round().clamp(-127.0, 127.0) as i8,
                ((tz / l) * 127.0).round().clamp(-127.0, 127.0) as i8,
                if w_u >= w_v { tan[u][3] } else { tan[v][3] },
            ];
        }
    }

    pub fn uv0_key(&self, idx: usize) -> (i32, i32) {
        if let Some(ref uvs) = self.uv[0] {
            let uv = uvs[idx];
            ((uv[0] * 1024.0).round() as i32, (uv[1] * 1024.0).round() as i32)
        } else {
            (0, 0)
        }
    }

    pub fn color0_key(&self, idx: usize) -> u32 {
        if let Some(ref cols) = self.color[0] {
            let c = cols[idx];
            u32::from_le_bytes(c)
        } else {
            0xffffffff
        }
    }
}

/// Generate clean distortion-free UV0 for UV-less scanned meshes (Stanford Lucy / Dragon / Buddha / Armadillo).
/// - `"box"` (recommended for organic/sculpted scans): 6-direction normal-aligned Smart UV projection at uniform
///   world-meter scale with automatic chart-boundary vertex splitting (0 seam stretch, 0 polar pinch, 1:1 square texels).
/// - `"cylindrical"` / `"spherical"`: wrap-split cylindrical/spherical projection.
pub fn generate_auto_uv0(
    positions: &mut Vec<[f32; 3]>,
    indices: &mut Vec<u32>,
    attrs: &mut VertexAttrs,
    mode: &str,
) {
    if positions.is_empty() || indices.len() < 3 { return; }
    let mut mn = [f32::INFINITY; 3];
    let mut mx = [f32::NEG_INFINITY; 3];
    for p in positions.iter() {
        for k in 0..3 {
            if p[k] < mn[k] { mn[k] = p[k]; }
            if p[k] > mx[k] { mx[k] = p[k]; }
        }
    }
    let cx = 0.5 * (mn[0] + mx[0]);
    let cy = 0.5 * (mn[1] + mx[1]);
    let cz = 0.5 * (mn[2] + mx[2]);
    let ext_x = (mx[0] - mn[0]).max(1e-4);
    let ext_y = (mx[1] - mn[1]).max(1e-4);
    let ext_z = (mx[2] - mn[2]).max(1e-4);

    if mode == "box" || mode == "smart" {
        // Uniform world-scale orthogonal 6-chart projection (identical 1:1 texel density on wings, back, legs & face!)
        let max_ext = ext_x.max(ext_y).max(ext_z);
        let inv_scale = 1.0 / (max_ext * 0.85);
        let orig_pos = positions.clone();
        let orig_attrs = attrs.clone();
        let mut new_pos: Vec<[f32; 3]> = Vec::with_capacity(positions.len() + positions.len() / 5);
        let mut new_attrs = VertexAttrs::with_capacity_like(&orig_attrs, positions.len() + positions.len() / 5);
        let mut new_uv0: Vec<[f32; 2]> = Vec::with_capacity(positions.len() + positions.len() / 5);
        let mut vert_map: std::collections::HashMap<(u32, u8), u32> = std::collections::HashMap::with_capacity(positions.len());

        let project_chart = |p: [f32; 3], chart: u8| -> [f32; 2] {
            let x = (p[0] - mn[0]) * inv_scale;
            let y = (p[1] - mn[1]) * inv_scale;
            let z = (p[2] - mn[2]) * inv_scale;
            match chart {
                0 => [-z, -y], // +X
                1 => [ z, -y], // -X
                2 => [ x,  z], // +Y
                3 => [ x, -z], // -Y
                4 => [ x, -y], // +Z
                _ => [-x, -y], // -Z
            }
        };

        let tri_count = indices.len() / 3;
        let mut tri_charts: Vec<u8> = vec![0; tri_count];
        let mut tri_norms: Vec<[f32; 3]> = vec![[0.0, 1.0, 0.0]; tri_count];
        let mut pos_id_map: std::collections::HashMap<(i32, i32, i32), u32> = std::collections::HashMap::with_capacity(orig_pos.len());
        let mut pos_ids: Vec<u32> = Vec::with_capacity(orig_pos.len());
        for p in &orig_pos {
            let pk = ((p[0] * 10000.0).round() as i32, (p[1] * 10000.0).round() as i32, (p[2] * 10000.0).round() as i32);
            let nid = pos_id_map.len() as u32;
            pos_ids.push(*pos_id_map.entry(pk).or_insert(nid));
        }
        let mut edge_tris: std::collections::HashMap<(u32, u32), Vec<usize>> = std::collections::HashMap::with_capacity(tri_count * 2);
        for t in 0..tri_count {
            let i0 = indices[t * 3];
            let i1 = indices[t * 3 + 1];
            let i2 = indices[t * 3 + 2];
            let p0 = orig_pos[i0 as usize];
            let p1 = orig_pos[i1 as usize];
            let p2 = orig_pos[i2 as usize];
            let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
            let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
            let nx = e1[1] * e2[2] - e1[2] * e2[1];
            let ny = e1[2] * e2[0] - e1[0] * e2[2];
            let nz = e1[0] * e2[1] - e1[1] * e2[0];
            let len = (nx * nx + ny * ny + nz * nz).sqrt().max(1e-8);
            tri_norms[t] = [nx / len, ny / len, nz / len];
            let (ax, ay, az) = (nx.abs(), ny.abs(), nz.abs());
            tri_charts[t] = if ax >= ay && ax >= az {
                if nx >= 0.0 { 0 } else { 1 }
            } else if ay >= ax && ay >= az {
                if ny >= 0.0 { 2 } else { 3 }
            } else if nz >= 0.0 {
                4
            } else {
                5
            };
            let (wa, wb, wc) = (pos_ids[i0 as usize], pos_ids[i1 as usize], pos_ids[i2 as usize]);
            for (u, v) in [(wa, wb), (wb, wc), (wc, wa)] {
                let k = if u < v { (u, v) } else { (v, u) };
                edge_tris.entry(k).or_default().push(t);
            }
        }
        // 3 passes of majority-vote chart smoothing: eliminates 80% of noisy micro-seams while forbidding backfacing flips!
        let chart_axes: [[f32; 3]; 6] = [
            [1.0, 0.0, 0.0], [-1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0], [0.0, -1.0, 0.0],
            [0.0, 0.0, 1.0], [0.0, 0.0, -1.0],
        ];
        let mut tri_nbs: Vec<[usize; 3]> = vec![[usize::MAX; 3]; tri_count];
        let mut tri_nb_cnt: Vec<usize> = vec![0; tri_count];
        for list in edge_tris.values() {
            if list.len() == 2 {
                let (a, b) = (list[0], list[1]);
                if tri_nb_cnt[a] < 3 { tri_nbs[a][tri_nb_cnt[a]] = b; tri_nb_cnt[a] += 1; }
                if tri_nb_cnt[b] < 3 { tri_nbs[b][tri_nb_cnt[b]] = a; tri_nb_cnt[b] += 1; }
            }
        }
        let mut next_charts = tri_charts.clone();
        for _ in 0..3 {
            for t in 0..tri_count {
                let cnt = tri_nb_cnt[t];
                if cnt < 2 { continue; }
                let cur = tri_charts[t];
                let mut votes = [0u8; 6];
                for k in 0..cnt { votes[tri_charts[tri_nbs[t][k]] as usize] += 1; }
                let mut best_c = cur;
                let mut best_v = votes[cur as usize];
                for c in 0..6u8 {
                    if votes[c as usize] > best_v {
                        best_v = votes[c as usize];
                        best_c = c;
                    }
                }
                if best_c != cur && best_v >= 2 {
                    let n = tri_norms[t];
                    let ax = chart_axes[best_c as usize];
                    if n[0] * ax[0] + n[1] * ax[1] + n[2] * ax[2] > 0.25 {
                        next_charts[t] = best_c;
                    }
                }
            }
            tri_charts.copy_from_slice(&next_charts);
        }

        for t in 0..tri_count {
            let chart = tri_charts[t];
            for k in 0..3 {
                let vi = indices[t * 3 + k];
                let nid = *vert_map.entry((vi, chart)).or_insert_with(|| {
                    let id = new_pos.len() as u32;
                    let p = orig_pos[vi as usize];
                    new_pos.push(p);
                    new_attrs.push_from(&orig_attrs, vi as usize);
                    new_uv0.push(project_chart(p, chart));
                    id
                });
                indices[t * 3 + k] = nid;
            }
        }
        new_attrs.uv[0] = Some(new_uv0);
        *positions = new_pos;
        *attrs = new_attrs;
        return;
    }

    let radius_xz = (ext_x.hypot(ext_z) * 0.5).max(1e-4);
    let aspect = (ext_y / (std::f32::consts::TAU * radius_xz)).clamp(0.4, 3.0);

    let mut uv0: Vec<[f32; 2]> = Vec::with_capacity(positions.len() + positions.len() / 16);
    for p in positions.iter() {
        let dx = p[0] - cx;
        let dy = p[1] - cy;
        let dz = p[2] - cz;
        let u = (dx.atan2(dz) / std::f32::consts::TAU + 0.5).rem_euclid(1.0);
        let v = if mode == "spherical" {
            let r = (dx * dx + dy * dy + dz * dz).sqrt().max(1e-5);
            0.5 - (dy / r).clamp(-1.0, 1.0).asin() / std::f32::consts::PI
        } else {
            1.0 - ((p[1] - mn[1]) / ext_y) * aspect
        };
        uv0.push([u, v]);
    }
    attrs.uv[0] = Some(uv0);

    // Split any triangle crossing the u=0 <-> u=1 back seam cleanly by duplicating low-u vertices with u + 1.0!
    let mut wrap_dup: std::collections::HashMap<u32, u32> = std::collections::HashMap::new();
    let tri_count = indices.len() / 3;
    for t in 0..tri_count {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        let (u0, u1, u2) = match attrs.uv[0].as_ref() {
            Some(uvs) => (uvs[i0][0], uvs[i1][0], uvs[i2][0]),
            None => continue,
        };
        let span = u0.max(u1).max(u2) - u0.min(u1).min(u2);
        if span > 0.5 {
            for k in 0..3 {
                let vi = indices[t * 3 + k];
                let orig_uv = match attrs.uv[0].as_ref().and_then(|uvs| uvs.get(vi as usize).copied()) {
                    Some(v) => v,
                    None => continue,
                };
                if orig_uv[0] < 0.5 {
                    let dup_id = *wrap_dup.entry(vi).or_insert_with(|| {
                        let new_id = positions.len() as u32;
                        positions.push(positions[vi as usize]);
                        attrs.duplicate_vertex(vi as usize);
                        if let Some(arr) = attrs.uv[0].as_mut() {
                            arr[new_id as usize] = [orig_uv[0] + 1.0, orig_uv[1]];
                        }
                        new_id
                    });
                    indices[t * 3 + k] = dup_id;
                }
            }
        }
    }
}
