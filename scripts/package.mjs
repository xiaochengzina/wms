/**
 * 打包发布 —— 固定**两个产物**：
 *
 *   node scripts/package.mjs              两个平台都打（发版就是这条）
 *   node scripts/package.mjs --win        只打 Windows（出 Setup.exe）
 *   node scripts/package.mjs --linux      只打 Linux 服务器包（目标机器自己装了 Node）
 *
 * 产物就两个：`wms-<版本>-linux.tar.gz` 与 `wms-<版本>-setup.exe`。
 * Windows 这一侧**不再压绿色 zip**（2026-12-01 定）：staging 目录照旧要建 —— 它就是
 * Setup.exe 的源（镜像 = staging 去掉 `data/backups/logs`），删的只是"再压一份 98.6MB 的
 * 解压版让运维手工摆"这条路径。少一条路就少一次"这次到底发哪几个文件"的重新想。
 *
 * 以前每个平台还会在整包之外多出一个**薄升级包**（几 MB、不带 node_modules，给已装好的机器
 * 在网页里换文件用），2026-12-01 随「小包升级」功能一起移除：覆盖安装不动 `data/`、
 * 备份恢复能兜住现场，而更新本来就不是常做的事 —— 不值得为省一次重装，
 * 保留一条"换掉正在运行的程序文件"的路径。发版清单因此从五个文件变三个，
 * 同一天的第二笔又把 Windows 的解压版去掉，于是变成现在这两个。
 *
 * 以前有三种打包模式（小包 / 含依赖 / 绿色版）。实际只会用到两个，而多出来那条路让
 * "这次该发哪些文件"变成每次都要重新想一遍的问题，所以收成固定产物。
 *
 * 两个包共同的三件事：
 *   1. 精简 node_modules：删掉纯前端和开发用的包（antd、react、typescript、vite、prisma CLI…），
 *      只留服务端运行时 import 得到的东西
 *   2. 内置一份已建好表、建好管理员账号的**空库模板**（SQLite 文件跨平台，两个包共用同一套建库代码）。
 *      2026-12-01 起包里**不再带 data/wms.db**：带着它，用户照《安装说明》"解压覆盖"字面做
 *      就会把现场库换成空库（Linux 实测：库 md5 变了、服务照常起、日志零告警）。首启由 boot.mjs 建库。
 *   3. **压缩完核对条目数 == 目录文件数** —— 漏文件不会报错，只会在实机上撞到"某个文件不存在"
 *
 * 还有第四件同样是 2026-12-01 加的：**包外不发开发期文件**（见 RUNTIME_INCLUDE 与 trimToRuntime()）。
 * 客户拿到手的就是能跑的那一份 —— 以前带 docs/、web/ 源码、README、AGENTS、DESIGN、CHANGELOG，
 * 加上整份 scripts/（64 个文件里 54 个是门禁自检），既用不上，又把内部缺陷清单、
 * 未加固项和已销毁云机的公网 IP 一起发了出去。
 *
 * Windows 这一侧另外把当前正在跑的 node.exe 复制进 runtime\，做到零安装。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { webIsStale } from './lib/instance.mjs';
import { listFiles, stripJsComments, scriptRefs, npmRunRefs, relativeScriptDeps } from './lib/package-refs.mjs';
import { clientSchemaFreshness, describeClientFreshness } from '../src/server/lib/client-fresh.ts';

const ROOT = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;

const KNOWN_FLAGS = ['--win', '--linux', '--help'];
// 未知参数以前是**静默忽略**的：`node scripts/package.mjs --hepl` 或者打错一个 flag，
// 不会报任何问题，而是闷头把两个包都打一遍（robocopy + tar，几分钟，还覆盖 release/）。
// 发版脚本的默认行为不该是"看不懂的参数就当没看见"。
const unknown = process.argv.slice(2).filter((a) => !KNOWN_FLAGS.includes(a));
if (unknown.length) {
  console.error(`✗ 不认识的参数：${unknown.join(' ')}`);
  console.error('  可用：（无参数=两个平台都打）--win 只出 Windows 的 Setup.exe，--linux 只打 Linux 服务器包');
  process.exit(1);
}
if (process.argv.includes('--help')) {
  console.log(
    [
      '用法：node scripts/package.mjs [--win|--linux]',
      '',
      '  （无参数）  两个产物：wms-<版本>-linux.tar.gz + wms-<版本>-setup.exe',
      '  --win       只出 Windows 安装程序（内置 Node 运行时；staging 目录是它的源，照旧会建）',
      '  --linux     只打 Linux（目标机器自己装了 Node ≥ 22.18）',
      '',
      'Windows 不再有解压版：2026-12-01 定为发版只出两个文件。真要一份免管理员的目录树，',
      '出包后 release\\wms-<版本>-win 那份 staging 就在盘上，自己压一个即可（它不是发版产物）。',
      '',
      '打包机需要：Git Bash 的 GNU tar、能访问 npm registry、以及跑过 npm run prisma -- generate',
      '（binaryTargets 里要有 Linux 目标，见 prisma/schema.prisma 的注释）。',
      '打包末尾会自动跑 scripts/package-check.mjs，核对不过就不产出文件。',
    ].join('\n'),
  );
  process.exit(0);
}

const TARGETS = process.argv.includes('--win')
  ? ['win']
  : process.argv.includes('--linux')
    ? ['linux']
    : ['win', 'linux'];

/**
 * 产物目录。默认 `release/`。
 *
 * `WMS_RELEASE_DIR` 是给"改完打包脚本想真跑一遍看看"用的：直接跑 `npm run release` 会把
 * `release/wms-<当前版本>-*` 覆盖掉，而**当前版本的产物 sha256 已经记在 CHANGELOG 里**——
 * 内容变了、版本没变，那份记录就对不上磁盘了。指到临时目录就能既验打包、又不碰已发出去的那份。
 * 三处（本脚本、package-installer.mjs、installer-check.mjs）读同一个变量，否则
 * 一次临时打包会把 Setup.exe 与镜像写回 release/，等于白躲。
 */
const RELEASE_DIR = process.env.WMS_RELEASE_DIR ? path.resolve(process.env.WMS_RELEASE_DIR) : path.join(ROOT, 'release');
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/**
 * 两个包都带的东西 —— **只有跑起来需要的**。
 *
 * 2026-12-01 定：包是发给客户的，而客户不懂技术。以前这里还带 `docs/`、`web/`、
 * `README.md`、`AGENTS.md`、`DESIGN.md`、`CHANGELOG.md`、`package-lock.json`、`tsconfig.json`、
 * `vite.config.ts`（合计约 180 个文件 / 3.9MB），在装机目录里全是打不开也用不上的东西。
 * 理由不是体积（那只占整包的 1.8%），是这三条：
 *   · `AGENTS.md` 第六节写着"默认口令 admin/123456、防爆破计数器重启清零、TLS 私钥没收紧"——
 *     那是我们内部的取舍表，不该随包发出去；
 *   · `docs/审查发现.md`（299KB）是一份完整缺陷清单；
 *   · 包里的 `CHANGELOG.md` 有已销毁云机的公网 IP（实测 4 处）——内部工程史本来就不该外发。
 * 这些都留在仓库里（`docs/` 与根目录那几份 md 一个不少），需要时从仓库取，不再随包走。
 * 原来那条"接手部署的人（或 AI 助手）先看这三份才知道边界"的理由仍然成立，
 * 但承担它的位置变成了仓库 —— 随包的边界说明收在 `安装说明.txt` 一份里。
 *
 * `scripts` 带哪几个文件不在这里写：由下面 `scriptsClosure()` 从包内实际引用算出来。
 */
