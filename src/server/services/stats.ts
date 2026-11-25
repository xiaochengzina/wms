import { prisma } from '../db.js';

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
  brand: string;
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
}

export async function computeModelStats(opts: ModelStatsOptions = {}) {
  const rows = await prisma.serialItem.findMany({
    where: {
      status: 'IN_STOCK',
      ...(opts.warehouseId ? { warehouseId: opts.warehouseId } : {}),
    },
    select: {
      costCents: true,
      product: { select: { name: true, brand: true, cpu: true, gpu: true, ram: true, disk: true } },
    },
  });

  const map = new Map<string, ModelGroup>();

  for (const r of rows) {
    const p = r.product;
    const name = p?.name ?? '未知型号';
    const cpu = p?.cpu ?? '';
    const gpu = p?.gpu ?? '';
    const ram = opts.byRam ? (p?.ram ?? '') : '';
    const disk = opts.byDisk ? (p?.disk ?? '') : '';

    const key = [name, cpu, gpu, ram, disk].join('\u0001');
    let g = map.get(key);
    if (!g) {
      g = { name, brand: p?.brand ?? '', cpu, gpu, ram, disk, qty: 0, costCents: 0 };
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
