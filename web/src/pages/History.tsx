import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  App as AntApp, Button, Card, Col, DatePicker, Drawer, Dropdown, Empty, Flex, Form,
  Input, Row, Select, Space, Table, Tabs, Tag, Tooltip, Typography,
} from 'antd';
import { DownOutlined, DownloadOutlined, ReloadOutlined, SearchOutlined, StopOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs, { type Dayjs } from 'dayjs';
import { api, downloadFile, fmtDate, fmtDateTime } from '../api';
import type { ApiError } from '../api';
import { specLine } from '@shared/spec';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import { INBOUND_TYPES, LIMITS, OUTBOUND_TYPES, PAGINATION } from '@shared/constants';
import type { Order, Paged } from '../types';
import PageContainer from '../ui/PageContainer';
import { useIsMobile } from '../hooks/useIsMobile';
import { EmptyCell, Money, OrderStatusTag, SnText } from '../ui/Bits';
import { stockKey } from '../queryKeys';

/** 后端导出接口的条数上限（超过只给最近的一部分） */
const EXPORT_MAX = LIMITS.exportRows;

type MsgApi = ReturnType<typeof AntApp.useApp>['message'];

/** 出入库记录行（/history 聚合入库单 + 出库单后的形状） */
interface FlowRow {
  id: string;
  direction: 'IN' | 'OUT';
  orderNo: string;
  type: string;
  typeLabel: string;
  status: string;
  bizDate: string;
  confirmedAt?: string | null;
  createdAt: string;
  totalQty: number;
  totalAmountCents: number;
  warehouse: string;
  operator: string;
  partner: string;
  productNames: string[];
  products?: { name?: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null }[];
  sns: string[];
  /** 入库人：单据 extra.handler（Excel 第 8 列），与「操作人 = 系统账号」是两回事 */
  handler: string | null;
  remark: string;
}

/** 库位移动记录行（/history/moves）：后端读 LocationMove 业务表，按 batch 折叠成"一次操作" */
interface MoveRow {
  id: string;
  at: string;
  operator: string;
  from: string;
  to: string;
  count: number;
  sns: string[];
  warehouse: string;
}

interface FlowForm {
  direction: string;
  status: string;
  type: string;
  keyword: string;
  range: [Dayjs | null, Dayjs | null] | null;
}

interface MoveForm {
  keyword: string;
  range: [Dayjs | null, Dayjs | null] | null;
}

const INITIAL_FLOW: FlowForm = { direction: 'ALL', status: 'ALL', type: 'ALL', keyword: '', range: null };
const INITIAL_MOVE: MoveForm = { keyword: '', range: null };

/** 状态筛选：后端支持 ALL / VALID（排除作废）/ CANCELLED（只看作废） */
const STATUS_OPTIONS = [
  { value: 'ALL', label: '全部状态' },
  { value: 'VALID', label: '排除已作废' },
  { value: 'CANCELLED', label: '只看已作废' },
];

/**
 * 类型下拉：入库类型 + 出库类型。
 * value 带方向前缀（IN:/OUT:）—— TRANSFER 与 OTHER 在两张表里同名，
 * 裸值既会让 option key 重复，也会把另一个方向的单据一起筛进来。后端 /history 认这个前缀。
 */
const TYPE_OPTIONS = [
  { value: 'ALL', label: '全部类型' },
  ...Object.entries(INBOUND_TYPES).map(([key, meta]) => ({ value: `IN:${key}`, label: `入库·${meta.label}` })),
  ...Object.entries(OUTBOUND_TYPES).map(([key, meta]) => ({ value: `OUT:${key}`, label: `出库·${meta.label}` })),
];

const EXPORT_MENU = {
  items: [
    { key: 'xlsx', label: '导出 Excel（.xlsx，推荐）' },
    { key: 'csv', label: '导出 CSV（给脚本或别的软件用）' },
  ],
};

/** 调导出接口并按结果提示（truncated 单独警告，成功提示行数） */
async function downloadSheet(
  opts: { base: string; kind: 'xlsx' | 'csv'; query: Record<string, string | undefined>; filename: string },
  message: MsgApi,
) {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query)) {
    if (v !== undefined && v !== '') search.set(k, v);
  }
  const path = opts.kind === 'xlsx' ? `${opts.base}.xlsx` : opts.base;
  const name = `${opts.filename}-${dayjs().format('YYYYMMDD-HHmm')}.${opts.kind}`;
  const { rows, truncated } = await downloadFile(`${path}?${search.toString()}`, name);
  if (truncated) {
    message.warning(`记录超过 ${EXPORT_MAX} 条，本次只导出了最近的 ${EXPORT_MAX} 条 —— 请缩小日期范围分批导出`, 6);
  } else {
    message.success(rows != null ? `已导出 ${rows} 条记录` : '已导出');
  }
}

