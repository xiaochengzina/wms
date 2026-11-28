import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dgram from 'node:dgram';
import { config } from './env.ts';
import { AppError, localEndpointAllowed } from './lib/http.ts';
import { initDatabase, prisma } from './db.ts';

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
import systemRoutes from './routes/system.ts';
import { startBackupScheduler } from './services/backup.ts';
import { startMaintenance } from './services/maintenance.ts';
import { checkSchemaDrift, driftMessage } from './services/schema-check.ts';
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

  // ---------------------------------------------------------------- 错误处理
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ message: err.message, code: err.code });
    }
    const anyErr = err as any;
    if (anyErr.statusCode === 400 && anyErr.message) {
      return reply.code(400).send({ message: anyErr.message });
    }
    // 框架层的请求体超限：原来没有分支，一路落到下面的 500，
    // 界面拿到的是"服务器内部错误"，而浏览器还在传 body 就被掐，只剩一句 Failed to fetch。
    if (anyErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({ code: 'BODY_TOO_LARGE', message: '请求体超过服务端上限，这条请求没有被处理' });
    }
    // Prisma 唯一约束等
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

  app.get('/api/health', async () => ({
    ok: true,
    version: APP_VERSION,
    lanUrl: bestLanUrl(),
    lanHttpsUrl: bestLanHttpsUrl(),
    time: new Date().toISOString(),
  }));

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

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

/**
 * 本机对外的主局域网 IP。
 *
 * 用一个 UDP socket "连接"一个地址、读取本地源 IP —— 这是判断"系统默认走哪张网卡"的标准做法。
 * UDP connect 不发送任何数据包、不产生网络流量，只是让内核按路由表选定出口网卡。
 * 好处：自动避开 VirtualBox/VMware 这类虚拟网卡和没有默认路由的适配器，
 * 比枚举网卡再猜网关/描述可靠得多，也不用装任何东西。
 */
function primaryLanIp(): string | null {
  const socket = dgram.createSocket('udp4');
  try {
    socket.connect(53, '8.8.8.8'); // 不发包，仅触发路由选择
    const local = socket.address()?.address;
    if (local && !local.startsWith('127.')) return local;
    return null;
  } catch {
    return null;
  } finally {
    try {
      socket.close();
    } catch {
      // 忽略
    }
  }
}

/** 局域网访问地址（端口 80 省略）。服务自己算，托盘/横幅都问它要，别各自扫描。 */
/** 选一个最能代表"别人怎么访问这台机器"的内网地址（没有默认路由时退到私网地址） */
function lanHost(): string | null {
  const primary = primaryLanIp();
  if (primary) return primary;
  // 完全没有默认路由（隔离网段）时，从本机 IPv4 里挑一个私网地址兜底
  const ips = lanAddresses();
  return ips.find((s) => s.startsWith('192.168.')) ?? ips.find((s) => s.startsWith('10.')) ?? ips[0] ?? null;
}

export function bestLanUrl(): string {
  const suffix = config.port === 80 ? '' : `:${config.port}`;
  const ip = lanHost();
  return ip ? `http://${ip}${suffix}` : `http://localhost${suffix}`;
}

/**
 * 手机相机扫码要用的 https 地址。
 *
 * 以前 `/health` 只有 `lanUrl`（http），界面却把它标成「局域网 HTTPS 地址」——
 * 于是照着抄的人拿到的是 http，手机相机扫码直接不可用（非安全上下文不允许调摄像头）。
 * 这里单独给一个真 https 的；HTTPS=0 时返回 null，让界面能如实说"没启用"，
 * 而不是摆一个看着能用其实打不开的链接。
 */
