// ftvm.rs — .ftvm (FT VirtualMesh) Binary Page Container Encoder (v2, 96B ClusterMeta with selfLodSphere + parentLodSphere).

use crate::dag::{BuiltVirtualMeshDag, DagCluster};

pub const FTVM_MAGIC: &[u8; 4] = b"FTVM";
pub const FTVM_VERSION: u32 = 2;
pub const DEFAULT_PAGE_BUDGET_BYTES: usize = 65536;
pub const FTVM_CLUSTER_META_BYTES: u32 = 96;

fn encode_oct_i8(n: [f32; 3]) -> [i8; 2] {
    let sum = n[0].abs() + n[1].abs() + n[2].abs();
    let (mut ox, mut oy) = if sum > 1e-6 { (n[0] / sum, n[1] / sum) } else { (0.0, 1.0) };
    if n[2] < 0.0 {
        let sx = if ox >= 0.0 { 1.0 } else { -1.0 };
        let sy = if oy >= 0.0 { 1.0 } else { -1.0 };
        let nx = (1.0 - oy.abs()) * sx;
        let ny = (1.0 - ox.abs()) * sy;
        ox = nx;
        oy = ny;
    }
    [(ox.clamp(-1.0, 1.0) * 127.0).round() as i8, (oy.clamp(-1.0, 1.0) * 127.0).round() as i8]
}

fn encode_cluster_payload(c: &DagCluster) -> Vec<u8> {
    let v_count = c.positions.len();
    let i_count = c.local_indices.len();
    let idx_padded = (i_count + 3) & !3;
    let mut buf = Vec::with_capacity(24 + v_count * 8 + idx_padded);

    let ext = [
        (c.aabb_max[0] - c.aabb_min[0]).max(1e-5),
        (c.aabb_max[1] - c.aabb_min[1]).max(1e-5),
        (c.aabb_max[2] - c.aabb_min[2]).max(1e-5),
    ];
    for &v in &c.aabb_min { buf.extend_from_slice(&v.to_le_bytes()); }
    for &v in &ext { buf.extend_from_slice(&v.to_le_bytes()); }

    for i in 0..v_count {
        let p = c.positions[i];
        let qx = (((p[0] - c.aabb_min[0]) / ext[0]).clamp(0.0, 1.0) * 65535.0).round() as u16;
        let qy = (((p[1] - c.aabb_min[1]) / ext[1]).clamp(0.0, 1.0) * 65535.0).round() as u16;
        let qz = (((p[2] - c.aabb_min[2]) / ext[2]).clamp(0.0, 1.0) * 65535.0).round() as u16;
        let oct = encode_oct_i8(c.normals[i]);
        buf.extend_from_slice(&qx.to_le_bytes());
        buf.extend_from_slice(&qy.to_le_bytes());
        buf.extend_from_slice(&qz.to_le_bytes());
        buf.push(oct[0] as u8);
        buf.push(oct[1] as u8);
    }

    buf.extend_from_slice(&c.local_indices);
    while buf.len() % 4 != 0 { buf.push(0); }
    buf
}

pub struct EncodedFtvm {
    pub bytes: Vec<u8>,
    pub page_count: u32,
}

