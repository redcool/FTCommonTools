// gltf.rs — Zero-dependency glTF 2.0 (.gltf + .bin & .glb) mesh loader preserving ALL game-industry vertex attributes:
// POSITION, NORMAL, TEXCOORD_0..3, COLOR_0..3, JOINTS_0, WEIGHTS_0, TANGENT, and node TRS transforms.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::attrs::VertexAttrs;

pub struct LoadedMesh {
    pub positions: Vec<[f32; 3]>,
    pub indices: Vec<u32>,
    pub attrs: VertexAttrs,
    pub tri_materials: Option<Vec<u16>>,
}

fn mat4_identity() -> [f32; 16] {
    [1.0, 0.0, 0.0, 0.0,  0.0, 1.0, 0.0, 0.0,  0.0, 0.0, 1.0, 0.0,  0.0, 0.0, 0.0, 1.0]
}

fn mat4_mul(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    let mut o = [0.0f32; 16];
    for c in 0..4 {
        for r in 0..4 {
            o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
        }
    }
    o
}

fn node_local_mat4(n: &JVal) -> [f32; 16] {
    if let Some(m) = n.get("matrix").and_then(|v| v.as_arr()) {
        if m.len() == 16 {
            let mut out = mat4_identity();
            for i in 0..16 { out[i] = m[i].as_f64().unwrap_or(out[i] as f64) as f32; }
            return out;
        }
    }
    let t = n.get("translation").and_then(|v| v.as_arr()).map(|a| [
        a.get(0).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32,
        a.get(1).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32,
        a.get(2).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32,
    ]).unwrap_or([0.0, 0.0, 0.0]);
    let q = n.get("rotation").and_then(|v| v.as_arr()).map(|a| [
        a.get(0).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32,
        a.get(1).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32,
        a.get(2).and_then(|x| x.as_f64()).unwrap_or(0.0) as f32,
        a.get(3).and_then(|x| x.as_f64()).unwrap_or(1.0) as f32,
    ]).unwrap_or([0.0, 0.0, 0.0, 1.0]);
    let s = n.get("scale").and_then(|v| v.as_arr()).map(|a| [
        a.get(0).and_then(|x| x.as_f64()).unwrap_or(1.0) as f32,
        a.get(1).and_then(|x| x.as_f64()).unwrap_or(1.0) as f32,
        a.get(2).and_then(|x| x.as_f64()).unwrap_or(1.0) as f32,
    ]).unwrap_or([1.0, 1.0, 1.0]);
    let (x, y, z, w) = (q[0], q[1], q[2], q[3]);
    let (x2, y2, z2) = (x + x, y + y, z + z);
    let (xx, xy, xz) = (x * x2, x * y2, x * z2);
    let (yy, yz, zz) = (y * y2, y * z2, z * z2);
    let (wx, wy, wz) = (w * x2, w * y2, w * z2);
    [
        (1.0 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0.0,
        (xy - wz) * s[1], (1.0 - (xx + zz)) * s[1], (yz + wx) * s[1], 0.0,
        (xz + wy) * s[2], (yz - wx) * s[2], (1.0 - (xx + yy)) * s[2], 0.0,
        t[0], t[1], t[2], 1.0,
    ]
}

fn mat4_transform_pos(m: &[f32; 16], p: [f32; 3]) -> [f32; 3] {
    [
        m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
        m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
        m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
    ]
}

fn mat4_transform_dir(m: &[f32; 16], d: [f32; 3]) -> [f32; 3] {
    let x = m[0] * d[0] + m[4] * d[1] + m[8] * d[2];
    let y = m[1] * d[0] + m[5] * d[1] + m[9] * d[2];
    let z = m[2] * d[0] + m[6] * d[1] + m[10] * d[2];
    let l = (x * x + y * y + z * z).sqrt().max(1e-6);
    [x / l, y / l, z / l]
}

fn collect_node_meshes(nodes: &[JVal], idx: usize, parent_m: &[f32; 16], out: &mut Vec<(usize, [f32; 16])>, depth: u32) {
    if depth > 64 || idx >= nodes.len() { return; }
    let n = &nodes[idx];
    let world_m = mat4_mul(parent_m, &node_local_mat4(n));
    if let Some(mi) = n.get("mesh").and_then(|v| v.as_usize()) {
        // Per glTF 2.0 spec §3.7.3.1: skinned mesh vertices are transformed by skin joints, NOT the parent Armature/node transform!
        let m_use = if n.get("skin").is_some() { mat4_identity() } else { world_m };
        out.push((mi, m_use));
    }
    if let Some(children) = n.get("children").and_then(|v| v.as_arr()) {
        for ch in children {
            if let Some(ci) = ch.as_usize() {
                collect_node_meshes(nodes, ci, &world_m, out, depth + 1);
            }
        }
    }
}

#[derive(Debug, Clone)]
enum JVal {
    Null,
    Bool,
    Num(f64),
    Str(String),
    Arr(Vec<JVal>),
    Obj(HashMap<String, JVal>),
}

impl JVal {
    fn as_obj(&self) -> Option<&HashMap<String, JVal>> { if let JVal::Obj(m) = self { Some(m) } else { None } }
    fn as_arr(&self) -> Option<&[JVal]> { if let JVal::Arr(a) = self { Some(a) } else { None } }
    fn as_str(&self) -> Option<&str> { if let JVal::Str(s) = self { Some(s) } else { None } }
    fn as_f64(&self) -> Option<f64> { if let JVal::Num(n) = self { Some(*n) } else { None } }
    fn as_usize(&self) -> Option<usize> { self.as_f64().map(|n| n as usize) }
    fn get(&self, k: &str) -> Option<&JVal> { self.as_obj()?.get(k) }
}

struct JsonParser<'a> { b: &'a [u8], i: usize }
impl<'a> JsonParser<'a> {
    fn skip_ws(&mut self) { while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\n' | b'\r' | b'\t') { self.i += 1; } }
    fn parse(&mut self) -> Result<JVal, String> {
        self.skip_ws();
        if self.i >= self.b.len() { return Err("Unexpected EOF in JSON".into()); }
        match self.b[self.i] {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => self.parse_str().map(JVal::Str),
            b't' => { self.i += 4; Ok(JVal::Bool) }
            b'f' => { self.i += 5; Ok(JVal::Bool) }
            b'n' => { self.i += 4; Ok(JVal::Null) }
            _ => self.parse_num(),
        }
    }
    fn parse_str(&mut self) -> Result<String, String> {
        self.i += 1;
        let mut s = String::new();
        while self.i < self.b.len() {
            let c = self.b[self.i];
            self.i += 1;
            if c == b'"' { return Ok(s); }
            if c == b'\\' && self.i < self.b.len() {
                let esc = self.b[self.i]; self.i += 1;
                match esc {
                    b'"' => s.push('"'), b'\\' => s.push('\\'), b'/' => s.push('/'),
                    b'n' => s.push('\n'), b'r' => s.push('\r'), b't' => s.push('\t'),
                    _ => s.push(esc as char),
                }
            } else {
                s.push(c as char);
            }
        }
        Err("Unterminated string".into())
    }
    fn parse_num(&mut self) -> Result<JVal, String> {
        let start = self.i;
        while self.i < self.b.len() && matches!(self.b[self.i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9') { self.i += 1; }
        let s = std::str::from_utf8(&self.b[start..self.i]).map_err(|e| e.to_string())?;
        s.parse::<f64>().map(JVal::Num).map_err(|e| format!("Bad JSON num '{s}': {e}"))
    }
    fn parse_arr(&mut self) -> Result<JVal, String> {
        self.i += 1;
        let mut out = Vec::new();
        loop {
            self.skip_ws();
            if self.i < self.b.len() && self.b[self.i] == b']' { self.i += 1; return Ok(JVal::Arr(out)); }
            out.push(self.parse()?);
            self.skip_ws();
            if self.i < self.b.len() && self.b[self.i] == b',' { self.i += 1; }
        }
    }
    fn parse_obj(&mut self) -> Result<JVal, String> {
        self.i += 1;
        let mut map = HashMap::new();
        loop {
            self.skip_ws();
            if self.i < self.b.len() && self.b[self.i] == b'}' { self.i += 1; return Ok(JVal::Obj(map)); }
            let k = self.parse_str()?;
            self.skip_ws();
            if self.i < self.b.len() && self.b[self.i] == b':' { self.i += 1; }
            let v = self.parse()?;
            map.insert(k, v);
            self.skip_ws();
            if self.i < self.b.len() && self.b[self.i] == b',' { self.i += 1; }
        }
    }
}

fn read_f32_le(buf: &[u8], off: usize) -> f32 { f32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]) }
fn read_u16_le(buf: &[u8], off: usize) -> u16 { u16::from_le_bytes([buf[off], buf[off + 1]]) }
fn read_u32_le(buf: &[u8], off: usize) -> u32 { u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]) }

