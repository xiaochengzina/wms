# WMS 前端重构设计规范（Ant Design v6）

本文件是 UI 重构的唯一约定出处。所有新页面**从零编写**，不得沿用旧页面的 JSX、
内联样式或组件用法；旧页面只作为**功能需求文档**来读（接口、字段、交互流程）。

## 技术栈（已就绪，勿动）

- React 19 + TypeScript（`tsconfig.json` 已配好，别名 `@`→`web/src`、`@shared`→`src/shared`）
- **antd 6.7.2** + `@ant-design/icons` 6.3.4（v6 为准，见下文"v6 API 规则"）
- `@tanstack/react-query` v5 做数据层；`react-router-dom` v6 路由
- 全局主题在 `web/src/theme.ts`，全局样式在 `web/src/global.css`，**页面内禁止写魔法色值**；
  需要颜色时用 `theme.useToken()`，品牌常量从 `../theme` 引 `BRAND` / `CHART_COLORS`

## 固定基建（只 import，禁止修改这些文件）

> "禁止修改"管的是**绕开**：不要在页面里再写一套 `fetch`、再拼一份状态标签、再自建打印队列。
> 它不是"永远不许动"——基建自己出问题只能改在这里（2026-11-28 给 web 开
> `noUncheckedIndexedAccess` 时，`types.ts` 要补 `ScreenLocation`、`labelPrint.tsx` 要修一处
> 取下标，都绕不开）。动之前确认两件事：**有断言兜着**（单元测试或 `test:ui` 内容级断言），
> 以及**在 CHANGELOG 写清为什么必须在基建里改**。

| 文件 | 用途 |
| --- | --- |
| `web/src/api.ts` | `api.get/post/put/del`、`downloadFile`、`fmtDate`、`fmtDateTime`、`yuan`、`ApiError` |
| `web/src/types.ts` | 所有后端 DTO 类型 |
| `web/src/auth.tsx` | `useAuth()` → `{ user, roleLabel, can, logout, refresh }` |
| `web/src/version.ts` | `useVersion()` |
| `src/shared/constants.ts` | `SERIAL_STATUS`、`ORDER_STATUS`、`INBOUND_TYPES`、`OUTBOUND_TYPES`、`ROLES`、`ROLE_LABELS`、`PAGINATION` 等 |
| `web/src/ui/PageContainer.tsx` | 页面外壳（标题/描述/右侧操作区 + 入场动画） |
| `web/src/ui/Bits.tsx` | `SerialStatusTag` `OrderStatusTag` `SnText` `EmptyCell` `Money` `StatCard` |
| `web/src/components/CameraScanner.tsx` | 相机扫码（`<CameraScanner open onClose onDetect title? />`） |
| `web/src/components/LocateModal.tsx` | `<LocateModal hit miss onClose />` —— 「这台机器在哪一格」的结果弹窗，大字库位号。**库存大屏的扫码定位与收货入库的退货入库共用这一个**（2026-11-29 从 `pages/screen/ScreenModals.tsx` 整块搬来，JSX 与文案未改）；别再在页面里复制一份大字样式 |
| `web/src/components/SerialLabel.tsx` | 单张标签的渲染（`PrintLabel` 走 portal 进 `#print-root`，默认那张是预览）。尺寸、纸面行、字号档、三项开关全在 `label.ts`；几何与自适应在 `label-print/`（`label.css` + `fit.ts` + `build.ts` + `code93.ts` + `prefs.ts`）；`print.css` 只管打印隔离。**保持原样** |
| `web/src/labelPrint.tsx` | 全局打印队列（`LabelPrintProvider`、`labelOfSerial`），单据中心补打、批量补打与库位批量补打共用同一个引擎 |
| `web/src/queryKeys.ts` | `stockKey(...)` —— **库存派生视图的 queryKey 必须用它起头**；`STOCK_VIEWS` 只是给人看的目录，不再参与刷新逻辑 |
| `web/src/ui/pagination.ts` | `tablePagination({ page, pageSize, total, unit, setPage, setPageSize })` 与 `localPagination({ pageSize, unit })` —— **表格分页不许在页面里就地写**（`showSizeChanger` / `pageSizeOptions` / `showTotal` 三个键由 `test:conventions` 第 10 条拦）。量词留在调用方，行为收在这里 |
| `web/src/ui/SpecAutoComplete.tsx` | `SpecAutoComplete` —— 型号 / CPU / 显卡这类「下拉候选 + 仍可自由输入」的筛选框**只用它**。三件事收在里面：候选来自 `/options.specs`、子串过滤口径与后端 `contains` 一致、**回车交还给表单提交**（antd AutoComplete 会在 bubble 阶段先把高亮候选写进输入框，"输了前缀按回车"会变成"按第一条候选查"，所以必须捕获阶段拦；按过方向键则放行给 `onSelect`）。可放进 `Form.Item` 当自定义控件 |
| `web/src/hooks/useDebounced.ts` | `useDebounced(value, delay)` —— **边输边筛的框必须过它**（在库机型的初步筛选就是）。model-stats 每次要重算全部在库序列号，逐字符发请求等于自己给自己压测。只用于基本类型 |
| `web/src/refresh.ts` | `refreshStockViews(qc)` —— 动过库存的写操作成功后必须调它，不要在页面里各写各的 `invalidateQueries`。它只失效 `['stock']` 前缀，所以**新页面不需要在这里登记任何东西**，只要 key 用了 `stockKey()` 就自动被覆盖 |
| `web/src/ui/ExportButton.tsx` | `ExportButton` —— **所有导出入口只用它**（「导出 Excel」+ 小箭头选 CSV，菜单文案也在这里）。以前四个页面各写一遍，结果「在库机型」漂成蓝色主按钮 + 只写「导出」，用户看到的就是同一个功能长得不一样。`test:ui` 有断言盯着 |
| `web/src/hooks/useIsMobile.ts` | 移动端判断 |

