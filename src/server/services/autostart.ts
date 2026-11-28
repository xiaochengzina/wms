/**
 * 开机自动启动的服务侧：**落点只有一个** —— `HKLM\...\Run` 里的 `WMS-Tray` 值。
 *
 * 分工：
 *   - 判断口径（什么时候算失效、什么时候清旧脚本）全在 `src/shared/autostart.ts` 的纯函数里，
 *     `npm run test:unit` 把矩阵逐个跑遍；本文件只做三件事：采集现场、执行动作、翻译成人话。
 *   - 旧实现写的是当前用户「启动」文件夹里的 `WMS-Tray.bat`。那个落点还认（读、报告、清理），
 *     但**不再新建**：一台机器的自启应该只有一处，两处会在登录时把托盘拉起两次，
 *     第二个撞端口后弹"已经在运行了"。
 *
 * 为什么要动管理员：HKLM 是"这台机器的启动项"，写它要 UAC 授权。所以
 *   - 服务启动时的自愈（`syncAutostart`）只做普通权限管得了的事（删启动脚本、报告状态），
 *     绝不在开机路径上试图写注册表 —— 那等于每次开机赌一次弹窗。
 *   - 只有**显式开关**（托盘 / 网页 / ps1 / Setup.exe）才提权，而且提权后靠"再读一次"确认，
 *     不靠 PowerShell 的错误文本（错误文本是本地化的，中文系统上是"拒绝访问"而不是 Access is denied）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR } from '../env.ts';
import { badRequest } from '../lib/http.ts';
import type { AutostartDecision, AutostartMechanism, AutostartObserved } from '../../shared/autostart.ts';
import {
  LEGACY_BAT_NAME,
  MANAGED_BAT_NAMES,
  autostartDetailText,
  decideAutostartAtBoot,
  decideAutostartToggle,
  elevateArgs,
  parseBatLauncher,
  psReadKeyScript,
  psRemoveKeyScript,
  psWriteKeyScript,
  quoteLauncher,
  runKeyDisplayPath,
  unquoteLauncher,
} from '../../shared/autostart.ts';

/**
 * 自检替身落点。设了 `WMS_AUTOSTART_FAKE=<目录>` 时，"注册表键"就是该目录下的 `runkey.txt`，
 * "启动文件夹"就是该目录本身。
 *
 * 为什么要这个开关：`npm run check` 里的接口回归会真调开与关两次。让一条门禁去弹开发者机器的
 * UAC 窗口，它得到的不是"代码对不对"而是"此刻有没有人在点是" —— 那不是门禁。
 * 代价要说清：**替身模式证明不了 PowerShell 与注册表本身走得通**，那一段靠
 * ①纯函数钉住命令构造（引号、base64、路径推导都在这里，写错就红），
 * ②2026-11-28 在本机真注册表上做过的一次往返（见 CHANGELOG v0.1.5 之后那节）。
 * 生产路径没有这个环境变量，就是真注册表；判断口径完全同一份，只有落点不同。
 */
const FAKE_KEY_FILE = 'runkey.txt';

function fakeDir(): string | null {
  const raw = process.env.WMS_AUTOSTART_FAKE;
  return raw && raw.trim() ? path.resolve(raw) : null;
}

/** 现在这套安装该由什么自启：优先托盘 exe，源码环境没编译 exe 时退回 start.bat */
export function launcherPath(): string {
  const exe = path.join(ROOT_DIR, 'WMS-Tray.exe');
  if (fs.existsSync(exe)) return exe;
  const bat = path.join(ROOT_DIR, 'start.bat');
  if (fs.existsSync(bat)) return bat;
  // 两个都没有也报 exe 的路径：状态里"失效"要指得出它本该指向哪儿
  return exe;
}

function startupDir(): string {
  const fake = fakeDir();
  if (fake) return fake;
  const appData = process.env.APPDATA;
  if (!appData) throw badRequest('找不到 APPDATA 环境变量，无法定位启动文件夹');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

/** 本系统管的启动脚本，按"新名优先"列出当前存在的那些 */
function managedBatFiles(): { file: string; name: string }[] {
  const dir = startupDir();
  const out: { file: string; name: string }[] = [];
  for (const name of MANAGED_BAT_NAMES) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) out.push({ file, name });
  }
  return out;
}

