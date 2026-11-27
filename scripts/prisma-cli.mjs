/**
 * Prisma CLI 的包装：先把 DATABASE_URL 算出来，再把参数原样交给 prisma。
 *
 * 存在的理由：服务侧 `src/server/env.ts` 会自己把库位置算成绝对路径（默认
 * `<项目>/data/wms.db`），所以没有 .env 也能正常启动；但 Prisma CLI 读的是
 * schema 里的 `env("DATABASE_URL")`，于是同一个目录下"应用跑得好好的、
 * npm run db:push 却报 P1012 Environment variable not found"。
 * 这个坑对绿色包用户尤其致命 —— 他们唯一需要的就是 db push。
 *
 * 用法：node scripts/prisma-cli.mjs <prisma 子命令…>
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 先记下调用方**显式给**的 DATABASE_URL：env.ts 会无条件覆写它（那是服务端定位库的方式）
const external = (process.env.DATABASE_URL ?? '').trim();

// 只为副作用：算出 DATABASE_URL 并写进 process.env（必须 await，否则下面 spawn 时还没设上）
await import('../src/server/env.ts');
const computed = process.env.DATABASE_URL;

/**
 * 显式给的 DATABASE_URL 必须赢，否则这条命令会在**你没打算动的库**上执行。
 *
 * `env.ts:49` 每次都把 DATABASE_URL 重算成 `WMS_DB_FILE ?? data/wms.db`，
 * 于是 `DATABASE_URL=file:./tmp.db npm run prisma -- migrate reset --force` 里那个临时库
 * 被静默丢掉，真正被 reset 的是 `data/wms.db` —— 本机有正式实例在跑时（现在这台就是），
 * 这是一条"你以为是临时库"的毁灭路径。同一类雷项目里已经修过一次
 * （`AGENTS.md` 第四节："自检最后几刀砍在默认库上"，统一走 db-url.mjs）。
 */
if (external && external !== computed) {
  process.env.DATABASE_URL = external;
  console.log(`[prisma] 用调用方给的 DATABASE_URL：${external}`);
  console.log(`         （忽略按 WMS_DB_FILE 推导出的 ${computed}）`);
}

const args = process.argv.slice(2);
// 破坏性子命令：把目标库打出来。多一行字，换的是"执行前那一刻发现自己指错了库"
const DESTRUCTIVE = ['reset', 'deploy', 'dev', 'push', 'resolve', 'drop'];
if (args.some((a) => DESTRUCTIVE.includes(a))) {
  const target = (process.env.DATABASE_URL ?? '').replace(/^file:/, '').split('?')[0] || '（未解析出来）';
  console.log(`[prisma] ⚠ 目标数据库：${target}`);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const prismaCli = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');

const res = spawnSync(process.execPath, [prismaCli, ...process.argv.slice(2)], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});
process.exit(res.status ?? 1);