## 页面结构规范

每个页面默认导出、无 props，统一用 `PageContainer` 包裹：

```tsx
<PageContainer
  title="库位查询"
  desc="一句话说清这页是干什么的（≤ 40 字）"
  extra={/* 页面级操作：新建 / 导出 / 刷新 */}
>
  ...内容
</PageContainer>
```

- **内容分卡片**：`<Card className="wms-card">`（无边框、柔和投影，radius 走全局 token 12）。
  筛选区一张卡、结果表格一张卡；表格卡用 `styles={{ body: { padding: 0 } }}` 让表格通栏。
- **数据列表页三板式**：筛选卡（Form + Row/Col 响应式栅格）→ 表格卡 → 弹窗（Modal/Drawer）编辑。
- 表格：`size="middle"`、`rowKey` 明确、`scroll={{ x: ... }}`、分页统一走 `tablePagination()`（见上表）。
- **1080p 下不许出现横向滚动条**（这台系统的主要目标分辨率）。判据是「表宽 ≤ 所在容器宽」，
  而 `scroll.x` 和**列宽合计**是两个独立的下限，任一超了就出滚动条，所以两个都要压进容器里。
  实测容器宽：通栏 1639（视口 1903 = 1920 减 Windows 经典滚动条 17，再减侧栏 216 与内容区内边距 48）、
  `Col lg={18}` 的库位详情卡 1177、`Col lg={15}` 的出库左栏 1018、`Col lg={8}` 的入库右栏 536、
  Modal 体 = 弹窗宽 − 48。单元格可用宽 = 列宽 − 32（`cellPaddingInline: 16`；`size="small"` 只减 16）。
  列实在排不下就**把次要信息折进同一格**（入库草稿把「类型」放在单号下面一行），不要删列、也不要指望用户横向拖。
  长文本列（型号/配置/备注）用 `ellipsis` + Tooltip，它们天生就该截断；
  而单号、日期、状态 Tag、操作按钮这些**没有省略号**的列一旦被压小是直接切掉的，必须按真实数据量（单号 15 位、SN 15 位）。
  这条有机械校验：`npm run test:ui` 的 `fit-1080p` 步骤把视口设成 1903×1080 逐页扫渲染结果（含条件列与弹窗），
  变异验证过（把流水「配置」列撑到 900 → 报「/history：表宽比容器多 735px」）。
- 空数据：非 loading 且为空时渲染 `<Empty description="...">`（表格卡内），不要只留 0 行。
- 金额列右对齐 + `<Money>`；序列号列 `<SnText>`；状态列 `<SerialStatusTag>` / `<OrderStatusTag>`；
  空值一律 `<EmptyCell>`；数字加 `className="wms-num"`。
- 操作列：`<Typography.Link>`（或 `<Button type="link" size="small">`）平铺 2~3 个，
  更多放 Dropdown；危险操作（作废/删除）必须 `modal.confirm` 二次确认。

## 数据与交互规范

