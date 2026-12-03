# csv-binary-table

跨项目的 **Excel CSV → 二进制数值表（FTBT v1）** 独立模块。策划/作者在本地直接用 Excel 编辑带 UTF-8 BOM 的 `.csv` 数值表，构建脚本将其编译为紧凑二进制 `.bin`，运行期由本模块高速解码，零第三方依赖、不依赖具体渲染引擎。

## 目录职责

| 文件 | 职责 | 依赖 |
| --- | --- | --- |
| `CsvParser.js` | Excel 兼容 CSV 解析与导出（支持 UTF-8 BOM、引号转义、显式类型行、中文注释行） | 无 |
| `BinaryTableCodec.js` | FTBT v1 二进制编解码器（字符串去重池 + 小端序强类型定长行数据 + Base64 工具） | 只依赖同目录 `CsvParser.js` |
| `CsvModuleCompiler.js` | 通用 CSV → 零异步冻结 ESM 数据模块编译器（自动清洗 float32 尾数、支持竖线数组/JSON/键值字典 schema） | 只依赖同目录 `CsvParser.js` |
| `CsvBinaryTable.test.mjs` | Node 单元测试 | 只依赖同目录文件 |

## CSV 表格约定（Excel 直接可编辑）

```csv
id,nameZh,maximumHitPoints,moveSpeed,isBoss
string,string,int32,float32,boolean
#敌军编号,中文名,最大生命值,移动速度,是否BOSS
steel_fang_hound,钢牙猎犬,28,8.4,false
```

- **第 1 行**：英文字段名。
- **第 2 行**：类型声明（`string` / `int32` / `float32` / `boolean` / `json`）；省略时自动推断。
- **以 `#` 开头的行**：中文说明注释行，Excel 里方便阅读，解析时自动跳过。
- **UTF-8 BOM（`\uFEFF`）**：导出时自动加 BOM，保证 Windows Excel 双击打开中文不乱码；解析时自动剥离。

## 契约

```js
import { compileCsvToBinary, decodeBinaryTable } from './BinaryTableCodec.js';

// 构建期：CSV 文本 -> 二进制 Uint8Array（可写入 .bin 文件）
const binaryBytes = compileCsvToBinary(csvText);

// 运行期：Uint8Array / ArrayBuffer -> 强类型对象数组
const decoded = decodeBinaryTable(binaryBytes);
// decoded.rows => [{ id: 'steel_fang_hound', nameZh: '钢牙猎犬', maximumHitPoints: 28, ... }]
```

## 验证

```powershell
node --test .\csv-binary-table\CsvBinaryTable.test.mjs
```

测试覆盖：UTF-8 BOM 与中文注释跳过、引号内逗号转义、五种数据类型往返二进制无损编解码、字符串池去重压缩、Base64 往返、魔数校验拦截损坏数据。
