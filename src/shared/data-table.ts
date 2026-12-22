/**
 * 「数据表」这一页的目录：能按什么分组、能算什么、默认看哪些机器。
 *
 * **和「出入库记录」的根本区别**（他点名要区分的两件事）：
 * - 出入库记录 = **时间轴上发生过什么**。一行是"某台机器跟着某张单进出过一次"，
 *   事后改档案、改库位都不会改写它；筛的是日期区间。
 * - 数据表 = **此刻仓库里有什么**。算的是 `SerialItem` 现在的归属、现在的状态、现在的库位、
 *   现在的成本；同一台机器只出现一次；没有"日期"这个概念（今天查和明天查可以不一样）。
 * 所以这一页不读流水，也不该被拿去回答"上个月出了多少台"——那是出入库记录的活。
 *
 * 目录放在 shared 的理由和 `history-columns.ts` 一样：界面选择器、后端 SQL、导出表头、
 * 内置视图定义四处都要认同一份名字，抄两份就会出现"界面有这项、后端说参数不对"。
 */
import { SERIAL_STATUS } from './constants.ts';

export const DATA_DIMENSIONS = [
  { key: 'product.name', label: '型号', group: '机器属性' },
  { key: 'product.brand', label: '品牌', group: '机器属性' },
  { key: 'product.model', label: '机型', group: '机器属性' },
  { key: 'product.cpu', label: 'CPU', group: '机器属性' },
  { key: 'product.gpu', label: '显卡', group: '机器属性' },
  { key: 'product.ram', label: '内存', group: '机器属性' },
  { key: 'product.disk', label: '硬盘', group: '机器属性' },
  { key: 'product.screen', label: '屏幕', group: '机器属性' },
  { key: 'product.color', label: '颜色', group: '机器属性' },
  { key: 'warehouse.name', label: '仓库', group: '现在在哪' },
  { key: 'location.code', label: '库位', group: '现在在哪' },
  { key: 'serial.status', label: '机器状态', group: '现在在哪' },
  { key: 'serial.inboundMonth', label: '入库月份', group: '时间属性' },
  { key: 'serial.ageBand', label: '库龄档', group: '时间属性' },
] as const;

export type DimKey = (typeof DATA_DIMENSIONS)[number]['key'];

/**
 * 能算什么。`needsDim` 表示这一列**只有按那个维度分组才成立**：
 * 「库位容量」在按库位分组时是那一格的容量，按型号分组时一台机器可能散在十几个库位上，
 * 取 max 还是 sum 都说不清 —— 那种列宁可不给，也不能给一个含义模糊的数字。
 * 界面按这份禁用选项，服务端按同一份拒绝（两边不同步就是"界面放行、后端 400"）。
 */
const DATA_MEASURE_DEFS = [
  { key: 'count', label: '台数', unit: '台' },
  { key: 'costCents', label: '库存成本金额', unit: '元' },
  { key: 'avgCostCents', label: '平均单台成本', unit: '元' },
  { key: 'stillDays', label: '最久未变动', unit: '天' },
  { key: 'capacity', label: '库位容量', unit: '台', needsDim: 'location.code' },
  { key: 'freeSeats', label: '还能放几台', unit: '台', needsDim: 'location.code' },
] as const;

export type MeasureKey = (typeof DATA_MEASURE_DEFS)[number]['key'];

/**
 * 对外给的那一份：`needsDim` 写成**可选字段**。
 * 直接把 `as const` 的数组导出去，读它的人就得先 `in` 再断言（web 侧 tsc 直接拒），
 * 而为了绕过它写 `any` 就把这个键的类型保护丢掉了。
 */
export interface DataMeasure {
  key: MeasureKey;
  label: string;
  unit: string;
  needsDim?: DimKey;
}

export const DATA_MEASURES: readonly DataMeasure[] = DATA_MEASURE_DEFS;

