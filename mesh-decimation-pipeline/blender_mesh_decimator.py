#!/usr/bin/env python3
"""
Blender 4.x / 5.x 无头离线网格减面与多级 LOD 批处理导出器（mesh-decimation-pipeline）。

核心能力：
1. 支持导入 .glb / .gltf / .fbx，通过 Decimate 修改器（COLLAPSE 模式）配合 delimit（UV / SEAM / SHARP / MATERIAL）
   保护图集接缝、硬边与外轮廓边界，按目标比例批量产出 LOD0 / LOD1 / LOD2 轻量 GLB。
2. 蒙皮网格自动执行骨骼顶点组归一化（normalize_all + 最多 4 骨骼影响 limit_total=4），防止减面后出现蒙皮撕裂。
3. 导出前自动清理孤立未引用顶点，精准统计减面前后的三角面数、顶点数、文件体积、UV 完整度与骨骼权重偏差，
   输出机器可读的 JSON 对比报告供 Node 单测与 SharedAssets 公共索引自动回写。

用法一（JSON 清单批量减面）：
  blender --background --python blender_mesh_decimator.py -- --manifest decimation.manifest.json --report-json report.json

用法二（单文件快速减面）：
  blender --background --python blender_mesh_decimator.py -- --input car.glb --output car.lod1.glb --ratio 0.5
"""

import argparse
import json
import math
import os
import shutil
import sys
import bmesh
import bpy

SUPPORTED_DELIMIT_VALUES = {'NORMAL', 'MATERIAL', 'SEAM', 'SHARP', 'UV'}


def parse_script_arguments():
    """提取 Blender 命令行 `--` 之后的脚本参数。"""
    raw_argv = sys.argv
    if '--' in raw_argv:
        script_argv = raw_argv[raw_argv.index('--') + 1 :]
    else:
        script_argv = []

    parser = argparse.ArgumentParser(description='Blender 无头网格减面与多级 LOD 批处理导出器')
    parser.add_argument('--manifest', help='减面清单 JSON 路径')
    parser.add_argument('--report-json', default='', help='输出前后对比统计报告 JSON 路径')
    parser.add_argument('--input', help='单文件模式：输入 GLB 或 FBX 路径')
    parser.add_argument('--output', help='单文件模式：输出 GLB 路径')
    parser.add_argument('--ratio', type=float, default=0.5, help='单文件模式：目标保留面数比例 (0..1]')
    parser.add_argument('--delimit', nargs='*', default=['UV', 'SEAM'], help='单文件模式：Decimate 边界保护项')
    return parser.parse_args(script_argv)


def resolve_manifest_path(base_directory, raw_path):
    """解析路径：绝对路径保持不变，相对路径相对基准目录解析。"""
    if os.path.isabs(raw_path):
        return raw_path
    return os.path.normpath(os.path.join(base_directory, raw_path))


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
    """清理 Decimate 修改器坍塌后残留的孤立顶点，避免虚高顶点数与导出冗余缓冲。"""
    mesh_data = mesh_object.data
    bm = bmesh.new()
    bm.from_mesh(mesh_data)
    loose_vertices = [vertex for vertex in bm.verts if len(vertex.link_faces) == 0]
    if loose_vertices:
        bmesh.ops.delete(bm, geom=loose_vertices, context='VERTS')
        bm.to_mesh(mesh_data)
        mesh_data.update()
    bm.free()


def normalize_skinned_vertex_weights(mesh_object):
    """对蒙皮网格执行 4 骨骼上限裁剪与总权重归一化，防止减面插值引发蒙皮爆炸。"""
    if len(mesh_object.vertex_groups) == 0:
        return

    bpy.ops.object.select_all(action='DESELECT')
    mesh_object.select_set(True)
    bpy.context.view_layer.objects.active = mesh_object
    try:
        bpy.ops.object.vertex_group_limit_total(group_select_mode='ALL', limit=4)
        bpy.ops.object.vertex_group_normalize_all(group_select_mode='ALL', lock_active=False)
    except RuntimeError:
        # 回退纯 Python 逐顶点归一化，确保在无骨架修饰器或空权重顶点场景下也不失败
        for vertex in mesh_object.data.vertices:
            weight_sum = sum(group.weight for group in vertex.groups)
            if weight_sum > 1e-6:
                for group in vertex.groups:
                    group.weight = group.weight / weight_sum


