/**
 * 粘贴行解析器的单元测试。
 * 运行：npm run test:parser（服务端靠 Node 原生类型剥离直接跑 .ts，不要用 npx tsx）
 */
import { parsePastedRow, parseMemoryCell } from '../src/shared/pastedRow.ts';

let pass = 0;
let fail = 0;

function eq(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}\n      期望 ${JSON.stringify(expected)}\n      实际 ${JSON.stringify(actual)}`);
  }
}

console.log('\n粘贴行解析测试\n');

// 1. 标准整行：显卡为空 → 核显
const row1 = parsePastedRow(
  '2026-11-20\tThinkPad X1 Carbon Gen 12\ti7-1365U\t\t16+512\t8999\tPF12345678\t张三\t\t\t\t客户A',
);
eq('日期', row1.date, '2026-11-20');
eq('型号', row1.model, 'ThinkPad X1 Carbon Gen 12');
eq('CPU', row1.cpu, 'i7-1365U');
eq('空显卡→核显', row1.gpu, '核显');
eq('内存', row1.ram, '16G');
eq('硬盘', row1.disk, '512G');
eq('价格', row1.costYuan, 8999);
eq('序列号', row1.sn, 'PF12345678');
eq('入库人', row1.handler, '张三');
eq('备注', row1.remark, '客户A');
eq('无问题', row1.issues, []);

// 2. 有独显 + 小写 SN
const row2 = parsePastedRow('2026-11-21\tDell XPS 14 9440\tUltra 7 155H\tRTX 4050\t32+1T\t10999\tpfdell0001\t李四');
eq('独显', row2.gpu, 'RTX 4050');
eq('SN 转大写', row2.sn, 'PFDELL0001');
eq('1T 保留单位', row2.disk, '1T');
eq('缺备注列不报错', row2.issues, []);
eq('缺备注列为空', row2.remark, '');

// 2b. 双硬盘：16+512+1T  —— 第三段不能丢
const rowDual = parsePastedRow(
  '2026-11-22\tHP EliteBook 840 G11\ti7-1365U\t\t16+512+1T\t3800\tPFDUAL001\t王五',
);
eq('双硬盘 内存', rowDual.ram, '16G');
eq('双硬盘 两块盘都保留', rowDual.disk, '512G+1T');
eq('双硬盘 不报错', rowDual.issues, []);

const rowTriple = parsePastedRow('2026-11-22\tM\tC\t\t32G+1T+2T\t1\tS9\tA');
eq('三段带单位 硬盘', rowTriple.disk, '1T+2T');
eq('三段带单位 内存', rowTriple.ram, '32G');

const rowOnlyRam = parsePastedRow('2026-11-22\tM\tC\t\t32\t1\tS8\tA');
eq('只有内存', rowOnlyRam.ram, '32G');
eq('只有内存时硬盘为空', rowOnlyRam.disk, '');

// 2c. 第三段带中文说明（机械硬盘 / 固态）
eq('1T机械 保留中文', parseMemoryCell('16+512+1T机械').disk, '512G+1T机械');
eq('1T机械硬盘', parseMemoryCell('16+512+1T机械硬盘').disk, '512G+1T机械硬盘');
eq('数量词中间有空格也能认', parseMemoryCell('16+512+1T 机械').disk, '512G+1T机械');
eq('机械盘带转速', parseMemoryCell('16+512+1T 机械硬盘 7200转').disk, '512G+1T机械硬盘7200转');
eq('三块盘都保留', parseMemoryCell('16+512+2T机械+256G固态').disk, '512G+2T机械+256G固态');
eq('带中文时内存不受影响', parseMemoryCell('32+512+1T机械').ram, '32G');

// 3. 日期格式
eq('斜杠日期', parsePastedRow('2026/1/5\tM\tC\t\t16+512\t1\tS1\tA').date, '2026-01-05');
eq('中文日期', parsePastedRow('2026年11月9日\tM\tC\t\t16+512\t1\tS1\tA').date, '2026-11-09');
eq('美式日期', parsePastedRow('11/20/2026\tM\tC\t\t16+512\t1\tS1\tA').date, '2026-11-20');

// 4. 价格里的货币符号和千分位
eq('¥8,999.00', parsePastedRow('2026-11-20\tM\tC\t\t16+512\t¥8,999.00\tS1\tA').costYuan, 8999);
eq('带"元"', parsePastedRow('2026-11-20\tM\tC\t\t16+512\t8999元\tS1\tA').costYuan, 8999);

// 5. 异常输入
const bad = parsePastedRow('只有一列');
eq('单列报错', bad.issues.length > 0, true);
const noSn = parsePastedRow('2026-11-20\tM\tC\t\t16+512\t8999\t\t张三');
eq('缺 SN 被捕获', noSn.issues.some((i) => i.includes('序列号')), true);
const noModel = parsePastedRow('2026-11-20\t\tC\t\t16+512\t8999\tS1\t张三');
eq('缺型号被捕获', noModel.issues.some((i) => i.includes('型号')), true);
const badPrice = parsePastedRow('2026-11-20\tM\tC\t\t16+512\tabc\tS1\t张三');
eq('价格非数字被捕获', badPrice.issues.some((i) => i.includes('价格')), true);

// 6. 尾随空列（Excel 复制常带）
const trailing = parsePastedRow('2026-11-20\tM\tC\t\t16+512\t8999\tS1\t张三\t\t\t\t\t\t\n');
eq('多出来的空列不影响', [trailing.model, trailing.sn, trailing.issues.length], ['M', 'S1', 0]);

// 7. 没有制表符时必须报错，不能猜（空格分隔会让空单元格消失、整行错位）
const spaced = parsePastedRow('2026-11-20    ThinkPad X1    i7-1365U      16+512    8999    PF99999    王五');
eq('无制表符时报错', spaced.issues.some((i) => i.includes('制表符') || i.includes('分隔符')), true);
eq('无制表符时不猜 SN', spaced.sn, '');

console.log(`\n通过 ${pass} 项，失败 ${fail} 项\n`);
if (fail > 0) process.exitCode = 1;
