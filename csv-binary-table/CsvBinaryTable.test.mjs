// csv-binary-table 单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileCsvToBinary,
  decodeBase64ToBytes,
  decodeBinaryTable,
  encodeBytesToBase64,
} from './BinaryTableCodec.js';
import { COLUMN_TYPE, formatCsvTable, parseCsvTable } from './CsvParser.js';
import {
  compileCsvTableWithSchema,
  formatCompiledTablesAsEsm,
  sanitizeFloatPrecision,
} from './CsvModuleCompiler.js';

test('解析带 UTF-8 BOM、中文注释行与引号逗号的 Excel CSV 并无损编解码为二进制', () => {
  const sampleCsv = [
    '\uFEFFid,nameZh,maximumHitPoints,moveSpeed,isArmored,dimensions',
    'string,string,int32,float32,boolean,json',
    '#载具编号,中文名称,最大装甲,移动速度,是否重甲,三维尺寸',
    'agency_jeep_light,"719-轻骑突击吉普,高机动",100,14.5,false,"{""width"":2.1,""length"":3.4}"',
    'agency_armored_shield,719-铁盾装甲车,165,11.2,true,"{""width"":2.6,""length"":4.2}"',
  ].join('\r\n');

  const binaryBytes = compileCsvToBinary(sampleCsv);
  assert.ok(binaryBytes instanceof Uint8Array);
  assert.equal(binaryBytes[0], 0x46); // F
  assert.equal(binaryBytes[1], 0x54); // T
  assert.equal(binaryBytes[2], 0x42); // B
  assert.equal(binaryBytes[3], 0x54); // T

  const decoded = decodeBinaryTable(binaryBytes);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.rows.length, 2);
  assert.equal(decoded.rows[0].nameZh, '719-轻骑突击吉普,高机动');
  assert.equal(decoded.rows[0].maximumHitPoints, 100);
  assert.equal(decoded.rows[0].moveSpeed, 14.5);
  assert.equal(decoded.rows[0].isArmored, false);
  assert.deepEqual(decoded.rows[0].dimensions, { width: 2.1, length: 3.4 });
  assert.equal(decoded.rows[1].isArmored, true);
});

test('省略类型声明行时自动推断列类型，并支持 Base64 往返编解码', () => {
  const quickCsv = 'key,count,ratio,enabled\nalpha,42,0.75,true\nbeta,7,1.25,false\n';
  const parsed = parseCsvTable(quickCsv);
  assert.equal(parsed.columns[1].type, COLUMN_TYPE.int32);
  assert.equal(parsed.columns[2].type, COLUMN_TYPE.float32);
  assert.equal(parsed.columns[3].type, COLUMN_TYPE.boolean);

  const binaryBytes = compileCsvToBinary(quickCsv);
  const base64Text = encodeBytesToBase64(binaryBytes);
  const restoredBytes = decodeBase64ToBytes(base64Text);
  const decoded = decodeBinaryTable(restoredBytes);
  assert.equal(decoded.rows[0].count, 42);
  assert.equal(decoded.rows[1].enabled, false);
});

test('导出 Excel CSV 自动附加 UTF-8 BOM 并可二次无损回读', () => {
  const exported = formatCsvTable({
    columns: [
      { name: 'id', type: COLUMN_TYPE.string, commentZh: '编号' },
      { name: 'damage', type: COLUMN_TYPE.int32, commentZh: '伤害' },
    ],
    rows: [{ id: 'hound', damage: 28 }],
  });
  assert.ok(exported.startsWith('\uFEFF'));
  const reparsed = parseCsvTable(exported);
  assert.equal(reparsed.rows[0].id, 'hound');
  assert.equal(reparsed.rows[0].damage, 28);
});

test('损坏或魔数错误的二进制数据会被明确拦截并抛出异常', () => {
  assert.throws(() => decodeBinaryTable(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), /魔数校验失败/);
});

test('CsvModuleCompiler 可清洗 float32 浮点尾数并按 schema 编译竖线数组、字典表与只读 ESM', () => {
  assert.equal(sanitizeFloatPrecision(Math.fround(0.35)), 0.35);
  assert.equal(sanitizeFloatPrecision(Math.fround(0.6)), 0.6);

  const weaponCsv = 'id,cooldown,tags,isBasic,meta\nstring,float32,string,boolean,string\ndagger,0.35,melee|fast,true,"{""crit"":10}"\n';
  const rows = compileCsvTableWithSchema(weaponCsv, {
    pipeArrayColumns: ['tags'],
    jsonColumns: ['meta'],
    booleanColumns: ['isBasic'],
  });
  assert.equal(rows[0].cooldown, 0.35);
  assert.deepEqual(rows[0].tags, ['melee', 'fast']);
  assert.equal(rows[0].isBasic, true);
  assert.deepEqual(rows[0].meta, { crit: 10 });

  const systemCsv = 'key,value,valueType\nstring,string,string\ngain,0.35,number\nflag,true,boolean\n';
  const dictionary = compileCsvTableWithSchema(systemCsv, { isKeyValueDictionary: true });
  assert.equal(dictionary.gain, 0.35);
  assert.equal(dictionary.flag, true);

  const esmSource = formatCompiledTablesAsEsm({ weapons: rows, system: dictionary });
  assert.ok(esmSource.includes('export const GAME_DATA_TABLES = Object.freeze('));
});
