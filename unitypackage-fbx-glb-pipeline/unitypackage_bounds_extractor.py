#!/usr/bin/env python3
"""
Unity .unitypackage 边界与碰撞元数据提取器（零第三方依赖，仅使用 Python 标准库）。

核心职责（决策 #95 · SPEC-ENG-ROBUSTNESS-001）：
1. 直接解析 .unitypackage (tar.gz) 内的 .prefab Unity YAML（兼容旧版二进制 prefab 安全降级标记），
   提取 BoxCollider (m_Center/m_Size)、MeshCollider、Transform 及 GUID -> .fbx 映射；
2. 二进制直读导出 .glb (glTF 2.0) 精确顶点 AABB（min/max/size/pivotOffset/minY/面数/材质数）；
3. 合并输出零盘符相对路径边界索引 JSON（含推荐拼装模数 snapGrid 与语义分类 category）。
"""

import argparse
import json
import math
import os
import re
import struct
import tarfile

GLB_MAGIC, CHUNK_JSON, CHUNK_BIN = 0x46546C67, 0x4E4F534A, 0x004E4942
DOC_HEADER_RE = re.compile(r'^--- !u!(\d+) &(-?\d+)', re.MULTILINE)
VEC3_RE = re.compile(r'\{x:\s*([-+0-9.eE]+),\s*y:\s*([-+0-9.eE]+),\s*z:\s*([-+0-9.eE]+)\}')
VEC4_RE = re.compile(r'\{x:\s*([-+0-9.eE]+),\s*y:\s*([-+0-9.eE]+),\s*z:\s*([-+0-9.eE]+),\s*w:\s*([-+0-9.eE]+)\}')
GUID_RE = re.compile(r'guid:\s*([0-9a-fA-F]{32})')
FILE_ID_RE = re.compile(r'fileID:\s*(-?\d+)')
SNAP_GRID_CANDIDATES = (0.5, 1.0, 2.0, 2.5, 4.0, 5.0, 8.0, 10.0)


def _round4(value):
    return round(float(value), 4)


def _parse_vec(block_text, field_name, expect_w=False):
    default_vec = [0.0, 0.0, 0.0, 1.0] if expect_w else [0.0, 0.0, 0.0]
    match = re.search(rf'^\s*{re.escape(field_name)}:\s*(\{{[^\n]+\}})', block_text, re.MULTILINE)
    vec_match = (VEC4_RE if expect_w else VEC3_RE).search(match.group(1)) if match else None
    return [_round4(v) for v in vec_match.groups()] if vec_match else default_vec


def _parse_ref_file_id(block_text, field_name):
    match = re.search(rf'^\s*{re.escape(field_name)}:\s*(\{{[^\n]+\}})', block_text, re.MULTILINE)
    fid = FILE_ID_RE.search(match.group(1)) if match else None
    return int(fid.group(1)) if fid else None


def _parse_int_flag(block_text, field_name, default_value=0):
    match = re.search(rf'^\s*{re.escape(field_name)}:\s*(-?\d+)', block_text, re.MULTILINE)
    return int(match.group(1)) if match else default_value


def parse_unity_prefab_bytes(raw_bytes, guid_to_pathname=None):
    """解析单个 .prefab 字节流：支持标准 Unity YAML，安全降级识别旧版 Unity 二进制 prefab。"""
    guid_map = guid_to_pathname or {}
    if not (raw_bytes.lstrip().startswith(b'%YAML') or (b'--- !u!' in raw_bytes[:512])):
        return {'prefabFormat': 'unity-binary', 'transforms': [], 'boxColliders': [], 'meshColliders': [], 'meshRefs': []}

    yaml_text = raw_bytes.decode('utf-8', errors='replace')
    headers = list(DOC_HEADER_RE.finditer(yaml_text))
    transforms, box_colliders, mesh_colliders, mesh_refs, seen_guids = [], [], [], [], set()
    for index, header in enumerate(headers):
        class_id, file_id = int(header.group(1)), int(header.group(2))
        block = yaml_text[header.end():headers[index + 1].start() if index + 1 < len(headers) else len(yaml_text)]
        if class_id == 4:
            transforms.append({
                'fileId': file_id, 'gameObjectId': _parse_ref_file_id(block, 'm_GameObject'),
                'fatherId': _parse_ref_file_id(block, 'm_Father') or 0,
                'localPosition': _parse_vec(block, 'm_LocalPosition'),
                'localRotation': _parse_vec(block, 'm_LocalRotation', expect_w=True),
                'localScale': _parse_vec(block, 'm_LocalScale') if 'm_LocalScale:' in block else [1.0, 1.0, 1.0],
            })
        elif class_id == 65:
            box_colliders.append({
                'fileId': file_id, 'gameObjectId': _parse_ref_file_id(block, 'm_GameObject'),
                'center': _parse_vec(block, 'm_Center'), 'size': _parse_vec(block, 'm_Size'),
                'isTrigger': bool(_parse_int_flag(block, 'm_IsTrigger', 0)),
            })
        elif class_id in (64, 33):
            mesh_line = re.search(r'^\s*m_Mesh:\s*([^\n]+)', block, re.MULTILINE)
            gm = GUID_RE.search(mesh_line.group(1)) if mesh_line else None
            mesh_guid = gm.group(1).lower() if gm else None
            if class_id == 64:
                mesh_colliders.append({
                    'fileId': file_id, 'gameObjectId': _parse_ref_file_id(block, 'm_GameObject'),
                    'convex': bool(_parse_int_flag(block, 'm_Convex', 0)),
                    'meshGuid': mesh_guid, 'meshAssetPath': guid_map.get(mesh_guid, '') if mesh_guid else '',
                })
            elif mesh_guid and mesh_guid not in seen_guids:
                seen_guids.add(mesh_guid)
                mesh_refs.append({'guid': mesh_guid, 'assetPath': guid_map.get(mesh_guid, '')})
    return {'prefabFormat': 'unity-yaml', 'transforms': transforms, 'boxColliders': box_colliders, 'meshColliders': mesh_colliders, 'meshRefs': mesh_refs}


