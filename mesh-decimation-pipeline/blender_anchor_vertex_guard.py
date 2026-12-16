#!/usr/bin/env python3
"""
blender_anchor_vertex_guard.py — 关键定型角点识别与保形顶点组守门（<= 240L，供 blender_mesh_decimator.py 同域调用）。

核心算法（决策 #81）：
  1. prepare_hard_surface_topology：先对拆点硬表面低模（Synty GLB 等）做 0.2mm 重合顶点焊合，
     自动标注 UV 岛接缝（edge.seam=True）与硬折线锐边（>= sharp_angle_deg -> edge.smooth=False）。
  2. build_anchor_vertex_group：用 bmesh 自动识别 4 类决定造型轮廓的关键定型角点并写入临时顶点组 FT_ANCHOR_VERTS（权重 1.0）：
     - 硬边交叉定型点：关联锐边数 sharp_valence >= 3（或 2 条锐边拐角 < 160°）；
     - 开放边界折角点：关联开放边界边 >= 2 且两边界边夹角 < 160°（镂空车窗四角、门洞拐点）；
     - 多材质交汇点：关联 >= 2 种材质且位于锐边/边界拐角；
     - 高离散高斯曲率尖角：非边界顶点 |2π - Σθ| > 35° 且排除极小退化碎面。
  3. measure_anchor_retention / strip_anchor_vertex_group：减面后用 KDTree 实测关键角点保留率，导出前彻底剥离临时组保证 0 额外字节。
"""

import math
import bmesh
from mathutils import Vector
from mathutils.kdtree import KDTree

ANCHOR_GROUP_NAME = 'FT_ANCHOR_VERTS'


def prepare_hard_surface_topology(mesh_object, sharp_angle_deg=30.0):
    """对拆点硬表面低模执行 0.2mm 焊合，并自动标定 UV 接缝与锐边，保留 100% Loop UV 且消除裂缝。"""
    mesh_data = mesh_object.data
    was_flat = all(not poly.use_smooth for poly in mesh_data.polygons) if len(mesh_data.polygons) > 0 else False
    bm = bmesh.new()
    bm.from_mesh(mesh_data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.0002)

    uv_lay = bm.loops.layers.uv.active
    sharp_rad = math.radians(sharp_angle_deg)
    for edge in bm.edges:
        if len(edge.link_faces) == 2:
            if edge.calc_face_angle(0.0) >= sharp_rad:
                edge.smooth = False
            if uv_lay is not None:
                f0, f1 = edge.link_faces[0], edge.link_faces[1]
                for vert in edge.verts:
                    u0 = next((lp[uv_lay].uv for lp in f0.loops if lp.vert == vert), None)
                    u1 = next((lp[uv_lay].uv for lp in f1.loops if lp.vert == vert), None)
                    if u0 is not None and u1 is not None and (u0 - u1).length > 1e-4:
                        edge.seam = True
                        break

    bm.to_mesh(mesh_data)
    bm.free()
    mesh_data.validate(verbose=False)
    mesh_data.update()
    return was_flat


def _edge_pair_angle_rad(vert, edge_a, edge_b):
    va = edge_a.other_vert(vert).co - vert.co
    vb = edge_b.other_vert(vert).co - vert.co
    la, lb = va.length, vb.length
    if la < 1e-7 or lb < 1e-7:
        return math.pi
    cos_val = max(-1.0, min(1.0, va.dot(vb) / (la * lb)))
    return math.acos(cos_val)


