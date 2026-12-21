/**
 * 库存引擎的公共层：事务配置、记账时间口径、状态文案、SN 文本解析、余额增减。
 * 只放被多片共用的东西；业务片各自开 writeTx，事务边界不在这一层。
 * docStatusMap / validLedgerRows 放这里而不是放进"入库撤销"那片，是因为出库撤销的调拨分支也用它。
 * bumpBalance 的口径（带符号增量、余额键 = 商品×仓库）必须和 ./verify.ts 的对账判据一致 —— 两边都要改。
 */

import { SERIAL_STATUS } from '../../../shared/constants.ts';
import type {Tx} from '../../db.ts';

/** 交互式事务配置：序列号逐件处理可能较慢，放宽超时 */
export const TX_OPTIONS = { timeout: 30_000, maxWait: 15_000 };

/**
 * 把一批 id 切成多段，供 `where: { in: [...] }` 这类语句用。
 *
 * SQLite 一条语句能绑多少个参数是**编译期**定的（`SQLITE_MAX_VARIABLE_NUMBER`，
 * 历史默认值只有 999）。本机实测：一次 `IN` 两万个 id、一次 `createMany` 两万行
 * （约二十万个参数）都没事 —— 但那是**这一份**引擎的数，Linux 那份没实测过
 * （AGENTS 里 Linux 侧升级还挂着待办），而撞上线时的报错是数据库层的、人看不懂。
 * 一段 2000 既留了十倍余量，又把"每台一条 UPDATE"退化不回得来（8000 台 = 4 条语句）。
 */
export const IN_CHUNK = 2000;
export function chunk<T>(arr: T[], size = IN_CHUNK): T[][] {
  if (arr.length <= size) return arr.length ? [arr] : [];
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export interface OpCtx {
  userId: string;
  username: string;
}

export const statusLabel = (s: string) => SERIAL_STATUS[s]?.label ?? s;
export const orderStatusLabel = (s: string) =>
  s === 'DRAFT' ? '草稿' : s === 'CONFIRMED' ? '已确认' : s === 'CANCELLED' ? '已作废' : s;

/**
 * 决定这笔业务记在哪个时间点，并把它存进单据的 `bookedAt`。
 *
 * 两套时间口径，用途不同，看报表时先分清：
 *   - 单据 bizDate：业务上属于哪天 —— 历史记录、对账、导出都按它筛（这是给人对账的口径）。
 *   - 流水 occurredAt / 单据 bookedAt：这笔账"记"在什么时候 —— 当天作业记真实时间
 *     （能看到"刚才几点动的"），补录记业务日期（几个月前的采购不会全挤在今天）。
 *
 * 原来这里是 `gap > 36 小时 ? bizDate : now`。36 小时那个魔法数站不住：
 * `bizDate` 是当天 00:00，所以"昨天的单"离现在的间隔在 24–48 小时之间浮动 ——
 * 同一张昨天的补录单，早上确认记在今天、晚上确认记在昨天，
 * 记账时间取决于操作员几点上班。本系统这两个撤销时间 bug 都出在它身上。
 * 现在按**日历天**判定（不是今天就记在业务日期上），并且把算出来的值存进 `bookedAt`，
 * 撤销时直接复用，不再重算。
 */
export function bookingTimeOf(bizDate: Date, now = new Date()): Date {
  const sameDay =
    bizDate.getFullYear() === now.getFullYear() &&
    bizDate.getMonth() === now.getMonth() &&
    bizDate.getDate() === now.getDate();
  return sameDay ? now : bizDate;
}

/**
 * 解析序列号文本：支持换行、逗号、空格、分号、制表符混合分隔（扫码枪逐行扫入或粘贴 Excel 列）。
 * 统一转大写并去重，避免同一台机器因大小写差异产生两条档案。
 */
export function parseSnList(input: unknown): string[] {
  if (!input) return [];
  let arr: unknown[] = [];
  if (Array.isArray(input)) {
    arr = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    // 兼容 JSON 数组字符串
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) arr = parsed;
      } catch {
        /* 当作普通文本处理 */
      }
    }
    if (arr.length === 0) {
      arr = trimmed.split(/[\s,;，；、\t]+/);
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of arr) {
    const sn = String(raw ?? '').trim().toUpperCase();
    if (!sn) continue;
    if (seen.has(sn)) continue;
    seen.add(sn);
    out.push(sn);
  }
  return out;
}

