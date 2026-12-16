#!/usr/bin/env python3
"""
Blender 4.x / 5.x 无头离线网格减面与多级 LOD 批处理导出器（mesh-decimation-pipeline v0.1.5.1）。

核心能力：
1. 支持导入 .glb / .gltf / .fbx，提供三套专用减面 Profile：
   - default：通用 COLLAPSE + UV/SEAM 保护；
   - vehicle-lowpoly：温和平面溶合（PLANAR 5° + UV/SEAM/SHARP/MATERIAL）+ 轮毂/轮胎（wheel|tire|rim|axle|hub）圆度下限 >=0.65 保护 + 硬边法线保留；
   - character-lowpoly：UV/SEAM/MATERIAL + 4 骨归一化严格保护 + 可选头部/关键部位名称保护。
2. 导出前自动清理孤立顶点、采集三角面数/顶点数/体积/UV 完整度/蒙皮权重偏差/非流形边数，输出结构化 JSON 对比报告。
"""

import argparse
import json
import math
import os
import re
import shutil
import sys
import bmesh
import bpy

SUPPORTED_DELIMIT_VALUES = {'NORMAL', 'MATERIAL', 'SEAM', 'SHARP', 'UV'}
SUPPORTED_PROFILES = ('default', 'vehicle-lowpoly', 'character-lowpoly')
DEFAULT_WHEEL_PATTERNS = (r'wheel', r'tire', r'rim', r'axle', r'hub')


def parse_script_arguments():
    """提取 Blender 命令行 `--` 之后的脚本参数。"""
    raw_argv = sys.argv
    script_argv = raw_argv[raw_argv.index('--') + 1 :] if '--' in raw_argv else []
    parser = argparse.ArgumentParser(description='Blender 无头网格减面与多级 LOD 批处理导出器')
    parser.add_argument('--manifest', help='减面清单 JSON 路径')
    parser.add_argument('--report-json', default='', help='输出前后对比统计报告 JSON 路径')
    parser.add_argument('--input', help='单文件模式：输入 GLB 或 FBX 路径')
    parser.add_argument('--output', help='单文件模式：输出 GLB 路径')
    parser.add_argument('--ratio', type=float, default=0.5, help='单文件模式：目标保留面数比例 (0..1]')
    parser.add_argument('--delimit', nargs='*', default=None, help='Decimate 边界保护项')
    parser.add_argument('--profile', choices=SUPPORTED_PROFILES, default=None, help='减面预设 Profile')
    parser.add_argument('--planar-angle-deg', type=float, default=None, help='前置温和平面溶合角度阈值 (0..30°)')
    parser.add_argument('--min-wheel-ratio', type=float, default=None, help='受保护部件(如轮毂)最小保留面数比例 (0.1..1.0)')
    return parser.parse_args(script_argv)


def resolve_manifest_path(base_directory, raw_path):
    """解析路径：绝对路径保持不变，相对路径相对基准目录解析。"""
    if os.path.isabs(raw_path):
        return raw_path
    return os.path.normpath(os.path.join(base_directory, raw_path))


