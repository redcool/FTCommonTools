# blender_fracture_baker.py — 无头 Blender 4.x/5.x 离线预破碎切块 + 刚体动力学 VAT 轨迹烘焙脚本
# 零外部插件依赖：使用 bmesh.ops.bisect_plane 确定性 Voronoi 空间平面切割（自动封口保留 UV/材质）+ 刚体爆裂弹跳轨迹采样
# 输出：1) 多节点预破碎静态 GLB（每片局部原点居中于各自 restPivot）；2) Y-up (glTF 坐标) JSON 轨迹供 Node 编码 .fvat.bin

import argparse
import json
import math
import os
import random
import sys

import bpy
import bmesh
from mathutils import Matrix, Quaternion, Vector


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-glb", required=True)
    parser.add_argument("--output-json", required=True)
    parser.add_argument("--pieces", type=int, default=12)
    parser.add_argument("--frames", type=int, default=48)
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--impulse", type=float, default=4.5)
    parser.add_argument("--seed", type=int, default=20261209)
    return parser.parse_args(argv)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_and_merge_glb(glb_path):
    bpy.ops.import_scene.gltf(filepath=glb_path)
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"未在 GLB 中找到任何网格对象: {glb_path}")

    bpy.ops.object.select_all(action="DESELECT")
    for obj in meshes:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()

    merged = bpy.context.view_layer.objects.active
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    # 剥离全部内嵌贴图以严守去内嵌贴图红线（保留材质槽名与 UV 映射）
    for img in list(bpy.data.images):
        bpy.data.images.remove(img)
    return merged


def compute_world_bbox(obj):
    pts = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    min_v = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    max_v = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return min_v, max_v


def bisect_object_into_two(src_obj, plane_co, plane_no, name_a, name_b):
    # 复制两份分别沿正/反半空间切割并封口，保持 UV 层完整
    def cut_half(target_name, clear_inner, clear_outer):
        me = src_obj.data.copy()
        new_obj = bpy.data.objects.new(target_name, me)
        bpy.context.scene.collection.objects.link(new_obj)
        new_obj.matrix_world = src_obj.matrix_world.copy()

        bm = bmesh.new()
        bm.from_mesh(new_obj.data)
        geom = list(bm.verts) + list(bm.edges) + list(bm.faces)
        bmesh.ops.bisect_plane(
            bm,
            geom=geom,
            plane_co=plane_co,
            plane_no=plane_no,
            clear_inner=clear_inner,
            clear_outer=clear_outer,
            use_snap_center=False,
        )
        # 尝试为剖面边界边补面封口，保持碎片实体厚重感
        boundary_edges = [e for e in bm.edges if e.is_boundary]
        if boundary_edges:
            try:
                bmesh.ops.contextual_create(bm, geom=boundary_edges)
            except Exception:
                pass
        bmesh.ops.triangulate(bm, faces=bm.faces)
        bm.to_mesh(new_obj.data)
        bm.free()
        new_obj.data.update()
        return new_obj

    obj_a = cut_half(name_a, clear_inner=True, clear_outer=False)
    obj_b = cut_half(name_b, clear_inner=False, clear_outer=True)

    valid = []
    for o in (obj_a, obj_b):
        if len(o.data.polygons) >= 4:
            valid.append(o)
        else:
            bpy.data.objects.remove(o, do_unlink=True)
    return valid


