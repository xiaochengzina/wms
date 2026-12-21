/**
 * 请求层横切行为：请求体解析与错误映射（从 `index.ts` 的 `buildApp()` 切出来）。
 *
 * 切的依据是**依赖不同**：这一块只依赖 `lib/http.ts` 的 `AppError` 和 Prisma/Fastify 的错误码，
 * 不碰数据库、不碰路由、不碰配置；而 `buildApp()` 剩下的部分是"装插件 + 注册路由"。
 * 混在一起时，改一句外键冲突的中文提示要滚过十五行 `app.register`。
 *
 * **这里没有任何端点注册**，是刻意的：`scripts/docs-drift-check.mjs` 只认
 * `src/server/index.ts` 里直接注册的两个顶层端点和 `src/server/routes/**` 里的注册语句，
 * 把 `app.get(...)` 挪进这种文件会让文档自检当场失明（见 AGENTS.md 第一节）。
 */
import type { FastifyInstance } from 'fastify';
import { AppError } from './lib/http.ts';

export function applyRequestHandlers(app: FastifyInstance): void {
  // JSON 请求体：解析失败必须明确报 400（中文），不能让 Fastify 默认的
  // "Body is not valid JSON but content-type is set to 'application/json'" 漏出来。
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = String(body ?? '').trim();
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new AppError('请求体不是合法 JSON', 400, 'BAD_REQUEST'), undefined);
    }
  });

  // 兜底：有些客户端（curl、PowerShell、脚本）POST 时不带 Content-Type 或用了非常规类型，
  // Fastify 默认会回 415。这里统一按字符串收下来：能解析成 JSON 就用；
  // 不带类型声明的"裸文本"宽容当空对象（保持老脚本可用），
  // 但 Content-Type 明明说自己是 JSON 却解析失败的，必须直接报 400 ——
  // 静默吞成 {} 会让客户端 bug 表现为莫名其妙的"请选择仓库"，最难排查。
  app.addContentTypeParser('*', { parseAs: 'string' }, (req, body, done) => {
    const text = String(body ?? '').trim();
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      const ct = String(req.headers['content-type'] ?? '').toLowerCase();
      if (ct.includes('json')) {
        return done(new AppError('请求体不是合法 JSON', 400, 'BAD_REQUEST'), undefined);
      }
      done(null, {});
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply
        .code(err.statusCode)
        .send({ message: err.message, code: err.code, ...(err.data === undefined ? {} : { data: err.data }) });
    }
    const anyErr = err as { statusCode?: number; message?: string; code?: string };
    if (anyErr.statusCode === 400 && anyErr.message) {
      return reply.code(400).send({ message: anyErr.message });
    }
    // 框架层的请求体超限：原来没有分支，一路落到下面的 500，
    // 界面拿到的是"服务器内部错误"，而浏览器还在传 body 就被掐，只剩一句 Failed to fetch。
    if (anyErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({ code: 'BODY_TOO_LARGE', message: '请求体超过服务端上限，这条请求没有被处理' });
    }
    // Prisma 唯一约束等
    // 库里没有这一列 = **装了新版但没补数据库结构**，不是"服务器内部错误"。
    // 2026-12-21 实测：旧库跑 0.2.0 时批量入库与库位查询一起 500，界面上只有一句
    // "请联系管理员"，而服务端启动时明明已经打印过"数据库结构落后于代码（缺列：
    // InboundLine.handler）"—— 信息是有的，却没送到遇到问题的人面前。
    if (anyErr.code === 'P2022') {
      const meta = (anyErr as { meta?: { column?: string; modelName?: string } }).meta;
      // Prisma 报的 column 有时已经带库表前缀（`main.InboundLine.handler`），
      // 再拼一次 modelName 就成了 `InboundSerial.main.InboundLine.handler` 那种没人看得懂的串
      const raw = meta?.column ?? '';
      const col = raw ? `（缺 ${raw.includes('.') ? raw.replace(/^main\./, '') : `${meta?.modelName ? meta.modelName + '.' : ''}${raw}`}）` : '';
      return reply.code(503).send({
        message:
          `数据库结构落后于程序${col}，请先运行「更新数据库结构」` +
          '（Windows 双击安装目录里的 更新数据库结构.bat，Linux 执行 sh 更新数据库结构.sh；' +
          '源码仓库则停服后 npm run db:migrate，老库从没基线化就先 npm run db:baseline）',
        code: 'SCHEMA_OUTDATED',
      });
    }
    if (anyErr.code === 'P2002') {
      return reply.code(409).send({ message: '数据重复，违反唯一性约束' });
    }
    if (anyErr.code === 'P2025') {
      return reply.code(404).send({ message: '记录不存在' });
    }
    // 外键约束（db.ts 显式打开了 foreign_keys）：引用不存在的档案、或删的还有人引用着。
    // 不映射的话它会一路落到 500，把"你删掉的商品还有单据引用"变成一条没人看得懂的系统错误。
    if (anyErr.code === 'P2003' || anyErr.code === 'P2014') {
      return reply.code(409).send({ message: '这条数据还被其它记录引用着（或关联的记录不存在），请先处理引用' });
    }
    req.log.error({ err }, '未捕获的请求错误');
    return reply.code(500).send({
      // 未预期错误一律只回一句通用提示：原始错误（含请求体）已经进日志。
      // 原来非 prod 会把 Prisma 的报错原文连请求体一起返回给客户端，而 `npm start`
      // 并不设 NODE_ENV，正式跑起来就是这条泄露路径。
      message: '服务器内部错误，请联系管理员',
    });
  });
}
