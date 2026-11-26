/**
 * Prisma CLI 的包装：先把 DATABASE_URL 算出来，再把参数原样交给 prisma。
 *
 * 存在的理由：服务侧 `src/server/env.ts` 会自己把库位置算成绝对路径（默认
 * `<项目>/data/wms.db`），所以没有 .env 也能正常启动；但 Prisma CLI 读的是
 * schema 里的 `env("DATABASE_URL")`，于是同一个目录下"应用跑得好好的、
 * npm run db:push 却报 P1012 Environment variable not found"。
 * 这个坑对绿色包用户尤其致命 —— 他们唯一需要的就是 db push。
 *
 * 用法：node --import tsx scripts/prisma-cli.mjs <prisma 子命令…>
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 只为副作用：算出 DATABASE_URL 并写进 process.env（必须 await，否则下面 spawn 时还没设上）
await import('../src/server/env.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const prismaCli = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');

const res = spawnSync(process.execPath, [prismaCli, ...process.argv.slice(2)], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});
process.exit(res.status ?? 1);
