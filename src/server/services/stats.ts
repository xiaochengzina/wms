import { prisma } from '../db.ts';

/**
 * 在库机型统计。
 *
 * 细分维度：
 *   默认     型号 + CPU + 显卡（"同一款机器的同一种配置"）
 *   可选+内存 / +硬盘：进一步按内存、硬盘拆开
 *
 * 为什么分组在内存里做而不是 SQL GROUP BY：
 * 型号、CPU、显卡这些字段在 Product 表上，而数量在 SerialItem 表上，跨表分组要写原生 SQL；
 * 在库机器量级（几百到几千台）下，拉出来分组既简单又灵活，还能顺带算成本。
 */
export interface ModelGroup {
  name: string;
  cpu: string;
  gpu: string;
  ram: string;
  disk: string;
  qty: number;
  costCents: number;
}

export interface ModelStatsOptions {
  warehouseId?: string;
  byRam?: boolean;
  byDisk?: boolean;
  /** 初步筛选：子串匹配（与 /stock/serials 的 model/cpu/gpu 同一套口径，SQLite 下 ASCII 不分大小写） */
  model?: string;
  cpu?: string;
  gpu?: string;
}

/** 与 Prisma `contains` 对齐的子串匹配：空值不匹配任何条件，比较前统一小写 */
const has = (haystack: string, needle?: string) =>
  !needle || haystack.toLowerCase().includes(needle.toLowerCase());

export async function computeModelStats(opts: ModelStatsOptions = {}) {
  const rows = await prisma.serialItem.findMany({
    where: {
      status: 'IN_STOCK',
      ...(opts.warehouseId ? { warehouseId: opts.warehouseId } : {}),
    },
    select: {
      costCents: true,
      product: { select: { name: true, cpu: true, gpu: true, ram: true, disk: true } },
    },
  });

  const map = new Map<string, ModelGroup>();

  for (const r of rows) {
    const p = r.product;
    const name = p?.name ?? '未知型号';
    const cpu = p?.cpu ?? '';
    const gpu = p?.gpu ?? '';
    // 筛选在分组之前做，所以 totalQty / totalCostCents / groups 都是"筛选后"的数 ——
    // 界面上的合计与导出的合计行必须跟着筛选条件走，否则"所见非所得"
    if (!has(name, opts.model) || !has(cpu, opts.cpu) || !has(gpu, opts.gpu)) continue;
    const ram = opts.byRam ? (p?.ram ?? '') : '';
    const disk = opts.byDisk ? (p?.disk ?? '') : '';

    const key = [name, cpu, gpu, ram, disk].join('\u0001');
    let g = map.get(key);
    if (!g) {
      g = { name, cpu, gpu, ram, disk, qty: 0, costCents: 0 };
      map.set(key, g);
    }
    g.qty += 1;
    g.costCents += r.costCents ?? 0;
  }

  const items = [...map.values()];
  const totalQty = items.reduce((s, i) => s + i.qty, 0);
  const totalCostCents = items.reduce((s, i) => s + i.costCents, 0);

  return { items, totalQty, totalCostCents, groups: items.length };
}
