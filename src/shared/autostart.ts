/**
 * 开机自动启动的判断口径（纯函数，零 import、浏览器安全）。
 *
 * 这台机器上"开机自启"有过两个落点：
 *   - 旧：当前用户「启动」文件夹里的 `WMS-Tray.bat`（普通权限就能写，但它是 cmd 脚本 ——
 *     中文路径按当前代码页解析会拆错，且启动文件夹里留一个双击就跑的 .bat 谁都能改）
 *   - 新：`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Run` 里的 `WMS-Tray` 值
 *     （任务管理器「启动应用」里看得见条目、不经 cmd、没有代码页问题；代价是写它要管理员授权）
 *
 * 装了 Setup.exe 之后，管理员一侧（安装器）和普通权限一侧（托盘、网页、ps1 脚本）
 * 都会碰同一处，"什么时候该清旧脚本、什么状态算失效"就必须只有一份答案。
 * 这个教训在 `scripts/install-autostart.ps1` 的头注释里记着：以前两边各写各的文件名
 * （`WMS-Laptop.bat` vs `WMS-Tray.bat`），卸载脚本报"无需操作"而自启其实还生效。
 *
 * 纯函数不收 fs/path 回调，是因为矩阵要能在 `npm run test:unit` 里逐个跑遍：
 * "启动项存在但指向的文件没了"这类状态在真实机器上不好复现，
 * 而在口径函数上造出来只要一行。磁盘现场由服务侧采集后传进来。
 */

export const RUN_KEY_PATH = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run';
/** Run 键里的值名 —— 托盘 exe 的名字，也是任务管理器「启动应用」里那一行的名称 */
export const RUN_VALUE_NAME = 'WMS-Tray';

/** 本系统管理的那个启动脚本文件名（旧名也一起认，见 LEGACY_BAT_NAME） */
export const CURRENT_BAT_NAME = 'WMS-Tray.bat';
/** 更早的版本用过的文件名，同样归本系统管 */
export const LEGACY_BAT_NAME = 'WMS-Laptop.bat';
export const MANAGED_BAT_NAMES: readonly string[] = [CURRENT_BAT_NAME, LEGACY_BAT_NAME];

export type AutostartMechanism = 'runkey' | 'startup-bat' | null;

/** 服务侧采集到的现场，字段全部是"已经查过的事实"，口径函数自己不做任何 I/O */
export interface AutostartObserved {
  /** Run 键当前的值（已去掉外层引号）；键不存在是 null */
  runKey: string | null;
  /** 启动文件夹里有没有本系统管理的那个 .bat（两个文件名任一） */
  batPresent: boolean;
  /** .bat 里认出来的启动器路径；脚本在但内容认不出是 null */
  batLauncher: string | null;
  /**
   * 新旧两个受管文件名**同时存在**（`WMS-Tray.bat` 与 `WMS-Laptop.bat`）。
   * 这就是重复的旧启动项：登录时两份都会被执行，同一个会话里第二个托盘只会弹
   * "已经在运行了"。它和"键已生效"是两件独立的事，所以单独一个字段，不蹭 `batPresent`。
   */
  legacyDup: boolean;
  /** Run 键指向的文件此刻在不在磁盘上（runKey 为 null 时无意义） */
  runKeyTargetExists: boolean;
  /** batLauncher 指向的文件此刻在不在磁盘上 */
  batTargetExists: boolean;
  /** 这套安装现在正确的启动器（一般是 `<安装目录>\WMS-Tray.exe`） */
  launcher: string;
}

export interface AutostartDecision {
  /** 开机的确会启动点东西 —— 注意与"用户开过自启"不同：指向的文件没了就不算 */
  enabled: boolean;
  mechanism: AutostartMechanism;
  /** 启动项存在但已经指向不存在的文件：这就是"看着开着、开机却没起来"的真因 */
  stale: boolean;
  /** 要不要动 Run 键；只有显式开关（和安装器）才给非 null —— 启动自愈不碰需要管理员的东西 */
  writeKey: 'add' | 'remove' | null;
  /** 要不要清掉启动脚本，null = 不动；理由写在这里，日志与界面都用它 */
  deleteBat: string | null;
  /**
   * 重复的旧启动项要不要清：`WMS-Tray.bat` 与 `WMS-Laptop.bat` 同时存在时，后一份是多余的。
   * 这条**和"哪一份在生效"无关**，所以不蹭 `deleteBat` —— 两份都会在登录时被执行，
   * 同一个会话里第二个托盘只会弹一句"已经在运行了"，那句窗口的来历就在这里。
   * 由两个对外函数统一盖上去（见 decideAutostartAtBoot 上面那段）。
   */
  deleteLegacyDup: boolean;
  /** 一句话结论（不含"旧脚本"那半句，由 note 拼接） */
  why: string;
  /** 还有东西没被接管时的补充说明，没有是 null */
  note: string | null;
}

