/**
 * 出入库记录的**行形状**：一张单据 → 一台机器一行。
 *
 * 从 `query.ts` 切出来的界线是依赖，不是长度：这里只认识"单据与明细长什么样"
 * （include、明细联合类型、拆行规则），而 `query.ts` 认识"怎么筛、怎么合并、怎么数"。
 * 混在一起时改一列显示要滚过两桶取数与四种计数，改计数又会滚到行形状里 ——
 * 而 `query.ts` 也因此越切越厚（拆行这一次把它推到 459 行，超过 400 行软上限）。
 *
 * 拆行这件事的三个口径（同单同一秒 / 单台金额 / 无号单仍占一行）写在 `expandOrder` 上面，
 * 界面上的「同单」列与导出表里的「同单序次」都从这里出，**不要在第二处再算一遍**。
 */
import { Prisma } from '@prisma/client';
import { lineSns } from '../../services/orderSerials.ts';
import { INBOUND_TYPES, OUTBOUND_TYPES } from '../../../shared/constants.ts';
import { SERIAL_EDIT_HISTORY } from '../../../shared/serial-edit.ts';
import { handlerFromRemark, orderHandler } from '../../../shared/remark.ts';

/**
 * 两边共用的一份 include。**必须写在 `OrderRow` 之前**：下面要用 `typeof include` 反推
 * Prisma 返回体的类型，顺序反了就是"隐式 any"。
 *
 * `serials` 只取 `sn`：这一页要的是"哪一台"，子表的 id / heldSn / createdAt 用不到，
 * 而万台单据下那几列是纯浪费的传输量。
 */
export const include = {
  warehouse: { select: { id: true, name: true } },
  operator: { select: { displayName: true } },
  partner: { select: { name: true } },
  lines: {
    include: {
      product: { select: { name: true, sku: true, cpu: true, gpu: true, ram: true, disk: true } },
      serials: { select: { sn: true } },
    },
  },
} as const;

/** 入库单行 / 出库单行（带明细与商品）—— `expandOrder` 的入参形状 */
export type OrderRow =
  | Prisma.InboundOrderGetPayload<{ include: typeof include }>
  | Prisma.OutboundOrderGetPayload<{ include: typeof include }>;

/**
 * 明细行的联合类型。**必须显式写出来**：`o.lines` 是两个数组类型的联合，
 * 直接 `.map((l: OrderLine) => …)` 时 TS 不会替我们分发（报"隐式 any"），
 * 而原来这里是 `(l: any)` —— 一个 any 掩盖的正是这一步没写出来的联合。
 */
export type OrderLine = OrderRow extends { lines: (infer L)[] } ? L : never;

/** 明细行上的商品（配置列要用 CPU/显卡/内存/硬盘拼，只有型号名拼不出来） */
export type HistoryProduct = { name: string; sku: string; cpu: string | null; gpu: string | null; ram: string | null; disk: string | null };

/**
 * 出入库记录的一行 = **一台机器的一次出入库**。
 *
 * 手写这个类型而不是 `ReturnType<typeof expandOrder>`：`expandOrder` 的返回值里要用到它，
 * 用 ReturnType 就是自我循环引用（tsc 报 TS2577）。这也正好是界面与导出的契约清单。
 */
export interface HistoryRow {
  /** 行键：单据 id + 序列号。拆行之后单据 id 不再唯一，Table 的 rowKey 要的是这个 */
  id: string;
  /** 单据本身的 id —— 详情抽屉与整单作废用它（作废是单据级动作，不是台级） */
  orderId: string;
  /**
   * `'IN' | 'OUT'` 来自两张单据表；第三个值是「库内操作」（改档案，既不是进也不是出）。
   * 写成从 `SERIAL_EDIT_HISTORY` 取而不是再打一遍 `'EDIT'`：那一行的身份只有一个出处。
   */
  direction: 'IN' | 'OUT' | typeof SERIAL_EDIT_HISTORY.direction;
  orderNo: string;
  type: string;
  typeLabel: string;
  status: string;
  bizDate: Date;
  confirmedAt: Date | null;
  createdAt: Date;
  bookedAt: Date | null;
  /** 这条记录对应的机器；没有可落位序列号的单据（老库 / 桩单 / 对接方直写）为 null */
  sn: string | null;
  /** 这台在该单的第几台（1 起）；无序列号的行是 0 */
  snIndex: number;
  /** 该单拆出来的行数，界面上的「同单 3/50」的分母 */
  snCount: number;
  /** 恒为 1（无序列号的那一行 = 单据声明的台数） */
  qty: number;
  /**
   * 单台金额（分）：入库 = 该行成本，出库 = 该行售价；无序列号的行 = 整单合计。
   * **null = 这一行没有金额可言**（库内操作改档案不动钱）—— 不是 0，
   * 填 0 会让「金额」列出现一串 ¥0.00，读的人以为这台机器不值钱。
   */
  amountCents: number | null;
  product: HistoryProduct | null;
  warehouse: string;
  operator: string;
  partner: string;
  handler: string | null;
  remark: string;
}