export function bestLanHttpsUrl(): string | null {
  if (!config.httpsEnabled) return null;
  const ip = lanHost();
  if (!ip) return null;
  const suffix = config.httpsPort === 443 ? '' : `:${config.httpsPort}`;
  return `https://${ip}${suffix}`;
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

/**
 * 启动自检：确认数据库真的可写、磁盘还有空间。
 * 正式系统必须"带着已知状态启动"，而不是等第一次写入时才炸。
 */
async function selfCheck(): Promise<string[]> {
  const warnings: string[] = [];

  // 1. 数据库可写（写一条再删掉）
  const probe = `selfcheck.${Date.now()}`;
  try {
    // 写一条再删掉，确认这个库真的可写、可建表、可删。
    // 写队列豁免：这条跑在 `listen()` 之前，此刻不可能有并发写，排队没有意义；
    // 而一旦排进队列，它就进入了"看门狗超时 → 抛错 → 启动中止"的射程 ——
    // 崩溃自检把上界压到 1 毫秒时，实例会在这一步就死掉，根本到不了"测自愈"。
    // （并发写要排队的前提是"有并发"，这里没有。）
    await prisma.appSetting.upsert({ where: { key: probe }, create: { key: probe, value: '1' }, update: { value: '1' } });
    await prisma.appSetting.delete({ where: { key: probe } });
  } catch (err: any) {
    // 带上 cause：原始错误里有 SQLite 给的具体原因（权限、磁盘满、文件被占），
    // 只留我们这句中文就等于把最有用的那一层丢掉了
    throw new Error(`数据库不可写（${config.dbFile}）：${err?.message ?? err}。请检查文件权限，或是否被其它程序占用。`, { cause: err });
  }

  // 2. 结构是否落后于代码：发版只覆盖程序、不动数据库，字段变更会让第一次写入直接
  //    "no such column"，而绿色包用户没有命令行、看到的是一个打不开的界面。
  //    这里在启动阶段就说清楚缺哪一列、下一步跑什么。
  try {
    const drift = await checkSchemaDrift();
    if (!drift.ok) warnings.push(driftMessage(drift));
  } catch (err: any) {
    warnings.push(`结构自检未能完成（${err?.message ?? err}）—— 不影响启动，但请手工确认库结构`);
  }

  // 3. 磁盘剩余空间（Node 20.12+ 提供 statfs）
  try {
    if (typeof (fs as any).statfsSync === 'function') {
      const st: any = (fs as any).statfsSync(path.dirname(config.dbFile));
      const freeGb = (st.bavail * st.bsize) / 1073741824;
      if (freeGb < 1) warnings.push(`磁盘剩余仅 ${freeGb.toFixed(1)} GB，建议清理 backups/ 或换盘`);
    }
  } catch {
    // 拿不到就不检查，不阻塞启动
  }

  return warnings;
}

async function main() {
  await initDatabase();

  const warnings = await selfCheck().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });

  const app = buildApp();

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (err: any) {
    // 启动失败要按原因说人话。最常见的是端口被占（80 被 IIS / 另一个 node 实例占着），
    // 而 Prisma/Fastify 那句原文对"双击启动"的使用者毫无意义。
    // 这一条在 Windows 上尤其重要：绿色包是双击启动的，控制台一闪就没了。
    const code = err?.code ?? '';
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
      console.error(`  启动失败（${code || err?.name || 'Error'}）：${err?.message ?? err}`);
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
    } catch (err: any) {
      console.warn(`  HTTPS 启动失败（${err?.message ?? err}），仅使用 HTTP，手机相机扫码将不可用。`);
    }
  }

  // 服务起来之后再挂备份定时器（每分钟检查一次该不该备份）
  startBackupScheduler();

  // 例行维护：会话清理 / WAL 检查点 / 自动对账（结果在系统设置页可见）
  startMaintenance();

  // 开机启动项自愈：读一次启动项、清掉该清的旧启动脚本（幂等）。挂后台而不是 await —— 读注册表要走一次 powershell，那几百毫秒服务应该在监听端口
  void syncAutostart();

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
    // 怎么关服务，得按这台机器实际用什么常驻来说 —— Linux 上没有托盘，
    // 这句写成"托盘右键"会让人在任务栏里找半天
    `  关闭服务   ${process.platform === 'win32' ? '托盘右键「停止服务」（会优雅停止，数据落盘）' : 'sudo systemctl stop wms（或 Ctrl+C；会优雅停止，数据落盘）'}`,
    ...(warnings.length ? ['', ...warnings.map((w) => `  ⚠️  ${w}`)] : []),
    '',
  ];
  console.log(lines.join('\n'));
}

main().catch(async (err) => {
  console.error('启动异常：', err);
  await prisma.$disconnect();
  process.exit(1);
});
