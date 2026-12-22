/**
 * 「出入库记录」这一页的列清单 —— **界面与导出共用的唯一出处**。
 *
 * 为什么要单独一份：这一页界面上 15 列、导出里 17 列，两边名字还不完全一样
 * （界面的「同单」在导出里是「同单序次 + 该单台数」两列，导出还多带「业务日期」「往来单位」）。
 * 加"隐藏列"之前，这两份顺序与名字只分别住在 `FlowTab.tsx` 与 `routes/history/sheets.ts` 里，
 * 各改各的不会有任何信号 —— 而这次的要求恰恰是**藏掉的列在导出里也不许出现**。
 * 所以把"有哪些列、叫什么、界面对应导出哪几列、哪些不许藏"收在这一份，
 * 界面勾选表、导出表头、后端参数校验三处都从它派生。
 *
 * 两份顺序**故意不同**：`HISTORY_SCREEN_COLUMNS` 是界面上的左右顺序，
 * `HISTORY_EXPORT_COLUMNS` 是 Excel 里的顺序（沿用改版之前的既有顺序，
 * 不因为加了开关就顺手把已经被人拿去筛选/透视的表头顺序打乱）。
 */
import { SERIAL_EDIT_HISTORY } from './serial-edit.ts';

export interface HistoryScreenColumn {
  key: string;
  /** 勾选面板里显示的名字（也是报错时指名的名字） */
  label: string;
  /** 不许隐藏：导出没有这两列就不是流水账了 */
  locked?: boolean;
  /**
   * 这一列**只在导出里有**（界面上没有它，所以隐藏它不影响表格）。
   * 业务日期是这一页的筛选口径、往来单位是单据那边的信息 —— 它们同样该能藏，
   * 否则"藏掉的列在导出里也不许出现"这句话就有两个漏口（2026-12-22 他实测提的）。
   */
  exportOnly?: boolean;
}

/** 界面上的列（左 → 右）。「操作」那一列是按钮，不进清单、也不可隐藏 */
export const HISTORY_SCREEN_COLUMNS: HistoryScreenColumn[] = [
  { key: 'time', label: '操作时间', locked: true },
  { key: 'direction', label: '方向' },
  { key: 'status', label: '状态' },
  { key: 'orderNo', label: '单号' },
  { key: 'type', label: '类型' },
  { key: 'model', label: '型号' },
  { key: 'spec', label: '配置' },
  { key: 'sn', label: '序列号', locked: true },
  { key: 'sameOrder', label: '同单' },
  { key: 'amount', label: '金额' },
  { key: 'warehouse', label: '仓库' },
  { key: 'operator', label: '操作人' },
  { key: 'handler', label: '入库人' },
  { key: 'remark', label: '备注' },
];

/**
 * 界面上没有、但导出里有的两列 —— 也给"隐藏"的入口。
 * 它们不进 `HISTORY_SCREEN_COLUMNS`（那张表同时是界面渲染列的顺序，塞进去会凭空多出两列空表格）。
 */
export const HISTORY_EXPORT_ONLY_COLUMNS: HistoryScreenColumn[] = [
  { key: 'bizDate', label: '业务日期', exportOnly: true },
  { key: 'partner', label: '往来单位', exportOnly: true },
];

export interface HistoryExportColumn {
  /** Excel / CSV 里的表头 */
  header: string;
  /**
   * 对应可隐藏的那一列的键；**省略 = 这一列跟着界面上的哪一列走都不管，恒导出**。
   * 「同单」在界面上是一列、在导出里是两列，所以两列共用 `key: 'sameOrder'`。
   */
  key?: string;
  /** 列宽（字符），沿用既有导出设置 */
  width: number;
}

export const HISTORY_EXPORT_COLUMNS: HistoryExportColumn[] = [
  { header: '业务日期', key: 'bizDate', width: 12 },
  { header: '操作时间', key: 'time', width: 20 },
  { header: '方向', key: 'direction', width: 8 },
  { header: '单号', key: 'orderNo', width: 18 },
  { header: '类型', key: 'type', width: 12 },
  { header: '状态', key: 'status', width: 10 },
  { header: '型号', key: 'model', width: 30 },
  { header: '配置', key: 'spec', width: 30 },
  { header: '序列号', key: 'sn', width: 26 },
  // 界面上「同单」显示成 `3/6`，导出里拆成两列更好筛选（藏掉「同单」时两列一起走）
  { header: '同单序次', key: 'sameOrder', width: 10 },
  { header: '该单台数', key: 'sameOrder', width: 10 },
  { header: '金额(元)', key: 'amount', width: 12 },
  { header: '仓库', key: 'warehouse', width: 10 },
  { header: '操作人', key: 'operator', width: 10 },
  { header: '往来单位', key: 'partner', width: 20 },
  { header: '入库人', key: 'handler', width: 12 },
  { header: '备注', key: 'remark', width: 24 },
];

