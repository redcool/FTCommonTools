# static-dev-server

零依赖静态试玩服务器。给任意静态游戏工程在本地浏览器里跑起来用，不需要 `npx serve` 之类的外部工具（离线环境常常装不上）。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `StaticDevServer.js` | 起 HTTP 服务、MIME 映射、端口回退、路径穿越防护、CLI 启动与挂载编辑保存端点 | Node 标准库 |
| `EditorSaveEndpoint.js` | 开发态本机回环 `GET /__ft-editor/health` 与 `POST /__ft-editor/save` 安全原子 JSON 写回中间件（可供各游戏 `tools/dev-server.mjs` 直接复用） | Node 标准库 |

## 契约

```js
import { startStaticDevServer } from './StaticDevServer.js';

const server = await startStaticDevServer({
  rootDirectory: 'path/to/game/engine',
  port: 4190,
  openBrowser: true,
});

console.log(server.url);   // http://127.0.0.1:4190/
await server.close();      // 关闭
```

| 选项 | 说明 |
| --- | --- |
| `rootDirectory` | 站点根目录。**不允许访问其外部**，越界返回 403 |
| `port` | 首选端口，默认 4180；被占用时自动向后尝试最多 20 个 |
| `openBrowser` | 为真时用系统默认浏览器打开 |
| `host` | 监听地址，默认 `127.0.0.1`（不对外暴露） |
| `enableEditorSave` | 显式开启开发态 `POST /__ft-editor/save` 原子写回端点（默认 `false`；`readOnly: true` 或 `NODE_ENV=production` 强制关闭） |
| `readOnly` | 只读模式，强制关闭编辑保存端点 |
| `editorSaveAllowedPrefixes` | 可选覆盖保存路径白名单，默认 10 前缀：`content/data/{worlds,scenes,prefabs,stories,animations,vfx,weather,daytime,audio,editor-layouts}/` |
| `editorSaveMaxBytes` | 可选请求体与输出 JSON 大小上限，默认 `2 * 1024 * 1024`（2 MB） |
| `onReady` | 启动回调，收到一行提示文本 |

返回 `{ port, url, editorSaveEnabled, close }`。

### FTEditor 安全保存接口（仅开发态回环）

- **`GET /__ft-editor/health`**：返回 `{ ok: true, saveEnabled, allowedPrefixes, maxBodyBytes }`，供 `FTEditor` 自动探测写回能力。
- **`POST /__ft-editor/save`**：接受 `{ path, content }`（`content` 可为 JSON 字符串或对象），强制执行四重护栏：
  1. **仅限本机回环**：仅允许 `127.0.0.1` / `::1` / `::ffff:127.0.0.1`，非本机一律 `403`；
  2. **严格相对路径白名单**：仅允许 9 类运行期声明式 JSON 目录（`content/data/{worlds,scenes,prefabs,stories,animations,vfx,weather,daytime,audio}/**/*.json`）及开发态布局目录（`content/data/editor-layouts/**/*.json`，正式包 0 KB 剥离），任何 `..` 越界、绝对路径、盘符、反斜杠穿越、非 `.json` 或白名单外路径一律 `403`；
  3. **体积上限与 JSON 强校验**：请求体与输出 `≤ 2 MB`（超限 `413`），`JSON.parse` 合法性校验（非法 `400`），输出 2 空格 UTF-8 格式化 JSON；
  4. **原子写入**：按路径串行写入同目录 `<file>.<pid>.<seq>.tmp` 再原子 `rename` 覆盖（含 Windows `EPERM/EBUSY/EACCES` 轻量重试），防止半写损坏。

支持独立 CLI 启动：

```powershell
node .\static-dev-server\StaticDevServer.js --root ..\FeiTuGameWorld --port 5171 --enable-editor-save
```

内置 MIME：`html / js / mjs / css / json / png / jpg / webp / svg / glb / gltf / bin / wasm / mp3 / ogg / wav`。响应一律 `Cache-Control: no-store`，改完刷新即可见。

## 典型用法

各游戏工程放一个薄启动器，只传根目录与端口：

```js
// tools/dev-server.mjs
import { startStaticDevServer } from '../vendor/FTCommonTools/static-dev-server/StaticDevServer.js';

await startStaticDevServer({
  rootDirectory: new URL('../engine/', import.meta.url).pathname,
  port: Number(process.env.PORT || 4190),
  openBrowser: process.argv.includes('--open'),
});
```

再配一个 `startGame.bat` 双击启动即可（见各工程根目录）。

## 验证

```powershell
node --test .\static-dev-server\StaticDevServer.test.mjs
```

测试会真的起一个服务、请求首页与静态资源、验证 404 与越界 403，然后关闭。

## 边界

1. 只做静态文件服务，不含热更新、代理、HTTPS。
2. 只监听回环地址；要让同局域网手机访问，显式传 `host: '0.0.0.0'`，自行评估网络环境。
3. 不做目录列表，访问目录返回 404。