- 查询一律 `useQuery({ queryKey, queryFn })`。**与库存派生有关的 key 必须写成
  `stockKey('视图名', 参数)`**（`web/src/queryKeys.ts`），不要写字面量数组 `queryKey: ['screen']` ——
  那样它就落在 `['stock']` 前缀之外，入库/出库之后不会刷新，而且**不报错，只让人以为数据丢了**。
  `npm run check` 里的 `test:querykey` 会拦这种写法。
  确实与库存无关的域（`system`/`users`/`partners`/`health`）保持自己的字面量前缀，
  并加进 `scripts/querykey-check.mjs` 的 `NON_STOCK_DOMAINS`，免得每次入库都去重拉审计和备份列表。
- 写操作 `useMutation`，成功后 `refreshStockViews(queryClient)` + `message.success(...)`；
  非库存的域才自己 `invalidateQueries({ queryKey: ['<域>'] })`。
- 反馈只允许 `App.useApp()` 拿到的 `message` / `modal` / `notification`，
  **禁止 import antd 静态 `message.*` / `Modal.confirm`**（v6 不吃全局 context）。
- **`useEffect` 的依赖里不许放"每次渲染都新建"的派生对象**（对象字面量、`.map()` 的结果、
  context 里 value 的字段等）。要放就先 `useMemo` 到它真正的来源上。
  这条不是风格问题：入库后的自动打印曾把 `labelData`（组件体里的对象字面量）写进依赖，
  打印 → 打印队列状态变 → 本页重渲染 → 依赖换身份 → effect 再跑，**打印弹窗一直弹**。
  凡是"副作用会改变渲染、渲染又会重跑副作用"的地方，都必须断言次数 ——
  `test:ui` 里就有这条（入 N 台必须正好调起 N 次 `window.print`）。
- 错误处理：`catch (err) { message.error((err as ApiError).message) }`，不得吞掉。
- 权限：写操作按钮用 `useAuth().can('xxx:write')` 隐藏或禁用；页面级守卫已由路由做，不要重复做。
- **破坏性操作的确认口令只在 `src/shared` 定义一份**：`RESTORE_PHRASE`（「恢复数据」）在
  `src/shared/constants.ts`，`UPGRADE_PHRASE` / `ROLLBACK_PHRASE`（「升级系统」/「回到上一版」）在
  `src/shared/upgrade.ts`，前端一律 import，不许在组件里再打一遍中文。
  界面文案和后端比对的是同一个字符串，抄两份的结果是"界面放开、后端 400"，
  与 `LIMITS`、`specLine` 管的是同一类病。（以前 `RestoreCard` 里那句 `const PHRASE = '恢复数据'`
  就是手抄的第二份 —— 改口令时它会静默变成"界面提示和后端要求不一致"。）
  同理"能不能动手"也不要在前端重算：升级卡片读 `/system/upgrade/state` 里的
  `rollback.canRollback` 与 `whyNot`，不可用时按钮灰掉并把原因显示在旁边 ——
  前端自己编一套理由，就会和后端拒绝时的说法不一致。
- 表单统一 `layout="vertical"`；必填规则给出中文 message；回车触发查询的输入框加 `onPressEnter={() => form.submit()}`。

## antd v6 API 规则（写代码前必读）

| 旧写法（禁用） | v6 写法 |
| --- | --- |
| `destroyOnClose` | `destroyOnHidden` |
| `Tag bordered={false}` | `Tag variant="filled"` |
| `Alert message=` | `Alert title=`（v6 改名，`description` 不变） |
| `InputNumber addonAfter=` | `InputNumber suffix=` 或 `Space.Compact` |
| `Drawer width={n}` | `Drawer size={n}`（`maskClosable` → `mask.closable`） |
| `Card bordered={false}` | `Card variant="borderless"`（普通卡直接 className="wms-card"） |
| `Space direction="vertical"` | `<Flex vertical gap={n}>` |
| `Divider type="vertical"` | `Divider orientation="vertical"`（分隔线旁文本用 `titlePlacement`） |
| `dropdownRender` | `popupRender` |
| Tabs `tabPosition` | `tabPlacement` |
| Modal/Drawer `bodyStyle` | `styles={{ body: {...} }}` |
| Tooltip/Popover `overlayClassName` | `classNames={{ root: ... }}` |

- 布局对齐用 `Flex`（gap/wrap/align/justify），不要嵌套多层 div 手工 margin。
- 响应式用 `Row gutter={[16,16]}` + `Col xs/sm/md/lg`；页面必须兼容手机（侧栏收起、表格横向滚动）。
- **`Select` / `AutoComplete` 的 `placeholder` 不在 `<input>` 上**（v6 把占位符渲染成单独一层
  `.ant-select-selection-placeholder`）。所以：
  1. 界面自检**不要用 `getByPlaceholder` 定位这类框**，用 `id`（`Form.Item` 会自动把字段名给成 id，
     页面里自己控制的框要显式写 `id`）—— 这条踩过一次：`query` 与 `spec-options` 两步都因为
     换成 AutoComplete 而 30 秒超时，看着像页面坏了，其实只是选择器没了目标；
  2. 占位符不是可访问名，读屏软件拿不到 —— 框旁边那个文字要用 `<label htmlFor>` 关联，
     别用裸 `Typography.Text`。
