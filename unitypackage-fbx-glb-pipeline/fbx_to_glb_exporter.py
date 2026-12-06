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
    parser.add_argument('--shared-root', default='', help='工作区 SharedAssets 公共资源库根目录（支持查库跳过与默认输出布局）')
    parser.add_argument('--skip-existing', action='store_true', help='跳过已存在于目标路径的非空产物')
    parser.add_argument('--force', action='store_true', help='忽略已有缓存强制重新导出')
    parser.add_argument('--report-json', default='', help='输出导出统计报告 JSON 路径（面数/顶点数/体积/跳过记录）')
    parser.add_argument('--input', help='单文件模式：输入 FBX 路径')
    parser.add_argument('--output', help='单文件模式：输出 GLB 路径')
    parser.add_argument('--mesh-name', default='', help='单文件模式：仅保留指定网格名（适合多角色合一 FBX）')
    parser.add_argument('--merge-parts', action='store_true', help='单文件模式：合并多子网格为单网格')
    parser.add_argument('--roughness', type=float, default=0.78, help='占位材质默认粗糙度')
    parser.add_argument('--metallic', type=float, default=0.08, help='占位材质默认金属度')
    return parser.parse_args(script_argv)


def collect_mesh_geometry_metrics(mesh_objects):
    """统计导出网格集合的总三角面数、总顶点数、网格数与包围盒尺寸。"""
    triangle_count = 0
    vertex_count = 0
    for mesh_object in mesh_objects:
        mesh_data = mesh_object.data
        mesh_data.calc_loop_triangles()
        triangle_count += len(mesh_data.loop_triangles)
        vertex_count += len(mesh_data.vertices)
    dimensions = [round(axis, 3) for axis in mesh_objects[0].dimensions] if mesh_objects else [0.0, 0.0, 0.0]
    return {
        'triangleCount': int(triangle_count),
        'vertexCount': int(vertex_count),
        'meshCount': len(mesh_objects),
        'dimensions': dimensions,
    }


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


# 常见跨骨架骨骼名映射预设（目标骨骼名 -> 源骨架节点名，兼容 Explosive RPG Character Biped 空对象骨架）
BONE_MAP_PRESETS = {
    'synty_from_rpg_biped': {
        'Hips': 'B_Pelvis',
        'Spine_01': 'B_Spine',
        'Spine_02': 'B_Spine1',
        'Spine_03': 'B_Spine2',
        'Neck': 'B_Neck',
        'Head': 'B_Head',
        'Clavicle_L': 'B_L_Clavicle',
        'Shoulder_L': 'B_L_UpperArm',
        'Elbow_L': 'B_L_Forearm',
        'Hand_L': 'B_L_Hand',
        'Thumb_01': 'B_L_Finger0',
        'Thumb_02': 'B_L_Finger01',
        'Thumb_03': 'B_L_Finger02',
        'IndexFinger_01': 'B_L_Finger1',
        'IndexFinger_02': 'B_L_Finger11',
        'IndexFinger_03': 'B_L_Finger12',
        'Finger_01': 'B_L_Finger2',
        'Finger_02': 'B_L_Finger21',
        'Finger_03': 'B_L_Finger22',
        'Clavicle_R': 'B_R_Clavicle',
        'Shoulder_R': 'B_R_UpperArm',
        'Elbow_R': 'B_R_Forearm',
        'Hand_R': 'B_R_Hand',
        'Thumb_01.001': 'B_R_Finger0',
        'Thumb_02.001': 'B_R_Finger01',
        'Thumb_03.001': 'B_R_Finger02',
        'IndexFinger_01.001': 'B_R_Finger1',
        'IndexFinger_02.001': 'B_R_Finger11',
        'IndexFinger_03.001': 'B_R_Finger12',
        'Finger_01.001': 'B_R_Finger2',
        'Finger_02.001': 'B_R_Finger21',
        'Finger_03.001': 'B_R_Finger22',
        'UpperLeg_R': 'B_R_Thigh',
        'LowerLeg_R': 'B_R_Calf',
        'Ankle_R': 'B_R_Foot',
        'Ball_R': 'B_R_Toe0',
        'UpperLeg_L': 'B_L_Thigh',
        'LowerLeg_L': 'B_L_Calf',
        'Ankle_L': 'B_L_Foot',
        'Ball_L': 'B_L_Toe0',
    },
}


