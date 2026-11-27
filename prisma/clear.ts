import { config } from '../src/server/env.ts';
import { prisma } from '../src/server/db.ts';

/**
 * 清空所有业务数据（商品、序列号、单据、流水、往来单位），
 * 但保留：用户账号、仓库、库位、审计日志。
 * 用于"演示数据用完，正式开账前"的清理。
 *
 * 注意：库位属于"结构性资料"而不是业务数据，用户辛苦配的库位不该被清掉。
 *
 * **这是一条会把整个仓库账删光的命令，所以要护栏**（以前 12 行 deleteMany 一跑就没，
 * 无确认、无 `--yes`、也不告诉你它准备砍哪个库）：
 *   · 必须显式带 `--yes`，否则只打印它会做什么就退出；
 *   · 必须说清目标库路径 —— 本仓库已经栽过两次"以为在动临时库、其实砍的是默认库"
 *     （自检清理段的 `db-url.mjs`、以及 `npm run prisma -- migrate reset`）；
 *   · 顺带清 `LocationMove`：它引用库位与商品，不清会留下一批指向已删机器的孤儿移动记录。
 */
async function main() {
  const confirmed = process.argv.includes('--yes');
  const dbFile = config.dbFile;

  const counts = {
    序列号: await prisma.serialItem.count(),
    入库单: await prisma.inboundOrder.count(),
    出库单: await prisma.outboundOrder.count(),
    流水: await prisma.stockLedger.count(),
    往来单位: await prisma.partner.count(),
    型号: await prisma.product.count(),
  };
  const total = Object.values(counts).reduce((a, b) => a + b, 0);

  console.log(`目标数据库：${dbFile}`);
  console.log(`将要清空：${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('、')}（合计 ${total} 行）`);
  console.log('保留：账号、仓库、库位、审计日志。');

  if (!confirmed) {
    console.log('\n✗ 没有加 --yes，已停止（什么都没改）。');
    console.log('  确认要清空就跑：node prisma/clear.ts --yes');
    console.log('  先核对上面那行"目标数据库"是不是你想清的那个库。');
    process.exitCode = 1;
    return;
  }

  console.log('\n正在清空业务数据…');
  await prisma.locationMove.deleteMany();
  await prisma.stockLedger.deleteMany();
  await prisma.stockBalance.deleteMany();
  await prisma.stocktakeItem.deleteMany();
  await prisma.stocktake.deleteMany();
  await prisma.inboundLine.deleteMany();
  await prisma.inboundOrder.deleteMany();
  await prisma.outboundLine.deleteMany();
  await prisma.outboundOrder.deleteMany();
  await prisma.serialItem.deleteMany();
  await prisma.partner.deleteMany();
  await prisma.product.deleteMany();
  await prisma.sequence.deleteMany();

  console.log('业务数据已清空（账号、仓库、库位、审计日志保留）。');
  console.log('提示：清完记得先备份一次 —— npm run db:backup');
}

main()
  .catch((err) => {
    console.error('清空失败：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
