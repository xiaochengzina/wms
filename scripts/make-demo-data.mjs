/**
 * 一键"打满"：造一份 N 台机器的演示库，并起一个只读这份库的独立实例给你点。
 *
 * 为什么要有这个脚本（而不是继续用 `npm run test:load` 那两行手工步骤）：
 * 老写法要人自己按顺序跑三条命令 —— `prisma db push` → `seed` → `make-loadtest`，
 * 还得自己记得给每一步都带上同一个 `WMS_DB_FILE`，**漏一条就打歪**：
 * 少带 env 的那一步会直接落到生产库 `data/wms.db` 上，而 `make-loadtest` 开头就是
 * 七个 `deleteMany`。这不是假想事故，是这种"人负责传环境变量"的写法必然出的一次。
 * 所以这里把顺序、env、端口、以及"目标库到底是谁"全部收进代码，并且
 * **显式拒绝**指向 `data/wms.db`：想打满就别动正在跑的那份数据。
 *
 * 用法：
 *   node scripts/make-demo-data.mjs                    # 一万台 + 起服务 + 开浏览器
 *   node scripts/make-demo-data.mjs --machines=5000 --no-open
 *   node scripts/make-demo-data.mjs --db=/tmp/demo.db  # 换目标库（Linux/CI 同一条命令）
 *   双击仓库根的「生成一万台数据.bat」等价于第一条。
 *
 * 造出来的数是什么量级：见 `make-loadtest.mjs` 里的 SCALE —— 型号 = 台数/50、
 * 库位 = 台数/167、入库单 ≈ 台数、出库单 ≈ 0.9×台数、流水 = 3×台数、审计 = 4×台数，
 * 状态按 在库80/已售10/借出5/维修4/报废1 分布。比例是刻意跟着台数缩的：
 * 只缩机器不缩单据，"每库位多少台""待还清单多少条"这类界面观就失真了。
 */
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? dflt : hit.slice(name.length + 3);
};
const has = (name) => argv.includes(`--${name}`);

const MACHINES = Math.max(50, Number(flag('machines', '10000')) || 10000);
const DB = path.resolve(ROOT, flag('db', path.join('.artifacts', `demo-${MACHINES}.db`)));
const LIVE = path.join(ROOT, 'data', 'wms.db');

/**
 * 目标库不许是正在用的那份。判据用 realpath（Windows 大小写不敏感），
 * 因为"我以为我在写演示库、其实在写生产库"这种事故只要发生一次就不可逆。
 */
const sameFile = (a, b) => {
  try {
    return fs.realpathSync(a).toLowerCase() === fs.realpathSync(b).toLowerCase();
  } catch {
    return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  }
};
if (fs.existsSync(LIVE) && sameFile(DB, LIVE)) {
  console.error(`✗ 拒绝执行：目标库就是正在跑的 data/wms.db\n  ${DB}\n  生成器开头会清掉全部单据与流水。用 --db= 指到别的地方去。`);
  process.exit(1);
}

const t0 = Date.now();
const mark = () => `${((Date.now() - t0) / 1000).toFixed(0)}s`;

/** 挑一个真空闲端口。不能用 8090+random 那种写法：会撞上别人自己起的服务。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 起子任务。这里**不走 npm**：Windows 上 `spawn('npm.cmd')` 会 EINVAL
 * （Node 18.20+/20+ 为了 CVE-2024-27980 禁止不带 shell 起 .cmd/.bat），
 * 而我需要的只是那两个入口本身 —— `npm run prisma` 就是 `node scripts/prisma-cli.mjs`，
 * `npm run db:seed` 就是 `node prisma/seed.ts`。少一层 npm，也就少一处平台差异。
 */
