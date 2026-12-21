/**
 * 「程序版本变了就自动备份一次」这条启动行为的自检。
 *
 * 为什么单独一条：小包升级器被移除之后，"动手之前先保护现场"这件事只剩这里承担。
 * 覆盖安装只保证**不动 `data/`**，它不会在换文件前备份；而自动备份是按天调度的 ——
 * 撞上"新代码把旧库写坏了"时，最近的一份可能是昨天的。
 * 这条测的正是那个缺口，而且它测的是**启动阶段**，所以必须能"同一个库再启动一次"
 * （见 `lib/instance.mjs` 的 `relaunch`）；接口回归那种"服务活着打请求"的结构测不到它。
 *
 * 它是会失败的断言：把 `startup.ts` 里那句 `snapshotIfVersionChanged` 删掉，本条立刻红。
 *
 * 用法：node scripts/version-backup-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { startTempInstance } from './lib/instance.mjs';

const APP_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const KEY = 'app.lastVersion';

let fails = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) fails += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const healthy = async (base) => {
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
};
const waitHealthy = async (base, ms = 40_000) => {
  const t0 = Date.now();
  for (;;) {
    const h = await healthy(base);
    if (h) return h;
    if (Date.now() - t0 > ms) return null;
    await sleep(400);
  }
};

const inst = await startTempInstance({ name: 'version-backup', demo: false });
const { PrismaClient } = await import('@prisma/client');
const prisma = new PrismaClient();
let child = null;

const backupFiles = () => {
  try {
    return fs.readdirSync(inst.backupDir).filter((f) => /^wms-\d{8}-\d{6}\.db$/.test(f));
  } catch {
    return [];
  }
};
const lastVersion = async () => (await prisma.appSetting.findUnique({ where: { key: KEY } }))?.value ?? null;
const setLastVersion = async (v) =>
  prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: v }, update: { value: v } });

try {
  ok(await waitHealthy(inst.base), `临时实例起来了（端口 ${inst.port}，版本 v${APP_VERSION}）`);

  // ---------- 1. 第一次安装：记下版本，但不该拿一份刚建好的空库去占保留名额 ----------
  ok((await lastVersion()) === APP_VERSION, `首次启动把「上次看到的版本」记成了 ${APP_VERSION}`);
  ok(backupFiles().length === 0, `首次启动没有顺手备份（备份目录 ${backupFiles().length} 份，应为 0）—— 空库的备份只是占保留名额`);

  // ---------- 2. 版本变了：先备份，再把记录换新 ----------
  await setLastVersion('9.9.9');
  await inst.shutdown();
  child = inst.relaunch();
  const h2 = await waitHealthy(inst.base);
  ok(!!h2, '改过版本号之后，服务照样起来了（备份这件事不许把启动挡住）');
  const files2 = backupFiles();
  ok(files2.length === 1, `版本从 9.9.9 变成 ${APP_VERSION} 之后自动留了 1 份备份（实际 ${files2.length} 份：${files2.join(', ') || '无'}）`);
  ok((await lastVersion()) === APP_VERSION, `备份成功之后才把记录换成新版本（现在是 ${await lastVersion()}）`);
  const out2 = child.tail();
  ok(out2.includes('程序版本从 9.9.9'), '启动横幅里说清了"版本变了、已自动备份"（运维不在机器前也要看得见这句）');

  // ---------- 3. 同一个版本再启动：不该再来一份 ----------
  await inst.shutdown();
  child = inst.relaunch();
  ok(!!(await waitHealthy(inst.base)), '第三次启动正常');
  ok(backupFiles().length === 1, `同版本重复启动不重复备份（仍 ${backupFiles().length} 份）—— 否则每天重启一次就把保留名额吃光`);
  ok(!child.tail().includes('程序版本从'), '同版本启动不再提这件事');

  // ---------- 4. 备份做不成时：不挡启动、要说清、而且不许把记录换新 ----------
  // 不可写的办法用"父路径是一个文件"：mkdirSync 必然 ENOTDIR，
  // 不需要管理员权限、不依赖只读属性，Windows 与 Linux 上行为一致。
  const blocker = path.join(inst.tmpDir, 'backups-blocked');
  fs.writeFileSync(blocker, '这一条是文件，不是目录');
  await setLastVersion('8.8.8');
  await inst.shutdown();
  child = inst.relaunch({ WMS_BACKUP_DIR: path.join(blocker, 'sub') });
  const h4 = await waitHealthy(inst.base);
  ok(!!h4, '备份目录不可写时服务**照样起来**（启动阶段绝不因为备份失败而停服）');
  ok((await lastVersion()) === '8.8.8',
    `备份没成功就不换新记录（现在仍是 ${await lastVersion()}）—— 换了等于"以后不再提醒"，而这件事恰恰要一直提醒`);
  ok(child.tail().includes('自动备份没成功'), '警告里说清是"备份没成功"，不是含糊的一句"版本变了"');
  ok(backupFiles().length === 1, '失败的备份没有留下半截文件');
  // P2-22：时钟跳变 / 同一秒撞名
  {
    const { createBackup } = await import('../src/server/services/backup.ts');
    const a = await createBackup('auto');
    const b = await createBackup('auto');
    ok(a.name !== b.name, `同一秒内两次自动备份必须落在不同文件名上（现在都是 ${a.name}）`);
    const listed = backupFiles();
    ok(listed.includes(a.name) && listed.includes(b.name),
      `返回的文件名必须真在目录里（只改路径不改名字 = 界面报一个不存在的备份）：${listed.join(',')}`);
    let code = '';
    try {
      await createBackup('manual');
      await createBackup('manual');
    } catch (err) {
      code = String(err?.code ?? '');
    }
    ok(code === 'BACKUP_TOO_FAST', `手工连点仍然要被 409 挡住（实际拿到 ${code || '没有报错'}）`);
  }
} finally {
  if (child) {
    try {
      child.kill();
    } catch {
      /* 已经退了 */
    }
  }
  await inst.stop().catch(() => undefined);
  await prisma.$disconnect();
}

console.log(fails ? `\n✗ 版本变化自动备份：${fails} 项不通过` : '\n✓ 版本变化自动备份自检通过');
process.exit(fails ? 1 : 0);
