/**
 * 回填 Product.specKey，并合并历史上"裂号"的重复配置。
 *
 * 背景：v0.1.x 之前型号匹配是 findFirst(五字段全等) + create，并发入库
 * 可能把同一配置建成两个 SKU，库存从此一分为二。本脚本：
 *   1. 按规范化组合键（小写、压缩空白）给每个商品算 specKey；
 *   2. 同键的商品合并成一条：单件/流水/明细归到最早建的那条，
 *      余额按 (商品×仓库) 相加，多余的商品行删除；
 *   3. 幂等：重复跑结果一致，可放进 setup 流程。
 *
 * 运行：node scripts/backfill-product-spec.mjs   （用 .env / WMS_DB_FILE 指向的库）
 */
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const specKeyOf = (p) => [p.name, p.cpu, p.gpu, p.ram, p.disk].map(norm).join('\u0001');

const root = process.cwd();
const dbFile = process.env.WMS_DB_FILE
  ? path.resolve(process.env.WMS_DB_FILE)
  : path.resolve(root, 'data', 'wms.db');
process.env.DATABASE_URL = `file:${dbFile.replace(/\\/g, '/')}`;

const prisma = new PrismaClient();

async function main() {
  const products = await prisma.product.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  console.log(`共 ${products.length} 个商品，开始回填 specKey…`);

  const groups = new Map();
  for (const p of products) {
    const key = specKeyOf(p);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }

  let filled = 0;
  let merged = 0;

  for (const [key, list] of groups) {
    const [survivor, ...dups] = list;

    // 1. 合并重复：所有引用改挂 survivor，余额相加，删掉多余商品行
    for (const dup of dups) {
      await prisma.$transaction([
        prisma.serialItem.updateMany({ where: { productId: dup.id }, data: { productId: survivor.id } }),
        prisma.stockLedger.updateMany({ where: { productId: dup.id }, data: { productId: survivor.id } }),
        prisma.inboundLine.updateMany({ where: { productId: dup.id }, data: { productId: survivor.id } }),
        prisma.outboundLine.updateMany({ where: { productId: dup.id }, data: { productId: survivor.id } }),
      ]);

      const dupBalances = await prisma.stockBalance.findMany({ where: { productId: dup.id } });
      for (const b of dupBalances) {
        const home = await prisma.stockBalance.findUnique({
          where: { productId_warehouseId: { productId: survivor.id, warehouseId: b.warehouseId } },
        });
        if (home) {
          await prisma.stockBalance.update({ where: { id: home.id }, data: { qty: { increment: b.qty } } });
          await prisma.stockBalance.delete({ where: { id: b.id } });
        } else {
          await prisma.stockBalance.update({ where: { id: b.id }, data: { productId: survivor.id } });
        }
      }
      await prisma.product.delete({ where: { id: dup.id } });
      merged += 1;
      console.log(`  · 合并重复型号：${dup.sku}「${dup.name}」→ 并入 ${survivor.sku}「${survivor.name}」`);
    }

    // 2. survivor 的 specKey 必须落库（createMany 的批量插入不带列默认值，这里统一补）
    if (survivor.specKey !== key) {
      await prisma.product.update({ where: { id: survivor.id }, data: { specKey: key } });
      filled += 1;
    }
  }

  console.log(`完成：回填 ${filled} 条 specKey，合并裂号商品 ${merged} 条。`);
}

main()
  .catch((err) => {
    console.error('回填失败：', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
