/**
 * 归还/返库/退货入库时，把这台机器**当初的入库人**带过来。
 *
 * 为什么需要：机器从借出或维修回来时，开出来的那张「借出归还 / 维修返库」单以前
 * 根本不写入库人。于是"这台机器谁收进来的"这个信息在第一次外借之后就在界面上消失了
 * —— 而标签、出入库记录、导出里那一列都要用它。
 *
 * 取法有三级，顺序即可信度：
 *   1. 这台机器当初那一**行**明细的收货人（批量入库一批可能不止一个人收货，
 *      行级才是逐台的真相）。
 *   2. 机器当前挂着的入库单（`SerialItem.inboundOrderNo`）。
 *      外借期间这个字段**不会被清空**（只有新的入库确认才会覆盖它），
 *      所以在建归还单的那一刻，它指的就是当初那张采购入库单。
 *   3. 万一前两级都读不到（老数据、或这台机器已经进出过好几轮而中间被覆盖过），
 *      退到**以流水为准**：按时间顺序翻这台机器的入库流水，取第一个有入库人的那张单。
 *      流水是唯一真相，单据可能被改被撤，所以不靠 `SerialItem` 上的快照字段。
 */
import { orderHandler } from '../../shared/remark.ts';
import type {Tx} from '../db.ts';

interface SerialLike {
  id: string;
  sn: string;
  inboundOrderNo: string | null;
}

export async function originalInboundHandler(tx: Tx, serial: SerialLike): Promise<string | null> {
  if (serial.inboundOrderNo) {
    const prev = await tx.inboundOrder.findUnique({
      where: { orderNo: serial.inboundOrderNo },
      select: { id: true, handler: true, extra: true, remark: true },
    });
    // 批量入库的收货人落在**明细行**上（一批可能不止一个人收货），所以先读行、再退到单据
    const line = prev
      ? await tx.inboundSerial.findFirst({
          where: { sn: serial.sn, line: { orderId: prev.id } },
          select: { line: { select: { handler: true } } },
        })
      : null;
    const h = line?.line?.handler ?? (prev ? orderHandler(prev) : null);
    if (h) return h;
  }

  // 第 2 级：翻流水。一次多取几条，按时间正序找第一个有入库人的
  const rows = await tx.stockLedger.findMany({
    where: { serialId: serial.id, direction: 'IN' },
    orderBy: { occurredAt: 'asc' },
    select: { bizNo: true },
    take: 20,
  });
  const orderNos = [...new Set(rows.map((r: { bizNo: string | null }) => r.bizNo).filter(Boolean))] as string[];
  if (orderNos.length === 0) return null;
  const orders = await tx.inboundOrder.findMany({
    where: { orderNo: { in: orderNos } },
    select: { orderNo: true, handler: true, extra: true, remark: true },
    orderBy: { createdAt: 'asc' },
  });
  for (const o of orders) {
    const h = orderHandler(o);
    if (h) return h;
  }
  return null;
}