def resolve_bone_name_map(bone_map_spec):
    """解析骨骼映射表（支持预设名称字符串或自定义字典）。"""
    if not bone_map_spec:
        return None
    if isinstance(bone_map_spec, str):
        return BONE_MAP_PRESETS.get(bone_map_spec)
    if isinstance(bone_map_spec, dict):
        return bone_map_spec
    return None


def resolve_source_bone_name(target_bone_name, source_bone_names, bone_name_map=None):
    """兼容同名骨架、Synty 重复手指骨命名差异（.001 <-> _1）与显式跨骨架映射表。"""
    if bone_name_map and target_bone_name in bone_name_map:
        mapped_name = bone_name_map[target_bone_name]
        if mapped_name in source_bone_names:
            return mapped_name
    if target_bone_name in source_bone_names:
        return target_bone_name
    alt_underscore = target_bone_name.replace('.001', '_1')
    if alt_underscore in source_bone_names:
        return alt_underscore
    alt_dot = target_bone_name.replace('_1', '.001')
    if alt_dot in source_bone_names:
        return alt_dot
    return None


def compute_bone_hierarchy_depth(bone):
    """计算骨骼层级深度，用于从根到叶按拓扑顺序求解 PoseBone 局部变换。"""
    depth = 0
    cursor = bone
    while cursor.parent is not None:
        depth += 1
        cursor = cursor.parent
    return depth


def collect_source_rig_world_matrices(imported_objects, use_pose_matrices=False):
    """统一抽取源动画的世界空间骨骼矩阵字典：同时兼容标准 ARMATURE 与空对象（EMPTY）Biped 层级。"""
    armature = next((obj for obj in imported_objects if obj.type == 'ARMATURE'), None)
    if armature is not None:
        matrices = {}
        if use_pose_matrices:
            for pose_bone in armature.pose.bones:
                matrices[pose_bone.name] = armature.matrix_world @ pose_bone.matrix
        else:
            for bone in armature.data.bones:
                matrices[bone.name] = armature.matrix_world @ bone.matrix_local
        return matrices

    # 回退：部分 3ds Max Biped 导出包（如 Explosive RPG Character）将全部骨骼导出为 EMPTY 节点树
    matrices = {}
    for obj in imported_objects:
        if obj.type == 'EMPTY':
            matrices[obj.name] = obj.matrix_world.copy()
    return matrices


def precompute_tpose_retarget_reference(target_armature, reference_tpose_fbx_path, bone_name_map=None):
    """加载源动画的 T-Pose 参考骨架，预计算每根骨骼的恒定世界空间轴向补偿矩阵。
    公式：R_offset(B) = R_ref_T(B)^-1 @ R_target_T(B)
    原因：不同动作包骨骼局部 Roll 轴向常相差 90°~280°（甚至使用不同命名与身高）；
    直接 COPY_ROTATION 会将胸腔和四肢拧成麻花，必须以双方 T-Pose 参考系做世界空间增量重定向。
    """
    existing_objects = set(bpy.data.objects)
    existing_actions = set(bpy.data.actions)
    bpy.ops.import_scene.fbx(filepath=reference_tpose_fbx_path, automatic_bone_orientation=False)
    bpy.context.view_layer.update()
    imported_objects = list(set(bpy.data.objects) - existing_objects)
    imported_actions = list(set(bpy.data.actions) - existing_actions)

    ref_world_matrices = collect_source_rig_world_matrices(imported_objects, use_pose_matrices=False)
    if not ref_world_matrices:
        raise RuntimeError(f'T-Pose 参考 FBX 中未找到骨架或节点层级：{reference_tpose_fbx_path}')

    ref_bone_names = set(ref_world_matrices.keys())
    bone_rotation_offsets = {}
    for target_bone in target_armature.data.bones:
        source_name = resolve_source_bone_name(target_bone.name, ref_bone_names, bone_name_map)
        if not source_name:
            continue
        target_world_rot = (target_armature.matrix_world @ target_bone.matrix_local).to_3x3().normalized()
        ref_world_rot = ref_world_matrices[source_name].to_3x3().normalized()
        bone_rotation_offsets[target_bone.name] = ref_world_rot.inverted() @ target_world_rot

    target_hips_rest_pos = (
        (target_armature.matrix_world @ target_armature.data.bones['Hips'].matrix_local).translation.copy()
        if 'Hips' in target_armature.data.bones
        else None
    )
    source_hips_name = resolve_source_bone_name('Hips', ref_bone_names, bone_name_map)
    ref_hips_rest_pos = (
        ref_world_matrices[source_hips_name].translation.copy()
        if source_hips_name and source_hips_name in ref_world_matrices
        else None
    )
    hips_height_scale = 1.0
    if (
        target_hips_rest_pos is not None
        and ref_hips_rest_pos is not None
        and abs(ref_hips_rest_pos.z) > 1e-4
    ):
        hips_height_scale = target_hips_rest_pos.z / ref_hips_rest_pos.z

    for imported_object in imported_objects:
        bpy.data.objects.remove(imported_object, do_unlink=True)
    for imported_action in imported_actions:
        if imported_action.users == 0:
            bpy.data.actions.remove(imported_action)

    return {
        'bone_rotation_offsets': bone_rotation_offsets,
        'bone_name_map': bone_name_map,
        'target_hips_rest_pos': target_hips_rest_pos,
        'ref_hips_rest_pos': ref_hips_rest_pos,
        'hips_height_scale': hips_height_scale,
    }


