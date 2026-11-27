/**
 * 单据明细上的序列号（`InboundSerial` / `OutboundSerial`）。
 *
 * 取代原来的 `InboundLine.snList` / `OutboundLine.snList` JSON 字符串列。搬过来要解决三件事：
 *   1. 查询：「这台机器被哪些单子占着」以前只能对字符串做 `contains` 全表扫；
 *   2. `JSON.parse` 散在十几处，任何一处忘了 try/catch 就是一個 500；
 *   3. **占位**：`heldSn` 上有唯一索引，两张草稿写同一台机器会被数据库当场拒掉，
 *      而不是像以前那样到确认时才拦（那时人已经把码扫过一遍了）。
 *
 * 占位只在 DRAFT 期间生效：确认或作废后 `heldSn` 置 null（SQLite 唯一索引不约束 NULL）。
 */
import { prisma } from '../db.ts';

/**
 * 把一行已经解析好的序列号数组转成子表的 create 数据。
 * `hold=true` 表示这张单还是草稿，需要在 `heldSn` 上占位。
 *
 * 这里**故意不接受"原始输入"**（数组或粘贴文本）：解析函数 `parseSnList` 住在 stock.ts，
 * 而 stock.ts 又要用本模块的 releaseHolds —— 引过来就是循环 import。
 * 调用方（normalizeLines）本来就已经解析过一遍，传数组既没有重复工作也没有环。
 */
export function serialCreates(sns: string[], hold = true) {
  return sns.map((sn) => ({ sn, heldSn: hold ? sn : null }));
}

/** 读一条明细行的序列号（顺序按写入顺序，同以前 snList 数组的顺序一致） */
export function lineSns(line?: { serials?: { sn: string }[] } | null): string[] {
  return (line?.serials ?? []).map((s) => s.sn);
}

/**
 * 查这些序列号是否已被**同方向**的其它草稿占用，返回可以拼进错误信息的那一条。
 *
 * 先查再写不是为了省掉唯一索引 —— 索引仍然是并发下的最终防线（`P2002` 会被路由翻成 409）。
 * 先查是为了能说出"被哪张单占着"：只报"已存在"的话，仓管得自己翻草稿列表去找。
 */
export async function findDraftHold(
  direction: 'IN' | 'OUT',
  sns: string[],
  excludeOrderId?: string,
): Promise<{ sn: string; orderNo: string } | null> {
  if (sns.length === 0) return null;
  const where = { heldSn: { in: sns }, ...(excludeOrderId ? { line: { orderId: { not: excludeOrderId } } } : {}) };
  if (direction === 'IN') {
    const hit = await prisma.inboundSerial.findFirst({ where, include: { line: { select: { order: { select: { orderNo: true } } } } } });
    return hit ? { sn: hit.sn, orderNo: hit.line.order.orderNo } : null;
  }
  const hit = await prisma.outboundSerial.findFirst({ where, include: { line: { select: { order: { select: { orderNo: true } } } } } });
  return hit ? { sn: hit.sn, orderNo: hit.line.order.orderNo } : null;
}

/** 确认或作废之后释放占位（账已落到流水上，或者单子已经不作数了） */
export async function releaseHolds(tx: any, direction: 'IN' | 'OUT', orderId: string) {
  if (direction === 'IN') {
    await tx.inboundSerial.updateMany({ where: { line: { orderId }, heldSn: { not: null } }, data: { heldSn: null } });
  } else {
    await tx.outboundSerial.updateMany({ where: { line: { orderId }, heldSn: { not: null } }, data: { heldSn: null } });
  }
}
