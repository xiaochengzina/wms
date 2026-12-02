import { ORDER_STATUS } from '../../../shared/constants.ts';
import { specLine } from '../../../shared/spec.ts';
import type { Sheet } from '../../lib/sheet.ts';
import type { HistoryRow } from './row.ts';
import type { MoveBatch } from './moves.ts';

/**
 * 历史记录导出的"表格形状"一侧：表头、列宽、每行取哪些字段。
 *
 * 单独一块的理由很具体：导出与列表**必须同筛选、同排序**，但两者的差异恰好只在
 * "怎么摆成一张表"。把这段留在路由里，改一次列宽就要滚过取数与 SQL；
 * 反过来，取数改了忘记同步表头（比如新增 bookedAt）也不会有任何信号 ——
 * 表现在这里，至少 diff 只看这一屏。
 */

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * 导出表里的时间一律**精确到秒**。
 *
 * 理由不是"看着专业"：一台一行之后，同一张单拆出来的几十行靠的就是"同一秒"来表明
 * 它们是同一次操作；只到分的话，两批相邻的单子会看着像一次，拆行的意义就没了。
 */
export function timeText(v: string | Date): string {
  const d = new Date(v);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function buildHistorySheet(merged: HistoryRow[]): Sheet {
  return {
    name: '出入库记录',
    header: [
      '业务日期',
      '操作时间',
      '方向',
      '单号',
      '类型',
      '状态',
      '型号',
      '配置',
      '序列号',
      '同单序次',
      '该单台数',
      '金额(元)',
      '仓库',
      '操作人',
      '往来单位',
      '入库人',
      '备注',
    ],
    widths: [12, 20, 8, 18, 12, 10, 30, 30, 26, 10, 10, 12, 10, 10, 20, 12, 24],
    rows: merged.map((r) => [
      // 业务日期 = 单据上的入库/出库日期（补录的历史单以它为准）
      timeText(r.bizDate).slice(0, 10),
      // 操作时间 = 系统里真正点确认的那一刻（草稿没确认过 = 录入时刻），一台一行、同单同一秒
      timeText(r.confirmedAt ?? r.createdAt),
      r.direction === 'IN' ? '入库' : '出库',
      r.orderNo,
      r.typeLabel,
      ORDER_STATUS[r.status as keyof typeof ORDER_STATUS]?.label ?? r.status,
      r.product?.name ?? '',
      r.product ? specLine(r.product) : '',
      // 没有序列号的单（草稿只填台数、老库历史单）留空，让 Excel 里能筛出这一批
      r.sn ?? '',
      r.sn ? r.snIndex : '',
      r.snCount,
      // 单台金额；这一行没有机子时是整单合计（口径见 expandOrder 第③条）
      Number((r.amountCents / 100).toFixed(2)),
      r.warehouse,
      r.operator,
      r.partner,
      r.handler ?? '',
      r.remark,
    ]),
  };
}

export function buildMoveSheet(items: MoveBatch[]): Sheet {
  return {
    name: '库位移动记录',
    header: ['时间', '操作人', '从', '到', '台数', '序列号', '仓库'],
    widths: [20, 12, 18, 18, 8, 40, 12],
    rows: items.map((m) => [timeText(m.at), m.operator, m.from, m.to, m.count, m.sns.join(' '), m.warehouse]),
  };
}