/** 被当作"那一份自启"的脚本（新名优先；只剩旧名时也算同一个逻辑启动项，不做改名） */
function managedBatPath(): { file: string; name: string } | null {
  return managedBatFiles()[0] ?? null;
}

/** PowerShell 5.1 在 Windows 上必装；-EncodedCommand 走 base64，正文不进 argv */
const PS_TIMEOUT_MS = 15_000;

/**
 * 下面两个是"编码契约"的两半，导出来只为一件事：让 `npm run test:unit` 能钉住
 * 中文安装目录往返无损。它们本来该是内部函数 —— 但这条链路一旦退回"直接打印值"，
 * 现象是"自启显示成失效"而不是任何报错，不留一份断言就等于没人守。
 */
export function psArgv(script: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeUtf16Base64(script)];
}

function encodeUtf16Base64(text: string): string {
  return Buffer.from(text, 'utf16le').toString('base64');
}

function runPs(argv: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    const done = (v: { ok: boolean; stdout: string; stderr: string }) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    try {
      child = spawn('powershell.exe', argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      done({ ok: false, stdout: '', stderr: (err as Error).message });
      return;
    }
    child.stdout?.on('data', (b) => (stdout += String(b)));
    child.stderr?.on('data', (b) => (stderr += String(b)));
    child.on('error', (err: Error) => done({ ok: false, stdout, stderr: err.message }));
    child.on('exit', (code) => done({ ok: code === 0, stdout, stderr }));
    setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已经退了 */
      }
      done({ ok: false, stdout, stderr: `powershell.exe 超过 ${Math.round(timeoutMs / 1000)} 秒没有返回${stderr ? `：${stderr}` : ''}` });
    }, timeoutMs).unref();
  });
}


/** 读脚本的 stdout → 键值（没键是 null，读到但不是 base64 也当没键：那是报错文本） */
export function decodeRegValue(stdout: string): string | null {
  const line = stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0);
  if (!line || line === 'ABSENT') return null;
  if (!/^[A-Za-z0-9+/=]+$/.test(line)) return null;
  return unquoteLauncher(Buffer.from(line, 'base64').toString('utf8'));
}

interface KeyRead {
  value: string | null;
  /** 读不动的原因；有了它就不能报"没开自启" —— 那是把系统故障伪装成业务状态 */
  error: string | null;
}

/**
 * PowerShell 的错误流被重定向时写的是 CLIXML（二进制序列化的错误记录，
 * 里面按 cp936 混着本地化文本）。原样塞进界面就是一屏乱码，而且信息量还不如一句"读不出来"。
 * 所以这里只留可打印的 ASCII/中文，并掐掉 CLIXML 头。
 */
function shortError(text: string): string {
  const cleaned = String(text)
    .replace(/#< CLIXML[\s\S]{0,200}/g, '')
    .replace(/[^\x20-\x7E\u4E00-\u9FA5，。：；（）「」！？、\-\r\n]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'powershell.exe 没有返回可读的错误信息').slice(0, 200);
}

async function readRunKey(): Promise<KeyRead> {
  const fake = fakeDir();
  if (fake) {
    // 不给初值：读不出来那一条路直接 return，"空字符串"那种中间状态既到不了后面也不该被当成值
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(fake, FAKE_KEY_FILE), 'utf8').trim();
    } catch {
      return { value: null, error: null };
    }
    return { value: raw ? unquoteLauncher(raw) : null, error: null };
  }
  const r = await runPs(psArgv(psReadKeyScript()), PS_TIMEOUT_MS);
  if (!r.ok && !r.stdout.trim()) return { value: null, error: shortError(r.stderr) };
  return { value: decodeRegValue(r.stdout), error: null };
}

/**
 * 写/删键。先按普通权限试一次（装过 Setup.exe 的机器上，服务有可能本来就跑在提权窗口里），
 * 不行再提权。成败一律**以再读一次为准**：错误文本是本地化的，而"值现在是不是这样"没有语言问题。
 */
