/**
 * 服务端装配层：建 Fastify 实例、挂插件、注册路由、起监听、打横幅。
 *
 * 这一层刻意保持"看得完"：横切的东西分在三个邻居文件里 ——
 * `request-handlers.ts`（请求体解析与错误映射）、`startup.ts`（启动自检与横幅）、
 * `lan-url.ts`（本机局域网地址，`services/https.ts` 也引它）。
 *
 * **两个顶层端点的注册必须留在这个文件里**（`/api/health`、`/api/system/shutdown`）：
 * `scripts/docs-drift-check.mjs` 只静态扫 `src/server/index.ts` 的这一层
 * 和 `src/server/routes/**`，挪走就等于把这两个端点从文档门禁里摘掉（见 AGENTS.md 第一节）。
 * 同理，`shutdown()` 也留在这里：`services/relaunch.ts`、
 * `services/restore.ts` 三处是 `await import('../index.ts')` 动态取它的。
 */
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import { config } from './env.ts';
import { errCode, errMessage, localEndpointAllowed } from './lib/http.ts';
import { initDatabase, prisma } from './db.ts';
import { auditStats } from './lib/audit.ts';
import { writeQueueStats } from './services/writeQueue.ts';
import { applyRequestHandlers } from './request-handlers.ts';
import { bestLanHttpsUrl, bestLanUrl } from './lan-url.ts';
import { selfCheck, startupBanner } from './startup.ts';
import { webFreshnessCached } from './lib/web-fresh.ts';
import { acquireDbLock, dbLockHolder, releaseDbLock, type DbLock } from './lib/db-lock.ts';

import authRoutes from './routes/auth.ts';
import productRoutes from './routes/products.ts';
import partnerRoutes from './routes/partners.ts';
import warehouseRoutes from './routes/warehouses.ts';
import inboundRoutes from './routes/inbound.ts';
import outboundRoutes from './routes/outbound.ts';
import stockRoutes, { optionRoutes } from './routes/stock.ts';
import historyRoutes from './routes/history.ts';
import loanRoutes from './routes/loans.ts';
import stocktakeRoutes from './routes/stocktakes.ts';
import dataTableRoutes from './routes/data-table.ts';
import systemRoutes from './routes/system.ts';
import { startBackupScheduler } from './services/backup.ts';
import { startMaintenance } from './services/maintenance.ts';
import { ensureCertificate } from './services/https.ts';
import { syncAutostart } from './services/autostart.ts';
import { clearCrashHistory } from './services/relaunch.ts';
import { APP_VERSION } from './version.ts';
import userRoutes from './routes/users.ts';
import auditRoutes from './routes/audit.ts';
import dashboardRoutes from './routes/dashboard.ts';

export const startedApps: FastifyInstance[] = [];

/**
 * 优雅关闭：先做 WAL 检查点（把未落盘的数据合并回主库文件），
 * 再关闭所有监听、断开数据库连接，最后退出。
 * 这样即使紧接着断电/重启，数据库也处于干净状态。
 */
let shuttingDown = false;
/** 单实例锁（见 lib/db-lock.ts）。停止时必须放掉，否则下一次启动要等 30 秒心跳过期 */
let dbLock: DbLock | null = null;
/**
 * @param exitCode 正常停止是 0；**崩溃自愈必须是非 0** —— 否则 `systemctl` 看到的是
 *   "进程干净退出"，`NRestarts` 也不再是能提示"这台机器反复在崩"的信号。
 */
