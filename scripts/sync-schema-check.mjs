/**
 * `scripts/sync-schema.mjs` 的自检 —— 发布包里"结构落后"唯一的补救入口。
 *
 * 为什么单独一条：小包升级器移除之后，改名 / 改类型那一类迁移在现场**只有这一条路**能跑
 * （绿色包剪掉了 Prisma CLI，`db:migrate` 与 `db:push` 在那种部署上都跑不了）。
 * 而这类"只在出事那天才被用到"的脚本，最容易长期是坏的：
 * 上一版它指着 `node_modules/tsx`，而包里根本没有 tsx，两条规定互相掩蔽了很久（见 CHANGELOG）。
 * 所以这里把四个分支都钉住，每个都用一份**独立的临时库**去撞：
 *
 *   A 只差一条迁移 → 先备份、执行、登记进历史、差异清零
 *   B 库里没有迁移历史 → 拒绝并指路 db:baseline（直接跑会去重跑建表语句撞车）
 *   C 迁移都跑过了却仍有差异 → 拒绝并说明这是"改了 schema 忘生成迁移"，是开发侧的事
 *   D 备份目录不可写 → 一个字都不改结构（旧版是失败之后才叫人去备份，那等于交给运气）
 *
 * 用法：node scripts/sync-schema-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { PrismaClient } = await import('@prisma/client');
const LAST = '20261130151433_add_serial_edit'; // 目前最后一条迁移：新建 SerialEdit 表

let fails = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) fails += 1;
};

const tmp = fs.mkdtempSync(path.join(ROOT, '.artifacts', 'sync-schema-'));

/** 每个场景一份独立临时库：共用一份会互相污染，B 删掉的历史会把 A 带崩 */
function makeDb(name) {
  const dbFile = path.join(tmp, `${name}.db`);
  const env = {
    ...process.env,
    WMS_DB_FILE: dbFile,
    DATABASE_URL: `file:${dbFile.replace(/\\/g, '/')}`,
    WMS_BACKUP_DIR: path.join(tmp, `${name}-backups`),
    LOG_LEVEL: 'error',
  };
  execFileSync(process.execPath, [path.join('scripts', 'prisma-cli.mjs'), 'migrate', 'deploy'],
    { cwd: ROOT, env, stdio: 'pipe', timeout: 300_000 });
  const prisma = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });
  return { dbFile, env, prisma };
}