pub fn encode_ftvm_binary(dag: &BuiltVirtualMeshDag, page_budget: usize) -> EncodedFtvm {
    let mut sorted_order: Vec<usize> = (0..dag.clusters.len()).collect();
    sorted_order.sort_by(|&a, &b| {
        let ca = &dag.clusters[a];
        let cb = &dag.clusters[b];
        cb.lod_level.cmp(&ca.lod_level).then_with(|| ca.morton_code.cmp(&cb.morton_code))
    });

    struct PageEntry {
        data: Vec<u8>,
        cluster_start: u32,
        cluster_count: u32,
        lod_min: u32,
        lod_max: u32,
    }
    struct ClusterPlacement { page_id: u32, offset_in_page: u32 }

    let mut pages: Vec<PageEntry> = Vec::new();
    let mut placements: Vec<ClusterPlacement> = Vec::with_capacity(sorted_order.len());
    let mut cur_data: Vec<u8> = Vec::new();
    let mut cur_start: u32 = 0;
    let mut cur_count: u32 = 0;
    let mut cur_lod_min: u32 = u32::MAX;
    let mut cur_lod_max: u32 = 0;
    let budget = page_budget.max(4096);

    for (out_idx, &orig_idx) in sorted_order.iter().enumerate() {
        let c = &dag.clusters[orig_idx];
        let payload = encode_cluster_payload(c);
        if cur_count > 0 && (cur_data.len() + payload.len() > budget) {
            pages.push(PageEntry {
                data: std::mem::take(&mut cur_data),
                cluster_start: cur_start,
                cluster_count: cur_count,
                lod_min: cur_lod_min,
                lod_max: cur_lod_max,
            });
            cur_start = out_idx as u32;
            cur_count = 0;
            cur_lod_min = u32::MAX;
            cur_lod_max = 0;
        }
        let page_id = pages.len() as u32;
        let offset_in_page = cur_data.len() as u32;
        cur_data.extend_from_slice(&payload);
        cur_count += 1;
        cur_lod_min = cur_lod_min.min(c.lod_level);
        cur_lod_max = cur_lod_max.max(c.lod_level);
        placements.push(ClusterPlacement { page_id, offset_in_page });
    }
    if cur_count > 0 {
        pages.push(PageEntry {
            data: cur_data,
            cluster_start: cur_start,
            cluster_count: cur_count,
            lod_min: cur_lod_min,
            lod_max: cur_lod_max,
        });
    }

    let page_table_offset = 64u32;
    let cluster_meta_offset = (page_table_offset + (pages.len() * 24) as u32 + 15) & !15;
    let pages_data_offset = (cluster_meta_offset + (sorted_order.len() as u32) * FTVM_CLUSTER_META_BYTES + 15) & !15;
    let total_payload: usize = pages.iter().map(|p| p.data.len()).sum();
    let mut out = Vec::with_capacity(pages_data_offset as usize + total_payload);

    out.extend_from_slice(FTVM_MAGIC);
    out.extend_from_slice(&FTVM_VERSION.to_le_bytes());
    out.extend_from_slice(&(sorted_order.len() as u32).to_le_bytes());
    out.extend_from_slice(&dag.group_count.to_le_bytes());
    out.extend_from_slice(&(pages.len() as u32).to_le_bytes());
    out.extend_from_slice(&dag.max_lod_level.to_le_bytes());
    out.extend_from_slice(&dag.total_lod0_tris.to_le_bytes());
    out.extend_from_slice(&(budget as u32).to_le_bytes());
    for &f in &dag.root_sphere { out.extend_from_slice(&f.to_le_bytes()); }
    out.extend_from_slice(&page_table_offset.to_le_bytes());
    out.extend_from_slice(&cluster_meta_offset.to_le_bytes());
    out.extend_from_slice(&pages_data_offset.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());

    let mut running_offset = pages_data_offset;
    for p in &pages {
        let len = p.data.len() as u32;
        out.extend_from_slice(&running_offset.to_le_bytes());
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&p.cluster_start.to_le_bytes());
        out.extend_from_slice(&p.cluster_count.to_le_bytes());
        out.extend_from_slice(&p.lod_min.to_le_bytes());
        out.extend_from_slice(&p.lod_max.to_le_bytes());
        running_offset += len;
    }
    while out.len() < cluster_meta_offset as usize { out.push(0); }

    for (out_idx, &orig_idx) in sorted_order.iter().enumerate() {
        let c = &dag.clusters[orig_idx];
        let pl = &placements[out_idx];
        for &f in &c.bound_sphere { out.extend_from_slice(&f.to_le_bytes()); }
        for &f in &c.cone_and_cutoff { out.extend_from_slice(&f.to_le_bytes()); }
        out.extend_from_slice(&c.self_error.to_le_bytes());
        out.extend_from_slice(&c.parent_error.to_le_bytes());
        out.extend_from_slice(&(c.lod_level as f32).to_le_bytes());
        out.extend_from_slice(&(c.group_id as f32).to_le_bytes());
        out.extend_from_slice(&pl.page_id.to_le_bytes());
        out.extend_from_slice(&pl.offset_in_page.to_le_bytes());
        out.extend_from_slice(&(c.positions.len() as u32).to_le_bytes());
        out.extend_from_slice(&((c.local_indices.len() / 3) as u32).to_le_bytes());
        for &f in &c.self_lod_sphere { out.extend_from_slice(&f.to_le_bytes()); }
        for &f in &c.parent_lod_sphere { out.extend_from_slice(&f.to_le_bytes()); }
    }
    while out.len() < pages_data_offset as usize { out.push(0); }
    for p in &pages { out.extend_from_slice(&p.data); }

    EncodedFtvm { bytes: out, page_count: pages.len() as u32 }
}
