import { ORDER_STATUS } from '../../../shared/constants.ts';
import {
  ALL_COLUMNS,
  DAILY_REPORTS,
  exportColumnsOf,
  HISTORY_DIRECTION_LABELS,
  HISTORY_STATUS_LABELS,
  type DailyReportKind,
} from '../../../shared/history-columns.ts';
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

/**
 * 导出表里每一列**取什么值**，按 `HISTORY_EXPORT_COLUMNS` 的表头 keyed。
 *
 * 为什么 keyed 成一张表而不是继续写成一个数组：加"隐藏列"之后，表头、列宽、
 * 每一行的单元格必须**一起**少同一列。原来三份是并列的位置数组
 * （header / widths / rows.map 里 17 个表达式），删一处忘一处就是"表头 16 个、数据 17 个"
 * 那种错位的表 —— 它不报错，只是每一列都往左挪一格。
 */
const CELL: Record<string, (r: HistoryRow) => string | number> = {
  // 业务日期 = 单据上的入库/出库日期（补录的历史单以它为准）
  业务日期: (r) => timeText(r.bizDate).slice(0, 10),
  // 操作时间 = 系统里真正点确认的那一刻（草稿没确认过 = 录入时刻），一台一行、同单同一秒
  操作时间: (r) => timeText(r.confirmedAt ?? r.createdAt),
  // 库内操作既不是进也不是出（那一行写「库内」），三种方向一张表，别再套一层三元
  方向: (r) => HISTORY_DIRECTION_LABELS[r.direction] ?? r.direction,
  单号: (r) => r.orderNo,
  类型: (r) => r.typeLabel,
  状态: (r) =>
    ORDER_STATUS[r.status as keyof typeof ORDER_STATUS]?.label
    ?? HISTORY_STATUS_LABELS[r.status] ?? r.status,
  型号: (r) => r.product?.name ?? '',
  // 「配置」对库内操作那一行 = **那一次改完之后的配置**（不是这台机器现在的），口径见 edits.ts
  配置: (r) => (r.product ? specLine(r.product) : ''),
  // 没有序列号的单（草稿只填台数、老库历史单）留空，让 Excel 里能筛出这一批
  序列号: (r) => r.sn ?? '',
  同单序次: (r) => (r.sn ? r.snIndex : ''),
  该单台数: (r) => r.snCount,
  // 单台金额；这一行没有机子时是整单合计（口径见 expandOrder 第③条）。
  // null = 这一行不涉及金额（库内操作），导出留空而不是 0 —— 0 会被求和、会被当成"这台不值钱"
  '金额(元)': (r) => (r.amountCents == null ? '' : Number((r.amountCents / 100).toFixed(2))),
  仓库: (r) => r.warehouse,
  操作人: (r) => r.operator,
  往来单位: (r) => r.partner,
  入库人: (r) => r.handler ?? '',
  备注: (r) => r.remark,
};

/**
 * 取某一列的值。清单里新增一列却忘了在这里加取值时，**指名道姓地炸**，
 * 而不是让那一格静默变空（空表头的导出会被当成"系统少了一列数据"来报）。
 * 单元测试里那条"逐个键都验一遍同长同序"会先一步跑到它。
 */
function cellOf(header: string, r: HistoryRow): string | number {
  const fn = CELL[header];
  if (!fn) throw new Error(`导出列「${header}」在 sheets.ts 里没有对应的取值函数`);
  return fn(r);
}

/**
 * 拼出导出用的那张表。
 *
 * @param hidden 界面上被勾掉的列（键见 `HISTORY_SCREEN_COLUMNS`）。
 *               这些列在导出里**一起消失**，包括只在导出里成对出现的「同单序次 / 该单台数」；
 *               而「业务日期 / 往来单位」没有界面列可对应，不受影响。
 */
export function buildHistorySheet(merged: HistoryRow[], hidden: string[] = []): Sheet {
  const cols = exportColumnsOf(hidden);
  return {
    name: '出入库记录',
    header: cols.map((c) => c.header),
    widths: cols.map((c) => c.width),
    rows: merged.map((r) => cols.map((c) => cellOf(c.header, r))),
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

/**
 * 日报表（每日入库表 / 每日出货表）。
 *
 * **不另写一份列清单**：先按 `DAILY_REPORTS[kind].keep` 把不要的列交给
 * `buildHistorySheet` 去藏（走的是与「隐藏列」完全同一条路径），再在结果前面加一列序号、
 * 末尾加一行合计。这样"界面勾掉的列导出也没有"这句话对日报同样成立，
 * 而两张表的列差异只剩 `shared/history-columns.ts` 里那一份 `keep`。
 */
export function buildDailySheet(rows: HistoryRow[], kind: DailyReportKind, hidden: string[] = []): Sheet {
  const cfg = DAILY_REPORTS[kind];
  const keep = cfg.keep as readonly string[];
  // 日报自己的固定列集先"藏掉"其余全部，再叠上界面上勾掉的那些 ——
  // 走的是与「导出 Excel」完全同一条 `hidden` 通道，所以"勾掉的列文件里也没有"这句话
  // 对两张日报表同样成立（他 2026-12-22 补的这条要求）。
  const hide = [...ALL_COLUMNS.map((c) => c.key).filter((k) => !keep.includes(k)), ...hidden];
  const base = buildHistorySheet(rows, hide);
  const header = ['序号', ...base.header];
  const moneyIdx = header.indexOf('金额(元)');
  const totalCents = rows.reduce((a, r) => a + (r.amountCents ?? 0), 0);
  const totalRow: (string | number)[] = header.map((_h, i) => {
    if (i === 0) return `共 ${rows.length} 台`;
    // 金额合计：日报的最后一行通常就是要报给对方的那个总数
    if (i === moneyIdx) return Number((totalCents / 100).toFixed(2));
    return '';
  });
  return {
    name: cfg.label,
    header,
    widths: [7, ...base.widths],
    rows: [...base.rows.map((r, i) => [i + 1, ...r] as (string | number)[]), totalRow],
  };
}
