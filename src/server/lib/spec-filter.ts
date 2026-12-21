import type { Prisma } from '@prisma/client';

/**
 * 配置筛选的唯一一份谓词构造器。
 *
 * 为什么要有这个文件：库位查询（`/stock/serials`）早就按「型号名 / CPU / 显卡 / 内存 / 硬盘」
 * 模糊筛机器了，专项盘点要的是同一件事。各写一份的后果是**同一个词在两个页面筛出不同机器**——
 * 而"库位查询找得到的机器，专项盘点说没有"这种矛盾不会报错，只会让人以为系统漏了。
 *
 * 口径与库位查询逐字一致：`model` 匹配的是 `Product.name`（型号名），其余四个匹配各自列，
 * 全部 `contains` + 去首尾空格。
 */
export interface SpecFilter {
  model?: string | null;
  cpu?: string | null;
  gpu?: string | null;
  ram?: string | null;
  disk?: string | null;
}

const filled = (v: unknown) => String(v ?? '').trim();

/** 是否填了任何一项筛选条件（全空 = 不是专项盘点） */
export function hasSpecFilter(f: SpecFilter): boolean {
  return Object.values(f).some((v) => filled(v) !== '');
}

/** 去掉首尾空格后的筛选条件；全空时返回 null（表示不启用专项） */
export function normalizeSpecFilter(f: SpecFilter): SpecFilter | null {
  const out: SpecFilter = {
    model: filled(f.model) || null,
    cpu: filled(f.cpu) || null,
    gpu: filled(f.gpu) || null,
    ram: filled(f.ram) || null,
    disk: filled(f.disk) || null,
  };
  return hasSpecFilter(out) ? out : null;
}

/** 拼成 Prisma 的 Product 关联过滤；没有条件时返回空对象（调用方自己判断要不要挂上） */
export function specProductWhere(f: SpecFilter): Prisma.ProductWhereInput {
  const w: Prisma.ProductWhereInput = {};
  const model = filled(f.model);
  const cpu = filled(f.cpu);
  const gpu = filled(f.gpu);
  const ram = filled(f.ram);
  const disk = filled(f.disk);
  if (model) w.name = { contains: model };
  if (cpu) w.cpu = { contains: cpu };
  if (gpu) w.gpu = { contains: gpu };
  if (ram) w.ram = { contains: ram };
  if (disk) w.disk = { contains: disk };
  return w;
}

/** 这台机器的实际配置（拦下"不在本次专项范围"的那台时，提示要说得出它是什么） */
export function specLabel(p?: { name?: string | null; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null } | null): string {
  if (!p) return '未知配置';
  return [p.name, p.cpu, p.gpu, p.ram, p.disk].filter(Boolean).join(' · ');
}