def fracture_mesh_voronoi_bsp(root_obj, target_pieces, rng):
    pieces = [root_obj]
    step = 0
    while len(pieces) < target_pieces and step < target_pieces * 4:
        step += 1
        # 优先切分包围盒体积最大的碎片，确保碎片尺度均衡
        def piece_volume(o):
            mn, mx = compute_world_bbox(o)
            sz = mx - mn
            return max(1e-6, sz.x * sz.y * sz.z)

        pieces.sort(key=piece_volume, reverse=True)
        cand = pieces.pop(0)
        mn, mx = compute_world_bbox(cand)
        sz = mx - mn
        center = (mn + mx) * 0.5

        # 沿最长轴叠加随机扰动确定切割平面（仿 Voronoi 碎裂角度）
        axes = [(sz.x, Vector((1, 0, 0))), (sz.y, Vector((0, 1, 0))), (sz.z, Vector((0, 0, 1)))]
        axes.sort(key=lambda item: item[0], reverse=True)
        base_normal = axes[0][1]
        jitter = Vector((rng.uniform(-0.42, 0.42), rng.uniform(-0.42, 0.42), rng.uniform(-0.42, 0.42)))
        plane_no = (base_normal + jitter).normalized()
        plane_co = center + Vector(
            (rng.uniform(-0.15, 0.15) * sz.x, rng.uniform(-0.15, 0.15) * sz.y, rng.uniform(-0.15, 0.15) * sz.z)
        )

        halves = bisect_object_into_two(cand, plane_co, plane_no, f"frag_{step}_a", f"frag_{step}_b")
        if len(halves) == 2:
            bpy.data.objects.remove(cand, do_unlink=True)
            pieces.extend(halves)
        else:
            for h in halves:
                bpy.data.objects.remove(h, do_unlink=True)
            pieces.append(cand)
            if step > target_pieces * 2:
                break

    # 统一命名并将每片原点居中至几何质心（确保运行期绕质心自转不甩飞！）
    normalized_pieces = []
    for idx, obj in enumerate(pieces):
        obj.name = f"piece_{idx:02d}"
        bpy.ops.object.select_all(action="DESELECT")
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.origin_set(type="ORIGIN_GEOMETRY", center="BOUNDS")
        normalized_pieces.append(obj)
    return normalized_pieces


def blender_zup_to_gltf_yup_pos(v):
    # glTF 导出规范：X_gltf = X_bl, Y_gltf = Z_bl, Z_gltf = -Y_bl
    return [float(v.x), float(v.z), float(-v.y)]


def blender_zup_to_gltf_yup_quat(q_bl):
    # q_gltf = R_z2y * q_bl * R_z2y^-1, 其中 R_z2y 为绕 X 轴旋转 -90°
    rot_x_neg90 = Quaternion((1.0, 0.0, 0.0), -math.pi * 0.5)
    q_g = rot_x_neg90 @ q_bl @ rot_x_neg90.inverted()
    q_g.normalize()
    return [float(q_g.x), float(q_g.y), float(q_g.z), float(q_g.w)]


