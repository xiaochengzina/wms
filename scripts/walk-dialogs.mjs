/**
 * 笔 2 之一：**弹窗 / 抽屉枚举表** + **全站弹窗登记台账**。
 *
 * 笔 1 的台账有个明写着的盲点：没人打开过的弹窗，它里面的控件压根不进台账 ——
 * 而那正是缺陷最密的地方（编辑串值、限容回填、日期默认值这些 bug 全都住在弹窗里）。
 * `DIALOGS` 的作用就是"把每页的门窗都推开看一眼"：
 * 打开 → 把弹窗里的控件登记进台账 → 关掉（**一律取消，不提交**）。
 *
 * `row: true` 表示入口在表格某一行的操作列里（不是页面级的按钮）；
 * `row: 'link'` 表示那一行的操作是 `Typography.Link`（渲染成没有 href 的 `<a>`，
 * `getByRole('button')` 数到 0 —— ui-check 在盘点列表的「作废」上踩过同一个坑）。
 * `aria` 给纯图标按钮（可见文本为空，只能按 aria-label 认），`menu` 给藏在顶栏
 * 账号下拉里的入口（触发体的 aria-label），`tab: true` 是标签页不是弹窗。
 * `contains` 是弹窗里必须出现的字样：打不开、或打开的是另一个弹窗，都要红。
 *
 * ------------------------------------------------------------------
 *
 * `POPUP_COVER` 管的是另一半问题：**新增一个弹窗却忘了登记到任何自检里，过去不会红** ——
 * 台账只会少几个控件，而少掉的正好是没人碰过的那一间房。现在由
 * `npm run test:conventions` 第 16 条把这张表和源码对账：
 * `web/src` 里每出现一处 `<Modal>` / `<Drawer>` / `modal.confirm(` / `modal.warning(`，
 * 对应文件就必须在这里登记，且条数要对上；`by` 里每个说法都是**可机械验证的引用**
 * （`DIALOGS:` 查本表、`UI:` 查 ui-check 的步名、`MOBILE:` 查 mobile-check 的步名、
 * `CHECK:` 查那条自检脚本里是否出现该控件名、`FORBID:` 查下面的禁点名单），
 * 写不出引用的就只能写成 `gap`，而 gap 每次跑都会被打印出来。
 */

export const DIALOGS = [
  // 收货入库
  { page: '/inbound', opener: '客户退货入库', contains: '只收「已售出」的机器' },
  // 库位管理：两个页面级弹窗 + 行内编辑 + 另一个标签页
  // （行内「删除」不在这里点 —— 它在下面的禁点名单里；那条确认框由 ui-check 的 location-crud 验）
  { page: '/locations', opener: '新增库位', contains: '库位' },
  { page: '/locations', opener: '按序列号移位', contains: '序列号' },
  { page: '/locations', opener: '编辑', row: true, contains: '库位' },
  { page: '/locations', opener: '仓库与库位档案', tab: true, contains: '仓库' },
  // 盘点
  { page: '/stocktake', opener: '新建盘点', contains: '仓库' },
  // 账号 / 客户（危险操作只开确认框，然后取消）
  { page: '/users', opener: '新增用户', contains: '用户名' },
  { page: '/users', opener: '编辑', row: true, contains: '姓名' },
  { page: '/users', opener: '重置密码', row: true, contains: '密码' },
  { page: '/users', opener: '停用', row: true, contains: '停用' },
  { page: '/customers', opener: '新增客户', contains: '名称' },
  { page: '/customers', opener: '编辑', row: true, contains: '客户' },
  { page: '/customers', opener: '停用', row: true, contains: '停用' },
  // 出入库记录：详情抽屉 + 作废确认 + 第二个标签页
  { page: '/history', opener: '详情', row: true, contains: '单号' },
  { page: '/history', opener: '作废', row: true, contains: '作废' },
  { page: '/history', opener: '库位移动记录', tab: true, contains: '库位' },
  // 待还清单：归还 / 续借两个弹窗
  { page: '/loans', opener: '归还', row: true, contains: '库位' },
  { page: '/loans', opener: '续借', row: true, contains: '日期' },
  // 系统设置：另两个标签页（「立即备份」是**动作**不是弹窗，归 walk-flows 那条去核对文件数 +1；
  // 恢复 / 升级那两块**不碰**，见下面的禁点名单）
  { page: '/settings', opener: '系统状态', tab: true, contains: '系统' },
  { page: '/settings', opener: '审计日志', tab: true, contains: '操作' },
  // 备份那一页是系统设置的**默认标签**，走查停在别的标签上时它从没被切回来点过一次
  { page: '/settings', opener: '数据备份', tab: true, contains: '自动备份' },
  // 库存大屏：点一个有货的库位格 → 库位明细弹窗
  { page: '/screen', openerCell: '库位 A-01-01', contains: '序列号' },
  // 单据中心顶栏的批量补打标签（纯图标按钮）。入口从顶栏搬过来之后，
  // 这个弹窗有整整一段时间没有任何自检点开过 —— 它里面的"查不到的号单独列出"那段就是缺陷候选
  { page: '/machine', aria: '补打标签', contains: '已识别' },
  // 顶栏账号下拉里的两个：修改密码（表单校验 + 改完会不会把人踢下线）与退出登录（确认框）。
  // 这两只控件住在全站外壳（AppShell）里，所以台账记到 `@header` 名下，不跟"当时停在哪个页面"走。
  // 退出登录放**最后一条**：万一那一下取消没点到，真登出会把后面的枚举一起带走
  { page: '/screen', scope: '@header', menu: '账号菜单', opener: '修改密码', contains: '原密码' },
  { page: '/screen', scope: '@header', menu: '账号菜单', opener: '退出登录', contains: '确定要退出当前账号吗' },
];

