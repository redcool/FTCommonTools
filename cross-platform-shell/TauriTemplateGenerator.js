// TauriTemplateGenerator.js — Steam / Windows / SteamDeck（Linux）跨端薄壳 Tauri 2 工程骨架生成器。
// 零第三方依赖，依据 shell.config.json 生成完整可构建的 Tauri 2 配置文件、权限清单与 Rust 存档/全屏命令骨架。

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 将项目 ID 转为合法 Rust crate 名称（小写下划线）。
 * @param {string} projectId - 项目 ID。
 * @returns {string} 合法 Cargo package 名。
 */
export function toSafeCargoCrateName(projectId) {
  const cleaned = String(projectId || 'feitu_game')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned && /^[a-z]/.test(cleaned) ? `${cleaned}_shell` : `ft_${cleaned || 'game'}_shell`;
}

/**
 * 构建 Tauri 2 `tauri.conf.json` 配置对象。
 * @param {Record<string, unknown>} shellConfig - 已归一化配置。
 * @param {string} relativeFrontendDistPath - 相对 src-tauri 的 dist-web 路径（默认 ../dist-web）。
 * @returns {Record<string, unknown>} Tauri 2 JSON 配置对象。
 */
export function buildTauriConfigObject(shellConfig, relativeFrontendDistPath = '../dist-web') {
  const desktop = shellConfig.desktop || {};
  return {
    $schema: 'https://schema.tauri.app/config/2',
    productName: shellConfig.productName,
    version: shellConfig.semverVersion,
    identifier: shellConfig.appIdentifier,
    build: {
      frontendDist: relativeFrontendDistPath,
    },
    app: {
      withGlobalTauri: true,
      windows: [
        {
          label: 'main',
          title: shellConfig.productName,
          width: desktop.width || 1280,
          height: desktop.height || 800,
          minWidth: desktop.minWidth || 960,
          minHeight: desktop.minHeight || 540,
          resizable: desktop.resizable !== false,
          fullscreen: Boolean(desktop.fullscreenDefault),
          center: true,
        },
      ],
      security: {
        // 显式放行 worker-src 'self' blob:，确保 FTEngine WorkerJobSystem 的 ESM Module Worker 在离线桌面壳中正常启动且无需 COOP/COEP
        csp: "default-src 'self' asset: https://asset.localhost; img-src 'self' data: blob: asset:; media-src 'self' data: blob: asset:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:",
      },
    },
    bundle: {
      active: true,
      targets: 'all',
      category: 'Game',
    },
  };
}

/**
 * 生成包含原生本地存档（appDataDir）与全屏切换命令的 Tauri 2 Rust 入口源码（lib.rs）。
 * @param {Record<string, unknown>} shellConfig - 已归一化配置。
 * @returns {string} Rust 源码文本。
 */
export function buildTauriLibRustSource(shellConfig) {
  const namespace = String(shellConfig.save?.namespace || 'ft_save');
  return `// Tauri 2 公共跨端薄壳核心入口（由 FTCommonTools/cross-platform-shell 自动生成）。
// 提供原生 appDataDir 离线本地存档（便于 Steam Auto-Cloud 映射）与窗口全屏控制命令。

use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, Window};

fn resolve_save_file(app: &AppHandle, slot_key: &str) -> Result<PathBuf, String> {
    let sanitized: String = slot_key
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '_' || *ch == '-' || *ch == ':')
        .map(|ch| if ch == ':' { '_' } else { ch })
        .collect();
    if sanitized.is_empty() {
        return Err("无效的存档槽名称".to_string());
    }
    let mut dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    dir.push("saves");
    dir.push("${namespace}");
    fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    dir.push(format!("{}.json", sanitized));
    Ok(dir)
}

#[tauri::command]
fn ft_save_slot(app: AppHandle, slot_key: String, payload: String) -> Result<(), String> {
    let target = resolve_save_file(&app, &slot_key)?;
    if target.exists() {
        let backup = target.with_extension("json.bak");
        let _ = fs::copy(&target, &backup);
    }
    fs::write(&target, payload).map_err(|err| err.to_string())
}

#[tauri::command]
fn ft_load_slot(app: AppHandle, slot_key: String) -> Result<Option<String>, String> {
    let target = resolve_save_file(&app, &slot_key)?;
    if !target.exists() {
        return Ok(None);
    }
    match fs::read_to_string(&target) {
        Ok(content) => Ok(Some(content)),
        Err(_) => {
            let backup = target.with_extension("json.bak");
            if backup.exists() {
                fs::read_to_string(&backup).map(Some).map_err(|err| err.to_string())
            } else {
                Ok(None)
            }
        }
    }
}

#[tauri::command]
fn ft_set_fullscreen(window: Window, enabled: bool) -> Result<(), String> {
    window.set_fullscreen(enabled).map_err(|err| err.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            ft_save_slot,
            ft_load_slot,
            ft_set_fullscreen
        ])
        .run(tauri::generate_context!())
        .expect("启动 Tauri 2 游戏壳失败");
}
`;
}

