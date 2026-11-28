#!/usr/bin/env node
/**
 * 把整包的暂存目录编成 Setup.exe（Inno Setup）。
 *
 * 用法：node scripts/package-installer.mjs <暂存目录> <版本>
 * 由 scripts/package.mjs 在 Windows 那一轮之后自动调用 —— **不要单独跑它**，
 * 因为它需要的暂存目录正是整包刚准备好的那一份；手工指一个别的目录，
 * 打出来的安装程序就和绿色包不是同一个东西了，而这不会有任何报错。
 *
 * 这里做三件"不会报错但会出事"的检查：
 *   1. `.iss` 必须带 UTF-8 BOM。ISCC 按当前代码页读没有 BOM 的脚本，
 *      于是界面文案里的中文变成乱码 —— 打包这台机器上一切正常，用户看到的是"□□□"。
 *   2. `.iss` 里点名的每个文件必须真的在暂存目录里（库、运行时、托盘、自启 CLI、停止脚本、
 *      防火墙脚本）。少一个的表现是装到一半报错，或者装完"能打开但一入库就 500"——
 *      发布包里那个调用 `node_modules\tsx` 的 .bat 就是这个形状的事故。
 *   3. 退出码 0 不算成：**产物文件必须真存在、而且比这次编译新**。
 *      （`migrate deploy` 那次教训就是"退出码 0 但什么都没做"。）
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = process.argv[2];
const version = process.argv[3];
if (!stage || !version) {
  console.error('用法：node scripts/package-installer.mjs <暂存目录> <版本>');
  process.exit(2);
}
const STAGE = path.resolve(ROOT, stage);
if (!fs.existsSync(STAGE)) {
  console.error(`✗ 暂存目录不存在：${STAGE}`);
  process.exit(1);
}

const ISS = path.join(ROOT, 'installer', 'wms.iss');
const OUT_DIR = path.join(ROOT, 'release');
const OUT_BASE = `wms-${version}-setup`;
const OUT_EXE = path.join(OUT_DIR, `${OUT_BASE}.exe`);

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

// ---------------------------------------------------------------- 1) ISCC 在哪
// 用户级安装（winget 默认走这个）不在 Program Files 下 —— 写死一个位置就是"这台机器打不出包"
function findIsci() {
  const candidates = [
    process.env.WMS_ISCC,
    path.join(os.homedir() || process.env.USERPROFILE || '', 'AppData', 'Local', 'Programs', 'Inno Setup 6', 'ISCC.exe'),
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const where = spawnSync('where', ['ISCC.exe'], { encoding: 'utf8', shell: true });
  const line = (where.stdout || '').split(/\r?\n/).find((l) => l.trim() && fs.existsSync(l.trim()));
  return line ? line.trim() : null;
}

const ISCC = findIsci();
if (!ISCC) {
  console.error('✗ 找不到 ISCC.exe（Inno Setup 6 编译器）。');
  console.error('  装一次即可：winget install --id JRSoftware.InnoSetup -e');
  console.error('  或者设环境变量 WMS_ISCC=<你的 ISCC.exe 全路径>');
  console.error('  这个依赖已写进 AGENTS.md 第五节（和"打包机需要 GNU tar"同一类）。');
  process.exit(1);
}

// ---------------------------------------------------------------- 2) .iss 的 BOM
const issBytes = fs.readFileSync(ISS);
if (issBytes[0] !== 0xef || issBytes[1] !== 0xbb || issBytes[2] !== 0xbf) {
  fail('installer/wms.iss 缺 UTF-8 BOM —— ISCC 会按当前代码页读它，界面里的中文会变乱码（本机看不出，用户看得出）');
}
if (issBytes.subarray(3, 6).includes(0xef) && issBytes[3] === 0xef && issBytes[4] === 0xbb && issBytes[5] === 0xbf) {
  fail('installer/wms.iss 有**两个** BOM —— PowerShell/ISCC 会把第二个当正文，第 1 行解析就坏（这仓库栽过一次）');
}

// ---------------------------------------------------------------- 3) 引用可满足
const issText = issBytes.toString('utf8');
// 只看 [Files]/[Run]/[Dirs] 里以 {#SrcDir}\ 或 {app}\ 开头的具体路径；通配与目录不算
const refs = new Set();
for (const m of issText.matchAll(/Source:\s*"\{#SrcDir\}\\([^"*]+)"/g)) refs.add(m[1]);
for (const m of issText.matchAll(/Filename:\s*"\{app\}\\([^"]+?)"/g)) refs.add(m[1]);
for (const m of issText.matchAll(/-File\s+"+"\{app\}\\([^"]+?)"/g)) refs.add(m[1]);
// Parameters 里引用的脚本（node.exe 的参数）也算：它在包里不在，报错来得非常难联想
for (const m of issText.matchAll(/Parameters:\s*"\\?\s*(scripts\\[\w.-]+\.mjs)/g)) refs.add(m[1]);
const missing = [...refs].filter((r) => !fs.existsSync(path.join(STAGE, r)));
if (missing.length) {
  fail(`.iss 引用的文件不在暂存目录里：${missing.join('、')}（暂存：${STAGE}）`);
}
console.log(`  引用核对通过：${refs.size} 个文件都在暂存目录里`);

// ---------------------------------------------------------------- 4) 编译
fs.mkdirSync(OUT_DIR, { recursive: true });
if (fs.existsSync(OUT_EXE)) fs.rmSync(OUT_EXE, { force: true });
const startedAt = Date.now();
console.log(`  ISCC：${ISCC}`);
let log;
try {
  log = execFileSync(ISCC, [
    `/DVersion=${version}`,
    `/DSrcDir=${STAGE}`,
    `/DOutDir=${OUT_DIR}`,
    `/DOutBase=${OUT_BASE}`,
    path.join(ROOT, 'installer', 'wms.iss'),
  ], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
} catch (err) {
  console.error('✗ ISCC 编译失败：');
  console.error(String(err.stdout || '').slice(-3000));
  console.error(String(err.stderr || '').slice(-1500));
  process.exit(1);
}
const errors = (log.match(/\n\s*\d+:\s*\d+\s+\S.*error/gi) || []).length;
if (errors) fail(`ISCC 报了 ${errors} 个 error（退出码居然还是 0）：\n${log.slice(-2000)}`);

// ---------------------------------------------------------------- 5) 产物真的存在
if (!fs.existsSync(OUT_EXE)) fail(`ISCC 说成功了，但 ${OUT_EXE} 不在`);
const st = fs.statSync(OUT_EXE);
if (st.mtimeMs < startedAt - 5000) fail(`${OUT_EXE} 的时间戳比这次编译还早 —— 这是旧产物，不是刚编出来的`);
const sha = crypto.createHash('sha256').update(fs.readFileSync(OUT_EXE)).digest('hex').slice(0, 16);
const mb = (st.size / 1048576).toFixed(1);
// 体积下限是经验值：整包压缩后 98MB，安装程序同内容 + 卸载器，只可能同量级。
// 掉到几十 MB 通常意味着 Source 那一行指错了目录（比如指到仓库根，data 被排除后基本没东西）。
if (st.size < 40 * 1024 * 1024) fail(`setup.exe 只有 ${mb}MB，不像装了整套系统（整包压缩 98MB）—— 检查 [Files] 的源目录`);

const total = (log.match(/Total \d+ file\(s\)/) ?? [])[0] || '';
const copied = (log.match(/Copy Started|Compressing/gi) || []).length;
console.log(`  ✓ ${OUT_BASE}.exe  ${mb}MB  sha256 ${sha}…（ISCC 逐文件行 ${copied} 条，${total || '未打印总数'}）`);
console.log(`    编译用时 ${((Date.now() - startedAt) / 1000).toFixed(0)} 秒`);
