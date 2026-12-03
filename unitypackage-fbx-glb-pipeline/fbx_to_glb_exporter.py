#!/usr/bin/env python3
"""
Blender 通用 FBX / Synty 资产 -> 轻量共享贴图 GLB 导出器（跨项目复用）。

解决三大工程共性痛点：
1. Synty 角色 FBX 静息姿态为 T-pose，而 Base Locomotion 动作 FBX 静息姿态为首帧姿态；
   本脚本统一以 automatic_bone_orientation=True 导入双方，在 WORLD 空间施加 COPY_ROTATION
   （常规人形开启 Hips COPY_LOCATION，巨型 Boss 关闭 Hips 位置复制以保留高大体态），
   并通过 visual_keying 烘焙至独立 NLA 轨道，彻底消除 T-pose 手臂僵直。
2. 多部件静态道具（集装箱门、垃圾箱盖、医疗箱等）支持一键合并为单网格并应用旋转缩放，
   使 Three.js 端可直接单 DrawCall InstancedMesh 批量渲染。
3. 导出时自动替换轻量占位材质，避免每个 GLB 重复内嵌同一张 1~2MB 图集贴图。

用法一（JSON 清单批量导出）：
  blender --background --python fbx_to_glb_exporter.py -- --manifest path/to/synty-assets.manifest.json

用法二（单文件快速 FBX -> GLB）：
  blender --background --python fbx_to_glb_exporter.py -- --input prop.fbx --output prop.glb --merge-parts
"""

import argparse
import json
import os
import shutil
import sys
import bpy


def parse_script_arguments():
    """提取 Blender 命令行 `--` 之后的脚本参数。"""
    raw_argv = sys.argv
    if '--' in raw_argv:
        script_argv = raw_argv[raw_argv.index('--') + 1 :]
    else:
        script_argv = []

    parser = argparse.ArgumentParser(description='Blender 通用 FBX / Synty -> GLB 导出器')
    parser.add_argument('--manifest', help='批量导出 JSON 清单路径')
    parser.add_argument('--input', help='单文件模式：输入 FBX 路径')
    parser.add_argument('--output', help='单文件模式：输出 GLB 路径')
    parser.add_argument('--mesh-name', default='', help='单文件模式：仅保留指定网格名（适合多角色合一 FBX）')
    parser.add_argument('--merge-parts', action='store_true', help='单文件模式：合并多子网格为单网格')
    parser.add_argument('--roughness', type=float, default=0.78, help='占位材质默认粗糙度')
    parser.add_argument('--metallic', type=float, default=0.08, help='占位材质默认金属度')
    return parser.parse_args(script_argv)


def resolve_manifest_path(base_directory, raw_path):
    """解析清单路径：绝对路径原样保留，相对路径相对基准目录解析。"""
    if os.path.isabs(raw_path):
        return raw_path
    return os.path.normpath(os.path.join(base_directory, raw_path))


def create_placeholder_material(material_name='Mat_SharedAtlas', roughness=0.78, metallic=0.08):
    """创建轻量占位 PBR 材质，运行期统一绑定外部共享贴图，防止 GLB 重复打包贴图。"""
    material = bpy.data.materials.new(name=material_name)
    if hasattr(material, 'use_nodes') and not material.use_nodes:
        material.use_nodes = True
    principled = material.node_tree.nodes.get('Principled BSDF') if material.node_tree else None
    if principled:
        principled.inputs['Roughness'].default_value = roughness
        principled.inputs['Metallic'].default_value = metallic
    return material


def rebase_action_keyframes_to_zero(action, frame_offset):
    """将烘焙动作的所有关键帧向左平移至从第 0 帧起始，消除 Synty FBX 从第 2 帧起跳导致的循环首段卡顿。"""
    if frame_offset == 0:
        return

    def shift_fcurves(fcurves):
        for fcurve in fcurves:
            for keyframe in fcurve.keyframe_points:
                keyframe.co.x -= frame_offset
                keyframe.handle_left.x -= frame_offset
                keyframe.handle_right.x -= frame_offset
            fcurve.update()

    # 兼容 Blender 4.x (action.fcurves) 与 Blender 5.x Layered Action (layers -> strips -> channelbags)
    if hasattr(action, 'layers') and len(action.layers) > 0:
        for layer in action.layers:
            for strip in layer.strips:
                for channelbag in getattr(strip, 'channelbags', []):
                    shift_fcurves(channelbag.fcurves)
    elif hasattr(action, 'fcurves'):
        shift_fcurves(action.fcurves)


