/**
 * 出入库记录的**第三个数据源**：库内操作（改档案）。
 *
 * 为什么这件事要进这张表：改一台机器的配置以前只能在「单据中心 → 这台机器」的履历里看到，
 * 而日常核对翻的是出入库记录 —— 于是一台机器"什么时候从 16G 变成 32G"在这张表里是空白的。
 *
 * 三条口径（2026-12-22 他逐条点过）：
 * ① **改任何字段都算一条**（不只配置五项：成本、备注、机型档案那几项也算）；
 * ② **不在库的机器的修改也要记录** —— 所以数据源是 `SerialEdit`，不是那对 `RESPEC_*` 流水腿
 *    （腿只在"这台当时在库"才写，用它派生会静默漏掉一部分修改，且不报错）；
 * ③ **一行 = 一个批次里的一台机器**（同批次多台 = 多行、同一时刻），与现有"一台一行"对齐。
 *
 * 「配置」那一列显示**那一次改完之后的配置**，不是这台机器现在的配置 —— 多次修改的机器
 * 若读最新值，历史行会全部变成同一个配置（他的原话："使用最新数据会乱"）。取法见 `configIdOf`。
 */
import { prisma } from '../../db.ts';
import { IN_CHUNK, chunk } from '../../services/stock/shared.ts';
import { SERIAL_EDIT_HISTORY, SERIAL_SPEC_FIELDS } from '../../../shared/serial-edit.ts';
import { endOfDay, toDate } from '../../lib/http.ts';
import type { HistoryFilter } from './query.ts';
import type { HistoryProduct, HistoryRow } from './row.ts';

/** 分组查询的一条：某台机器在某一批次里被改了一次（= 界面上的一行） */
interface EditPair {
  batch: string;
  sn: string;
  at: number | bigint;
  operatorName: string;
  warehouseId: string | null;
  reason: string | null;
  /** 这批有没有动配置五项（name/cpu/gpu/ram/disk），SQLite 回来是 0/1 */
  specChanged: number | bigint;
  /** 这批换绑到哪个型号 / 从哪个型号换出来（配置五项任一行都带这两个 id，见 `respec.ts`） */
  toProductId: string | null;
  fromProductId: string | null;
  /** 该批次的台数与这台在其中的序号（窗口函数算，按 sn 升序，稳定） */
  batchCount: number | bigint;
  batchIndex: number | bigint;
}

/** 一次换绑的记录（`field='name'` 那几行才带型号 id） */
interface Rebind {
  at: number;
  fromProductId: string | null;
  toProductId: string | null;
}

/**
 * 筛选条件翻成 SQL。**每个值都走占位符**，界面来的字符串一律不进 SQL 文本。
 *
 * 日期用 `at`：库内操作不是单据、没有"业务日期"这一说，所以那一行的 `bizDate` 就等于 `at`
 * （两列同一个时刻），from/to 这一格筛的也是它 —— 不引入第二个时间口径。
 */
