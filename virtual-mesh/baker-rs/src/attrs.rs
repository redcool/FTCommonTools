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

/// Generate clean continuous cylindrical or spherical UV0 for UV-less scanned meshes (Stanford Lucy / Dragon / etc.),
/// automatically splitting triangles that cross the u = 0 <-> 1 back seam so ZERO triangles wrap or smear!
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
    let ext_y = (mx[1] - mn[1]).max(1e-4);
    let radius_xz = ((mx[0] - mn[0]).hypot(mx[2] - mn[2]) * 0.5).max(1e-4);
    let aspect = (ext_y / (std::f32::consts::TAU * radius_xz)).clamp(0.4, 3.0);

    let mut uv0: Vec<[f32; 2]> = Vec::with_capacity(positions.len() + positions.len() / 16);
    for p in positions.iter() {
        let dx = p[0] - cx;
        let dy = p[1] - cy;
        let dz = p[2] - cz;
        let u = (dx.atan2(dz) / std::f32::consts::TAU + 0.5).fract();
        let v = if mode == "spherical" {
            let r = (dx * dx + dy * dy + dz * dz).sqrt().max(1e-5);
            0.5 + (dy / r).clamp(-1.0, 1.0).asin() / std::f32::consts::PI
        } else {
            ((p[1] - mn[1]) / ext_y) * aspect * 2.0
        };
        uv0.push([u * 2.0, v]);
    }
    attrs.uv[0] = Some(uv0);

    // Split any triangle crossing the cylindrical u=0 <-> u=2 wrap seam by duplicating low-u vertices with u + 2.0!
    let mut wrap_dup: std::collections::HashMap<u32, u32> = std::collections::HashMap::new();
    let tri_count = indices.len() / 3;
    for t in 0..tri_count {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        let uvs = attrs.uv[0].as_ref().unwrap();
        let (u0, u1, u2) = (uvs[i0][0], uvs[i1][0], uvs[i2][0]);
        let span = u0.max(u1).max(u2) - u0.min(u1).min(u2);
        if span > 1.0 {
            for k in 0..3 {
                let vi = indices[t * 3 + k];
                let u_val = attrs.uv[0].as_ref().unwrap()[vi as usize][0];
                if u_val < 1.0 {
                    let dup_id = *wrap_dup.entry(vi).or_insert_with(|| {
                        let new_id = positions.len() as u32;
                        positions.push(positions[vi as usize]);
                        let orig_uv = attrs.uv[0].as_ref().unwrap()[vi as usize];
                        attrs.duplicate_vertex(vi as usize);
                        if let Some(arr) = attrs.uv[0].as_mut() {
                            arr[new_id as usize] = [orig_uv[0] + 2.0, orig_uv[1]];
                        }
                        new_id
                    });
                    indices[t * 3 + k] = dup_id;
                }
            }
        }
    }
}