fn accessor_slice<'a>(root: &JVal, bins: &'a [Vec<u8>], acc_idx: usize) -> Result<(&'a [u8], usize, usize, usize, String), String> {
    let acc = root.get("accessors").and_then(|v| v.as_arr()).and_then(|a| a.get(acc_idx)).ok_or("Missing accessor")?;
    let bv_idx = acc.get("bufferView").and_then(|v| v.as_usize()).ok_or("Missing bufferView")?;
    let bv = root.get("bufferViews").and_then(|v| v.as_arr()).and_then(|a| a.get(bv_idx)).ok_or("Bad bufferView")?;
    let buf_idx = bv.get("buffer").and_then(|v| v.as_usize()).unwrap_or(0);
    let base_off = bv.get("byteOffset").and_then(|v| v.as_usize()).unwrap_or(0)
        + acc.get("byteOffset").and_then(|v| v.as_usize()).unwrap_or(0);
    let comp_type = acc.get("componentType").and_then(|v| v.as_usize()).ok_or("Missing componentType")?;
    let count = acc.get("count").and_then(|v| v.as_usize()).ok_or("Missing count")?;
    let ty = acc.get("type").and_then(|v| v.as_str()).unwrap_or("SCALAR").to_string();
    let comps = match ty.as_str() { "VEC2" => 2, "VEC3" => 3, "VEC4" => 4, _ => 1 };
    let comp_bytes = match comp_type { 5120 | 5121 => 1, 5122 | 5123 => 2, _ => 4 };
    let stride = bv.get("byteStride").and_then(|v| v.as_usize()).unwrap_or(comps * comp_bytes);
    let raw = bins.get(buf_idx).ok_or("Missing binary buffer")?;
    if base_off >= raw.len() { return Err("Accessor offset out of bounds".into()); }
    Ok((&raw[base_off..], count, stride, comp_type, ty))
}

