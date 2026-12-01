/**
 * 自检脚本的临时服务实例 —— 让每个自检都"自带环境"。
 *
 * 存在的理由（这一轮被咬了四次，都是同一个根因）：
 *   - 服务没起 → ECONNREFUSED，整条 npm run check 中断；
 *   - 服务起着但跑的是**改动前的代码** → 全绿，但测的不是这次改动；
 *   - 库里没有演示数据 → 14 项断言假失败，看着像代码坏了；
 *   - 全线 500 时，报告只表现为「覆盖：出库 0 次」。
 * 也就是说："自检通过"以前并不蕴含"当前这份代码是对的"。这是验证架构的问题，
 * 补断言治不了，只能把环境收进脚本自己手里。
 *
 * 做法照搬 integrity-fuzz 里已经验证过的那套：独立临时库 + 独立端口 + demo seed +
 * 自起自停。模糊测试本来就是自包含的，现在其它脚本向它看齐。
 *
 * 用法：
 *   const inst = await startTempInstance({ name: 'e2e' });            // 只测接口
 *   const inst = await startTempInstance({ name: 'ui', web: true });   // 要开浏览器
 *   ... fetch(inst.base + '/api/...')
 *   await inst.stop();          // 一定要在 finally 里停，否则留下孤儿 node 进程占着库文件
 *
 * `WMS_URL` 仍然优先：想对着一个已在跑的实例复现问题，设它即可跳过自建。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

import { webFreshness } from '../../src/server/lib/web-fresh.ts';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '../..');
const WEB_DIST = path.join(ROOT, 'dist', 'web');

/**
 * 前端源码是否比已构建的 `dist/web` 新 —— 是则必须重建，否则 UI 自检测的是旧页面。
 *
 * 判据本身不在这里：唯一实现在 `src/server/lib/web-fresh.ts`（启动路径、启动横幅、
 * `/api/health` 用的是同一份）。两份实现早晚会各说各话：这里原来那份把 `vite.config.ts`
 * 和 `package.json` 算进源码，服务端那份没算，改配置不重建这种事就会一边红一边绿。
 */
export function webIsStale() {
  const f = webFreshness(ROOT);
  return {
    stale: f.stale,
    newestFile: f.srcFile ? path.relative(ROOT, f.srcFile) : '',
    builtAt: f.buildMtime,
  };
}

/** 等 TCP 端口可连（服务起 HTTPS listener 是异步的，且失败不退出） */
async function waitForPort(port, tries = 30) {
  for (let i = 0; i < tries; i++) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => resolve(false));
      setTimeout(() => {
        s.destroy();
        resolve(false);
      }, 700);
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`HTTPS 端口 ${port} 没有在监听（证书生成失败？）`);
}

/** 占一个真空闲端口：随机端口会撞（8100+random 撞上用户自己起的服务就是假绿/假红） */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * @param {object} opts
 * @param {string} opts.name     临时目录前缀，便于出错时认出是谁留下的
 * @param {boolean} opts.demo    是否灌演示数据（界面类自检必须有数据才有可断言的内容）
 * @param {boolean} opts.https   需要安全上下文的场景（摄像头 API 只在 https/localhost 下可用）
 * @param {boolean} opts.web     需要前端资源（会先按需 vite build）
 * @param {boolean} opts.adoptEnv 把 WMS_DB_FILE/DATABASE_URL 写进父进程 env，让脚本自己的 Prisma 清理段指向临时库
 * @param {string}  opts.backupDir 覆盖备份目录（默认临时目录里的 backups）。给"备份目录不可写"这类用例用
 * @param {object}  opts.serverEnv 只加在**服务进程**上的环境变量。写队列上界这类旋钮必须走这里：
 *                   它们同样会作用到建库与 seed（seed 是真的经过 writeTx 的），
 *                   设在总 env 上会得到"灌数据把自己灌死了"这种完全看不懂的失败。
 * @param {boolean} opts.allowRelaunch 允许崩溃自愈拉起（默认禁止）。只有"验证自愈本身"的自检该开，
 *                   开了就必须自己回收被拉起来的那个进程（临时目录里会有 server.pid）。
 */
