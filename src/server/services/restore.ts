/**
 * 从备份文件恢复数据库 —— 全系统唯一会覆盖真实数据的操作，所以把关都堆在这条路上：
 *
 *   1. 只有 ADMIN 角色可以（不是"有 setting:write 就行"）
 *   2. 必须重新输入本人密码（会话 Cookie 被人拿走也还不够）
 *   3. 必须手动敲一遍「恢复数据」四个字（防手滑，也防脚本误触）
 *   4. 候选文件必须是**真正的 SQLite 库**：文件头 + PRAGMA quick_check 都过才收
 *   5. 动手之前先给**当前库**做一份安全备份 —— 恢复错了还能退回去
 *   6. 记审计（谁、来源、恢复前的安全备份叫什么）
 *   7. 换完文件必须重启服务：SQLite 不能在连接开着的时候换底层文件
 *
 * 顺序上的取舍：响应先发（用户能看到"正在恢复并重启"），再做断开→换文件→拉起新进程。
 * 万一换文件那步失败，服务停在旧数据上继续跑，logs/server.log 里会有明确一行，
 * 而第 5 步的安全备份保证事情仍可挽回。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR, config } from '../env.ts';
import { prisma } from '../db.ts';
import { badRequest, notFound } from '../lib/http.ts';
import { BACKUP_DIR, createBackup, listBackups, resolveBackupFile, verifySnapshot } from './backup.ts';

/** 手动确认口令：要求逐字输入，不接受变体 */
export const RESTORE_PHRASE = '恢复数据';

const SQLITE_HEADER = 'SQLite format 3\0';
/** 上传走 JSON + base64（服务没装 multipart 插件），上限配合路由级 bodyLimit */
export const MAX_UPLOAD_BYTES = 18 * 1024 * 1024;

/**
 * 恢复路由自己的 bodyLimit —— 必须比 base64 后的 MAX_UPLOAD_BYTES 还大。
 *
 * base64 每 3 字节膨胀成 4 字节，18MB 的库编码完是 24MB。全局上限是 20MB，
 * 于是原始文件超过 15MB 就会先在框架层挨一记 413，根本走不到下面那句
 * 「超过 18MB 请改用备份列表」的诚实提示（实测上传 32MB 备份就是这样，
 * 413 又没映射，一路落成 500，界面只剩一句 Failed to fetch）。
 */
export const UPLOAD_BODY_LIMIT = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 4 * 1024 * 1024;

export interface RestoreRequest {
  /** 备份列表里的文件名；与 uploaded 二选一 */
  backupName?: string;
  uploadedName?: string;
  uploadedBase64?: string;
}

function stagingPath(): string {
  return path.join(ROOT_DIR, 'data', `restore-candidate-${Date.now()}.db`);
}

/** 结构把关：文件头必须是 SQLite，且 quick_check 通过 */
async function assertUsableDb(file: string, label: string): Promise<void> {
  const head = Buffer.alloc(16);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head.toString('binary') !== SQLITE_HEADER) {
    throw badRequest(`${label}不是合法的 SQLite 数据库文件（文件头不对），请确认选的是系统生成的 .db 备份`);
  }
  try {
    await verifySnapshot(file);
  } catch (err) {
    throw badRequest(`${label}自检未通过：${(err as Error).message.slice(0, 200)}`);
  }
}

/**
 * 校验 + 准备：把候选文件复制进 staging，并给当前库留一份安全备份。
 *
 * **这一步不碰正式库**，任何失败都只删掉自己的临时文件，现状不变。
 * 从备份列表恢复时，源文件**只读**（绝不删、不移），换文件时读的是 staging 里的那份副本。
 */
