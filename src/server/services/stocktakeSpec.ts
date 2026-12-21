import { z } from 'zod';
import { prisma } from '../db.ts';
import { specProductWhere, normalizeSpecFilter, type SpecFilter } from '../lib/spec-filter.ts';

/**
 * 专项盘点的取数与分组（`routes/stocktakes.ts` 只调用，逻辑收在这里）。
 *
 * 专项盘点 = 在「仓库 ×（可选）库位」之上再叠一层配置筛选。筛选谓词与库位查询
 * 共用 `lib/spec-filter.ts` 那一份，绝不在这里再写一遍 contains。
 */

/** 建单入参里的筛选部分；五项全空就是普通盘点 */
export const specFilterSchema = z.object({
  model: z.string().trim().max(60).optional().nullable(),
  cpu: z.string().trim().max(60).optional().nullable(),
  gpu: z.string().trim().max(60).optional().nullable(),
  ram: z.string().trim().max(60).optional().nullable(),
  disk: z.string().trim().max(60).optional().nullable(),
});

export type SpecFilterBody = z.infer<typeof specFilterSchema>;

/** 落库用的列名（与 schema 一致） */
export function filterColumns(f: SpecFilter | null) {
  return {
    filterModel: f?.model ?? null,
    filterCpu: f?.cpu ?? null,
    filterGpu: f?.gpu ?? null,
    filterRam: f?.ram ?? null,
    filterDisk: f?.disk ?? null,
  };
}

/** 从落库的列还原成筛选对象（详情/扫码都要用） */
export function filterFromRow(r: {
  filterModel: string | null;
  filterCpu: string | null;
  filterGpu: string | null;
  filterRam: string | null;
  filterDisk: string | null;
}): SpecFilter | null {
  return normalizeSpecFilter({
    model: r.filterModel,
    cpu: r.filterCpu,
    gpu: r.filterGpu,
    ram: r.filterRam,
    disk: r.filterDisk,
  });
}

/** 在库机器的查询条件：仓库 +（可选）库位 +（可选）配置 */
export function inStockWhere(warehouseId: string, locationId?: string | null, filter?: SpecFilter | null) {
  const where: Record<string, unknown> = { status: 'IN_STOCK', warehouseId };
  if (locationId) where.locationId = locationId;
  if (filter) {
    const productWhere = specProductWhere(filter);
    if (Object.keys(productWhere).length) where.product = productWhere;
  }
  return where;
}

export interface LocationHint {
  id: string;
  code: string;
  name: string;
  qty: number;
}

/**
 * 建单前的预览：这批一共几台、分布在哪些库位各几台。
 *
 * 为什么单独一个端点而不是让前端拉 `/stock/serials` 自己数：那个接口一次最多 500 行
 * （`LIMITS.pageSizeMax`），专项命中上千台时前端数出来的是**截断后的假分布**，
 * 而且要把 500 条明细全下载一遍。这里一次聚合查询，返回的就是要跑的那几排架子。
 */
export async function previewSpecMatch(warehouseId: string, locationId: string | null, filter: SpecFilter | null) {
  const rows = await prisma.serialItem.findMany({
    where: inStockWhere(warehouseId, locationId, filter),
    select: {
      locationId: true,
      location: { select: { id: true, code: true, name: true } },
    },
  });
  const byLoc = new Map<string, LocationHint>();
  let unassigned = 0;
  for (const r of rows) {
    if (!r.location) {
      unassigned += 1;
      continue;
    }
    const cur = byLoc.get(r.location.id) ?? { ...r.location, qty: 0 };
    cur.qty += 1;
    byLoc.set(r.location.id, cur);
  }
  return {
    qty: rows.length,
    locationCount: byLoc.size,
    // 按库位编码排：仓管就是照着这个顺序走的
    locations: [...byLoc.values()].sort((a, b) => a.code.localeCompare(b.code, 'zh-CN')),
    unassigned,
  };
}

/**
 * 盘点中的库位导航：每个格子「应盘几台 / 还剩几台没扫」。
 *
 * 库位取的是机器**当前**所在格（`SerialItem.locationId`），不是建单时的快照——
 * 盘点过程中把机器挪走了，提示就该指向新的格子，否则人按提示去旧格子找不到机器，
 * 只会以为系统漏记。没挂库位的归到 `unassigned`。
 */
export async function remainingByLocation(stocktakeId: string) {
  const items = await prisma.stocktakeItem.findMany({
    where: { stocktakeId, expected: true },
    select: { sn: true, scannedAt: true },
  });
  if (items.length === 0) return { locations: [] as (LocationHint & { scanned: number })[], unassigned: 0 };

  const serials = await prisma.serialItem.findMany({
    where: { sn: { in: items.map((i) => i.sn) } },
    select: { sn: true, location: { select: { id: true, code: true, name: true } } },
  });
  const locBySn = new Map(serials.map((s) => [s.sn, s.location]));

  const byLoc = new Map<string, LocationHint & { scanned: number }>();
  let unassigned = 0;
  let unknown = 0;
  for (const it of items) {
    const loc = locBySn.get(it.sn);
    const hit = !!it.scannedAt;
    if (!locBySn.has(it.sn)) {
      // 建单之后这台被撤销/删档了：它既不在任何格子里，也不算"还剩几台"
      unknown += 1;
      continue;
    }
    if (!loc) {
      unassigned += 1;
      continue;
    }
    const cur = byLoc.get(loc.id) ?? { ...loc, qty: 0, scanned: 0 };
    cur.qty += 1;
    if (hit) cur.scanned += 1;
    byLoc.set(loc.id, cur);
  }

  const locations = [...byLoc.values()].sort((a, b) => {
    // 没盘完的排前面，同组内按库位编码——手机上一屏就能看出下一格去哪
    const da = a.qty - a.scanned > 0 ? 0 : 1;
    const db = b.qty - b.scanned > 0 ? 0 : 1;
    return da - db || a.code.localeCompare(b.code, 'zh-CN');
  });
  return { locations, unassigned, unknown };
}