export const ALL_COLUMNS = [...HISTORY_SCREEN_COLUMNS, ...HISTORY_EXPORT_ONLY_COLUMNS];
export const HISTORY_COLUMN_KEYS = ALL_COLUMNS.map((c) => c.key);
export const LOCKED_COLUMN_KEYS = ALL_COLUMNS.filter((c) => c.locked).map((c) => c.key);
/** 可以勾掉的那几列（勾选面板只列这些） */
/** 可以勾掉的那几列（勾选面板只列这些，含只在导出里有的两列） */
export const HIDABLE_COLUMNS = ALL_COLUMNS.filter((c) => !c.locked);

/**
 * 解析请求里的 `hidden=a,b,c`。
 *
 * 校验而不是"认得的就藏、不认识的就当没看见"：后者会让"我明明藏了它，导出还在"
 * 变成一句查不出根因的话。锁定的列同理 —— 明确拒绝比静默忽略诚实。
 *
 * @returns `{ ok: true, keys }` 或 `{ ok: false, message }`
 */
export function parseHiddenColumns(raw: unknown): { ok: true; keys: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: true, keys: [] };
  const asked = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = asked.filter((k) => !HISTORY_COLUMN_KEYS.includes(k));
  if (unknown.length) {
    const names = ALL_COLUMNS.map((c) => `${c.key}=${c.label}${c.exportOnly ? '(仅导出)' : ''}`).join('、');
    return { ok: false, message: `未知的列「${unknown.join('、')}」，可隐藏的列是：${names}` };
  }
  const locked = asked.filter((k) => LOCKED_COLUMN_KEYS.includes(k));
  if (locked.length) {
    const labels = ALL_COLUMNS.filter((c) => locked.includes(c.key)).map((c) => c.label);
    return { ok: false, message: `「${labels.join('、')}」不能隐藏（导出没有这两列就不是流水账）` };
  }
  return { ok: true, keys: [...new Set(asked)] };
}

/** 导出该保留哪些列：按 `HISTORY_EXPORT_COLUMNS` 的顺序，去掉被隐藏的 */
export function exportColumnsOf(hidden: string[]) {
  const set = new Set(hidden);
  return HISTORY_EXPORT_COLUMNS.filter((c) => !c.key || !set.has(c.key));
}

/**
 * 「方向」列的取值 → 中文。界面那一列与导出的「方向」列都从这儿取（别各写一份三元）。
 * 库内操作既不是进也不是出：写成"入库"就等于告诉读的人"这台机器今天进来了"。
 */
export const HISTORY_DIRECTION_LABELS: Record<string, string> = {
  IN: '入库',
  OUT: '出库',
  [SERIAL_EDIT_HISTORY.direction]: SERIAL_EDIT_HISTORY.directionLabel,
};

/**
 * 「状态」列里**不属于单据**的取值 → 中文。
 * 单据状态仍由 `constants.ORDER_STATUS` 说（那里是单据的本体，不该混进非单据的行），
 * 这里只补库内操作；两个消费者（界面的状态标签与导出的状态列）都是先读 ORDER_STATUS 再读这份。
 */
export const HISTORY_STATUS_LABELS: Record<string, string> = {
  [SERIAL_EDIT_HISTORY.status]: SERIAL_EDIT_HISTORY.statusLabel,
};

/**
 * 两张**日报表**（出入库记录页上那两个一键导出）。
 *
 * 为什么写在这里而不是各端点里抄一份：`keep` 是"这张表有哪几列"的唯一出处，
 * 界面按钮的悬停说明、服务端建表、以及自检里"表头对不对"的断言都读它。
 * 抄两份的后果就是"界面上说导的是入库明细、文件里多出仓库列"这类没人报错的错位。
 *
 * 两张表都**不含作废单**（作废的那笔今天没发生）、也**不含库内操作**
 * （改档案不是一进一出，`direction=IN|OUT` 天然把它排除在外）。
 */
export const DAILY_REPORTS = {
  IN: {
    label: '每日入库表',
    /** 方向：入库 */
    direction: 'IN',
    /** 要排除的入库类型：退货入库是"收回"，不该混进当天新入的货里 */
    excludeTypes: ['RETURN'],
    /** 保留的列（顺序 = Excel 里的顺序），取值必须是上面那些 key */
    keep: ['sn', 'model', 'spec', 'amount', 'handler', 'remark', 'orderNo', 'time'],
  },
  OUT: {
    label: '每日出货表',
    direction: 'OUT',
    excludeTypes: [],
    keep: ['sn', 'model', 'spec', 'amount', 'partner', 'operator', 'remark', 'orderNo', 'time'],
  },
} as const;

export type DailyReportKind = keyof typeof DAILY_REPORTS;

/** 表头（Excel 第一列固定是序号，所以这里从 `HISTORY_EXPORT_COLUMNS` 里挑） */
export function dailyHeaders(kind: DailyReportKind): string[] {
  const keep = DAILY_REPORTS[kind].keep as readonly string[];
  return HISTORY_EXPORT_COLUMNS.filter((c) => c.key && keep.includes(c.key)).map((c) => c.header);
}