def retarget_animation_clip_with_tpose_reference(
    target_armature,
    clip_name,
    animation_fbx_path,
    tpose_reference,
    retarget_hips_location=True,
    strip_horizontal_root_motion=False,
):
    """使用 T-Pose 世界空间增量公式逐帧精确重定向动作，并严格从第 0 帧写入关键帧（消除扭曲、支持空对象骨架与原地根运动剥离）。"""
    bpy.context.scene.render.fps = 30
    bpy.context.scene.render.fps_base = 1.0
    existing_objects = set(bpy.data.objects)
    existing_actions = set(bpy.data.actions)

    bpy.ops.import_scene.fbx(filepath=animation_fbx_path, automatic_bone_orientation=False)
    bpy.context.view_layer.update()
    imported_objects = list(set(bpy.data.objects) - existing_objects)
    imported_actions = list(set(bpy.data.actions) - existing_actions)
    initial_rig_matrices = collect_source_rig_world_matrices(imported_objects, use_pose_matrices=True)
    if not initial_rig_matrices or not imported_actions:
        raise RuntimeError(f'无法从动作文件解析骨架与动作：{animation_fbx_path}')

    frame_start = int(round(min(action.frame_range[0] for action in imported_actions)))
    frame_end = int(round(max(action.frame_range[1] for action in imported_actions)))
    frame_count = max(1, frame_end - frame_start + 1)

    baked_action = bpy.data.actions.new(name=clip_name)
    baked_action.use_fake_user = True
    if target_armature.animation_data is None:
        target_armature.animation_data_create()
    target_armature.animation_data.action = baked_action

    # 显式使用四元数旋转模式，避免欧拉角万向节死锁
    ordered_bones = sorted(target_armature.data.bones, key=compute_bone_hierarchy_depth)
    for pose_bone in target_armature.pose.bones:
        pose_bone.rotation_mode = 'QUATERNION'
        pose_bone.location = (0.0, 0.0, 0.0)
        pose_bone.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pose_bone.scale = (1.0, 1.0, 1.0)

    armature_world_inv = target_armature.matrix_world.inverted()
    armature_rot_inv = armature_world_inv.to_3x3()
    source_pose_names = set(initial_rig_matrices.keys())
    bone_rotation_offsets = tpose_reference['bone_rotation_offsets']
    bone_name_map = tpose_reference.get('bone_name_map')
    target_hips_rest_pos = tpose_reference['target_hips_rest_pos']
    ref_hips_rest_pos = tpose_reference['ref_hips_rest_pos']
    hips_height_scale = float(tpose_reference.get('hips_height_scale', 1.0))
    previous_quaternions = {}

    # 预计算每根子骨在静息态相对父骨的局部矩阵，减少逐帧重复求逆
    rest_local_matrices = {}
    for bone in ordered_bones:
        if bone.parent is not None:
            rest_local_matrices[bone.name] = bone.parent.matrix_local.inverted() @ bone.matrix_local

    # 若剥离水平根运动（如前滚翻/突进斩击），记录第 0 帧 Hips 水平坐标作为锚点，保持角色严格原地表演
    source_hips_name = resolve_source_bone_name('Hips', source_pose_names, bone_name_map)
    anchor_hips_xy = None
    if strip_horizontal_root_motion and source_hips_name:
        bpy.context.scene.frame_set(frame_start)
        bpy.context.view_layer.update()
        first_frame_matrices = collect_source_rig_world_matrices(imported_objects, use_pose_matrices=True)
        if source_hips_name in first_frame_matrices:
            anchor_hips_xy = first_frame_matrices[source_hips_name].translation.copy()

    for frame_offset in range(frame_count):
        source_frame = frame_start + frame_offset
        target_frame = frame_offset
        bpy.context.scene.frame_set(source_frame)
        bpy.context.view_layer.update()

        frame_source_matrices = collect_source_rig_world_matrices(imported_objects, use_pose_matrices=True)

        # 按骨骼深度逐层计算目标姿态，先在内存中维护当前帧已求解的 armature 空间姿态矩阵
        solved_armature_matrices = {}
        for bone in ordered_bones:
            pose_bone = target_armature.pose.bones[bone.name]
            source_name = resolve_source_bone_name(bone.name, source_pose_names, bone_name_map)
            if not source_name or bone.name not in bone_rotation_offsets or source_name not in frame_source_matrices:
                if bone.parent is not None and bone.parent.name in solved_armature_matrices:
                    solved_armature_matrices[bone.name] = (
                        solved_armature_matrices[bone.parent.name] @ rest_local_matrices[bone.name]
                    )
                else:
                    solved_armature_matrices[bone.name] = bone.matrix_local.copy()
                continue

            source_world_matrix = frame_source_matrices[source_name]
            source_world_rot = source_world_matrix.to_3x3().normalized()
            target_world_rot = source_world_rot @ bone_rotation_offsets[bone.name]
            target_arm_rot = (armature_rot_inv @ target_world_rot).normalized()

            if bone.parent is not None:
                parent_pose_arm = solved_armature_matrices[bone.parent.name]
                expected_in_arm = parent_pose_arm @ rest_local_matrices[bone.name]
                desired_head_arm = expected_in_arm.translation.copy()
            else:
                expected_in_arm = bone.matrix_local.copy()
                desired_head_arm = bone.matrix_local.translation.copy()

            if retarget_hips_location and bone.name == 'Hips' and target_hips_rest_pos is not None and ref_hips_rest_pos is not None:
                source_hips_world_pos = source_world_matrix.translation.copy()
                if strip_horizontal_root_motion and anchor_hips_xy is not None:
                    source_hips_world_pos.x = anchor_hips_xy.x
                    source_hips_world_pos.y = anchor_hips_xy.y
                hips_delta_world = (source_hips_world_pos - ref_hips_rest_pos) * hips_height_scale
                desired_head_arm = armature_world_inv @ (target_hips_rest_pos + hips_delta_world)

            target_pose_arm = target_arm_rot.to_4x4()
            target_pose_arm.translation = desired_head_arm
            solved_armature_matrices[bone.name] = target_pose_arm

            # 反解 PoseBone.matrix_basis：expected_in_arm @ matrix_basis = target_pose_arm
            basis_matrix = expected_in_arm.inverted() @ target_pose_arm
            quat = basis_matrix.to_quaternion().normalized()
            prev_quat = previous_quaternions.get(bone.name)
            if prev_quat is not None and prev_quat.dot(quat) < 0.0:
                quat = -quat
            previous_quaternions[bone.name] = quat.copy()

            pose_bone.rotation_quaternion = quat
            pose_bone.keyframe_insert(data_path='rotation_quaternion', frame=target_frame)
            if retarget_hips_location and bone.name == 'Hips':
                pose_bone.location = basis_matrix.to_translation()
                pose_bone.keyframe_insert(data_path='location', frame=target_frame)

    target_armature.animation_data.action = None
    for pose_bone in target_armature.pose.bones:
        pose_bone.location = (0.0, 0.0, 0.0)
        pose_bone.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)

    for imported_object in imported_objects:
        bpy.data.objects.remove(imported_object, do_unlink=True)
    for imported_action in imported_actions:
        if imported_action != baked_action and imported_action.users == 0:
            bpy.data.actions.remove(imported_action)

    return baked_action, 0, frame_count - 1


