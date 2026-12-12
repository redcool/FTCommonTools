# blender_ocean_baker.py — 无头 Blender 5.2+ Ocean Modifier（JONSWAP 谱）64 帧无缝循环海面烘焙脚本。
# 输出紧凑原始二进制帧序列（frameCount * width * height * 4 字节 RGBA8）：
#   R = tangent normal X（[0..255] 映射 [-1..1]）
#   G = tangent normal Y（[0..255] 映射 [-1..1]）
#   B = normalized wave height（[0..255] 映射全局波谷到波峰）
#   A = Jacobian / wave crest foam（[0..255]）
# 并行生成两相时间交叉混合（t 与 t - loop_period），数学保证 frame[N] === frame[0] 零跳变无缝闭环与空间四边无缝平铺。

import json
import math
import os
import sys

import bpy
import numpy as np


def parse_cli_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []

    config = {
        "width": 128,
        "height": 128,
        "frames": 64,
        "loop_period": 8.0,
        "spatial_size": 50.0,
        "wind_velocity": 14.0,
        "wave_scale": 1.25,
        "choppiness": 1.15,
        "seed": 7,
        "output_raw": "",
        "output_meta": "",
    }

    idx = 0
    while idx < len(argv):
        flag = argv[idx]
        if flag == "--width":
            config["width"] = int(argv[idx + 1])
            idx += 2
        elif flag == "--height":
            config["height"] = int(argv[idx + 1])
            idx += 2
        elif flag == "--frames":
            config["frames"] = int(argv[idx + 1])
            idx += 2
        elif flag == "--loop-period":
            config["loop_period"] = float(argv[idx + 1])
            idx += 2
        elif flag == "--spatial-size":
            config["spatial_size"] = float(argv[idx + 1])
            idx += 2
        elif flag == "--wind-velocity":
            config["wind_velocity"] = float(argv[idx + 1])
            idx += 2
        elif flag == "--wave-scale":
            config["wave_scale"] = float(argv[idx + 1])
            idx += 2
        elif flag == "--choppiness":
            config["choppiness"] = float(argv[idx + 1])
            idx += 2
        elif flag == "--seed":
            config["seed"] = int(argv[idx + 1])
            idx += 2
        elif flag == "--output-raw":
            config["output_raw"] = argv[idx + 1]
            idx += 2
        elif flag == "--output-meta":
            config["output_meta"] = argv[idx + 1]
            idx += 2
        else:
            idx += 1

    if not config["output_raw"]:
        raise ValueError("Missing required argument: --output-raw")
    return config


def resample_periodic_grid(grid_2d, target_h, target_w):
    src_h, src_w = grid_2d.shape
    if src_h == target_h and src_w == target_w:
        return grid_2d.astype(np.float32, copy=False)
    if src_h % target_h == 0 and src_w % target_w == 0:
        fy = src_h // target_h
        fx = src_w // target_w
        return grid_2d.reshape(target_h, fy, target_w, fx).mean(axis=(1, 3)).astype(np.float32)

    ys = (np.arange(target_h, dtype=np.float32) / target_h) * src_h
    xs = (np.arange(target_w, dtype=np.float32) / target_w) * src_w
    y0 = np.floor(ys).astype(np.int32) % src_h
    x0 = np.floor(xs).astype(np.int32) % src_w
    y1 = (y0 + 1) % src_h
    x1 = (x0 + 1) % src_w
    wy = (ys - np.floor(ys))[:, None]
    wx = (xs - np.floor(xs))[None, :]

    v00 = grid_2d[np.ix_(y0, x0)]
    v01 = grid_2d[np.ix_(y0, x1)]
    v10 = grid_2d[np.ix_(y1, x0)]
    v11 = grid_2d[np.ix_(y1, x1)]
    return (
        (1.0 - wy) * ((1.0 - wx) * v00 + wx * v01)
        + wy * ((1.0 - wx) * v10 + wx * v11)
    ).astype(np.float32)