def resolve_profile_config(profile='default', delimit_modes=None, planar_angle_deg=None, min_wheel_ratio=None, protected_patterns=None, preserve_skin_weights=None):
    """合并 Profile 默认策略与显式覆写参数。"""
    prof = str(profile or 'default').strip().lower()
    if prof not in SUPPORTED_PROFILES:
        raise RuntimeError(f'不支持的减面 profile：{prof}')
    if prof == 'vehicle-lowpoly':
        eff_delimit = list(delimit_modes) if delimit_modes is not None else ['UV', 'SEAM', 'SHARP', 'MATERIAL']
        eff_planar = 5.0 if planar_angle_deg is None else float(planar_angle_deg)
        eff_min_wheel = 0.65 if min_wheel_ratio is None else float(min_wheel_ratio)
        eff_patterns = list(DEFAULT_WHEEL_PATTERNS) + list(protected_patterns or [])
    elif prof == 'character-lowpoly':
        eff_delimit = list(delimit_modes) if delimit_modes is not None else ['UV', 'SEAM', 'MATERIAL']
        eff_planar = 0.0 if planar_angle_deg is None else float(planar_angle_deg)
        eff_min_wheel = 0.65 if min_wheel_ratio is None else float(min_wheel_ratio)
        eff_patterns = list(protected_patterns or [])
    else:
        eff_delimit = list(delimit_modes) if delimit_modes is not None else ['UV', 'SEAM']
        eff_planar = 0.0 if planar_angle_deg is None else float(planar_angle_deg)
        eff_min_wheel = float(min_wheel_ratio) if min_wheel_ratio is not None else 0.65
        eff_patterns = list(protected_patterns or [])
    return {
        'profile': prof,
        'delimit': [m for m in eff_delimit if m in SUPPORTED_DELIMIT_VALUES],
        'planar_angle_deg': max(0.0, min(30.0, eff_planar)),
        'min_wheel_ratio': max(0.1, min(1.0, eff_min_wheel)),
        'compiled_patterns': [re.compile(p, re.IGNORECASE) for p in eff_patterns if isinstance(p, str) and p.strip()],
        'preserve_skin_weights': True if preserve_skin_weights is None else bool(preserve_skin_weights),
    }


def import_source_asset(input_path):
    """清空场景并按文件扩展名导入 GLB/GLTF 或 FBX 资产。"""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    extension = os.path.splitext(input_path)[1].lower()
    if extension in ('.glb', '.gltf'):
        bpy.ops.import_scene.gltf(filepath=input_path)
    elif extension == '.fbx':
        bpy.ops.import_scene.fbx(filepath=input_path)
    else:
        raise RuntimeError(f'不支持的源模型格式：{extension}（仅支持 .glb / .gltf / .fbx）')


def remove_loose_vertices(mesh_object):
    """清理 Decimate 坍塌后残留的孤立顶点。"""
    mesh_data = mesh_object.data
    bm = bmesh.new()
    bm.from_mesh(mesh_data)
    loose_vertices = [v for v in bm.verts if len(v.link_faces) == 0]
    if loose_vertices:
        bmesh.ops.delete(bm, geom=loose_vertices, context='VERTS')
        bm.to_mesh(mesh_data)
        mesh_data.update()
    bm.free()


def normalize_skinned_vertex_weights(mesh_object):
    """对蒙皮网格执行 4 骨骼上限裁剪与总权重归一化，防止减面插值引发蒙皮撕裂。"""
    if len(mesh_object.vertex_groups) == 0:
        return
    bpy.ops.object.select_all(action='DESELECT')
    mesh_object.select_set(True)
    bpy.context.view_layer.objects.active = mesh_object
    try:
        bpy.ops.object.vertex_group_limit_total(group_select_mode='ALL', limit=4)
        bpy.ops.object.vertex_group_normalize_all(group_select_mode='ALL', lock_active=False)
    except RuntimeError:
        for vertex in mesh_object.data.vertices:
            weight_sum = sum(group.weight for group in vertex.groups)
            if weight_sum > 1e-6:
                for group in vertex.groups:
                    group.weight = group.weight / weight_sum


def count_mesh_triangles(mesh_object):
    mesh_object.data.calc_loop_triangles()
    return len(mesh_object.data.loop_triangles)


