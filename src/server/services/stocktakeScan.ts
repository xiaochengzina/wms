import { badRequest } from '../lib/http.ts';
import { claimDraft } from './orderSerials.ts';
import { specProductWhere, specLabel, type SpecFilter } from '../lib/spec-filter.ts';
import type { Tx } from '../db.ts';

/**
 * 盘点扫码的那一段写逻辑（从 `routes/stocktakes.ts` 搬出来）。
 *
 * 搬的理由很实在：加了专项盘点的"拦下不符合条件的机器"之后，这个 handler 让路由文件
 * 顶破了 400 行软上限。切法沿用本仓库既有的那一刀——**端点注册留在路由里**
 * （`docs-drift-check` 静态扫的就是路由文件的字面量），实现放到服务层。
 */

export interface ItemLike {
  expected: boolean;
  scannedAt: Date | null;
}

/** 盘点的五个汇总数：应盘 / 已扫 / 已扫且在应盘里 / 未盘到 / 多出来的 */
export function summarize(items: ItemLike[]) {
  const expected = items.filter((i) => i.expected).length;
  const scanned = items.filter((i) => i.scannedAt).length;
  const scannedExpected = items.filter((i) => i.expected && i.scannedAt).length;
  const missing = items.filter((i) => i.expected && !i.scannedAt).length;
  const extra = items.filter((i) => !i.expected && i.scannedAt).length;
  return { expected, scanned, scannedExpected, missing, extra };
}

export interface ScanResult {
  updated: number;
  added: number;
  rejected: { sn: string; label: string }[];
  stat: ReturnType<typeof summarize>;
}

/**
 * 在事务内登记一批扫到的序列号。
 *
 * `filter` 非空 = 专项盘点：扫到**系统里有、但不符合本次条件**的机器时拦下来并说明它是什么，
 * 不记为盘盈；系统里根本没有的仍按盘盈记（那才是真多出来的机器）。
 */
export async function scanItems(
  tx: Tx,
  stocktake: { id: string; filter: SpecFilter | null },
  sns: string[],
  now: Date,
): Promise<ScanResult> {
  // 路由里那句 `st.status !== 'DRAFT'` 读在事务外，挡不住"我扫的同时别人点了结束"：
  // 真到这一步，一张已 DONE 的单会被追加明细、`scannedCount` 也不再等于明细行数。
  // 所以事务内用条件 UPDATE 再抢一次状态。
  if (!(await claimDraft(tx, 'stocktake', stocktake.id))) {
    throw badRequest('这单在这期间已结束或作废，不能再登记扫码');
  }

  const existing = await tx.stocktakeItem.findMany({ where: { stocktakeId: stocktake.id, sn: { in: sns } } });
  const bySn = new Map(existing.map((i) => [i.sn, i]));

  // 已有的：一条 updateMany 批量标记（原来是 for 循环逐条 update，既是 N 次往返也不是原子操作）
  const mark = await tx.stocktakeItem.updateMany({
    where: { stocktakeId: stocktake.id, sn: { in: sns }, scannedAt: null },
    data: { scannedAt: now },
  });

  const missingSns = sns.filter((sn) => !bySn.has(sn));
  const rejected: { sn: string; label: string }[] = [];
  let added = 0;

  if (missingSns.length) {
    const serials = await tx.serialItem.findMany({
      where: { sn: { in: missingSns } },
      include: { product: { select: { id: true, name: true, cpu: true, gpu: true, ram: true, disk: true } } },
    });
    const serialBySn = new Map(serials.map((s) => [s.sn, s]));

    // 专项判定复用建单时同一个 `specProductWhere` 再查一次库，
    // 而不是在这里再写一遍 JS 版匹配——两份实现迟早分叉
    let inScope: Set<string> | null = null;
    if (stocktake.filter) {
      const matched = await tx.serialItem.findMany({
        where: { sn: { in: missingSns }, product: specProductWhere(stocktake.filter) },
        select: { sn: true },
      });
      inScope = new Set(matched.map((m) => m.sn));
    }

    const toAdd: string[] = [];
    for (const sn of missingSns) {
      const s = serialBySn.get(sn);
      if (!s) {
        toAdd.push(sn); // 系统里没这台：真盘盈
        continue;
      }
      if (inScope && !inScope.has(sn)) {
        rejected.push({ sn, label: specLabel(s.product) });
        continue;
      }
      toAdd.push(sn);
    }

    if (toAdd.length) {
      const created = await tx.stocktakeItem.createMany({
        data: toAdd.map((sn) => {
          const s = serialBySn.get(sn);
          return {
            stocktakeId: stocktake.id,
            sn,
            expected: false,
            scannedAt: now,
            productId: s?.productId ?? null,
            productName: s?.product?.name ?? null,
          };
        }),
        // 注：SQLite 的 createMany 不支持 skipDuplicates（Prisma 类型里就是 never），
        // 并发重复提交会撞 (stocktakeId, sn) 唯一约束报 409 —— 与原来逐条 create 的行为一致。
      });
      added = created.count;
    }
  }

  const items = await tx.stocktakeItem.findMany({
    where: { stocktakeId: stocktake.id },
    select: { expected: true, scannedAt: true },
  });
  const stat = summarize(items);
  await tx.stocktake.update({ where: { id: stocktake.id }, data: { scannedCount: stat.scanned } });
  return { updated: mark.count, added, rejected, stat };
}
