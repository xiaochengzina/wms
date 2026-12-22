/**
 * 出库行的「价格」与「备注」取自**这台机器**，不是那张出库单（0.2.2 他点名的口径）。
 *
 * 单独一片的理由：`query.ts` 管"三个数据源怎么筛、怎么合并、怎么数"，
 * 而这里是"按页把 SN 回查一次机器档案"这件独立的事 —— 它要连 `SerialItem`，
 * 与单据表没有任何关系。混在 `query.ts` 里会把那个文件顶过 400 行软上限。
 *
 * 为什么不能靠 include 连表：`OutboundSerial` 与机器表**没有外键**
 * （只存 `sn`，草稿期还要靠 `heldSn` 占唯一索引），Prisma 连不出来，只能批量回查。
 */
import { prisma } from '../../db.ts';
import { chunk, IN_CHUNK } from '../../services/stock/shared.ts';
import type { HistoryRow } from './row.ts';

/**
 * 出库行改成**这台机器自己的**价格与备注（0.2.2 他点名的口径）。
 *
 * 为什么不是读明细行：出库明细上的金额是**售价**、备注是**出库单上填的**，
 * 而这一页要回答的是"这台机器当时多少钱进来的、身上挂着什么说明"。
 * 出库页现在也不再给备注输入框 —— 备注跟着机器走，不跟着单据走。
 *
 * `OutboundSerial` 与机器表**没有外键**（只存 `sn`，草稿期还要靠 `heldSn` 占唯一索引），
 * 所以这里按页做一次批量回查，而不是在 include 里连表。
 * 机器档案被删（正常不会发生，撤销只把 SN 转 VOIDED）时保留明细上原来的值，不写空。
 */
export async function attachMachineFacts(rows: HistoryRow[]): Promise<void> {
  const sns = [...new Set(rows.filter((r) => r.direction === 'OUT' && r.sn).map((r) => String(r.sn)))];
  if (!sns.length) return;
  const facts = new Map<string, { costCents: number; remark: string | null }>();
  for (const part of chunk(sns, IN_CHUNK)) {
    const list = await prisma.serialItem.findMany({
      where: { sn: { in: part } },
      select: { sn: true, costCents: true, remark: true },
    });
    for (const s of list) facts.set(s.sn, { costCents: s.costCents, remark: s.remark });
  }
  for (const r of rows) {
    if (r.direction !== 'OUT' || !r.sn) continue;
    const f = facts.get(r.sn);
    if (!f) continue;
    r.amountCents = f.costCents;
    r.remark = f.remark || r.remark || '';
  }
}
