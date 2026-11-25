import { Prisma } from '@prisma/client';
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

/**
 * 规范化单个配置片段：去首尾空白、压缩连续空白、统一小写。
 * 「i7-1365U」和「I7-1365U 」、尾随空格，必须算成同一个机型。
 */
function normSpec(v: string | null | undefined): string {
  return String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * 「型号 + CPU + 显卡 + 内存 + 硬盘」的组合键。
 * 空值参与组合（留空显卡 = 核显，和 i7+独显 不是一个配置）。
 */
export function specKeyOf(input: {
  model?: string | null;
  cpu?: string | null;
  gpu?: string | null;
  ram?: string | null;
  disk?: string | null;
}): string {
  return [input.model, input.cpu, input.gpu, input.ram, input.disk]
    .map(normSpec)
    .join('\u0001');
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
 *
 * 并发安全：匹配走 specKey 唯一约束 + upsert，两个请求同时建同一配置
 * 只会有一个成功，另一个撞 P2002 后重查拿到同一行 —— 配置不会裂成两个 SKU。
 */
export async function findOrCreateProduct(input: ProductKeyInput) {
  const specKey = specKeyOf(input);
  const data = {
    name: input.model.trim(),
    cpu: input.cpu?.trim() || null,
    gpu: input.gpu?.trim() || null,
    ram: input.ram?.trim() || null,
    disk: input.disk?.trim() || null,
  };

  const existing = await prisma.product.findUnique({ where: { specKey } });
  if (existing) return refreshCost(existing, input.costCents);

  let product;
  try {
    product = await prisma.product.create({
      data: {
        ...data,
        specKey,
        sku: await nextProductSku(),
        category: '笔记本电脑',
        costCents: input.costCents ?? 0,
        priceCents: 0,
        minStock: 0,
        active: true,
      },
    });
  } catch (err) {
    // 并发撞车：别人先建了同一配置，拿他那条
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const rival = await prisma.product.findUnique({ where: { specKey } });
      if (rival) return refreshCost(rival, input.costCents);
    }
    throw err;
  }
  return { product, created: true };
}

/** 同一型号再次进货，用最新价格刷新成本价 */
async function refreshCost(
  product: any,
  costCents?: number | null,
): Promise<{ product: any; created: boolean }> {
  if (costCents != null && costCents > 0 && costCents !== product.costCents) {
    const updated = await prisma.product.update({
      where: { id: product.id },
      data: { costCents },
    });
    return { product: updated, created: false };
  }
  return { product, created: false };
}
