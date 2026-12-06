# anim-texture

跨项目的 **骨骼动画贴图（BoneTexture / VAT）群体渲染与播放** 独立模块，参考 `PowerXXX/AnimTexture` 的 `BoneTexture` 思路设计：将骨骼动画逐帧烘焙为 3×4 仿射矩阵贴图（每根骨骼占 3 个 RGBA 纹素），运行期在 GPU 顶点着色器中按 `skinIndex / skinWeight` 还原蒙皮姿态并支持平滑 CrossFade，配合 `InstancedMesh` 以极少 DrawCall 渲染成百上千个独立动画 3D 角色。

同时支持 CPU 侧 O(1) 查询任意实例、任意骨骼的当前帧矩阵，用于武器/道具挂点，无需运行 `AnimationMixer`。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `BoneTextureCodec.js` | 骨骼贴图数据布局、Float16/Float32 转换、`FTAT v1` 二进制编解码、CPU 骨骼矩阵采样与挂点矩阵计算 | 无 |
| `AnimTexturePlayback.js` | 播放状态机（循环/单次定格/队列切换/平滑 CrossFade）、防跨剪辑采样串色的帧游标计算、实例属性打包 | 只依赖同目录 `BoneTextureCodec.js` |
| `MultiClipBlendTree.js` | N 动作（默认 8、最高 16）GPU 混合树、上下半身骨骼遮罩、统一 vec4 缓冲打包与 WebGL2 GLSL / WebGPU WGSL 混合算子生成 | 只依赖同目录 `BoneTextureCodec.js`、`AnimTexturePlayback.js` |
| `SocketRegistry.js` | 统一显式角色挂点注册表（5 大标准挂点 `Socket_Hand_R/L`、`Socket_Back`、`Socket_Chest`、`Socket_Head`）、16 字节对齐 `SocketMatrixBuffer`（64B 世界矩阵 + 80B 绑定规格）、WebGL2 单骨顶点直驱 GLSL + WebGPU WGSL `@compute` 批量挂点算子与可选 Three.js 注入适配 | 只依赖同目录 `MultiClipBlendTree.js`、`ThreeBoneTextureAdapter.js` |
| `BoneSpringPhysics.js` | 披风、背包挂件、机甲天线与尾巴骨骼物理弹簧插值纯逻辑计算器（1/120s 稳定子步、刚性保长、最大摆动锥角约束、球体防穿身投影、大世界原点漂移无冲击平移与 16B 对齐矩阵打包） | 无 |
| `ThreeBoneTextureAdapter.js` | Three.js 适配层（依赖注入 `threeNamespace`）：运行期从 `SkinnedMesh` 现烘贴图、创建 `DataTexture`、注入 `MeshStandardMaterial` 与阴影材质、创建 `InstancedAnimCrowd` | 只依赖同目录文件（不直接 import Three.js） |
| `AnimTexture.test.mjs` / `MultiClipBlendTree.test.mjs` / `SocketAndSpring.test.mjs` | Node 单元测试（纯计算、编解码、状态机、多动作混合、双轨 GPU 挂点与骨骼物理弹簧验证） | 只依赖同目录文件 |

## 贴图与二进制布局（FTAT v1）

- **贴图尺寸**：
  - 宽度 `textureWidth = boneCount * 3`（每根骨骼连续存放 3 个 RGBA 纹素，依次为皮肤矩阵的第 0、1、2 行：`(m00, m01, m02, tx)`、`(m10, m11, m12, ty)`、`(m20, m21, m22, tz)`）。
  - 高度 `textureHeight = totalFrames`（所有动画剪辑按行纵向拼接）。
- **每实例着色器属性（仅 2 个 `vec4`）**：
  - `aAnimationCurrent = vec4(frameIndexA, frameIndexB, frameFraction, crossFadeWeight)`
  - `aAnimationNext = vec4(nextFrameIndexA, nextFrameIndexB, nextFrameFraction, customEffectWeight)`
- **跨端兼容性**：采用 `NearestFilter` 采样 + 显式帧间线性插值，不依赖移动端常缺失的浮点纹理线性过滤扩展；同时在 CPU 侧把 `frameIndexB` 严格限制在当前剪辑的 `[startFrame, endFrame]` 内，杜绝剪辑边界串色。

## 契约

```js
import { encodeBoneTextureAtlas, decodeBoneTextureAtlas } from './BoneTextureCodec.js';
import { createInstancedAnimCrowd, bakeBoneTextureFromThreeSkinnedMesh } from './ThreeBoneTextureAdapter.js';

// 1. 构建期或加载期烘焙（也可以直接读取离线烘焙好的 .ftat 二进制）
const atlas = bakeBoneTextureFromThreeSkinnedMesh(THREE, skinnedMesh, gltf.animations, {
  sampleFrameRate: 30,
  precision: 'float16',
});
const binaryBytes = encodeBoneTextureAtlas(atlas);

// 2. 运行期创建群体渲染器（单 DrawCall 驱动数百个角色 + 动态阴影）
const decodedAtlas = decodeBoneTextureAtlas(binaryBytes);
const crowd = createInstancedAnimCrowd(THREE, geometry, material, decodedAtlas, 500);
crowd.playInstanceClip(0, 'Run', { timeOffsetSeconds: 0.25 });
crowd.crossFadeInstanceClip(0, 'Attack', 0.15, { nextClipName: 'Idle' });

// 每帧更新并查询挂点骨骼矩阵（如右手挂武器）
crowd.update(deltaSeconds);
crowd.getInstanceBoneWorldMatrix(0, rightHandBoneIndex, outMatrix4);
```

## 验证

```powershell
node --test .\anim-texture\AnimTexture.test.mjs .\anim-texture\MultiClipBlendTree.test.mjs .\anim-texture\SocketAndSpring.test.mjs
```

- 零构建 WebGL2 浏览器验证页：运行 `node .\examples\dev-server.mjs`，访问 `http://127.0.0.1:4180/examples/m2-1-anim-sockets-spring.html`。

测试覆盖：矩阵行打包与顶点/法线蒙皮等价性、IEEE-754 Float16 编解码精度、`FTAT v1` 二进制往返与损坏拦截、循环/单次/队列/CrossFade 状态机与剪辑边界防串色、实例属性打包、CPU 骨骼矩阵插值、5 大标准挂点 16 字节对齐求值与 GLSL/WGSL 双轨算子、以及骨骼物理弹簧惯性滞后/刚性保长/锥角限制/球体防穿身/原点漂移无冲击验证。