/**
 * 一张单据展开成"一台机器一行"。
 *
 * 为什么要拆（2026-12-02 定）：这一页是"这台机器到底哪天、被谁、跟着哪张单出去/进来"的
 * 核对入口，而一张 50 台的销售单以前只占一行 —— 序列号列写成 `C02… +49`，要看别的台就得开抽屉。
 * 拆完之后它与「库存流水」（大屏"最近出入库"，本来就一台一行）逐行对得上，
 * 两边不再是"一个说 1 台、一个说 50 台"的两种口径。
 *
 * 三条口径：
 * ① **同一张单拆出来的所有行共用同一个时刻** —— 那本来就是单据的一次确认（`confirmedAt ?? createdAt`），
 *    拆行不会凭空造出几十个时间点；界面时间列精确到秒（见 web/src/api.ts 的 `fmtDateTime`）。
 * ② 金额是**单台**金额（入库腿 = 明细成本，出库腿 = 明细售价），不是整单合计；
 *    整单合计仍然在单据详情抽屉里（那里读的是单据本体）。
 * ③ 单据本身**没有可落位的序列号**时出一行 `sn: null`，数量用明细声明的台数 ——
 *    走接口建不出这种单（12 种类型的明细都要求数量 = 序列号个数，见 `shared/constants.ts` 的 `requireSn`），
 *    只剩老库、自检造的桩单、对接方直接写库。宁可显示"50 台待分配"，也不能让这张单从记录里消失。
 */
export function expandOrder(o: OrderRow, direction: 'IN' | 'OUT', onlySns?: Set<string>): HistoryRow[] {
  const orderRemark = handlerFromRemark(o.remark).remark ?? '';
  const shell = {
    orderId: o.id,
    direction,
    orderNo: o.orderNo,
    type: o.type,
    typeLabel: (direction === 'IN' ? INBOUND_TYPES : OUTBOUND_TYPES)[o.type]?.label ?? o.type,
    status: o.status,
    bizDate: o.bizDate,
    confirmedAt: o.confirmedAt,
    createdAt: o.createdAt,
    /**
     * 记账时间：这笔业务真正落在流水上的那一刻（= 该单流水的 occurredAt）。
     * 和 confirmedAt 不是一回事 —— 补录三个月前的单，confirmedAt 是今天、bookedAt 是三个月前；
     * 界面现在只显示前者，把后者也带出来，调"为什么流水和大屏对不上"时不用再翻数据库。
     */
    bookedAt: o.bookedAt,
    warehouse: o.warehouse?.name ?? '',
    operator: o.operator?.displayName ?? '-',
    partner: o.partner?.name ?? '',
    /** 入库人：新单取 extra.handler，老单从备注前缀兜底；备注列只留人写真备注 */
    handler: direction === 'IN' ? orderHandler(o) : null,
  };

  /** 一台机器一格：带着它自己那行的型号、金额与备注（备注跟着机器走，口径同入库确认） */
  const cells = (o.lines ?? []).flatMap((l: OrderLine) => {
    // 入库明细只有 unitCostCents、出库明细只有 unitPriceCents —— 用 `in` 收窄联合类型，
    // 而不是把两个字段都 select 出来再 `?? 0`（那样任一侧列名改错都会静默变成金额 0）
    const unitCents = 'unitCostCents' in l ? l.unitCostCents : l.unitPriceCents;
    return lineSns(l).map((sn) => ({
      sn,
      product: l.product ?? null,
      amountCents: unitCents,
      remark: l.remark ?? orderRemark,
      // 批量入库时收货人是**逐行**的（一批可能不止一个人收）；读不到再退回单据那一份
      handler: 'unitCostCents' in l ? l.handler ?? null : null,
    }));
  });

  // 批量序列号查找时只留命中的那几台，但「同单」的序号与总数**仍按整单算**
  // （`3/625` 说的是这台在原始那张单里的位置，不是"筛完剩几台"—— 后者会让人以为单据被改小了）
  const numbered = cells.map((c, i) => ({ ...c, snIndex: i + 1 }));
  const picked = onlySns && onlySns.size ? numbered.filter((c) => onlySns.has(String(c.sn).toUpperCase())) : numbered;
  if (onlySns && onlySns.size && picked.length === 0) return [];

  if (cells.length === 0) {
    // 没有可落位的序列号：数量取明细声明的台数（草稿常只填台数），金额只能是整单合计
    const declaredQty = (o.lines ?? []).reduce((sum: number, l: OrderLine) => sum + l.qty, 0) || o.totalQty;
    return [
      {
        ...shell,
        id: `${o.id}#`,
        sn: null,
        snIndex: 0,
        snCount: 0,
        qty: declaredQty,
        amountCents: o.totalAmountCents,
        product: null,
        remark: orderRemark,
      },
    ];
  }

  return picked.map((c) => ({
    ...shell,
    id: `${o.id}#${c.sn}`,
    sn: c.sn,
    snIndex: c.snIndex,
    snCount: cells.length,
    qty: 1,
    amountCents: c.amountCents,
    product: c.product,
    remark: c.remark,
    // 行上有收货人就用行的；没有（老数据、单机入库）就保留 shell 里单据那一份
    handler: direction === 'IN' ? c.handler ?? shell.handler : null,
  }));
}

