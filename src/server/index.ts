import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import os from 'node:os';
import { config } from './env.js';
import { AppError } from './lib/http.js';
import { initDatabase, prisma } from './db.js';

import authRoutes from './routes/auth.js';
import productRoutes from './routes/products.js';
import partnerRoutes from './routes/partners.js';
import warehouseRoutes from './routes/warehouses.js';
import inboundRoutes from './routes/inbound.js';
import outboundRoutes from './routes/outbound.js';
import stockRoutes, { optionRoutes } from './routes/stock.js';
import historyRoutes from './routes/history.js';
import loanRoutes from './routes/loans.js';
import stocktakeRoutes from './routes/stocktakes.js';
import systemRoutes from './routes/system.js';
import { startBackupScheduler } from './services/backup.js';
import { ensureCertificate } from './services/https.js';
import { syncAutostart } from './services/autostart.js';
import { APP_VERSION } from './version.js';
import userRoutes from './routes/users.js';
import auditRoutes from './routes/audit.js';
import dashboardRoutes from './routes/dashboard.js';

export function buildApp(opts: { https?: { key: string; cert: string } } = {}) {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    bodyLimit: 20 * 1024 * 1024,
    trustProxy: true,
    ...(opts.https ? { https: opts.https } : {}),
  });

  app.register(cookie);

  // 兜底：有些客户端（curl、PowerShell、脚本）POST 时不带 Content-Type 或用了非常规类型，
  // Fastify 默认会回 415。这里统一按字符串收下来，能解析成 JSON 就解析，不能就当空对象。
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => {
    const text = String(body ?? '').trim();
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(null, {});
    }
  });

  // ---------------------------------------------------------------- 错误处理
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ message: err.message, code: err.code });
    }
    const anyErr = err as any;
    if (anyErr.statusCode === 400 && anyErr.message) {
      return reply.code(400).send({ message: anyErr.message });
    }
    // Prisma 唯一约束等
    if (anyErr.code === 'P2002') {
      return reply.code(409).send({ message: '数据重复，违反唯一性约束' });
    }
    if (anyErr.code === 'P2025') {
      return reply.code(404).send({ message: '记录不存在' });
    }
    req.log.error({ err }, '未捕获的请求错误');
    return reply.code(500).send({
      message: config.isProd ? '服务器内部错误，请联系管理员' : `服务器错误：${anyErr.message}`,
    });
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
  app.register(loanRoutes, { prefix: '/api/loans' });
  app.register(stocktakeRoutes, { prefix: '/api/stocktakes' });
  app.register(systemRoutes, { prefix: '/api/system' });
  app.register(optionRoutes, { prefix: '/api' });
  app.register(userRoutes, { prefix: '/api/users' });
  app.register(auditRoutes, { prefix: '/api/audit' });
  app.register(dashboardRoutes, { prefix: '/api/dashboard' });

  app.get('/api/health', async () => ({ ok: true, version: APP_VERSION, time: new Date().toISOString() }));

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

  return app;
}

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

// ---------------------------------------------------------------- 启动横幅
const BOX_WIDTH = 54;

/** 中文占两个字符宽，按显示宽度算才能在终端里对齐 */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch)
      ? 2
      : 1;
  }
  return w;
}

function boxLine(text: string): string {
  const pad = Math.max(0, BOX_WIDTH - displayWidth(text));
  const left = Math.floor(pad / 2);
  return `  ║${' '.repeat(left)}${text}${' '.repeat(pad - left)}║`;
}

async function main() {
  await initDatabase();
  const app = buildApp();

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    app.log.error(err, '启动失败');
    process.exit(1);
  }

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
    } catch (err: any) {
      console.warn(`  HTTPS 启动失败（${err?.message ?? err}），仅使用 HTTP，手机相机扫码将不可用。`);
    }
  }

  // 服务起来之后再挂备份定时器（每分钟检查一次该不该备份）
  startBackupScheduler();

  // 开机启动项自愈：迁移旧文件名、修正指向已删除的启动器（幂等，没开启就什么都不做）
  syncAutostart();

  const hasWeb = fs.existsSync(config.webDist);
  // 80/443 就不显示端口了，地址更干净
  const u = (scheme: string, host: string, port: number) =>
    port === (scheme === 'https' ? 443 : 80) ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;

  const lines = [
    '',
    `  ╔${'═'.repeat(BOX_WIDTH)}╗`,
    boxLine('笔记本电脑仓库管理系统'),
    boxLine(`版本 v${APP_VERSION}`),
    `  ╚${'═'.repeat(BOX_WIDTH)}╝`,
    '',
    `  本机访问   ${u('http', 'localhost', config.port)}`,
    ...lanAddresses().map((ip) => `  局域网访问 ${u('http', ip, config.port)}`),
    ...(httpsPort
      ? [
          '',
          `  手机扫码   ${u('https', 'localhost', httpsPort)}（首次会提示证书不受信任，点「继续访问」）`,
          ...lanAddresses().map((ip) => `             ${u('https', ip, httpsPort)}`),
        ]
      : []),
    '',
    `  版本       v${APP_VERSION}`,
    `  数据库     ${config.dbFile}`,
    `  前端资源   ${hasWeb ? config.webDist : '未构建（开发模式请访问 http://localhost:5173）'}`,
    '',
    '  初始账号   admin / 123456（登录后请立即修改密码）',
    '  关闭服务   在本窗口按 Ctrl+C，或直接关闭窗口',
    '',
  ];
  console.log(lines.join('\n'));
}

main().catch(async (err) => {
  console.error('启动异常：', err);
  await prisma.$disconnect();
  process.exit(1);
});
