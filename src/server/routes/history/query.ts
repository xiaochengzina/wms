import { Prisma } from '@prisma/client';
import { prisma } from '../../db.ts';
import { badRequest, endOfDay, toDate } from '../../lib/http.ts';
import { LIMITS } from '../../../shared/constants.ts';
import { snTokens } from '../../../shared/sn-list.ts';
import { expandOrder, include, type HistoryRow, type OrderRow } from './row.ts';
import { countEditRows, fetchEditRows } from './edits.ts';
import { attachMachineFacts } from './machine-facts.ts';
import { SERIAL_EDIT_HISTORY } from '../../../shared/serial-edit.ts';
import { z } from 'zod';

/**
 * 出入库记录的取数一侧（从 `routes/history.ts` 切出来）。
 *
 * 切这一刀的界线不是"文件太长"，而是**依赖不同**：这里只依赖 prisma 与共享口径，
 * 不碰 Fastify 的 reply/sheet；注册那一侧反过来只管参数解析和响应形状。
 * 行形状（一张单据怎么摊成一台一行）在 `./row.ts`，这一侧只管**怎么筛、怎么合并、怎么数行数**。
 * 混在一起时，改导出格式要滚过筛选逻辑，改筛选要滚过 Excel 表头 —— 而接口回归只测得到行为。
 */

