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
import {prisma, type Tx} from '../db.ts';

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
 * 把单据返回体统一成"明细带 `sns` 数组、不带 `serials` 子对象"的形状。
 *
 * 为什么要显式包一层：`POST /inbound`、`PUT /:id` 以前只 `include: { lines: true }`，
 * 于是**建单接口的明细里没有 `sns`**，而 `GET /:id` 有 —— 同一个概念两种形状，
 * 界面建完单想显示这台机器是什么号，只能再打一次详情。
 * 幂等性：已经处理过的 `lines`（`sns` 已填、`serials` 已删）再包一次不会变空，
 * 因为 `lineSns` 遇到没有 `serials` 的行时保留原有 `sns`。
 */
export function withSns<T extends { lines?: Array<{ snList?: string | null; serials?: { sn: string }[] | null; sns?: string[] }> }>(order: T): T {
  return {
    ...order,
    lines: (order.lines ?? []).map((l) => ({
      ...l,
      serials: undefined,
      sns: l.serials ? l.serials.map((s: { sn: string }) => s.sn) : (l.sns ?? []),
    })),
  };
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

/**
 * 批量入库的预检用：一次报出**所有**被别的草稿占着的序列号。
 *
 * `findDraftHold` 返回第一条就够（单机路径一次只处理一台），批量一次 500 台时
 * 只说一个的话，仓管改一个、提交、又被下一个拦下，要来回跑十几趟。
 * 纯 `in` 过滤、不带同层否定条件（那条 P2029 硬线在 Prisma 的拆分器里，见 AGENTS 第二节第 7 条）。
 */
export async function listDraftHolds(
  direction: 'IN' | 'OUT',
  sns: string[],
): Promise<{ sn: string; orderNo: string }[]> {
  if (sns.length === 0) return [];
  const include = { line: { select: { order: { select: { orderNo: true } } } } } as const;
  const rows =
    direction === 'IN'
      ? await prisma.inboundSerial.findMany({ where: { heldSn: { in: sns } }, include })
      : await prisma.outboundSerial.findMany({ where: { heldSn: { in: sns } }, include });
  return rows.map((r) => ({ sn: r.sn, orderNo: r.line.order.orderNo }));
}

/**
 * 在事务内把一张草稿"抢"到自己手里；状态不是预期的那个就返回 false。
 *
 * 为什么需要：改草稿（`PUT /:id`）与作废/确认都会先读一次状态再写。**读在事务外、写在事务内**
 * 就有一个窗口：中间别人把这张单确认了，我这边的 `deleteMany(明细) + create(新明细)` 照样执行，
 * 于是**已记账**的单据被换了机器集合，而流水还是确认时那一批 ——
 * 余额和 SN 都没动，所以 A（流水重算==余额）与 G（余额==在库 SN 数）两条对账都查不出来，
 * 等到撤销时按新明细去冲销，动的是一批从未出库的机器。
 * 这和"双击确认"是同一类竞态，解法也一样：把条件写进 UPDATE，让数据库去判。
 *
 * `data: { status: from }` 赋同值不是笔误 —— SQLite 的 UPDATE 按**匹配行数**计 changes，
 * 不需要真改到数据；这样也不留下"顺手刷一个 updatedAt"的假副作用。
 */
export async function claimDraft(tx: Tx, kind: 'inbound' | 'outbound' | 'stocktake', id: string, from = 'DRAFT'): Promise<boolean> {
  // 分支写死，不写成 `const model = kind === … ? tx.inboundOrder : …`：
  // 三个 delegate 的 `updateMany` 参数类型不同，取成联合之后 TS 直接不让调用 ——
  // 这正是原来那个 `tx: any` 盖住的东西（去掉 any 才会露出来，不是去掉 any 才做不了）。
  const where = { id, status: from };
  const data = { status: from };
  const res =
    kind === 'inbound'
      ? await tx.inboundOrder.updateMany({ where, data })
      : kind === 'outbound'
        ? await tx.outboundOrder.updateMany({ where, data })
        : await tx.stocktake.updateMany({ where, data });
  return res.count === 1;
}

/** 确认或作废之后释放占位（账已落到流水上，或者单子已经不作数了） */
export async function releaseHolds(tx: Tx, direction: 'IN' | 'OUT', orderId: string) {
  if (direction === 'IN') {
    await tx.inboundSerial.updateMany({ where: { line: { orderId }, heldSn: { not: null } }, data: { heldSn: null } });
  } else {
    await tx.outboundSerial.updateMany({ where: { line: { orderId }, heldSn: { not: null } }, data: { heldSn: null } });
  }
}