// ---------------------------------------------------------------- 路径小工具（不用 path 模块，保持浏览器可用）

export function normalizeSlashes(p: string): string {
  return p.replace(/[\\/]+/g, '/').replace(/\/+$/, '');
}

export function dirOf(p: string): string {
  const s = normalizeSlashes(p);
  const i = s.lastIndexOf('/');
  return i <= 0 ? s : s.slice(0, i);
}

/** candidate 是不是在 dir 底下（Windows 路径不区分大小写，尾部分隔符也一并不管） */
export function underDir(candidate: string, dir: string): boolean {
  const c = normalizeSlashes(candidate).toLowerCase();
  const d = normalizeSlashes(dir).toLowerCase();
  return c === d || c.startsWith(`${d}/`);
}

/**
 * 这个启动脚本归不归"这套安装"管：
 * 只有当它引用的启动器在本安装目录下（或者文件已经不在了 = 坏脚本）才算。
 * 指向**别处**的脚本是另一套安装留下的 —— 一台机器上跑着两个副本时（把绿色版解压到别处试一下），
 * 本系统不该抢走人家的自启。这条判断是旧实现里唯一值得原样保留的保守性。
 */
export function batOwnedByThisInstall(o: AutostartObserved): boolean {
  if (!o.batPresent) return false;
  if (o.batLauncher === null) return false; // 内容认不出，不装懂
  return underDir(o.batLauncher, dirOf(o.launcher)) || !o.batTargetExists;
}

/** 从 .bat 正文里认出它引用的启动器（`start "" "x.exe"` / `wscript "x.vbs"` / `call "x.bat"`） */
export function parseBatLauncher(content: string): string | null {
  const m = content.match(/"([^"]+\.(?:exe|vbs|bat))"/i);
  return m ? (m[1] ?? null) : null;
}

/** Run 键值要带引号：安装目录含空格时不带引号会被当成"程序 + 参数" */
export function quoteLauncher(p: string): string {
  return `"${p}"`;
}