function buildEditWhere(f: HistoryFilter, snSet: Set<string>) {
  const parts: string[] = [];
  const params: unknown[] = [];

  if (f.from) {
    parts.push('"at" >= ?');
    params.push(toDate(f.from, '起始日期').getTime());
  }
  if (f.to) {
    parts.push('"at" <= ?');
    params.push(endOfDay(f.to).getTime());
  }
  if (snSet.size) {
    const list = [...snSet];
    parts.push(`"sn" IN (${list.map(() => '?').join(',')})`);
    params.push(...list);
  }
  const kw = (f.q ?? '').trim();
  if (kw) {
    // sn / 批次号 / 修改原因 / 改后的型号名（`toText` 存的就是人读文本）
    parts.push('("sn" LIKE ? OR "batch" LIKE ? OR "reason" LIKE ? OR "toText" LIKE ?)');
    const likeUp = `%${kw.toUpperCase()}%`;
    params.push(likeUp, `%${kw}%`, `%${kw}%`, likeUp);
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

/** 一层 CTE 把"按 (批次, 机器) 分组"只写一遍，条数与取数共用同一个口径 */
function pairCte(where: { sql: string; params: unknown[] }) {
  return `WITH "pairs" AS (
      SELECT "batch", "sn", MAX("at") AS at,
             MAX("operatorName") AS operatorName,
             MAX("warehouseId") AS warehouseId,
             MAX("reason") AS reason,
             MAX(CASE WHEN "field" IN ('name','cpu','gpu','ram','disk') THEN 1 ELSE 0 END) AS specChanged,
             MAX("toProductId") AS toProductId,
             MAX("fromProductId") AS fromProductId
        FROM "SerialEdit"${where.sql}
       GROUP BY "batch", "sn")`;
}

/** 命中条数（一行 = 一次"某批次改了某台"） */
export async function countEditRows(f: HistoryFilter, snSet: Set<string>): Promise<number> {
  const where = buildEditWhere(f, snSet);
  const rows = (await prisma.$queryRawUnsafe(
    `${pairCte(where)} SELECT COUNT(*) AS n FROM "pairs"`,
    ...where.params,
  )) as { n: number | bigint }[];
  return Number(rows[0]?.n ?? 0);
}

/**
 * 取若干行库内操作（已按操作时间倒序）。
 *
 * 分页单位是 **(批次, 机器) 这一对**，不是 `SerialEdit` 的字段行：一次改 3 个字段就是 3 行，
 * 按行 LIMIT 会把一次修改切成两页 —— 同一件事在 `moves.ts` 里踩过（那里的注释写着症状）。
 */
export async function fetchEditRows(f: HistoryFilter, opts: { take: number; snSet: Set<string> }): Promise<HistoryRow[]> {
  const where = buildEditWhere(f, opts.snSet);
  const pairs = (await prisma.$queryRawUnsafe(
    `${pairCte(where)}
     SELECT p.*,
            ROW_NUMBER() OVER (PARTITION BY "batch" ORDER BY "sn") AS batchIndex,
            COUNT(*)     OVER (PARTITION BY "batch")               AS batchCount
       FROM "pairs" p
      ORDER BY at DESC, "batch" DESC, "sn" ASC
      LIMIT ?`,
    ...where.params,
    opts.take,
  )) as EditPair[];
  if (!pairs.length) return [];

  const sns = [...new Set(pairs.map((p) => p.sn))];
  const [whName, rebinds] = await Promise.all([warehouseNames(), rebindHistory(sns)]);
  const current = await currentProducts(sns, rebinds);

  /** 这一批之后，这台机器属于哪个型号（**不是**"这台现在的型号"，见文件头第③段） */
  const configIdOf = (p: EditPair): string | null => {
    const list = rebinds.get(p.sn) ?? [];
    if (Number(p.specChanged)) {
      // 动过配置却拿不到目标型号（那个型号档案后来被删）→ 宁可不显示，也不拿"现在的配置"冒充当时的
      return p.toProductId;
    }
    const at = Number(p.at);
    let id: string | null = null;
    for (const r of list) {
      if (r.at > at) break;
      id = r.toProductId;
    }
    // 这批早于（或没有）任何换绑 → 当时的配置是"第一次换绑之前"那份，或者它从没换过（= 现在的配置）
    const first = list[0];
    return id ?? (first ? first.fromProductId : (current.get(p.sn) ?? null));
  };

  const ids = [...new Set(pairs.map(configIdOf).filter((x): x is string => !!x))];
  const products = await productNames(ids);

  return pairs.map((p) => {
    const at = new Date(Number(p.at));
    return {
      id: `${SERIAL_EDIT_HISTORY.rowPrefix}:${p.batch}:${p.sn}`,
      // 不是单据，但这一列是"详情往哪儿跳"的依据：库内操作那一行跳的是单据中心的这台机器
      orderId: p.batch,
      direction: SERIAL_EDIT_HISTORY.direction,
      orderNo: p.batch,
      type: SERIAL_EDIT_HISTORY.type,
      typeLabel: SERIAL_EDIT_HISTORY.typeLabel,
      status: SERIAL_EDIT_HISTORY.status,
      bizDate: at,
      confirmedAt: at,
      createdAt: at,
      bookedAt: null,
      sn: p.sn,
      snIndex: Number(p.batchIndex),
      snCount: Number(p.batchCount),
      qty: 1,
      // 改档案不产生金额；填 0 会让「金额」列出现一串 ¥0.00 的假账，所以给 null 让渲染处显示空
      amountCents: null,
      product: products.get(configIdOf(p) ?? '') ?? null,
      warehouse: (p.warehouseId ? whName.get(p.warehouseId) : '') ?? '',
      operator: p.operatorName,
      partner: '',
      handler: null,
      remark: p.reason ?? '',
    } satisfies HistoryRow;
  });
}

/** 仓库名映射（仓库不会被删，整表建一次就够，同 `moves.ts` 的做法） */
async function warehouseNames() {
  const list = await prisma.warehouse.findMany({ select: { id: true, name: true } });
  return new Map(list.map((w) => [w.id, w.name]));
}

/**
 * 每台机器的换绑历史（按时间升序），用来推"这批当时是什么配置"。
 *
 * 取的是**配置五项**的行而不是只 `field='name'`：换绑时这五行的 `fromProductId`/`toProductId`
 * 都会写上（`respec.ts` 按 `field in specPatch` 赋的），而"型号名没变、只把 16G 改成 32G"
 * 恰恰是最常见的那种换绑 —— 只认 name 会把它读成"没换过绑"。
 * 两个正向 `in` 写在同一层是安全的：P2029 那条线要的是 `in` + **否定** 同层。
 */
async function rebindHistory(sns: string[]) {
  const out = new Map<string, Rebind[]>();
  for (const part of chunk(sns, IN_CHUNK)) {
    const rows = await prisma.serialEdit.findMany({
      where: { sn: { in: part }, field: { in: [...SERIAL_SPEC_FIELDS] } },
      select: { sn: true, at: true, batch: true, fromProductId: true, toProductId: true },
      orderBy: { at: 'asc' },
    });
    const seen = new Set<string>();
    for (const r of rows) {
      if (!r.toProductId && !r.fromProductId) continue;
      const at = new Date(r.at).getTime();
      // 一批里那几个字段行指向的是同一次换绑，只算一条
      const key = `${r.sn}|${at}|${r.batch}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const list = out.get(r.sn) ?? [];
      list.push({ at, fromProductId: r.fromProductId, toProductId: r.toProductId });
      out.set(r.sn, list);
    }
  }
  return out;
}

/** 从没换过绑的机器：它当时的配置就是现在的型号（`Serial.productId`）—— 换过的已经由 rebinds 覆盖 */
async function currentProducts(sns: string[], rebinds: Map<string, Rebind[]>) {
  const never = sns.filter((s) => !(rebinds.get(s) ?? []).length);
  const out = new Map<string, string>();
  for (const part of chunk(never, IN_CHUNK)) {
    const rows = await prisma.serialItem.findMany({ where: { sn: { in: part } }, select: { sn: true, productId: true } });
    for (const r of rows) out.set(r.sn, r.productId);
  }
  return out;
}

async function productNames(ids: string[]) {
  const out = new Map<string, HistoryProduct>();
  for (const part of chunk(ids, IN_CHUNK)) {
    const list = await prisma.product.findMany({
      where: { id: { in: part } },
      select: { id: true, name: true, sku: true, cpu: true, gpu: true, ram: true, disk: true },
    });
    for (const p of list) {
      out.set(p.id, { name: p.name, sku: p.sku, cpu: p.cpu, gpu: p.gpu, ram: p.ram, disk: p.disk });
    }
  }
  return out;
}