export const historySchema = z.object({
  /**
   * ALL  全部（含库内操作）
   * IN   只看出库腿之外的入库
   * OUT  只看出库
   * EDIT 只看库内操作（改档案）—— 它既不是进也不是出，所以单独一档
   */
  direction: z.enum(['ALL', 'IN', 'OUT', 'EDIT']).default('ALL'),
  /**
   * ALL      全部
   * VALID    只看有效的（排除已作废）
   * CANCELLED 只看已作废
   * 其它值    按状态精确匹配（DRAFT / CONFIRMED / CANCELLED）
   */
  status: z.string().optional(),
  /** 业务类型，如 PURCHASE / SALE / LOAN / REPAIR */
  type: z.string().optional(),
  q: z.string().optional(),
  /**
   * 批量序列号查找：逗号 / 空格 / 换行分隔都行（从 Excel 直接粘一列）。
   * 命中哪些号就只列哪些行 —— 一张 625 台的单不会因为其中一个号命中而整单展开。
   */
  sns: z.union([z.string(), z.array(z.string())]).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

export type HistoryFilter = z.infer<typeof historySchema>;

/** 导出时的上限，避免一次拉爆内存（正常情况下一年也就几千单） */
export const EXPORT_LIMIT = LIMITS.exportRows;

/**
 * type 支持两种写法：裸值 `SALE`，或带方向前缀 `OUT:SALE` / `IN:PURCHASE`。
 *
 * 前缀是给界面用的：TRANSFER 和 OTHER 在入库表和出库表里**同名**，
 * 只按裸值筛会把两个方向一起带出来 —— 用户选「出库 · 其它」却看到一堆入库单，
 * 而且前端下拉的 option value 会出现重复 key。裸值保持兼容（老链接、脚本照旧可用）。
 */
export function splitType(raw?: string): { value: string; dir: 'ALL' | 'IN' | 'OUT' } {
  const t = (raw ?? '').trim();
  if (!t) return { value: '', dir: 'ALL' };
  const m = t.match(/^(IN|OUT):(.+)$/);
  if (m && m[2]) return { value: m[2], dir: m[1] as 'IN' | 'OUT' };
  return { value: t, dir: 'ALL' };
}

/**
 * 入库 / 出库两张表共用的筛选形状。
 * 用两个 WhereInput 的**交集**而不是自己拼一份字段清单：自己拼就会漏（`lines: { some: … }` 这种
 * 嵌套写法第一次就漏了），而交集保证两边能用的字段完全一致 —— 这正是这张共用筛选的前提。
 * 原来这里是 `const common: any`：字段名拼错编译得过，运行时才变成一条 Prisma 的 500。
 */
type CommonWhere = Prisma.InboundOrderWhereInput & Prisma.OutboundOrderWhereInput;

/** 把筛选条件翻译成 Prisma where（入库、出库两张表共用同一套结构） */
export function buildWhere(f: HistoryFilter) {
  const common: CommonWhere = {};

  // 日期范围按「业务日期」过滤 —— 界面上那一列就是业务日期；
  // 按录入时间过滤的话，批量导入的历史单会全部挤在导入那一天，筛选形同虚设
  if (f.from || f.to) {
    common.bizDate = {};
    if (f.from) common.bizDate.gte = toDate(f.from, '起始日期');
    if (f.to) common.bizDate.lte = endOfDay(f.to);
  }

  const status = (f.status ?? '').trim();
  if (status && status !== 'ALL') {
    if (status === 'VALID') {
      // 「只看有效的」= 排除已作废
      common.status = { not: 'CANCELLED' };
    } else {
      common.status = status;
    }
  }

  const type = splitType(f.type);
  if (type.value && type.value !== 'ALL') common.type = type.value;

  // 批量序列号：命中集合里的号才算数。用 sn 的 in 集合而不是逐个 contains ——
  // 关系过滤里只有 in，且不与同层的否定条件并列（P2029 那条硬线的形状是 in + not 同层）
  const snSet = parseSnsFilter(f.sns);
  if (snSet.size) {
    const list = [...snSet];
    // 直接挂 `lines`，不塞进 `AND`：这个 where 对象同时喂给入库单与出库单两种类型，
    // 拼 AND 数组会让联合类型失去可迭代性（tsc 报 TS2488），而语义上这里本来就只有一个条件
    common.lines = { some: { serials: { some: { sn: { in: list } } } } };
  }

  const keyword = (f.q ?? '').trim();
  if (keyword) {
    common.OR = [
      { orderNo: { contains: keyword } },
      { remark: { contains: keyword } },
      // 走子表的关系查询（sn 上有索引），不再对 JSON 字符串做 contains 全表扫
      { lines: { some: { serials: { some: { sn: { contains: keyword.toUpperCase() } } } } } },
      { lines: { some: { product: { name: { contains: keyword } } } } },
    ];
  }

  return common;
}

/**
 * 这条记录"是什么时候发生的"—— 取**真正操作的那一刻**：
 *   已确认/已撤销的单 = 确认时刻；草稿没确认过 = 录入时刻。
 *
 * 为什么不用业务日期（这是原来的口径）：业务日期是给人对账的，一张今天补录的三个月前的单
 * 会掉到三个月前的位置，"我刚点的那笔呢"。也不用记账时间 `bookedAt`：补录单故意记在
 * 业务日期上（作废/报表口径要一致），拿它排序等于拿业务日期排序，这个页面就白改了 ——
 * 要看记账口径请去「库存流水」，那一列本来就是 occurredAt。
 */
function happensAt(r: { confirmedAt: Date | string | null; createdAt: Date | string }): number {
  return new Date(r.confirmedAt ?? r.createdAt).getTime();
}

/**
 * 同一秒之内（批量导入的几千张单就是同一秒）再按业务日期倒序 —— 否则那一整块看着是乱序的，
 * 而"批量导入时业务日期才是你要看的时间"这句话仍然成立。
 * SQL 里的排序键必须和这个比较器**逐项一致**，否则翻页会漏记录。
 */
function compareRows(a: HistoryRow, b: HistoryRow): number {
  const byOp = happensAt(b) - happensAt(a);
  if (byOp !== 0) return byOp;
  const byBiz = new Date(b.bizDate).getTime() - new Date(a.bizDate).getTime();
  if (byBiz !== 0) return byBiz;
  return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
}

/**
 * 拉取符合条件的记录（已合并、已按操作时间倒序，**一台机器一行**）。
 *
 * `rows` 是拆行之后的结果，`total` 是"这个筛选下总共多少行记录"（台数口径，不是单据数）：
 * 单据数 × 平均台数已经不等于行数了，所以 total 必须单独算，不能沿用 `order.count()`。
 */
/**
 * 解析批量序列号入参：逗号 / 空格 / 换行都行（从 Excel 粘一列最常见）。
 * 切分本身在 `src/shared/sn-list.ts` —— 界面那句「按 N 个序列号查」用的是同一份，
 * 各写一条正则就会漂（漂成什么样见那里）。这里只加"超上限报 400"这一件事。
 * 去重、转大写（库里存的就是大写），超过 `LIMITS.serialResolve` 直接 400 ——
 * 不拦的话一次粘两万条会把 `sn IN (...)` 撑到 Prisma 拆分器的线上（P2029 那一类）。
 */
export function parseSnsFilter(raw: unknown): Set<string> {
  const list = snTokens(raw);
  if (list.length > LIMITS.serialResolve) {
    throw badRequest(`一次最多查 ${LIMITS.serialResolve} 个序列号，当前 ${list.length} 个，请分批`);
  }
  return new Set(list);
}

export async function fetchHistory(f: HistoryFilter, opts: { take: number; skip?: number }) {
  const keyword = (f.q ?? '').trim();
  const snSet = parseSnsFilter(f.sns);
  /**
   * 关键字谓词是这张表唯一"嵌到明细子表里"的条件，它决定了计数走哪种执行形状（见 `countRecordRows`）。
   * 批量序列号是同一个形状（关系过滤嵌在关系过滤里），所以一起算。
   */
  const keyed = keyword.length > 0 || snSet.size > 0;
  const base = buildWhere(f);
  // 类型带了方向前缀时，只查那一张表 —— 与 direction 取交集，两者都指定时以交集为准
  const type = splitType(f.type);
  const tdir = type.dir;
  const typeValue = type.value && type.value !== 'ALL' ? type.value : '';
  const status = (f.status ?? '').trim();
  /**
   * 库内操作（改档案）这一档的可见性。
   * 它**不是单据**，所以没有"草稿 / 已作废"这些状态可言：只在"全部状态"或"排除已作废"时出现，
   * 选了「只看已作废」还混进来就是凭空造出一类永远作废不掉的单据。
   * 「只看库内操作」有两条入口（方向选 EDIT、或类型选修改档案），都要求两张单据表一起让开。
   */
  const askedEditsOnly = f.direction === 'EDIT' || typeValue === SERIAL_EDIT_HISTORY.type;
  const wantEdit = askedEditsOnly
    || (f.direction !== 'IN' && f.direction !== 'OUT' && tdir !== 'IN' && tdir !== 'OUT'
      && (!typeValue || typeValue === SERIAL_EDIT_HISTORY.type)
      && (!status || status === 'ALL' || status === 'VALID'));
  const wantIn = !askedEditsOnly && f.direction !== 'OUT' && tdir !== 'OUT';
  const wantOut = !askedEditsOnly && f.direction !== 'IN' && tdir !== 'IN';
  const skip = opts.skip ?? 0;
  const take = opts.take;

  // 合并分页：两边都取到 skip+take，合并排序后再切片，保证顺序正确。
  // 拆行之后这个深度是**安全**的：每张单至少贡献一行（没有序列号也给一行），
  // 所以取 deep 张单一定能凑出 ≥ deep 行，不会因为拆行而少拿。
  const deep = skip + take;

  // 排序键分两半各查一次：SQL 里写不了 `COALESCE(confirmedAt, createdAt)`，
  // 而"取前 deep 条"必须和被排的键一致，否则翻到第二页就会漏记录/重记录。
  // 确认过的（按 confirmedAt）与还没确认的草稿（按 createdAt）各取前 deep 条，
  // 并集一定包含真正的前 deep 条 —— 少取任何一半都不行。
  const confirmed = { ...base, confirmedAt: { not: null } };
  const draftOnly = { ...base, confirmedAt: null };

  // 行数 = 这些单里的序列号条数 + 一个序列号都没有的那些单（每单算一行）
  const inEmpty: Prisma.InboundOrderWhereInput = { AND: [base, { lines: { none: { serials: { some: {} } } } }] };
  const outEmpty: Prisma.OutboundOrderWhereInput = { AND: [base, { lines: { none: { serials: { some: {} } } } }] };

  // 两种执行形状（直接 join / 先物化单 id）的取舍见 `countRecordRows` 的注释，那里有实测数字
  const inCount = {
    useIds: keyed,
    matchedIds: () =>
      prisma.inboundOrder
        .findMany({ where: base, select: { id: true } })
        .then((r) => r.map((x) => x.id)),
    serials: (ids: string[] | null) =>
      ids
        ? prisma.inboundSerial.count({ where: { line: { orderId: { in: ids } }, ...(snSet.size ? { sn: { in: [...snSet] } } : {}) } })
        : prisma.inboundSerial.count({ where: { line: { order: base }, ...(snSet.size ? { sn: { in: [...snSet] } } : {}) } }),
    emptyOrders: (ids: string[] | null) =>
      ids
        ? prisma.inboundOrder.count({ where: { AND: [{ id: { in: ids } }, { lines: { none: { serials: { some: {} } } } }] } })
        : prisma.inboundOrder.count({ where: inEmpty }),
  };
  const outCount = {
    useIds: keyed,
    matchedIds: () =>
      prisma.outboundOrder
        .findMany({ where: base, select: { id: true } })
        .then((r) => r.map((x) => x.id)),
    serials: (ids: string[] | null) =>
      ids
        ? prisma.outboundSerial.count({ where: { line: { orderId: { in: ids } }, ...(snSet.size ? { sn: { in: [...snSet] } } : {}) } })
        : prisma.outboundSerial.count({ where: { line: { order: base }, ...(snSet.size ? { sn: { in: [...snSet] } } : {}) } }),
    emptyOrders: (ids: string[] | null) =>
      ids
        ? prisma.outboundOrder.count({ where: { AND: [{ id: { in: ids } }, { lines: { none: { serials: { some: {} } } } }] } })
        : prisma.outboundOrder.count({ where: outEmpty }),
  };
  const countRows = () =>
    Promise.all([
      wantIn ? countRecordRows(inCount) : Promise.resolve(0),
      wantOut ? countRecordRows(outCount) : Promise.resolve(0),
      wantEdit ? countEditRows(f, snSet) : Promise.resolve(0),
    ]);

  // 计数与取数并发：这台机器只有一个写者，读之间不互相挡（见 AGENTS 底线 7 的写队列）
  const counts = countRows();
  const [ins, inUnconfirmed, outs, outUnconfirmed, edits] = await Promise.all([
    wantIn
      ? prisma.inboundOrder.findMany({
          where: confirmed,
          orderBy: [{ confirmedAt: 'desc' }, { bizDate: 'desc' }, { createdAt: 'desc' }],
          take: deep,
          include,
        })
      : Promise.resolve([] as OrderRow[]),
    wantIn
      ? prisma.inboundOrder.findMany({ where: draftOnly, orderBy: [{ createdAt: 'desc' }, { bizDate: 'desc' }], take: deep, include })
      : Promise.resolve([] as OrderRow[]),
    wantOut
      ? prisma.outboundOrder.findMany({
          where: confirmed,
          orderBy: [{ confirmedAt: 'desc' }, { bizDate: 'desc' }, { createdAt: 'desc' }],
          take: deep,
          include,
        })
      : Promise.resolve([] as OrderRow[]),
    wantOut
      ? prisma.outboundOrder.findMany({ where: draftOnly, orderBy: [{ createdAt: 'desc' }, { bizDate: 'desc' }], take: deep, include })
      : Promise.resolve([] as OrderRow[]),
    // 第三个数据源：库内操作（改档案）。它不是单据，行数就是 (批次, 机器) 对数，见 `edits.ts`
    wantEdit ? fetchEditRows(f, { take: deep, snSet }) : Promise.resolve([] as HistoryRow[]),
  ]);

  // 按操作时间倒序（刚做的那一笔在最上面），同一秒再按业务日期、再按录入时间。
  // 同一张单拆出来的行在这几步里始终相邻：展开是按明细顺序连排推进数组的，
  // 而 `Array.prototype.sort` 稳定 —— 比较器对同单各行返回 0，它们的相对次序不会被打乱。
  const rows = [
    ...ins.flatMap((o) => expandOrder(o, 'IN', snSet)),
    ...inUnconfirmed.flatMap((o) => expandOrder(o, 'IN', snSet)),
    ...outs.flatMap((o) => expandOrder(o, 'OUT', snSet)),
    ...outUnconfirmed.flatMap((o) => expandOrder(o, 'OUT', snSet)),
    ...edits,
  ].sort(compareRows);
  await attachMachineFacts(rows);

  let [inRows, outRows, editRows] = await counts;
  let total = inRows + outRows + editRows;

  /**
   * `total` 与自己数出来的行矛盾 ⇒ 那个"没有无号单"的缓存是旧的，作废后重算一次。
   *
   * 每一行都来自一张命中筛选的单据或一次命中的档案修改，所以 `rows.length > total` 在数学上只有一种可能：
   * 计数漏掉了无号单据那部分（`anyOrderWithoutSerials` 走的是 60 秒缓存）——
   * 库内操作那一栏的条数是当场 SQL 数出来的，不参与这个缓存。
   * 走到这里的代价是多一次计数，而它只在"有人绕过接口塞进无号单"后的头 60 秒里发生。
   */
  if (rows.length > total) {
    noSerialProbe = null;
    [inRows, outRows, editRows] = await countRows();
    total = inRows + outRows + editRows;
  }

  return { rows, total };
}

/**
 * 「这库里到底有没有不挂任何序列号的单据」—— 全局（不加筛选）的判断，带 60 秒缓存。
 *
 * 为什么值得为它单开一层：拆行之后 `total` 要数"无号单据"（每单算一行），而那条谓词是
 * `NOT EXISTS`，SQLite 得为每张单探一次明细表 + 序列表 —— 万台库（13,441 + 5,701 张单）
 * 实测 **13.4 + 6.3 ms**，是 total 里最贵的一块。
 *
 * 判断是**同一个谓词的界**，不是近似：筛选后的集合 ⊆ 全部单据，全局为 0 则按任何筛选都为 0。
 * 缓存 60 秒，过期重算；而且这类单本来就罕见：12 种单据类型的明细都强制"数量 = 序列号个数"
 * （`src/shared/constants.ts` 每条 `requireSn: true`），走接口建不出无号单 —— 只剩没有明细行的桩单
 * （老库、自检造的测试单、对接方直接写库）。
 * 唯一的失真方向是"绕过接口塞进一条无号单的头 60 秒内 total 少 1 行"，不会多数；重启即失效。
 */
let noSerialProbe: { promise: Promise<boolean>; at: number } | null = null;
const NO_SERIAL_TTL_MS = 60_000;

function anyOrderWithoutSerials(): Promise<boolean> {
  const now = Date.now();
  if (noSerialProbe && now - noSerialProbe.at < NO_SERIAL_TTL_MS) return noSerialProbe.promise;
  const none = { lines: { none: { serials: { some: {} } } } } as const;
  const promise = Promise.all([
    prisma.inboundOrder.count({ where: none }),
    prisma.outboundOrder.count({ where: none }),
  ]).then(([a, b]) => a + b > 0);
  noSerialProbe = { promise, at: now };
  return promise;
}

/**
 * 一台一行之后，界面显示的"共 N 条"必须按**行**算，`order.count()` 那个"单"数已经不对了。
 *
 * 行数 = 命中单据里的序列号条数 + 一个序列号都没有的那些单据（每单算一行，见 `expandOrder` 第③条）。
 *
 * 两种枚举方式按"有没有关键字"切换 —— 这不是两份筛选逻辑（用的都是同一个 `buildWhere` 产物），
 * 只是同一个谓词的两种执行形状：
 *   · 无关键字：让 Prisma 自己 join 着数。万台库（17,220 + 9,481 个号）实测 5.7 + 3.2 ms。
 *   · 有关键字：那条 OR 里嵌着 `lines.some.serials.sn contains`，套在序列号表上就变成
 *     "每台机器把整张单的明细再扫一遍"，同一份数据实测 **495 ms**；先物化命中的单 id（37 ms）
 *     再用纯 IN 数号（<1 ms），合计 **38 ms**。
 * IN 列表只有正值 —— P2029 那条 1000 项的线要的是"IN 与同层否定过滤同时出现"，
 * 这里 IN 与 `none` 分处 AND 的两侧，实测 13,441 项也不报（46 ms）。
 */
async function countRecordRows(args: {
  /** 有关键字时走"先物化单 id"那条快路，见上面注释里的实测数字 */
  useIds: boolean;
  matchedIds: () => Promise<string[]>;
  serials: (ids: string[] | null) => Promise<number>;
  emptyOrders: (ids: string[] | null) => Promise<number>;
}): Promise<number> {
  const ids = args.useIds ? await args.matchedIds() : null;
  if (ids && ids.length === 0) return 0;
  const empty = (await anyOrderWithoutSerials()) ? await args.emptyOrders(ids) : 0;
  return (await args.serials(ids)) + empty;
}