/** 跑被测脚本；非 0 退出时把它的输出原样带回来（那些话本身就是判据的一部分） */
function runSync(env, args = ['--yes']) {
  // 用 spawnSync 而不是 execFileSync：警告走的是 **stderr**，而 execFileSync 成功时只回 stdout ——
  // 于是"B2 那句提醒说了没有"这种断言会永远读不到它要读的东西（第一版就是这么红的）。
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-schema.mjs'), ...args],
    { cwd: ROOT, env, encoding: 'utf8', timeout: 300_000 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

const backupFiles = (dir) => {
  try {
    return fs.readdirSync(dir).filter((f) => /^wms-\d{8}-\d{6}\.db$/.test(f));
  } catch {
    return [];
  }
};
const hasTable = async (prisma, name) =>
  (await prisma.$queryRawUnsafe(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?`, name))[0]?.n > 0;
const inHistory = async (prisma, name) =>
  (await prisma.$queryRawUnsafe(`SELECT count(*) AS n FROM _prisma_migrations WHERE migration_name=?`, name))[0]?.n > 0;

try {
  // ---------------------------------------------------------------- A 只差一条迁移
  {
    const { env, prisma } = makeDb('a');
    const backups = path.join(tmp, 'a-backups');
    await prisma.$executeRawUnsafe('DROP TABLE "SerialEdit"');
    await prisma.$executeRawUnsafe(`DELETE FROM _prisma_migrations WHERE migration_name='${LAST}'`);
    ok(!(await hasTable(prisma, 'SerialEdit')) && !(await inHistory(prisma, LAST)), 'A 造好了"只差最后一条迁移"的库（表没了、历史里也没登记）');

    const r = runSync(env);
    ok(r.code === 0, `A 退出码应为 0（实际 ${r.code}）：${r.out.split('\n').slice(-2).join(' / ').slice(0, 160)}`);
    ok(/将要执行 1 条迁移/.test(r.out), 'A 打印了要跑哪几条（现场的人要能看见动的是什么）');
    ok(backupFiles(backups).length === 1, `A 动手之前先留了备份（实际 ${backupFiles(backups).length} 份）—— 旧版是失败后才叫人去备份`);
    ok(await hasTable(prisma, 'SerialEdit'), 'A 表真的建回来了');
    ok(await inHistory(prisma, LAST), 'A 登记进了迁移历史（不登记下次 `db:migrate` 会重跑撞车）');
    ok(/结构已同步/.test(r.out), 'A 收尾说了"结构已同步"');

    const again = runSync(env);
    ok(again.code === 0 && /无需更新/.test(again.out) && backupFiles(backups).length === 1,
      'A 再跑一次：无需更新、不动库、也不多产一份备份');
    await prisma.$disconnect();
  }

  // ---------------------------------------------------------------- B 没有迁移历史
  {
    // 真实形状是"老库（早期 db push 建的）+ 这次又落后一条"：既没历史又有待补的结构，
    // 这时候盲跑会去重跑建表语句撞车。所以必须拒绝。
    const { env, prisma } = makeDb('b');
    await prisma.$executeRawUnsafe('DROP TABLE "_prisma_migrations"');
    await prisma.$executeRawUnsafe('DROP TABLE "SerialEdit"');
    const r = runSync(env);
    ok(r.code !== 0, `B 没有迁移历史又落后结构时必须拒绝（退出码 ${r.code}）`);
    ok(/db:baseline/.test(r.out), 'B 的拒绝要说得出下一步（基线化只补历史，不动业务数据）');
    ok(!(await hasTable(prisma, 'SerialEdit')), 'B 拒绝的时候没动过任何表（不建、也不登记）');
    await prisma.$disconnect();
  }

  // ---------------------------------------------------------------- B2 一致但没历史：不拒绝，但要说出来
  {
    // 这一条是写自检时撞出来的：结构一致时脚本原来只会打印"无需更新"就退出，
    // 而这个库下一次发版就没法安全跑迁移 —— 今天不说，那天就是现场才发现。
    const { env, prisma } = makeDb('b2');
    await prisma.$executeRawUnsafe('DROP TABLE "_prisma_migrations"');
    const r = runSync(env);
    ok(r.code === 0, `B2 结构一致时不该拒绝（退出码 ${r.code}）—— 今天确实没有要改的东西`);
    ok(/没有 `_prisma_migrations`|db:baseline/.test(r.out), 'B2 但必须把"这库没有迁移历史、下次会卡住"说出来');
    ok(r.out.includes('无需更新') && r.out.includes('db:baseline'), 'B2 那句"无需更新"之后必须紧跟基线提醒，不能只留前半句');
    await prisma.$disconnect();
  }

  // ---------------------------------------------------------------- C 迁移齐了但结构不一致
  {
    const { env, prisma } = makeDb('c');
    await prisma.$executeRawUnsafe('ALTER TABLE Product DROP COLUMN minStock');
    const r = runSync(env);
    ok(r.code !== 0, `C 迁移记录齐、结构却对不上时必须拒绝（退出码 ${r.code}）—— 悄悄补一列会把"忘了写迁移"盖过去`);
    ok(/没生成迁移|migrate dev/.test(r.out), 'C 要指回开发机：那是发版侧的问题，现场修不了');
    const cols = await prisma.$queryRawUnsafe('PRAGMA table_info(Product)');
    ok(!cols.some((x) => x.name === 'minStock'), 'C 没有顺手把那一列加回去');
    await prisma.$disconnect();
  }

  // ---------------------------------------------------------------- D 备份做不成就不动结构
  {
    const { env, prisma } = makeDb('d');
    await prisma.$executeRawUnsafe('DROP TABLE "SerialEdit"');
    await prisma.$executeRawUnsafe(`DELETE FROM _prisma_migrations WHERE migration_name='${LAST}'`);
    const blocker = path.join(tmp, 'd-blocked');
    fs.writeFileSync(blocker, '这是文件，不是目录');
    const r = runSync({ ...env, WMS_BACKUP_DIR: path.join(blocker, 'sub') });
    ok(r.code !== 0, `D 备份目录不可写时必须拒绝（退出码 ${r.code}）`);
    ok(/备份没成功/.test(r.out), 'D 要说清是"备份没成功"，而不是含糊一句');
    ok(!(await hasTable(prisma, 'SerialEdit')), 'D 结构一个字都没动（没有备份就不该动结构）');
    ok(!(await inHistory(prisma, LAST)), 'D 也没把没跑过的迁移登记成已跑（那样下次就永远不会补了）');
    await prisma.$disconnect();
  }
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows 上句柄没放干净，留给下次清理 */
  }
}

console.log(fails ? `\n✗ 结构同步自检：${fails} 项不通过` : '\n✓ 结构同步自检通过（A 跑真迁移 / B 无历史 / C 忘写迁移 / D 备份失败）');
process.exit(fails ? 1 : 0);
