import { prisma } from '../db.js';
import { verifyBalances } from './stock.js';

/**
 * 例行维护 —— 正式系统的"体检"，全部是自动的：
 *
 *   1. 清理过期会话（不然 Session 表只增不减）
 *   2. WAL 检查点（把 -wal 文件合并回主库，防止它无限膨胀）
 *   3. 自动对账（用流水重算余额，和余额表比对）—— 数据完整性的"哨兵"
 *
 * 结果存档在 AppSetting 的 system.lastHealth，「系统设置」页面直接可见。
 * 对账发现问题不会自动"修数据"（自动改账是危险操作），只做记录并提示人工处理。
 */

export const HEALTH_KEY = 'system.lastHealth';

export interface HealthReport {
  at: string;
  reason: 'startup' | 'daily';
  sessionsRemoved: number;
  walCheckpoint: string;
  verify: { ok: boolean; checked: number; issues: number };
  ms: number;
}

export async function runMaintenance(reason: 'startup' | 'daily'): Promise<HealthReport> {
  const t0 = Date.now();
  const report: HealthReport = {
    at: new Date().toISOString(),
    reason,
    sessionsRemoved: 0,
    walCheckpoint: 'ok',
    verify: { ok: true, checked: 0, issues: 0 },
    ms: 0,
  };

  // 1. 过期会话清理
  try {
    const del = await prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    report.sessionsRemoved = del.count;
  } catch (err: any) {
    console.warn('[maintenance] 会话清理失败：', err?.message ?? err);
  }

  // 2. WAL 检查点（TRUNCATE：合并并清空 -wal 文件）
  try {
    await prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch (err: any) {
    report.walCheckpoint = String(err?.message ?? err).slice(0, 120);
  }

  // 3. 自动对账
  try {
    const v = await verifyBalances();
    report.verify = { ok: v.ok, checked: v.checked, issues: v.issues.length };
    if (!v.ok) {
      console.warn(
        `[maintenance] ⚠️ 对账发现 ${v.issues.length} 处差异（${report.reason}）—— 请到「系统设置」查看，并运行 npm run db:backup 保护现场`,
      );
    }
  } catch (err: any) {
    report.verify = { ok: false, checked: 0, issues: -1 };
    console.warn('[maintenance] 对账执行失败：', err?.message ?? err);
  }

  report.ms = Date.now() - t0;

  try {
    const value = JSON.stringify(report);
    await prisma.appSetting.upsert({
      where: { key: HEALTH_KEY },
      create: { key: HEALTH_KEY, value },
      update: { value },
    });
  } catch {
    // 存档失败不影响主流程
  }

  return report;
}

let timer: NodeJS.Timeout | null = null;

/** 启动 60 秒后做一次，之后每 24 小时一次 */
export function startMaintenance(): void {
  if (timer) return;
  const safe = (reason: 'startup' | 'daily') =>
    runMaintenance(reason).catch((err) => console.warn('[maintenance] 失败：', err?.message ?? err));

  setTimeout(() => safe('startup'), 60_000).unref?.();
  timer = setInterval(() => safe('daily'), 24 * 3600_000);
  timer.unref?.();
  console.log('[maintenance] 例行维护已启动（会话清理 / WAL 检查点 / 自动对账，每 24 小时）');
}

export async function readHealth(): Promise<HealthReport | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: HEALTH_KEY } });
  if (!row) return null;
  try {
    return JSON.parse(row.value) as HealthReport;
  } catch {
    return null;
  }
}
