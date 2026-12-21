/**
 * 启动自检与启动横幅（从 `index.ts` 切出来，输出文本一字未改）。
 *
 * 依据同样是**依赖不同**：这两件事只在"进程刚起来"那一刻跑，依赖 prisma / 磁盘 / 配置，
 * 与 HTTP 请求处理毫无关系；原先它们和 `buildApp()`、`main()` 挤在同一个 463 行文件里，
 * 改一句横幅里的"关闭服务怎么点"要滚过整套错误映射。
 *
 * 横幅那段是**给控制台看的产品**：托盘与 `scripts/lib/instance.mjs` 都从 stdout 里读监听地址，
 * 所以这里动的只能是结构，不能是字。
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './env.ts';
import { prisma } from './db.ts';
import { checkSchemaDrift, driftMessage } from './services/schema-check.ts';
import { snapshotIfVersionChanged } from './services/backup.ts';
import { APP_VERSION } from './version.ts';
import { lanAddresses } from './lan-url.ts';
import { errMessage } from './lib/http.ts';
import { verifyPassword } from './lib/auth.ts';
import { describeFreshness, webFreshness } from './lib/web-fresh.ts';
import { clientSchemaFreshness, describeClientFreshness } from './lib/client-fresh.ts';

const BOX_WIDTH = 54;

/** 中文占两个字符宽，按显示宽度算才能在终端里对齐 */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch)
      ? 2
      : 1;
  }
  return w;
}

function boxLine(text: string): string {
  const pad = Math.max(0, BOX_WIDTH - displayWidth(text));
  const left = Math.floor(pad / 2);
  return `  ║${' '.repeat(left)}${text}${' '.repeat(pad - left)}║`;
}

/**
 * 启动自检：确认数据库真的可写、磁盘还有空间。
 * 正式系统必须"带着已知状态启动"，而不是等第一次写入时才炸。
 */
export async function selfCheck(): Promise<string[]> {
  const warnings: string[] = [];

  // 1. 数据库可写（写一条再删掉）
  const probe = `selfcheck.${Date.now()}`;
  try {
    // 写一条再删掉，确认这个库真的可写、可建表、可删。
    // 写队列豁免：这条跑在 `listen()` 之前，此刻不可能有并发写，排队没有意义；
    // 而一旦排进队列，它就进入了"看门狗超时 → 抛错 → 启动中止"的射程 ——
    // 崩溃自检把上界压到 1 毫秒时，实例会在这一步就死掉，根本到不了"测自愈"。
    // （并发写要排队的前提是"有并发"，这里没有。）
    await prisma.appSetting.upsert({ where: { key: probe }, create: { key: probe, value: '1' }, update: { value: '1' } });
    await prisma.appSetting.delete({ where: { key: probe } });
  } catch (err) {
    // 带上 cause：原始错误里有 SQLite 给的具体原因（权限、磁盘满、文件被占），
    // 只留我们这句中文就等于把最有用的那一层丢掉了
    throw new Error(`数据库不可写（${config.dbFile}）：${errMessage(err)}。请检查文件权限，或是否被其它程序占用。`, { cause: err });
  }

  // 2. 结构是否落后于代码：发版只覆盖程序、不动数据库，字段变更会让第一次写入直接
  //    "no such column"，而绿色包用户没有命令行、看到的是一个打不开的界面。
  //    这里在启动阶段就说清楚缺哪一列、下一步跑什么。
  try {
    const drift = await checkSchemaDrift();
    if (!drift.ok) warnings.push(driftMessage(drift));
  } catch (err) {
    warnings.push(`结构自检未能完成（${errMessage(err)}）—— 不影响启动，但请手工确认库结构`);
  }

  // 3. 磁盘剩余空间（Node 20.12+ 提供 statfs）
  try {
    // Node 20.12+ 才有 statfsSync，类型里也可能还没有：用可选签名而不是 any，
    // 这样 bavail / bsize 两个字段仍然是被检查的（写错成 bAvail 就会红）
    const statfsSync = (fs as unknown as { statfsSync?: (p: string) => { bavail: number; bsize: number } }).statfsSync;
    if (typeof statfsSync === 'function') {
      const st = statfsSync(path.dirname(config.dbFile));
      const freeGb = (st.bavail * st.bsize) / 1073741824;
      if (freeGb < 1) warnings.push(`磁盘剩余仅 ${freeGb.toFixed(1)} GB，建议清理 backups/ 或换盘`);
    }
  } catch {
    // 拿不到就不检查，不阻塞启动
  }

  // 4.5 Prisma Client 是否与 schema 同步（**按内容判**）。
  //     2026-11-26 那次是删了列、迁移成功、Client 没重生成 —— 整套系统 500，
  //     而当时的自检只报"覆盖：出库 0 次"。启动阶段说清楚，比让第一个写入去撞 P2022 好。
  try {
    const stale = describeClientFreshness(clientSchemaFreshness());
    if (stale) warnings.push(stale);
  } catch (err) {
    warnings.push(`Client 同步自检未能完成（${errMessage(err)}）—— 不影响启动`);
  }

  // 4. 前端构建产物的时效：正式实例只把磁盘上的 dist/web 发出去，
  //    源码改过而没重新构建时，**服务的是旧网页而接口与 git 全都是绿的**（2026-11-30 真发生过一次：
  //    变异测试还原了源码却没重建，带变异的旧构建继续服务了约 8 分钟）。
  //    这里不阻塞启动 —— 发布包里没有源码，比对不出结果属正常。
  try {
    const fresh = describeFreshness(webFreshness());
    if (fresh) warnings.push(fresh);
  } catch (err) {
    warnings.push(`构建时效自检未能完成（${errMessage(err)}）—— 不影响启动`);
  }

  // 5. 程序版本变了 → 先给当前库留一份备份。
  //    覆盖安装只保证"不动 data/"，不会在动手前保护现场；自动备份又是按天调度的。
  //    小包升级器以前兼着这件事（换文件前留一份库快照），那个功能已移除，职责留在这儿。
  //    失败不阻塞启动，但会把话说清：没拿到备份之前，这句话每次启动都会重复。
  try {
    const note = await snapshotIfVersionChanged(APP_VERSION);
    if (note) warnings.push(note);
  } catch (err) {
    warnings.push(`版本变化的备份检查没跑成（${errMessage(err)}）—— 不影响启动，但请手工点一次「立即备份」`);
  }

  // 管理员是否还在用出厂默认口令（审查 P2-15）。
  // 以前这一句是无条件打印 `admin / 123456`，而 `launch-hidden` 把 stdout 重定向进
  // `logs/server.log` 常驻磁盘 —— 每次启动都把凭据写一份到日志里，
  // 且改了口令之后那行还在骗人（"初始账号 admin/123456"）。
  // 现在：日志里**从不出现口令本身**，只在仍是默认值时报一句要改。
  try {
    const admin = await prisma.user.findFirst({ where: { username: 'admin' }, select: { passwordHash: true } });
    if (admin && verifyPassword('123456', admin.passwordHash)) {
      warnings.push('管理员仍在用出厂默认口令，请尽快在「账号管理」里修改（出厂值见 README 与安装说明，日志里不印口令）');
    }
  } catch {
    // 查不到就不提醒，绝不因为这一步让服务起不来
  }

  return warnings;
}