export async function startTempInstance({
  name = 'tmp',
  demo = true,
  https = false,
  web = false,
  adoptEnv = true,
  backupDir,
  serverEnv,
  allowRelaunch = false,
} = {}) {
  const port = await freePort();
  // 服务是"HTTP 端口 + 可选 HTTPS 端口"两个 listener（见 src/server/index.ts）。
  // HTTPS_PORT 默认 443，临时实例不显式指定的话会直接撞用户正在跑的实例，
  // 而且在 Windows 上以普通权限根本 bind 不上 —— 必须也占一个空闲端口。
  const httpsPort = https ? await freePort() : null;
  const tmpDir = path.join(ROOT, '.artifacts', `${name}-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const dbFile = path.join(tmpDir, `${name}.db`);

  const quiet = process.env.CHECK_VERBOSE !== '1';
  const env = {
    ...process.env,
    WMS_DB_FILE: dbFile,
    DATABASE_URL: `file:${dbFile.replace(/\\/g, '/')}`,
    // 备份目录也指进临时目录：以前临时实例的自动备份、恢复用的安全备份都写进仓库
    // `backups/`，每跑一次自检就多几份真实备份文件堆在那儿（而且删不掉 —— 它们看起来
    // 像是"用户自己备份的"）。tmpDir 是整棵递归删的，跟着一起走。
    WMS_BACKUP_DIR: backupDir ?? path.join(tmpDir, 'backups'),
    // 自愈会真走一遍后台启动（launch-hidden），日志也得留在临时目录里，
    // 否则正式那份 logs/server.log 会混进自检的输出
    WMS_LOG_FILE: path.join(tmpDir, 'server.log'),
    // 开机自启的落点换成临时目录里的一个文件（见 src/server/services/autostart.ts 里那段说明）。
    // 不设这个的话，接口回归里"开一次、关一次"那两条断言会去弹**开发者机器的 UAC 窗口** ——
    // 一条门禁要等人点"是"才算跑过，它得到的就不是"代码对不对"了。
    WMS_AUTOSTART_FAKE: path.join(tmpDir, 'autostart'),
    PORT: String(port),
    HTTPS: https ? '1' : '0',
    ...(httpsPort ? { HTTPS_PORT: String(httpsPort) } : {}),
    LOG_LEVEL: quiet ? 'error' : 'info',
    // 自检的临时实例**绝不自动拉起**。崩溃自愈（services/relaunch.ts）会 spawn 一个新进程，
    // 而临时实例的端口是现挑的空闲端口、跑完就该消失；让它自愈等于在自检机器上留一个
    // 占着临时库的孤儿进程，后面每次结构变更都撞 database is locked。
    // 专门测自愈的那条自检会显式覆盖这个开关（见 scripts/crash-restart-check.mjs）。
    ...(allowRelaunch ? {} : { WMS_NO_RELAUNCH: '1' }),
  };
  // 让父进程自己的 Prisma 清理段也指到同一个库（否则"前面测得再干净，最后几刀砍在默认库上"）
  if (adoptEnv) {
    process.env.WMS_DB_FILE = dbFile;
    process.env.DATABASE_URL = env.DATABASE_URL;
    process.env.WMS_BACKUP_DIR = env.WMS_BACKUP_DIR;
  }

  // CHECK_VERBOSE=1 时 stdio 是 'inherit'，execFileSync 此时返回 **null** ——
  // 直接 `.toString()` 会让"想看详细日志"的人撞一句 TypeError，比静默失败更难懂。
  const run = (args) => String(execFileSync(process.execPath, args, { cwd: ROOT, env, stdio: quiet ? 'pipe' : 'inherit', timeout: 600_000 }) ?? '');

  if (web) {
    const staleness = webIsStale();
    if (staleness.stale) {
      console.log(`  构建前端（${staleness.newestFile || '无已构建产物'} 比 dist/web 新）…`);
      run([path.join('node_modules', 'vite', 'bin', 'vite.js'), 'build']);
    }
  }

  // **建库走迁移，不走 `db push`**（2026-11-28 改，此前一直是 db push）。
  // 理由不是"迁移更正规"这句空话，而是两件事叠在一起：
  //   1. 发布包内置的库是 `migrate deploy` 建的，**有** `_prisma_migrations`；自检临时库用
  //      db push 建，**没有**。于是"有迁移历史"这一半现实在自检里从来跑不到，
  //      而薄升级功能遇到没历史的库会直接拒绝 —— 换句话说升级链路的一半分支只在真机上才测得到。
  //   2. `db push` 是"把库算成和 schema 一致"，schema 改了忘了写迁移时它照样把表建出来，
  //      于是"结构变更必须留迁移"这条规定（AGENTS.md 第一节）在自检里被静默绕过。
  // 现在改完 schema 忘了写迁移，自检会在下面那句 `migrate status` 上直接红，并说明差几条。
  const prismaBin = path.join('node_modules', 'prisma', 'build', 'index.js');
  run([prismaBin, 'migrate', 'deploy']);
  const status = run([prismaBin, 'migrate', 'status']).toString();
  if (!/up to date/i.test(status)) {
    const pending = status.split('\n').filter((l) => /pending|applied/i.test(l)).slice(0, 4).join(' / ');
    throw new Error(
      `临时实例的迁移没跑齐（${pending}）—— 改过 prisma/schema.prisma 就要生成迁移；` +
        `db push 那种"把库算成和 schema 一致"不再用于自检（见本文件 165 行附近的说明）`,
    );
  }
  // Node 原生类型剥离直接跑 .ts，不再需要 tsx（见 package.json 的 start 脚本）
  run(['prisma/seed.ts', ...(demo ? ['--demo'] : [])]);

  // 走 boot.mjs：它会先检查 Node 版本，版本不够时给一句人话而不是崩在加载器里
  // 用 let 而不是 const：`relaunch()` 会换掉当前服务进程，
  // 而 shutdown/stop 必须杀的是**最新那一个**，不是最初那个（否则野进程留在临时目录上）
  let server;
  server = spawn(process.execPath, ['src/server/boot.mjs'], {
    cwd: ROOT,
    env: { ...env, ...serverEnv },
    // 原来两个流都是 'ignore'：起不来时只能报"退出码 未知"，什么线索都没有。
    // 注意启动横幅走的是 **stdout**（server/index.ts 打印监听地址那段），
    // 只收 stderr 等于把最有用的"卡在哪一步"丢掉了 —— 两个都要留尾部。
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const tail = { out: [], err: [] };
  const keep = (buf) => (b) => {
    buf.push(String(b));
    if (buf.length > 40) buf.shift();
  };
  server.stdout?.on('data', keep(tail.out));
  server.stderr?.on('data', keep(tail.err));

  let exited = null;
  server.on('exit', (code) => (exited = code));

  // 自检脚本大量用 process.exit(1) / 顶层 await 抛错来报告失败，那些路径不会走到脚本末尾的
  // stop()。留着的孤儿进程会占住临时库文件（后续结构变更撞 database is locked），
  // 所以把回收挂到退出钩子上：谁先结束都收干净，而不是指望调用方记得 finally。
  const kill = () => {
    try {
      server.kill();
    } catch {
      /* 已经退了 */
    }
    // 抛错路径（比如选择器等不到）不会走到 stop()，目录也得一起收掉，
    // 否则跑几次自检就攒一堆临时库占着磁盘，而且分不清是哪条命令留下的
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 句柄还没释放，留着下次清 */
    }
  };
  process.on('exit', kill);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      kill();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  }

  // 就绪探测走 HTTP：自签证书下 fetch 会因 TLS 校验失败，探测不到不代表服务没起
  const base = `http://127.0.0.1:${port}`;
  const httpsBase = httpsPort ? `https://127.0.0.1:${httpsPort}` : null;
  let ready = false;
  // 90 次 × 500ms = 45 秒。原来 30 秒在机器忙（几个自检连着跑、杀软在扫新建的 db 文件）时
  // 会假报"起不来"——一次 test:browser 里 test:mobile 就这么红过一回，单独重跑立刻绿。
  for (let i = 0; i < 90 && !exited; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) {
        ready = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready) {
    const dump = (label, buf) => {
      const text = buf.join('').trim();
      return text ? `  ${label} 尾部：\n${text.split('\n').slice(-10).map((l) => '    ' + l).join('\n')}` : `  ${label}：（无输出）`;
    };
    const why = [dump('stdout', tail.out), dump('stderr', tail.err)].join('\n');
    await stop();
    throw new Error(
      `临时实例没能在 45 秒内就绪（端口 ${port}，退出码 ${exited ?? '进程还活着但没响应健康检查'}）\n${why}`,
    );
  }

  // 证书生成失败时服务只记日志不退出，httpsBase 会是个"看起来有其实没监听"的地址 ——
  // 相机自检会报成"页面打不开"而不是"证书没起来"，所以这里确认端口真的在听
  if (httpsPort) await waitForPort(httpsPort);

  /**
   * 只杀进程、**不删临时目录**。
   *
   * 为什么要有它：`stop()` 会把整个 tmpDir 递归删掉（库、备份、日志一起没），
   * 而"版本变了要不要自动备份"这一族只能靠"同一个库再启动一次"来验 ——
   * 用 stop() 重启等于每次换一个空库，测出来的全是假结果
   * （第一版就是这么错的：备份文件"自己消失了"，报的是产品而不是工装）。
   */
  async function shutdown() {
    try {
      server.kill();
    } catch {
      /* 已经退了 */
    }
    await new Promise((r) => setTimeout(r, 900));
  }

  async function stop() {
    await shutdown();
    await new Promise((r) => setTimeout(r, 600));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* Windows 上偶尔句柄还没释放，留着下次清 */
    }
  }

  const lan = lanIp();
  console.log(
    `  临时实例：端口 ${port}${httpsPort ? ` / https ${httpsPort}` : ''}，` +
      `库 ${path.relative(ROOT, dbFile)}${demo ? '（含演示数据）' : ''}`,
  );
  return {
    base,
    httpsBase,
    // 摄像头/扫码自检要"非安全上下文"的对照组，只能用局域网 IP 访问（127.0.0.1 本身算安全）
    lanHttp: lan ? `http://${lan}:${port}` : null,
    lanHttps: lan && httpsPort ? `https://${lan}:${httpsPort}` : null,
    port,
    httpsPort,
    dbFile,
    // 给"脚本自己 new PrismaClient 复核数据库"用的连接串：SQLite 在 Windows 上要正斜杠，
    // 这个转换散在几个脚本里各写一遍过，收在这儿一份
    dbUrl: `file:${dbFile.replace(/\\/g, '/')}`,
    tmpDir,
    // 自检要拿它复核"启动项真的落了盘"，而不是只信接口自己的回话
    autostartFake: path.join(tmpDir, 'autostart'),
    // 版本变化要不要备份这一族要数备份目录里的文件；路径由本函数决定，就别让脚本再拼一遍
    backupDir: env.WMS_BACKUP_DIR,
    webDist: WEB_DIST,
    // 暴露出去是为了让模糊测试能监听"服务中途崩了"这种失败模式（比一堆 ECONNREFUSED 好读）
    server,
    /**
     * 服务进程 stdout/stderr 的尾部（各留 40 段）。
     * 以前只有"起不来"那一条路径用得上它，跑起来之后服务自己报的 500 栈就丢了 ——
     * 于是接口回归遇到全线 500 只能报"覆盖：出库 0 次"，看不出真因。
     * 自检脚本失败时把它打出来即可（临时目录跑完就删，日志没有第二个落点）。
     */
    logTail: (n = 20) => (tail.out.join('') + tail.err.join('')).trim().split('\n').slice(-n).join('\n'),
    /**
     * 用**同一份库、同一个端口**再启一次服务，返回新的子进程（带 `tail()` 读它的输出）。
     *
     * 为什么放在这里而不是让自检脚本自己 spawn：环境那一大坨（WMS_DB_FILE /
     * WMS_AUTOSTART_FAKE / 日志落点 / 端口）是 startTempInstance 的知识，脚本复制一份
     * 就会和它慢慢分叉。而"启动阶段的行为"（版本变了要不要备份、结构落后要不要警告）
     * 只能靠"同一个库再启动一次"来验，没有第二条路。
     * extra 只用来覆盖个别键（比如把备份目录指到一个不可写的路径）。
     */
    relaunch: (extra = {}) => {
      const child = spawn(process.execPath, ['src/server/boot.mjs'], {
        cwd: ROOT,
        env: { ...env, ...serverEnv, WMS_NO_RELAUNCH: '1', ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const buf = { out: [], err: [] };
      const keep2 = (b) => (x) => {
        b.push(String(x));
        if (b.length > 40) b.shift();
      };
      child.stdout?.on('data', keep2(buf.out));
      child.stderr?.on('data', keep2(buf.err));
      child.tail = () => (buf.out.join('') + buf.err.join('')).trim();
      server = child; // 之后 shutdown/stop 杀的就是这一个
      return child;
    },
    shutdown,
    stop,
  };
}

/**
 * 界面类自检的统一入口：默认自建临时实例，设了 WMS_URL 就复用外部实例。
 *
 * 保留 WMS_URL 这条后门是有意为之：对着正在跑的实例复现一次线上现象时，
 * 不希望脚本又另起一个干净库把现象盖掉。
 */
export async function checkTarget(opts = {}) {
  if (process.env.WMS_URL) {
    const u = new URL(process.env.WMS_URL.replace(/\/+$/, '') + '/');
    const httpPort = u.port || (u.protocol === 'https:' ? 443 : 80);
    const lan = lanIp();
    console.log(`  使用外部实例 ${process.env.WMS_URL}（未自建临时环境）`);
    return {
      base: u.origin,
      httpsBase: u.protocol === 'https:' ? u.origin : `https://127.0.0.1:${opts.https ? 443 : httpPort}`,
      lanHttp: lan ? `http://${lan}:${httpPort}` : null,
      lanHttps: lan ? `https://${lan}:${opts.https ? 443 : httpPort}` : null,
      port: Number(httpPort),
      httpsPort: opts.https ? 443 : null,
      dbFile: null,
      dbUrl: process.env.DATABASE_URL ?? null,
      webDist: path.join(ROOT, 'dist', 'web'),
      server: null,
      external: true,
      async stop() {},
    };
  }
  const inst = await startTempInstance(opts);
  return { ...inst, external: false };
}

/** 局域网 IP：摄像头/扫码类自检要用非 127.0.0.1 的地址才构成真"不安全上下文"对照组 */
export function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return null;
}