export async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n正在优雅停止（${reason}）…`);

  // 看门狗：优雅关闭本身必须有上界。实测过一次 /shutdown 之后端口已经不再监听，
  // 但进程卡在 prisma.$disconnect() 上没退出 —— 于是数据库连接一直被占着，
  // 后续任何结构变更都撞 "database is locked"，而托盘那边显示"已停止"，很难联想到一起。
  // 检查点已经做完（数据落盘），这时候保命的是"进程一定要退出"，不是"一定要干净断开"。
  const watchdog = setTimeout(() => {
    console.warn('  优雅关闭超过 8 秒仍未退出，强制结束（数据已在检查点落盘）。');
    process.exit(exitCode);
  }, 8000);
  watchdog.unref?.();

  try {
    await prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // 检查点失败不阻塞关闭
  }
  for (const app of startedApps) {
    try {
      await app.close();
    } catch {
      // 逐个关，失败也继续
    }
  }
  try {
    await prisma.$disconnect();
  } catch {
    // 断开失败也要退出
  }
  releaseDbLock(dbLock);
  dbLock = null;
  clearTimeout(watchdog);
  console.log('服务已停止，数据已落盘。');
  process.exit(exitCode);
}

export function buildApp(opts: { https?: { key: string; cert: string } } = {}) {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    bodyLimit: 20 * 1024 * 1024,
    // 不设 trustProxy：本服务前面没有反向代理。开了它 req.ip 会被
    // X-Forwarded-For 任意伪造 —— 而局域网守卫依赖 req.ip，不能建立在可伪造的头上面。
    ...(opts.https ? { https: opts.https } : {}),
  });

  app.register(cookie);
  applyRequestHandlers(app);

  // 安全响应头（审查 P2-13）。本项目是纯局域网服务，这些不是攻防工事，
  // 而是三条几乎零成本的默认值：
  // - nosniff：不让浏览器把 .db 下载之类的响应猜成 HTML 去渲染；
  // - frame-ancestors / X-Frame-Options：别的站点不能把系统嵌进去做点击劫持
  //   （Cookie 是 SameSite=lax，本来也带不进跨站 iframe，这里是把话说在明处）；
  // - Referrer-Policy：内网地址（192.168.x.x）不随外链泄露出去。
  // CSP 刻意放宽到能用为止：`web/index.html` 里有一段内联 <style>，
  // antd 也大量用内联 style 属性，所以 style-src 必须留 'unsafe-inline'；
  // 脚本只允许同源（打包后是一个 module 文件），这条是真约束。
  app.addHook('onSend', async (_req, reply, payload) => {
    if (!reply.hasHeader('X-Content-Type-Options')) reply.header('X-Content-Type-Options', 'nosniff');
    if (!reply.hasHeader('X-Frame-Options')) reply.header('X-Frame-Options', 'SAMEORIGIN');
    if (!reply.hasHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'same-origin');
    if (!reply.hasHeader('Content-Security-Policy')) {
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
      );
    }
    return payload;
  });

  // ---------------------------------------------------------------- 业务路由
  app.register(authRoutes, { prefix: '/api/auth' });
  app.register(productRoutes, { prefix: '/api/products' });
  app.register(partnerRoutes, { prefix: '/api/partners' });
  app.register(warehouseRoutes, { prefix: '/api/warehouses' });
  app.register(inboundRoutes, { prefix: '/api/inbound' });
  app.register(outboundRoutes, { prefix: '/api/outbound' });
  app.register(stockRoutes, { prefix: '/api/stock' });
  app.register(historyRoutes, { prefix: '/api/history' });
  app.register(dataTableRoutes, { prefix: '/api/data-table' });
  app.register(loanRoutes, { prefix: '/api/loans' });
  app.register(stocktakeRoutes, { prefix: '/api/stocktakes' });
  app.register(systemRoutes, { prefix: '/api/system' });
  app.register(optionRoutes, { prefix: '/api' });
  app.register(userRoutes, { prefix: '/api/users' });
  app.register(auditRoutes, { prefix: '/api/audit' });
  app.register(dashboardRoutes, { prefix: '/api/dashboard' });

  /**
   * 健康探针。以前 `ok` 是写死的 `true`（审查 P1-34）：
   * 库连不上、写队列卡死几十秒，这个端点照样回 200 `ok:true` ——
   * 而它是唯一一个"不需要登录、外面能问"的入口，等于装了个永远不响的警报器。
   * 现在它说实话：`ok` 只在数据库能应答时为真，另外报出应答耗时与写队列积压。
   * （只做"说实话的探针"，不接外部监控/告警 —— 那是他明确不要的。）
   */
  app.get('/api/health', async () => {
    const fresh = webFreshnessCached();
    let db: { ok: boolean; ms?: number; error?: string };
    try {
      const t0 = Date.now();
      await prisma.$queryRaw`SELECT 1`;
      db = { ok: true, ms: Date.now() - t0 };
    } catch (err) {
      db = { ok: false, error: (err as Error)?.message?.slice(0, 160) ?? '未知错误' };
    }
    const queue = writeQueueStats();
    return {
      ok: db.ok,
      version: APP_VERSION,
      lanUrl: bestLanUrl(),
      lanHttpsUrl: bestLanHttpsUrl(),
      // 服务着的网页是不是当前代码构建的（发布包里没有源码时给 null，而不是"不过期"这个假消息）
      webStale: fresh.hasSources ? fresh.stale : null,
      db,
      // 审计写入失败累计。审计是追责的唯一依据，它失败必须是**看得见的事件**，
      // 而不是只躺在一条 warn 日志里（审查 P2-32）
      audit: auditStats(),
      // 写队列积压：pending>0 且 oldestWaitMs 接近 30 秒（`WRITE_QUEUE_MAX_WAIT_MS`）
      // 就是"页面能看、点什么都没反应"的那个状态，以前只有事后翻日志才知道
      queue,
      time: new Date().toISOString(),
    };
  });

  // 优雅关闭端点：只允许本机进程调用（托盘程序走的这条路）。
  // 不要求登录是因为停止脚本没有会话；限定回环地址 + 挡住浏览器跨站请求后，
  // 远程和"服务器本机浏览器里挂的网页"都无法触发。
  app.post('/api/system/shutdown', async (req, reply) => {
    if (!localEndpointAllowed(req)) {
      return reply.code(403).send({ message: '关闭服务只允许在本机执行' });
    }
    reply.send({ ok: true, message: '服务正在停止' });
    setTimeout(() => void shutdown('本机停止请求'), 300);
  });

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) {
      return reply.code(404).send({ message: `接口不存在：${req.method} ${req.url}` });
    }
    if (fs.existsSync(config.webDist)) {
      return reply.sendFile('index.html');
    }
    return reply
      .type('text/html; charset=utf-8')
      .send(
        '<h1>前端尚未构建</h1><p>请先执行 <code>npm run build</code>，或在开发模式下访问 Vite 地址 http://localhost:5173</p>',
      );
  });

  // ---------------------------------------------------------------- 前端静态资源
  if (fs.existsSync(config.webDist)) {
    app.register(fastifyStatic, { root: config.webDist, prefix: '/' });
  }

  startedApps.push(app);
  return app;
}

async function main() {
  // 同一份库只允许一个进程写（审查 P2-21）。以前只靠 listen 抢端口：
  // 改一下 PORT 就能开第二个进程连同一份 .db，那时写队列（只在进程内串行）
  // 与"单写者"假设同时失效，表现是余额与流水偶发对不上，而日志里什么都不会说。
  const lock = acquireDbLock(config.dbFile);
  if (!lock) {
    const who = dbLockHolder(config.dbFile);
    console.error('');
    console.error('✗ 已经有另一个服务在写这份库，拒绝启动。');
    console.error(`  数据库   ${config.dbFile}`);
    console.error(`  持有者   PID ${who.pid ?? '?'}（端口 ${who.port ?? '?'}，${who.ageSec ?? '?'} 秒前还在心跳）`);
    console.error('  怎么办   先停掉那一个（托盘右键「停止服务」或 node scripts/stop-server.mjs）；');
    console.error('           确实要并行开两份，请给第二份单独指定 WMS_DB_FILE，或设 WMS_FORCE_START=1（不推荐）。');
    process.exit(1);
  }
  dbLock = lock;

  await initDatabase();

  const warnings = await selfCheck().catch((err) => {
    console.error(errMessage(err));
    process.exit(1);
  });

  const app = buildApp();

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    // 启动失败要按原因说人话。最常见的是端口被占（80 被 IIS / 另一个 node 实例占着），
    // 而 Prisma/Fastify 那句原文对"双击启动"的使用者毫无意义。
    // 这一条在 Windows 上尤其重要：绿色包是双击启动的，控制台一闪就没了。
    const code = errCode(err);
    const name = err instanceof Error ? err.name : '';
    if (code === 'EACCES' && (config.port < 1024 || config.httpsPort < 1024)) {
      console.error(
        `  启动失败：端口 ${config.port} 需要管理员权限（1024 以下是特权端口）。\n` +
          `  要么以管理员身份运行，要么在 .env 里改成 PORT=8080 这类高位端口。`,
      );
    } else if (code === 'EADDRINUSE') {
      console.error(
        `  启动失败：端口 ${config.port} 已经被占用。\n` +
          `  多半是已经有一个实例在跑 —— 先看托盘图标，或跑 npm run stop 停掉它；\n` +
          `  也可能是 IIS / 别的程序占着 80。要换端口在 .env 里写 PORT=8080。`,
      );
    } else {
      console.error(`  启动失败（${code || name || 'Error'}）：${errMessage(err)}`);
    }
    app.log.error(err, '启动失败');
    process.exit(1);
  }

  // 起来了，之前的连续崩溃计数就此作废：刹车只该统计"真的连续崩"，
  // 不该让三天前的一次故障占用现在这一次的额度
  clearCrashHistory();

  // Ctrl+C / 系统关机信号也走优雅关闭，数据不留一半
  process.on('SIGINT', () => void shutdown('Ctrl+C'));
  process.on('SIGTERM', () => void shutdown('系统信号'));
  process.on('SIGBREAK', () => void shutdown('窗口关闭'));

  // 再起一个 HTTPS 实例：手机相机扫码必须是安全上下文（https），
  // 起不来也不影响 HTTP 正常用，只打个警告。
  let httpsPort: number | null = null;
  if (config.httpsEnabled) {
    try {
      const bundle = await ensureCertificate();
      const httpsApp = buildApp({ https: { key: bundle.key, cert: bundle.cert } });
      await httpsApp.listen({ port: config.httpsPort, host: config.host });
      httpsPort = config.httpsPort;
      if (bundle.generated) console.log(`  已生成自签名证书：${bundle.file}`);
    } catch (err) {
      console.warn(`  HTTPS 启动失败（${errMessage(err)}），仅使用 HTTP，手机相机扫码将不可用。`);
    }
  }

  // 服务起来之后再挂备份定时器（每分钟检查一次该不该备份）
  startBackupScheduler();

  // 例行维护：会话清理 / WAL 检查点 / 自动对账（结果在系统设置页可见）
  startMaintenance();

  // 开机启动项自愈：读一次启动项、清掉该清的旧启动脚本（幂等）。挂后台而不是 await —— 读注册表要走一次 powershell，那几百毫秒服务应该在监听端口
  void syncAutostart();

  console.log(startupBanner({ warnings, httpsPort }));
}

main().catch(async (err) => {
  console.error('启动异常：', err);
  await prisma.$disconnect();
  process.exit(1);
});