export function unquoteLauncher(v: string): string {
  const t = v.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

// ---------------------------------------------------------------- 判断矩阵

function classify(o: AutostartObserved) {
  const keyWorks = o.runKey !== null && o.runKeyTargetExists;
  const keyStale = o.runKey !== null && !o.runKeyTargetExists;
  const batKnown = o.batPresent && o.batLauncher !== null;
  const batWorks = batKnown && o.batTargetExists;
  const batBroken = o.batPresent && !batWorks; // 认不出内容、或认出来了但文件没了
  return { keyWorks, keyStale, batKnown, batWorks, batBroken };
}

/**
 * 对外只认这两个函数。它们 = 核心判断 + 一条**与"哪一份在生效"无关**的收尾
 * （重复的旧启动项必须清一份）。收尾盖在这里而不是写进每个分支，是因为分支会长：
 * 核心函数的返回类型故意不含 `deleteLegacyDup`，所以"以后新加一格却忘了这条"不可能发生。
 */
export function decideAutostartAtBoot(o: AutostartObserved): AutostartDecision {
  return { ...decideBootCore(o), deleteLegacyDup: o.legacyDup };
}

export function decideAutostartToggle(o: AutostartObserved, enable: boolean): AutostartDecision {
  return { ...decideToggleCore(o, enable), deleteLegacyDup: o.legacyDup };
}

/**
 * 服务启动时的自愈：**只清普通权限管得了的东西**（启动文件夹里的 .bat），
 * 绝不试图写注册表 —— 那是需要管理员授权的动作，把它放在开机路径上等于每次开机赌一次 UAC。
 * 所以这里的产物是"事实 + 一句话"，需要补注册表的情况由界面/日志提示人去点一次开关或跑安装器。
 */
function decideBootCore(o: AutostartObserved): Omit<AutostartDecision, 'deleteLegacyDup'> {
  const { keyWorks, keyStale, batWorks, batBroken } = classify(o);
  const owned = batOwnedByThisInstall(o);

  if (keyWorks && o.batPresent) {
    if (owned) {
      return {
        enabled: true,
        mechanism: 'runkey',
        stale: false,
        writeKey: null,
        deleteBat: '注册表启动项已生效，清掉重复的启动脚本（两份都会在登录时拉起托盘，第二个会撞端口）',
        why: `注册表启动项指向 ${o.runKey}`,
        note: null,
      };
    }
    return {
      enabled: true,
      mechanism: 'runkey',
      stale: false,
      writeKey: null,
      deleteBat: null,
      why: `注册表启动项指向 ${o.runKey}`,
      note: `启动文件夹里还有一个引用别处启动器的脚本（${o.batLauncher ?? '内容认不出'}），不是这套安装写的，没有动它`,
    };
  }

  if (keyWorks) {
    // 装好之后的正常状态：只有注册表那一份，没有旧脚本
    return {
      enabled: true,
      mechanism: 'runkey',
      stale: false,
      writeKey: null,
      deleteBat: null,
      why: `注册表启动项指向 ${o.runKey}`,
      note: null,
    };
  }

  if (keyStale) {
    if (batWorks) {
      return {
        enabled: true,
        mechanism: 'startup-bat',
        stale: true,
        writeKey: null,
        deleteBat: null,
        why: `注册表启动项指向的文件不在了（${o.runKey}），开机不会由它启动；旧的启动脚本仍有效，所以现在是脚本在起作用`,
        note: '修正办法：以管理员身份运行一次 scripts\\install-autostart.ps1（或重新跑一次 Setup.exe）',
      };
    }
    return {
      enabled: false,
      mechanism: 'runkey',
      stale: true,
      writeKey: null,
      // 键是坏的，那个坏脚本要么也一起坏着；只有归本系统管才清
      deleteBat: batBroken && owned ? '启动脚本指向的启动器已不存在，清掉（它每次登录都会失败）' : null,
      why: `注册表启动项指向的文件不在了（${o.runKey}），开机不会启动`,
      note: '修正办法：在托盘上重新勾一次「开机自动启动」（会要求管理员授权）',
    };
  }

  if (batWorks) {
    return {
      enabled: true,
      mechanism: 'startup-bat',
      stale: false,
      writeKey: null,
      deleteBat: null,
      why: `仍用旧的登录脚本方式（有效），指向 ${o.batLauncher}`,
      note: '想改成注册表启动项（任务管理器里看得见、没有代码页问题），在托盘上把「开机自动启动」关掉再打开一次即可',
    };
  }

  return {
    enabled: false,
    mechanism: o.batPresent ? 'startup-bat' : null,
    stale: false,
    writeKey: null,
    deleteBat: batBroken && owned ? '启动脚本指向的启动器已不存在，清掉（它每次登录都会失败）' : null,
    why: o.batPresent ? '启动脚本还在，但它引用的启动器已经不存在，等于没开' : '未开启开机自动启动',
    note: null,
  };
}

/**
 * 显式开关（托盘、网页、ps1、安装器都走这一条）。
 *
 * 开：写键 + 把归本系统管的旧脚本清掉。清旧脚本不是顺手打扫 —— 留着就是两份自启，
 * 登录时托盘被拉起两次，第二个撞端口后弹"已经在运行了"，表现成"开机后有个莫名其妙的窗口"。
 * 关：删键 + 同样清旧脚本（旧实现里"只删新文件"就是那种关不掉的自启）。
 */
function decideToggleCore(o: AutostartObserved, enable: boolean): Omit<AutostartDecision, 'deleteLegacyDup'> {
  const { batWorks, batBroken } = classify(o);
  const owned = batOwnedByThisInstall(o);

  if (enable) {
    return {
      enabled: true,
      mechanism: 'runkey',
      stale: false,
      writeKey: 'add',
      deleteBat: o.batPresent && owned ? '已改用注册表启动项，清掉旧的启动脚本（留着会变成两份自启）' : null,
      why: `写入注册表启动项指向 ${o.launcher}`,
      note:
        o.batPresent && !owned
          ? `启动文件夹里还有一个引用别处启动器的脚本（${o.batLauncher ?? '内容认不出'}），不是这套安装写的，没有动它`
          : null,
    };
  }

  const leftBat = o.batPresent && !owned && batWorks;
  return {
    enabled: leftBat,
    mechanism: leftBat ? 'startup-bat' : null,
    stale: false,
    writeKey: 'remove',
    deleteBat: o.batPresent && owned ? '关闭开机自启，一并清掉旧的启动脚本' : null,
    why: leftBat ? '注册表启动项已删除，但另一个副本的启动脚本仍会启动它' : '已删除注册表启动项',
    note: leftBat
      ? `还有一个指向别处的启动脚本没有动（${o.batLauncher}）—— 它不属于这套安装，要关请到那台副本里操作`
      : batBroken && !owned
        ? '启动文件夹里还有一个内容认不出来的脚本，没有动它；若开机后有东西被拉起来，请手工检查启动文件夹'
        : null,
  };
}

/** 界面 detail 的一句话（服务侧只拼一次，不再各写一套措辞） */
export function autostartDetailText(o: AutostartObserved, d: AutostartDecision): string {
  const head = d.mechanism === 'runkey'
    ? d.stale
      ? `启动项存在但已失效：${o.runKey ?? o.batLauncher ?? ''} 这个文件不在了，开机不会启动`
      : `已开启：登录 Windows 后自动启动（右下角托盘图标，不会有窗口）`
    : d.mechanism === 'startup-bat'
      ? d.stale
        ? `已开启（旧的登录脚本方式）：注册表那一份已失效，现在是 ${o.batLauncher ?? '启动脚本'} 在起作用`
        : `已开启（旧的登录脚本方式）：登录后自动执行 ${o.batLauncher ?? '启动脚本'}`
      : '未开启：目前需要手动双击 WMS-Tray.exe 或 start.bat';
  return d.note ? `${head}。注意：${d.note}` : head;
}

// ---------------------------------------------------------------- 命令构造（引号是这里唯一真正的风险，所以留成纯函数）

/** PowerShell 单引号字符串：内部单引号写成两个（这条规则写错的话，含空格路径会拆成两个参数） */
export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** PowerShell 提供器写法（`HKLM:\SOFTWARE\…`）。从 reg 写法推导而不是第二个常量，
 *  否则改一处忘另一处，就是"读的是另一个键"这种最难查的错。 */
export function runKeyPsPath(): string {
  return RUN_KEY_PATH.replace('\\', ':\\');
}

/** 给人看的定位串（界面那格可复制的就是它） */
export function runKeyDisplayPath(): string {
  return `${RUN_KEY_PATH}\\${RUN_VALUE_NAME}`;
}

/**
 * 读键的脚本。两个坑都是这一条：
 *   - 属性名带连字符（`WMS-Tray`）时，PowerShell 里 `$o.WMS-Tray` 会被 lex 成"减去 Tray"，
 *     整段脚本连解析都过不去。用 `GetValue($n, $null, …)` 按名字取值，名字是字符串参数，
 *     值名里有什么字符都不影响语法；键不存在时它返回 null，不抛错、也不往错误流写东西。
 *   - 值用 base64 回传而不是直接打印：PowerShell 往管道写东西用的是控制台代码页
 *     （中文系统是 cp936），Node 按 UTF-8 解就是乱码 —— 而乱码会被判成"指向的文件不存在"，
 *     也就是**安装目录带中文时，自启显示成失效**。base64 全是 ASCII，任何代码页都无损。
 *   - `DoNotExpandEnvironmentNames`：万一有人手工把值改成 `%USERPROFILE%\…`，
 *     照原样读回来才能报"这个文件不在了"，而不是悄悄把它展开成一个能存在的路径。
 */
export function psReadKeyScript(): string {
  return (
    `$v = $null; ` +
    `try { $v = (Get-Item -LiteralPath ${psQuote(runKeyPsPath())}).GetValue(${psQuote(RUN_VALUE_NAME)}, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } catch { $v = $null }; ` +
    `if ($null -eq $v -or [string]$v -eq '') { 'ABSENT' } ` +
    `else { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$v)) }`
  );
}

export function psWriteKeyScript(quotedValue: string): string {
  return (
    `Set-ItemProperty -LiteralPath ${psQuote(runKeyPsPath())} -Name ${psQuote(RUN_VALUE_NAME)} ` +
    `-Value ${psQuote(quotedValue)} -Type String -Force`
  );
}

export function psRemoveKeyScript(): string {
  return (
    `try { Remove-ItemProperty -LiteralPath ${psQuote(runKeyPsPath())} -Name ${psQuote(RUN_VALUE_NAME)} ` +
    `-ErrorAction Stop } catch { }; 'DONE'`
  );
}

/**
 * 把一段脚本的 argv 换成"提权跑它"（`-Verb RunAs` = 弹一次 UAC）。
 * 传进来的参数已经编好（`-EncodedCommand` 那份是 base64），所以这里只管引号：
 * 正文不进 argv，"cmd 按代码页拆参数"这一整类问题（含中文路径、含内嵌引号）在这里都不存在。
 */
export function elevateArgs(innerArgs: readonly string[]): string[] {
  const list = innerArgs.map((a) => psQuote(a)).join(',');
  return ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath 'powershell.exe' -ArgumentList ${list} -Verb RunAs -WindowStyle Hidden; 'SOUGHT'`];
}