/** 调整库存余额（在事务内调用；数量为有符号增量） */
export async function bumpBalance(
  tx: Tx,
  productId: string,
  warehouseId: string,
  delta: number,
): Promise<void> {
  if (delta === 0) return;
  await tx.stockBalance.upsert({
    where: { productId_warehouseId: { productId, warehouseId } },
    create: { productId, warehouseId, qty: delta },
    update: { qty: { increment: delta } },
  });
}

/** 查一批单据号各自的当前状态（流水 bizNo → 单据 status） */
export async function docStatusMap(tx: Tx, orderNos: unknown[]): Promise<Map<string, string>> {
  const nos = [...new Set(orderNos.filter(Boolean) as string[])];
  const map = new Map<string, string>();
  if (!nos.length) return map;
  const [ins, outs] = await Promise.all([
    tx.inboundOrder.findMany({ where: { orderNo: { in: nos } }, select: { orderNo: true, status: true } }),
    tx.outboundOrder.findMany({ where: { orderNo: { in: nos } }, select: { orderNo: true, status: true } }),
  ]);
  for (const o of [...ins, ...outs]) map.set(o.orderNo, o.status);
  return map;
}

/** 流水行去噪：去掉挂在本单和已作废单据上的行，剩下的才是"真实续接的历史" */
// 只约束"必须有 bizNo"，其余字段用类型参数原样带回去：
// 这个函数做的是去噪，不是投影 —— 写成固定行类型会把调用方 include 进来的东西抹掉，
// 而原来这里的 `any[]` 是让两边各自瞎猜。
/**
 * 按流水汇总"入了几台 / 出了几台"时**必须排除作废单的腿**。
 *
 * 撤销写的是**同一个 bizNo 的反向腿**（`direction: OUT, qty: -1`），所以不过滤的话，
 * 一张作废的 50 台入库单会在大屏上变成"入库 50 台、出库 50 台"——单据数也一样，
 * 同一张作废单会同时被算进入库单数和出库单数。
 * 净额（入 - 出）不受影响，所以余额与对账一直是对的；坏掉的是"台数"这种业务计数。
 *
 * JS 侧走 `docStatusMap` 过滤（与 `validLedgerRows` 同一口径），SQL 侧拼这个片段；
 * 两边是否一致由 `test:api` 里"作废单不进大屏趋势/统计"那两条断言钉住，不靠注释。
 */
export const LEDGER_EXCLUDE_CANCELLED =
  " AND bizNo NOT IN (SELECT orderNo FROM InboundOrder WHERE status = 'CANCELLED')" +
  " AND bizNo NOT IN (SELECT orderNo FROM OutboundOrder WHERE status = 'CANCELLED')";

/**
 * 既不是"进"也不是"出"的四条流水类型：**撤销的反向冲销腿** + **换绑的一对账目腿**。
 *
 * 大屏「最近出入库」按它筛掉这些行。它们和真正的业务腿长得一样（有方向、有台数、有单号），
 * 画成「入库 / 出库」就会让人以为发生了业务 —— 2026-12-21 他报的正是这个：
 * 撤回一张入库单，大屏下面多出一条「出库」。
 * 流水页 / 历史记录**不过滤**，那两处本来就该看得见冲销痕迹（底线 3：作废是反向冲销不是删行）。
 */
export const LEDGER_NON_BUSINESS_BIZ_TYPES = ['REVERSE_IN', 'REVERSE_OUT', 'RESPEC_IN', 'RESPEC_OUT'] as const;

export async function validLedgerRows<T extends { bizNo: string }>(tx: Tx, rows: T[], excludeOrderNo: string): Promise<T[]> {
  const statuses = await docStatusMap(tx, rows.map((r) => r.bizNo));
  return rows.filter((r) => r.bizNo !== excludeOrderNo && statuses.get(r.bizNo) !== 'CANCELLED');
}
