# `FTCommonTools/docs/` — 中层公共工具链已实现技术设计案（随码归仓）

> **治理来源**：圆桌 `M-20261215-ANIM-INPUT-DOCS` 条款 #8（决策 #73 · 单一真源随码演进）  
> **发行包红线**：`WebBundlePackager --release` 与 `ReleaseDevAndDocsAuditor` 强制执行 **`docs/` & `*.md` `0 B` 物理剥离**；`SourceCopyGuard` 已将 `docs/` 纳入忽略目录，零误报。

## 已归仓文档清单（2 份）

| 目录 | 文档 | 覆盖模块 |
| :--- | :--- | :--- |
| `architecture/` | [FTEngine与FTCommonTools统一工具类与跨设备抽象层设计案.md](./architecture/FTEngine与FTCommonTools统一工具类与跨设备抽象层设计案.md) | `compute-shader/`、`data-memory/`、19 模块统一门面与跨仓边界 |
| `worker-job-system/` | [WorkerJobSystem计算密集型管线并行化接入设计案.md](./worker-job-system/WorkerJobSystem计算密集型管线并行化接入设计案.md) | `worker-job-system/` 零拷贝 Ping-Pong 线程池与纯算子 |

> 其余引擎运行期（L1~L4）21 份已实现设计案随码归仓至兄弟仓 `../FTEngine/docs/<domain>/`；未实现提案与跨部门会诊纪要留驻工作区 `SimpleFileBrain/EngineDev/`。
