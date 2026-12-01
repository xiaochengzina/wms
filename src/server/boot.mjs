/**
 * 服务的唯一入口：先确认 Node 版本够，再加载服务端。
 *
 * 为什么需要单独这一个文件：服务端直接跑 `.ts`，靠的是 Node 22.18+ 自带的类型剥离。
 * 版本不够时报的东西对使用者毫无意义 —— 实测在一台 apt 装了 Node 20.19 的机器上：
 *
 *   TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts" for /opt/wms/src/server/index.ts
 *
 * 然后 systemd 每 3 秒拉一次、每次都同样崩，`NRestarts` 一会儿就上到几十，
 * 屏幕上留下的还是那句"未知文件扩展名"。检查必须放在 `.mjs` 里：
 * 放在 `.ts` 里会跟业务代码一起炸，永远轮不到它说话。
 */
import fs from 'node:fs';
import path from 'node:path';

const MIN_MAJOR = 22;
const MIN_MINOR = 18;

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < MIN_MAJOR || (major === MIN_MAJOR && minor < MIN_MINOR)) {
  console.error(
    [
      '',
      `✗ 需要 Node.js ${MIN_MAJOR}.${MIN_MINOR} 或更高，当前是 v${process.versions.node}。`,
      '  本系统服务端直接运行 TypeScript，用的是 Node 自带的类型剥离；版本低于',
      `  ${MIN_MAJOR}.${MIN_MINOR} 不认识 .ts 文件，服务会立刻退出（不是程序坏了）。`,
      '',
      '  Linux 上装 Node 22（apt 里的版本通常不够）：',
      '    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -',
      '    sudo apt-get install -y nodejs',
      '  或者用官方二进制包（离线机友好）：',
      '    wget https://nodejs.org/dist/v22-latest/node-v22-latest-linux-x64.tar.xz',
      '    sudo tar -xJf node-v22-latest-linux-x64.tar.xz -C /usr/local --strip-components=1',
      '  装完确认：node -v  必须显示 v22.18 及以上。',
      '',
      '  （Windows 绿色包不用管：包里 runtime\\node.exe 自带运行时。）',
      '',
    ].join('\n'),
  );
  process.exit(1);
}

// 先装进程级兜底，再加载业务代码。
// 顺序是有意的：Node ≥15 会把未处理的 Promise 拒绝**直接终止进程**（实测 v24），
// 而 Windows 部署上没有人会替我们把进程带回来 —— 兜底装在 import 业务代码之前，
// 才能接住"加载阶段就抛错"这一类；装在之后，那种情况连一句人话都留不下。
const { installCrashHandlers } = await import('./services/relaunch.ts');
installCrashHandlers();

/**
 * 首次运行：把空库模板落成正式库。
 *
 * 发布包里**不再放 `data/wms.db`**（2026-12-01 Linux 实测：整包带着它，用户照《安装说明》
 * "解压新版本覆盖"字面做，现场库就被静默换成空库 —— 服务照样正常起来，一声不响；
 * Windows 的 Setup.exe 一直有 `onlyifdoesntexist` 兜着，绿色包和 Linux 包没有）。
 * 不在任何产物里放这个文件，覆盖就无从伤害；代价是首启要自己把库建出来。
 * 只动"库不存在 **且** 同目录有模板"那一种情况，所以自检的临时实例（库由迁移现建）不会被碰。
 */
const { config } = await import('./env.ts');
const templateFile = path.join(path.dirname(config.dbFile), 'wms-template.db');
if (!fs.existsSync(config.dbFile) && fs.existsSync(templateFile)) {
  fs.copyFileSync(templateFile, config.dbFile);
  console.log(`· 首次运行：已从空库模板建出 ${config.dbFile}`);
}

// 交给真正的服务端入口
await import('./index.ts');
