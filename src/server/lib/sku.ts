import { prisma } from '../db.js';

/**
 * 生成下一个商品编码，形如 LN0001。
 * 用发号器表自增，避免并发时两个请求拿到同一个编码。
 */
export async function nextProductSku(): Promise<string> {
  const seq = await prisma.$transaction(async (tx) =>
    tx.sequence.upsert({
      where: { key: 'SKU' },
      create: { key: 'SKU', value: 1 },
      update: { value: { increment: 1 } },
    }),
  );
  return `LN${String(seq.value).padStart(4, '0')}`;
}

export interface ProductKeyInput {
  model: string;
  cpu?: string | null;
  gpu?: string | null;
  ram?: string | null;
  disk?: string | null;
  costCents?: number | null;
}

/**
 * 按「型号 + CPU + 显卡 + 内存 + 硬盘」找型号，找不到就自动建一个。
 *
 * 为什么用组合而不是只用型号：同一个型号常有不同配置（i5/i7、16G/32G），
 * 只用型号会把它们合成一条，库存就对不上了。
 */
export async function findOrCreateProduct(input: ProductKeyInput) {
  const key = {
    name: input.model,
    cpu: input.cpu || null,
    gpu: input.gpu || null,
    ram: input.ram || null,
    disk: input.disk || null,
  };

  const found = await prisma.product.findFirst({ where: key });
  if (found) {
    // 同一型号再次进货，用最新价格刷新成本价
    if (input.costCents != null && input.costCents > 0 && input.costCents !== found.costCents) {
      const updated = await prisma.product.update({
        where: { id: found.id },
        data: { costCents: input.costCents },
      });
      return { product: updated, created: false };
    }
    return { product: found, created: false };
  }

  const product = await prisma.product.create({
    data: {
      ...key,
      sku: await nextProductSku(),
      category: '笔记本电脑',
      costCents: input.costCents ?? 0,
      priceCents: 0,
      minStock: 0,
      active: true,
    },
  });
  return { product, created: true };
}