/** 把表单里的日期范围换成接口要的 from/to 字符串 */
function rangeQuery(range: MoveForm['range']) {
  const [from, to] = range ?? [];
  return { from: from?.format('YYYY-MM-DD'), to: to?.format('YYYY-MM-DD') };
}

// ------------------------------------------------------------------ 单据详情抽屉

/** 详情就是一张四列表：单据信息占 6 行，每条明细再占 3 行 */
type DocRow = {
  key: string;
  kind: 'kv' | 'section';
  k1?: ReactNode;
  v1?: ReactNode;
  k2?: ReactNode;
  v2?: ReactNode;
  text?: string;
};

function docRows(o: Order, typeLabel: string): DocRow[] {
  const kv = (key: string, k1: ReactNode, v1: ReactNode, k2: ReactNode, v2: ReactNode): DocRow => ({ key, kind: 'kv', k1, v1, k2, v2 });
  const rows: DocRow[] = [
    kv('type', '类型', typeLabel, '状态', <OrderStatusTag status={o.status} />),
    kv(
      'date',
      '业务日期',
      <span className="wms-num">{fmtDate(o.bizDate)}</span>,
      '确认时间',
      o.confirmedAt ? <span className="wms-num">{fmtDateTime(o.confirmedAt)}</span> : <EmptyCell />,
    ),
    kv('place', '仓库', o.warehouse?.name ?? <EmptyCell />, '操作人', o.operator?.displayName ?? <EmptyCell />),
    kv('party', '往来单位', o.partner?.name || <EmptyCell />, '参考单号', o.refNo || <EmptyCell />),
    kv('sum', '总数量', <span className="wms-num">{o.totalQty} 台</span>, '总金额', <Money cents={o.totalAmountCents} />),
    kv('who', '入库人', o.handler || <EmptyCell />, '备注', o.remark || <EmptyCell />),
  ];

  const lines = o.lines ?? [];
  lines.forEach((l, i) => {
    if (lines.length > 1) rows.push({ key: `sec${i}`, kind: 'section', text: `明细 ${i + 1} / ${lines.length}` });
    rows.push(
      kv(
        `m${i}`,
        '型号',
        <span>
          {l.product?.name ?? <EmptyCell />}
          {l.product?.sku && (
            <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 6 }}>
              {l.product.sku}
            </Typography.Text>
          )}
        </span>,
        '配置',
        <Typography.Text ellipsis={{ tooltip: specLine(l.product) }}>{specLine(l.product) || <EmptyCell />}</Typography.Text>,
      ),
      kv(
        `p${i}`,
        '数量',
        <span className="wms-num">{l.qty} 台</span>,
        '单价',
        <Money cents={l.unitPriceCents ?? l.unitCostCents} />,
      ),
      kv(
        `s${i}`,
        '序列号',
        l.sns?.length ? (
          <Tooltip title={l.sns.join('、')}>
            <span className="wms-sn">
              {l.sns.slice(0, 3).join('、')}
              {l.sns.length > 3 && <Typography.Text type="secondary"> 等 {l.sns.length} 台</Typography.Text>}
            </span>
          </Tooltip>
        ) : (
          <EmptyCell />
        ),
        '备注',
        l.remark ? (
          <Tooltip title={l.remark}>
            <span>{l.remark}</span>
          </Tooltip>
        ) : (
          <EmptyCell />
        ),
      ),
    );
  });
  return rows;
}