def retarget_animation_clip(target_armature, clip_name, animation_fbx_path, retarget_hips_location=True):
    """在 WORLD 空间将外部动作 FBX 重定向并视觉烘焙至目标骨架（统一 30fps 并归零起始帧）。"""
    bpy.context.scene.render.fps = 30
    bpy.context.scene.render.fps_base = 1.0
    existing_objects = set(bpy.data.objects)
    existing_actions = set(bpy.data.actions)

    bpy.ops.import_scene.fbx(filepath=animation_fbx_path, automatic_bone_orientation=True)
    imported_objects = list(set(bpy.data.objects) - existing_objects)
    imported_actions = list(set(bpy.data.actions) - existing_actions)
    source_armature = next((obj for obj in imported_objects if obj.type == 'ARMATURE'), None)
    if source_armature is None or not imported_actions:
        raise RuntimeError(f'无法从动作文件解析骨架与动作：{animation_fbx_path}')

    source_action = imported_actions[0]
    frame_start = int(round(source_action.frame_range[0]))
    frame_end = int(round(source_action.frame_range[1]))

    for pose_bone in target_armature.pose.bones:
        for existing_constraint in list(pose_bone.constraints):
            pose_bone.constraints.remove(existing_constraint)
        if pose_bone.name in source_armature.pose.bones:
            rotation_constraint = pose_bone.constraints.new('COPY_ROTATION')
            rotation_constraint.target = source_armature
            rotation_constraint.subtarget = pose_bone.name
            rotation_constraint.target_space = 'WORLD'
            rotation_constraint.owner_space = 'WORLD'
            if retarget_hips_location and pose_bone.name == 'Hips':
                location_constraint = pose_bone.constraints.new('COPY_LOCATION')
                location_constraint.target = source_armature
                location_constraint.subtarget = pose_bone.name
                location_constraint.target_space = 'WORLD'
                location_constraint.owner_space = 'WORLD'

    bpy.ops.object.select_all(action='DESELECT')
    target_armature.select_set(True)
    bpy.context.view_layer.objects.active = target_armature
    bpy.ops.object.mode_set(mode='POSE')
    bpy.ops.pose.select_all(action='SELECT')

    bpy.ops.nla.bake(
        frame_start=frame_start,
        frame_end=frame_end,
        step=1,
        only_selected=True,
        visual_keying=True,
        clear_constraints=True,
        clear_parents=False,
        use_current_action=False,
        bake_types={'POSE'},
    )

    baked_action = target_armature.animation_data.action
    baked_action.name = clip_name
    baked_action.use_fake_user = True
    rebase_action_keyframes_to_zero(baked_action, frame_start)

    bpy.ops.object.mode_set(mode='OBJECT')
    target_armature.animation_data.action = None

    # 清理临时导入骨架与源动作，保持场景纯净
    for imported_object in imported_objects:
        bpy.data.objects.remove(imported_object, do_unlink=True)
    for imported_action in imported_actions:
        if imported_action != baked_action and imported_action.users == 0:
            bpy.data.actions.remove(imported_action)

    return baked_action, 0