function run(cmd, args, env, label) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`  ${label} … `);
    const start = Date.now();
    const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const sink = (buf) => {
      tail = (tail + buf.toString('utf8')).slice(-4000);
    };
    p.stdout.on('data', sink);
    p.stderr.on('data', sink);
    p.on('error', reject);
    p.on('exit', (code) => {
      if (code !== 0) {
        console.log('✗');
        console.error(`\`${cmd} ${args.join(' ')}\` 退出码 ${code}\n${tail}`);
        reject(new Error(`${label} 失败`));
        return;
      }
      console.log(`完成（${((Date.now() - start) / 1000).toFixed(1)} 秒）`);
      resolve(tail);
    });
  });
}

async function waitHealth(port, tries = 120) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return await r.json();
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

const node = process.execPath;
console.log(`目标：${MACHINES.toLocaleString('en-US')} 台机器 → 演示库 ${path.relative(ROOT, DB) || DB}`);
console.log(os.platform() === 'win32' ? '（Windows；正在跑的正式实例与这份库无关，端口另挑）\n' : '\n');

fs.mkdirSync(path.dirname(DB), { recursive: true });

// 1) 建表。走仓库里的 prisma 包装脚本（它会先过 env.ts，所以 WMS_DB_FILE 一定传到位）；
//    不走 npm —— Windows 上 spawn('npm.cmd') 会 EINVAL。
await run(node, [path.join('scripts', 'prisma-cli.mjs'), 'db', 'push', '--skip-generate'], { WMS_DB_FILE: DB }, '建表');
// 2) 基础资料：账号 + 仓库/库位/客户（没有账号就登不进去，这一步不能省）
await run(node, [path.join('prisma', 'seed.ts')], { WMS_DB_FILE: DB }, '灌基础资料');
// 3) 主角：机器、单据、流水、审计
const genOut = await run(node, [path.join('scripts', 'make-loadtest.mjs')], { WMS_DB_FILE: DB, WMS_LT_MACHINES: String(MACHINES) }, `生成 ${MACHINES.toLocaleString('en-US')} 台`);
const sizeMb = (fs.statSync(DB).size / 2 ** 20).toFixed(1);
console.log(`\n  库文件 ${sizeMb} MiB`);
for (const line of genOut.split('\n')) {
  if (/^完成：|^规模：|自检通过/.test(line.trim())) console.log(`  ${line.trim()}`);
}

// 4) 起一个只读这份库的实例，端口真空闲、不开 HTTPS（省掉证书那一次首访警告）
const port = Number(flag('port', await freePort()));
console.log(`\n起演示实例：http://127.0.0.1:${port}（关掉这个窗口就停，正式实例不受影响）`);
const srv = spawn(node, [path.join('src', 'server', 'boot.mjs')], {
  cwd: ROOT,
  env: { ...process.env, WMS_DB_FILE: DB, PORT: String(port), HTTPS: '0', NODE_ENV: 'production' },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const health = await waitHealth(port);
if (!health) {
  console.error('✗ 演示实例 60 秒内没起来（上面有它的日志）。库已生成，可以手工再跑一次这条命令。');
  srv.kill();
  process.exit(1);
}
console.log(`  ✓ health ${JSON.stringify(health).slice(0, 120)}`);
const url = `http://127.0.0.1:${port}`;
console.log(`\n打开 ${url}  登录 admin / 123456（演示库，改不改密码都不影响正式数据）`);
if (!has('no-open') && os.platform() === 'win32') {
  spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore' });
}
console.log('（总耗时 ' + mark() + '；Ctrl+C 或关窗口即停这个演示实例）');

const bye = () => {
  try {
    srv.kill();
  } catch {
    /* 已经退了 */
  }
  process.exit(0);
};
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
// 窗口被直接关掉时 Windows 发不来信号，靠父进程 boot.mjs 自己退出兜底；
// 这里保留前台，就是为了让"关窗口 = 停演示实例"这件事是显然的。
srv.on('exit', (code) => {
  console.log(`演示实例退出（码 ${code}）`);
  process.exit(code ?? 0);
});
