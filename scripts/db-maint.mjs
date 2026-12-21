/**
 * 发布包里那两个维护壳的**唯一实现**：「更新数据库结构」与「重置数据」都调到这里。
 *
 * 为什么把逻辑从 .bat / .sh 里搬进 node（2026-12-01）：
 *
 * 1. **cmd.exe 读带中文的批处理会按字节错位。** `chcp 65001` + 括号块里写中文
 *    （`if /i not "%ok%"=="y" ( echo 已取消。& pause & exit /b 0 )`）实测把下一句执行成了 `t`，
 *    报 `'t' is not recognized as an internal or external command` —— 确认那一步之后整个壳就没再干活。
 *    已发布的 v0.1.6 / v0.1.7 Windows 包里那两个 .bat 就是这个形状（本机复现 6 行即可，无需管道），
 *    而"双击到底会怎样"此前**没有任何断言覆盖过**这两个壳。
 *    仓库在 `start.bat` 那处本来就写着这条纪律（".bat 只保留 ASCII，中文提示由脚本打"），
 *    是后来写维护壳时把它忘了。所以：.bat 只留 ASCII 三行，中文全在这里打。
 * 2. **两个平台各写一份"停服 → 动手 → 按退出码收尾"，就会各写各的口径。**
 *    Linux 那一支曾经把端口写死成 80、两个壳曾经永远返回 0，都是这么来的。
 *    现在 `更新数据库结构.sh` / `.bat` 都只是一层壳。
 *
 * 用法：`node scripts/db-maint.mjs sync`（补结构） / `node scripts/db-maint.mjs reset`（恢复出厂库）
 * 退出码是产品行为：调用方（那两个壳，以及照着退出码判断成败的人）靠它决定下一步。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dbFile, ROOT, readPort } from './lib/paths.mjs';

const MODE = process.argv[2];
if (MODE !== 'sync' && MODE !== 'reset') {
  console.error('用法：node scripts/db-maint.mjs <sync|reset>');
  process.exit(2);
}

/**
 * 问一句话、读一行回答。**刻意不用 `readline`**：
 *
 * 实测 `printf 'y\n' | cmd /c "…node…db-maint.mjs sync"` 时，`rl.question` 的 promise
 * 在 `close` 之前拿不到那一行，于是把用户明确输入的 `y` 当成"没回答"→ 打一句「已取消」。
 * 一个**看起来像用户主动取消**的结果，和"永远返回 0 的壳"是同一类骗人：调用方无从分辨。
 *
 * 所以这里自己接 stdin：拿到换行就回答；数据在 attach 之前就已经流完（`readableEnded`）
 * 也照样给答案，不会挂在那里让 Node 以 13 退出并打一句开发者术语。
 * 双击运行（控制台是 TTY）时，node 在 cooked 模式下同样是"按回车交付一行"，两种输入都走得通。
 */
function ask(q) {
  process.stdout.write(q);
  return new Promise((resolve) => {
    let buf = '';
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      process.stdin.off('data', onData).off('end', onEnd);
      resolve(String(v ?? '').trim().toLowerCase());
    };
    function onData(c) {
      buf += c.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) done(buf.slice(0, nl).replace(/\r$/, ''));
    }
    const onEnd = () => done(buf);
    process.stdin.on('data', onData).on('end', onEnd);
    // 数据在我们挂监听之前就跑完了：不会再有 'end' 事件，这里自己收
    if (process.stdin.readableEnded) done(buf);
    process.stdin.resume();
  });
}
/** 双击运行时窗口会一闪而过，所以收尾等一下（原来 .bat 里的 pause 就是干这个的） */
const bye = async () => {
  if (process.stdin.isTTY) await ask('\n按回车关闭窗口…');
};

const runScript = (name, args = []) =>
  spawnSync(process.execPath, [path.join(ROOT, 'scripts', name), ...args], { cwd: ROOT, stdio: 'inherit' }).status ?? 1;

/**
 * 停服。这里以 `stop-server.mjs` 的退出码为准：它**只在"端口上有人但停不掉"时返回非 0**，
 * 那种情况下绝不能继续动数据库（WAL 模式下服务还在写，覆盖 .db 得到的是"模板 + 半截旧数据"的混合体；
 * 而 Linux 上 `mv` 一个正被打开的文件会**成功**，所以那边不能指望报错来挡住）。
 */
async function stopService() {
  console.log(`\n正在停止服务…（按 .env 里的实际端口 ${readPort()}，不是写死 80）`);
  if (runScript('stop-server.mjs') === 0) return true;
  console.log('✗ 服务没停下来，因此没有动数据库。');
  console.log('  Windows：托盘右键「停止服务」；Linux：sudo systemctl stop wms。然后再运行一次本脚本。');
  return false;
}

if (MODE === 'sync') {
  console.log('这一步按发布包里的迁移记录，把数据库结构补齐到当前程序版本（可能加表、加列，也可能改列）。');
  console.log('执行前会自动备份一次到 backups 目录，出问题就用界面「系统设置 → 数据备份」恢复那一份。');
  console.log('只在启动时看到"数据库结构落后于代码"的提示时才需要运行。');
  if ((await ask('\n确定要继续吗？输入 y 回车：')) !== 'y') {
    console.log('已取消。');
    await bye();
    process.exit(0);
  }
  if (!(await stopService())) {
    await bye();
    process.exit(1);
  }
  const rc = runScript('sync-schema.mjs', ['--yes']);
  console.log('');
  if (rc === 0) console.log('结构已同步。重新双击 WMS-Tray.exe（Linux：sudo systemctl start wms 或 sh start.sh）即可。');
  else console.log(`✗ 结构同步没成功（退出码 ${rc}）：先用 backups 里刚才那份备份恢复，再看上面那段。`);
  await bye();
  process.exit(rc);
}

console.log('这会把数据库恢复成刚装好的样子（账号 admin/123456，业务数据清空）。');
console.log('如果只是想清空业务数据、保留自己建的账号，请改用「系统设置」里的备份功能。');
if ((await ask('\n确定要继续吗？输入 y 回车：')) !== 'y') {
  console.log('已取消。');
  await bye();
  process.exit(0);
}
if (!(await stopService())) {
  await bye();
  process.exit(1);
}
const DB = dbFile(); // 跟着 WMS_DB_FILE 走，理由见 scripts/lib/paths.mjs 的 dbFile()
const template = path.join(path.dirname(DB), 'wms-template.db'); // 与 src/server/boot.mjs:60 同口径：模板在库旁边
if (!fs.existsSync(template)) {
  console.log(`✗ 找不到空库模板 ${template}，没有动现有数据库。`);
  await bye();
  process.exit(1);
}
try {
  if (fs.existsSync(DB)) fs.renameSync(DB, `${DB}.bak`);
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${DB}${suffix}`, { force: true });
  fs.copyFileSync(template, DB);
  console.log(fs.existsSync(`${DB}.bak`) ? `已重置。原数据库另存为 ${DB}.bak` : '已重置（原来没有库）。');
} catch (err) {
  console.log(`✗ 数据库文件搬不动：${err?.message ?? err}`);
  console.log('  这通常说明服务还占着它 —— 先用托盘「停止服务」，再重新运行本脚本。');
  await bye();
  process.exit(1);
}
await bye();
process.exit(0);