- **`Select` 的候选是虚拟列表，而且 v6 换了容器类名**：一次只渲染约 9 项，**其余的不在 DOM 里**；
  滚动容器 v5 叫 `.rc-virtual-list-holder`，v6 由 `OptionList` 传 `prefixCls = ant-select` +
  `-dropdown-list`，渲染成 `.ant-select-dropdown-list-holder`。脚本要按 `[class*="-list-holder"]`
  结尾匹配再滚（`scripts/lib/walk.mjs` 的 `revealOption`）。写死任一代的类名，症状都是
  "候选里找不到那一项"，**看着像产品少了个选项**（2026-11-30 找新建的第 11 个库位就是这样红的）。
- **选中之后占位符节点会被清空**：所以"按下拉自己的文本定位"只在选择前有效，跨选择定位要按
  `Form.Item` 的 label 找（`resolveSelect` 两级兜底：先标签、再自身文本）。同理，台账里下拉的
  **身份键**也必须取标签 —— 取占位符会让同一个控件在同一次运行里变成两个键。
- **没有 `Form.Item` 标签的下拉必须带 `aria-label`（或 `<label htmlFor>` + `id`，两种台账都认）**。
  2026-11-30 补齐五处：入库的仓库、库位分布的仓库、出库的客户、盘点状态、要恢复的备份文件。
  理由不只是读屏：走查台账给控件定身份按「aria-label → Form 标签 → placeholder 属性 → 占位符文本」取，
  全空的下拉会退到 `(无名)` —— 于是**同一页两只无名下拉塌成一条键**（点开一只，另一只就被记成"已覆盖"，
  这是假绿），而且**选中与否会让键名变化**（未选时占位符文本在、选中后那层节点被清空），
  键名基线就跟着加载时序漂（实测 `/inbound` 同一只仓库下拉既被记成 `下拉|(无名)` 也被记成 `下拉|选择仓库`）。
- **输入框一律 `autoComplete="off"`**（关掉浏览器的"记忆填充"下拉：共用工位时上一个人输的内容
  会留给下一个人）。密码框例外，必须是 `current-password` / `new-password`（那是密码管理器语义）；
  登录页的账号框用 `username` 与它配对。这条由 `test:conventions` 第 11 条按**起始标签的完整属性区间**
  检查（属性换行写也认），漏写点名到文件行号。

## 视觉基调

- 大气、留白充分：卡片间距 16，页面内容区上下留白由 PageContainer 负责。
- 层级靠“浅底 + 边框 + 投影”而不是彩色块；强调色只用于关键动作与选中态（品牌蓝 #1677ff）。
- 成功/警告/危险只出现在状态语义处（Tag、Badge、危险按钮）。
- 文案：简体中文、面向仓管一线操作员，按钮动词开头（"新增库位"而不是"库位新增"）。

## 工作流程（改一个页面时）

> 12 个页面的从零重写已经在 v0.1.2 完成，下面是日常改动的流程。

1. 先读同页面的现有实现，弄清它调哪些接口、字段从哪来、边界在哪。
2. 按本规范写；**不要引入第二份同一件事的实现**（拼法用 `src/shared/spec.ts`，
   入库人/备注用 `src/shared/remark.ts`，刷新用 `web/src/refresh.ts`）。
3. 在仓库根跑 `npm run typecheck`；再 `npm run build`，用浏览器实际看一遍——
   **类型检查和测试证明的是代码正确，不是界面正确**。
4. 手机端也要看：`npm run test:mobile`（390×844 逐页查横向溢出）。
5. 不得改上面「固定基建」清单里的文件；确实缺件就在自己页面文件内解决，并把缺口记进 CHANGELOG。
6. 新增页面要同时改三处：`web/src/pages/` 建文件 → `App.tsx` 的 `PAGES` → `AppShell.tsx` 的 `NAV`（带 `perm`）。
   **刷新不用登记**：queryKey 用 `stockKey()` 起头就自动被 `refreshStockViews()` 覆盖
   （以前还要往 `refresh.ts` 的清单里补一行，忘了就静默不刷新）。