export async function prepareRestore(req: RestoreRequest) {
  const hasName = !!req.backupName;
  const hasUpload = !!req.uploadedBase64 && !!req.uploadedName;
  if (hasName === hasUpload) {
    throw badRequest('请只选一种恢复来源：备份列表里的文件，或上传一个备份文件');
  }

  let source = '';
  let sourceLabel = '';

  if (hasName) {
    const found = listBackups().find((f) => f.name === req.backupName);
    if (!found) throw notFound(`备份「${req.backupName}」不在列表里（可能刚被删除），请刷新后重试`);
    source = resolveBackupFile(found.name); // 内部会拦住路径穿越
    sourceLabel = `备份文件 ${found.name}（${found.mtime}，${(found.size / 1024).toFixed(0)} KB）`;
  } else {
    const buf = Buffer.from(String(req.uploadedBase64), 'base64');
    if (buf.length === 0) throw badRequest('上传的文件是空的');
    if (buf.length > MAX_UPLOAD_BYTES)
      throw badRequest(
        `上传的备份有 ${(buf.length / 1024 / 1024).toFixed(0)}MB，超过 ${(MAX_UPLOAD_BYTES / 1024 / 1024).toFixed(0)}MB 的上传上限` +
          `（base64 走 JSON，太大整条请求会被掐）。把这份 .db 放进备份目录 ${BACKUP_DIR}，` +
          '刷新后用「从备份文件选择」恢复即可，那条路没有体积限制',
      );
    if (!/\.db$/i.test(String(req.uploadedName))) throw badRequest('只能恢复 .db 备份文件');
    source = stagingPath();
    fs.writeFileSync(source, buf);
    sourceLabel = `上传的文件 ${req.uploadedName}（${(buf.length / 1024).toFixed(0)} KB）`;
  }

  try {
    await assertUsableDb(source, hasName ? '该备份' : '上传的文件');
  } catch (err) {
    if (!hasName) fs.rmSync(source, { force: true });
    throw err;
  }

  // 动手前先给**当前**库留一份，恢复错了还能退回去。
  // 备份文件名精确到秒，同一秒内重复要会撞车（用户刚点过「立即备份」再点恢复就会这样），
  // 所以等一秒再试一次；再失败就明确报错，而不是让整条恢复以一个看不懂的 500 收场。
  let safety: Awaited<ReturnType<typeof createBackup>>;
  try {
    safety = await createBackup('manual');
  } catch (err) {
    if (!/同一秒/.test((err as Error).message)) throw err;
    await new Promise((r) => setTimeout(r, 1100));
    try {
      safety = await createBackup('manual');
    } catch (err2) {
      // 只清自己写的上传临时文件；备份目录里的原件绝不删
      if (!hasName) fs.rmSync(source, { force: true });
      throw badRequest(`无法为当前数据库生成安全备份：${(err2 as Error).message}。恢复未执行`);
    }
  }

  // 换文件时统一从 staging 读：不依赖 backups/ 里的原件在过程中不被删
  const staged = hasName ? stagingPath() : source;
  if (staged !== source) fs.copyFileSync(source, staged);

  return { staged, sourceLabel, safetyBackup: safety.name };
}

/**
 * 执行恢复：断开 → 换文件 → 清 WAL → 拉起新进程 → 本进程退出。
 * 只在 `prepareRestore` 成功之后调用，调用方应先把响应发出去。
 */
export async function applyRestoreAndRestart(staged: string): Promise<void> {
  const live = config.dbFile;

  // SQLite 在连接开着时被换底层文件会直接损坏，所以必须先彻底断开
  await prisma.$disconnect().catch(() => undefined);

  fs.copyFileSync(staged, live);
  // 旧库的 WAL / SHM 属于被换掉的那个库，留着会让新库读到旧页
  for (const suffix of ['-wal', '-shm']) fs.rmSync(live + suffix, { force: true });
  fs.rmSync(staged, { force: true });

  // 谁把我们拉起来的，就由谁负责再拉一次：
  //   · Windows（托盘）或在终端里 `sh start.sh` —— 没人会替我们重启，必须自己拉起；
  //     托盘只更新状态文字，不会自动拉起。
  //   · systemd（Linux 发布包的常驻方式）—— 主进程一退出，`Restart=always` 立刻把它带回来。
  //     这时再自己 spawn 一个，就是两个进程抢同一个端口，表现恰好是"恢复完服务起不来了"。
  // INVOCATION_ID / SYSTEMD_EXEC_PID 只有被 systemd 启动的进程才有，用它分辨比猜父进程可靠。
  const supervised = process.platform !== 'win32' && Boolean(process.env.INVOCATION_ID || process.env.SYSTEMD_EXEC_PID);
  if (!supervised) {
    const relauncher = path.join(ROOT_DIR, 'scripts', 'restart-after.mjs');
    const child = spawn(process.execPath, [relauncher, String(process.pid)], {
      cwd: ROOT_DIR,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  }

  // 必须真的退出：重启器等的是"旧进程结束 + 端口释放"，我们不退出它就只能在 60 秒超时后
  // 硬起一个新进程，然后撞 EADDRINUSE —— 表现是"恢复完服务起不来了"。
  // 用动态 import 而不是顶部 import：index.ts 会加载路由，路由又加载本模块，
  // 静态 import 会形成循环依赖。
  const { shutdown } = await import('../index.ts');
  await shutdown('数据恢复完成，重启以加载新数据库');
}