def inspect_scene_geometry_metrics(byte_size=0):
    """采集当前场景所有网格的面数、顶点数、UV 包络/有效性、蒙皮权重偏差与非流形边数。"""
    mesh_objects = [obj for obj in bpy.data.objects if obj.type == 'MESH']
    armature_objects = [obj for obj in bpy.data.objects if obj.type == 'ARMATURE']

    total_triangles = 0
    total_vertices = 0
    total_non_manifold = 0
    max_uv_layers = 0
    has_invalid_uv = False
    min_u, min_v = float('inf'), float('inf')
    max_u, max_v = float('-inf'), float('-inf')
    has_any_uv = False
    is_skinned = len(armature_objects) > 0
    max_bone_weight_deviation = 0.0

    for mesh_object in mesh_objects:
        mesh_data = mesh_object.data
        mesh_data.calc_loop_triangles()
        total_triangles += len(mesh_data.loop_triangles)
        total_vertices += len(mesh_data.vertices)
        max_uv_layers = max(max_uv_layers, len(mesh_data.uv_layers))

        bm = bmesh.new()
        bm.from_mesh(mesh_data)
        total_non_manifold += sum(1 for edge in bm.edges if not edge.is_manifold)
        bm.free()

        if mesh_data.uv_layers.active is not None:
            for uv_loop in mesh_data.uv_layers.active.data:
                cu, cv = float(uv_loop.uv[0]), float(uv_loop.uv[1])
                if not (math.isfinite(cu) and math.isfinite(cv)):
                    has_invalid_uv = True
                    continue
                has_any_uv = True
                if cu < min_u: min_u = cu
                if cv < min_v: min_v = cv
                if cu > max_u: max_u = cu
                if cv > max_v: max_v = cv

        if len(mesh_object.vertex_groups) > 0:
            is_skinned = True
            for vertex in mesh_data.vertices:
                if len(vertex.groups) == 0:
                    continue
                wsum = sum(float(g.weight) for g in vertex.groups)
                if wsum > 1e-6:
                    dev = abs(1.0 - wsum)
                    if dev > max_bone_weight_deviation:
                        max_bone_weight_deviation = dev

    uv_bounds = [round(min_u, 5), round(min_v, 5), round(max_u, 5), round(max_v, 5)] if has_any_uv else None
    return {
        'triangleCount': int(total_triangles),
        'vertexCount': int(total_vertices),
        'meshCount': len(mesh_objects),
        'nonManifoldEdges': int(total_non_manifold),
        'uvLayerCount': int(max_uv_layers),
        'uvBounds': uv_bounds,
        'hasInvalidUv': bool(has_invalid_uv),
        'isSkinned': bool(is_skinned),
        'maxBoneWeightDeviation': round(float(max_bone_weight_deviation), 6),
        'byteSize': int(byte_size),
    }


def _matches_protected_object(mesh_object, compiled_patterns):
    if not compiled_patterns:
        return False
    names = [mesh_object.name, mesh_object.data.name if mesh_object.data else '']
    return any(pat.search(n) for pat in compiled_patterns for n in names if n)


def prepare_hard_surface_topology(mesh_object, sharp_angle_deg=35.0):
    """对拆点硬表面低模（如 Synty GLB）先按 0.2mm 焊合重合顶点，并自动标注 UV 接缝与锐边，杜绝减面裂缝与 UV 漂移。"""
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
                for v in edge.verts:
                    u0 = next((lp[uv_lay].uv for lp in f0.loops if lp.vert == v), None)
                    u1 = next((lp[uv_lay].uv for lp in f1.loops if lp.vert == v), None)
                    if u0 is not None and u1 is not None and (u0 - u1).length > 1e-4:
                        edge.seam = True
                        break
    bm.to_mesh(mesh_data)
    bm.free()
    mesh_data.update()
    return was_flat


