import { Prisma } from '@prisma/client';
import type { Product } from '@prisma/client';
import { prisma, writeTx } from '../db.ts';

/**
 * 数据层执行句柄：要么在外层事务里（`writeTx` 给的 tx），要么直接用全局 prisma。
 * 取 `Prisma.TransactionClient` 作类型 —— 它是两者的公共子集，
 * 所以调用方传 `tx` 或 `prisma` 都合法，不需要再 `as any`（以前六处都靠 cast 绕过）。
 */
type Db = Prisma.TransactionClient;

/**
 * 生成下一个商品编码，形如 LN0001。
 * 用发号器表自增，避免并发时两个请求拿到同一个编码。
 */
export async function nextProductSku(executor?: Db): Promise<string> {
  const upsert = {
    where: { key: 'SKU' },
    create: { key: 'SKU', value: 1 },
    update: { value: { increment: 1 } },
  };
  // 给了 executor 就在调用方的事务里取号：嵌套 $transaction 在 SQLite 单连接上
  // 既拿不到原子性，又可能自己跟自己抢写锁。
  const seq = executor ? await executor.sequence.upsert(upsert) : await writeTx((tx) => tx.sequence.upsert(upsert));
  return `LN${String(seq.value).padStart(4, '0')}`;
}

/**
 * 手工填的商品编码也要把发号器顶上去，否则那个号会**永久堵住自动发号**。
 *
 * 场景：发号器停在 5，有人手工建了 `LN0007`。此后每次自动发号都算出 LN0007 并撞唯一约束，
 * 界面看到的是"商品编码 LN0007 已存在"，而用户根本没填编码 —— 表现像"自动编码坏了"，
 * 只能永远手工填号。这里把 Sequence 抬到不小于手工号，两条路径就不再互相踩。
 *
 * 只认 `LN<数字>` 这个形状：其它写法（比如客户自带的资产编号）不属于这段号段，
 * 拿它去推发号器反而会把后面的自动号甩到很远之外。
 */
export async function bumpProductSkuPast(sku?: string | null): Promise<void> {
  const m = /^LN(\d+)$/.exec(String(sku ?? '').trim().toUpperCase());
  if (!m) return;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return;
  await writeTx(async (tx) => {
    const cur = await tx.sequence.findUnique({ where: { key: 'SKU' } });
    if (!cur) return tx.sequence.create({ data: { key: 'SKU', value: n } });
    if (cur.value < n) return tx.sequence.update({ where: { key: 'SKU' }, data: { value: n } });
    return cur;
  });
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
export async function findOrCreateProduct(input: ProductKeyInput, executor?: Db) {
  // db = 调用方的事务句柄（有就跟着它走），这样"建型号"和"建单+确认"是原子的：
  // 原来型号在事务外创建，事务后面失败就会留下一个没有任何机器挂着的半成品型号，
  // 而接口文档一直写着"不会留下半成品型号"。
  const db = executor ?? prisma;
  const specKey = specKeyOf(input);
  const data = {
    name: input.model.trim(),
    cpu: input.cpu?.trim() || null,
    gpu: input.gpu?.trim() || null,
    ram: input.ram?.trim() || null,
    disk: input.disk?.trim() || null,
  };

  const existing = await db.product.findUnique({ where: { specKey } });
  if (existing) return refreshCost(existing, input.costCents, db);

  let product;
  try {
    product = await db.product.create({
      data: {
        ...data,
        specKey,
        sku: await nextProductSku(executor),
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
      const rival = await db.product.findUnique({ where: { specKey } });
      if (rival) return refreshCost(rival, input.costCents, db);
    }
    throw err;
  }
  return { product, created: true };
}

/** 同一型号再次进货，用最新价格刷新成本价 */
async function refreshCost(
  product: Product,
  costCents?: number | null,
  db: Db = prisma,
): Promise<{ product: Product; created: boolean }> {
  if (costCents != null && costCents > 0 && costCents !== product.costCents) {
    const updated = await db.product.update({
      where: { id: product.id },
      data: { costCents },
    });
    return { product: updated, created: false };
  }
  return { product, created: false };
}

/**
 * 生成人类可读的单据号：RK20261124-0001。
 *
 * 从 `lib/http.ts` 搬到这里是有原因的：它是**数据层的发号**（走 Sequence 表、必须在外层事务里执行），
 * 和 HTTP 翻译、分页、错误类没有任何关系。放在 http 工具里的后果是"想找个发号函数得去翻 HTTP 助手"，
 * 也让路由对 lib/http.ts 的依赖里混进了一条不该有的数据职责。
 *
 * 必须接收调用方的事务句柄：SQLite 上嵌套 $transaction 既拿不到原子性，又会自己跟自己抢写锁。
 */
export async function nextOrderNo(
  tx: Db,
  prefix: string,
  date = new Date(),
): Promise<string> {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const key = `${prefix}:${y}${m}${d}`;
  const seq = await tx.sequence.upsert({
    where: { key },
    create: { key, value: 1 },
    update: { value: { increment: 1 } },
  });
  return `${prefix}${y}${m}${d}-${String(seq.value).padStart(4, '0')}`;
}
