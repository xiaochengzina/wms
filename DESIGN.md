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
| `web/src/components/SerialLabel.tsx` + `web/src/label.ts` + `print.css` | 序列号标签打印（含 `PrintLabel`、`buildSpec`），**保持原样** |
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
- 表格：`size="middle"`、`rowKey` 明确、`scroll={{ x: ... }}`、分页统一：
  ```tsx
  pagination={{
    current, pageSize, total, showSizeChanger: true,
    pageSizeOptions: [20, 50, 100, 200],
    showTotal: (t) => `共 ${t} 条`,
  }}
  ```
- 空数据：非 loading 且为空时渲染 `<Empty description="...">`（表格卡内），不要只留 0 行。
- 金额列右对齐 + `<Money>`；序列号列 `<SnText>`；状态列 `<SerialStatusTag>` / `<OrderStatusTag>`；
  空值一律 `<EmptyCell>`；数字加 `className="wms-num"`。
- 操作列：`<Typography.Link>`（或 `<Button type="link" size="small">`）平铺 2~3 个，
  更多放 Dropdown；危险操作（作废/删除）必须 `modal.confirm` 二次确认。

## 数据与交互规范

- 查询一律 `useQuery({ queryKey: ['<域>', 参数对象], queryFn })`；写操作 `useMutation`，
  成功后 `queryClient.invalidateQueries({ queryKey: ['<域>'] })` + `message.success(...)`。
- 反馈只允许 `App.useApp()` 拿到的 `message` / `modal` / `notification`，
  **禁止 import antd 静态 `message.*` / `Modal.confirm`**（v6 不吃全局 context）。
- 错误处理：`catch (err) { message.error((err as ApiError).message) }`，不得吞掉。
- 权限：写操作按钮用 `useAuth().can('xxx:write')` 隐藏或禁用；页面级守卫已由路由做，不要重复做。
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

## 视觉基调

- 大气、留白充分：卡片间距 16，页面内容区上下留白由 PageContainer 负责。
- 层级靠“浅底 + 边框 + 投影”而不是彩色块；强调色只用于关键动作与选中态（品牌蓝 #1677ff）。
- 成功/警告/危险只出现在状态语义处（Tag、Badge、危险按钮）。
- 文案：简体中文、面向仓管一线操作员，按钮动词开头（"新增库位"而不是"库位新增"）。

## 工作流程（重写一个页面时）

1. 读旧页面 `web/src/pages/<X>.tsx`，列出：调用的接口、字段、交互流程、边界情况。
2. 完全重写该文件（`write` 覆盖），按上述规范实现**全部**原有功能。
3. 在仓库根跑 `npx tsc --noEmit`，**只修自己文件的报错**（其他页面并行重写中的报错忽略）。
4. 不得改本规范之外的任何共享文件；如果确实缺件，在自己页面文件内解决。
