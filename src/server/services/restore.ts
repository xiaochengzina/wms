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
import crypto from 'node:crypto';
import { config } from '../env.ts';
import { prisma } from '../db.ts';
import { badRequest, notFound } from '../lib/http.ts';
import { scheduleRelaunch } from './relaunch.ts';
import { createBackup, listBackups, resolveBackupFile, verifySnapshot } from './backup.ts';

// 确认口令的定义在 `src/shared/constants.ts`（界面也要用同一个值，不能各抄一份）
import { RESTORE_PHRASE } from '../../shared/constants.ts';
export { RESTORE_PHRASE };

const SQLITE_HEADER = 'SQLite format 3\0';

/**
 * 上传备份的体积上限 —— 现在是**磁盘**上限，不再是 JSON 体积上限。
 *
 * 以前上传走 JSON + base64：18MB 的库编码完 24MB，服务端要一次性把 24MB 字符串
 * 读进来、`JSON.parse` 再复制一份、解码出 18MB Buffer，峰值 ~60MB，还得让
 * `bodyLimit` 跟着膨胀（两层上限一旦各自改数字就会错位，实测就是这样把
 * 诚实提示变成死代码的）。改成裸字节流式上传后内存与体积无关，上限只剩一个意义：
 * 别让人把磁盘写满。
 *
 * 可以按环境变量压小（自检要验证"超限被拒"这条路径，总不能真写 200MB 进磁盘）。
 */
export const MAX_UPLOAD_BYTES = (() => {
  const fallback = 200 * 1024 * 1024;
  const raw = process.env.WMS_MAX_UPLOAD_BYTES;
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1024) {
    console.warn(`[restore] WMS_MAX_UPLOAD_BYTES=${raw} 不像话，按 ${(fallback / 1048576).toFixed(0)}MB 处理`);
    return fallback;
  }
  return Math.floor(n);
})();

/**
 * 落盘上传的东西：**备份文件**（.db）。
 *
 * 这里原来还有第二种 —— 薄升级包（.tar），前缀与扩展名和备份成对绑定，
 * 拿 `upgrade-*` 去恢复、或拿 `restore-*` 去升级都在门口就挡住。2026-12-01 升级功能移除后
 * 只剩这一种，那对绑定也就没有对象了；**成对校验的实现留在 `lib/upload.ts` 与它的注释里**，
 * 将来若再加一种上传物，那段形状约定仍然是要照抄的口径。
 */
export type UploadKind = 'restore';
const UPLOAD_EXT: Record<UploadKind, string> = { restore: 'db' };

/** 上传落地的临时文件名：`uploadId` 必须整体匹配这个形状，不接受任何调用方拼出来的路径 */
const UPLOAD_ID = /^restore-upload-\d{13,}-[0-9a-f]{16}\.db$/;

/** 没人来取的上传临时文件留多久（上传完又关掉页面、或中途失败） */
const UPLOAD_TTL_MS = 30 * 60 * 1000;

/**
 * 上传临时文件与恢复候选都落在**数据库旁边**，不是写死 `<项目>/data/`。
 *
 * 原来写死：用 `WMS_DB_FILE` 把库指到别处的部署，恢复流程的临时文件却落在默认目录 ——
 * 既污染不该写的盘，也让自检的临时实例把孤儿文件留在正式 `data/` 里。
 * 跟着 `config.dbFile` 走之后，"临时库在临时目录"这件事对整条恢复路径都成立。
 */
function dataDir(): string {
  return path.dirname(config.dbFile);
}

/** 新生成一个上传临时文件路径（调用方拿到 uploadId，正式名由服务端决定） */
export function newUploadTarget(kind: UploadKind): { file: string; uploadId: string } {
  const uploadId = `${kind}-upload-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${UPLOAD_EXT[kind]}`;
  return { file: path.join(dataDir(), uploadId), uploadId };
}

