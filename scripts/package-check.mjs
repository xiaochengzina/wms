/**
 * 发布包出包前的完整性核对。
 *
 * 为什么值得单独一个脚本：`package.mjs` 的依赖裁剪清单（PRUNE）是手工维护的，
 * 删错了不会有任何报错 —— 症状是"部署到那台机器上服务起不来"，而打包这台机器一切正常。
 * 这里在压缩之前把包当成一部署目标问两件事：
 *   1. 该有的文件在不在（引擎、原生二进制、启动脚本、初始库、前端产物）
 *   2. 服务端源码里每一个裸 import 能否在**这个包的 node_modules** 里解析到
 *
 * 用法：node scripts/package-check.mjs <包目录> <green|linux>
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const PKG = path.resolve(process.argv[2] ?? '');
const TARGET = process.argv[3] === 'linux' ? 'linux' : 'green';
if (!fs.existsSync(PKG)) {
  console.error(`包目录不存在：${PKG}`);
  process.exit(1);
}

let fail = 0;
const ok = (cond, msg) => {
  if (!cond) {
    console.error(`  ✗ ${msg}`);
    fail++;
  }
};

const has = (...p) => fs.existsSync(path.join(PKG, ...p));

// ---------------------------------------------------------------- 两包都要有的东西
for (const f of [
  'src/server/index.ts',
  'dist/web/index.html',
  'data/wms.db',
  'data/wms-template.db',
  'prisma/schema.prisma',
  'package.json',
  '安装说明.txt',
  'node_modules/.prisma/client/index.js',
  'node_modules/tsx/package.json',
]) {
  ok(has(f), `缺文件：${f}`);
}
ok(fs.readdirSync(path.join(PKG, 'prisma', 'migrations')).length >= 1, 'prisma/migrations 是空的');

// ---------------------------------------------------------------- 各自的原生二进制
const esbuildDirs = fs.existsSync(path.join(PKG, 'node_modules', '@esbuild'))
  ? fs.readdirSync(path.join(PKG, 'node_modules', '@esbuild'))
  : [];
const engines = fs.existsSync(path.join(PKG, 'node_modules', '.prisma', 'client'))
  ? fs.readdirSync(path.join(PKG, 'node_modules', '.prisma', 'client')).filter((f) => /(_engine|\.node$)/.test(f) && !f.includes('bg'))
  : [];

if (TARGET === 'linux') {
  ok(esbuildDirs.includes('linux-x64'), '没有 @esbuild/linux-x64 —— 服务器上 tsx 在 import 阶段就崩');
  ok(!esbuildDirs.some((d) => d.startsWith('win32')), `Linux 包里混进了 Windows 版 esbuild：${esbuildDirs.join('、')}`);
  ok(engines.some((f) => /\.so\.node$/.test(f)), `没有 Linux 的 Prisma 查询引擎，只有：${engines.join('、') || '无'}`);
  // ELF 魔数：取回来的可能是一个 404 网页
  const eb = path.join(PKG, 'node_modules', '@esbuild', 'linux-x64', 'bin', 'esbuild');
  ok(isElf(eb), '@esbuild/linux-x64/bin/esbuild 不是 ELF 可执行文件');
  const so = engines.find((f) => /\.so\.node$/.test(f));
  if (so) ok(isElf(path.join(PKG, 'node_modules', '.prisma', 'client', so)), `${so} 不是 ELF`);
  // shell 脚本带 \r 的话，Linux 上是 `bash\r: command not found`
  for (const f of ['start.sh', 'wms.service', '更新数据库结构.sh', '重置数据.sh']) {
    ok(has(f), `缺 ${f}`);
    if (has(f)) ok(!fs.readFileSync(path.join(PKG, f), 'utf8').includes('\r'), `${f} 里有 \\r，Linux 跑不了`);
  }
  ok(!has('WMS-Tray.exe') && !has('start.bat'), 'Linux 包里不该有 Windows 入口');
  ok(!fs.readdirSync(path.join(PKG, 'scripts')).some((f) => /\.(bat|ps1|cs)$/.test(f)), 'Linux 包的 scripts/ 里混进了 .bat/.ps1/.cs');
} else {
  ok(esbuildDirs.includes('win32-x64'), '没有 @esbuild/win32-x64');
  ok(!esbuildDirs.some((d) => d.startsWith('linux')), `绿色包里混进了 Linux 版 esbuild：${esbuildDirs.join('、')}`);
  ok(engines.some((f) => f.endsWith('.dll.node')), `没有 Windows 的 Prisma 查询引擎，只有：${engines.join('、') || '无'}`);
  ok(has('WMS-Tray.exe'), '缺 WMS-Tray.exe（绿色包唯一的入口）');
  ok(has('runtime', 'node.exe'), '缺 runtime/node.exe（说好零安装的）');
  ok(has('更新数据库结构.bat') && has('重置数据.bat'), '缺根目录那两个 .bat');
}

// ---------------------------------------------------------------- 服务端 import 能否解析
const tsFiles = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.ts')) tsFiles.push(p);
  }
})(path.join(PKG, 'src'));

const specs = new Set();
for (const f of tsFiles.concat([path.join(PKG, 'prisma', 'seed.ts')])) {
  if (!fs.existsSync(f)) continue;
  const text = fs.readFileSync(f, 'utf8');
  // 用 TS 自己的解析器抽说明符：手写正则会把注释里的"import"和中文字符串也算进来，
  // 结果是一堆假失败（曾经 81 项）
  for (const r of ts.preProcessFile(text, true, true).importedFiles) {
    const s = r.fileName;
    if (!s.startsWith('.') && !s.startsWith('node:')) specs.add(s);
  }
  for (const m of text.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (!m[1].startsWith('.') && !m[1].startsWith('node:')) specs.add(m[1]);
  }
}
const req = createRequire(path.join(PKG, 'src', 'server', 'index.ts'));
for (const s of [...specs].sort()) {
  try {
    req.resolve(s);
  } catch {
    ok(false, `包里的 node_modules 解析不到 '${s}'（裁剪清单删多了？）`);
  }
}

console.log(
  fail
    ? `✗ 发布包核对：${fail} 项不通过（${TARGET}，${specs.size} 个运行时依赖）`
    : `✓ 发布包核对：${TARGET} —— 关键文件齐、原生二进制是本平台格式、${specs.size} 个运行时依赖全部解析成功`,
);
process.exit(fail ? 1 : 0);

/** ELF 魔数：\x7f 'E' 'L' 'F' */
function isElf(file) {
  if (!fs.existsSync(file)) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    return b[0] === 0x7f && b.toString('latin1', 1, 4) === 'ELF';
  } finally {
    fs.closeSync(fd);
  }
}