const RUNTIME_INCLUDE = ['src', 'prisma', 'scripts', 'dist', 'package.json', '.env.example'];

/** 只属于 Windows 包的入口 */
const WINDOWS_ONLY = ['WMS-Tray.exe'];

const SKIP_INSIDE = new Set(['node_modules', '.git', 'data', 'backups', '.artifacts', 'release', '.env']);
/** Linux 包里不放的扩展名 —— 留着只会让人以为能在服务器上跑 */
const LINUX_SKIP_EXT = new Set(['.ps1', '.bat', '.cmd', '.cs', '.exe']);

/**
 * 可以删掉的包：全部是前端（已经打进 dist）或开发期工具，服务端运行时不 import。
 *
 * 服务端运行时实际只 import 这 7 个（`grep` 过 `src/server` + `src/shared`）：
 * fastify、@fastify/cookie、@fastify/static、@prisma/client、zod、selfsigned、write-excel-file。
 * 它们现在也确实都在 `package.json` 的 `dependencies` 里 —— 以前前端那 9 个包被错放在
 * `dependencies`，才需要下面这份手工清单去把它们捞回来；分类修正后这份清单剩下的作用是
 * "删掉那些**运行时用得到但发布包用不到**的开发期包"（比如 prisma CLI 只在跑迁移时才需要）。
 * 下面那条 assert 保证：`dependencies` 里的任何一个都不许出现在这份清单里。
 */
const PRUNE = [
  'antd', '@ant-design', '@rc-component', 'effect', 'react', 'react-dom', 'react-router-dom', 'scheduler',
  '@tanstack', '@zxing', 'jsbarcode',
  'typescript', 'playwright-core', 'vite', '@vitejs', '@types', 'concurrently',
  'prisma', '@prisma/engines', '.cache',
  // 服务端不再需要转译器：Node 22.18+ 自己会把 .ts 里的类型剥掉。esbuild（连同那个按平台分目录
  // 的原生二进制）只是 vite 的开发期依赖，绝不该进发布包 —— 它原本是 Linux 包里最容易静默
  // 出问题的一块：要额外从 registry 取一份、要处理可执行位、要断言它在不在。现在由
  // package-check 直接断言"包里不许有 esbuild"。
  'esbuild', '@esbuild',
];

/**
 * 生产依赖树的顶层目录名（`npm ls --omit=dev`）。
 *
 * 为什么不只靠上面那份手写 PRUNE：2026-12-21 实测发布包里仍有 `eslint`、`@eslint`、
 * `@eslint-community`、`@typescript-eslint`、`eslint-scope`、`eslint-visitor-keys`
 * 共约 13.5MB —— 清单不会跟着 `package.json` 变，而《安装说明》写着"已删掉开发用的包"，
 * 那句话当时是假的。所以**以依赖树为准裁剪**，PRUNE 退化成"额外必须删掉的名单 + 一条核对"。
 *
 * 删多了不会静默：`package-check` 第 4 项会拿包里的 node_modules 去解析服务端每一个裸 import，
 * 少一个包当场红。
 */
function productionTopLevel() {
  let out; // 不给初值：try 里一定会赋值，失败分支再从 err.stdout 兜
  try {
    // 用 execSync 而不是 execFileSync：Windows 上 npm 是 `npm.cmd`，
    // Node 20+ 不经 shell 直接 spawn .cmd 会 EINVAL（那个 PATH 解析漏洞的修复），
    // 而命令串是常量、没有任何外部输入拼进来
    out = execSync('npm ls --omit=dev --parseable --all', {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    // npm ls 在有 peer 警告时也会用非零码退出，所以先看有没有拿到路径，拿不到才算失败
    out = String(err.stdout ?? '');
  }
  const NL = String.fromCharCode(10);
  const BS = String.fromCharCode(92);
  const names = new Set();
  for (const line of out.split(NL)) {
    const parts = line.trim().split(BS).join('/').split('/');
    const at = parts.lastIndexOf('node_modules');
    if (at < 0 || at === parts.length - 1) continue;
    const first = parts[at + 1];
    names.add(first.startsWith('@') ? `${first}/${parts[at + 2] ?? ''}` : first);
  }
  const deps = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies ?? {});
  const missing = deps.filter((d) => !names.has(d));
  if (names.size < deps.length || missing.length) {
    throw new Error(`npm ls --omit=dev 只给出 ${names.size} 个包，拿不到完整生产依赖树`
      + `（缺 ${missing.join('、') || '无'}）—— 宁可让打包失败，也不能凭残缺结果裁剪：`
      + '删错一个包的表现是"装到客户机器上第一次请求才 500（Cannot find module）"');
  }
  return names;
}

// PRUNE 与 dependencies 不能互相打脸：把某个运行时真正要用的包写进 PRUNE，
// 表现是"打包成功、装到服务器上第一次请求才 500（Cannot find module）"——
// 那是最难查的一类现场，因为它只在**另一台机器**上发生。
{
  const deps = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies ?? {});
  const scoped = (n) => (n.startsWith('@') ? n.split('/')[0] : n);
  const conflict = deps.filter((d) => PRUNE.includes(d) || PRUNE.includes(scoped(d)));
  if (conflict.length) {
    console.error(`✗ PRUNE 里删掉了 dependencies 中的包：${conflict.join('、')}`);
    console.error('  这会让发布包在目标机器上第一次 import 时才崩。要么它不该在 dependencies，要么不该在 PRUNE。');
    process.exit(1);
  }
}

/** `tar` 必须是 GNU tar：Windows 自带的同名程序是 bsdtar，在这套依赖上会段错误并静默少文件。 */
function gnuTar() {
  let flavor = '';
  try {
    flavor = execFileSync('tar', ['--version'], { encoding: 'utf8' }).split('\n')[0];
  } catch {
    console.error('✗ 需要 tar 命令（Git Bash / WSL / Linux 自带），这台机器上没找到');
    process.exit(1);
  }
  if (!/GNU tar/.test(flavor)) {
    console.error(`✗ 这里的 tar 是 ${flavor || '未知版本'}，不是 GNU tar。`);
    console.error('   bsdtar 打这套依赖会段错误、静默少文件 —— 请从 Git Bash 里跑打包。');
    process.exit(1);
  }
  return 'tar';
}

function copyRecursive(src, dest, linux) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (SKIP_INSIDE.has(name)) continue;
      if (linux && LINUX_SKIP_EXT.has(path.extname(name).toLowerCase())) continue;
      copyRecursive(path.join(src, name), path.join(dest, name), linux);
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

const countFiles = (dir) =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).length;

/** 脚本里写 \r\n 的 shell 文件在 Linux 上会以 `bash\r: command not found` 收场 */
function writeSh(file, lines) {
  const text = lines.join('\n') + '\n';
  if (text.includes('\r')) {
    console.error(`✗ ${path.basename(file)} 里混进了 \\r，Linux 上跑不了`);
    process.exit(1);
  }
  fs.writeFileSync(file, text, 'utf8');
}