/**
 * 「按状态拆列」用哪几个状态。取自 `SERIAL_STATUS` 的**在库口径那几档**：
 * `VOIDED`（作废档案）不在其中 —— 它不是"机器在哪"，而是"这条记录已撤销"，
 * 混进拆列会让人以为有一批货还在。
 */
export const DATA_SPLIT_STATUSES = ['IN_STOCK', 'LOANED', 'SOLD', 'REPAIR', 'SCRAP'] as const;

/** 空值那一格显示什么：`（未指定）` 与界面其它页保持一致，别留成空串（会被读成"数据丢了"） */
export const DATA_BLANK_CELL = '（未指定）';

/** 库龄档的切点（天）。放在这里是因为界面要按同样的顺序排列这几档 */
export const DATA_AGE_BANDS = [30, 90, 180, 365] as const;

/**
 * 这一页能表达的一张表（视图的定义就是它，存进数据库的也是它）。
 * `sort.key` 允许是维度键、`count` 或拆出来的状态列（`status:IN_STOCK`）。
 */
export interface DataTableFilters {
  /** 只看这几个仓库；空/缺 = 全部仓库 */
  warehouseIds?: string[];
  /** 只看这几个机器状态；**缺省 = 只在库**（默认口径，界面上必须写明这一格筛的是什么） */
  statuses?: string[];
  /** 型号名 / SKU / 序列号 的前缀或包含 */
  q?: string;
  /** 归位情况：any 不管 / none 只看未归位 / has 只看已归位 */
  atLocation?: 'ANY' | 'NONE' | 'HAS';
}

export interface TableDef {
  dims: DimKey[];
  measures: MeasureKey[];
  /** 把台数按状态拆成几列（看"各仓各状态多少台"这种） */
  splitStatus?: boolean;
  filters?: DataTableFilters;
  sort?: { key: string; desc?: boolean };
}

/** 状态中文名（拆列的列头与筛选项都从这儿取，不再抄一份） */
export function dataStatusLabel(status: string): string {
  return SERIAL_STATUS[status as keyof typeof SERIAL_STATUS]?.label ?? status;
}

export interface BuiltinDataView {
  id: string;
  name: string;
  /** 界面上那句"这张表回答什么问题"，也用于导出文件名之外的说明 */
  desc: string;
  def: TableDef;
}

/**
 * 内置视图（随代码走，**不落数据库**）：升级时能一起改能一起修，
 * 而用户存的那份永远读得到。要改动内置视图，界面上走"另存为"。
 *
 * 这四张是按他给的场景挑的（型号在各仓的分布 / 哪个架子快满 / 各仓状态分布 / 什么货压着不动）。
 */
export const BUILTIN_DATA_VIEWS: BuiltinDataView[] = [
  {
    id: 'builtin:model-by-warehouse',
    name: '各型号在各仓的台数与金额',
    desc: '这批货压在哪个仓、值多少钱',
    def: { dims: ['product.name', 'warehouse.name'], measures: ['count', 'costCents'] },
  },
  {
    id: 'builtin:location-load',
    name: '库位占用（哪一格快满了）',
    desc: '按"还能放几台"升序，快放不下的架子在最上面；容量没设的显示「不限」',
    def: {
      dims: ['warehouse.name', 'location.code'],
      measures: ['count', 'capacity', 'freeSeats'],
      sort: { key: 'freeSeats' },
    },
  },
  {
    id: 'builtin:status-by-warehouse',
    name: '各仓的机器状态分布',
    desc: '在库 / 借出 / 已售 / 维修 / 报废 各多少台（含不在库的，所以看的是全部状态）',
    def: {
      dims: ['warehouse.name'],
      measures: ['count'],
      splitStatus: true,
      filters: { statuses: [...DATA_SPLIT_STATUSES] },
    },
  },
  {
    id: 'builtin:stale',
    name: '呆滞榜（最久没动的型号）',
    desc: '按"最久未变动"降序，多少台、最安静的那台已经躺了多少天',
    def: { dims: ['product.name'], measures: ['count', 'stillDays'], sort: { key: 'stillDays', desc: true } },
  },
];