async function writeRunKey(value: string | null): Promise<{ ok: boolean; error: string | null }> {
  const fake = fakeDir();
  const want = value === null ? null : quoteLauncher(value);
  if (fake) {
    fs.mkdirSync(fake, { recursive: true });
    const file = path.join(fake, FAKE_KEY_FILE);
    if (want === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, `${want}\n`);
    return { ok: true, error: null };
  }

  const script = want === null ? psRemoveKeyScript() : psWriteKeyScript(want);
  const direct = await runPs(psArgv(script), PS_TIMEOUT_MS);
  if (direct.ok && (await matches(want))) return { ok: true, error: null };

  // 走到这里就是"普通权限写不动"——HKLM 需要管理员授权，弹一次 UAC
  const ask = await runPs(elevateArgs(psArgv(script)), CONSENT_WAIT_MS);
  // 授权窗口是**等人点**的：等不起太久（托盘和网页都挂在这一次调用上），
  // 但也不能因为超时就说"失败了" —— 人在超时之后点「是」，写入照样发生。
  // 所以这里只等一小会儿，然后要么确认成功、要么把"窗口还在屏幕上"照实说出来。
  if (ask.ok || ask.stdout.includes('SOUGHT')) {
    for (let waited = 0; waited < ELEVATE_CONFIRM_MS; waited += 400) {
      if (await matches(want)) return { ok: true, error: null };
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  const still = await matches(want);
  if (still) return { ok: true, error: null };
  // 两种真事实在这一刻长得一样：授权被取消 / 窗口还挂着等人点。
  // 只有注册表本身说得出结果，所以这里不猜哪一种，只说"现在没变"＋"过会儿再看状态"。
  return { ok: false, error: '启动项没有改变：管理员授权要么被取消，要么窗口还在屏幕上等你点 —— 点「是」之后过一会儿再看一次状态就知道了' };
}

/**
 * 等授权的那一小会儿。`Start-Process -Verb RunAs` 会一直阻塞到人在 UAC 上点完，
 * 所以这个值就是"界面/托盘最多能被吊住多久"。超过它就放手：写入结果由状态那一条路随时可查，
 * 不是靠这一次调用报成功才算数。
 */
const CONSENT_WAIT_MS = 12_000;

/** 点完「是」之后，提权进程跑完 + 我们读回来，最多再等这些 */
const ELEVATE_CONFIRM_MS = 20_000;

async function matches(want: string | null): Promise<boolean> {
  const now = await readRunKey();
  const a = now.value === null ? null : quoteLauncher(now.value);
  return a === want;
}

/** 采集现场（纯 I/O，判断都交给 shared 里的口径函数） */
async function observe(): Promise<{ observed: AutostartObserved; readError: string | null }> {
  const launcher = launcherPath();
  const { value: rawKey, error } = await readRunKey();
  const bats = managedBatFiles();
  const bat = bats[0] ?? null;
  let batLauncher: string | null = null;
  let batTargetExists = false;
  if (bat) {
    let content: string;
    try {
      content = fs.readFileSync(bat.file, 'utf8');
    } catch {
      content = '';
    }
    batLauncher = parseBatLauncher(content);
    // 内容认不出（不是本系统写的那种脚本）时不猜路径
    batTargetExists = batLauncher !== null && fs.existsSync(batLauncher);
  }
  return {
    observed: {
      runKey: rawKey,
      batPresent: !!bat,
      batLauncher,
      // 两个受管文件名同时存在 = 重复的旧启动项，登录时会被执行两次
      legacyDup: bats.length > 1,
      runKeyTargetExists: rawKey !== null && fs.existsSync(rawKey),
      batTargetExists,
      launcher,
    },
    readError: error,
  };
}

export interface AutostartStatus {
  supported: boolean;
  /** 开机**确实会**启动点东西 —— 启动项在但指向的文件没了，这里就是 false */
  enabled: boolean;
  mechanism: AutostartMechanism;
  /** true = 启动项存在但已失效（指向的文件不在了），界面上要单独立一个颜色 */
  stale: boolean;
  /** 界面那一格的名字：注册表值名（WMS-Tray）或旧脚本文件名 */
  taskName: string;
  /** 可复制的定位串：注册表键路径，或旧脚本全路径 */
  path: string;
  /** 现在生效的启动器（没开是 null） */
  target: string | null;
  detail: string;
}

function statusOf(observed: AutostartObserved, d: AutostartDecision, readError: string | null): AutostartStatus {
  const bat = d.mechanism === 'startup-bat' ? managedBatPath() : null;
  return {
    supported: true,
    enabled: d.enabled,
    mechanism: d.mechanism,
    stale: d.stale,
    taskName: bat ? bat.name : RUN_TASK_NAME,
    path: bat ? bat.file : runKeyDisplayPath(),
    target: d.enabled ? (d.mechanism === 'runkey' ? observed.runKey : observed.batLauncher) : null,
    detail: readError
      ? `读不到本机注册表（${readError}）—— 这个状态不可信，请稍后重试或在本机用脚本确认`
      : autostartDetailText(observed, d),
  };
}

/** 界面「启动项」那一格显示的名字：注册表值名（也是任务管理器「启动应用」里那一行） */
const RUN_TASK_NAME = 'WMS-Tray';

function unsupported(detail: string): AutostartStatus {
  return {
    supported: false,
    enabled: false,
    mechanism: null,
    stale: false,
    taskName: '',
    path: '',
    target: null,
    detail,
  };
}

export async function getAutostartStatus(): Promise<AutostartStatus> {
  if (process.platform !== 'win32') {
    return unsupported('当前系统不是 Windows，这个开关不适用。Linux 请用 systemd 配置常驻（Linux 发布包里带了 wms.service）。');
  }
  const { observed, readError } = await observe();
  return statusOf(observed, decideAutostartAtBoot(observed), readError);
}

/** 显式开关：托盘、网页（仅本机）、ps1 脚本、Setup.exe 都走这一条 */
export async function setAutostart(enable: boolean): Promise<AutostartStatus> {
  if (process.platform !== 'win32') throw badRequest('开机自动启动目前只支持 Windows');
  const { observed, readError } = await observe();
  if (readError && enable) throw badRequest(`读不到本机注册表（${readError}），无法安全地改启动项`);

  const d = decideAutostartToggle(observed, enable);
  if (d.writeKey) {
    const res = await writeRunKey(d.writeKey === 'add' ? observed.launcher : null);
    if (!res.ok) throw badRequest(res.error ?? '启动项没有改变');
  }
  applyBatCleanup(d);
  const after = await observe();
  return statusOf(after.observed, decideAutostartAtBoot(after.observed), after.readError);
}

/** 删掉指定文件名的启动脚本（普通权限就能删 —— 那是当前用户的目录；删不动就照实记一句） */
function removeBatFiles(names: string[], why: string): void {
  for (const name of names) {
    const file = path.join(startupDir(), name);
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        console.log(`[autostart] 已删除启动脚本 ${name}（${why}）`);
      }
    } catch (err: any) {
      console.warn(`[autostart] 想删启动脚本 ${name} 但没删掉：`, err?.message ?? err);
    }
  }
}