// ---------------------------------------------------------------- 把包收成"只有运行时用得上的东西"
//（引用怎么读出来的那份口径在 scripts/lib/package-refs.mjs，出包核对走同一份）

/**
 * 从**包内的实际引用**算出 `scripts/` 要留哪几个文件，然后删掉其余的。
 *
 * 为什么不写死一份清单：`scripts/restart-after.mjs` 是 `src/server/services/relaunch.ts`
 * 在运行时 spawn 的（恢复数据库之后重新拉起服务），入口既不在启动脚本里也不在《安装说明》里。
 * 手写清单最容易漏的就是这种，而漏掉的表现是"恢复完数据服务起不来""崩了不自愈"——
 * 只在客户现场看得见。所以种子从包里扫，再顺着相对 import 做传递闭包。
 * 反向的兜底在 `scripts/package-check.mjs`：它独立再扫一遍"包内文本点名的脚本在不在包里"，
 * 所以这份算法写错（漏收）会当场红，而不是静默发出去。
 */
function trimToRuntime(stage, linux) {
  const npmScripts = JSON.parse(fs.readFileSync(path.join(stage, 'package.json'), 'utf8')).scripts ?? {};
  const seeds = new Set();
  const scriptsDir = path.join(stage, 'scripts');

  for (const rel of listFiles(path.join(stage, 'src'))) {
    const body = stripJsComments(fs.readFileSync(path.join(stage, 'src', rel), 'utf8'));
    for (const f of scriptRefs(body)) seeds.add(f);
    // `src/server/services/schema-check.ts` 启动横幅那句"老库先跑 npm run db:baseline"是给
    // 现场看的指路，不是注释：不翻成文件，Windows 包就会少 `baseline-migrations.ts`，
    // 而那句提示恰好出现在"结构落后、必须动手"的那一刻
    for (const f of npmRunRefs(body, npmScripts)) seeds.add(f);
  }
  // 真正会被执行的壳 + 给客户看的说明（说明里的指路也算引用：脚本删了它就是死指路）
  for (const rel of [
    '安装说明.txt', 'start.sh', 'start.bat',
    '更新数据库结构.sh', '更新数据库结构.bat', '重置数据.sh', '重置数据.bat',
  ]) {
    const abs = path.join(stage, rel);
    if (!fs.existsSync(abs)) continue;
    const raw = fs.readFileSync(abs, 'utf8');
    for (const f of scriptRefs(raw)) seeds.add(f);
    for (const f of npmRunRefs(raw, npmScripts)) seeds.add(f);
  }
  // Windows 一侧还要从**仓库**里取两份种子：`installer/wms.iss`（防火墙那步与"停止服务"快捷方式）
  // 和托盘源码 `scripts/WMS-Tray.cs`（右键菜单里的自启开关）。它们在包里分别是 .iss（不发）和
  // 编译好的 exe（二进制，扫不动文本），但确实是 autostart-cli.mjs / open-firewall.ps1 的调用方。
  if (!linux) {
    for (const abs of [path.join(ROOT, 'installer', 'wms.iss'), path.join(ROOT, 'scripts', 'WMS-Tray.cs')]) {
      if (!fs.existsSync(abs)) continue;
      // .iss 的 `;` 注释里写着"编译由 scripts/package-installer.mjs 做"——那是给打包机看的说明，
      // 不剥就会把打包脚本本身收进客户的包（第一次跑就是这么红的，被 package-check 那条拦住）
      const raw = abs.endsWith('.iss')
        ? fs.readFileSync(abs, 'utf8').split(/\r?\n/).filter((l) => !/^\s*;/.test(l)).join('\n')
        : fs.readFileSync(abs, 'utf8');
      for (const f of scriptRefs(raw)) seeds.add(f);
    }
    /**
     * 成对收：`install-autostart.ps1` 由 `src/shared/autostart.ts` 的失效提示点名（界面上直接
     * 显示给客户看的那句话），而"取消自启"是它的另一半，README 里两条写在一起。
     * 只发一半的表现：现场打电话说"右键跑 uninstall-autostart.ps1"，那个文件不在包里。
     */
    if (seeds.has('install-autostart.ps1')) seeds.add('uninstall-autostart.ps1');
  }

  const keep = new Set();
  const queue = [...seeds];
  while (queue.length) {
    const name = queue.pop();
    if (keep.has(name)) continue;
    const abs = path.join(scriptsDir, name);
    if (!fs.existsSync(abs)) continue; // 注释/文案提到的包外文件，或本就被 LINUX_SKIP_EXT 掉的 .ps1
    keep.add(name);
    const body = stripJsComments(fs.readFileSync(abs, 'utf8'));
    // 留下的脚本自己也可能点名别的脚本（`sync-schema.mjs` 的拒绝文案里就写着"先跑 npm run db:baseline"），
    // 这一条与出包核对用的是同一份读法，两边口径必须一样，否则一边收一边判红
    for (const f of scriptRefs(body)) queue.push(f);
    for (const f of npmRunRefs(body, npmScripts)) queue.push(f);
    for (const dep of relativeScriptDeps(body)) queue.push(dep);
  }

  let dropped = 0;
  for (const rel of listFiles(scriptsDir)) {
    if (keep.has(rel)) continue;
    fs.rmSync(path.join(scriptsDir, rel), { force: true });
    dropped++;
  }
  for (const e of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
    const sub = path.join(scriptsDir, e.name);
    if (e.isDirectory() && listFiles(sub).length === 0) fs.rmSync(sub, { recursive: true, force: true });
  }

  /**
   * `prisma/` 只留结构定义与迁移记录：`seed.ts` / `clear.ts` 是造数和开发期的事，
   * 出厂那份库由 `data/wms-template.db` 承担（打包机上正是跑 seed 建出它的）。
   */
  let prismaDropped = 0;
  const prismaDir = path.join(stage, 'prisma');
  for (const rel of listFiles(prismaDir)) {
    if (rel === 'schema.prisma' || rel.startsWith('migrations/')) continue;
    fs.rmSync(path.join(prismaDir, rel), { force: true });
    prismaDropped++;
  }
  for (const e of fs.readdirSync(prismaDir, { withFileTypes: true })) {
    const sub = path.join(prismaDir, e.name);
    if (e.isDirectory() && e.name !== 'migrations' && listFiles(sub).length === 0) fs.rmSync(sub, { recursive: true, force: true });
  }

  console.log(`  scripts/ 按运行时引用收口：留 ${keep.size} 个、删 ${dropped} 个；prisma/ 删 ${prismaDropped} 个造数脚本`);
  console.log(`    留下的脚本：${[...keep].sort().join('、')}`);
  return keep;
}

