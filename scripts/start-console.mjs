/**
 * 控制台启动器（start.bat 的实际逻辑）。
 *
 * 为什么中文提示放在这里而不是写在 .bat 里：
 * cmd.exe 读取 .bat 时用的是当前代码页，UTF-8 的中文会被拆错，连 `title 中文` 都会报
 * "不是内部或外部命令"。所以 .bat 只保留 ASCII 的三行，所有中文都由 Node 打印
 * （Node 输出 UTF-8，配合 bat 里的 chcp 65001 显示正常）。
 *
 * 顺带把首次运行的准备工作做了：建数据库、构建前端。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';

const line = '='.repeat(46);
console.log('');
console.log(line);
console.log('        笔记本电脑仓库管理系统');
console.log(line);

function run(cmd, args, label) {
  console.log(`\n▶ ${label}…`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: isWin });
  if (r.status !== 0) {
    console.error(`\n✗ ${label} 失败，请把上面的报错信息发给技术人员。`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------- 1. 数据库
const dataDir = path.join(ROOT, 'data');
const dbFile = path.join(dataDir, 'wms.db');
const template = path.join(dataDir, 'wms-template.db');

if (!fs.existsSync(dbFile)) {
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(template)) {
    // 绿色版：套用内置的空库模板，不需要任何命令
    fs.copyFileSync(template, dbFile);
    console.log('\n▶ 已用内置模板重建空数据库');
  } else {
    // 源码版：第一次运行，装依赖 + 建表 + 建管理员
    if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
      run('npm', ['install'], '安装依赖（首次较慢，请保持网络畅通）');
    }
    run('npx', ['prisma', 'generate'], '生成数据库客户端');
    run('npx', ['prisma', 'db', 'push'], '创建数据表');
    run('npx', ['tsx', 'prisma/seed.ts'], '初始化管理员账号（admin / 123456）');
  }
}

// ---------------------------------------------------------------- 2. 前端
if (!fs.existsSync(path.join(ROOT, 'dist', 'web', 'index.html'))) {
  run('npm', ['run', 'build'], '构建前端界面');
}

// ---------------------------------------------------------------- 3. 启动
console.log('\n正在启动服务…（这个窗口关掉服务就停了，按 Ctrl+C 也能停）\n');

const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'src', 'server', 'index.ts')],
  { cwd: ROOT, stdio: 'inherit' },
);

child.on('exit', (code) => {
  console.log('\n服务已停止。');
  process.exit(code ?? 0);
});
