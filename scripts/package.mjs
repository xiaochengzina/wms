/**
 * 打包发布。
 *
 * 生成 release/wms-<版本>/ 目录和同名 zip：
 *   - 含源码、prisma、scripts、已构建的 dist（前端）
 *   - 不含 node_modules / data / backups / .env（这些跟机器相关）
 *   - 附一份「安装说明.txt」
 *
 * 用法：
 *   node scripts/package.mjs              小包（约 2MB），到目标机器再 npm install
 *   node scripts/package.mjs --with-deps  连 node_modules 一起打（约 150MB），目标机器可离线
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const WITH_DEPS = process.argv.includes('--with-deps');

const RELEASE_DIR = path.join(ROOT, 'release');
const STAGE = path.join(RELEASE_DIR, `wms-${VERSION}`);
const ZIP = path.join(RELEASE_DIR, `wms-${VERSION}.zip`);

/** 要打进包里的东西 */
const INCLUDE = [
  'src',
  'web',
  'prisma',
  'scripts',
  'docs',
  'dist',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'start.bat',
  '.env.example',
  'README.md',
];

const SKIP_INSIDE = new Set(['node_modules', '.git', 'data', 'backups', '.artifacts', 'release', '.env']);

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (SKIP_INSIDE.has(name)) continue;
      copyRecursive(path.join(src, name), path.join(dest, name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(p);
    else total += fs.statSync(p).size;
  }
  return total;
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// ---------------------------------------------------------------- 准备
console.log(`\n打包 v${VERSION}${WITH_DEPS ? '（含依赖）' : '（不含依赖）'}\n`);

if (!fs.existsSync(path.join(ROOT, 'dist', 'web', 'index.html'))) {
  console.error('dist/web 不存在，先跑 npm run build');
  process.exit(1);
}

fs.rmSync(STAGE, { recursive: true, force: true });
if (fs.existsSync(ZIP)) fs.rmSync(ZIP, { force: true });
fs.mkdirSync(STAGE, { recursive: true });

for (const item of INCLUDE) {
  const src = path.join(ROOT, item);
  if (!fs.existsSync(src)) {
    console.warn(`  跳过（不存在）：${item}`);
    continue;
  }
  copyRecursive(src, path.join(STAGE, item));
}

if (WITH_DEPS) {
  console.log('  复制 node_modules（较慢）…');
  copyRecursive(path.join(ROOT, 'node_modules'), path.join(STAGE, 'node_modules'));
}

// ---------------------------------------------------------------- 安装说明
const readme = `笔记本电脑仓库管理系统  v${VERSION}
${'='.repeat(40)}

【一、准备】
  需要 Node.js 20.11 或更高版本（推荐 22 / 24）。
  检查：命令行执行 node -v
  没有的话去 https://nodejs.org 下载 LTS 版安装。

${WITH_DEPS ? '  本包已包含 node_modules，可以离线运行。\n' : '  本包不含 node_modules，第一次启动前需要联网装一次依赖。\n'}

【二、安装】
  把整个文件夹放到比如 D:\\WMS，然后在文件夹里打开命令行：

${WITH_DEPS ? '    npm run setup' : '    npm install\n    npm run build\n    npm run setup'}

  npm run setup 会建数据库、建管理员账号（admin / 123456）。

  如果复制的是 .env.example，先复制成 .env（默认配置就能用，不用改）。

【三、启动】
  双击 start.bat
  窗口里会显示访问地址，例如：
    本机访问   http://localhost
    局域网访问 http://192.168.x.x
  手机扫码头：https://192.168.x.x（首次提示证书不受信任，点「继续访问」）

  浏览器打开上面的地址即可，登录 admin / 123456，登录后马上改密码。

【四、让局域网其它电脑/手机能访问】
  用管理员 PowerShell 运行：scripts\\open-firewall.ps1
  （会放行 80 和 443 端口）

【五、日常运维】
  - 开机自启：网页「系统设置 → 开机自动启动」点一下
  - 自动备份：网页「系统设置」里默认已开启（每天一次，保留 30 份）
  - 备份文件在 backups\\ 目录，可以下载或复制到别的盘
  - 恢复：停服务 → 把备份文件复制成 data\\wms.db（删掉 wms.db-wal / wms.db-shm）→ 启动

【六、升级】
  1. 先备份（系统设置里点「立即备份」）
  2. 停掉服务，保留 data\\ 和 backups\\ 两个目录
  3. 用新版本的其它文件覆盖（别覆盖 data 和 backups）
  4. npm install（如果依赖有变化）→ npm run build → 启动

【七、端口改了】
  改 .env 里的 PORT（默认 80）。改完记得防火墙也要放行对应端口。

版本：v${VERSION}
`;
fs.writeFileSync(path.join(STAGE, '安装说明.txt'), readme, 'utf8');

// ---------------------------------------------------------------- 压缩
console.log('  压缩中…');
const stageSize = dirSize(STAGE);
execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    // 压缩整个文件夹（而不是里面的内容），解压后就是 wms-<版本>/ 一层目录
    `Compress-Archive -Path '${STAGE}' -DestinationPath '${ZIP}' -CompressionLevel Optimal -Force`,
  ],
  { stdio: 'inherit' },
);

const zipSize = fs.statSync(ZIP).size;
console.log('');
console.log(`  目录   ${path.relative(ROOT, STAGE)}  （${mb(stageSize)}）`);
console.log(`  压缩包 ${path.relative(ROOT, ZIP)}  （${mb(zipSize)}）`);
console.log('');
console.log(`  含：${INCLUDE.join('、')}${WITH_DEPS ? '、node_modules' : ''}`);
console.log(`  不含：data、backups、.env${WITH_DEPS ? '' : '、node_modules'}`);
console.log('');
