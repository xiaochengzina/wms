import '../src/server/env.ts';
import { prisma } from '../src/server/db.ts';
import { hashPassword } from '../src/server/lib/auth.ts';
import { specKeyOf } from '../src/server/lib/sku.ts';
import { confirmInboundOrder, confirmOutboundOrder } from '../src/server/services/stock.ts';
import { editSerial } from '../src/server/services/stock/respec.ts';

const withDemo = process.argv.includes('--demo');

function randomSn(prefix: string): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i += 1) s += chars[Math.floor(Math.random() * chars.length)];
  return `${prefix}${s}`;
}

async function seedBase() {
  // ---------------------------------------------------------------- 管理员
  const admin = await prisma.user.upsert({
    where: { username: 'admin' },
    update: {},
    create: {
      username: 'admin',
      passwordHash: hashPassword('123456'),
      displayName: '系统管理员',
      role: 'ADMIN',
    },
  });
  console.log(`  ✓ 管理员账号：admin / 123456`);

  // ---------------------------------------------------------------- 默认仓库
  let warehouse = await prisma.warehouse.findFirst({ where: { code: 'WH001' } });
  if (!warehouse) {
    warehouse = await prisma.warehouse.create({
      data: { code: 'WH001', name: '总仓', address: '公司仓库', manager: '仓管' },
    });
    console.log(`  ✓ 默认仓库：总仓`);
  } else {
    console.log(`  ✓ 默认仓库已存在：${warehouse.name}`);
  }

  // ---------------------------------------------------------------- 库位
  // 正式安装**不预置库位**（2026-12-21 定）：每个仓库的货架编号规则都不一样，
  // 系统凭空造 12 个 A-01-01 之类的格子，装完第一件事反而变成"把没用的删掉"。
  // 装好后由使用方在「库位管理」里按自己的货架建；在那之前入库可以打开
  // 「允许不指定库位」先收货、之后再摆架（见 README 第 2 节）。
  //
  // 演示数据模式仍然要建：`make-demo-data` 与所有界面自检都按 A-01-01 这类格子点击，
  // 没有库位它们全都跑不动（临时实例是自检的地基，这条不能省）。
  if (withDemo) {
    const locCount = await prisma.location.count({ where: { warehouseId: warehouse.id } });
    if (locCount === 0) {
      const locations = [];
      for (const zone of ['A', 'B']) {
        for (let shelf = 1; shelf <= 2; shelf += 1) {
          for (let layer = 1; layer <= 3; layer += 1) {
            locations.push({
              warehouseId: warehouse.id,
              code: `${zone}-${String(shelf).padStart(2, '0')}-${String(layer).padStart(2, '0')}`,
              name: `${zone}区 ${shelf}号架 ${layer}层`,
            });
          }
        }
      }
      await prisma.location.createMany({ data: locations });
      console.log(`  ✓ 演示模式：已生成 ${locations.length} 个库位`);
    } else {
      console.log(`  ✓ 库位已存在：${locCount} 个`);
    }
  } else {
    console.log('  · 未预置库位（正式安装按自己的货架在「库位管理」里建；演示数据才自动生成）');
  }

  // ---------------------------------------------------------------- 默认开启自动备份
  // 每天备份一次，保留最近 30 份；已有设置则不覆盖
  const defaults: [string, string][] = [
    ['backup.enabled', '1'],
    ['backup.intervalHours', '24'],
    ['backup.keep', '30'],
  ];
  for (const [key, value] of defaults) {
    const exists = await prisma.appSetting.findUnique({ where: { key } });
    if (!exists) await prisma.appSetting.create({ data: { key, value } });
  }
  console.log('  ✓ 自动备份：每天一次，保留 30 份（可在「系统设置」里改）');

  return { admin, warehouse };
}

