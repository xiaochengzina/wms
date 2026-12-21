import fs from 'node:fs';
import { auditStats } from '../lib/audit.ts';
import { DISK_WARN_GB, freeGbFor } from '../lib/disk.ts';
import path from 'node:path';
import { prisma } from '../db.ts';
import { config, ROOT_DIR } from '../env.ts';
import { verifyBalances } from './stock.ts';
import { sweepUploads } from './restore.ts';
import { withWriteQueue } from './writeQueue.ts';
import { errMessage } from '../lib/http.ts';

/**
 * 例行维护 —— 正式系统的"体检"，全部是自动的：
 *
 *   1. 清理过期会话（不然 Session 表只增不减）
 *   2. WAL 检查点（PASSIVE：能合并多少合并多少，绝不为了清空 -wal 去顶住用户的写）
 *   3. 自动对账（用流水重算余额，和余额表比对）—— 数据完整性的"哨兵"
 *   4. 审计日志按保留期清理（默认 730 天，`audit.retentionDays` 可改，0 = 永不删）
 *   5. 运行日志体积提醒（文件被托盘持有，只能提醒运维在停服后归档）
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
  /** 运行日志过大时的一句提醒，正常时没有这个字段 */
  logWarn?: string;
  /** 库所在盘的剩余 GB（拿不到就没有这个字段） */
  diskFreeGb?: number;
  /** 累计审计写入失败次数（只在 >0 时出现，见审查 P2-32） */
  auditFailures?: number;
  ms: number;
}

/**
 * 分批删除：每批 BATCH_DELETE 行，每批单独排一次写队列。
 *
 * 为什么不是一条 deleteMany 搞定：那一条语句会**一直占着 SQLite 的写锁**直到删完。
 * 实测在 2 核机上，维护任务在启动 60 秒后跑这条清理，正好赶上有人在批量入库，
 * 结果写路径整个卡住 —— 读全部正常，任何写（连登录）都不返回，而且不会自己好。
 * 切成 500 行一批之后，锁被分成一小段一小段，中间别人进得来；
 * 一次维护最多跑 MAX_DELETE_BATCHES 批，剩下的下次再来（它本来就是每天一次的事）。
 */
const BATCH_DELETE = 500;
const MAX_DELETE_BATCHES = 50;