/**
 * 明确**不打开**的东西，写在这里而不是默默漏掉：
 * 恢复数据 / 选择升级包 / 回到上一版 / 真删除备份文件 —— 这四条要么会改库、要么会起停进程，
 * 它们的界面表现由 `ui-check` 的 `settings-backup`、`upgrade-card` 两步用替身目录去验。
 */
export const WALK_ASK = ['恢复数据', '选择升级包', '回到上一版', '删除'];

/**
 * 全站弹窗登记台账。`src` 是相对仓库根的文件路径，`n` 必须等于该文件里
 * `<Modal>` / `<Drawer>` / `<Popconfirm>` / `modal.confirm(` / `modal.warning(` 的出现次数，
 * `what` 逐条说清每个弹窗是什么（条数也要等于 `n`），`by` 说清谁在守它。
 * 只有确实没人守的才写 `gap`，写的是"为什么暂时不守"，不是"以后再说"。
 */
export const POPUP_COVER = [
  // ---------------------------------------------------------------- 组件
  {
    src: 'web/src/components/CameraScanner.tsx',
    n: 1,
    what: ['相机扫码弹窗（摄像头预览 + 二维码模式切换）'],
    by: ['CHECK:camera-check.mjs:相机扫码', 'CHECK:qr-scan-check.mjs:相机扫码'],
  },
  {
    src: 'web/src/components/LabelReprintButton.tsx',
    n: 1,
    what: ['批量补打标签（扫/贴一串号 → 查不到的单列）'],
    by: ['DIALOGS:/machine:补打标签', 'FLOW:补打标签：扫两个号'],
  },
  {
    src: 'web/src/components/LocateModal.tsx',
    n: 1,
    what: ['「这台机器在库位 …」定位结果窗'],
    by: ['UI:screen-locate', 'UI:return-locate', 'DIALOGS:/screen:库位 A-01-01'],
  },
  {
    src: 'web/src/components/RestoreCard.tsx',
    n: 2,
    what: ['恢复前要求输入确认短语的警告', '恢复已开始、服务正在重启的提示'],
    by: ['FORBID:恢复数据', 'UI:settings-backup'],
    gap: '第二条只在服务真的开始重启那一刻出现，界面自检用替身目录跑恢复流程，不点开它',
  },
  {
    src: 'web/src/components/UpgradeCard.tsx',
    n: 3,
    what: ['检查升级包不通过时的警告', '「回到上一版」的确认框', '退回已开始、服务正在重启的提示'],
    by: ['FORBID:回到上一版', 'UI:upgrade-card'],
    gap: '两条"服务正在重启"的提示发生在真换文件之后，界面自检刻意不点「执行升级」（会把临时实例换成别的版本）',
  },

  // ---------------------------------------------------------------- 收货入库
  {
    src: 'web/src/pages/inbound/ReturnModal.tsx',
    n: 1,
    what: ['客户退货入库弹窗'],
    by: ['DIALOGS:/inbound:客户退货入库', 'UI:return-modal'],
  },
  {
    src: 'web/src/pages/inbound/useInboundState.tsx',
    n: 1,
    what: ['作废草稿入库单的确认框'],
    // 界面上没有"只建单不确认"的入口，所以临时实例里默认没有草稿行；
    // ui-check 的 inbound-drafts 先用接口建一张再点这一列的「作废」，取消后断言单据仍是 DRAFT
    by: ['UI:inbound-drafts', 'FLOW:草稿那一行'],
  },

  // ---------------------------------------------------------------- 出库
  {
    src: 'web/src/pages/outbound/useOutboundState.tsx',
    n: 1,
    what: ['「确认出库 N 台」的提交前确认框'],
    by: ['UI:outbound-submit', 'UI:outbound-transfer'],
  },

  // ---------------------------------------------------------------- 库位
  {
    src: 'web/src/pages/locations/LocationFormModal.tsx',
    n: 1,
    what: ['新建 / 编辑库位（同一组件两态）'],
    by: ['DIALOGS:/locations:新增库位', 'DIALOGS:/locations:编辑', 'UI:location-crud'],
  },
  {
    src: 'web/src/pages/locations/MoveBySnModal.tsx',
    n: 1,
    what: ['按序列号移位弹窗'],
    by: ['DIALOGS:/locations:按序列号移位', 'UI:locations-snmove'],
  },
  {
    src: 'web/src/pages/locations/MoveModal.tsx',
    n: 1,
    what: ['「移动 N 台机器」（勾选整库位后批量移位）'],
    by: ['UI:location-move', 'FLOW:库位全周期'],
  },
  {
    src: 'web/src/pages/locations/WarehouseFormModal.tsx',
    n: 1,
    what: ['新建 / 编辑仓库（同一组件两态）'],
    by: ['UI:warehouses-crud'],
  },
  {
    src: 'web/src/pages/locations/useLocationsState.tsx',
    n: 3,
    what: ['删除库位的确认框', '停用库位的确认框', '停用仓库的确认框'],
    by: ['FORBID:删除', 'UI:location-delete', 'UI:warehouses-crud', 'FLOW:仓库档案展开一行'],
  },

  // ---------------------------------------------------------------- 盘点
  {
    src: 'web/src/pages/stocktake/CreateStocktakeModal.tsx',
    n: 1,
    what: ['新建盘点弹窗'],
    by: ['DIALOGS:/stocktake:新建盘点', 'UI:stocktake'],
  },
  {
    src: 'web/src/pages/stocktake/StocktakeDrawer.tsx',
    n: 1,
    what: ['盘点执行抽屉（扫码 / 三个页签 / 结束）'],
    by: ['UI:stocktake'],
  },
  {
    src: 'web/src/pages/stocktake/useStocktakeState.tsx',
    n: 3,
    what: ['把未盘到的机器开成盘亏出库单的确认框', '「结束盘点？」确认框', '「作废盘点单？」确认框'],
    // 作废那一条 ui-check 是真点的（收尾时把自己的自检单作废掉）；
    // 另两条要先在抽屉里扫过码、或已经报完盘亏才有意义
    by: ['UI:stocktake', 'FLOW:盘点抽屉'],
  },

  // ---------------------------------------------------------------- 单据中心（改一台机器的档案）
  {
    src: 'web/src/pages/machine/EditMachineDrawer.tsx',
    n: 1,
    what: ['「修改这台机器」抽屉（换绑型号 + 本机成本/备注 + 改动原因）'],
    // 抽屉的入口在"查到某台机器之后"才出现，弹窗枚举那一段没有 SN 可查（它不知道要查哪一台），
    // 所以由 ui-check 的 machine-edit（admin）与走查那条仓管真动作流程各从头到尾走一遍：
    // 填 → 预览 → 保存 → 履历看得见旧值 → 退回。两档都要，是因为入口的可见性跟着权限走。
    by: ['UI:machine-edit', 'FLOW:改一台机器的配置'],
  },
  {
    src: 'web/src/pages/Machine.tsx',
    n: 1,
    what: ['「退回这次之前」的确认框（说清之后又被人改过会拒绝，而不是悄悄盖掉）'],
    by: ['UI:machine-edit', 'FLOW:改一台机器的配置'],
  },

  // ---------------------------------------------------------------- 历史 / 客户 / 账号
  {
    src: 'web/src/pages/history/FlowTab.tsx',
    n: 1,
    what: ['作废出入库单的确认框（红冲说明）'],
    by: ['DIALOGS:/history:作废', 'UI:history'],
  },
  {
    src: 'web/src/pages/history/OrderDrawer.tsx',
    n: 1,
    what: ['单据详情抽屉'],
    by: ['DIALOGS:/history:详情', 'UI:history-drawer'],
  },
  {
    src: 'web/src/pages/Customers.tsx',
    n: 2,
    what: ['新增 / 编辑客户弹窗', '停用（或重新启用）客户的确认框'],
    by: ['DIALOGS:/customers:新增客户', 'DIALOGS:/customers:编辑', 'DIALOGS:/customers:停用', 'FLOW:客户管理'],
  },
  {
    src: 'web/src/pages/Users.tsx',
    n: 2,
    what: ['新增 / 编辑用户弹窗', '设置新密码的弹窗'],
    // 第二个要先在确认框里点「继续重置」才会出现，弹窗枚举一律取消，所以由真动作流程走到底
    by: ['DIALOGS:/users:新增用户', 'DIALOGS:/users:编辑', 'UI:users-crud', 'FLOW:账号全周期'],
  },
  {
    src: 'web/src/pages/users/useUsersState.tsx',
    n: 2,
    what: ['重置密码前的后果说明确认框', '停用账号的确认框'],
    by: ['DIALOGS:/users:重置密码', 'DIALOGS:/users:停用', 'FLOW:账号全周期'],
  },
  {
    src: 'web/src/pages/settings/BackupSection.tsx',
    n: 1,
    what: ['删除备份文件的确认框'],
    by: ['FORBID:删除', 'UI:settings-backup', 'FLOW:备份文件'],
    // 枚举段仍然一律不点它（`WALK_ASK`）；真点的是「备份文件」那条流程，
    // 而它删的是**自己刚用「立即备份」建出来的那一份**——不碰别人的备份，所以在真实例上跑也安全
    gap: '只有"删除自己刚建的那份"这一条路径被真点过；删除列表里已存在的旧备份没人点（那是不该做的动作）',
  },
  {
    src: 'web/src/pages/loans/LoanModals.tsx',
    n: 2,
    what: ['归还机器的弹窗', '续借的弹窗'],
    by: ['DIALOGS:/loans:归还', 'DIALOGS:/loans:续借', 'UI:loans-flow', 'FLOW:归还一台'],
  },
  {
    src: 'web/src/pages/screen/ScreenModals.tsx',
    n: 1,
    what: ['库位明细弹窗（这一格有哪些机器）'],
    by: ['DIALOGS:/screen:库位 A-01-01', 'UI:screen-location', 'UI:screen-detail-truth', 'FLOW:大屏每个格子都点得开'],
  },

  // ---------------------------------------------------------------- 外壳
  {
    src: 'web/src/ui/AppShell.tsx',
    n: 3,
    what: ['退出登录的确认框', '手机端导航抽屉', '修改密码弹窗'],
    by: ['DIALOGS:/screen:修改密码', 'DIALOGS:/screen:退出登录', 'MOBILE:drawer'],
  },
];
