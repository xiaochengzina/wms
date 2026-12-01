/**
 * 上传大文件到服务端临时区的**共用一道门**。
 *
 * 为什么收在一个文件里：备份（`.db`，200MB 上限）原来和升级包（`.tar`，64MB 上限）走同一套流程
 * （那条已于 2026-12-01 随薄升级功能移除）。共用一份实现的原因仍然成立：
 * ——流式落盘、按声明长度先拒、超限断流、只有管理员能落文件、落地的名字由服务端决定。
 * 这两条路以前各写各的，结果"按 Content-Length 先拒"这一道闸只在其中一条里补齐过：
 * 另一条的表现是浏览器拿到一句 Failed to fetch，用户完全不知道是体积问题。
 * 三道闸写成一份，新增一条上传路就自动带着它们，不会再漏。
 */
import fs from 'node:fs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { badRequest, forbidden, payloadTooLarge } from './http.ts';
import { requireLogin } from './auth.ts';
import { writeAudit } from './audit.ts';
import { newUploadTarget, writeUploadMeta, sweepUploads, type UploadKind } from '../services/restore.ts';

/**
 * 原始文件名走 header，而 header 值是字节串 —— 中文文件名必须由前端先
 * `encodeURIComponent`，这里再解回来；解不动就当没给（后面会因为扩展名不对被拒）。
 */
export function decodeFileName(value: string | string[] | undefined): string {
  const rawValue = Array.isArray(value) ? value[0] : value;
  if (!rawValue) return '';
  try {
    return decodeURIComponent(rawValue).slice(0, 120);
  } catch {
    return String(rawValue).slice(0, 120);
  }
}

/**
 * 角色、扩展名、体积三道闸 —— 必须在**落盘之前**。
 *
 * `preHandler` 跑在 body 解析之后，而解析器就是"边收边写盘"：把 ADMIN 判断放在 preHandler 里，
 * 一个只有 setting:write 的主管照样能把文件写进 data/，只是最后用不了。
 * 那等于给低权限账号开了往服务器落文件的口子。`preParsing` 在解析之前跑，才是这道闸的位置。
 */
export function makeUploadGate(ext: RegExp, extHint: string, limitBytes: number, label: string) {
  return async (req: FastifyRequest) => {
    // 显式走一遍 requireLogin，而不是自己查 session：过期、停用、清 session 那些细节都在里面，
    // 复制一份语义略不同的判断就是下一个事故现场
    await requireLogin(req);
    if (req.user?.role !== 'ADMIN') throw forbidden(`上传${label}只能由管理员账号执行`);
    const name = decodeFileName(req.headers['x-file-name']);
    if (!ext.test(name)) throw badRequest(`只能上传 ${extHint} ${label}文件`);
    // 先按声明的长度拒掉。只靠"边收边数、超了就断流"不够：客户端还在往上写的时候把连接掐了，
    // 浏览器读不到响应，用户看到的又是一句 Failed to fetch。浏览器发 File body 一定带 Content-Length。
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limitBytes) {
      throw payloadTooLarge(
        `要上传的${label}有 ${(declared / 1048576).toFixed(0)}MB，超过 ${(limitBytes / 1048576).toFixed(0)}MB 上限，请求未处理`,
      );
    }
  };
}

/**
 * 流式落盘的解析器。
 *
 * **故意不传 `parseAs`**：那样 Fastify 把原始 stream 直接交给这里，跳过 rawBody 与 bodyLimit ——
 * 内存占用与文件多大无关，代价是上限必须自己数着管（下面就是边收边数）。
 * 落地的文件名由服务端生成（`uploadId`），调用方给的名字只记在旁边的 sidecar 里，
 * 不参与任何路径拼接。
 */
export function makeUploadParser(kind: UploadKind, limitBytes: number, label: string) {
  return (
    req: FastifyRequest,
    raw: NodeJS.ReadableStream & { destroy: () => void },
    done: (err: Error | null, body?: unknown) => void,
  ) => {
    // 扩展名与角色都由上面的 makeUploadGate 管，这里不再重复判一遍：
    // 两层同样的检查意味着内层那句提示永远说不出口（上一轮就是这么把诚实提示做成死代码的）
    const name = decodeFileName(req.headers['x-file-name']);
    const { file, uploadId } = newUploadTarget(kind);
    const ws = fs.createWriteStream(file);
    let received = 0;
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      ws.destroy();
      fs.rmSync(file, { force: true });
      done(err instanceof Error ? err : new Error(String(err)), undefined);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      writeUploadMeta(file, { name, size: received });
      done(null, { uploadId, name, size: received });
    };

    raw.on('data', (chunk: Buffer) => {
      received += chunk.length;
      // 超限立刻断流：继续收下去只会把磁盘写满，而且对方已经不可能拿到成功的响应。
      // 这是兜底路径：分块传输没有 Content-Length 时只能边收边数。
      if (received > limitBytes) {
        raw.destroy();
        fail(payloadTooLarge(`上传的${label}超过 ${(limitBytes / 1048576).toFixed(0)}MB 上限，已丢弃`));
      }
    });
    raw.on('error', fail);
    ws.on('error', fail);
    ws.on('finish', succeed);
    raw.pipe(ws);
  };
}

/**
 * 上传完成后的一步：清一次过期临时文件、回 `uploadId`。
 * 审计动作与目标类型由调用方给 —— 用文案（"备份"/"升级包"）反推该记哪种动作，
 * 改一句提示词就会静默改错审计口径。
 */
export function makeUploadHandler(audit: { action: string; targetType: string }) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    sweepUploads();
    const body = req.body as { uploadId?: string; name?: string; size?: number } | undefined;
    if (!body?.uploadId) throw badRequest('上传内容为空，请确认按对应的 Content-Type 发送文件本体');
    await writeAudit(req, {
      action: audit.action,
      targetType: audit.targetType,
      targetId: body.uploadId,
      detail: { name: body.name, size: body.size },
    });
    reply.header('Content-Type', 'application/json');
    return { ok: true, uploadId: body.uploadId, name: body.name, size: body.size };
  };
}
