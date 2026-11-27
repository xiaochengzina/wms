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
 * 写操作审计。失败不影响主流程（审计不能把业务搞崩）。
 * 所有会改变库存或基础资料的动作都应该调用它，这是后期追责的唯一依据。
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
    req.log.warn({ err }, '写入审计日志失败');
  }
}