/**
 * 按口径函数的两个标记清启动脚本。
 *
 * `deleteBat` 说"这一份自启整体不要了"（换成注册表了、或它本身已经坏了、或用户关了）——
 * 两个受管文件名一起删：只删当前那个的话，旧机器上界面显示"已关闭"而登录后仍被
 * `WMS-Laptop.bat` 拉起来，关不掉的自启比开不了更糟。
 * 否则 `deleteLegacyDup` 只清多余的那一份旧名，**保留还在起作用的那一份**。
 */
function applyBatCleanup(d: AutostartDecision): void {
  if (d.deleteBat) removeBatFiles([...MANAGED_BAT_NAMES], d.deleteBat);
  else if (d.deleteLegacyDup) removeBatFiles([LEGACY_BAT_NAME], '两个受管文件名同时在，登录时会被执行两次；留新名这一份');
}

/**
 * 服务启动时的自愈：**只清普通权限管得了的东西**（启动文件夹里的脚本），
 * 需要管理员授权的补写动作一律交回给人 —— 开机路径上弹 UAC 是最坏的两种体验之一
 * （没人点 → 服务起不来；有人天天点 → 人会学会乱点）。
 *
 * 不阻塞启动：调用方 `void syncAutostart()`，读一次注册表要几百毫秒，
 * 而这段时间服务应该在监听端口、在准备响应第一条请求。
 */
export async function syncAutostart(): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    const { observed, readError } = await observe();
    if (readError) {
      console.warn('[autostart] 读启动项失败，本次启动不做自愈：', readError);
      return;
    }
    const d = decideAutostartAtBoot(observed);
    applyBatCleanup(d);
    if (d.stale || d.mechanism === 'startup-bat' || d.note) {
      console.log(`[autostart] ${d.why}${d.note ? `；${d.note}` : ''}`);
    }
  } catch (err: any) {
    // 自启出任何问题都不该影响服务起来
    console.warn('[autostart] 同步开机启动项失败：', err?.message ?? err);
  }
}
