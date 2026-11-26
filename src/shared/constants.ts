/**
 * 前后端共享的常量与类型定义。
 * 这里是"业务语义"的唯一出处：界面上的中文标签、权限判断、单据状态机都从这里取，
 * 后期新增业务类型时只需在这里加一条，前后端自动获得支持。
 */

// ------------------------------------------------------------------ 角色与权限

export const ROLES = ['ADMIN', 'MANAGER', 'WAREHOUSE', 'SALES', 'VIEWER'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  ADMIN: '系统管理员',
  MANAGER: '主管',
  WAREHOUSE: '仓管员',
  SALES: '销售',
  VIEWER: '只读用户',
};

export const PERMISSIONS = [
  'product:read',
  'product:write',
  'partner:read',
  'partner:write',
  'warehouse:read',
  'warehouse:write',
  'inbound:read',
  'inbound:write',
  'outbound:read',
  'outbound:write',
  'stock:read',
  'stock:adjust',
  'user:read',
  'user:write',
  'audit:read',
  'setting:write',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ALL: Permission[] = [...PERMISSIONS];
const READ_ONLY: Permission[] = PERMISSIONS.filter((p) => p.endsWith(':read'));

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  ADMIN: ALL,
  MANAGER: ALL.filter((p) => p !== 'user:write') as Permission[],
  WAREHOUSE: [
    'product:read',
    'partner:read',
    'warehouse:read',
    'warehouse:write',
    'inbound:read',
    'inbound:write',
    'outbound:read',
    'outbound:write',
    'stock:read',
    'stock:adjust',
  ],
  SALES: [
    'product:read',
    'partner:read',
    'partner:write',
    'warehouse:read',
    'inbound:read',
    'outbound:read',
    'outbound:write',
    'stock:read',
  ],
  VIEWER: READ_ONLY,
};

export function hasPermission(role: string | undefined | null, perm: Permission): boolean {
  if (!role) return false;
  const list = ROLE_PERMISSIONS[role as Role];
  return Array.isArray(list) && list.includes(perm);
}

// ------------------------------------------------------------------ 单据与库存状态

export const ORDER_STATUS: Record<string, { label: string; color: string }> = {
  DRAFT: { label: '草稿', color: 'default' },
  CONFIRMED: { label: '已确认', color: 'success' },
  CANCELLED: { label: '已作废', color: 'error' },
};

export const SERIAL_STATUS: Record<string, { label: string; color: string }> = {
  IN_STOCK: { label: '在库', color: 'success' },
  LOANED: { label: '借出', color: 'processing' },
  SOLD: { label: '已售', color: 'default' },
  REPAIR: { label: '维修中', color: 'warning' },
  SCRAP: { label: '已报废', color: 'error' },
  /** 采购入库单被撤销后的档案：SN 仍占用（保证全局唯一、追溯不断链），但不在任何库存口径里 */
  VOIDED: { label: '档案作废', color: 'default' },
};

/**
 * 每种"收回库存"类入库单，允许收回哪些状态的序列号 —— 按类型细分，不许混用。
 * 「借出归还」只能收借出的，「退货入库」只能收已售的；
 * 类型和状态对不上就是开错单（单据类型、流水 bizType、审计会全跟着错位）。
 */
export const RETURN_INBOUND_STATUS: Record<string, string[]> = {
  RETURN: ['SOLD'],
  LOAN_BACK: ['LOANED'],
  REPAIR_BACK: ['REPAIR'],
  OTHER: ['LOANED', 'REPAIR', 'SOLD'],
};

// ------------------------------------------------------------------ 入库类型

export interface BizTypeMeta {
  label: string;
  /** 该类型是否要求填写序列号 */
  requireSn: boolean;
  /** 该类型对应的默认往来单位类型 */
  partner?: 'SUPPLIER' | 'CUSTOMER';
  /**
   * 该类型**必须**挂往来单位（不管默认是哪一类）。
   * 放在这里而不是 routes/outbound.ts 的数组里，是因为这条规则有三处消费者：
   * 服务端校验、前端"客户"字段要不要变必填、模糊测试要不要造客户。
   * 以前是三份手抄的清单，改类型时必须记得改三处。
   */
  requiresPartner?: boolean;
  /** 该类型必须选目标仓库（目前只有调拨） */
  requiresTargetWarehouse?: boolean;
  /** 该类型出库后序列号应变成的状态（仅出库用） */
  serialStatus?: string;
  /** 出库后机器仍属公司资产，需要走入库归还（借出、送修） */
  requiresReturn?: boolean;
  description?: string;
}

/**
 * 单据类型的**唯一清单**：接口的 zod 枚举、界面下拉的选项、模糊测试随机取的类型都从这里来。
 * 加一种类型 = 在这里加一项，并在下面的元数据表里补上它 —— 漏了会编译报错
 * （靠的是文件末尾那句 `Record<InboundType, BizTypeMeta>` 完整性断言）。
 */
export const INBOUND_TYPE_KEYS = ['PURCHASE', 'RETURN', 'LOAN_BACK', 'REPAIR_BACK', 'OTHER'] as const;
export type InboundType = (typeof INBOUND_TYPE_KEYS)[number];

export const OUTBOUND_TYPE_KEYS = ['SALE', 'LOAN', 'REPAIR', 'SCRAP', 'TRANSFER', 'OTHER'] as const;
export type OutboundType = (typeof OUTBOUND_TYPE_KEYS)[number];