function OrderDrawer({ row, onClose }: { row: FlowRow; onClose: () => void }) {
  const isIn = row.direction === 'IN';
  const isMobile = useIsMobile();

  const { data, isLoading } = useQuery({
    queryKey: stockKey('history-order', row.direction, row.id),
    queryFn: () => api.get<Order>(`/${isIn ? 'inbound' : 'outbound'}/${row.id}`),
  });

  const typeLabel = (isIn ? INBOUND_TYPES : OUTBOUND_TYPES)[data?.type ?? row.type]?.label ?? data?.type ?? row.typeLabel;

  return (
    <Drawer
      open
      onClose={onClose}
      destroyOnHidden
      size={isMobile ? '100%' : 880}
      title={
        <Flex align="center" gap={10} wrap>
          <span>单据详情</span>
          <Typography.Text type="secondary" className="wms-num" style={{ fontWeight: 400 }}>
            {row.orderNo}
          </Typography.Text>
        </Flex>
      }
    >
      {data ? (
        <div className="wms-doc-panel">
          <Table<DocRow>
            rowKey="key"
            size="small"
            pagination={false}
            showHeader={false}
            dataSource={docRows(data, typeLabel)}
            columns={[
              {
                key: 'k1',
                width: 130,
                className: 'wms-kv-label',
                onCell: (r) => ({ colSpan: r.kind === 'section' ? 4 : 1 }),
                render: (_, r) =>
                  r.kind === 'section' ? (
                    <Typography.Text strong style={{ fontSize: 12 }}>
                      {r.text}
                    </Typography.Text>
                  ) : (
                    <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                      {r.k1}
                    </Typography.Text>
                  ),
              },
              { key: 'v1', render: (_, r) => r.v1 },
              {
                key: 'k2',
                width: 130,
                className: 'wms-kv-label',
                onCell: (r) => ({ colSpan: r.kind === 'section' ? 0 : 1 }),
                render: (_, r) => (
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    {r.k2}
                  </Typography.Text>
                ),
              },
              { key: 'v2', onCell: (r) => ({ colSpan: r.kind === 'section' ? 0 : 1 }), render: (_, r) => r.v2 },
            ]}
          />
        </div>
      ) : (
        <Card loading={isLoading} className="wms-card">
          <Empty description={isLoading ? undefined : '单据加载失败，请稍后重试'} />
        </Card>
      )}
    </Drawer>
  );
}

// ------------------------------------------------------------------ Tab 1：出入库记录

