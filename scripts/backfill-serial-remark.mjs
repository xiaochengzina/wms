/**
 * 把入库单上的备注补写到序列号记录上。
 *
 * 背景：早期版本的入库确认（confirmInboundOrder）创建 SerialItem 时漏了 remark 字段，
 * 结果备注只留在单据上，机器本身查不到 —— 库位查询/序列号里的「备注」列全是空的。
 * 代码已修复（新入库会正确写入），这个脚本负责把历史数据补上。
 *
 * 逻辑：对 remark 为空的机器，按它的 inboundOrderNo 找到对应入库单，
 * 用单据的 remark 回填。幂等，重复跑不会覆盖已有备注。
 *
 * 运行：node scripts/backfill-serial-remark.mjs
 */
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

// 库位置必须和别的脚本一个口径：写死 D:/WMS 会在"本仓库在别处、安装副本在 D:\WMS"的机器上
// 静默改到另一份真实数据（同 backfill-product-spec.mjs 的写法：WMS_DB_FILE 优先）。
const dbFile = process.env.WMS_DB_FILE
  ? path.resolve(process.env.WMS_DB_FILE)
  : path.resolve(process.cwd(), 'data', 'wms.db');
process.env.DATABASE_URL = `file:${dbFile.replace(/\\/g, '/')}`;
console.log(`目标数据库：${dbFile}`);

const prisma = new PrismaClient();

const targets = await prisma.serialItem.findMany({
  where: { remark: null, inboundOrderNo: { not: null } },
  select: { id: true, sn: true, inboundOrderNo: true },
});

console.log(`需要补备注的机器：${targets.length} 台`);

// 按单号分组
const byOrder = new Map();
for (const t of targets) {
  const list = byOrder.get(t.inboundOrderNo) ?? [];
  list.push(t.id);
  byOrder.set(t.inboundOrderNo, list);
}
console.log(`涉及入库单：${byOrder.size} 张`);

const orders = await prisma.inboundOrder.findMany({
  where: { orderNo: { in: [...byOrder.keys()] } },
  select: { orderNo: true, remark: true },
});
const remarkByOrder = new Map(orders.map((o) => [o.orderNo, o.remark]));

let updated = 0;
let skipped = 0;
for (const [orderNo, ids] of byOrder) {
  const remark = remarkByOrder.get(orderNo);
  if (!remark || !remark.trim()) {
    skipped += ids.length;
    continue;
  }
  // 分批更新，避免 IN 参数过多
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const res = await prisma.serialItem.updateMany({
      where: { id: { in: chunk }, remark: null },
      data: { remark },
    });
    updated += res.count;
  }
}

console.log(`已补写 ${updated} 台，单据本身没备注跳过 ${skipped} 台`);

const left = await prisma.serialItem.count({ where: { remark: null } });
const total = await prisma.serialItem.count();
console.log(`全库 ${total} 台，仍有 ${left} 台没有备注`);

await prisma.$disconnect();