def scan_unitypackage_prefab_bounds(package_path, requested_stems=None):
    """扫描 .unitypackage 内全部匹配 .prefab 的 Collider/Transform/FBX-GUID 元数据。"""
    stem_filter = {s.lower() for s in requested_stems} if requested_stems else None
    guid_to_pathname, asset_members = {}, {}
    with tarfile.open(package_path, 'r:gz') as archive:
        for member in archive.getmembers():
            parts = member.name.split('/')
            if len(parts) != 2:
                continue
            guid_low = parts[0].lower()
            if parts[1] == 'pathname':
                stream = archive.extractfile(member)
                text = stream.read().decode('utf-8', errors='ignore').strip() if stream else ''
                if text:
                    guid_to_pathname[guid_low] = text.splitlines()[0].strip()
            elif parts[1] == 'asset':
                asset_members[guid_low] = member

        fbx_by_stem = {
            os.path.splitext(os.path.basename(p))[0].lower(): {'guid': g, 'assetPath': p}
            for g, p in guid_to_pathname.items() if p.lower().endswith('.fbx')
        }
        prefab_records = {}
        for guid_low, pathname in guid_to_pathname.items():
            if not pathname.lower().endswith('.prefab'):
                continue
            stem = os.path.splitext(os.path.basename(pathname))[0]
            stem_low = stem.lower()
            if stem_filter is not None and stem_low not in stem_filter:
                continue
            member = asset_members.get(guid_low)
            stream = archive.extractfile(member) if member is not None else None
            if stream is None:
                continue
            parsed = parse_unity_prefab_bytes(stream.read(), guid_to_pathname)
            if not parsed['meshRefs'] and stem_low in fbx_by_stem:
                parsed['meshRefs'].append(fbx_by_stem[stem_low])
            prefab_records[stem_low] = {
                'prefabName': stem, 'prefabGuid': guid_low, 'prefabAssetPath': pathname, **parsed,
            }
    return prefab_records