def apply_decimation_to_scene(target_ratio, profile_cfg):
    """按 Profile 策略施加可选硬表面焊合 + 前置温和 PLANAR 溶合 + 轮毂圆度下限钳制 + COLLAPSE 减面。"""
    delimit_set = set(profile_cfg['delimit'])
    planar_deg = profile_cfg['planar_angle_deg']
    min_wheel_ratio = profile_cfg['min_wheel_ratio']
    compiled_patterns = profile_cfg['compiled_patterns']
    preserve_skin = profile_cfg['preserve_skin_weights']
    is_vehicle_profile = profile_cfg['profile'] == 'vehicle-lowpoly'

    mesh_objects = [obj for obj in bpy.data.objects if obj.type == 'MESH']
    protected_objects = []
    weighted_target_num = 0.0
    total_before_tris = 0

    for mesh_object in mesh_objects:
        before_tris = max(1, count_mesh_triangles(mesh_object))
        total_before_tris += before_tris

        is_protected = _matches_protected_object(mesh_object, compiled_patterns)
        if is_protected:
            protected_objects.append(mesh_object.name)
            object_target_ratio = max(float(target_ratio), min_wheel_ratio)
        else:
            object_target_ratio = float(target_ratio)

        weighted_target_num += before_tris * object_target_ratio

        if object_target_ratio < 0.999:
            orig_uv_bounds = None
            if mesh_object.data.uv_layers.active is not None:
                uvs = [(float(l.uv[0]), float(l.uv[1])) for l in mesh_object.data.uv_layers.active.data if math.isfinite(l.uv[0]) and math.isfinite(l.uv[1])]
                if uvs:
                    orig_uv_bounds = (min(p[0] for p in uvs), min(p[1] for p in uvs), max(p[0] for p in uvs), max(p[1] for p in uvs))
            was_flat = prepare_hard_surface_topology(mesh_object) if is_vehicle_profile else False

            bpy.ops.object.select_all(action='DESELECT')
            mesh_object.select_set(True)
            bpy.context.view_layer.objects.active = mesh_object

            # 1. vehicle-lowpoly 前置温和平面溶合（PLANAR），仅抹平冗余共面不破坏硬折线与 UV 接缝
            if planar_deg > 0.01:
                planar_mod = mesh_object.modifiers.new(name='FT_Decimate_Planar', type='DECIMATE')
                planar_mod.decimate_type = 'DISSOLVE'
                planar_mod.angle_limit = math.radians(planar_deg)
                planar_mod.use_dissolve_boundaries = False
                if delimit_set:
                    planar_mod.delimit = delimit_set
                bpy.ops.object.modifier_apply(modifier=planar_mod.name)

            # 2. 按溶合后的实时面数折算 COLLAPSE 比例，确保精准收敛到目标保留比例
            post_planar_tris = max(1, count_mesh_triangles(mesh_object))
            desired_tris = max(4.0, before_tris * object_target_ratio)
            collapse_ratio = min(1.0, desired_tris / float(post_planar_tris))

            if collapse_ratio < 0.999:
                col_mod = mesh_object.modifiers.new(name='FT_Decimate_LOD', type='DECIMATE')
                col_mod.decimate_type = 'COLLAPSE'
                col_mod.ratio = float(collapse_ratio)
                col_mod.use_collapse_triangulate = True
                if delimit_set:
                    col_mod.delimit = delimit_set
                bpy.ops.object.modifier_apply(modifier=col_mod.name)

            remove_loose_vertices(mesh_object)
            if orig_uv_bounds is not None and mesh_object.data.uv_layers.active is not None:
                min_u, min_v, max_u, max_v = orig_uv_bounds
                for lp in mesh_object.data.uv_layers.active.data:
                    lp.uv[0] = max(min_u, min(max_u, float(lp.uv[0])))
                    lp.uv[1] = max(min_v, min(max_v, float(lp.uv[1])))
            if was_flat:
                for poly in mesh_object.data.polygons:
                    poly.use_smooth = False
            mesh_object.data.update()

        if preserve_skin and len(mesh_object.vertex_groups) > 0:
            normalize_skinned_vertex_weights(mesh_object)

    effective_target_ratio = round(weighted_target_num / max(1, total_before_tris), 4)
    return {
        'wheelProtectedObjects': sorted(set(protected_objects)),
        'effectiveTargetRatio': effective_target_ratio,
    }


def export_current_scene_as_glb(output_glb_path):
    """将当前场景导出为标准轻量 GLB（自动保留蒙皮与动画轨道，若存在）。"""
    os.makedirs(os.path.dirname(os.path.abspath(output_glb_path)), exist_ok=True)
    has_armatures = any(obj.type == 'ARMATURE' for obj in bpy.data.objects)
    has_actions = len(bpy.data.actions) > 0
    bpy.ops.export_scene.gltf(
        filepath=output_glb_path,
        export_format='GLB',
        export_materials='EXPORT',
        export_yup=True,
        export_skins=has_armatures,
        export_animations=has_actions,
    )
    return os.path.getsize(output_glb_path)