/**
 * 清掉过期没人取的上传临时文件。
 *
 * 只认 `restore-upload-*`（以及历史遗留的 `upgrade-upload-*`）这两个前缀，绝不碰 `restore-candidate-*`
 * （那是正在换的正式库副本）和正式库本身。
 */
export function sweepUploads(): number {
  let removed = 0;
  try {
    const dir = dataDir();
    const cutoff = Date.now() - UPLOAD_TTL_MS;
    for (const f of fs.readdirSync(dir)) {
      // `upgrade-upload-*` 这个前缀要**继续扫**：升级功能已经移除，但装着的机器上
      // 可能还留着以前传上来没被取走的包（每个 7MB 左右）。没有别人会清它，
      // 而"删掉一个功能之后现场留垃圾"是会被下一次磁盘告警翻出来的旧账。
      if (!f.startsWith('restore-upload-') && !f.startsWith('upgrade-upload-')) continue;
      const p = path.join(dir, f);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) {
          fs.rmSync(p, { force: true });
          fs.rmSync(`${p}.meta.json`, { force: true });
          removed++;
        }
      } catch {
        // 文件刚好被人抢先删了，不是错误
      }
    }
  } catch {
    // 目录读不了就什么都不做：这是清理，不是主流程
  }
  return removed;
}

/** 把 uploadId 解析成磁盘上的路径；形状不对一律拒绝 */
export function resolveUpload(uploadId: string, kind: UploadKind, label = '备份'): { file: string; size: number } {
  if (!UPLOAD_ID.test(uploadId ?? '')) throw badRequest('uploadId 不合法（不是本服务生成的上传临时文件）');
  // 这里原来还有一道"前缀与扩展名成对"的校验（拿 upgrade-* 去恢复、拿 restore-* 去升级都要在门口挡住）。
  // 上传只剩一种之后那道校验没有对照对象了，**但它防的形状还在**：将来再加第二种上传物时，
  // 必须把成对校验一起加回来，并且同时恢复接口回归里那两条交叉误用的断言 ——
  // 否则"用错文件"的表现是拿着一份不是预期的东西继续往下走，而不是被拒。
  void UPLOAD_EXT; void kind;
  const file = path.join(dataDir(), uploadId);
  if (!file.startsWith(dataDir())) throw badRequest('uploadId 不合法');
  if (!fs.existsSync(file)) throw notFound(`上传的${label}已经不在了（超时被清理或服务重启过），请重新上传`);
  return { file, size: fs.statSync(file).size };
}

/** 上传时把原始文件名记在旁边的 sidecar 里：恢复与审计用的是服务端自己记下的名字，不回传调用方 */
function metaPathOf(file: string): string {
  return `${file}.meta.json`;
}

export function writeUploadMeta(file: string, meta: { name: string; size: number }): void {
  try {
    fs.writeFileSync(metaPathOf(file), JSON.stringify(meta));
  } catch {
    // 记不上名字不影响能不能恢复，label 退化成 uploadId 即可
  }
}

function readUploadMeta(file: string): { name?: string; size?: number } {
  try {
    return JSON.parse(fs.readFileSync(metaPathOf(file), 'utf8'));
  } catch {
    return {};
  }
}

export interface RestoreRequest {
  /** 备份列表里的文件名；与 uploadId 二选一 */
  backupName?: string;
  uploadId?: string;
}

function stagingPath(): string {
  return path.join(dataDir(), `restore-candidate-${Date.now()}.db`);
}

