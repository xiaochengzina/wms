/**
 * 编译托盘程序 WMS-Tray.exe。
 *
 * 用 Windows 自带的 C# 编译器（.NET Framework 4.x 里就有），不需要装任何 SDK：
 *   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
 *
 * 关键点是 /target:winexe —— 编译成**窗口子系统**程序。
 * 控制台程序（/target:exe）双击时 Windows 会给它分配一个黑窗口，
 * 而窗口子系统程序根本不会分配控制台，从源头消灭黑框。
 *
 * 运行：npm run build:tray
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findCsc() {
  const winDir = process.env.WINDIR ?? 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

const csc = findCsc();
if (!csc) {
  console.error('找不到 csc.exe（.NET Framework 4.x 未安装）。');
  console.error('Windows 10/11 默认自带，如果没有请装 .NET Framework 4.8。');
  process.exit(1);
}

const src = path.join(ROOT, 'scripts', 'WMS-Tray.cs');
const out = path.join(ROOT, 'WMS-Tray.exe');

if (!fs.existsSync(src)) {
  console.error(`找不到源码：${src}`);
  process.exit(1);
}

// csc 按 UTF-8 读源码需要 BOM，否则中文字面量会乱码。
// 但**不要为了编译去改仓库里的源文件**：原来这里把 BOM 写回 scripts/WMS-Tray.cs，
// 于是"跑一次构建"会产出一个源码改动 —— 谁提交谁背锅，diff 里还看不出为什么多了个 BOM。
// 现在编译一份带 BOM 的临时副本，源码文件保持不动。
const text = fs.readFileSync(src, 'utf8');
const compileSrc = text.startsWith('\uFEFF') ? src : path.join(os.tmpdir(), `WMS-Tray-${Date.now()}.cs`);
if (compileSrc !== src) fs.writeFileSync(compileSrc, '﻿' + text, 'utf8');

// 托盘正在运行时，它自己的 exe 被占用，csc 只会甩一句 CS0016 加一长串堆栈，
// 完全看不出"原来要先退出托盘"。这里提前探一次锁，给一句人话。
if (fs.existsSync(out)) {
  try {
    const fd = fs.openSync(out, 'r+');
    fs.closeSync(fd);
  } catch {
    console.error('WMS-Tray.exe 正在运行，文件被占用，无法覆盖编译。');
    console.error('请右键托盘图标 →「退出（停止服务）」旁边的退出项，或先退出托盘再跑 npm run build:tray。');
    console.error('（注意：托盘菜单里的「退出」会连带停止服务；只想编译可以先「停止服务」再退出托盘。）');
    process.exit(1);
  }
}

console.log(`编译中…（${path.basename(csc)}）`);
execFileSync(
  csc,
  [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    `/out:${out}`,
    '/r:System.Windows.Forms.dll',
    '/r:System.Drawing.dll',
    compileSrc,
  ],
  { stdio: 'inherit', cwd: ROOT },
);

if (compileSrc !== src) fs.rmSync(compileSrc, { force: true });

// 校验确实是窗口子系统（2），不是控制台（3）
const buf = fs.readFileSync(out);
const peOffset = buf.readInt32LE(0x3c);
const subsystem = buf.readUInt16LE(peOffset + 0x5c);
const sizeKb = Math.round(fs.statSync(out).size / 1024);

console.log(`✓ 已生成 ${path.relative(ROOT, out)}（${sizeKb} KB）`);
console.log(`  PE Subsystem = ${subsystem}${subsystem === 2 ? '（Windows GUI，不会弹黑框）' : '（⚠ 不是 GUI，会弹黑框）'}`);

if (subsystem !== 2) {
  console.error('编译结果不是窗口子系统，请检查 /target:winexe 参数。');
  process.exit(1);
}
