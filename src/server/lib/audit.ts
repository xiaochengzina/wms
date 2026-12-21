import type { FastifyRequest } from 'fastify';
import { prisma } from '../db.ts';
import { queuedWrite } from '../services/writeQueue.ts';

interface AuditInput {
  action: string;
  targetType?: string;
  targetId?: string;
  detail?: unknown;
}

/**
 * 审计写入失败的累计次数。
 *
 * 为什么要数出来（审查 P2-32）：审计是"后期追责的唯一依据"，而它失败时
 * 只有一条 `req.log.warn` —— 服务照常、业务照常，**追责依据在静默减少**。
 * 这个数由 `/api/health` 与系统体检报出来，让"写不进去"至少是个看得见的事件。
 */
export let auditFailures = 0;

export function auditStats() {
  return { failures: auditFailures };
}

/**
 * 写操作审计。失败不影响主流程（审计不能把业务搞崩）。
 * 所有会改变库存或基础资料的动作都应该调用它，这是后期追责的唯一依据。
 *
 * 已知代价：审计写在业务事务**之后**，所以一次写操作要占**两个写队列位**
 * （单写者下意味着每次写的排队翻倍）。没有把它挪进业务事务，是权衡后的决定：
 * 那要给约 30 个端点各改一次签名、把 `tx` 传进审计，而按底线 6
 * "业务事实不许寄存在审计日志里"，审计少一条不该让业务回滚 ——
 * 反过来若审计在事务内失败，就会让一笔已经算对的库存变动整体回滚。
 * 这里的排队成本由并发自检兜着（实测 p95 仍在 50ms 量级）。
 */
export async function writeAudit(req: FastifyRequest, input: AuditInput): Promise<void> {
  try {
    const user = req.user;
    // 排队：审计是"每个写操作都要来一条"的写，不入队就躲过看门狗，
    // 写路径卡死时它既不做自愈的触发器、也得不到超时的机会
    await queuedWrite(() =>
      prisma.auditLog.create({
        data: {
          userId: user?.id ?? null,
          username: user?.username ?? 'anonymous',
          action: input.action,
          targetType: input.targetType ?? null,
          targetId: input.targetId ?? null,
          detail:
            input.detail === undefined
              ? null
              : typeof input.detail === 'string'
                ? input.detail
                : JSON.stringify(input.detail).slice(0, 4000),
          ip: req.ip,
        },
      }),
    );
  } catch (err) {
    auditFailures += 1;
    req.log.warn({ err }, `写入审计日志失败（累计 ${auditFailures} 次）`);
  }
}
