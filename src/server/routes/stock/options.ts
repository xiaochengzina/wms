/**
 * routes/stock.ts 的 handler 实现，从那里搬过来 —— 注册语句仍在原文件，
 * 这样 test:docs 的端点识别不用扩（它只扫顶层路由文件）。
 */
import { prisma } from '../../db.ts';
import { LIMITS } from '../../../shared/constants.ts';

/** 下拉选项一次最多带多少个商品；超过就标记 productsTruncated，让前端提示改用搜索 */
const PRODUCTS_OPTIONS_LIMIT = LIMITS.optionsProducts;

export async function optionsHandler() {
  // 超过上限必须说出来，不能静默截断 —— 下拉框缺项比报错更难查。
  // count 一起进 Promise.all：它原本串行跟在后面，等于白等一次往返。
  const [warehouses, partners, products, productsTotal] = await Promise.all([
    prisma.warehouse.findMany({
      where: { active: true },
      orderBy: { createdAt: 'asc' },
      include: { locations: { where: { active: true }, orderBy: { code: 'asc' } } },
    }),
    prisma.partner.findMany({
      where: { active: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, type: true, code: true },
    }),
    prisma.product.findMany({
      where: { active: true },
      orderBy: { createdAt: 'desc' },
      take: PRODUCTS_OPTIONS_LIMIT + 1,
      select: { id: true, sku: true, name: true, brand: true, model: true, costCents: true, priceCents: true },
    }),
    prisma.product.count({ where: { active: true } }),
  ]);

  const productsTruncated = products.length > PRODUCTS_OPTIONS_LIMIT;
  return {
    warehouses,
    partners,
    products: productsTruncated ? products.slice(0, PRODUCTS_OPTIONS_LIMIT) : products,
    productsTotal,
    productsTruncated,
  };
}