def inspect_scene_geometry_metrics(byte_size=0):
    """全面采集当前场景中所有网格的面数、顶点数、UV 包络/有效性及蒙皮权重归一化偏差。"""
    mesh_objects = [obj for obj in bpy.data.objects if obj.type == 'MESH']
    armature_objects = [obj for obj in bpy.data.objects if obj.type == 'ARMATURE']

    total_triangles = 0
    total_vertices = 0
    max_uv_layers = 0
    has_invalid_uv = False
    min_u = float('inf')
    min_v = float('inf')
    max_u = float('-inf')
    max_v = float('-inf')
    has_any_uv = False

    is_skinned = len(armature_objects) > 0
    max_bone_weight_deviation = 0.0

    for mesh_object in mesh_objects:
        mesh_data = mesh_object.data
        mesh_data.calc_loop_triangles()
        total_triangles += len(mesh_data.loop_triangles)
        total_vertices += len(mesh_data.vertices)
        max_uv_layers = max(max_uv_layers, len(mesh_data.uv_layers))

        if mesh_data.uv_layers.active is not None:
            uv_data = mesh_data.uv_layers.active.data
            for uv_loop in uv_data:
                coord_u = float(uv_loop.uv[0])
                coord_v = float(uv_loop.uv[1])
                if not (math.isfinite(coord_u) and math.isfinite(coord_v)):
                    has_invalid_uv = True
                    continue
                has_any_uv = True
                if coord_u < min_u:
                    min_u = coord_u
                if coord_v < min_v:
                    min_v = coord_v
                if coord_u > max_u:
                    max_u = coord_u
                if coord_v > max_v:
                    max_v = coord_v

        if len(mesh_object.vertex_groups) > 0:
            is_skinned = True
            for vertex in mesh_data.vertices:
                if len(vertex.groups) == 0:
                    continue
                weight_sum = sum(float(group.weight) for group in vertex.groups)
                if weight_sum > 1e-6:
                    deviation = abs(1.0 - weight_sum)
                    if deviation > max_bone_weight_deviation:
                        max_bone_weight_deviation = deviation

    uv_bounds = (
        [round(min_u, 5), round(min_v, 5), round(max_u, 5), round(max_v, 5)]
        if has_any_uv
        else None
    )

    return {
        'triangleCount': int(total_triangles),
        'vertexCount': int(total_vertices),
        'meshCount': len(mesh_objects),
        'uvLayerCount': int(max_uv_layers),
        'uvBounds': uv_bounds,
        'hasInvalidUv': bool(has_invalid_uv),
        'isSkinned': bool(is_skinned),
        'maxBoneWeightDeviation': round(float(max_bone_weight_deviation), 6),
        'byteSize': int(byte_size),
    }


def apply_collapse_decimation_to_scene(target_ratio, delimit_modes, preserve_skin_weights=True):
    """对场景内所有网格施加带边界/UV 保护的 COLLAPSE 减面修改器并应用。"""
    sanitized_delimit = {mode for mode in (delimit_modes or []) if mode in SUPPORTED_DELIMIT_VALUES}
    mesh_objects = [obj for obj in bpy.data.objects if obj.type == 'MESH']

    for mesh_object in mesh_objects:
        if target_ratio < 0.999:
            bpy.ops.object.select_all(action='DESELECT')
            mesh_object.select_set(True)
            bpy.context.view_layer.objects.active = mesh_object

            modifier = mesh_object.modifiers.new(name='FT_Decimate_LOD', type='DECIMATE')
            modifier.decimate_type = 'COLLAPSE'
            modifier.ratio = float(target_ratio)
            modifier.use_collapse_triangulate = True
            if sanitized_delimit:
                modifier.delimit = sanitized_delimit

            bpy.ops.object.modifier_apply(modifier=modifier.name)
            remove_loose_vertices(mesh_object)

        if preserve_skin_weights and len(mesh_object.vertex_groups) > 0:
            normalize_skinned_vertex_weights(mesh_object)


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


def decimate_single_lod(
    input_path,
    output_glb_path,
    target_ratio,
    delimit_modes=None,
    preserve_skin_weights=True,
):
    """单次减面闭环：重新导入干净源文件 -> 采集基准 -> 减面与权重保护 -> 导出 GLB -> 采集结果指标。"""
    source_byte_size = os.path.getsize(input_path)
    import_source_asset(input_path)
    before_metrics = inspect_scene_geometry_metrics(byte_size=source_byte_size)

    # 若目标比例为 1.0（LOD0 基线）且源本身已是标准 GLB，直接无损拷贝避免二次导入导出引入额外体积膨胀
    if target_ratio >= 0.999 and os.path.splitext(input_path)[1].lower() == '.glb':
        os.makedirs(os.path.dirname(os.path.abspath(output_glb_path)), exist_ok=True)
        if os.path.abspath(input_path) != os.path.abspath(output_glb_path):
            shutil.copy2(input_path, output_glb_path)
        after_metrics = dict(before_metrics)
        after_metrics['byteSize'] = os.path.getsize(output_glb_path)
        return before_metrics, after_metrics

    apply_collapse_decimation_to_scene(
        target_ratio=target_ratio,
        delimit_modes=delimit_modes if delimit_modes is not None else ['UV', 'SEAM'],
        preserve_skin_weights=preserve_skin_weights,
    )

    output_byte_size = export_current_scene_as_glb(output_glb_path)
    after_metrics = inspect_scene_geometry_metrics(byte_size=output_byte_size)
    return before_metrics, after_metrics


def resolve_lod_output_path(input_path, output_directory, lod_level, explicit_output=''):
    """构造单档位 LOD 输出 GLB 路径（如 SM_Veh_Buggy_01.lod1.glb）。"""
    if explicit_output:
        return explicit_output
    stem = os.path.splitext(os.path.basename(input_path))[0]
    directory = output_directory or os.path.dirname(os.path.abspath(input_path))
    return os.path.normpath(os.path.join(directory, f'{stem}.{lod_level.lower()}.glb'))