def _compose_trs_mat4(translation, rotation, scale):
    qx, qy, qz, qw = rotation
    sx, sy, sz = scale
    x2, y2, z2 = qx + qx, qy + qy, qz + qz
    xx, xy, xz, yy, yz, zz = qx * x2, qx * y2, qx * z2, qy * y2, qy * z2, qz * z2
    wx, wy, wz = qw * x2, qw * y2, qw * z2
    return [
        (1.0 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0.0,
        (xy - wz) * sy, (1.0 - (xx + zz)) * sy, (yz + wx) * sy, 0.0,
        (xz + wy) * sz, (yz - wx) * sz, (1.0 - (xx + yy)) * sz, 0.0,
        translation[0], translation[1], translation[2], 1.0,
    ]


def _mat4_mul(mat_a, mat_b):
    return [sum(mat_a[k * 4 + row] * mat_b[col * 4 + k] for k in range(4)) for col in range(4) for row in range(4)]


def read_glb_exact_aabb(glb_path):
    """零依赖直读 GLB 2.0 二进制顶点缓冲，返回世界空间精确 AABB 与几何统计。"""
    with open(glb_path, 'rb') as fp:
        raw = fp.read()
    if len(raw) < 20 or struct.unpack_from('<II', raw, 0) != (GLB_MAGIC, 2):
        raise ValueError(f'非法 GLB 2.0 文件: {glb_path}')

    offset, gltf_json, bin_chunk = 12, None, b''
    while offset + 8 <= len(raw):
        chunk_len, chunk_type = struct.unpack_from('<II', raw, offset)
        chunk_data = raw[offset + 8:offset + 8 + chunk_len]
        if chunk_type == CHUNK_JSON:
            gltf_json = json.loads(chunk_data.decode('utf-8'))
        elif chunk_type == CHUNK_BIN:
            bin_chunk = chunk_data
        offset += 8 + chunk_len
    if gltf_json is None:
        raise ValueError(f'GLB 缺少 JSON chunk: {glb_path}')

    nodes, meshes = gltf_json.get('nodes', []), gltf_json.get('meshes', [])
    accessors, buffer_views = gltf_json.get('accessors', []), gltf_json.get('bufferViews', [])
    parent_map = {c: idx for idx, n in enumerate(nodes) for c in n.get('children', [])}
    world_mats = {}

    def get_world_mat(node_idx):
        if node_idx in world_mats:
            return world_mats[node_idx]
        node = nodes[node_idx]
        local_m = [float(v) for v in node['matrix']] if 'matrix' in node else _compose_trs_mat4(
            node.get('translation', [0.0, 0.0, 0.0]),
            node.get('rotation', [0.0, 0.0, 0.0, 1.0]),
            node.get('scale', [1.0, 1.0, 1.0]),
        )
        parent_idx = parent_map.get(node_idx)
        mat = _mat4_mul(get_world_mat(parent_idx), local_m) if parent_idx is not None else local_m
        world_mats[node_idx] = mat
        return mat

    min_v, max_v, tri_count, vert_count = [math.inf] * 3, [-math.inf] * 3, 0, 0
    for node_idx, node in enumerate(nodes):
        if 'mesh' not in node:
            continue
        wm = get_world_mat(node_idx)
        for prim in meshes[node['mesh']].get('primitives', []):
            pos_idx = prim.get('attributes', {}).get('POSITION')
            if pos_idx is None:
                continue
            acc = accessors[pos_idx]
            count = int(acc['count'])
            vert_count += count
            tri_count += (int(accessors[prim['indices']]['count']) // 3) if 'indices' in prim else (count // 3)
            bv = buffer_views[acc['bufferView']]
            stride, base = int(bv.get('byteStride', 12)), int(bv.get('byteOffset', 0)) + int(acc.get('byteOffset', 0))
            for vi in range(count):
                px, py, pz = struct.unpack_from('<fff', bin_chunk, base + vi * stride)
                wx = wm[0] * px + wm[4] * py + wm[8] * pz + wm[12]
                wy = wm[1] * px + wm[5] * py + wm[9] * pz + wm[13]
                wz = wm[2] * px + wm[6] * py + wm[10] * pz + wm[14]
                min_v[0], max_v[0] = min(min_v[0], wx), max(max_v[0], wx)
                min_v[1], max_v[1] = min(min_v[1], wy), max(max_v[1], wy)
                min_v[2], max_v[2] = min(min_v[2], wz), max(max_v[2], wz)

    if not math.isfinite(min_v[0]):
        min_v, max_v = [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]
    size_whd = [_round4(max_v[i] - min_v[i]) for i in range(3)]
    ext_uris = sum(1 for item in gltf_json.get('images', []) + gltf_json.get('buffers', []) if item.get('uri'))
    return {
        'min': [_round4(v) for v in min_v], 'max': [_round4(v) for v in max_v], 'size': size_whd,
        'pivotOffset': [_round4((min_v[i] + max_v[i]) * 0.5) for i in range(3)], 'minY': _round4(min_v[1]),
        'triangleCount': tri_count, 'vertexCount': vert_count,
        'materialCount': len(gltf_json.get('materials', [])), 'externalUriCount': ext_uris, 'byteSize': len(raw),
    }


def infer_category_and_snap_grid(asset_name, size_whd, pack_name=''):
    """依据资产名与包围盒推算模块化语义分类及推荐拼装模数 snapGrid（米）。"""
    CATEGORY_RULES = (
        ('gate', ('gate', 'door_bars', 'caution_door', 'metal_door', 'door_barricaded', 'door_frame')),
        ('roof', ('roof', 'ceiling')),
        ('underground', ('sewer', 'grate', 'basement', 'archway', 'pillar', 'stairs')),
        ('cliff', ('cliff', 'rock_wall', 'mountain', 'cave')),
        ('nature', ('tree', 'bush', 'grass', 'rock', 'boulder', 'mound', 'stump', 'log')),
        ('building', ('house', 'tent', 'shack', 'bunker_concrete_floor', 'tile_simple')),
        ('wall', ('wall', 'fence', 'sandbag')),
    )
    low, pack_low = asset_name.lower(), pack_name.lower()
    category = next((cat for cat, kws in CATEGORY_RULES if any(k in low for k in kws)), None)
    if category is None:
        category = 'underground' if pack_low == 'dungeons' else ('nature' if pack_low == 'nature' else 'prop')
    footprint = max(float(size_whd[0]), float(size_whd[2]))
    return category, (min(SNAP_GRID_CANDIDATES, key=lambda g: abs(g - footprint)) if footprint > 0.05 else 1.0)


def build_boundaries_index(package_specs, glb_entries, shared_root=''):
    """合并多个 .unitypackage 的 prefab YAML 元数据与实导 GLB 精确 AABB，产出 0 盘符 JSON 结构。"""
    stems_by_pack = {}
    for item in glb_entries:
        stems_by_pack.setdefault(item['pack'], set()).add(item['name'])
    prefabs_by_pack = {
        pack: scan_unitypackage_prefab_bounds(pkg_path, stems_by_pack.get(pack))
        if pkg_path and os.path.isfile(pkg_path) else {}
        for pack, pkg_path in package_specs.items()
    }
    records = []
    for item in glb_entries:
        pack_name, asset_name, glb_abs = item['pack'], item['name'], item['glbAbsPath']
        rel_path = item.get('glbRelPath') or (
            os.path.relpath(glb_abs, shared_root).replace('\\', '/') if shared_root else os.path.basename(glb_abs)
        )
        aabb = read_glb_exact_aabb(glb_abs)
        category, snap_grid = infer_category_and_snap_grid(asset_name, aabb['size'], pack_name)
        pf = prefabs_by_pack.get(pack_name, {}).get(asset_name.lower(), {})
        records.append({
            'id': f'{pack_name}/{asset_name}', 'name': asset_name, 'pack': pack_name,
            'category': category, 'snapGrid': snap_grid, 'glbPath': rel_path, 'url': f'/shared-assets/{rel_path}',
            'aabb': {'min': aabb['min'], 'max': aabb['max'], 'size': aabb['size']}, **aabb,
            'prefabFormat': pf.get('prefabFormat', 'none'), 'prefabAssetPath': pf.get('prefabAssetPath', ''),
            'unityBoxColliders': pf.get('boxColliders', []), 'unityMeshColliders': pf.get('meshColliders', []),
            'unityTransforms': pf.get('transforms', []), 'fbxRefs': pf.get('meshRefs', []),
        })
    return {
        'schemaVersion': '1.0.0',
        'generator': 'FTCommonTools/unitypackage-fbx-glb-pipeline/unitypackage_bounds_extractor.py',
        'assetCount': len(records), 'packs': sorted(stems_by_pack.keys()), 'assets': records,
    }


def main():
    parser = argparse.ArgumentParser(description='Synty .unitypackage 边界与 GLB AABB 合并提取器')
    parser.add_argument('--package-map', action='append', default=[], help='格式 pack=path/to/file.unitypackage，可重复')
    parser.add_argument('--glb-root', required=True, help='已导出 GLB 根目录（按 <pack>/<name>.glb 组织）')
    parser.add_argument('--shared-root', default='', help='SharedAssets 根目录（用于生成零盘符相对路径）')
    parser.add_argument('--output', required=True, help='输出 synty-boundaries.json 路径')
    args = parser.parse_args()

    package_specs = {}
    for mapping in args.package_map:
        if '=' not in mapping:
            raise SystemExit(f'--package-map 必须采用 pack=path 格式，收到: {mapping}')
        pack_key, pkg_path = mapping.split('=', 1)
        package_specs[pack_key.strip()] = pkg_path.strip()

    glb_entries = [
        {'pack': rel.split('/')[0] if '/' in rel else 'default', 'name': os.path.splitext(fn)[0], 'glbAbsPath': fp}
        for root, _dirs, files in os.walk(args.glb_root)
        for fn in sorted(files) if fn.lower().endswith('.glb') and not fn.lower().endswith('.lod1.glb')
        for fp in [os.path.join(root, fn)]
        for rel in [os.path.relpath(fp, args.glb_root).replace('\\', '/')]
    ]
    result = build_boundaries_index(package_specs, glb_entries, shared_root=args.shared_root)
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    serialized = json.dumps(result, indent=2, ensure_ascii=False) + '\n'
    if re.search(r'[A-Za-z]:[\\/]', serialized):
        raise SystemExit('安全红线拦截：输出 JSON 含绝对盘符！')
    with open(args.output, 'w', encoding='utf-8') as out_fp:
        out_fp.write(serialized)
    print(f'[BOUNDS_OK] assets={result["assetCount"]} packs={result["packs"]} -> {args.output}')


if __name__ == '__main__':
    main()