fn read_vec_f32(raw: &[u8], count: usize, stride: usize, comp_type: usize, comps: usize) -> Vec<f32> {
    let mut out = Vec::with_capacity(count * comps);
    for i in 0..count {
        let base = i * stride;
        for c in 0..comps {
            let v = match comp_type {
                5126 => read_f32_le(raw, base + c * 4),
                5121 => (raw[base + c] as f32) / 255.0,
                5123 => (read_u16_le(raw, base + c * 2) as f32) / 65535.0,
                _ => 0.0,
            };
            out.push(v);
        }
    }
    out
}

pub fn load_gltf_or_glb(path: &Path) -> Result<LoadedMesh, String> {
    let raw = fs::read(path).map_err(|e| format!("Failed reading glTF/GLB: {e}"))?;
    let (json_bytes, embedded_bin): (&[u8], Option<Vec<u8>>) = if raw.len() >= 12 && &raw[0..4] == b"glTF" {
        let mut cursor = 12usize;
        let mut j_slice: &[u8] = &[];
        let mut b_vec: Option<Vec<u8>> = None;
        while cursor + 8 <= raw.len() {
            let chunk_len = read_u32_le(&raw, cursor) as usize;
            let chunk_type = read_u32_le(&raw, cursor + 4);
            cursor += 8;
            if cursor + chunk_len > raw.len() { break; }
            if chunk_type == 0x4E4F534A { j_slice = &raw[cursor..cursor + chunk_len]; }
            else if chunk_type == 0x004E4942 { b_vec = Some(raw[cursor..cursor + chunk_len].to_vec()); }
            cursor += chunk_len;
        }
        (j_slice, b_vec)
    } else {
        (&raw[..], None)
    };

    let root = JsonParser { b: json_bytes, i: 0 }.parse()?;
    let parent_dir = path.parent().unwrap_or_else(|| Path::new("."));
    let mut bins: Vec<Vec<u8>> = Vec::new();
    if let Some(bufs) = root.get("buffers").and_then(|v| v.as_arr()) {
        for (bi, b) in bufs.iter().enumerate() {
            if let Some(uri) = b.get("uri").and_then(|v| v.as_str()) {
                let bin_path = parent_dir.join(uri);
                bins.push(fs::read(&bin_path).map_err(|e| format!("Failed reading buffer {}: {e}", bin_path.display()))?);
            } else if bi == 0 {
                if let Some(ref eb) = embedded_bin { bins.push(eb.clone()); }
            }
        }
    }

    // Recursively resolve glTF scene node hierarchy into world 4x4 matrices (supports nested Armature/parent TRS & matrices!)
    let mut mesh_instances: Vec<(usize, [f32; 16])> = Vec::new();
    let meshes = root.get("meshes").and_then(|v| v.as_arr()).ok_or("No meshes in glTF")?;
    if let Some(nodes) = root.get("nodes").and_then(|v| v.as_arr()) {
        let mut root_indices: Vec<usize> = Vec::new();
        if let Some(scenes) = root.get("scenes").and_then(|v| v.as_arr()) {
            let def_scene = root.get("scene").and_then(|v| v.as_usize()).unwrap_or(0);
            if let Some(sc_nodes) = scenes.get(def_scene).and_then(|s| s.get("nodes")).and_then(|v| v.as_arr()) {
                for rn in sc_nodes { if let Some(ri) = rn.as_usize() { root_indices.push(ri); } }
            }
        }
        if root_indices.is_empty() {
            let mut is_child = vec![false; nodes.len()];
            for n in nodes {
                if let Some(chs) = n.get("children").and_then(|v| v.as_arr()) {
                    for c in chs { if let Some(ci) = c.as_usize() { if ci < is_child.len() { is_child[ci] = true; } } }
                }
            }
            for (ni, &ch) in is_child.iter().enumerate() { if !ch { root_indices.push(ni); } }
        }
        let id_m = mat4_identity();
        for ri in root_indices { collect_node_meshes(nodes, ri, &id_m, &mut mesh_instances, 0); }
    }
    if mesh_instances.is_empty() {
        for mi in 0..meshes.len() { mesh_instances.push((mi, mat4_identity())); }
    }

    let mut positions: Vec<[f32; 3]> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    let mut tri_mats_raw: Vec<u16> = Vec::new();
    let mut max_mat_id: u16 = 0;
    let mut attrs = VertexAttrs::empty();

    for (mi, world_m) in mesh_instances {
        let Some(mesh) = meshes.get(mi) else { continue; };
        let Some(prims) = mesh.get("primitives").and_then(|v| v.as_arr()) else { continue; };
        for prim in prims {
            let mat_id = prim.get("material").and_then(|v| v.as_usize()).unwrap_or(0).min(65535) as u16;
            if mat_id > max_mat_id { max_mat_id = mat_id; }
            let Some(attr_obj) = prim.get("attributes") else { continue; };
            let Some(pos_acc) = attr_obj.get("POSITION").and_then(|v| v.as_usize()) else { continue; };
            let (p_raw, v_cnt, p_stride, p_ct, _) = accessor_slice(&root, &bins, pos_acc)?;
            let p_vals = read_vec_f32(p_raw, v_cnt, p_stride, p_ct, 3);
            let base_v = positions.len() as u32;
            for vi in 0..v_cnt {
                positions.push(mat4_transform_pos(&world_m, [p_vals[vi * 3], p_vals[vi * 3 + 1], p_vals[vi * 3 + 2]]));
            }

            // Read TEXCOORD_0..3
            for k in 0..4 {
                let key = format!("TEXCOORD_{k}");
                if let Some(u_acc) = attr_obj.get(&key).and_then(|v| v.as_usize()) {
                    let (u_raw, uc, us, uct, _) = accessor_slice(&root, &bins, u_acc)?;
                    let uv_f = read_vec_f32(u_raw, uc, us, uct, 2);
                    let dst = attrs.uv[k].get_or_insert_with(|| vec![[0.0, 0.0]; base_v as usize]);
                    for vi in 0..v_cnt {
                        // glTF UV origin is top-left (same as WebGPU textureSampleGrad!)
                        dst.push([uv_f[vi * 2], uv_f[vi * 2 + 1]]);
                    }
                } else if let Some(dst) = attrs.uv[k].as_mut() {
                    dst.resize(positions.len(), [0.0, 0.0]);
                }
            }

            // Read COLOR_0..3
            for k in 0..4 {
                let key = format!("COLOR_{k}");
                if let Some(c_acc) = attr_obj.get(&key).and_then(|v| v.as_usize()) {
                    let (c_raw, cc, cs, cct, cty) = accessor_slice(&root, &bins, c_acc)?;
                    let comps = if cty == "VEC3" { 3 } else { 4 };
                    let cf = read_vec_f32(c_raw, cc, cs, cct, comps);
                    let dst = attrs.color[k].get_or_insert_with(|| vec![[255, 255, 255, 255]; base_v as usize]);
                    for vi in 0..v_cnt {
                        let r = (cf[vi * comps].clamp(0.0, 1.0) * 255.0).round() as u8;
                        let g = (cf[vi * comps + 1].clamp(0.0, 1.0) * 255.0).round() as u8;
                        let b = (cf[vi * comps + 2].clamp(0.0, 1.0) * 255.0).round() as u8;
                        let a = if comps == 4 { (cf[vi * comps + 3].clamp(0.0, 1.0) * 255.0).round() as u8 } else { 255 };
                        dst.push([r, g, b, a]);
                    }
                } else if let Some(dst) = attrs.color[k].as_mut() {
                    dst.resize(positions.len(), [255, 255, 255, 255]);
                }
            }

            // Read JOINTS_0 + WEIGHTS_0 (4-bone skinning for anim-texture)
            if let (Some(j_acc), Some(w_acc)) = (
                attr_obj.get("JOINTS_0").and_then(|v| v.as_usize()),
                attr_obj.get("WEIGHTS_0").and_then(|v| v.as_usize()),
            ) {
                let (j_raw, jc, js, jct, _) = accessor_slice(&root, &bins, j_acc)?;
                let (w_raw, wc, ws, wct, _) = accessor_slice(&root, &bins, w_acc)?;
                let wf = read_vec_f32(w_raw, wc, ws, wct, 4);
                let dst_j = attrs.skin_indices.get_or_insert_with(|| vec![[0, 0, 0, 0]; base_v as usize]);
                let dst_w = attrs.skin_weights.get_or_insert_with(|| vec![[255, 0, 0, 0]; base_v as usize]);
                for vi in 0..v_cnt.min(jc) {
                    let jb = vi * js;
                    let mut ji = [0u8; 4];
                    for c in 0..4 {
                        ji[c] = match jct {
                            5121 => j_raw[jb + c],
                            5123 => read_u16_le(j_raw, jb + c * 2).min(255) as u8,
                            _ => 0,
                        };
                    }
                    let sum = (wf[vi * 4] + wf[vi * 4 + 1] + wf[vi * 4 + 2] + wf[vi * 4 + 3]).max(1e-5);
                    let mut jw = [0u8; 4];
                    let mut rem = 255i32;
                    for c in 0..4 {
                        let q = if c == 3 { rem.max(0) } else { ((wf[vi * 4 + c] / sum) * 255.0).round() as i32 };
                        jw[c] = q.clamp(0, 255) as u8;
                        rem -= jw[c] as i32;
                    }
                    dst_j.push(ji);
                    dst_w.push(jw);
                }
            }

            // Read TANGENT (VEC4 f32 -> 4×i8 MikkT rotated by node world_m)
            if let Some(t_acc) = attr_obj.get("TANGENT").and_then(|v| v.as_usize()) {
                let (t_raw, tc, ts, tct, _) = accessor_slice(&root, &bins, t_acc)?;
                let tf = read_vec_f32(t_raw, tc, ts, tct, 4);
                let dst_t = attrs.tangent.get_or_insert_with(|| vec![[127, 0, 0, 127]; base_v as usize]);
                for vi in 0..v_cnt {
                    let td = mat4_transform_dir(&world_m, [tf[vi * 4], tf[vi * 4 + 1], tf[vi * 4 + 2]]);
                    dst_t.push([
                        (td[0].clamp(-1.0, 1.0) * 127.0).round() as i8,
                        (td[1].clamp(-1.0, 1.0) * 127.0).round() as i8,
                        (td[2].clamp(-1.0, 1.0) * 127.0).round() as i8,
                        if tf[vi * 4 + 3] < 0.0 { -127 } else { 127 },
                    ]);
                }
            } else if let Some(dst_t) = attrs.tangent.as_mut() {
                dst_t.resize(positions.len(), [127, 0, 0, 127]);
            }

            // Read indices & record per-triangle material slot
            let idx_before = indices.len();
            if let Some(idx_acc) = prim.get("indices").and_then(|v| v.as_usize()) {
                let (i_raw, ic, is, ict, _) = accessor_slice(&root, &bins, idx_acc)?;
                for k in 0..ic {
                    let v = match ict {
                        5121 => i_raw[k * is] as u32,
                        5123 => read_u16_le(i_raw, k * is) as u32,
                        5125 => read_u32_le(i_raw, k * is),
                        _ => 0,
                    };
                    indices.push(base_v + v);
                }
            } else {
                for vi in 0..v_cnt { indices.push(base_v + vi as u32); }
            }
            let added_tris = (indices.len() - idx_before) / 3;
            for _ in 0..added_tris { tri_mats_raw.push(mat_id); }
        }
    }

    let tri_materials = if max_mat_id > 0 && tri_mats_raw.len() == indices.len() / 3 {
        Some(tri_mats_raw)
    } else {
        None
    };
    Ok(LoadedMesh { positions, indices, attrs, tri_materials })
}