def decimate_single_lod(input_path, output_glb_path, target_ratio, profile_cfg):
    """单次减面闭环：导入干净源 -> 采集基准 -> 按 Profile 减面与保护 -> 导出 GLB -> 采集结果。"""
    source_byte_size = os.path.getsize(input_path)
    import_source_asset(input_path)
    before_metrics = inspect_scene_geometry_metrics(byte_size=source_byte_size)

    if target_ratio >= 0.999 and os.path.splitext(input_path)[1].lower() == '.glb':
        os.makedirs(os.path.dirname(os.path.abspath(output_glb_path)), exist_ok=True)
        if os.path.abspath(input_path) != os.path.abspath(output_glb_path):
            shutil.copy2(input_path, output_glb_path)
        after_metrics = dict(before_metrics)
        after_metrics['byteSize'] = os.path.getsize(output_glb_path)
        after_metrics['profile'] = profile_cfg['profile']
        after_metrics['wheelProtectedObjects'] = []
        after_metrics['effectiveTargetRatio'] = 1.0
        return before_metrics, after_metrics

    dec_info = apply_decimation_to_scene(target_ratio=target_ratio, profile_cfg=profile_cfg)
    output_byte_size = export_current_scene_as_glb(output_glb_path)
    after_metrics = inspect_scene_geometry_metrics(byte_size=output_byte_size)
    after_metrics['profile'] = profile_cfg['profile']
    after_metrics['wheelProtectedObjects'] = dec_info['wheelProtectedObjects']
    after_metrics['effectiveTargetRatio'] = dec_info['effectiveTargetRatio']
    return before_metrics, after_metrics


def resolve_lod_output_path(input_path, output_directory, lod_level, explicit_output=''):
    if explicit_output:
        return explicit_output
    stem = os.path.splitext(os.path.basename(input_path))[0]
    directory = output_directory or os.path.dirname(os.path.abspath(input_path))
    return os.path.normpath(os.path.join(directory, f'{stem}.{lod_level.lower()}.glb'))