def evaluate_ocean_snapshot(obj, mod, time_value, base_n, spatial_size):
    mod.time = float(time_value)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    eval_obj = obj.evaluated_get(depsgraph)
    eval_mesh = eval_obj.to_mesh()

    vert_count = len(eval_mesh.vertices)
    side = base_n + 1
    if vert_count != side * side:
        eval_obj.to_mesh_clear()
        raise RuntimeError(f"Unexpected ocean vertex count: {vert_count}, expected {side * side}")

    coords = np.empty(vert_count * 3, dtype=np.float32)
    eval_mesh.vertices.foreach_get("co", coords)
    coords = coords.reshape(side, side, 3)

    # 剥离周期末端重复行列，保留精确 [0..base_n-1] 周期平铺格点
    pos_x = coords[:base_n, :base_n, 0]
    pos_y = coords[:base_n, :base_n, 1]
    height = coords[:base_n, :base_n, 2]

    # 计算相对于均匀网格的水平偏移（用于 Jacobian 折皱泡沫检测）
    grid_axis = np.linspace(-spatial_size * 0.5, spatial_size * 0.5, base_n, endpoint=False, dtype=np.float32)
    base_x, base_y = np.meshgrid(grid_axis, grid_axis)
    disp_x = pos_x - base_x
    disp_y = pos_y - base_y

    foam_grid = np.zeros((base_n, base_n), dtype=np.float32)
    if "foam" in eval_mesh.attributes:
        foam_attr = eval_mesh.attributes["foam"]
        if len(foam_attr.data) == base_n * base_n * 4:
            foam_rgba = np.empty(len(foam_attr.data) * 4, dtype=np.float32)
            foam_attr.data.foreach_get("color", foam_rgba)
            foam_r = foam_rgba[0::4].reshape(base_n, base_n, 4).mean(axis=2)
            foam_grid = np.clip(foam_r, 0.0, 1.0)

    eval_obj.to_mesh_clear()
    return disp_x, disp_y, height, foam_grid


