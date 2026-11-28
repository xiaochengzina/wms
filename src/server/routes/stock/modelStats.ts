/**
 * routes/stock.ts 的 handler 实现，从那里搬过来 —— 注册语句仍在原文件，
 * 这样 test:docs 的端点识别不用扩（它只扫顶层路由文件）。
 */
import type { FastifyRequest } from 'fastify';
import { listQuery } from '../../lib/http.ts';
import type { Sheet } from '../../lib/sheet.ts';
import { computeModelStats } from '../../services/stats.ts';

export async function buildModelSheet(opts: {
  warehouseId?: string;
  byRam: boolean;
  byDisk: boolean;
  sort?: string;
  model?: string;
  cpu?: string;
  gpu?: string;
}): Promise<Sheet> {
  const stats = await computeModelStats({
    warehouseId: opts.warehouseId,
    byRam: opts.byRam,
    byDisk: opts.byDisk,
    model: opts.model,
    cpu: opts.cpu,
    gpu: opts.gpu,
  });
  const items = [...stats.items].sort((a, b) =>
    opts.sort === 'asc' ? a.qty - b.qty || a.name.localeCompare(b.name) : b.qty - a.qty || a.name.localeCompare(b.name),
  );

  const header = ['型号', 'CPU', '显卡'];
  const widths = [34, 16, 16];
  if (opts.byRam) {
    header.push('内存');
    widths.push(10);
  }
  if (opts.byDisk) {
    header.push('硬盘');
    widths.push(14);
  }
  header.push('在库数量', '占比(%)', '在库成本(元)');
  widths.push(10, 10, 14);

  const rows: (string | number)[][] = items.map((i) => {
    const row: (string | number)[] = [i.name, i.cpu || '—', i.gpu || '核显'];
    if (opts.byRam) row.push(i.ram || '');
    if (opts.byDisk) row.push(i.disk || '');
    row.push(
      i.qty,
      stats.totalQty ? Number(((i.qty / stats.totalQty) * 100).toFixed(1)) : 0,
      Number((i.costCents / 100).toFixed(2)),
    );
    return row;
  });

  // 合计行：前面留空，最后三列填合计数
  const emptyLead = header.length - 3;
  rows.push([
    '合计',
    ...Array(Math.max(0, emptyLead - 1)).fill(''),
    stats.totalQty,
    100,
    Number((stats.totalCostCents / 100).toFixed(2)),
  ]);

  return { name: '在库机型统计', header, widths, rows };
}

export async function modelStatsHandler(req: FastifyRequest) {
  const q = listQuery(req);
  const byRam = q.byRam === '1' || q.byRam === 'true';
  const byDisk = q.byDisk === '1' || q.byDisk === 'true';

  const stats = await computeModelStats({
    warehouseId: q.warehouseId,
    byRam,
    byDisk,
    model: q.model?.trim() || undefined,
    cpu: q.cpu?.trim() || undefined,
    gpu: q.gpu?.trim() || undefined,
  });
  const items = [...stats.items].sort((a, b) =>
    q.sort === 'asc' ? a.qty - b.qty || a.name.localeCompare(b.name) : b.qty - a.qty || a.name.localeCompare(b.name),
  );

  return {
    ...stats,
    items,
    byRam,
    byDisk,
    sort: q.sort === 'asc' ? 'asc' : 'desc',
  };
}
