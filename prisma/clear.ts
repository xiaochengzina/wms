import '../src/server/env.js';
import { prisma } from '../src/server/db.js';

/**
 * 清空所有业务数据（商品、序列号、单据、流水、往来单位），
 * 但保留：用户账号、仓库、库位、审计日志。
 * 用于"演示数据用完，正式开账前"的清理。
 *
 * 注意：库位属于"结构性资料"而不是业务数据，用户辛苦配的库位不该被清掉。
 */
async function main() {
  console.log('正在清空业务数据…');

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
}

main()
  .catch((err) => {
    console.error('清空失败：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