/** 起服务之后打给操作者看的那一屏：地址、版本、库在哪、初始账号、怎么关、自检警告 */
export function startupBanner(opts: { warnings: string[]; httpsPort: number | null }): string {
  const { warnings, httpsPort } = opts;
  const hasWeb = fs.existsSync(config.webDist);
  // 80/443 就不显示端口了，地址更干净
  const u = (scheme: string, host: string, port: number) =>
    port === (scheme === 'https' ? 443 : 80) ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;

  const lines = [
    '',
    `  ╔${'═'.repeat(BOX_WIDTH)}╗`,
    boxLine('笔记本电脑仓库管理系统'),
    boxLine(`版本 v${APP_VERSION}`),
    `  ╚${'═'.repeat(BOX_WIDTH)}╝`,
    '',
    `  本机访问   ${u('http', 'localhost', config.port)}`,
    ...lanAddresses().map((ip) => `  局域网访问 ${u('http', ip, config.port)}`),
    ...(httpsPort
      ? [
          '',
          `  手机扫码   ${u('https', 'localhost', httpsPort)}（首次会提示证书不受信任，点「继续访问」）`,
          ...lanAddresses().map((ip) => `             ${u('https', ip, httpsPort)}`),
        ]
      : []),
    '',
    `  版本       v${APP_VERSION}`,
    `  数据库     ${config.dbFile}`,
    `  前端资源   ${hasWeb ? config.webDist : '未构建（开发模式请访问 http://localhost:5173）'}`,
    '',
    '  登录账号   管理员账号见安装说明；首次登录后请立即修改默认口令',
    // 怎么关服务，得按这台机器实际用什么常驻来说 —— Linux 上没有托盘，
    // 这句写成"托盘右键"会让人在任务栏里找半天
    `  关闭服务   ${process.platform === 'win32' ? '托盘右键「停止服务」（会优雅停止，数据落盘）' : 'sudo systemctl stop wms（或 Ctrl+C；会优雅停止，数据落盘）'}`,
    ...(warnings.length ? ['', ...warnings.map((w) => `  ⚠️  ${w}`)] : []),
    '',
  ];
  return lines.join('\n');
}
