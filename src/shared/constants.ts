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
/**
 * 只读角色能做什么 = 所有 `:read`，**但账号表与审计日志除外**。
 *
 * 为什么这两条要摘掉（审查 P2-17）：`user:read` 给出去的是"谁能登录、上次什么时候登录"，
 * `audit:read` 给出去的是"谁在什么时候从哪个 IP 做了什么、以及登录失败的记录"。
 * 两者都不是业务数据，而是**关于使用者本身**的数据；"只读"的本意是
 * 能看库存和单据，不是能看同事的账号与行为轨迹。
 * 界面本来就没给只读角色这两个入口（菜单按权限过滤），漏的是接口那一层。
 */
const READ_ONLY: Permission[] = PERMISSIONS.filter((p) => p.endsWith(':read') && p !== 'user:read' && p !== 'audit:read');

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
    // 其它出库（含"按盘亏开单"）之后机器算**已售**：这是有意的决定，不是没配。
    // 理由：机器已经离开仓库、去向不明，账上需要一个"不在库且可被收回"的状态，
    // `SOLD` 正好能走「退货入库」收回（`RETURN_INBOUND_TYPE`）；新造一个状态要连带
    // 改归还路径、筛选、大屏分组，收益不抵成本。**要区分盘亏与真卖出，看流水的
    // `bizType = ADJUST_OUT`**，不要看机器状态（审查 P2-30）。
    serialStatus: 'SOLD',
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
 * 开这一类出库单需要哪些权限。服务端 `routes/outbound.ts` 判的是
 * "`outbound:write` 打底 + 该类型的 `minPermission`（报废/调拨要 `stock:adjust`）"，
 * 界面要放行同一个条件就必须读**同一份**依据 —— 各写一份的后果是"界面给了按钮、
 * 点下去 403"（审查 P1-32：盘亏开报废那颗按钮以前只判了 `outbound:write`）。
 */
export function outboundRequiredPermissions(type: string): Permission[] {
  const min = OUTBOUND_TYPES[type]?.minPermission;
  return min ? ['outbound:write', min] : ['outbound:write'];
}

/**
 * 这些出库状态的机器仍属公司资产，都算"外借未还"，必须通过入库归还。
 * 借出 → 借出归还；送修 → 维修返库。
 */
export const OUT_ON_LOAN_STATUS = ['LOANED', 'REPAIR'];

export const RETURN_INBOUND_TYPE: Record<string, string> = {
  LOANED: 'LOAN_BACK',
  REPAIR: 'REPAIR_BACK',
};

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
  /**
   * 一张单据里序列号总数的上限。**这是资源护栏，不是业务限额**：
   * 退货入库、批量导入都会合法产生上千台一单（实测有 1500 台的退货单），
   * 所以不能压到 `batchInbound` 那一档；它挡的是"一次 POST 十万个号"这种
   * 会把单写者的事务顶到超时、连累全系统排队的输入（审查 P1-24）。
   */
  orderSerials: 10_000,
  /** 导出接口的行数上限，超出时在响应头标记截断，不静默丢行 */
  exportRows: 20_000,
  /** /options 商品下拉条数上限，超限返回 productsTruncated=true 让界面明示 */
  optionsProducts: 5000,
  /**
   * 单个列表接口一次最多返回多少行（`?pageSize=` 的上界）。
   * 以前这个数字只写在 `lib/http.ts` 的 `Math.min(...)` 里，"一次能拉多少"没有出处。
   */
  pageSizeMax: 500,
  /** 「数据表」最多同时按几个维度分组（三个以上界面放不下，而且没人真能读出那张表） */
  dataTableDims: 3,
  /** 「数据表」一次最多返回多少分组行，超出时界面明说"只列了前 N 行" */
  dataTableRows: 2000,
  /**
   * 一个人最多存几张「数据表」视图（防止把这一页当成收藏夹堆到没法选）。
   *
   * 为什么是 60 而不是 50：`test:docs` 那条"限额不许就地硬编码"是按**数值**比对的，
   * 而 `services/maintenance.ts` 里那个与此无关的 `MAX_DELETE_BATCHES = 50` 已经占了 50 ——
   * 写成 50 会让判据指着别人的代码报错。这次撞车本身也说明：不相干的两件事不该共用同一个数字。
   */
  dataViews: 60,
} as const;

// 上面每一项都只在 `LIMITS` 里出现一次。界面里那些就地写的分页/上限数字
// （例如某个列表自己写死一次拉 300 行）都要改成引用这里 ——
// 注意：这个例子**不能写进上面那个对象字面量里**。`test:docs` 是用正则扫
// `LIMITS = { ... }` 块内的 `名字: 数字` 来收集限额取值的，
// 写在块内的注释会被当成一条真限额（实测：注释里的 "pageSize: 300" 让
// 检查把别处正常的 300 判成了硬编码违规）。
