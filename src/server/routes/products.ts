import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { badRequest, conflict, notFound, pageParams, paged, parse } from '../lib/http.js';
import { requirePermission } from '../lib/auth.js';
import { writeAudit } from '../lib/audit.js';
import { nextProductSku, specKeyOf } from '../lib/sku.js';

const productSchema = z.object({
  sku: z.string().trim().max(40).optional(),
  name: z.string().trim().min(1, '商品名称不能为空').max(120),
  brand: z.string().trim().max(60).optional().nullable(),
  model: z.string().trim().max(60).optional().nullable(),
  category: z.string().trim().max(60).optional().nullable(),
  cpu: z.string().trim().max(60).optional().nullable(),
  ram: z.string().trim().max(60).optional().nullable(),
  disk: z.string().trim().max(60).optional().nullable(),
  gpu: z.string().trim().max(60).optional().nullable(),
  screen: z.string().trim().max(60).optional().nullable(),
  color: z.string().trim().max(60).optional().nullable(),
  costCents: z.number().int().min(0).default(0),
  priceCents: z.number().int().min(0).default(0),
  minStock: z.number().int().min(0).default(0),
  remark: z.string().trim().max(500).optional().nullable(),
  extra: z.string().optional().nullable(),
  active: z.boolean().default(true),
});

export default async function productRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requirePermission('product:read') }, async (req) => {
    const q = req.query as Record<string, string>;
    const { page, pageSize, skip, take } = pageParams(q);

    const where: any = {};
    if (q.q) {
      where.OR = [
        { sku: { contains: q.q } },
        { name: { contains: q.q } },
        { brand: { contains: q.q } },
        { model: { contains: q.q } },
      ];
    }
    if (q.brand) where.brand = q.brand;
    if (q.active === '0') where.active = false;
    else if (q.active !== 'all') where.active = true;

    const [items, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          balances: { select: { qty: true } },
          _count: { select: { serials: true } },
        },
      }),
      prisma.product.count({ where }),
    ]);

    return paged(
      items.map((p) => ({
        ...p,
        stockQty: p.balances.reduce((s, b) => s + b.qty, 0),
        serialCount: p._count.serials,
        balances: undefined,
        _count: undefined,
      })),
      total,
      page,
      pageSize,
    );
  });

  /** 按品牌/型号自动生成 SKU，如 LN0001 */
  app.get('/next-sku', { preHandler: requirePermission('product:read') }, async () => {
    const seq = await prisma.sequence.findUnique({ where: { key: 'SKU' } });
    const next = (seq?.value ?? 0) + 1;
    return { sku: `LN${String(next).padStart(4, '0')}` };
  });

  app.get('/brands', { preHandler: requirePermission('product:read') }, async () => {
    const rows = await prisma.product.findMany({
      where: { brand: { not: null }, active: true },
      select: { brand: true },
      distinct: ['brand'],
      orderBy: { brand: 'asc' },
    });
    return rows.map((r) => r.brand).filter(Boolean);
  });

  app.get('/:id', { preHandler: requirePermission('product:read') }, async (req) => {
    const { id } = req.params as { id: string };
    const product = await prisma.product.findUnique({
      where: { id },
      include: {
        balances: { include: { warehouse: { select: { id: true, name: true } } } },
        _count: { select: { serials: true } },
      },
    });
    if (!product) throw notFound('商品不存在');
    return product;
  });

  app.post('/', { preHandler: requirePermission('product:write') }, async (req) => {
    const body = parse(productSchema, req.body);

    let sku = body.sku?.trim().toUpperCase() || '';
    if (!sku) {
      sku = await nextProductSku();
    }

    const exists = await prisma.product.findUnique({ where: { sku } });
    if (exists) throw conflict(`商品编码 ${sku} 已存在`);

    // 配置组合唯一（型号+CPU+显卡+内存+硬盘）：同配置重复建档 = 库存裂成两条，直接拦下并指路
    const specKey = specKeyOf({ model: body.name, cpu: body.cpu, gpu: body.gpu, ram: body.ram, disk: body.disk });
    const dup = await prisma.product.findUnique({ where: { specKey } });
    if (dup) throw conflict(`已存在相同配置的型号「${dup.name}」（${dup.sku}），请直接使用它，不要重复建档`);

    const product = await prisma.product.create({ data: { ...body, sku, specKey } });
    await writeAudit(req, { action: 'PRODUCT_CREATE', targetType: 'Product', targetId: product.id, detail: { sku, name: product.name } });
    return product;
  });

  app.put('/:id', { preHandler: requirePermission('product:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(productSchema.partial(), req.body);

    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) throw notFound('商品不存在');

    if (body.sku && body.sku !== existing.sku) {
      const dup = await prisma.product.findUnique({ where: { sku: body.sku } });
      if (dup) throw conflict(`商品编码 ${body.sku} 已被占用`);
    }

    // 改了任何一个参与组合的字段，都要重新算 specKey 并查重
    const touched = ['name', 'cpu', 'gpu', 'ram', 'disk'].some((k) => k in body);
    let specKey: string | undefined;
    if (touched) {
      specKey = specKeyOf({
        model: body.name ?? existing.name,
        cpu: body.cpu !== undefined ? body.cpu : existing.cpu,
        gpu: body.gpu !== undefined ? body.gpu : existing.gpu,
        ram: body.ram !== undefined ? body.ram : existing.ram,
        disk: body.disk !== undefined ? body.disk : existing.disk,
      });
      const clash = await prisma.product.findFirst({ where: { specKey, id: { not: id } } });
      if (clash) throw conflict(`改出来的配置和型号「${clash.name}」（${clash.sku}）重复，库存会混，不能保存`);
    }

    const product = await prisma.product.update({ where: { id }, data: { ...body, ...(specKey ? { specKey } : {}) } });
    await writeAudit(req, { action: 'PRODUCT_UPDATE', targetType: 'Product', targetId: id, detail: body });
    return product;
  });

  /** 停用/启用（有库存或在途业务时不允许停用） */
  app.post('/:id/toggle', { preHandler: requirePermission('product:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const product = await prisma.product.findUnique({ where: { id } });
    if (!product) throw notFound('商品不存在');

    if (product.active) {
      const inStock = await prisma.serialItem.count({ where: { productId: id, status: 'IN_STOCK' } });
      if (inStock > 0) throw conflict(`该商品还有 ${inStock} 台在库，不能停用`);
    }

    const updated = await prisma.product.update({ where: { id }, data: { active: !product.active } });
    await writeAudit(req, { action: product.active ? 'PRODUCT_DISABLE' : 'PRODUCT_ENABLE', targetType: 'Product', targetId: id });
    return updated;
  });
}