def export_skinned_character(
    source_fbx_path,
    output_glb_path,
    mesh_name='',
    animation_clips=None,
    retarget_hips_location=True,
    material_name='Mat_SharedAtlas',
    roughness=0.78,
    metallic=0.08,
):
    """导出蒙皮角色 GLB（可选筛选单网格并批量重定向烘焙动作至 NLA 轨道）。"""
    os.makedirs(os.path.dirname(os.path.abspath(output_glb_path)), exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.scene.render.fps = 30
    bpy.context.scene.render.fps_base = 1.0
    bpy.context.scene.frame_start = 0
    bpy.ops.import_scene.fbx(filepath=source_fbx_path, automatic_bone_orientation=True)

    armature = next((obj for obj in bpy.data.objects if obj.type == 'ARMATURE'), None)
    if armature is None:
        raise RuntimeError(f'源 FBX 中未找到骨架：{source_fbx_path}')

    if mesh_name:
        selected_meshes = [bpy.data.objects.get(mesh_name)]
        if selected_meshes[0] is None:
            raise RuntimeError(f'源 FBX 中未找到指定网格 {mesh_name}：{source_fbx_path}')
    else:
        selected_meshes = [obj for obj in bpy.data.objects if obj.type == 'MESH']
        if not selected_meshes:
            raise RuntimeError(f'源 FBX 中未找到网格：{source_fbx_path}')

    keep_objects = set(selected_meshes) | {armature}
    for obj in list(bpy.data.objects):
        if obj not in keep_objects:
            bpy.data.objects.remove(obj, do_unlink=True)

    shared_material = create_placeholder_material(material_name, roughness, metallic)
    for mesh_object in selected_meshes:
        mesh_object.data.materials.clear()
        mesh_object.data.materials.append(shared_material)

    has_animations = bool(animation_clips)
    if has_animations:
        armature.animation_data_create()
        baked_tracks = []
        for clip_entry in animation_clips:
            baked_action, frame_start = retarget_animation_clip(
                armature,
                clip_entry['name'],
                clip_entry['fbxPath'],
                retarget_hips_location=retarget_hips_location,
            )
            baked_tracks.append((clip_entry['name'], baked_action, frame_start))

        # 全部烘焙完毕后再挂载 NLA 轨道，避免前一条轨道污染后续视觉烘焙
        for clip_name, baked_action, frame_start in baked_tracks:
            track = armature.animation_data.nla_tracks.new()
            track.name = clip_name
            strip = track.strips.new(clip_name, frame_start, baked_action)
            strip.name = clip_name
            if hasattr(baked_action, 'slots') and len(baked_action.slots) > 0:
                for slot in baked_action.slots:
                    if slot.target_id_type == 'OBJECT' and hasattr(strip, 'action_slot'):
                        strip.action_slot = slot
                        break
        armature.animation_data.action = None

    bpy.ops.object.select_all(action='DESELECT')
    armature.select_set(True)
    for mesh_object in selected_meshes:
        mesh_object.select_set(True)
    bpy.context.view_layer.objects.active = armature

    bpy.ops.export_scene.gltf(
        filepath=output_glb_path,
        export_format='GLB',
        use_selection=True,
        export_animations=has_animations,
        export_animation_mode='NLA_TRACKS',
        export_nla_strips=has_animations,
        export_skins=True,
        export_materials='EXPORT',
        export_yup=True,
    )
    dimensions = tuple(round(axis, 2) for axis in selected_meshes[0].dimensions)
    print(f'CHAR  {os.path.basename(output_glb_path):28s} {os.path.getsize(output_glb_path):8d} bytes  dims={dimensions}')


def export_static_mesh_asset(
    source_fbx_path,
    output_glb_path,
    merge_parts=False,
    material_name='Mat_SharedAtlas',
    roughness=0.78,
    metallic=0.08,
):
    """导出静态道具或武器 GLB（merge_parts=True 时合并子网格以便单 DrawCall 实例化渲染）。"""
    os.makedirs(os.path.dirname(os.path.abspath(output_glb_path)), exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=source_fbx_path)

    shared_material = create_placeholder_material(material_name, roughness, metallic)
    mesh_objects = [obj for obj in bpy.data.objects if obj.type == 'MESH']
    for mesh_object in mesh_objects:
        mesh_object.data.materials.clear()
        mesh_object.data.materials.append(shared_material)

    if merge_parts and len(mesh_objects) > 1:
        bpy.ops.object.select_all(action='DESELECT')
        for mesh_object in mesh_objects:
            mesh_object.select_set(True)
        bpy.context.view_layer.objects.active = mesh_objects[0]
        bpy.ops.object.parent_clear(type='CLEAR_KEEP_TRANSFORM')
        bpy.ops.object.join()
        mesh_objects = [bpy.context.view_layer.objects.active]

    if merge_parts and len(mesh_objects) == 1:
        bpy.ops.object.select_all(action='DESELECT')
        mesh_objects[0].select_set(True)
        bpy.context.view_layer.objects.active = mesh_objects[0]
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)

    dimensions = tuple(round(axis, 2) for axis in mesh_objects[0].dimensions) if mesh_objects else (0.0, 0.0, 0.0)
    bpy.ops.export_scene.gltf(
        filepath=output_glb_path,
        export_format='GLB',
        export_materials='EXPORT',
        export_yup=True,
    )
    print(
        f'PROP  {os.path.basename(output_glb_path):28s} {os.path.getsize(output_glb_path):8d} bytes  '
        f'meshes={len(mesh_objects)}  dims={dimensions}'
    )


