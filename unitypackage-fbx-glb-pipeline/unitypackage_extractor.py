#!/usr/bin/env python3
"""
Unity .unitypackage 通用解包工具（零第三方依赖，仅使用 Python 标准库）。

支持三种用法：
1. 列出资源包内的目标后缀文件：
   python unitypackage_extractor.py --package path/to/pack.unitypackage --list --filter .fbx
2. 按文件名清单精准提取资源：
   python unitypackage_extractor.py --package path/to/pack.unitypackage --output tmp/extract --files Characters.fbx SM_Wep_Pistol_01.fbx
3. 按 JSON 清单（manifest.json 的 packages 字段）批量提取多个资源包：
   python unitypackage_extractor.py --manifest tools/synty-assets.manifest.json
"""

import argparse
import json
import os
import sys
import tarfile


def scan_unitypackage_entries(package_path):
    """扫描 .unitypackage 内全部 GUID 与原始相对路径映射。"""
    guid_to_pathname = {}
    with tarfile.open(package_path, 'r:gz') as archive:
        for member in archive.getmembers():
            path_segments = member.name.split('/')
            if len(path_segments) == 2 and path_segments[1] == 'pathname':
                extracted_stream = archive.extractfile(member)
                if extracted_stream is None:
                    continue
                raw_text = extracted_stream.read().decode('utf-8', errors='ignore').strip()
                if not raw_text:
                    continue
                first_line = raw_text.splitlines()[0].strip()
                guid_to_pathname[path_segments[0]] = first_line
    return guid_to_pathname


def extract_files_from_unitypackage(package_path, output_directory, requested_basenames):
    """从 .unitypackage 按文件名（basename）精准提取资产至目标目录。"""
    os.makedirs(output_directory, exist_ok=True)
    requested_set = set(requested_basenames)
    guid_to_basename = {}

    with tarfile.open(package_path, 'r:gz') as archive:
        members = archive.getmembers()
        for member in members:
            path_segments = member.name.split('/')
            if len(path_segments) == 2 and path_segments[1] == 'pathname':
                extracted_stream = archive.extractfile(member)
                if extracted_stream is None:
                    continue
                raw_text = extracted_stream.read().decode('utf-8', errors='ignore').strip()
                if not raw_text:
                    continue
                pathname = raw_text.splitlines()[0].strip()
                basename = os.path.basename(pathname)
                if basename in requested_set:
                    guid_to_basename[path_segments[0]] = basename

        extracted_names = []
        for member in members:
            path_segments = member.name.split('/')
            if len(path_segments) == 2 and path_segments[1] == 'asset' and path_segments[0] in guid_to_basename:
                basename = guid_to_basename[path_segments[0]]
                asset_stream = archive.extractfile(member)
                if asset_stream is None:
                    continue
                destination_path = os.path.join(output_directory, basename)
                with open(destination_path, 'wb') as output_file:
                    output_file.write(asset_stream.read())
                extracted_names.append(basename)

    missing_names = sorted(requested_set - set(extracted_names))
    return sorted(extracted_names), missing_names


def resolve_manifest_path(base_directory, raw_path):
    """解析清单路径：绝对路径原样保留，相对路径相对清单基准目录解析。"""
    if os.path.isabs(raw_path):
        return raw_path
    return os.path.normpath(os.path.join(base_directory, raw_path))


def run_manifest_extraction(manifest_path):
    """根据统一资产清单批量解包 packages 字段列出的全部 .unitypackage。"""
    absolute_manifest_path = os.path.abspath(manifest_path)
    with open(absolute_manifest_path, 'r', encoding='utf-8') as manifest_file:
        manifest = json.load(manifest_file)

    project_root = resolve_manifest_path(
        os.path.dirname(absolute_manifest_path),
        manifest.get('projectRoot', '..'),
    )
    packages = manifest.get('packages', [])
    if not packages:
        print('清单中未配置 packages 字段，跳过解包。')
        return 0

    has_missing = False
    for package_entry in packages:
        package_path = resolve_manifest_path(project_root, package_entry['packagePath'])
        output_directory = resolve_manifest_path(project_root, package_entry['extractDirectory'])
        requested_files = package_entry.get('files', [])
        extracted_names, missing_names = extract_files_from_unitypackage(
            package_path,
            output_directory,
            requested_files,
        )
        print(f'[解包完成] {os.path.basename(package_path)} -> {output_directory} ({len(extracted_names)} 个文件)')
        if missing_names:
            has_missing = True
            print(f'[缺少文件] {missing_names}', file=sys.stderr)

    return 1 if has_missing else 0


def main():
    parser = argparse.ArgumentParser(description='Unity .unitypackage 通用解包工具')
    parser.add_argument('--manifest', help='资产清单 JSON 路径（执行 packages 批量解包）')
    parser.add_argument('--package', help='单个 .unitypackage 文件路径')
    parser.add_argument('--list', action='store_true', help='列出包内资产路径')
    parser.add_argument('--filter', default='', help='与 --list 配合使用的子串过滤（忽略大小写）')
    parser.add_argument('--output', help='解包输出目录')
    parser.add_argument('--files', nargs='+', help='要提取的文件名列表（basename）')
    arguments = parser.parse_args()

    if arguments.manifest:
        sys.exit(run_manifest_extraction(arguments.manifest))

    if not arguments.package:
        parser.error('必须提供 --manifest 或 --package 参数。')

    if arguments.list:
        entries = scan_unitypackage_entries(arguments.package)
        filter_keyword = arguments.filter.lower()
        for pathname in sorted(entries.values()):
            if not filter_keyword or filter_keyword in pathname.lower():
                print(pathname)
        return

    if not arguments.output or not arguments.files:
        parser.error('提取模式必须同时提供 --output 与 --files 参数。')

    extracted_names, missing_names = extract_files_from_unitypackage(
        arguments.package,
        arguments.output,
        arguments.files,
    )
    print(f'已提取 {len(extracted_names)} 个文件：{extracted_names}')
    if missing_names:
        print(f'未在包中找到以下文件：{missing_names}', file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
