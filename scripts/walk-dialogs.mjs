/**
 * 笔 2 之一：**弹窗 / 抽屉枚举表**。
 *
 * 笔 1 的台账有个明写着的盲点：没人打开过的弹窗，它里面的控件压根不进台账 ——
 * 而那正是缺陷最密的地方（编辑串值、限容回填、日期默认值这些 bug 全都住在弹窗里）。
 * 这张表的作用就是"把每页的门窗都推开看一眼"：
 * 打开 → 把弹窗里的控件登记进台账 → 关掉（**一律取消，不提交**）。
 *
 * `row: true` 表示入口在表格某一行的操作列里（不是页面级的按钮）。
 * `contains` 是弹窗里必须出现的字样：打不开、或打开的是另一个弹窗，都要红。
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
  // 库存大屏：点一个有货的库位格 → 库位明细弹窗
  { page: '/screen', openerCell: '库位 A-01-01', contains: '序列号' },
];

/**
 * 明确**不打开**的东西，写在这里而不是默默漏掉：
 * 恢复数据 / 选择升级包 / 回到上一版 / 真删除备份文件 —— 这四条要么会改库、要么会起停进程，
 * 它们的界面表现由 `ui-check` 的 `settings-backup`、`upgrade-card` 两步用替身目录去验。
 */
export const WALK_ASK = ['恢复数据', '选择升级包', '回到上一版', '删除'];