def execute_manifest_export(manifest_path):
    """按 JSON 清单执行贴图拷贝、蒙皮角色导出与静态道具/武器导出。"""
    absolute_manifest_path = os.path.abspath(manifest_path)
    with open(absolute_manifest_path, 'r', encoding='utf-8') as manifest_file:
        manifest = json.load(manifest_file)

    project_root = resolve_manifest_path(
        os.path.dirname(absolute_manifest_path),
        manifest.get('projectRoot', '..'),
    )
    default_material_name = manifest.get('materialName', 'Mat_SharedAtlas')
    default_roughness = float(manifest.get('roughness', 0.78))
    default_metallic = float(manifest.get('metallic', 0.08))

    for texture_entry in manifest.get('textures', []):
        source_path = resolve_manifest_path(project_root, texture_entry['source'])
        output_path = resolve_manifest_path(project_root, texture_entry['output'])
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        shutil.copy2(source_path, output_path)
        print(f'TEX   {os.path.basename(output_path):28s} {os.path.getsize(output_path):8d} bytes')

    for character_entry in manifest.get('characters', []):
        source_fbx = resolve_manifest_path(project_root, character_entry['sourceFbx'])
        output_glb = resolve_manifest_path(project_root, character_entry['outputGlb'])
        resolved_clips = []
        for clip_entry in character_entry.get('animations', []):
            resolved_clips.append({
                'name': clip_entry['name'],
                'fbxPath': resolve_manifest_path(project_root, clip_entry['sourceFbx']),
            })
        export_skinned_character(
            source_fbx_path=source_fbx,
            output_glb_path=output_glb,
            mesh_name=character_entry.get('meshName', ''),
            animation_clips=resolved_clips,
            retarget_hips_location=character_entry.get('retargetHipsLocation', True),
            material_name=character_entry.get('materialName', default_material_name),
            roughness=float(character_entry.get('roughness', default_roughness)),
            metallic=float(character_entry.get('metallic', default_metallic)),
        )

    for static_entry in manifest.get('staticAssets', []):
        source_fbx = resolve_manifest_path(project_root, static_entry['sourceFbx'])
        output_glb = resolve_manifest_path(project_root, static_entry['outputGlb'])
        export_static_mesh_asset(
            source_fbx_path=source_fbx,
            output_glb_path=output_glb,
            merge_parts=bool(static_entry.get('mergeParts', False)),
            material_name=static_entry.get('materialName', default_material_name),
            roughness=float(static_entry.get('roughness', default_roughness)),
            metallic=float(static_entry.get('metallic', default_metallic)),
        )


def main():
    arguments = parse_script_arguments()
    if arguments.manifest:
        execute_manifest_export(arguments.manifest)
        return

    if not arguments.input or not arguments.output:
        raise SystemExit('请提供 --manifest <清单.json>，或同时提供 --input <源.fbx> 与 --output <目标.glb>。')

    if arguments.mesh_name:
        export_skinned_character(
            source_fbx_path=arguments.input,
            output_glb_path=arguments.output,
            mesh_name=arguments.mesh_name,
            roughness=arguments.roughness,
            metallic=arguments.metallic,
        )
    else:
        export_static_mesh_asset(
            source_fbx_path=arguments.input,
            output_glb_path=arguments.output,
            merge_parts=arguments.merge_parts,
            roughness=arguments.roughness,
            metallic=arguments.metallic,
        )


if __name__ == '__main__':
    main()
