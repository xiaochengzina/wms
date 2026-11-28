/**
 * routes/stock.ts 的 handler 实现，从那里搬过来 —— 注册语句仍在原文件，
 * 这样 test:docs 的端点识别不用扩（它只扫顶层路由文件）。
 */
import { prisma } from '../../db.ts';
import { LIMITS } from '../../../shared/constants.ts';

/** 下拉选项一次最多带多少个商品；超过就标记 productsTruncated，让前端提示改用搜索 */
const PRODUCTS_OPTIONS_LIMIT = LIMITS.optionsProducts;

/** 下拉候选里一个值列表最多带多少个；超限置 truncated，让界面明说"候选不全"而不是让人以为系统里没这个值 */
const SPEC_OPTIONS_LIMIT = LIMITS.optionsProducts;

/** 去空白、去空值、去重、按字面排序（中文按码位，够用且稳定） */
function uniqSorted(vals: (string | null | undefined)[]): string[] {
  return [...new Set(vals.map((v) => (v ?? '').trim()).filter(Boolean))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function optionsHandler() {
  // 超过上限必须说出来，不能静默截断 —— 下拉框缺项比报错更难查。
  // count 一起进 Promise.all：它原本串行跟在后面，等于白等一次往返。
  const [warehouses, partners, products, productsTotal, specRows] = await Promise.all([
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
    // 型号 / CPU / 显卡的下拉候选。**不筛 active**：停用的型号在库里可能还有机器，
    // 库位查询要能按它查历史，候选缺项会让人以为"系统里没这个型号"。
    prisma.product.findMany({
      orderBy: { name: 'asc' },
      take: SPEC_OPTIONS_LIMIT + 1,
      select: { name: true, cpu: true, gpu: true },
    }),
  ]);

  const productsTruncated = products.length > PRODUCTS_OPTIONS_LIMIT;
  const specsTruncated = specRows.length > SPEC_OPTIONS_LIMIT;
  const specPool = specsTruncated ? specRows.slice(0, SPEC_OPTIONS_LIMIT) : specRows;
  return {
    warehouses,
    partners,
    products: productsTruncated ? products.slice(0, PRODUCTS_OPTIONS_LIMIT) : products,
    productsTotal,
    productsTruncated,
    specs: {
      models: uniqSorted(specPool.map((p) => p.name)),
      cpus: uniqSorted(specPool.map((p) => p.cpu)),
      gpus: uniqSorted(specPool.map((p) => p.gpu)),
      truncated: specsTruncated,
    },
  };
}