function FlowTab() {
  const { can } = useAuth();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();

  const [form] = Form.useForm<FlowForm>();
  const [filters, setFilters] = useState<FlowForm>(INITIAL_FLOW);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);
  const [exporting, setExporting] = useState(false);
  const [detail, setDetail] = useState<FlowRow | null>(null);

  const baseQuery = useMemo(
    () => ({
      direction: filters.direction,
      status: filters.status,
      type: filters.type === 'ALL' ? undefined : filters.type,
      q: filters.keyword?.trim() || undefined,
      ...rangeQuery(filters.range),
    }),
    [filters],
  );

  const params = useMemo(() => ({ page, pageSize, ...baseQuery }), [page, pageSize, baseQuery]);

  const { data, isLoading, isFetching } = useQuery({
    queryKey: stockKey('history', params),
    queryFn: () =>
      api
        .get<Paged<FlowRow>>('/history', params)
        .catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        }),
  });

  const cancelMut = useMutation({
    mutationFn: (row: FlowRow) => api.post(`/${row.direction === 'IN' ? 'inbound' : 'outbound'}/${row.id}/cancel`),
    onSuccess: () => {
      message.success('已作废，库存已自动回滚');
      refreshStockViews(qc);
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const submit = (values: FlowForm) => {
    setPage(1);
    setFilters(values);
  };

  const reset = () => {
    form.setFieldsValue(INITIAL_FLOW);
    setPage(1);
    setFilters(INITIAL_FLOW);
  };

  const exportNow = async (kind: 'xlsx' | 'csv') => {
    setExporting(true);
    try {
      await downloadSheet(
        { base: '/api/history/export', kind, query: baseQuery, filename: '出入库记录' },
        message,
      );
    } catch (err) {
      message.error((err as Error).message || '导出失败');
    } finally {
      setExporting(false);
    }
  };

  const askCancel = (row: FlowRow) => {
    modal.confirm({
      title: row.status === 'DRAFT' ? '作废这张单据？' : '撤销这条记录？',
      content:
        row.status === 'CONFIRMED'
          ? '系统会自动反向冲销库存（红冲），并把机器恢复原状。如果这些机器之后又发生过别的业务，作废会被拒绝。'
          : '作废后不可恢复。',
      okText: '确定作废',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => cancelMut.mutateAsync(row),
    });
  };

  const rows = data?.items ?? [];

  return (
    <Flex vertical>
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form
          form={form}
          layout="vertical"
          initialValues={INITIAL_FLOW}
          onFinish={submit}
          onValuesChange={(changed) => {
            // 下拉 / 日期一改即查；关键字仍靠回车或「查询」触发
            if (!('keyword' in changed)) form.submit();
          }}
        >
          <Row gutter={[16, 0]}>
            <Col xs={12} md={6} lg={4}>
              <Form.Item name="direction" label="方向" tooltip="按业务方向筛选">
                <Select
                  options={[
                    { value: 'ALL', label: '全部方向' },
                    { value: 'IN', label: '只看入库' },
                    { value: 'OUT', label: '只看出库' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} lg={4}>
              <Form.Item name="status" label="状态" tooltip="作废的单据默认也算在内，可以在这里排除掉">
                <Select options={STATUS_OPTIONS} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} lg={4}>
              <Form.Item name="type" label="业务类型">
                <Select options={TYPE_OPTIONS} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} lg={5}>
              <Form.Item name="keyword" label="关键字">
                <Input
                  allowClear
                  prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,0.25)' }} />}
                  placeholder="单号 / SN / 型号"
                  onPressEnter={() => form.submit()}
                />
              </Form.Item>
            </Col>
            <Col xs={24} md={12} lg={7}>
              <Form.Item name="range" label="业务日期">
                <DatePicker.RangePicker style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Flex gap={12} align="center" wrap>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={isFetching && !isLoading}>
              查询
            </Button>
            <Button icon={<ReloadOutlined />} onClick={reset}>
              重置
            </Button>
            <Tooltip title="把当前筛选条件下的全部记录导出（不受分页影响，最多 2 万条）">
              <Space.Compact>
                <Button
                  icon={<DownloadOutlined />}
                  loading={exporting}
                  onClick={() => void exportNow('xlsx')}
                >
                  导出 Excel
                </Button>
                <Dropdown
                  menu={{ ...EXPORT_MENU, onClick: ({ key }) => void exportNow(key as 'xlsx' | 'csv') }}
                >
                  <Button aria-label="选择导出格式" loading={exporting} icon={<DownOutlined />} style={{ paddingInline: 8 }} />
                </Dropdown>
              </Space.Compact>
            </Tooltip>
            {data && (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                共 <b className="wms-num">{data.total}</b> 单
              </Typography.Text>
            )}
          </Flex>
        </Form>
      </Card>

      <Card
        className="wms-card"
        style={{ marginTop: 16 }}
        title={
          <span>
            出入库流水
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              按业务日期倒序，补录单据以单据上的日期为准
            </Typography.Text>
          </span>
        }
        styles={{ body: rows.length || isLoading ? { padding: 0 } : { padding: 32 } }}
      >
        {!isLoading && rows.length === 0 ? (
          <Empty description="没有符合条件的出入库记录，试试放宽状态或日期范围" />
        ) : (
          <Table<FlowRow>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: 1630 }}
            pagination={{
              current: page,
              pageSize,
              total: data?.total ?? 0,
              showSizeChanger: true,
              pageSizeOptions: PAGINATION.pageSizes,
              showTotal: (t) => `共 ${t} 条`,
              onChange: (p, ps) => {
                setPage(p);
                setPageSize(ps);
              },
            }}
            columns={[
              {
                title: '业务日期',
                dataIndex: 'bizDate',
                width: 150,
                // 表格横向滚动时锁住第一列：这一列是认单的锚，滚到右边配置列就找不到日期了
                fixed: 'left',
                // 主显业务日期；小字是真正录入系统的时间（批量导入时全都一样，属正常）
                render: (_, r) => (
                  <Flex vertical gap={0}>
                    <span className="wms-num" style={{ fontWeight: 600 }}>
                      {fmtDate(r.bizDate)}
                    </span>
                    <Typography.Text type="secondary" className="wms-num" style={{ fontSize: 12 }}>
                      录入 {fmtDateTime(r.confirmedAt ?? r.createdAt).slice(5)}
                    </Typography.Text>
                  </Flex>
                ),
              },
              {
                title: '方向',
                dataIndex: 'direction',
                width: 70,
                align: 'center',
                render: (v: FlowRow['direction']) =>
                  v === 'IN' ? <Tag color="green" variant="filled">入库</Tag> : <Tag color="orange" variant="filled">出库</Tag>,
              },
              // 状态放前面：已作废是重点核对项，不该藏在横向滚动之后
              { title: '状态', dataIndex: 'status', width: 90, align: 'center', render: (v: string) => <OrderStatusTag status={v} /> },
              {
                title: '单号',
                dataIndex: 'orderNo',
                width: 170,
                render: (v: string) => (
                  <Typography.Text className="wms-num" copyable={{ text: v }}>
                    {v}
                  </Typography.Text>
                ),
              },
              { title: '类型', dataIndex: 'typeLabel', width: 110 },
              {
                title: '型号',
                width: 200,
                ellipsis: { showTitle: false },
                render: (_, r) =>
                  r.productNames.length ? (
                    <Tooltip title={r.productNames.join('、')}>
                      <span>
                        {r.productNames[0]}
                        {r.productNames.length > 1 && (
                          <Typography.Text type="secondary"> 等 {r.productNames.length} 种</Typography.Text>
                        )}
                      </span>
                    </Tooltip>
                  ) : (
                    <EmptyCell />
                  ),
              },
              {
                title: '配置',
                width: 200,
                ellipsis: { showTitle: false },
                render: (_, r) => {
                  const specs = (r.products ?? []).map((p) => specLine(p)).filter(Boolean);
                  if (!specs.length) return <EmptyCell />;
                  return (
                    <Tooltip title={specs.join('、')}>
                      <span>{specs[0]}</span>
                    </Tooltip>
                  );
                },
              },
              {
                title: '序列号',
                width: 180,
                ellipsis: { showTitle: false },
                render: (_, r) =>
                  r.sns.length ? (
                    <Tooltip title={r.sns.join('、')}>
                      <span>
                        <SnText value={r.sns[0]} />
                        {r.sns.length > 1 && <Typography.Text type="secondary"> +{r.sns.length - 1}</Typography.Text>}
                      </span>
                    </Tooltip>
                  ) : (
                    <EmptyCell />
                  ),
              },
              {
                title: '数量',
                dataIndex: 'totalQty',
                width: 70,
                align: 'right',
                render: (v: number) => <span className="wms-num">{v} 台</span>,
              },
              {
                title: '金额',
                dataIndex: 'totalAmountCents',
                width: 110,
                align: 'right',
                render: (v: number) => <Money cents={v} />,
              },
              { title: '仓库', dataIndex: 'warehouse', width: 90, render: (v: string) => v || <EmptyCell /> },
              { title: '操作人', dataIndex: 'operator', width: 90 },
              { title: '入库人', dataIndex: 'handler', width: 90, render: (v: string | null) => v || <EmptyCell /> },
              {
                title: '备注',
                dataIndex: 'remark',
                width: 180,
                ellipsis: { showTitle: false },
                render: (v: string) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />),
              },
              {
                title: '操作',
                width: 120,
                fixed: 'right',
                render: (_, r) => (
                  <Flex gap={4} wrap={false}>
                    {can(r.direction === 'IN' ? 'inbound:read' : 'outbound:read') && (
                      <Typography.Link onClick={() => setDetail(r)}>详情</Typography.Link>
                    )}
                    {r.status !== 'CANCELLED' &&
                      can(r.direction === 'IN' ? 'inbound:write' : 'outbound:write') && (
                        <Tooltip title={r.status === 'CONFIRMED' ? '作废并反向冲销库存（红冲）' : '作废这张草稿单'}>
                          <Typography.Link type="danger" onClick={() => askCancel(r)}>
                            <StopOutlined /> 作废
                          </Typography.Link>
                        </Tooltip>
                      )}
                  </Flex>
                ),
              },
            ]}
          />
        )}
      </Card>

      {detail && (
        <OrderDrawer
          row={detail}
          onClose={() => {
            setDetail(null);
            refreshStockViews(qc);
          }}
        />
      )}
    </Flex>
  );
}

