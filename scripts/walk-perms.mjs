/**
 * 页内控件的权限收口表 —— 走查的"角色 × 页面"矩阵只证明了两件事：
 * 菜单里有没有这一页、直达 URL 会不会 403。**这一页里面的按钮按不按权限出现，以前没人测**：
 * 前端漏一个 `canWrite &&` 不会让任何流程失败，只会让"只读角色能点写入按钮"这种问题
 * 一路活到用户手里（后端还有一道 `requirePermission`，所以症状不是"改动了数据"，
 * 而是"按钮点得动、报一个看不懂的 403"—— 比真出事更难查）。
 *
 * 每一条都写清了界面在哪一行做这个判断（改动那行代码 = 这条断言该红）。
 * `mode`：
 *  - `absent` —— 没权限时这个控件**不该出现在 DOM 里**；
 *  - `disabled` —— 控件在，但没权限时必须是禁用态（这种写法在入库页是故意的：
 *    表单要能让只读角色看一眼）。
 */
export const PERMISSION_CONTROLS = [
  {
    // `Users.tsx` 的 `extra`：`{writable && <Button>新增用户</Button>}`
    // 这条最值钱：ADMIN 与 MANAGER 都能进这一页（都有 `user:read`），差别只在这个按钮上
    page: '/users', perm: 'user:write', kind: '按钮', label: '新增用户', mode: 'absent',
  },
  {
    // `Customers.tsx:224` `{canWrite && ...}`，`canWrite = can('partner:write')`
    page: '/customers', perm: 'partner:write', kind: '按钮', label: '新增客户', mode: 'absent',
  },
  {
    // `Stocktake.tsx:30` `s.canAdjust && ...`，`canAdjust = can('stock:adjust')`
    page: '/stocktake', perm: 'stock:adjust', kind: '按钮', label: '新建盘点', mode: 'absent',
  },
  {
    // `Inbound.tsx:233` `disabled={!canWrite || ...}`，`canWrite = can('inbound:write')`
    page: '/inbound', perm: 'inbound:write', kind: '按钮', label: '确认入库', mode: 'disabled',
  },
];
