/**
 * 库位容量上限的统一把关。
 *
 * 语义：**只数这个库位上的在库机器**（`status = IN_STOCK`）。出库会把库位清空，
 * 所以"挂着库位"和"在库里"是同一件事，借出/送修/已售的机器不占容量。
 *
 * 只在机器**进入**库位的那一刻拦：入库确认、移库、撤销出库归位。
 * 不做存量清理 —— 管理员把上限从 10 改成 5，已经在架上的 8 台不会被赶走，
 * 但再也塞不进新的（改上限是收紧规则，不是下一次批量搬家的指令）。
 *
 * 为什么放在确认而不是放在建草稿：草稿不占库存，两张草稿都填同一个满库位时，
 * 前一张确认成功后，后一张必须确认失败 —— 校验点只有落在"真正记账的那一刻"才不会说谎。
 * 界面上仍会显示剩余容量，所以正常操作不会撞上去。
 */
import { conflict } from '../lib/http.ts';
import type {Tx} from '../db.ts';

export interface CapacityCheck {
  /** 目标库位；null（未归位）永远不受限 */
  locationId: string | null;
  /** 要进去几台 */
  need: number;
  /** 出错信息里带上是哪张单，仓管才知道是谁的动作被拦了 */
  orderNo?: string;
}

/** 超容时那句提示只有一个出处，别在批量路径里再抄一遍文案 */
function overCapacity(loc: { code: string; name: string }, capacity: number, occupied: number, need: number, orderNo?: string): never {
  const over = occupied + need - capacity;
  throw conflict(
    `库位「${loc.code} ${loc.name}」限容 ${capacity} 台，已放 ${occupied} 台，` +
      `本次要进 ${need} 台，会超出 ${over} 台${orderNo ? `（单据 ${orderNo}）` : ''}。` +
      `请先从该库位移出机器，或换个库位。`,
  );
}

export async function assertLocationCapacity(tx: Tx, c: CapacityCheck): Promise<void> {
  if (!c.locationId || c.need <= 0) return;

  const loc = await tx.location.findUnique({
    where: { id: c.locationId },
    select: { code: true, name: true, capacity: true },
  });
  // 没设上限 = 无限制；库位查不到交给上层校验存在性，这里不越权报错
  if (!loc || loc.capacity == null) return;

  const occupied = await tx.serialItem.count({ where: { locationId: c.locationId, status: 'IN_STOCK' } });

  if (occupied + c.need > loc.capacity) overCapacity(loc, loc.capacity, occupied, c.need, c.orderNo);
}

/**
 * 一批机器各回各格：`库位 id → 这次要进几台`。
 *
 * 为什么要单独一个批量入口（而不是让调用方在循环里逐台调 `assertLocationCapacity`）：
 * 逐台就是"每台两次查询"，8000 台是 16000 次往返，而这些都发生在**同一个写事务**里 ——
 * 写队列只有一个写者（见 `services/writeQueue.ts`），这几十秒里全系统的写都在排队。
 * 这里一次 `findMany` 拿上限、一次 `groupBy` 拿占用。
 *
 * 判定和逐台完全等价：同库位的台数合并成 `occupied + total > capacity`，
 * 而"前缀超了"与"总数超了"是同一件事（占用数只会随本轮归位单调增长）。
 * 差别只在提示里的"本次要进 N 台"是整批台数 —— 那才是仓管要知道的信息。
 */
export async function assertLocationCapacityMany(
  tx: Tx,
  needByLocation: Map<string, number>,
  orderNo?: string,
): Promise<void> {
  const ids = [...needByLocation.keys()];
  if (!ids.length) return;

  const rows = await tx.location.findMany({
    where: { id: { in: ids } },
    select: { id: true, code: true, name: true, capacity: true },
  });
  // 按库位码定序：多格同时超容时报哪一格本来看遍历顺序，定序后同一份数据每次报同一格
  const capped = rows.filter((l): l is typeof l & { capacity: number } => l.capacity != null).sort((a, b) => a.code.localeCompare(b.code));
  if (!capped.length) return;

  const counts = await tx.serialItem.groupBy({
    by: ['locationId'],
    where: { locationId: { in: capped.map((l) => l.id) }, status: 'IN_STOCK' },
    _count: { _all: true },
  });
  const occupiedBy = new Map(counts.map((c) => [c.locationId, c._count._all]));

  for (const loc of capped) {
    const need = needByLocation.get(loc.id) ?? 0;
    const occupied = occupiedBy.get(loc.id) ?? 0;
    if (occupied + need > loc.capacity) overCapacity(loc, loc.capacity, occupied, need, orderNo);
  }
}
