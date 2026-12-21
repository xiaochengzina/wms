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
  /**
   * 撤销已确认单据（入库 / 出库都算）。
   *
   * 为什么单独一档：以前它和 outbound:write / inbound:write 同档，而**销售角色就有
   * outbound:write** —— 于是销售可以在无人复核的情况下撤销别人确认的出库单、把库存反向冲回来，
   * 等于"开单的人"和"改账的人"是同一个权限。撤销不是"删掉刚才点错的那一下"：
   * 它产生反向流水并改变机器状态，是要有人负责的动作。
   */
  'order:cancel',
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
    // 仓管才是发现扫错码、点错单的那个人，撤销留给 TA；销售没有（见 order:cancel 的注释）
    'order:cancel',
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
  /**
   * 开这种单需要的**最低**权限；不填就等于该类型自带的那一档 :write。
   *
   * 放在这里和 requiresPartner / requiresTargetWarehouse 同一个理由：一条规则有多个消费者
   * （服务端建单校验、界面要不要把按钮藏起来、模糊测试要不要换身份下单），
   * 抄三份就一定有人漏一处。
   */
  minPermission?: Permission;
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
    // 不可逆：报废之后这台机器只能靠撤销单据回来，不该由"只能开单"的角色独立完成
    minPermission: 'stock:adjust',
  },
  TRANSFER: {
    label: '调拨',
    requireSn: true,
    requiresTargetWarehouse: true,
    description: '调到其它仓库',
    // 跨仓搬账、两腿流水必须同时成立，出错要有人核对
    minPermission: 'stock:adjust',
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

/**
 * 流水 `bizType` 的中文名 —— 「单据中心」的履历时间轴靠它把 `PURCHASE_IN` 翻成"采购入库"。
 *
 * 大部分由两张映射表反向推出来（单据类型的中文名已经在那儿了，不在这里重抄一遍），
 * 只有三处必须单独交代：撤销腿、以及调拨的两条腿（入库单里没有 TRANSFER 这个类型，
 * 名字只能由流水自己说）。
 *
 * 类型写成 `Record<BizTypeValue, string>` 是故意的：**新增流水类型却没配中文名 = 编译错误**，
 * 而不是界面上赫然显示一个 `SCRAP_OUT_X` 让人猜。
 */
type InboundBizValue = (typeof INBOUND_BIZ_TYPE)[keyof typeof INBOUND_BIZ_TYPE];
type OutboundBizValue = (typeof OUTBOUND_BIZ_TYPE)[keyof typeof OUTBOUND_BIZ_TYPE];
export type BizTypeValue = InboundBizValue | OutboundBizValue | 'REVERSE_IN' | 'REVERSE_OUT'
  /**
   * 机器换绑到另一个型号时的那一对腿。它们**不属于任何单据**（改档案不是一个业务单据），
   * 由 `services/stock/respec.ts` 直接写，bizNo 存的是变更批次号（= `SerialEdit.batch`）。
   * 只有这台机器当时**在库**才写：不在库的机器对这个型号的净贡献本来就是 0，
   * 硬补一对反而会把 A 条对账（流水重算 vs 余额）弄错。
   */
  | 'RESPEC_IN' | 'RESPEC_OUT';

export const BIZ_TYPE_LABELS: Record<BizTypeValue, string> = {
  ...Object.fromEntries(
    Object.entries(INBOUND_BIZ_TYPE).map(([k, v]) => [v, INBOUND_TYPES[k]?.label ?? (k === 'TRANSFER' ? '调拨转入' : k)]),
  ),
  ...Object.fromEntries(
    Object.entries(OUTBOUND_BIZ_TYPE).map(([k, v]) => [v, OUTBOUND_TYPES[k]?.label ?? (k === 'TRANSFER' ? '调拨转出' : k)]),
  ),
  // 撤销不是一种业务，是对某一笔的反向冲销；名字必须自己说清"撤销了什么"
  REVERSE_IN: '撤销入库',
  REVERSE_OUT: '撤销出库',
  // 改档案带出来的账：履历里这两条负责"台数为什么从旧型号挪到新型号"，
  // 「这台机器以前是什么配置」由 SerialEdit 那张表说（字段口径见 shared/serial-edit.ts）
  RESPEC_IN: '换绑型号（转入）',
  RESPEC_OUT: '换绑型号（转出）',
} as Record<BizTypeValue, string>;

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

/**
 * 破坏性操作的逐字确认口令。**只在这里定义一份**：界面文案与后端比对的是同一个字符串，
 * 抄两份的结果是"界面放开、后端 400"（和 `LIMITS`、`specLine` 管的是同一类病）。
 * （原来还有一个「升级系统」口令住在 `src/shared/upgrade.ts`，随小包升级功能一起移除了。）
 */
export const RESTORE_PHRASE = '恢复数据';

export const PAGINATION = {
  defaultPageSize: 20,
  pageSizes: [20, 50, 100, 200],
};

/**
 * 各类**上限**的唯一出处。
 *
 * 为什么收在这里：`500` 以前写着三份 —— 后端 `z.array().max(500)` 两处、前端
 * `MAX_RESOLVE = 500` 一处；`20000` 写着两份（后端 `EXPORT_LIMIT`、前端 `EXPORT_MAX`）。
 * 前后端各抄一份数字的后果和"各抄一份业务规则"完全一样：**改一处忘另一处，
 * 就是界面放行、后端 400**（或者反过来：界面拦住了一批本来能过的请求）。
 * 界面文案里的"一次最多 N 台"也从这里取，不再写死。
 *
 * 注意别和 `z.string().max(500)`（备注字数）混了 —— 那个 500 是文本长度，不是这批数字。
 */
export const LIMITS = {
  /** 翻页深度上限：`?page=999999` 直接 400，要遍历请用筛选或导出 */
  pageDepth: 10_000,
  /** 一次核对/移动多少个序列号（扫码枪一批的上限） */
  serialResolve: 500,
  /** 盘点一次登记多少条扫码结果 */
  stocktakeScan: 2000,
  /** 批量入库一次最多多少台（粘贴多行 → 一张单） */
  batchInbound: 500,
  /** 导出接口的行数上限，超出时在响应头标记截断，不静默丢行 */
  exportRows: 20_000,
  /** /options 商品下拉条数上限，超限返回 productsTruncated=true 让界面明示 */
  optionsProducts: 5000,
  /**
   * 单个列表接口一次最多返回多少行（`?pageSize=` 的上界）。
   * 以前这个数字只写在 `lib/http.ts` 的 `Math.min(...)` 里，"一次能拉多少"没有出处。
   */
  pageSizeMax: 500,
} as const;

// 上面每一项都只在 `LIMITS` 里出现一次。界面里那些就地写的分页/上限数字
// （例如某个列表自己写死一次拉 300 行）都要改成引用这里 ——
// 注意：这个例子**不能写进上面那个对象字面量里**。`test:docs` 是用正则扫
// `LIMITS = { ... }` 块内的 `名字: 数字` 来收集限额取值的，
// 写在块内的注释会被当成一条真限额（实测：注释里的 "pageSize: 300" 让
// 检查把别处正常的 300 判成了硬编码违规）。
