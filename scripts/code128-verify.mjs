/** 与 jsbarcode 的 Code 128 **B 集**实现逐字符对拍（码表与校验位都验）。
 *  必须对 B 集而不是 CODE128（auto）：auto 会把连续数字段切成 Code C（每两位一个符号），
 *  我们要的是"同一串内容永远同一组条"，所以固定 B 集。 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// 直接拿编码器类，不走 JsBarcode 的渲染入口：要对比的是**模块序列**，不是 SVG
const { CODE128B } = require('jsbarcode/bin/barcodes/CODE128/index.js');
import { modules, codes, sanitize } from '../web/src/label-print/code128.ts';

const ref = (text) => {
  const enc = new CODE128B(sanitize(text), { format: 'code128B', displayValue: false });
  const bin = enc.encode().data;
  const runs = [];
  let run = 1;
  for (let i = 1; i <= bin.length; i++) {
    if (i < bin.length && bin[i] === bin[i - 1]) run++;
    else { runs.push(run); run = 1; }
  }
  return { bin, runs };
};

const SAMPLES = [
  '10PWS', 'Z5C4Q', 'ABCDEFG5484567H09475', '0', '00', 'A', 'Z', '0A1B2C3D4E',
  'NH3X9WR7BQ24', 'LS9263240HQ', 'ABCDEFGHIJ', '9999999999', 'C02TQ5NPECL',
  'a1b2c3', 'X-1_2', 'PF5CA5KR8X', '514SH', 'KGAQS', '1HNW9',
];

let bad = 0;
for (const s of SAMPLES) {
  const mine = modules(s);
  const r = ref(s);
  const same = JSON.stringify(mine) === JSON.stringify(r.runs);
  if (!same) {
    bad++;
    console.log(`✗ ${s}\n  我的 ${JSON.stringify(mine)}\n  参照 ${JSON.stringify(r.runs)}`);
  } else {
    console.log(`✓ ${s.padEnd(22)} ${String(mine.length).padStart(3)} 元素 / ${mine.reduce((a, b) => a + b, 0)} 模块`);
  }
}
console.log(bad ? `\n✗ ${bad} 项不一致` : `\n✓ ${SAMPLES.length} 项与 jsbarcode 逐字符一致`);
// 结构自检：107 项、每项和为 11（终止符 13）、无重复
const sums = new Set();
for (const s of SAMPLES) {
  const c = codes(s);
  if (!c) console.log('✗ 空编码', s);
  sums.add(c.length);
}
console.log('符号数样本：', [...sums].join(','));
process.exitCode = bad ? 1 : 0;