def simulate_fracture_trajectories(pieces, frame_count, fps, impulse, rng):
    # 计算整体质心与底面 z_min（Blender Z-up）
    all_mins = []
    all_maxs = []
    for o in pieces:
        mn, mx = compute_world_bbox(o)
        all_mins.append(mn)
        all_maxs.append(mx)
    ground_z = min(v.z for v in all_mins)
    overall_center = Vector((
        sum(o.location.x for o in pieces) / len(pieces),
        sum(o.location.y for o in pieces) / len(pieces),
        ground_z + (max(v.z for v in all_maxs) - ground_z) * 0.35,
    ))

    # 在 Blender 坐标系下采用稳定确定性刚体弹跳+角动量积分（避免无头后台 rigidbody cache 平台差异，确保 100% 稳定落地）
    states = []
    rest_pivots_yup = []
    for o in pieces:
        mn, mx = compute_world_bbox(o)
        half_z = max(0.03, (mx.z - mn.z) * 0.45)
        pos0 = o.location.copy()
        rest_pivots_yup.extend(blender_zup_to_gltf_yup_pos(pos0))

        dir_v = pos0 - overall_center
        if dir_v.length < 1e-4:
            dir_v = Vector((rng.uniform(-1, 1), rng.uniform(-1, 1), 0.5))
        dir_v.normalize()
        spd = impulse * rng.uniform(0.65, 1.35)
        vel = Vector((
            dir_v.x * spd + rng.uniform(-0.8, 0.8),
            dir_v.y * spd + rng.uniform(-0.8, 0.8),
            max(1.2, dir_v.z * spd + rng.uniform(1.4, 2.8)),
        ))
        ang_vel = Vector((rng.uniform(-9.0, 9.0), rng.uniform(-9.0, 9.0), rng.uniform(-9.0, 9.0)))
        states.append({
            "name": o.name,
            "pos": pos0,
            "quat": Quaternion((1.0, 0.0, 0.0, 0.0)),
            "vel": vel,
            "ang_vel": ang_vel,
            "floor_z": ground_z + half_z,
            "tris": len(o.data.polygons),
        })

    dt = 1.0 / float(fps)
    substeps = 4
    sub_dt = dt / substeps
    gravity = -9.81
    restitution = 0.34
    friction = 0.72

    frames_flat = []
    for f in range(frame_count):
        for st in states:
            p_yup = blender_zup_to_gltf_yup_pos(st["pos"])
            q_yup = blender_zup_to_gltf_yup_quat(st["quat"])
            frames_flat.extend(p_yup)
            frames_flat.extend(q_yup)
        if f == frame_count - 1:
            break
        for _ in range(substeps):
            for st in states:
                st["vel"].z += gravity * sub_dt
                st["pos"] += st["vel"] * sub_dt
                if st["pos"].z < st["floor_z"]:
                    st["pos"].z = st["floor_z"]
                    if st["vel"].z < 0.0:
                        st["vel"].z = -st["vel"].z * restitution
                        if abs(st["vel"].z) < 0.20:
                            st["vel"].z = 0.0
                    damp = pow(friction, sub_dt * 18.0)
                    st["vel"].x *= damp
                    st["vel"].y *= damp
                    st["ang_vel"] *= pow(friction, sub_dt * 20.0)
                ang_spd = st["ang_vel"].length
                if ang_spd > 1e-5:
                    dq = Quaternion(st["ang_vel"].normalized(), ang_spd * sub_dt)
                    st["quat"] = (dq @ st["quat"]).normalized()

    return rest_pivots_yup, frames_flat, states


def main():
    args = parse_args()
    rng = random.Random(args.seed)
    clear_scene()

    root_obj = import_and_merge_glb(os.path.abspath(args.input))
    src_tris = len(root_obj.data.polygons)
    pieces = fracture_mesh_voronoi_bsp(root_obj, max(4, args.pieces), rng)

    # 导出预破碎多节点静态 GLB（Y-up，保留 UV，无内嵌贴图）
    os.makedirs(os.path.dirname(os.path.abspath(args.output_glb)), exist_ok=True)
    bpy.ops.object.select_all(action="DESELECT")
    for o in pieces:
        o.select_set(True)
    bpy.ops.export_scene.gltf(
        filepath=os.path.abspath(args.output_glb),
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_materials="PLACEHOLDER",
        export_texcoords=True,
        export_normals=True,
    )

    rest_pivots, frames_flat, states = simulate_fracture_trajectories(
        pieces, args.frames, args.fps, args.impulse, rng
    )

    os.makedirs(os.path.dirname(os.path.abspath(args.output_json)), exist_ok=True)
    payload = {
        "sourceGlb": os.path.abspath(args.input),
        "piecesGlb": os.path.abspath(args.output_glb),
        "sourceTriangles": src_tris,
        "fracturedTriangles": sum(s["tris"] for s in states),
        "pieceCount": len(pieces),
        "frameCount": args.frames,
        "fps": args.fps,
        "seed": args.seed,
        "impulse": args.impulse,
        "pieceNames": [s["name"] for s in states],
        "restPivots": rest_pivots,
        "frames": frames_flat,
    }
    with open(os.path.abspath(args.output_json), "w", encoding="utf-8") as fp:
        json.dump(payload, fp)
    print(
        f"[blender_fracture_baker] OK pieces={len(pieces)} frames={args.frames} srcTris={src_tris} fragTris={payload['fracturedTriangles']}"
    )


if __name__ == "__main__":
    main()
