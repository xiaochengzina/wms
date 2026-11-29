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
import { Prisma } from '@prisma/client';
import type {Tx} from '../db.ts';

export interface CapacityCheck {
  /** 目标库位；null（未归位）永远不受限 */
  locationId: string | null;
  /** 要进去几台 */
  need: number;
  /** 这些机器算作"本来就在位"（同库位内移动时不该把自己算成新增） */
  excludeSerialIds?: string[];
  /** 出错信息里带上是哪张单，仓管才知道是谁的动作被拦了 */
  orderNo?: string;
}

export async function assertLocationCapacity(tx: Tx, c: CapacityCheck): Promise<void> {
  if (!c.locationId || c.need <= 0) return;

  const loc = await tx.location.findUnique({
    where: { id: c.locationId },
    select: { code: true, name: true, capacity: true },
  });
  // 没设上限 = 无限制；库位查不到交给上层校验存在性，这里不越权报错
  if (!loc || loc.capacity == null) return;

  const where: Prisma.SerialItemWhereInput = { locationId: c.locationId, status: 'IN_STOCK' };
  if (c.excludeSerialIds?.length) where.id = { notIn: c.excludeSerialIds };
  const occupied = await tx.serialItem.count({ where });

  if (occupied + c.need > loc.capacity) {
    const over = occupied + c.need - loc.capacity;
    throw conflict(
      `库位「${loc.code} ${loc.name}」限容 ${loc.capacity} 台，已放 ${occupied} 台，` +
        `本次要进 ${c.need} 台，会超出 ${over} 台${c.orderNo ? `（单据 ${c.orderNo}）` : ''}。` +
        `请先从该库位移出机器，或换个库位。`,
    );
  }
}