export const INBOUND_TYPES: Record<string, BizTypeMeta> = {
  PURCHASE: {
    label: '采购入库',
    requireSn: true,
    partner: 'SUPPLIER',
    description: '新机器进库，自动创建序列号档案',
  },
  RETURN: {
    label: '退货入库',
    requireSn: true,
    description: '客户退货，序列号需已存在',
  },
  LOAN_BACK: {
    label: '借出归还',
    requireSn: true,
    description: '借出的机器收回，状态恢复为在库',
  },
  REPAIR_BACK: {
    label: '维修返库',
    requireSn: true,
    description: '维修完成的机器重新入库',
  },
  // 注意这里**没有 TRANSFER**：跨仓移动是「调拨出库」一张单写完一出一进两条流水的，
  // 不存在"调拨入库单"这种东西。以前留着这个类型时，它的确认路径恒定失败
  // （RETURN_INBOUND_STATUS 里没有它），等于让人建出一张永远确认不了的死单。
  // 要加回来必须先想清楚：两腿流水归谁写、余额怎么对冲、撤销时另一腿怎么办。
  OTHER: {
    label: '其它入库',
    requireSn: true,
  },
};

// ------------------------------------------------------------------ 出库类型

export const OUTBOUND_TYPES: Record<string, BizTypeMeta> = {
  SALE: {
    label: '出库',
    requireSn: true,
    partner: 'CUSTOMER',
    requiresPartner: true,
    serialStatus: 'SOLD',
    description: '正常卖出，出库后不再回到仓库',
  },
  LOAN: {
    label: '借出',
    requireSn: true,
    partner: 'CUSTOMER',
    requiresPartner: true,
    serialStatus: 'LOANED',
    description: '',
    requiresReturn: true,
  },
  REPAIR: {
    label: '送修',
    requireSn: true,
    // 修机器的是"我方客户"关系里的往来单位，不是采购供应商：出库单挂供应商会被 routes/outbound.ts 拒掉，
    // 待还清单也靠这个字段显示"借给谁"。所以这里 partner 是 CUSTOMER，同时 requiresPartner 为真。
    partner: 'CUSTOMER',
    requiresPartner: true,
    serialStatus: 'REPAIR',
    description: '送厂维修，修好后要入库',
    requiresReturn: true,
  },
  SCRAP: {
    label: '报废',
    requireSn: true,
    serialStatus: 'SCRAP',
    description: '机器报废，永久出库',
  },
  TRANSFER: {
    label: '调拨',
    requireSn: true,
    requiresTargetWarehouse: true,
    description: '调到其它仓库',
  },
  OTHER: {
    label: '其它出库',
    requireSn: true,
  },
};

/** 完整性断言：清单里列了但元数据漏写，这一行直接编译报错（反过来漏在清单里则不会进接口枚举） */
const _INBOUND_META_COVERS_KEYS: Record<InboundType, BizTypeMeta> = INBOUND_TYPES;
const _OUTBOUND_META_COVERS_KEYS: Record<OutboundType, BizTypeMeta> = OUTBOUND_TYPES;
void _INBOUND_META_COVERS_KEYS;
void _OUTBOUND_META_COVERS_KEYS;

/** 这个出库类型必须挂往来单位吗（服务端校验、前端必填标记、测试造数共用同一个判断） */
export function outboundRequiresPartner(type: string): boolean {
  return !!OUTBOUND_TYPES[type]?.requiresPartner;
}

/** 这个出库类型必须选目标仓库吗 */
export function outboundRequiresTargetWarehouse(type: string): boolean {
  return !!OUTBOUND_TYPES[type]?.requiresTargetWarehouse;
}

/**
 * 这些出库状态的机器仍属公司资产，都算"外借未还"，必须通过入库归还。
 * 借出 → 借出归还；送修 → 维修返库。
 */
export const OUT_ON_LOAN_STATUS = ['LOANED', 'REPAIR'];

/** 这类状态要用哪种入库类型收回来 */
export const RETURN_INBOUND_TYPE: Record<string, string> = {
  LOANED: 'LOAN_BACK',
  REPAIR: 'REPAIR_BACK',
};

export const INBOUND_BIZ_TYPE = {
  PURCHASE: 'PURCHASE_IN',
  RETURN: 'RETURN_IN',
  LOAN_BACK: 'RETURN_IN_LOAN',
  REPAIR_BACK: 'REPAIR_IN',
  /**
   * 这不是"调拨入库单"的类型 —— 入库单据里没有 TRANSFER 这一种（见 INBOUND_TYPES 上方注释）。
   * 它是「调拨出库」那张单写进来的**第二条腿**（转入腿）的流水 bizType，
   * 由 confirmOutboundOrder 直接写，不经过任何入库单据。
   */
  TRANSFER: 'TRANSFER_IN',
  OTHER: 'ADJUST_IN',
} as const;

export const OUTBOUND_BIZ_TYPE = {
  SALE: 'SALE_OUT',
  LOAN: 'LOAN_OUT',
  REPAIR: 'REPAIR_OUT',
  SCRAP: 'SCRAP_OUT',
  TRANSFER: 'TRANSFER_OUT',
  OTHER: 'ADJUST_OUT',
} as const;

// ------------------------------------------------------------------ 工具

/** 分 -> 元（字符串，保留两位） */
export function centsToYuan(cents: number | null | undefined): string {
  const n = Number(cents ?? 0);
  return (n / 100).toFixed(2);
}

/** 元 -> 分（四舍五入到整数分） */
export function yuanToCents(yuan: number | string | null | undefined): number {
  const n = Number(yuan ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export const PAGINATION = {
  defaultPageSize: 20,
  pageSizes: [20, 50, 100, 200],
};