// ------------------------------------------------------------------ Tab 2：库位移动记录

function MoveTab() {
  const { message } = AntApp.useApp();

  const [form] = Form.useForm<MoveForm>();
  const [filters, setFilters] = useState<MoveForm>(INITIAL_MOVE);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);
  const [exporting, setExporting] = useState(false);

  const baseQuery = useMemo(
    () => ({ q: filters.keyword?.trim() || undefined, ...rangeQuery(filters.range) }),
    [filters],
  );

  const params = useMemo(() => ({ page, pageSize, ...baseQuery }), [page, pageSize, baseQuery]);

  const { data, isLoading, isFetching } = useQuery({
    queryKey: stockKey('history-moves', params),
    queryFn: () =>
      api
        .get<Paged<MoveRow>>('/history/moves', params)
        .catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        }),
  });

  const submit = (values: MoveForm) => {
    setPage(1);
    setFilters(values);
  };

  const reset = () => {
    form.setFieldsValue(INITIAL_MOVE);
    setPage(1);
    setFilters(INITIAL_MOVE);
  };

  const exportNow = async (kind: 'xlsx' | 'csv') => {
    setExporting(true);
    try {
      await downloadSheet(
        { base: '/api/history/moves/export', kind, query: baseQuery, filename: '库位移动记录' },
        message,
      );
    } catch (err) {
      message.error((err as Error).message || '导出失败');
    } finally {
      setExporting(false);
    }
  };

  const rows = data?.items ?? [];

  return (
    <Flex vertical>
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form
          form={form}
          layout="vertical"
          initialValues={INITIAL_MOVE}
          onFinish={submit}
          onValuesChange={(changed) => {
            if (!('keyword' in changed)) form.submit();
          }}
        >
          <Row gutter={[16, 0]}>
            <Col xs={24} md={12} lg={7}>
              <Form.Item name="keyword" label="关键字">
                <Input
                  allowClear
                  prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,0.25)' }} />}
                  placeholder="按 SN 或操作人搜索"
                  onPressEnter={() => form.submit()}
                />
              </Form.Item>
            </Col>
            <Col xs={24} md={12} lg={7}>
              <Form.Item name="range" label="发生日期">
                <DatePicker.RangePicker style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Flex gap={12} align="center" wrap>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={isFetching && !isLoading}>
              查询
            </Button>
            <Button icon={<ReloadOutlined />} onClick={reset}>
              重置
            </Button>
            <Tooltip title="导出当前筛选下的全部移动记录（不受分页影响，最多 2 万条）">
              <Space.Compact>
                <Button
                  icon={<DownloadOutlined />}
                  loading={exporting}
                  onClick={() => void exportNow('xlsx')}
                >
                  导出 Excel
                </Button>
                <Dropdown
                  menu={{ ...EXPORT_MENU, onClick: ({ key }) => void exportNow(key as 'xlsx' | 'csv') }}
                >
                  <Button aria-label="选择导出格式" loading={exporting} icon={<DownOutlined />} style={{ paddingInline: 8 }} />
                </Dropdown>
              </Space.Compact>
            </Tooltip>
            {data && (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                共 <b className="wms-num">{data.total}</b> 次
              </Typography.Text>
            )}
          </Flex>
        </Form>
      </Card>

      <Card
        className="wms-card"
        style={{ marginTop: 16 }}
        title={
          <span>
            库位移动流水
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              机器在库位之间的搬移轨迹
            </Typography.Text>
          </span>
        }
        styles={{ body: rows.length || isLoading ? { padding: 0 } : { padding: 32 } }}
      >
        {!isLoading && rows.length === 0 ? (
          <Empty description="没有符合条件的库位移动记录" />
        ) : (
          <Table<MoveRow>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: 1000 }}
            pagination={{
              current: page,
              pageSize,
              total: data?.total ?? 0,
              showSizeChanger: true,
              pageSizeOptions: PAGINATION.pageSizes,
              showTotal: (t) => `共 ${t} 次`,
              onChange: (p, ps) => {
                setPage(p);
                setPageSize(ps);
              },
            }}
            columns={[
              { title: '时间', dataIndex: 'at', width: 160, render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span> },
              { title: '操作人', dataIndex: 'operator', width: 110 },
              {
                title: '移动路径',
                width: 300,
                render: (_, r) => (
                  <Flex align="center" gap={8} wrap={false}>
                    <Typography.Text className="wms-num" ellipsis={{ tooltip: r.from }} style={{ maxWidth: 130 }}>
                      {r.from}
                    </Typography.Text>
                    <Typography.Text type="secondary">→</Typography.Text>
                    <Typography.Text className="wms-num" ellipsis={{ tooltip: r.to }} style={{ maxWidth: 130 }}>
                      {r.to}
                    </Typography.Text>
                  </Flex>
                ),
              },
              { title: '台数', dataIndex: 'count', width: 80, align: 'right', render: (v: number) => <span className="wms-num">{v} 台</span> },
              {
                title: '序列号',
                width: 240,
                ellipsis: { showTitle: false },
                render: (_, r) =>
                  r.sns.length ? (
                    <Tooltip title={r.sns.join('、')}>
                      <span className="wms-sn">
                        {r.sns.slice(0, 3).join('、')}
                        {r.sns.length > 3 && (
                          <Typography.Text type="secondary"> 等 {r.sns.length} 台</Typography.Text>
                        )}
                      </span>
                    </Tooltip>
                  ) : (
                    <EmptyCell />
                  ),
              },
              { title: '仓库', dataIndex: 'warehouse', width: 110, render: (v: string) => v || <EmptyCell /> },
            ]}
          />
        )}
      </Card>
    </Flex>
  );
}

// ------------------------------------------------------------------ 页面

export default function History() {
  return (
    <PageContainer title="出入库记录" desc="每一次出入库和库位移动都在这里，可按单号、SN、型号、日期筛选并导出">
      <Tabs
        items={[
          { key: 'flows', label: '出入库记录', children: <FlowTab />, destroyOnHidden: true },
          { key: 'moves', label: '库位移动记录', children: <MoveTab />, destroyOnHidden: true },
        ]}
      />
    </PageContainer>
  );
}