def detect_anchor_vertex_indices(
    mesh_object,
    sharp_angle_deg=55.0,
    secondary_sharp_deg=35.0,
    boundary_corner_deg=160.0,
    gaussian_curv_deg=35.0,
    min_anchor_edge=0.12,
):
    """纯几何 bmesh 识别 4 类关键定型角点（Tier1=0.96 强护大跨度锐角/窗框折角/多材质拐角，Tier2=0.55 软护倒角车顶与高曲率尖角）。"""
    bm = bmesh.new()
    bm.from_mesh(mesh_object.data)
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()

    if len(bm.verts) == 0:
        bm.free()
        return [], [], [], {'sharpCorner': 0, 'boundaryCorner': 0, 'multiMaterial': 0, 'highCurvature': 0}

    xs = [v.co.x for v in bm.verts]
    ys = [v.co.y for v in bm.verts]
    zs = [v.co.z for v in bm.verts]
    diag = max(1e-4, (Vector((max(xs), max(ys), max(zs))) - Vector((min(xs), min(ys), min(zs)))).length)
    eff_min_edge = min(float(min_anchor_edge), diag * 0.04)

    sharp_rad = math.radians(sharp_angle_deg)
    sec_sharp_rad = math.radians(secondary_sharp_deg)
    corner_rad = math.radians(boundary_corner_deg)
    curv_rad = math.radians(gaussian_curv_deg)

    tier1_indices = []
    tier2_indices = []
    anchor_positions = []
    breakdown = {'sharpCorner': 0, 'boundaryCorner': 0, 'multiMaterial': 0, 'highCurvature': 0}

    for vert in bm.verts:
        if len(vert.link_faces) == 0:
            continue

        boundary_edges = [e for e in vert.link_edges if len(e.link_faces) == 1]
        strong_sharp = [e for e in vert.link_edges if len(e.link_faces) == 2 and e.calc_face_angle(0.0) >= sharp_rad]
        mild_sharp = [e for e in vert.link_edges if len(e.link_faces) == 2 and e.calc_face_angle(0.0) >= sec_sharp_rad]
        max_strong_len = max((e.calc_length() for e in strong_sharp), default=0.0)
        max_any_len = max((e.calc_length() for e in vert.link_edges), default=0.0)

        tier = 0
        # 1. 硬边交叉定型点：>=3 条 >=55° 强锐边且具结构边长进 Tier1；35°..55° 倒角车顶交汇进 Tier2
        if len(strong_sharp) >= 3 and max_strong_len >= eff_min_edge:
            tier = 1
            breakdown['sharpCorner'] += 1
        elif len(mild_sharp) >= 3 and max_any_len >= eff_min_edge * 0.7:
            tier = 2
            breakdown['sharpCorner'] += 1

        # 2. 开放边界折角点（镂空车窗四角、门洞拐点：>=2 条边界边且夹角 < 160°）
        if tier == 0 and len(boundary_edges) >= 2:
            if len(boundary_edges) >= 3 or _edge_pair_angle_rad(vert, boundary_edges[0], boundary_edges[1]) < corner_rad:
                max_b_len = max((e.calc_length() for e in boundary_edges), default=0.0)
                if max_b_len >= eff_min_edge * 0.45:
                    tier = 1
                    breakdown['boundaryCorner'] += 1

        # 3. 多材质交汇拐角点
        if tier == 0:
            mat_ids = {f.material_index for f in vert.link_faces}
            if len(mat_ids) >= 2 and (len(strong_sharp) >= 2 or len(boundary_edges) >= 1):
                tier = 1
                breakdown['multiMaterial'] += 1

        # 4. 高离散高斯曲率尖角（|2π - Σθ| > 35° 且排除极小退化碎面）
        if tier == 0 and len(boundary_edges) == 0 and len(vert.link_faces) >= 3 and max_any_len >= eff_min_edge * 0.8:
            non_degen_loops = [lp for lp in vert.link_loops if lp.face.calc_area() > 1e-6]
            if len(non_degen_loops) == len(vert.link_loops):
                angle_sum = sum(lp.calc_angle() for lp in non_degen_loops)
                if abs(2.0 * math.pi - angle_sum) > curv_rad:
                    tier = 2
                    breakdown['highCurvature'] += 1

        if tier == 1:
            tier1_indices.append(vert.index)
            anchor_positions.append(vert.co.copy())
        elif tier == 2:
            tier2_indices.append(vert.index)

    bm.free()
    return tier1_indices, tier2_indices, anchor_positions, breakdown


def build_anchor_vertex_group(
    mesh_object,
    sharp_angle_deg=55.0,
    boundary_corner_deg=160.0,
    gaussian_curv_deg=35.0,
):
    """在 mesh_object 上写入分层保护顶点组 FT_ANCHOR_VERTS（Tier1=0.96 强护主结构角点，Tier2=0.55 软护倒角与高曲率尖角）。"""
    strip_anchor_vertex_group(mesh_object)
    tier1, tier2, positions, breakdown = detect_anchor_vertex_indices(
        mesh_object,
        sharp_angle_deg=sharp_angle_deg,
        boundary_corner_deg=boundary_corner_deg,
        gaussian_curv_deg=gaussian_curv_deg,
    )
    has_any = len(tier1) > 0 or len(tier2) > 0
    if has_any:
        vg = mesh_object.vertex_groups.new(name=ANCHOR_GROUP_NAME)
        if tier2:
            vg.add(tier2, 0.55, 'REPLACE')
        if tier1:
            vg.add(tier1, 0.96, 'REPLACE')
    return {
        'anchorCount': len(tier1),
        'secondaryAnchorCount': len(tier2),
        'anchorPositions': positions,
        'breakdown': breakdown,
        'hasGroup': has_any,
    }


def measure_anchor_retention(mesh_object, anchor_positions, tolerance=0.002):
    """用 KDTree 实测减面后原始关键定型角点坐标的保留数量与保留比例（容差 2mm）。"""
    total = len(anchor_positions)
    if total == 0:
        return {'retainedCount': 0, 'totalCount': 0, 'retainedRatio': 1.0}
    verts = mesh_object.data.vertices
    if len(verts) == 0:
        return {'retainedCount': 0, 'totalCount': total, 'retainedRatio': 0.0}
    kd = KDTree(len(verts))
    for i, vert in enumerate(verts):
        kd.insert(vert.co, i)
    kd.balance()
    retained = 0
    for pos in anchor_positions:
        _, _, dist = kd.find(pos)
        if dist is not None and dist <= tolerance:
            retained += 1
    return {
        'retainedCount': retained,
        'totalCount': total,
        'retainedRatio': round(retained / float(total), 4),
    }


def strip_anchor_vertex_group(mesh_object):
    """导出 GLB 前彻底删除临时 FT_ANCHOR_VERTS 顶点组，确保 0 额外顶点属性字节。"""
    vg = mesh_object.vertex_groups.get(ANCHOR_GROUP_NAME)
    if vg is not None:
        mesh_object.vertex_groups.remove(vg)