def export_skinned_character(
    source_fbx_path,
    output_glb_path,
    mesh_name='',
    mesh_names=None,
    merge_meshes=False,
    animation_clips=None,
    retarget_hips_location=True,
    reference_tpose_fbx_path='',
    automatic_bone_orientation=None,
    material_name='Mat_SharedAtlas',
    roughness=0.78,
    metallic=0.08,
):
    """导出蒙皮角色/机甲 GLB（支持单网格或模块化子网格集合筛选、合批单 SkinnedMesh 与动作重定向烘焙）。"""
    os.makedirs(os.path.dirname(os.path.abspath(output_glb_path)), exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.scene.render.fps = 30
    bpy.context.scene.render.fps_base = 1.0
    bpy.context.scene.frame_start = 0

    use_tpose_retarget = bool(reference_tpose_fbx_path)
    use_auto_orient = (not use_tpose_retarget) if automatic_bone_orientation is None else bool(automatic_bone_orientation)
    bpy.ops.import_scene.fbx(filepath=source_fbx_path, automatic_bone_orientation=use_auto_orient)

    armature = next((obj for obj in bpy.data.objects if obj.type == 'ARMATURE'), None)
    if armature is None:
        raise RuntimeError(f'源 FBX 中未找到骨架：{source_fbx_path}')

    if mesh_names:
        requested_names = [str(name).strip() for name in mesh_names if str(name).strip()]
        selected_meshes = []
        missing_names = []
        for requested_name in requested_names:
            found_mesh = bpy.data.objects.get(requested_name)
            if found_mesh is None or found_mesh.type != 'MESH':
                missing_names.append(requested_name)
            else:
                selected_meshes.append(found_mesh)
        if missing_names:
            raise RuntimeError(f'源 FBX 中未找到指定模块化网格 {missing_names}：{source_fbx_path}')
        if not selected_meshes:
            raise RuntimeError(f'meshNames 筛选结果为空：{source_fbx_path}')
    elif mesh_name:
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

    # 清除源 FBX 自带的无用 Take 001 动作，避免污染导出 NLA
    if armature.animation_data is not None:
        armature.animation_data_clear()
    for stale_action in list(bpy.data.actions):
        if stale_action.users == 0:
            bpy.data.actions.remove(stale_action)

    shared_material = create_placeholder_material(material_name, roughness, metallic)
    for mesh_object in selected_meshes:
        mesh_object.data.materials.clear()
        mesh_object.data.materials.append(shared_material)

    # 模块化蒙皮机甲/角色合批：先统一主 UV 通道名并剥离多余空 UV 槽，再合并为单 DrawCall SkinnedMesh
    if merge_meshes and len(selected_meshes) > 1:
        for mesh_object in selected_meshes:
            uv_layers = mesh_object.data.uv_layers
            while len(uv_layers) > 1:
                uv_layers.remove(uv_layers[-1])
            if len(uv_layers) == 1:
                uv_layers[0].name = 'UVMap'

        bpy.ops.object.select_all(action='DESELECT')
        for mesh_object in selected_meshes:
            mesh_object.select_set(True)
        bpy.context.view_layer.objects.active = selected_meshes[0]
        bpy.ops.object.join()
        merged_mesh = bpy.context.view_layer.objects.active
        merged_mesh.name = os.path.splitext(os.path.basename(output_glb_path))[0]
        selected_meshes = [merged_mesh]

        if len(merged_mesh.vertex_groups) > 0:
            try:
                bpy.ops.object.vertex_group_limit_total(group_select_mode='ALL', limit=4)
                bpy.ops.object.vertex_group_normalize_all(group_select_mode='ALL', lock_active=False)
            except RuntimeError:
                pass

    has_animations = bool(animation_clips)
    if has_animations:
        armature.animation_data_create()
        tpose_reference_cache = {}

        def get_or_build_tpose_reference(ref_path, bone_map_spec):
            if not ref_path:
                return None
            cache_key = (ref_path, str(bone_map_spec or ''))
            if cache_key not in tpose_reference_cache:
                tpose_reference_cache[cache_key] = precompute_tpose_retarget_reference(
                    armature,
                    ref_path,
                    bone_name_map=resolve_bone_name_map(bone_map_spec),
                )
            return tpose_reference_cache[cache_key]

        baked_tracks = []
        for clip_entry in animation_clips:
            clip_ref_tpose = clip_entry.get('referenceTposeFbx') or reference_tpose_fbx_path
            clip_bone_map = clip_entry.get('boneNameMap')
            clip_retarget_hips = clip_entry.get('retargetHipsLocation', retarget_hips_location)
            clip_strip_horizontal = bool(clip_entry.get('stripHorizontalRootMotion', False))
            clip_tpose_reference = get_or_build_tpose_reference(clip_ref_tpose, clip_bone_map)
            if clip_tpose_reference is not None:
                baked_action, frame_start, frame_end = retarget_animation_clip_with_tpose_reference(
                    armature,
                    clip_entry['name'],
                    clip_entry['fbxPath'],
                    clip_tpose_reference,
                    retarget_hips_location=clip_retarget_hips,
                    strip_horizontal_root_motion=clip_strip_horizontal,
                )
            else:
                baked_action, frame_start = retarget_animation_clip(
                    armature,
                    clip_entry['name'],
                    clip_entry['fbxPath'],
                    retarget_hips_location=clip_retarget_hips,
                )
                frame_end = int(round(baked_action.frame_range[1]))
            baked_tracks.append((clip_entry['name'], baked_action, frame_start, frame_end))

        # 全部烘焙完毕后再挂载 NLA 轨道，避免前一条轨道污染后续视觉烘焙
        for clip_name, baked_action, frame_start, frame_end in baked_tracks:
            track = armature.animation_data.nla_tracks.new()
            track.name = clip_name
            strip = track.strips.new(clip_name, frame_start, baked_action)
            strip.name = clip_name
            strip.action_frame_start = frame_start
            strip.action_frame_end = max(frame_start + 1, frame_end)
            strip.frame_start = frame_start
            strip.frame_end = max(frame_start + 1, frame_end)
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

    geometry_metrics = collect_mesh_geometry_metrics(selected_meshes)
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
    byte_size = os.path.getsize(output_glb_path)
    dimensions = tuple(round(axis, 2) for axis in geometry_metrics['dimensions'])
    print(
        f'CHAR  {os.path.basename(output_glb_path):28s} {byte_size:8d} bytes  '
        f'tris={geometry_metrics["triangleCount"]}  dims={dimensions}'
    )
    return {
        **geometry_metrics,
        'byteSize': byte_size,
    }


def export_static_mesh_asset(
    source_fbx_path,
    output_glb_path,
    merge_parts=False,
    exclude_mesh_substrings=None,
    material_name='Mat_SharedAtlas',
    roughness=0.78,
    metallic=0.08,
):
    """导出静态道具、建筑或武器 GLB（支持剔除封门/藤蔓子网格，merge_parts=True 时合并子网格以便单 DrawCall 实例化渲染）。"""
    os.makedirs(os.path.dirname(os.path.abspath(output_glb_path)), exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=source_fbx_path)

    excluded_tokens = [str(token).lower() for token in (exclude_mesh_substrings or []) if str(token).strip()]
    if excluded_tokens:
        for obj in list(bpy.data.objects):
            if obj.type == 'MESH' and any(token in obj.name.lower() for token in excluded_tokens):
                bpy.data.objects.remove(obj, do_unlink=True)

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

    geometry_metrics = collect_mesh_geometry_metrics(mesh_objects)
    bpy.ops.export_scene.gltf(
        filepath=output_glb_path,
        export_format='GLB',
        export_materials='EXPORT',
        export_yup=True,
    )
    byte_size = os.path.getsize(output_glb_path)
    dimensions = tuple(round(axis, 2) for axis in geometry_metrics['dimensions'])
    print(
        f'PROP  {os.path.basename(output_glb_path):28s} {byte_size:8d} bytes  '
        f'meshes={geometry_metrics["meshCount"]}  tris={geometry_metrics["triangleCount"]}  dims={dimensions}'
    )
    return {
        **geometry_metrics,
        'byteSize': byte_size,
    }


def resolve_shared_entry_source_path(project_root, shared_root, raw_source_path, pack_name=''):
    """解析源文件路径：公共库模式下优先查 <sharedRoot>/raw/<pack>/<basename>，回退至 projectRoot 相对路径。"""
    if os.path.isabs(raw_source_path):
        return raw_source_path
    if shared_root and pack_name:
        shared_candidate = os.path.normpath(os.path.join(shared_root, 'raw', pack_name, raw_source_path))
        if os.path.isfile(shared_candidate):
            return shared_candidate
        shared_basename_candidate = os.path.normpath(
            os.path.join(shared_root, 'raw', pack_name, os.path.basename(raw_source_path))
        )
        if os.path.isfile(shared_basename_candidate):
            return shared_basename_candidate
    if shared_root:
        direct_shared_candidate = os.path.normpath(os.path.join(shared_root, raw_source_path))
        if os.path.isfile(direct_shared_candidate):
            return direct_shared_candidate
    return resolve_manifest_path(project_root, raw_source_path)


def resolve_shared_entry_output_path(project_root, shared_root, entry, kind):
    """解析目标输出路径：公共库模式下缺省输出路径按规范写入 textures/<pack>/ 或 glb/<pack>/。"""
    explicit_key = 'output' if kind == 'texture' else 'outputGlb'
    if entry.get(explicit_key):
        base_directory = shared_root if (shared_root and not os.path.isabs(entry[explicit_key]) and not entry[explicit_key].startswith('..')) else project_root
        return resolve_manifest_path(base_directory, entry[explicit_key])

    if not shared_root:
        raise RuntimeError(f'{kind} 条目缺少 {explicit_key}')

    pack_name = entry.get('pack', 'general')
    if kind == 'texture':
        source_basename = os.path.basename(entry['source'])
        return os.path.normpath(os.path.join(shared_root, 'textures', pack_name, source_basename))
    if kind == 'character':
        character_name = entry.get('name') or os.path.splitext(os.path.basename(entry['sourceFbx']))[0]
        return os.path.normpath(os.path.join(shared_root, 'glb', 'characters', f'{character_name}.glb'))
    asset_stem = entry.get('name') or os.path.splitext(os.path.basename(entry['sourceFbx']))[0]
    return os.path.normpath(os.path.join(shared_root, 'glb', pack_name, f'{asset_stem}.glb'))


def execute_manifest_export(
    manifest_path,
    shared_root_override='',
    skip_existing=False,
    force=False,
    report_json_path='',
):
    """按 JSON 清单执行贴图拷贝、蒙皮角色导出与静态道具/武器导出，并可选产出统计报告。"""
    absolute_manifest_path = os.path.abspath(manifest_path)
    with open(absolute_manifest_path, 'r', encoding='utf-8') as manifest_file:
        manifest = json.load(manifest_file)

    project_root = resolve_manifest_path(
        os.path.dirname(absolute_manifest_path),
        manifest.get('projectRoot', '..'),
    )
    resolved_shared_root = ''
    if shared_root_override:
        resolved_shared_root = os.path.abspath(shared_root_override)
    elif manifest.get('sharedRoot'):
        resolved_shared_root = resolve_manifest_path(project_root, manifest['sharedRoot'])

    effective_skip_existing = (skip_existing or bool(resolved_shared_root)) and (not force)
    default_material_name = manifest.get('materialName', 'Mat_SharedAtlas')
    default_roughness = float(manifest.get('roughness', 0.78))
    default_metallic = float(manifest.get('metallic', 0.08))

    export_report = {
        'textures': [],
        'characters': [],
        'staticAssets': [],
    }

    for texture_entry in manifest.get('textures', []):
        pack_name = texture_entry.get('pack', '')
        source_path = resolve_shared_entry_source_path(project_root, resolved_shared_root, texture_entry['source'], pack_name)
        output_path = resolve_shared_entry_output_path(project_root, resolved_shared_root, texture_entry, 'texture')
        if effective_skip_existing and os.path.isfile(output_path) and os.path.getsize(output_path) > 0:
            byte_size = os.path.getsize(output_path)
            print(f'SKIP  {os.path.basename(output_path):28s} {byte_size:8d} bytes  (cached)')
            export_report['textures'].append({
                'id': texture_entry.get('id', ''),
                'pack': pack_name,
                'sourcePath': source_path,
                'outputPath': output_path,
                'byteSize': byte_size,
                'skipped': True,
            })
            continue

        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        shutil.copy2(source_path, output_path)
        byte_size = os.path.getsize(output_path)
        print(f'TEX   {os.path.basename(output_path):28s} {byte_size:8d} bytes')
        export_report['textures'].append({
            'id': texture_entry.get('id', ''),
            'pack': pack_name,
            'sourcePath': source_path,
            'outputPath': output_path,
            'byteSize': byte_size,
            'skipped': False,
        })

    for character_entry in manifest.get('characters', []):
        pack_name = character_entry.get('pack', '')
        source_fbx = resolve_shared_entry_source_path(project_root, resolved_shared_root, character_entry['sourceFbx'], pack_name)
        output_glb = resolve_shared_entry_output_path(project_root, resolved_shared_root, character_entry, 'character')
        if effective_skip_existing and os.path.isfile(output_glb) and os.path.getsize(output_glb) > 0:
            byte_size = os.path.getsize(output_glb)
            print(f'SKIP  {os.path.basename(output_glb):28s} {byte_size:8d} bytes  (cached)')
            export_report['characters'].append({
                'id': character_entry.get('id', ''),
                'pack': pack_name,
                'sourcePath': source_fbx,
                'outputPath': output_glb,
                'byteSize': byte_size,
                'skipped': True,
            })
            continue

        resolved_clips = []
        for clip_entry in character_entry.get('animations', []):
            clip_pack = clip_entry.get('pack', pack_name)
            resolved_clip = {
                'name': clip_entry['name'],
                'fbxPath': resolve_shared_entry_source_path(project_root, resolved_shared_root, clip_entry['sourceFbx'], clip_pack),
            }
            if clip_entry.get('referenceTposeFbx'):
                resolved_clip['referenceTposeFbx'] = resolve_shared_entry_source_path(
                    project_root, resolved_shared_root, clip_entry['referenceTposeFbx'], clip_pack
                )
            if clip_entry.get('boneNameMap') is not None:
                resolved_clip['boneNameMap'] = clip_entry['boneNameMap']
            if 'retargetHipsLocation' in clip_entry:
                resolved_clip['retargetHipsLocation'] = bool(clip_entry['retargetHipsLocation'])
            if 'stripHorizontalRootMotion' in clip_entry:
                resolved_clip['stripHorizontalRootMotion'] = bool(clip_entry['stripHorizontalRootMotion'])
            resolved_clips.append(resolved_clip)
        reference_tpose_fbx = (
            resolve_shared_entry_source_path(project_root, resolved_shared_root, character_entry['referenceTposeFbx'], pack_name)
            if character_entry.get('referenceTposeFbx')
            else ''
        )
        metrics = export_skinned_character(
            source_fbx_path=source_fbx,
            output_glb_path=output_glb,
            mesh_name=character_entry.get('meshName', ''),
            mesh_names=character_entry.get('meshNames'),
            merge_meshes=bool(character_entry.get('mergeMeshes', False)),
            animation_clips=resolved_clips,
            retarget_hips_location=character_entry.get('retargetHipsLocation', True),
            reference_tpose_fbx_path=reference_tpose_fbx,
            automatic_bone_orientation=character_entry.get('automaticBoneOrientation'),
            material_name=character_entry.get('materialName', default_material_name),
            roughness=float(character_entry.get('roughness', default_roughness)),
            metallic=float(character_entry.get('metallic', default_metallic)),
        )
        export_report['characters'].append({
            'id': character_entry.get('id', ''),
            'pack': pack_name,
            'sourcePath': source_fbx,
            'outputPath': output_glb,
            'animations': [clip['name'] for clip in resolved_clips],
            'skipped': False,
            **metrics,
        })

    for static_entry in manifest.get('staticAssets', []):
        pack_name = static_entry.get('pack', '')
        source_fbx = resolve_shared_entry_source_path(project_root, resolved_shared_root, static_entry['sourceFbx'], pack_name)
        output_glb = resolve_shared_entry_output_path(project_root, resolved_shared_root, static_entry, 'static')
        if effective_skip_existing and os.path.isfile(output_glb) and os.path.getsize(output_glb) > 0:
            byte_size = os.path.getsize(output_glb)
            print(f'SKIP  {os.path.basename(output_glb):28s} {byte_size:8d} bytes  (cached)')
            export_report['staticAssets'].append({
                'id': static_entry.get('id', ''),
                'pack': pack_name,
                'sourcePath': source_fbx,
                'outputPath': output_glb,
                'byteSize': byte_size,
                'skipped': True,
            })
            continue

        metrics = export_static_mesh_asset(
            source_fbx_path=source_fbx,
            output_glb_path=output_glb,
            merge_parts=bool(static_entry.get('mergeParts', False)),
            exclude_mesh_substrings=static_entry.get('excludeMeshSubstrings'),
            material_name=static_entry.get('materialName', default_material_name),
            roughness=float(static_entry.get('roughness', default_roughness)),
            metallic=float(static_entry.get('metallic', default_metallic)),
        )
        export_report['staticAssets'].append({
            'id': static_entry.get('id', ''),
            'pack': pack_name,
            'sourcePath': source_fbx,
            'outputPath': output_glb,
            'mergeParts': bool(static_entry.get('mergeParts', False)),
            'skipped': False,
            **metrics,
        })

    if report_json_path:
        absolute_report_path = os.path.abspath(report_json_path)
        os.makedirs(os.path.dirname(absolute_report_path), exist_ok=True)
        with open(absolute_report_path, 'w', encoding='utf-8') as report_file:
            json.dump(export_report, report_file, ensure_ascii=False, indent=2)

    return export_report


def main():
    arguments = parse_script_arguments()
    if arguments.manifest:
        execute_manifest_export(
            arguments.manifest,
            shared_root_override=arguments.shared_root,
            skip_existing=arguments.skip_existing,
            force=arguments.force,
            report_json_path=arguments.report_json,
        )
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