async function seedDemo(adminId: string, warehouseId: string) {
  const existing = await prisma.product.count();
  if (existing > 0) {
    console.log('  · 已有商品数据，跳过演示数据');
    return;
  }

  console.log('  · 正在生成演示数据…');

  const suppliers = await Promise.all(
    [
      { code: 'GYS0001', name: '联想华南分销中心', contact: '张经理', phone: '0755-88880001' },
      { code: 'GYS0002', name: '华强北渠道商', contact: '李经理', phone: '0755-88880002' },
    ].map((p) => prisma.partner.create({ data: { ...p, type: 'SUPPLIER' } })),
  );

  const customers = await Promise.all(
    [
      { code: 'KH0001', name: '深圳云图科技有限公司', contact: '王工', phone: '0755-66660001' },
      { code: 'KH0002', name: '广州锐创信息技术有限公司', contact: '陈总', phone: '020-66660002' },
    ].map((p) => prisma.partner.create({ data: { ...p, type: 'CUSTOMER' } })),
  );

  const productDefs = [
    { name: 'ThinkPad X1 Carbon Gen 12', brand: '联想', model: 'X1 Carbon', cpu: 'i7-1365U', ram: '32G', disk: '1T SSD', gpu: '集显', screen: '14英寸 2.8K', color: '黑色', costCents: 899900, priceCents: 1099900, minStock: 3 },
    { name: 'MacBook Air 15 M3', brand: '苹果', model: 'MacBook Air 15', cpu: 'Apple M3', ram: '16G', disk: '512G SSD', gpu: '集显', screen: '15.3英寸', color: '午夜色', costCents: 849900, priceCents: 1049900, minStock: 2 },
    { name: 'Dell XPS 14 9440', brand: '戴尔', model: 'XPS 14', cpu: 'Ultra 7 155H', ram: '32G', disk: '1T SSD', gpu: 'RTX 4050', screen: '14.5英寸 OLED', color: '银色', costCents: 1099900, priceCents: 1299900, minStock: 2 },
    { name: 'HP EliteBook 840 G11', brand: '惠普', model: 'EliteBook 840', cpu: 'Ultra 5 125U', ram: '16G', disk: '512G SSD', gpu: '集显', screen: '14英寸', color: '银色', costCents: 629900, priceCents: 769900, minStock: 5 },
    { name: '华为 MateBook X Pro 2024', brand: '华为', model: 'MateBook X Pro', cpu: 'Ultra 9 185H', ram: '32G', disk: '2T SSD', gpu: '集显', screen: '14.2英寸 3.1K', color: '星闪银', costCents: 1199900, priceCents: 1399900, minStock: 2 },
  ];

  // 演示数据生成器：这里的形状只对本文件负责，用 any[] 是有意的 ——
  // 换成 Prisma 的 CreateInput 之后要把下面几十处下标访问都补上空值判断，
  // 而那些数字全是编出来的假数据（AGENTS 第六节：造数工具不进任何门禁判据）。
  const products: any[] = [];
  for (let i = 0; i < productDefs.length; i += 1) {
    const def = productDefs[i];
    if (!def) continue;
    products.push(
      await prisma.product.create({
        data: {
          ...def,
          sku: `LN${String(i + 1).padStart(4, '0')}`,
          category: '笔记本电脑',
          specKey: specKeyOf({ model: def.name, cpu: def.cpu, gpu: def.gpu, ram: def.ram, disk: def.disk }),
        },
      }),
    );
  }
  await prisma.sequence.upsert({
    where: { key: 'SKU' },
    create: { key: 'SKU', value: products.length },
    update: { value: products.length },
  });

  // ---------- 采购入库（分多批、放到不同库位，模拟真实收货） ----------
  const locs = await prisma.location.findMany({ where: { warehouseId }, orderBy: { code: 'asc' } });
  if (locs.length < 3) throw new Error('库位不足，请先初始化库位');

  /**
   * 取演示数据依赖的那几个元素，缺了就**立刻说清楚**。
   *
   * 原来这里是 `suppliers[0].id` / `products[3]` 直接下标 —— 一旦上一步的建表/建数据
   * 有任何一环没成（比如库结构落后、唯一约束撞了），seed 报的是
   * `Cannot read properties of undefined`，完全看不出是"哪一步没灌进去"。
   * 而 seed 是整个自检与绿色包初始化的地基，它失败时必须说人话。
   */
  const need = <T>(arr: T[], i: number, what: string): T => {
    const v = arr[i];
    if (v === undefined) throw new Error(`演示数据缺少${what}（第 ${i + 1} 个）—— 上一步初始化没跑全`);
    return v;
  };
  if (suppliers.length < 2) throw new Error('演示数据需要至少 2 个往来单位');
  if (products.length < 4) throw new Error('演示数据需要至少 4 个型号');

  const receipts = [
    {
      loc: need(locs, 0, "库位"),
      partnerId: need(suppliers, 0, "供应商").id,
      remark: '演示数据：首批到货',
      handler: '李仓管',
      refNo: '采购单 PO-20261120',
      lines: [
        { product: need(products, 0, "型号"), qty: 4, prefix: 'PF' },
        { product: need(products, 1, "型号"), qty: 1, prefix: 'C02' },
      ],
    },
    {
      loc: need(locs, 1, "库位"),
      partnerId: need(suppliers, 0, "供应商").id,
      remark: '演示数据：补货',
      handler: '王仓管',
      refNo: '采购单 PO-20261122',
      lines: [
        { product: need(products, 1, "型号"), qty: 2, prefix: 'C02' },
        { product: need(products, 2, "型号"), qty: 2, prefix: 'DX' },
      ],
    },
    {
      loc: need(locs, 2, "库位"),
      partnerId: need(suppliers, 1, "供应商").id,
      remark: '演示数据：渠道到货',
      handler: '陈仓管',
      refNo: null,
      lines: [{ product: need(products, 3, "型号"), qty: 2, prefix: 'HP' }],
    },
  ];

  let seq = 0;
  for (const r of receipts) {
    seq += 1;
    const order = await prisma.inboundOrder.create({
      data: {
        orderNo: `RK-DEMO-000${seq}`,
        type: 'PURCHASE',
        status: 'DRAFT',
        partnerId: r.partnerId,
        warehouseId,
        locationId: r.loc.id,
        refNo: r.refNo,
        remark: r.remark,
        // 演示数据也要有入库人：否则新装完打开界面这一列全空，
        // 而标签、出入库记录、导出里都有它（docs/images 的截图也出自这份数据）
        handler: r.handler,
        operatorId: adminId,
        totalQty: r.lines.reduce((s, l) => s + l.qty, 0),
        totalAmountCents: r.lines.reduce((s, l) => s + l.qty * l.product.costCents, 0),
        lines: {
          create: r.lines.map((l) => ({
            productId: l.product.id,
            qty: l.qty,
            unitCostCents: l.product.costCents,
            serials: { create: Array.from({ length: l.qty }, () => ({ sn: randomSn(l.prefix), heldSn: null })) },
          })),
        },
      },
    });
    await confirmInboundOrder(order.id, { userId: adminId, username: 'admin' });
    console.log(`  ✓ 入库单 ${order.orderNo}（${r.lines.reduce((s, l) => s + l.qty, 0)} 台 → ${r.loc.code}）`);
  }

  // ---------- 销售出库 ----------
  const inStock = await prisma.serialItem.findMany({ where: { status: 'IN_STOCK' }, orderBy: { sn: 'asc' } });
  const toSell = inStock.filter((s) => s.productId === products[1].id).slice(0, 1);
  const toLoan = inStock.filter((s) => s.productId === products[2].id).slice(0, 1);

  if (toSell.length > 0) {
    const sale = await prisma.outboundOrder.create({
      data: {
        orderNo: 'CK-DEMO-0001',
        type: 'SALE',
        status: 'DRAFT',
        partnerId: need(customers, 0, "客户").id,
        warehouseId,
        remark: '演示数据：客户订单',
        operatorId: adminId,
        totalQty: toSell.length,
        totalAmountCents: toSell.length * products[1].priceCents,
        lines: {
          create: [
            {
              productId: products[1].id,
              qty: toSell.length,
              unitPriceCents: products[1].priceCents,
              serials: { create: toSell.map((s) => ({ sn: s.sn, heldSn: null })) },
            },
          ],
        },
      },
    });
    await confirmOutboundOrder(sale.id, { userId: adminId, username: 'admin' });
    console.log(`  ✓ 出库单 ${sale.orderNo}（销售 1 台）`);
  }

  if (toLoan.length > 0) {
    const due = new Date();
    due.setDate(due.getDate() - 3); // 故意做成已逾期，方便看首页预警
    const loan = await prisma.outboundOrder.create({
      data: {
        orderNo: 'CK-DEMO-0002',
        type: 'LOAN',
        status: 'DRAFT',
        partnerId: need(customers, 1, "客户").id,
        warehouseId,
        dueDate: due,
        remark: '演示数据：借出（已逾期）',
        operatorId: adminId,
        totalQty: toLoan.length,
        totalAmountCents: 0,
        lines: {
          create: [
            {
              productId: products[2].id,
              qty: toLoan.length,
              unitPriceCents: 0,
              serials: { create: toLoan.map((s) => ({ sn: s.sn, heldSn: null })) },
            },
          ],
        },
      },
    });
    await confirmOutboundOrder(loan.id, { userId: adminId, username: 'admin' });
    console.log(`  ✓ 出库单 ${loan.orderNo}（借出 1 台，已逾期）`);
  }

  // ---------- 档案变更（"这台机器入库时录错了"）----------
  /**
   * 演示库里必须留几条**真做过**的档案变更，理由不是"让界面好看一点"：
   *
   * - `/stock/serial/:sn` 的 `edits` 字段、履历里「修改档案」那一条、以及"看得见改之前的值"
   *   这件事，在没有数据时全都探不到 —— DTO 契约自检会把它们记成"无证据"就跳过，
   *   于是那条判据等于没比（本仓库写过两次"形状不对的演示库让验证变成假绿"）。
   * - 走查与界面自检需要一个"已经有变更史"的入口，否则每个自检都得自己造一遍再撤销。
   *
   * 这里走的是**真服务**（`editSerial`），不是手写三张表：两腿流水与余额的口径归服务层，
   * 在 seed 里另拼一份就是第四处真相，而且拼错了演示库自己就对不上账。
   * 换绑的目标档案**必须是已有的**（`products[1]`），否则演示库会长出一台 0 的型号，
   * 看着像真数据却没人能解释它为什么存在。
   */
  const inStockForEdit = await prisma.serialItem.findMany({
    where: { status: 'IN_STOCK' },
    orderBy: { sn: 'asc' },
  });
  const toRespec = inStockForEdit.find((s) => s.productId === need(products, 3, '型号').id);
  if (toRespec) {
    const dst = need(products, 1, '型号');
    const r = await editSerial(
      toRespec.sn,
      { name: dst.name, cpu: dst.cpu, gpu: dst.gpu, ram: dst.ram, disk: dst.disk, reason: '演示数据：这台实物是另一配置，入库时录错了型号' },
      { userId: adminId, username: 'admin' },
    );
    console.log(`  ✓ 档案变更 ${r.batch}：${toRespec.sn} 从「${need(products, 3, '型号').name}」换绑到「${dst.name}」（履历看得见旧值）`);
  }
  const toReprice = inStockForEdit.find((s) => s.productId === need(products, 4, '型号').id);
  if (toReprice) {
    const r = await editSerial(
      toReprice.sn,
      { costCents: Math.max(0, toReprice.costCents - 20000), remark: '演示数据：按发票更正了入库成本', reason: '演示数据：入库成本录高了 200 元' },
      { userId: adminId, username: 'admin' },
    );
    console.log(`  ✓ 档案变更 ${r.batch}：${toReprice.sn} 只改本机成本与备注（不动型号，所以不补流水腿）`);
  }

  console.log('  · 演示数据生成完毕');
}

async function main() {
  console.log('\n正在初始化数据库…\n');
  const { admin, warehouse } = await seedBase();
  if (withDemo) {
    await seedDemo(admin.id, warehouse.id);
  }
  console.log('\n完成。启动命令：npm run dev 或 npm start\n');
}

main()
  .catch((err) => {
    console.error('初始化失败：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