/** 删掉自己写的临时文件（连边上的名字记录一起），绝不碰备份目录里的原件 */
function dropStaged(file: string): void {
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.meta.json`, { force: true });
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
  const hasUpload = !!req.uploadId;
  if (hasName === hasUpload) {
    throw badRequest('请只选一种恢复来源：备份列表里的文件，或先上传一个备份文件');
  }

  let source: string;
  let sourceLabel: string;

  if (hasName) {
    const found = listBackups().find((f) => f.name === req.backupName);
    if (!found) throw notFound(`备份「${req.backupName}」不在列表里（可能刚被删除），请刷新后重试`);
    source = resolveBackupFile(found.name); // 内部会拦住路径穿越
    sourceLabel = `备份文件 ${found.name}（${found.mtime}，${(found.size / 1024).toFixed(0)} KB）`;
  } else {
    const found = resolveUpload(String(req.uploadId), 'restore');
    if (found.size === 0) throw badRequest('上传的文件是空的');
    source = found.file;
    const meta = readUploadMeta(source);
    sourceLabel = `上传的文件 ${meta.name ?? req.uploadId}（${(found.size / 1024).toFixed(0)} KB）`;
  }

  const isUpload = !hasName;

  // 上传临时文件的清理只有这一条出口。
  //
  // 以前是每条失败路径各自 `dropStaged` 一次 —— 那是会漏的形状：改成流式上传之后
  // 失败路径多了一个"安全备份挨个非同一秒的错误"（磁盘满、目录不可写），那条 `throw`
  // 当时没跟着清，每撞一次就永久留一个孤儿文件在 data/。兜底写在这里，
  // 新增失败分支就不需要记得再清一遍。备份目录里的原件绝不删。
  try {
    await assertUsableDb(source, hasName ? '该备份' : '上传的文件');

    // 动手前先给**当前**库留一份，恢复错了还能退回去。
    // 备份文件名精确到秒，同一秒内重复要会撞车（用户刚点过「立即备份」再点恢复就会这样），
    // 所以等一秒再试一次；再失败就明确报错，而不是让整条恢复以一个看不懂的 500 收场。
    let safety: Awaited<ReturnType<typeof createBackup>>;
    try {
      try {
        safety = await createBackup('manual');
      } catch (err) {
        // 同一秒内刚备份过（点完「立即备份」马上点恢复）：等一秒换个时间戳再试。
        // 判据用错误码而不是正则匹配中文文案——同一条错误同时背"给用户看"和"给代码判断"
        // 两个职责时，改一句文案就会把恢复流程的这条重试分支弄断（而且不报错）。
        if ((err as { code?: string }).code !== 'BACKUP_TOO_FAST') throw err;
        await new Promise((r) => setTimeout(r, 1100));
        safety = await createBackup('manual');
      }
    } catch (err) {
      // 所有失败收成同一句话。原来只有"撞名两次"这条路有可读提示，其余（磁盘满、
      // 备份目录不可写、快照自检没过）是裸 throw，一路落到兜底 500「服务器内部错误」——
      // 用户完全看不出这跟备份目录有什么关系，而恢复未执行这件事本身也得说清楚。
      throw badRequest(`无法为当前数据库生成安全备份：${(err as Error).message}。恢复未执行`);
    }

    // 换文件时统一从 staging 读：不依赖 backups/ 里的原件在过程中不被删
    const staged = hasName ? stagingPath() : source;
    if (staged !== source) fs.copyFileSync(source, staged);

    return { staged, sourceLabel, safetyBackup: safety.name };
  } catch (err) {
    // 成功时不会走到这里；上传分支成功后文件由 applyRestoreAndRestart 负责删（它才是换库那一步）
    if (isUpload) dropStaged(source);
    throw err;
  }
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
  dropStaged(staged);

  // 拉起逻辑与"崩溃自愈"共用一份（见 services/relaunch.ts）：
  // 有 systemd 看着就别自己 spawn，否则两个进程抢同一个端口，表现恰好是"恢复完服务起不来了"。
  // 等子进程真的建起来再往下走（shutdown 会 exit，早一步子进程就没了）
  await scheduleRelaunch('数据恢复完成');

  // 必须真的退出：重启器等的是"旧进程结束 + 端口释放"，我们不退出它就只能在 60 秒超时后
  // 硬起一个新进程，然后撞 EADDRINUSE —— 表现是"恢复完服务起不来了"。
  // 用动态 import 而不是顶部 import：index.ts 会加载路由，路由又加载本模块，
  // 静态 import 会形成循环依赖。
  const { shutdown } = await import('../index.ts');
  await shutdown('数据恢复完成，重启以加载新数据库');
}