async function deleteExpired<T extends { id: string }>(
  find: (before: Date, take: number) => Promise<T[]>,
  remove: (ids: string[]) => Promise<number>,
  before: Date,
): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_DELETE_BATCHES; i++) {
    const rows = await find(before, BATCH_DELETE);
    if (!rows.length) break;
    const n = await withWriteQueue(() => remove(rows.map((r) => r.id)));
    total += n;
    if (rows.length < BATCH_DELETE) break;
  }
  return total;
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

  // 1. 过期会话清理（分批，见 deleteExpired 上面那段）
  try {
    const now = new Date();
    report.sessionsRemoved = await deleteExpired(
      (before, take) => prisma.session.findMany({ where: { expiresAt: { lt: before } }, select: { id: true }, take }),
      (ids) => prisma.session.deleteMany({ where: { id: { in: ids } } }).then((r) => r.count),
      now,
    );
  } catch (err) {
    console.warn('[maintenance] 会话清理失败：', errMessage(err));
  }

  // 2. WAL 检查点。
  //    这里必须用 PASSIVE，不能用 TRUNCATE：TRUNCATE 要拿到独占才能清空 -wal，
  //    有人在写的时候它会一边等一边把后面的写者顶住 —— 实测压测期间每个入库事务都要等 5 秒
  //    （正好是 busy_timeout），维护任务自己的清理也直接失败。
  //    PASSIVE 只做"现在能合并多少就合并多少"，从不等待、从不阻塞写者；
  //    真正需要把 -wal 归零的是关闭路径（shutdown 里那句 TRUNCATE 保留，那时没有别的写者）。
  try {
    await prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(PASSIVE);');
  } catch (err) {
    report.walCheckpoint = String(errMessage(err)).slice(0, 120);
  }

  // 3. 自动对账
  try {
    const v = await verifyBalances();
    report.verify = { ok: v.ok, checked: v.checked, issues: v.issues.length };
    if (!v.ok) {
      console.warn(
        `[maintenance] ⚠️ 对账发现 ${v.issues.length} 处差异（${report.reason}）—— 请到「系统设置 → 数据备份」点「立即备份」保护现场` +
          `（源码仓库里等价命令 npm run db:backup；发布包里没有 npm，用 runtime\\node.exe scripts\\backup.mjs）`,
      );
    }
  } catch (err) {
    report.verify = { ok: false, checked: 0, issues: -1 };
    console.warn('[maintenance] 对账执行失败：', errMessage(err));
  }

  // 4. 审计日志保留期
  // 以前 AuditLog 只进不出：每次出入库、每次登录失败都写一行，跑几年就成千万行，
  // 而它唯一的用途是"最近出问题时查一下谁干的"。默认留 730 天（两年足够追溯任何一笔账），
  // 天数可在 AppSetting 的 audit.retentionDays 里调，设 0 表示永不删。
  try {
    const setting = await prisma.appSetting.findUnique({ where: { key: 'audit.retentionDays' } });
    const days = setting ? Number(setting.value) : 730;
    if (Number.isFinite(days) && days > 0) {
      const before = new Date(Date.now() - days * 86400000);
      // 审计保留期清理：必须先把待删 id 批量查出来再删（一次性 deleteMany 按条件写
      // 会在 SQLite 上锁太久，实测一次清 6000 条能把维护任务卡住）。
      // 这是审计的**维护路径**、不是把审计当日志表读给业务看，故给显式豁免标记
      // （conventions-check 规则 8 只放行带标记的地方，避免白名单被悄悄扩大）。
      // 审计豁免
      const removed = await deleteExpired(
        (cut, take) => prisma.auditLog.findMany({ where: { at: { lt: cut } }, select: { id: true }, take }),
        (ids) => prisma.auditLog.deleteMany({ where: { id: { in: ids } } }).then((r) => r.count),
        before,
      );
      if (removed > 0) console.log(`[maintenance] 清理 ${days} 天前的审计日志 ${removed} 条`);
    }
  } catch (err) {
    console.warn('[maintenance] 审计日志清理失败：', errMessage(err));
  }

  // 5. 运行日志体积提醒
  // logs\server.log 是被托盘程序（父进程）重定向持有的，服务自己去删/改名在 Windows 上
  // 会撞上文件占用；这里只做提醒，让运维在停服后自行归档。超过 64MB 提示一次。
  try {
    const logFile = path.join(ROOT_DIR, 'logs', 'server.log');
    if (fs.existsSync(logFile)) {
      const mb = fs.statSync(logFile).size / 1048576;
      if (mb > 64) {
        report.logWarn = `logs/server.log 已到 ${mb.toFixed(0)} MB，建议停止服务后归档或删除`;
        console.warn(`[maintenance] ⚠️ ${report.logWarn}`);
      }
    }
  } catch {
    // 拿不到就不提醒，不影响其它维护项
  }

  // 6. 没人来取的上传临时文件
  // 「上传备份文件」这条路是流式落盘的：传完却没点恢复（关页面、改主意），文件就留在
  // data/restore-upload-*.db。以前只有"下一次上传"才会顺手清 —— 那就意味着
  // 只要不再上传，它永远占着磁盘，重启也不管。挂到维护里，最迟下次启动就清掉。
  try {
    const removed = sweepUploads();
    if (removed > 0) console.log(`[maintenance] 清理没人取的上传临时文件 ${removed} 个（${report.reason}）`);
  } catch (err) {
    console.warn('[maintenance] 上传临时文件清理失败：', errMessage(err));
  }

  // 6.5 磁盘剩余空间（审查 P2-23）
  // 以前只在**启动那一刻**看一眼：装完之后跑几个月、备份堆到几十 GB 把盘写满，
  // 没有任何地方会说。备份默认与库同盘 —— 写满等于同时失去"备份"和"能启动"两件事。
  {
    const freeGb = freeGbFor(config.dbFile);
    if (freeGb !== null) {
      report.diskFreeGb = Number(freeGb.toFixed(2));
      if (freeGb < DISK_WARN_GB) {
        console.warn(`[maintenance] ⚠️ 磁盘剩余仅 ${freeGb.toFixed(1)} GB，建议清理 backups/ 或换盘`);
      }
    }
  }

  // 7. 审计写入是否在静默失败（审查 P2-32）
  // 审计是"谁在什么时候干了什么"的唯一依据；它写不进去时业务一切照常，
  // 于是追责能力在无声减少 —— 必须有一个会响的地方。
  {
    const { failures } = auditStats();
    if (failures > 0) {
      report.auditFailures = failures;
      console.warn(`[maintenance] ⚠️ 累计 ${failures} 次审计写入失败，追责依据可能不完整（见日志与 /api/health）`);
    }
  }

  report.ms = Date.now() - t0;

  try {
    const value = JSON.stringify(report);
    await withWriteQueue(() => prisma.appSetting.upsert({
      where: { key: HEALTH_KEY },
      create: { key: HEALTH_KEY, value },
      update: { value },
    }));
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
    runMaintenance(reason).catch((err) => console.warn('[maintenance] 失败：', errMessage(err)));

  setTimeout(() => safe('startup'), 60_000).unref?.();
  timer = setInterval(() => safe('daily'), 24 * 3600_000);
  timer.unref?.();
  console.log('[maintenance] 例行维护已启动（过期会话 / WAL 检查点 / 自动对账 / 审计保留期 / 日志体积提醒 / 上传临时文件，启动 60 秒后跑一次，之后每 24 小时）');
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