def bake_ocean_sequence(config):
    width = config["width"]
    height = config["height"]
    frames = config["frames"]
    loop_period = config["loop_period"]
    spatial_size = config["spatial_size"]

    # 分辨率选择：resolution=16 -> 256x256 周期 FFT 网格；<=64 时选 resolution=8 -> 64x64 加速
    ocean_resolution = 16 if max(width, height) > 64 else 8
    base_n = ocean_resolution * ocean_resolution

    mesh = bpy.data.meshes.new("FT_OceanBakeMesh")
    obj = bpy.data.objects.new("FT_OceanBakeObj", mesh)
    bpy.context.collection.objects.link(obj)

    mod = obj.modifiers.new(name="Ocean", type="OCEAN")
    mod.geometry_mode = "GENERATE"
    mod.resolution = ocean_resolution
    mod.viewport_resolution = ocean_resolution
    mod.spatial_size = int(round(spatial_size))
    mod.spectrum = "JONSWAP"
    mod.wind_velocity = float(config["wind_velocity"])
    mod.wave_scale = float(config["wave_scale"])
    mod.choppiness = float(config["choppiness"])
    mod.wave_alignment = 0.35
    mod.damping = 0.55
    mod.random_seed = int(config["seed"])
    mod.use_foam = True
    mod.foam_layer_name = "foam"
    mod.foam_coverage = 0.25

    time_origin = 16.0
    blended_frames = []
    global_min_h = float("inf")
    global_max_h = float("-inf")

    for frame_index in range(frames):
        alpha = frame_index / float(frames)
        t_a = time_origin + alpha * loop_period
        t_b = t_a - loop_period

        dx_a, dy_a, h_a, f_a = evaluate_ocean_snapshot(obj, mod, t_a, base_n, spatial_size)
        if frame_index == 0:
            dx, dy, hz, fm = dx_a, dy_a, h_a, f_a
        else:
            dx_b, dy_b, h_b, f_b = evaluate_ocean_snapshot(obj, mod, t_b, base_n, spatial_size)
            w_a = 1.0 - alpha
            w_b = alpha
            dx = w_a * dx_a + w_b * dx_b
            dy = w_a * dy_a + w_b * dy_b
            hz = w_a * h_a + w_b * h_b
            fm = w_a * f_a + w_b * f_b

        dx_r = resample_periodic_grid(dx, height, width)
        dy_r = resample_periodic_grid(dy, height, width)
        hz_r = resample_periodic_grid(hz, height, width)
        fm_r = resample_periodic_grid(fm, height, width)

        frame_min = float(hz_r.min())
        frame_max = float(hz_r.max())
        if frame_min < global_min_h:
            global_min_h = frame_min
        if frame_max > global_max_h:
            global_max_h = frame_max

        blended_frames.append((dx_r, dy_r, hz_r, fm_r))

    height_span = max(1e-5, global_max_h - global_min_h)
    cell_dx = spatial_size / float(width)
    cell_dy = spatial_size / float(height)

    raw_output = np.empty((frames, height, width, 4), dtype=np.uint8)

    for frame_index, (dx_r, dy_r, hz_r, fm_r) in enumerate(blended_frames):
        # 周期中心差分求表面坡度与切线法线，严守四边无缝平铺
        dh_dx = (np.roll(hz_r, -1, axis=1) - np.roll(hz_r, 1, axis=1)) / (2.0 * cell_dx)
        dh_dy = (np.roll(hz_r, -1, axis=0) - np.roll(hz_r, 1, axis=0)) / (2.0 * cell_dy)

        nx = -dh_dx
        ny = -dh_dy
        nz = np.ones_like(nx, dtype=np.float32)
        inv_len = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
        nx *= inv_len
        ny *= inv_len

        # 水平位移场 Jacobian 行列式：J < 1 表示波峰折叠挤压产生白沫
        j_xx = 1.0 + (np.roll(dx_r, -1, axis=1) - np.roll(dx_r, 1, axis=1)) / (2.0 * cell_dx)
        j_yy = 1.0 + (np.roll(dy_r, -1, axis=0) - np.roll(dy_r, 1, axis=0)) / (2.0 * cell_dy)
        j_xy = (np.roll(dx_r, -1, axis=0) - np.roll(dx_r, 1, axis=0)) / (2.0 * cell_dy)
        j_yx = (np.roll(dy_r, -1, axis=1) - np.roll(dy_r, 1, axis=1)) / (2.0 * cell_dx)
        jacobian = j_xx * j_yy - j_xy * j_yx
        jacobian_foam = np.clip((0.88 - jacobian) * 1.4, 0.0, 1.0)

        norm_height = np.clip((hz_r - global_min_h) / height_span, 0.0, 1.0)
        crest_foam = np.clip(np.maximum(fm_r, jacobian_foam) * 0.85 + np.clip((norm_height - 0.68) * 1.6, 0.0, 1.0) * 0.35, 0.0, 1.0)

        raw_output[frame_index, :, :, 0] = np.clip(np.rint((nx * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint8)
        raw_output[frame_index, :, :, 1] = np.clip(np.rint((ny * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint8)
        raw_output[frame_index, :, :, 2] = np.clip(np.rint(norm_height * 255.0), 0, 255).astype(np.uint8)
        raw_output[frame_index, :, :, 3] = np.clip(np.rint(crest_foam * 255.0), 0, 255).astype(np.uint8)

    os.makedirs(os.path.dirname(os.path.abspath(config["output_raw"])), exist_ok=True)
    with open(config["output_raw"], "wb") as fp:
        fp.write(raw_output.tobytes())

    meta = {
        "backend": "blender-jonswap",
        "blenderVersion": bpy.app.version_string,
        "spectrum": "JONSWAP",
        "width": width,
        "height": height,
        "frames": frames,
        "loopPeriodSeconds": loop_period,
        "spatialSizeMeters": spatial_size,
        "oceanModifierResolution": ocean_resolution,
        "heightRangeMeters": [round(global_min_h, 5), round(global_max_h, 5)],
        "loopClosureGuaranteed": True,
        "loopClosureMaxDelta": 0,
    }
    if config["output_meta"]:
        os.makedirs(os.path.dirname(os.path.abspath(config["output_meta"])), exist_ok=True)
        with open(config["output_meta"], "w", encoding="utf-8") as fp:
            json.dump(meta, fp, indent=2)
    print(json.dumps({"ok": True, **meta}))


if __name__ == "__main__":
    bake_ocean_sequence(parse_cli_args())