def execute_decimation_manifest(manifest_path, report_json_path=''):
    """按声明式 JSON 清单批量执行多模型、多档位 LOD 减面导出并输出对比报告。"""
    absolute_manifest_path = os.path.abspath(manifest_path)
    manifest_directory = os.path.dirname(absolute_manifest_path)
    with open(absolute_manifest_path, 'r', encoding='utf-8') as manifest_file:
        manifest = json.load(manifest_file)

    project_root = resolve_manifest_path(manifest_directory, manifest.get('projectRoot', '..'))
    default_delimit = manifest.get('delimit', ['UV', 'SEAM'])
    default_preserve_skin = bool(manifest.get('preserveSkinWeights', True))

    target_reports = []
    for target_entry in manifest.get('targets', []):
        input_path = resolve_manifest_path(project_root, target_entry['inputPath'])
        output_directory = (
            resolve_manifest_path(project_root, target_entry['outputDirectory'])
            if target_entry.get('outputDirectory')
            else os.path.dirname(input_path)
        )
        delimit_modes = target_entry.get('delimit', default_delimit)
        preserve_skin_weights = bool(target_entry.get('preserveSkinWeights', default_preserve_skin))

        before_baseline = None
        lod_results = []

        for lod_entry in target_entry.get('lods', []):
            level = str(lod_entry['level']).strip().lower()
            target_ratio = float(lod_entry['ratio'])
            explicit_output = (
                resolve_manifest_path(project_root, lod_entry['outputGlb'])
                if lod_entry.get('outputGlb')
                else ''
            )
            output_glb_path = resolve_lod_output_path(input_path, output_directory, level, explicit_output)

            before_metrics, after_metrics = decimate_single_lod(
                input_path=input_path,
                output_glb_path=output_glb_path,
                target_ratio=target_ratio,
                delimit_modes=delimit_modes,
                preserve_skin_weights=preserve_skin_weights,
            )
            if before_baseline is None:
                before_baseline = before_metrics

            reduction_percent = (
                round(((before_metrics['triangleCount'] - after_metrics['triangleCount']) / before_metrics['triangleCount']) * 100.0, 2)
                if before_metrics['triangleCount'] > 0
                else 0.0
            )
            print(
                f'LOD   {os.path.basename(output_glb_path):36s} ratio={target_ratio:.2f}  '
                f'tris={before_metrics["triangleCount"]}->{after_metrics["triangleCount"]} (-{reduction_percent:.1f}%)  '
                f'bytes={before_metrics["byteSize"]}->{after_metrics["byteSize"]}'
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
            'delimit': delimit_modes,
            'before': before_baseline,
            'lods': lod_results,
        })

    full_report = {
        'manifestPath': absolute_manifest_path,
        'targets': target_reports,
    }

    if report_json_path:
        absolute_report_path = os.path.abspath(report_json_path)
        os.makedirs(os.path.dirname(absolute_report_path), exist_ok=True)
        with open(absolute_report_path, 'w', encoding='utf-8') as report_file:
            json.dump(full_report, report_file, ensure_ascii=False, indent=2)

    return full_report


def main():
    arguments = parse_script_arguments()
    if arguments.manifest:
        execute_decimation_manifest(arguments.manifest, report_json_path=arguments.report_json)
        return

    if not arguments.input or not arguments.output:
        raise SystemExit('请提供 --manifest <减面清单.json>，或同时提供 --input <源模型> 与 --output <目标.glb>。')

    before_metrics, after_metrics = decimate_single_lod(
        input_path=os.path.abspath(arguments.input),
        output_glb_path=os.path.abspath(arguments.output),
        target_ratio=arguments.ratio,
        delimit_modes=arguments.delimit,
        preserve_skin_weights=True,
    )
    single_report = {
        'targets': [
            {
                'assetId': '',
                'inputPath': os.path.abspath(arguments.input),
                'delimit': arguments.delimit,
                'before': before_metrics,
                'lods': [
                    {
                        'level': 'custom',
                        'targetRatio': arguments.ratio,
                        'outputPath': os.path.abspath(arguments.output),
                        **after_metrics,
                    }
                ],
            }
        ]
    }
    if arguments.report_json:
        absolute_report_path = os.path.abspath(arguments.report_json)
        os.makedirs(os.path.dirname(absolute_report_path), exist_ok=True)
        with open(absolute_report_path, 'w', encoding='utf-8') as report_file:
            json.dump(single_report, report_file, ensure_ascii=False, indent=2)
    print(
        f'LOD   {os.path.basename(arguments.output):36s} ratio={arguments.ratio:.2f}  '
        f'tris={before_metrics["triangleCount"]}->{after_metrics["triangleCount"]}  '
        f'bytes={before_metrics["byteSize"]}->{after_metrics["byteSize"]}'
    )


if __name__ == '__main__':
    main()