/**
 * 将完整 Tauri 2 桌面/Steam 壳工程骨架写入目标目录。
 * @param {object} options - 生成选项。
 * @param {Record<string, unknown>} options.shellConfig - 已归一化配置。
 * @param {string} options.shellRootDirectory - 跨端壳输出根目录（内部包含 dist-web 与 tauri-shell）。
 * @returns {Promise<{ tauriDirectory: string, generatedFiles: string[] }>} 生成报告。
 */
export async function generateTauriShellSkeleton(options) {
  const shellConfig = options.shellConfig;
  const tauriDirectory = path.join(path.resolve(options.shellRootDirectory), 'tauri-shell');
  const srcTauriDir = path.join(tauriDirectory, 'src-tauri');
  const rustSrcDir = path.join(srcTauriDir, 'src');
  const capabilitiesDir = path.join(srcTauriDir, 'capabilities');
  const crateName = toSafeCargoCrateName(shellConfig.projectId);

  await mkdir(rustSrcDir, { recursive: true });
  await mkdir(capabilitiesDir, { recursive: true });

  const packageJson = {
    name: `${String(shellConfig.projectId).toLowerCase()}-tauri-shell`,
    private: true,
    version: shellConfig.semverVersion,
    scripts: {
      dev: 'tauri dev',
      build: 'tauri build',
    },
    devDependencies: {
      '@tauri-apps/cli': '^2.2.0',
    },
  };

  const cargoToml = `[package]
name = "${crateName}"
version = "${shellConfig.semverVersion}"
description = "${shellConfig.productName} Steam / Desktop Shell (Tauri 2)"
edition = "2021"

[lib]
name = "${crateName}_lib"
crate-type = ["staticlib", "cdylib", "rlib"]

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = [] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
`;

  const buildRs = `fn main() {\n    tauri_build::build()\n}\n`;
  const mainRs = `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]\n\nfn main() {\n    ${crateName}_lib::run();\n}\n`;
  const capabilitiesJson = {
    $schema: '../gen/schemas/desktop-schema.json',
    identifier: 'default',
    description: '允许主窗口切换全屏并调用离线本地存档命令',
    windows: ['main'],
    permissions: [
      'core:default',
      'core:window:allow-set-fullscreen',
      'core:window:allow-is-fullscreen',
    ],
  };

  const filesToWrite = [
    ['package.json', `${JSON.stringify(packageJson, null, 2)}\n`],
    ['src-tauri/Cargo.toml', cargoToml],
    ['src-tauri/build.rs', buildRs],
    ['src-tauri/tauri.conf.json', `${JSON.stringify(buildTauriConfigObject(shellConfig, '../../dist-web'), null, 2)}\n`],
    ['src-tauri/capabilities/default.json', `${JSON.stringify(capabilitiesJson, null, 2)}\n`],
    ['src-tauri/src/main.rs', mainRs],
    ['src-tauri/src/lib.rs', buildTauriLibRustSource(shellConfig)],
  ];

  const generatedFiles = [];
  for (const [relativePath, content] of filesToWrite) {
    const fullPath = path.join(tauriDirectory, relativePath);
    await writeFile(fullPath, content, 'utf8');
    generatedFiles.push(relativePath);
  }

  return { tauriDirectory, generatedFiles };
}
