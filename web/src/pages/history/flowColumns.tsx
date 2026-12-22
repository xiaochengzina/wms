/**
 * 「出入库记录」流水表的那些列（从 `FlowTab.tsx` 原样搬出，列宽、文案、排序、悬浮说明一字未改）。
 *
 * 搬出来的理由是**隐藏列**这个功能：列清单要能被"过滤"，
 * 而一份 150 行的数组字面量嵌在 JSX 里就没法过滤（也没法算出该给 `scroll.x` 多宽）。
 * 每一列都带了 `key`，对应 `src/shared/history-columns.ts` 里的那份清单 ——
 * 界面勾掉哪个 key，这里就少一列，导出也少同一列（`hidden` 参数走的是同一份键名）。
 */
import { Button, Flex, Tag, Tooltip, Typography } from 'antd';
import { StopOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { specLine } from '@shared/spec';
import { HISTORY_DIRECTION_LABELS } from '@shared/history-columns';
import { SERIAL_EDIT_HISTORY } from '@shared/serial-edit';
import { fmtDateTime } from '../../api';
import { EmptyCell, Money, SnText, OrderStatusTag } from '../../ui/Bits';
import type { Permission } from '@shared/constants';
import type { FlowRow } from './types';

/**
 * 方向的中文名在 `shared/history-columns`（导出那一列读的是同一份，两边不许各写三元）；
 * 颜色是纯界面事，所以只在这一份里。
 */
const DIRECTION_COLORS: Record<string, string> = {
  IN: 'green',
  OUT: 'orange',
  [SERIAL_EDIT_HISTORY.direction]: 'blue',
};

interface Opts {
  /** 被勾掉的列 key（锁定的两列不会出现在这里） */
  hidden: Set<string>;
  can: (p: Permission) => boolean;
  setDetail: (r: FlowRow) => void;
  askCancel: (r: FlowRow) => void;
  /** 「库内操作」那一行没有单据可看，给的是"去单据中心查这台机器" */
  onViewMachine: (sn: string) => void;
}

export function buildFlowColumns({ hidden, can, setDetail, askCancel, onViewMachine }: Opts): ColumnsType<FlowRow> {
  const cols: ColumnsType<FlowRow> = [
    {
      title: '操作时间',
      key: 'time',
      dataIndex: 'confirmedAt',
      width: 172,
      // 表格横向滚动时锁住第一列：这一列是认单的锚，滚到右边配置列就找不到时间了
      fixed: 'left',
      /**
       * 这一页**只显示一个时间** = 这一笔真正做完的时刻（也是本表的排序键）。
       *
       * 2026-12-02 连着收了两步：先是"业务日期 + 小字操作时刻"两行合成一行，
       * 然后连业务日期的小字也去掉了（当时留着是因为补录/批量导入的那一整块操作时刻
       * 全相同、只有业务日期能区分）。他的判断是：一页上出现两个时间，
       * 别人第一反应是"哪个才是真的"，困惑的成本比那点区分力大 ——
       * 要看一张单的业务日期与全部明细，去「单据中心」点开那张单。
       *
       * **代价说清楚**：上面「业务日期」那一格筛的仍然是 `bizDate`（批量导入的历史单
       * 只有业务日期可筛，改成按操作时间筛就等于筛不动那批数据），
       * 而列表显示的是操作时间 —— 所以那一格带了说明文字，不然"筛出来对不上"看着像坏了。
       */
      render: (_, r) => (
        <span className="wms-num" style={{ fontWeight: 600 }}>
          {fmtDateTime(r.confirmedAt ?? r.createdAt)}
        </span>
      ),
    },
    {
      title: '方向',
      key: 'direction',
      dataIndex: 'direction',
      width: 74,
      align: 'center',
      render: (v: FlowRow['direction']) => (
        <Tag color={DIRECTION_COLORS[v] ?? 'default'} variant="filled">
          {HISTORY_DIRECTION_LABELS[v] ?? v}
        </Tag>
      ),
    },
    // 状态放前面：已作废是重点核对项，不该藏在横向滚动之后
    { title: '状态', key: 'status', dataIndex: 'status', width: 90, align: 'center', render: (v: string) => <OrderStatusTag status={v} /> },
    {
      title: '单号',
      key: 'orderNo',
      dataIndex: 'orderNo',
      width: 170,
      render: (v: string) => (
        <Typography.Text className="wms-num" copyable={{ text: v }}>
          {v}
        </Typography.Text>
      ),
    },
    { title: '类型', key: 'type', dataIndex: 'typeLabel', width: 84 },
    {
      title: '型号',
      key: 'model',
      width: 132,
      ellipsis: { showTitle: false },
      render: (_, r) =>
        r.product?.name ? (
          <Tooltip title={r.product.name}>
            <span>{r.product.name}</span>
          </Tooltip>
        ) : (
          <EmptyCell />
        ),
    },
    {
      title: '配置',
      key: 'spec',
      width: 132,
      ellipsis: { showTitle: false },
      render: (_, r) => {
        const spec = specLine(r.product);
        return spec ? (
          <Tooltip title={spec}>
            <span>{spec}</span>
          </Tooltip>
        ) : (
          <EmptyCell />
        );
      },
    },
    {
      title: '序列号',
      key: 'sn',
      width: 118,
      // 只填台数、还没落到具体机器的单（草稿 / 老库历史单）：这里不能说"—"，
      // "—"在别处是"这行没数据"，而这张单确实有 50 台在路上
      render: (_, r) => (r.sn ? <SnText value={r.sn} /> : <Typography.Text type="secondary">未分配</Typography.Text>),
    },
    {
      // 拆行的代价是"这一单总共几台"没地方看了，用序次把它带在行内：3/50 = 该单第 3 台、共 50 台
      title: '同单',
      key: 'sameOrder',
      width: 62,
      align: 'right',
      render: (_, r) =>
        r.snCount > 1 ? (
          <Tooltip title={`这张单共 ${r.snCount} 台，这是第 ${r.snIndex} 台`}>
            <span className="wms-num">
              {r.snIndex}/{r.snCount}
            </span>
          </Tooltip>
        ) : (
          <EmptyCell />
        ),
    },
    {
      title: '金额',
      key: 'amount',
      dataIndex: 'amountCents',
      width: 92,
      align: 'right',
      // 一台一行 → 这一列是**单台**金额；整单合计在「详情」抽屉里
      render: (v: number | null, r) =>
        // null = 这一行不涉及金额（库内操作改档案不动钱）。显示 ¥0.00 会被读成"这台机器不值钱"，
        // 也会被 Excel 那侧一起求和进去（导出留空见 `routes/history/sheets.ts`）
        v === null ? (
          <Tooltip title="库内操作（改档案）不涉及金额">
            <span>
              <EmptyCell />
            </span>
          </Tooltip>
        ) : r.sn === null ? (
          <Tooltip title="这张单没有可落位的机器，金额是整单合计">
            <span>
              <Money cents={v} />
            </span>
          </Tooltip>
        ) : (
          <Money cents={v} />
        ),
    },
    { title: '仓库', key: 'warehouse', dataIndex: 'warehouse', width: 72, render: (v: string) => v || <EmptyCell /> },
    { title: '操作人', key: 'operator', dataIndex: 'operator', width: 88, ellipsis: { showTitle: false }, render: (v: string) => <Tooltip title={v}>{v}</Tooltip> },
    { title: '入库人', key: 'handler', dataIndex: 'handler', width: 88, ellipsis: { showTitle: false }, render: (v: string | null) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />) },
    {
      title: '备注',
      key: 'remark',
      dataIndex: 'remark',
      width: 74,
      ellipsis: { showTitle: false },
      render: (v: string) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />),
    },
    {
      title: '操作',
      width: 144,
      fixed: 'right',
      render: (_, r) => {
        if (r.direction === SERIAL_EDIT_HISTORY.direction) {
          const sn = r.sn;
          // 库内操作**不是单据**：详情抽屉读的是单据明细，套上去只能画出一张空壳单；
          // 而"这次到底改了哪几个字段"的正本是单据中心那台机器的履历，所以给的是跳过去的链接
          return sn ? (
            <Tooltip title="到「单据中心」看这台机器的档案与历次修改">
              <Button type="link" size="small" onClick={() => onViewMachine(sn)}>
                查档案
              </Button>
            </Tooltip>
          ) : (
            <EmptyCell />
          );
        }
        return (
          <Flex gap={4} wrap={false}>
            {can(r.direction === 'IN' ? 'inbound:read' : 'outbound:read') && (
              // Button type="link" 而不是 Typography.Link：没有 href 的 <a> 拿不到
              // 键盘焦点，"详情 / 作废" 就只能用鼠标点（同 Loans:381、Outbound:290 的写法）
              <Button type="link" size="small" onClick={() => setDetail(r)}>
                详情
              </Button>
            )}
            {r.status !== 'CANCELLED' &&
              // 撤销已确认单要 order:cancel，作废草稿只要对应的 :write
              // （服务端也是这么分的，两边不一致就会留一个"点了只报错"的按钮）
              can(r.direction === 'IN' ? 'inbound:write' : 'outbound:write') &&
              (r.status === 'DRAFT' ? true : can('order:cancel')) && (
                <Tooltip title={r.status === 'CONFIRMED' ? '作废整张单并反向冲销库存（红冲）' : '作废这张草稿单'}>
                  <Button type="link" size="small" danger onClick={() => askCancel(r)}>
                    <StopOutlined /> 作废
                  </Button>
                </Tooltip>
              )}
          </Flex>
        );
      },
    },
  ];
  return cols.filter((c) => !c.key || !hidden.has(String(c.key)));
}

/**
 * 表格的横向滚动宽度 = 可见列的宽度之和。
 *
 * 不能写死 1592：藏掉几列之后还按 1592 撑，右边会留一大片空白（"表格坏了"的样子）。
 * 全显时算出来仍是 1592，`fit-1080p` 那条判据不受影响。
 */
export function flowScrollX(cols: ColumnsType<FlowRow>): number {
  return cols.reduce((sum, c) => sum + (typeof c.width === 'number' ? c.width : 0), 0);
}