def execute_decimation_manifest(manifest_path, report_json_path='', cli_overrides=None):
    """按声明式 JSON 清单批量执行多模型、多档位 LOD 减面导出并输出对比报告。"""
    cli_overrides = cli_overrides or {}
    absolute_manifest_path = os.path.abspath(manifest_path)
    manifest_directory = os.path.dirname(absolute_manifest_path)
    with open(absolute_manifest_path, 'r', encoding='utf-8') as f:
        manifest = json.load(f)

    project_root = resolve_manifest_path(manifest_directory, manifest.get('projectRoot', '..'))
    root_profile = cli_overrides.get('profile') or manifest.get('profile', 'default')
    root_delimit = cli_overrides.get('delimit') if cli_overrides.get('delimit') is not None else manifest.get('delimit')
    root_planar = cli_overrides.get('planar_angle_deg') if cli_overrides.get('planar_angle_deg') is not None else manifest.get('planarAngleDeg')
    root_min_wheel = cli_overrides.get('min_wheel_ratio') if cli_overrides.get('min_wheel_ratio') is not None else manifest.get('minWheelRatio')
    root_patterns = manifest.get('protectedObjectPatterns')
    root_skin = manifest.get('preserveSkinWeights')

    target_reports = []
    for target_entry in manifest.get('targets', []):
        input_path = resolve_manifest_path(project_root, target_entry['inputPath'])
        output_directory = (
            resolve_manifest_path(project_root, target_entry['outputDirectory'])
            if target_entry.get('outputDirectory')
            else os.path.dirname(input_path)
        )
        profile_cfg = resolve_profile_config(
            profile=target_entry.get('profile', root_profile),
            delimit_modes=target_entry.get('delimit', root_delimit),
            planar_angle_deg=target_entry.get('planarAngleDeg', root_planar),
            min_wheel_ratio=target_entry.get('minWheelRatio', root_min_wheel),
            protected_patterns=target_entry.get('protectedObjectPatterns', root_patterns),
            preserve_skin_weights=target_entry.get('preserveSkinWeights', root_skin),
        )

        before_baseline = None
        lod_results = []
        for lod_entry in target_entry.get('lods', []):
            level = str(lod_entry['level']).strip().lower()
            target_ratio = float(lod_entry['ratio'])
            explicit_output = resolve_manifest_path(project_root, lod_entry['outputGlb']) if lod_entry.get('outputGlb') else ''
            output_glb_path = resolve_lod_output_path(input_path, output_directory, level, explicit_output)

            before_metrics, after_metrics = decimate_single_lod(
                input_path=input_path,
                output_glb_path=output_glb_path,
                target_ratio=target_ratio,
                profile_cfg=profile_cfg,
            )
            if before_baseline is None:
                before_baseline = before_metrics

            red_pct = (
                round(((before_metrics['triangleCount'] - after_metrics['triangleCount']) / before_metrics['triangleCount']) * 100.0, 2)
                if before_metrics['triangleCount'] > 0
                else 0.0
            )
            print(
                f'LOD [{profile_cfg["profile"]}] {os.path.basename(output_glb_path):34s} ratio={target_ratio:.2f}  '
                f'tris={before_metrics["triangleCount"]}->{after_metrics["triangleCount"]} (-{red_pct:.1f}%)  '
                f'bytes={before_metrics["byteSize"]}->{after_metrics["byteSize"]}  nm={after_metrics["nonManifoldEdges"]}'
            )
            lod_results.append({
                'level': level,
                'targetRatio': target_ratio,
                'outputPath': output_glb_path,
                **after_metrics,
            })

        target_reports.append({
            'assetId': target_entry.get('assetId', ''),
            'inputPath': input_path,
            'profile': profile_cfg['profile'],
            'delimit': profile_cfg['delimit'],
            'before': before_baseline,
            'lods': lod_results,
        })

    full_report = {'manifestPath': absolute_manifest_path, 'targets': target_reports}
    if report_json_path:
        abs_rep = os.path.abspath(report_json_path)
        os.makedirs(os.path.dirname(abs_rep), exist_ok=True)
        with open(abs_rep, 'w', encoding='utf-8') as rf:
            json.dump(full_report, rf, ensure_ascii=False, indent=2)
    return full_report


def main():
    args = parse_script_arguments()
    overrides = {'profile': args.profile, 'delimit': args.delimit, 'planar_angle_deg': args.planar_angle_deg, 'min_wheel_ratio': args.min_wheel_ratio}
    if args.manifest:
        execute_decimation_manifest(args.manifest, report_json_path=args.report_json, cli_overrides=overrides)
        return
    if not args.input or not args.output:
        raise SystemExit('请提供 --manifest <减面清单.json>，或同时提供 --input <源模型> 与 --output <目标.glb>。')
    profile_cfg = resolve_profile_config(args.profile or 'default', args.delimit, args.planar_angle_deg, args.min_wheel_ratio, preserve_skin_weights=True)
    before_metrics, after_metrics = decimate_single_lod(os.path.abspath(args.input), os.path.abspath(args.output), args.ratio, profile_cfg)
    single_report = {'targets': [{'assetId': '', 'inputPath': os.path.abspath(args.input), 'profile': profile_cfg['profile'], 'delimit': profile_cfg['delimit'], 'before': before_metrics, 'lods': [{'level': 'custom', 'targetRatio': args.ratio, 'outputPath': os.path.abspath(args.output), **after_metrics}]}]}
    if args.report_json:
        abs_rep = os.path.abspath(args.report_json)
        os.makedirs(os.path.dirname(abs_rep), exist_ok=True)
        with open(abs_rep, 'w', encoding='utf-8') as rf:
            json.dump(single_report, rf, ensure_ascii=False, indent=2)
    print(f'LOD [{profile_cfg["profile"]}] {os.path.basename(args.output):34s} ratio={args.ratio:.2f}  tris={before_metrics["triangleCount"]}->{after_metrics["triangleCount"]}  bytes={before_metrics["byteSize"]}->{after_metrics["byteSize"]}  nm={after_metrics["nonManifoldEdges"]}')


if __name__ == '__main__':
    main()
