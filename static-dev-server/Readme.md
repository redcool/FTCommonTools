# static-dev-server

零依赖静态试玩服务器。给任意静态游戏工程在本地浏览器里跑起来用，不需要 `npx serve` 之类的外部工具（离线环境常常装不上）。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `StaticDevServer.js` | 起 HTTP 服务、MIME 映射、端口回退、路径穿越防护、可选自动开浏览器 | Node 标准库 |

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
| `onReady` | 启动回调，收到一行提示文本 |

返回 `{ port, url, close }`。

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