// ---------------------------------------------------------------- 准备一个干净的数据库
function buildDatabase(targetFile) {
  const tmp = path.join(RELEASE_DIR, '.tmp-db');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const url = `file:${path.join(tmp, 'wms.db').replace(/\\/g, '/')}`;
  // DATABASE_URL 给 prisma CLI 用；WMS_DB_FILE 给 seed.ts 用（它会经过 env.ts，那里以 WMS_DB_FILE 为准）
  const env = { ...process.env, DATABASE_URL: url, WMS_DB_FILE: path.join(tmp, 'wms.db') };

  // 三处都刻意不走 `npx`：npx 在本地解析不到时会**联网去装一个包**。
  // 以前这里是 `npx prisma db push` + `npx tsx prisma/seed.ts` —— 后者尤其离谱：
  // tsx 早从依赖里删掉了（`AGENTS.md` 底线 8），能跑通只是因为打包机的 `npm-cache/_npx` 里
  // 还留着上一次下载的东西。换一台干净的离线机器打包，发版就在第一步断掉，
  // 而且报的是"下载失败"，看不出和发版有任何关系。
  const prismaBin = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  const runNode = (args) => execFileSync(process.execPath, args, { cwd: ROOT, env, stdio: 'pipe' });

  console.log('  建表（走迁移，让内置库带上迁移历史）…');
  // 以前用 `db push --skip-generate`：建出来的库**没有 `_prisma_migrations`**（实测内置库里
  // 命中 0 次，而开发库有 2 次）。于是从包安装的实例第一次补 `db:migrate` 就会去重跑
  // `20261126000000_init` 撞 `table already exists`，而补救用的 `db:baseline` 是开发机脚本、
  // 《安装说明》从未提过。用 `migrate deploy` 建库，这件事从根上不存在。
  runNode([prismaBin, 'migrate', 'deploy']);
  console.log('  初始化管理员账号…');
  // 服务端改用 Node 原生类型剥离直接跑 .ts，seed 也一样：裸 node 就可以
  runNode([path.join(ROOT, 'prisma', 'seed.ts')]);

  // **自证**：不只要"建出来了"，还要确认那套迁移历史是真的可用 ——
  // 否则发出去的包带着一个"看着有历史、实际对不上"的库，比没有历史更难查。
  const status = runNode([prismaBin, 'migrate', 'status']).toString();
  if (!/up to date/i.test(status)) {
    console.error('✗ 内置库的迁移状态不是 "up to date"，这个包发出去后 db:migrate 会撞车：');
    console.error(status.split('\n').slice(0, 12).join('\n'));
    process.exit(1);
  }
  const counted = (status.match(/(\d+) migrations? found/i) ?? [])[1] ?? '?';
  console.log(`  迁移历史已写入并核对通过（${counted} 条）`);

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.copyFileSync(path.join(tmp, 'wms.db'), targetFile);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 依赖
function copyNodeModules(dest, linux) {
  console.log('  复制依赖（约 1 分钟）…');
  try {
    // robocopy 比 fs 递归快一个数量级（打包机是 Windows；Linux 包也是在这台机器上产的）
    execFileSync(
      'robocopy',
      [path.join(ROOT, 'node_modules'), dest, '/E', '/MT:8', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS', '/NP'],
      { stdio: 'ignore' },
    );
  } catch (err) {
    // robocopy 用 0~7 表示成功（1=有文件被复制），8 以上才是真失败
    if ((err.status ?? 99) > 7) throw err;
  }
  console.log('  精简依赖（删掉纯前端和开发用的包）…');
  for (const name of PRUNE) {
    const p = path.join(dest, name);
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
  }
  // 再按**生产依赖树**裁一遍。PRUNE 是人写的，一定会落后于 `package.json`
  // （eslint 一族就是这么漏进 0.2.0 的两个包的）；依赖树是 npm 自己算的，不会落后。
  const keep = productionTopLevel();
  for (const extra of ['.prisma', '.bin', '.package-lock.json', '.cache']) keep.add(extra);
  let prunedByTree = 0;
  for (const entry of fs.readdirSync(dest)) {
    if (entry.startsWith('.')) continue;
    if (entry.startsWith('@')) {
      // scope 目录：整组都不在生产树里就直接删；在就逐个子包判。
      // **保留集里存的是 `@fastify/cookie` 这种全名**，裸 scope 名永远不在里面 ——
      // 拿 `keep.has(entry)` 判会把 `@fastify`、`@prisma` 整个目录删光（2026-12-22 就这么打出过
      // 一份"打包成功、装到现场第一次 import 才崩"的包）。判的是"有没有任何一个子包要留"。
      const anyKept = [...keep].some((n) => n.startsWith(`${entry}/`));
      if (!anyKept) {
        fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
        prunedByTree += 1;
        continue;
      }
      for (const sub of fs.readdirSync(path.join(dest, entry))) {
        if (!keep.has(`${entry}/${sub}`)) {
          fs.rmSync(path.join(dest, entry, sub), { recursive: true, force: true });
          prunedByTree += 1;
        }
      }
      if (fs.readdirSync(path.join(dest, entry)).length === 0) fs.rmSync(path.join(dest, entry), { force: true });
      continue;
    }
    if (keep.has(entry)) continue;
    fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
    prunedByTree += 1;
  }
  console.log(`  按生产依赖树额外裁掉 ${prunedByTree} 个顶层包（devDependencies 及其传递依赖）`);
  // 手工裁剪清单最容易出的问题不是"多删"，而是"删不掉还没人知道"：
  // 依赖改名、装成传递依赖、或拼错一个字母，那一项就静默地留在包里，
  // 包一点点变胖而没人察觉。所以裁剪后要回头核对每一项确实处理过了。
  const notFound = PRUNE.filter((n) => !fs.existsSync(path.join(ROOT, 'node_modules', n)));
  if (notFound.length) {
    console.warn(`⚠️  PRUNE 里这些包在本机 node_modules 找不到，等于没被裁剪：${notFound.join('、')}`);
    console.warn('   依赖改名或换包时请同步这份清单（它不会自动跟着 package.json 变）。');
  }
  for (const entry of fs.readdirSync(dest)) {
    if (entry.startsWith('rc-')) fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
  }
  // Prisma 的原生引擎按平台分文件名，另一个平台那份是死重量
  // （`binaryTargets` 加了 Linux 目标之后才会出现，不删 Windows 包白胖 17MB）。
  const clientDir = path.join(dest, '.prisma', 'client');
  if (fs.existsSync(clientDir)) {
    const foreign = linux ? /query_engine-.*\.dll\.node$/ : /^libquery_engine-.*\.so\.node$/;
    for (const f of fs.readdirSync(clientDir)) {
      // `*.dll.node.tmp12345` 是 generate 时目标被运行中的服务占住、改名失败留下的半成品。
      // 它不影响运行，但实测在仓库里堆了 6 个 = 126MB，会跟着 robocopy 原样进每一个发布包。
      if (foreign.test(f) || /\.tmp\d+$/.test(f)) fs.rmSync(path.join(clientDir, f), { force: true });
    }
  }
}

// ---------------------------------------------------------------- Windows 绿色包
function buildWindows(stage) {
  // Node 运行时：直接用当前跑着的这个 node.exe，版本肯定对
  const runtimeDir = path.join(stage, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(runtimeDir, 'node.exe'));
  console.log(`  已内置 Node ${process.version}`);

  // 启动脚本统一用仓库里那份（内部会自动找 runtime\node.exe）。
  // .bat 只保留 ASCII 三行，中文提示由 scripts/start-console.mjs 打 ——
  // cmd.exe 读 .bat 用的是当前代码页，写中文会被拆错。

  fs.writeFileSync(
    path.join(stage, '重置数据.bat'),
    [
      // **这个文件里不许出现中文**：cmd.exe 在 chcp 65001 下读带中文的批处理会按字节错位，
      // 实测把确认后的那句执行成了 `t`（'t' is not recognized），整个壳就此停摆 ——
      // 已发布的 v0.1.6 / v0.1.7 的 .bat 就是这么坏的。文案一律由 scripts/db-maint.mjs 打（UTF-8）。
      '@echo off',
      'chcp 65001 >nul',
      'cd /d "%~dp0"',
      'set "NODE=node"',
      'if exist "runtime\\node.exe" set "NODE=%~dp0runtime\\node.exe"',
      '"%NODE%" scripts\\db-maint.mjs reset',
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
    'utf8',
  );

  // 结构同步：发布包把 Prisma CLI 剪掉了，`db push` / `db:migrate` 在这种部署里根本跑不了，
  // 而"换新版本后旧库少一列"恰恰是它最容易撞上的问题。给用户一个双击就能做的入口。
  fs.writeFileSync(
    path.join(stage, '更新数据库结构.bat'),
    [
      // 同上：纯 ASCII，中文在 scripts/db-maint.mjs 里
      '@echo off',
      'chcp 65001 >nul',
      'cd /d "%~dp0"',
      'set "NODE=node"',
      'if exist "runtime\\node.exe" set "NODE=%~dp0runtime\\node.exe"',
      '"%NODE%" scripts\\db-maint.mjs sync',
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
    'utf8',
  );
}

// ---------------------------------------------------------------- Linux 服务器包
function buildLinux(stage) {
  // Prisma 默认只带"打包这台机器"的查询引擎。少了 Linux 那一个，包解到服务器上
  // 是 PrismaClient 连不上库，而且错只在现场出 —— 所以在这里当场拦住。
  const engines = fs.readdirSync(path.join(stage, 'node_modules', '.prisma', 'client')).filter((f) => /libquery_engine-.*\.so\.node$/.test(f));
  if (!engines.length) {
    console.error('✗ 包里没有 Linux 的 Prisma 查询引擎，Linux 上跑不起来。');
    console.error('   请在 prisma/schema.prisma 的 generator.client.binaryTargets 里加上目标（见该处注释），');
    console.error('   再跑 npm run prisma -- generate（跑之前先停服务，否则替换引擎会 EPERM）。');
    process.exit(1);
  }
  console.log(`  Linux 查询引擎：${engines.join('、')}`);

  writeSh(path.join(stage, 'start.sh'), [
    '#!/bin/sh',
    '# 笔记本仓库管理系统 —— 前台启动（Ctrl+C 停止）。常驻后台请装 wms.service，见 安装说明.txt',
    'cd "$(dirname "$0")" || exit 1',
    '# Node 22.18+ 自带类型剥离，直接跑 .ts，不需要任何转译器',
    'exec node src/server/boot.mjs',
  ]);

  writeSh(path.join(stage, 'wms.service'), [
    '[Unit]',
    'Description=WMS laptop warehouse management system',
    'After=network-online.target',
    '# 起不来就别无限重试：实测 Node 版本不够时每 3 秒崩一次，NRestarts 很快上到几十，',
    '# 机器被一个永远不可能成功的循环占着。连续 5 次失败后 systemd 会放弃并置为 failed，',
    '# 这时 journalctl -u wms 里能看到 boot.mjs 那句"需要 Node 22.18 或更高"。',
    'StartLimitIntervalSec=600',
    'StartLimitBurst=5',
    '',
    '[Service]',
    'Type=simple',
    '# 装到别处的话，改这两处路径',
    'WorkingDirectory=/opt/wms',
    'ExecStart=/bin/sh /opt/wms/start.sh',
    'Restart=always',
    'RestartSec=3',
    'Environment=NODE_ENV=production',
    '',
    '# 默认端口 80/443 是特权端口。要么用普通端口（在目录里建 .env 写 PORT=8080 HTTPS_PORT=8443），',
    '# 要么给 node 授权绑低端口：',
    '#   sudo setcap cap_net_bind_service=+ep $(readlink -f $(command -v node))',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ]);

  /**
   * 两个维护壳都只是壳：确认、停服、动手、按退出码收尾这一整套在 `scripts/db-maint.mjs` 一份里，
   * Windows 的 .bat 调的是同一段。原来两边各写一遍，于是各写各的端口（Linux 那支 curl 写死 80）、
   * 各漏各的退出码（两支都曾经永远返回 0）。
   *
   * `sleep 2` 原来夹在"停服"与"改结构"中间，现在挪进 db-maint.mjs 的 stop-server 之后没有意义
   *（stop-server.mjs 自己已经守 10 秒确认没被守护进程拉回来），所以这里不再补等待。
   */
  writeSh(path.join(stage, '更新数据库结构.sh'), [
    '#!/bin/sh',
    '# 按发布包里的迁移记录，把数据库结构补齐到当前程序版本；文案与流程都在 scripts/db-maint.mjs',
    'cd "$(dirname "$0")" || exit 1',
    'exec node scripts/db-maint.mjs sync',
  ]);

  writeSh(path.join(stage, '重置数据.sh'), [
    '#!/bin/sh',
    '# 把数据库恢复成刚装好的样子（账号 admin/123456，业务数据清空）；流程在 scripts/db-maint.mjs',
    'cd "$(dirname "$0")" || exit 1',
    'exec node scripts/db-maint.mjs reset',
  ]);
}

// ---------------------------------------------------------------- 安装说明
function notes(target) {
  if (target === 'win') {
    return `笔记本电脑仓库管理系统 v${VERSION} —— Windows 部署与日常管理
${'='.repeat(46)}

不用装任何东西：Node 运行时、依赖、数据库模板都在包里，首次启动自动建库。

【〇、怎么装：双击 Setup.exe】
  **Windows 这一侧只发一个产物**：wms-${VERSION}-setup.exe（2026-12-01 起不再有绿色解压 zip）。
    1. 双击 Setup.exe
    2. 一路「下一步」——默认装到 D:\\WMS，数据也在同一个目录的 data\\ 里
    3. 保持这两个勾：「开机自动启动」「允许局域网其它电脑访问」
    4. 中途会弹一次「是否允许应用更改」，点「是」；最后点「完成」
  装完右下角有托盘图标，开始菜单里有「打开系统 / 打开托盘 / 停止服务 / 查看运行日志」四项，
  浏览器直接就能用。（桌面上不再放图标 —— 2026-12-01 把那一档从安装向导里删了，用不上。）
  **以后换版本**：拿新版本的 Setup.exe 直接覆盖安装即可 —— 它只换程序文件，
    你的 data（数据库）、backups、logs 三处都不会动；装完先双击「更新数据库结构.bat」。

  下面【一】起是**装好之后**的日常管理（安装程序把这一套摆进 D:\\WMS 就是这个样子）。
  如果你拿到的是别人直接拷过来的整个目录（没走安装程序），做法相同：把文件夹放到
  比如 D:\\WMS（路径建议用英文，别放在网盘同步目录里），然后双击 WMS-Tray.exe。
  注意那条隐形区别：**目录不是安装程序放的，就没有卸载项、也不会自动开机启动**，
  需要自启的话在托盘右键里勾一下（它调的是同一个开关）。

【一、开始用（三步）】
  1. 装到比如 D:\\WMS（Setup.exe 默认就是这个位置）
     （路径建议用英文，别放桌面或压缩包里直接双击）
  2. 双击 WMS-Tray.exe —— 任务栏右下角出现一个小图标，服务已在后台跑起来了。
     **以后所有操作都在这个图标上完成，不需要任何命令行。**
  3. 右键图标 →「打开系统」，或浏览器打开：
        本机访问   http://localhost
        局域网访问 http://192.168.x.x
     手机扫码头：https://192.168.x.x（首次提示证书不受信任，点「继续访问」）

  默认账号 admin / 123456，登录后请立刻在右上角改密码。

【二、让其它电脑和手机能访问】
  用管理员 PowerShell 运行：scripts\\open-firewall.ps1
  （放行 80 和 443 端口，只需做一次）

【三、托盘图标右键菜单（这就是全部日常管理）】
  打开系统（浏览器）      —— 或双击图标
  查看运行日志            —— 服务输出都写到 logs\\server.log
  打开备份目录
  ────────────
  启动服务                —— 服务停了时点这里
  重启服务
  停止服务                —— 会先让数据落盘再退出（优雅关闭）
  立即备份数据
  ────────────
  ✓ 开机自动启动          —— 勾上后开机自动出现托盘图标（弹一次授权窗口，点是）
  ────────────
  退出（停止服务）

  菜单项会随服务状态自动变灰/可点：在跑时"启动"变灰，停了时"停止/重启/备份"变灰。
  启停、备份完成都有气泡提示。这个 exe 是"窗口子系统"程序，Windows 不给它分配控制台，
  所以从机制上不会出现黑框。
  开机自动拉起如果一次没成功（登录那一阵机器忙），托盘每 3 秒自己再试一次、最多 12 次，
  原因会写在 logs\\server.log 的 [tray] 行里。

【四、开机自动启动】
  在服务器右下角的托盘图标上右键 → 勾选「开机自动启动」。
  写的是本机注册表启动项（HKLM\\...\\Run\\WMS-Tray），所以屏幕上会弹一次
  「是否允许应用更改」的授权窗口 —— 点「是」，只有那一次。
  勾上之后在任务管理器「启动应用」里能看到这一行，指向 WMS-Tray.exe。
  网页「系统设置 → 系统状态」只显示当前状态：已开启 / 未开启 / 已失效。
  「已失效」= 启动项还在，但它指向的文件不在了（换过安装目录会出现这种），
  重新勾一次即可修正。
  更早的版本在「启动」文件夹放过 WMS-Tray.bat，现在不再新建；注册表那一份生效后
  服务启动时会自动把它删掉（两份并存会在登录时把托盘拉起两次）。

【五、备份】
  「系统设置」里默认已开启自动备份（每天一次，保留 30 份），备份在 backups\\ 目录。
  恢复：停服务 → 把备份文件复制成 data\\wms.db（删掉 data\\wms.db-wal 和 wms.db-shm）→ 启动。
  网页「系统设置 → 数据备份」也能直接恢复（需要管理员账号 + 管理员密码）。

【六、想恢复成刚装好的样子】
  双击 重置数据.bat（会把当前数据库另存为 data\\wms.db.bak，再套用模板）。

【七、这个包里有什么】
  runtime\\node.exe         这就是 Node 运行时（88MB），系统里不用装
  WMS-Tray.exe              唯一入口：双击启动，右键管理一切
  dist\\web\\               已经构建好的网页
  node_modules\\            运行依赖（已删掉前端构建用的包）
  data\\wms-template.db     空库模板：**首次启动自动建成 data\\wms.db**，重置数据也用它
  src\\ prisma\\ scripts\\   程序本体：服务端代码、数据库结构记录、维护用的几个脚本

  包里**没有 data\\wms.db**（2026-12-01 起）。以前带着它，于是"解压覆盖"会把现场数据库换成空库
  —— 服务照样正常启动，一声不响。不带着它，覆盖就不可能碰到你的库；第一次启动时系统自己把
  模板落成正式库。

【八、注意】
  - 不要把这个文件夹放在网盘同步目录里（数据库文件被同步会损坏）
  - 不要在两个地方同时启动同一份数据（会锁库）
  - 想改端口：新建 .env 文件，写一行 PORT=8080（参考 .env.example）
  - 界面上或日志里若让你"跑 npm run xxx"：这台机器上没有 npm，等价命令是
    runtime\\node.exe scripts\\<那个脚本>（包里的脚本都是运行时真用得到的，指路提到的都在）

版本：v${VERSION}
`;
  }
  return `笔记本电脑仓库管理系统 v${VERSION} —— Linux 服务器版
${'='.repeat(46)}

这个包**不带 Node**，服务器上得自己装（面向已经有 Node 环境的机器）。
数据库、依赖、构建好的网页都在包里，解包即可跑，不需要 npm install。

【一、要求】
  **Node.js 22.18 或更高**（package.json 的 engines 就是这个要求）。
  服务端直接跑 TypeScript，靠的是 Node 自带的类型剥离 —— 不再需要 tsx / esbuild，
  所以版本下限就是这条特性的下限。**Debian/Ubuntu 的 apt 版本不够**：
  Debian 13 的 apt 只给 20.19，跑起来会直接报找不到模块或语法错误。装 Node 三条路：
    · NodeSource（推荐，进 apt 管理）：
        curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
    · 官方二进制包（离线机友好，解开就能用）：
        wget https://nodejs.org/dist/v22-latest/node-v22-latest-linux-x64.tar.xz
        sudo tar -xJf node-v22-latest-linux-x64.tar.xz -C /usr/local --strip-components=1
    · nvm：nvm install 22 && nvm alias default 22
  检查：node -v   （必须 >= 22.18）
  发行版：glibc + OpenSSL 3 —— Ubuntu 22.04/24.04、Debian 12、RHEL/Rocky 9。
  Alpine(musl) 或 CentOS 7 这类要改 prisma/schema.prisma 的 binaryTargets（见该处注释）再重新打包。
  包内已带 Linux 版 Prisma 查询引擎，跑起来不需要联网。

【二、安装】
  sudo mkdir -p /opt/wms
  sudo tar -xzf wms-${VERSION}-linux.tar.gz -C /opt/wms --strip-components=1
  cd /opt/wms
  sh start.sh                      ← 先这么跑一次，确认界面能打开、能登录 admin / 123456

  脚本不需要 chmod（都是 sh xxx.sh 方式调用）。默认端口 80/443 是特权端口，两种办法：
    · 用普通端口：新建 .env 写 PORT=8080 与 HTTPS_PORT=8443
    · 或者给 node 授权：sudo setcap cap_net_bind_service=+ep $(readlink -f $(command -v node))
  用非 root 跑的话（在 wms.service 里加 User=wms），要保证 data/ 与 backups/ 对那个用户可写：
    sudo mkdir -p data backups && sudo chown -R wms:wms data backups

【三、开机常驻（systemd）】
  sudo cp wms.service /etc/systemd/system/wms.service
  # 装的路径不是 /opt/wms 的话，改 wms.service 里的 WorkingDirectory 和 ExecStart
  sudo systemctl daemon-reload
  sudo systemctl enable --now wms
  systemctl status wms
  journalctl -u wms -f              ← 运行日志走 journald
                                    （logs/server.log 是 Windows 托盘那条路的产物，systemd 下不会有）

  停止：sudo systemctl stop wms     ← 会走优雅关闭，数据先落盘
  重启：sudo systemctl restart wms

【四、让局域网其它电脑/手机能访问】
  开放端口（按发行版选一种）：
    sudo ufw allow 80/tcp   && sudo ufw allow 443/tcp
    sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload
  启动横幅里会直接打印本机与局域网地址；网页「系统设置 → 系统状态」也显示同一份地址。

【五、备份与恢复】
  「系统设置」里默认已开启自动备份（每天一次，保留 30 份），文件在 backups/。
  网页上可以直接从备份恢复（需要管理员账号 + 管理员密码，恢复后会重启服务）。
  systemd 下这一步的重启由 systemd 负责（服务自己退出，Restart=always 把它带回来），
  不会再另起一个进程抢同一个端口。
  手工恢复：systemctl stop wms → 把备份复制成 data/wms.db → 删掉 data/wms.db-wal 与 wms.db-shm
            → systemctl start wms
  想让自动备份目录挂到别的盘：在 .env 里写 WMS_BACKUP_DIR=/srv/backup-wms（绝对路径），
  不设就是 <安装目录>/backups。网页「系统设置 → 备份目录」显示的是实际生效的那个；
  Windows 托盘的「打开备份目录」始终打开默认的 backups\\，设了变量就得自己去那个目录找。

【六、升级】
  1. 先在网页「系统设置 → 数据备份」点一次「立即备份」
  2. sudo systemctl stop wms
  3. 解压新版本覆盖 —— **包里已经没有 data/wms.db**（2026-12-01 起），所以这一步不可能碰到你的库：
     以前整包带着建好的库，照"解压覆盖"字面做会把现场数据库换成空库，而且服务照样起来不报错。
     backups/ 不在包里；data/ 里只带一份空库模板（wms-template.db），覆盖它不影响你的业务数据。
  4. sh 更新数据库结构.sh   ← 按发布包里的迁移逐条补齐并登记，动手前自动备份；结构没落后它直接说"无需更新"。
     库里没有迁移历史时它会**拒绝**并说明原因（那种库要先跑 npm run db:baseline），
     并且**原样返回退出码**（以前末尾一句 echo 把它吞了，永远返回 0）。
     本包按精简依赖打包，不含 Prisma CLI，所以这一族迁移只能在系统内跑，别去别处找「npx prisma」。
  5. sudo systemctl start wms

【七、想恢复成刚装好的样子】
  sh 重置数据.sh（当前数据库另存为 data/wms.db.bak，再套用空库模板）

【八、这个包里有什么】
  src/ prisma/ scripts/   程序本体：服务端代码、数据库结构记录、维护用的几个脚本（网页已构建进 dist/web）
  dist/web/               网页
  node_modules/           运行依赖（已删掉前端与开发用的包）
  data/wms-template.db    空库模板：**首次启动自动建成 data/wms.db**，重置数据也用它
                          （整包刻意不带 data/wms.db，见第六节第 3 步）
  start.sh                前台启动
  wms.service             systemd 服务单元（开机常驻、崩溃自动重启）
  更新数据库结构.sh        按迁移补齐结构（先自动备份）
  重置数据.sh             恢复成刚装好的状态

【九、注意】
  - 不要放在网盘/NFS 弱一致性挂载上（SQLite 的 WAL 需要正常的文件锁）
  - 同一份 data/wms.db 只能被一个进程打开（会锁库）
  - 网页「系统状态」里的「开机自动启动」在 Linux 上不适用 —— 那是 Windows 启动项，
    Linux 用上面的 systemd

版本：v${VERSION}
`;
}

// ---------------------------------------------------------------- 主流程
console.log(`\n打包 v${VERSION}：${TARGETS.map((t) => (t === 'win' ? 'Windows（Setup.exe）' : 'Linux 服务器包')).join(' + ')}\n`);

if (!fs.existsSync(path.join(ROOT, 'dist', 'web', 'index.html'))) {
  console.error('dist/web 不存在，先跑 npm run build');
  process.exit(1);
}

// dist/web 存在但**是旧的**，比不存在更危险：包能打开、界面也能用，只是装的是上一个版本的前端，
// 而"这次改的页面没生效"在装机现场会被当成"改错了"。判断口径复用自检那一份（webIsStale），
// 不在这里再抄一遍"哪些目录算前端源码"。
{
  const stale = webIsStale();
  if (stale.stale) {
    console.error(`✗ dist/web 比前端源码旧（最新的是 ${stale.newestFile || '未知文件'}），先跑 npm run build 再打包`);
    process.exit(1);
  }
}

// 托盘 exe 是提交进仓库的编译产物，而 release 流程不含 build:tray（重编需要 .NET csc，
// 不是每台机器都有）。源码改了忘了重编，发布包里就还是一个旧 exe —— 至少当场喊一声。
const trayCs = path.join(ROOT, 'scripts', 'WMS-Tray.cs');
const trayExe = path.join(ROOT, 'WMS-Tray.exe');
if (fs.existsSync(trayCs) && fs.existsSync(trayExe) && fs.statSync(trayCs).mtimeMs > fs.statSync(trayExe).mtimeMs) {
  // 从"喊一声"升级成"停下来"：发布包里带一个旧托盘 exe，和用户已经装上托盘时，
  // 差别是"托盘行为没更新"，而 release 的其余部分全绿 —— 这种静默的旧产物不能靠人看住警告行。
  console.error('scripts/WMS-Tray.cs 比 WMS-Tray.exe 新：先跑 npm run build:tray 再打包（确实不需要重编就 touch WMS-Tray.exe）');
  process.exit(1);
}
// Prisma Client 与 schema 是否同步（判内容不是判时间：发布包里的时间是打包时刻）
{
  const stale = describeClientFreshness(clientSchemaFreshness(ROOT));
  if (stale) {
    console.error(`打包中止：${stale}`);
    process.exit(1);
  }
}

// 两个包都靠 node_modules/.prisma/client 里已生成的产物运行（prisma CLI 会被剪掉）。
// 没跑过 prisma generate 的机器上打包，得到的是一个"一打开就崩"的包，而现场看不出原因。
if (!fs.existsSync(path.join(ROOT, 'node_modules', '.prisma', 'client', 'index.js'))) {
  console.error('node_modules/.prisma/client 不存在：先跑 npm run prisma -- generate 再打包');
  process.exit(1);
}

fs.mkdirSync(RELEASE_DIR, { recursive: true });
const built = [];
const setupBuilt = [];

for (const target of TARGETS) {
  const linux = target === 'linux';
  const stage = path.join(RELEASE_DIR, `wms-${VERSION}-${target}`);
  // Windows 这一侧没有压缩包：它的产物是 Setup.exe（下面从**这份 staging** 生成），
  // 所以 archive 只对 Linux 存在。以前这里还会压一个 wms-<版本>-green.zip。
  const archive = linux ? path.join(RELEASE_DIR, `wms-${VERSION}-linux.tar.gz`) : null;
  console.log(`\n—— ${linux ? 'Linux 服务器包' : 'Windows（Setup.exe）'} ——`);

  fs.rmSync(stage, { recursive: true, force: true });
  if (archive && fs.existsSync(archive)) fs.rmSync(archive, { force: true });
  // 上一版（改名之前）留下的解压包要清掉：留在 release/ 里会被当成"本轮产物"数一遍
  fs.rmSync(path.join(RELEASE_DIR, `wms-${VERSION}-green.zip`), { force: true });
  fs.mkdirSync(stage, { recursive: true });

  for (const item of [...RUNTIME_INCLUDE, ...(linux ? [] : WINDOWS_ONLY)]) {
    const src = path.join(ROOT, item);
    if (!fs.existsSync(src)) {
      console.warn(`  跳过（不存在）：${item}`);
      continue;
    }
    copyRecursive(src, path.join(stage, item), linux);
  }

  copyNodeModules(path.join(stage, 'node_modules'), linux);
  /**
   * 只打一份空库模板，**不再打 `data/wms.db`**。
   *
   * 2026-12-01 在 Linux 上实测到的静默丢数据：包里带着建好的 `data/wms.db`，而《安装说明》
   * 第六节只写了"解压新版本覆盖，不要覆盖 data/" —— 那是靠人自己加 `--exclude`。
   * 照字面做（不加 exclude）实测结果：库的 md5 从 `a93802e7…` 变成包内空库的 `2c256845…`、
   * 哨兵行没了、**服务照样正常起来一声不响**，而哨兵文件还在（tar 不删多余文件），
   * 看上去就像"目录没被动过"。Windows 的 Setup.exe 一直有 `onlyifdoesntexist` 兜着，
   * 绿色包和 Linux 包没有 —— 所以修法不是补一句文档，而是**让任何产物都没有可被覆盖的库**。
   * 首启由 `src/server/boot.mjs` 从模板建库（覆盖 Windows 托盘 / Linux start.sh / systemd 全入口）。
   */
  buildDatabase(path.join(stage, 'data', 'wms-template.db'));

  if (linux) buildLinux(stage);
  else buildWindows(stage);

  fs.writeFileSync(path.join(stage, '安装说明.txt'), notes(target), 'utf8');

  // 收口要在《安装说明》写好之后做：说明里的"跑 npm run db:baseline""运行 scripts\open-firewall.ps1"
  // 就是这个包对外的**引用点**，先收口再写文案就会把它们指向不存在的文件。
  trimToRuntime(stage, linux);

  // 压缩之前先按"部署目标"把包问一遍：裁剪清单删错东西不会在任何地方报错，
  // 只会在服务器上表现为"服务起不来"
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'package-check.mjs'), stage, target], {
    stdio: 'inherit',
  });

  // ------------------------------------------------------------ 压缩
  // 压缩这一步只有 Linux 有：条目数必须等于目录里的文件数。
  // 试过系统自带的 bsdtar：在这套 node_modules 上会段错误（0xC0000005），
  // 产物少 300~1500 个文件却仍然"看着像成功" —— 这类静默少文件比直接报错危险得多。
  const stageFiles = countFiles(stage);
  // 不写初值：赋值与判据都在下面 `if (linux)` 那一支里 ——
  // 留个 -1 当哨兵反而会让"哪条分支没跑"这种问题被哨兵值掩盖成"少了一个文件"
  let packed;
  if (linux) console.log('  压缩中…');
  if (linux) {
    const tar = gnuTar();
    // 全部用相对路径 + cwd：GNU tar 在 Git Bash 下拿到 `D:\...` 这种绝对路径会写失败
    // （表现为 `Cannot write: Broken pipe`，看着像磁盘问题，其实是路径形式）
    execFileSync(tar, ['--format', 'gnu', '-czf', path.basename(archive), '-C', '.', path.basename(stage)], {
      cwd: RELEASE_DIR,
      stdio: 'inherit',
    });
    packed = Number(
      execFileSync(tar, ['-tzf', path.basename(archive)], {
        cwd: RELEASE_DIR,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\n').filter((l) => l && !l.endsWith('/')).length,
    );
  } else {
    // 这里原来压 wms-<版本>-green.zip（PowerShell 的 ZipFileExtensions，
    // 刻意不用 Compress-Archive —— 它把条目名写成反斜杠，unzip / Python zipfile /
    // Mac 归档工具解出来就是一堆乱码文件名）。2026-12-01 定为发版只出两个文件，
    // Windows 这一侧不再压解压包：产物是下面那份 Setup.exe，等价断言换成
    // 「ISCC 逐文件数 == 镜像文件数」（scripts/package-installer.mjs 里）。
  }
  if (linux) {
    if (packed !== stageFiles) {
      console.error(`✗ 压缩条目数 ${packed} ≠ 目录文件数 ${stageFiles}，这个包不能用`);
      process.exit(1);
    }
    built.push({ name: path.basename(archive), dir: mb(dirSize(stage)), file: mb(fs.statSync(archive).size), files: stageFiles });
    console.log(`  ✓ ${packed} 个文件全部入包`);
  } else {
    console.log(`  staging ${stageFiles} 个文件就位（它就是 Setup.exe 的源，不再另压解压包）`);
  }

  // （这里原来是"薄升级包"：清单 + tar，从同一份 staging 出发，约 8MB，
  //   给已经装好的机器在网页里换文件用。2026-12-01 随小包升级功能一起移除 ——
  //   覆盖安装不动 data/、备份恢复能兜住现场、而更新本来不常做，
  //   不值得为省一次重装保留一条"换掉正在运行的程序文件"的路径。
  //   结构怎么跟上代码，改由发布包里的「更新数据库结构.bat / .sh」负责，它动手前会先备份。）

  // ------------------------------------------------------------ 安装程序（只有 Windows）
  // 同样从**这份 staging** 出发：装出来的东西必须和绿色包逐文件相同，
  // 否则"同一个版本两条落地路线给出不一样的一套文件"，而那没有任何地方会报错。
  if (!linux) {
    console.log('  生成 Setup.exe（Inno Setup）…');
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'package-installer.mjs'), stage, VERSION], { stdio: 'inherit' });
    const exe = path.join(RELEASE_DIR, `wms-${VERSION}-setup.exe`);
    setupBuilt.push({ name: path.basename(exe), file: mb(fs.statSync(exe).size) });
  }
}

console.log('');
for (const b of built) {
  console.log(`  整包    ${b.name}  解压后 ${b.dir} → 压缩包 ${b.file}（${b.files} 个文件）`);
}
for (const s of setupBuilt) {
  console.log(`  安装器  ${s.name}  ${s.file}（给不懂技术的人：双击 → 下一步 ×3 → 完成）`);
}
console.log('');
console.log('  产物就两个：Linux 整包 + Windows 的 Setup.exe（Windows 不再有解压版）');
console.log('  Linux 整包不含：data（只带空库模板，首次启动自己建库）、backups、.env、node_modules 里的前端与开发依赖');
console.log('  已装好的机器更新 = 覆盖安装（Windows 覆盖装 Setup.exe，Linux 整包解压覆盖）；**包里不带 data/wms.db，所以覆盖不可能吃掉现场库**');
console.log('');
