// 从 History.tsx 原样搬出（巨页拆分）：Tab「出入库记录」。
import { useMemo, useState } from 'react';
import { tablePagination } from '../../ui/pagination';
import {
  App as AntApp, Button, Card, Col, DatePicker, Empty, Flex, Form, Input, Row, Select, Table, Tag, Tooltip, Typography,
} from 'antd';
import { ReloadOutlined, SearchOutlined, StopOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDateTime } from '../../api';
import type { ApiError } from '../../api';
import { specLine } from '@shared/spec';
import { useAuth } from '../../auth';
import { refreshStockViews } from '../../refresh';
import { PAGINATION } from '@shared/constants';
import type { Paged } from '../../types';
import ExportButton from '../../ui/ExportButton';
import { EmptyCell, Money, OrderStatusTag, SnText } from '../../ui/Bits';
import { stockKey } from '../../queryKeys';
import { OrderDrawer } from './OrderDrawer';
import { downloadSheet, rangeQuery } from './lib';
import { INITIAL_FLOW, STATUS_OPTIONS, TYPE_OPTIONS, type FlowForm, type FlowRow } from './types';
import { unwrapScan } from '@shared/label-payload';


export function FlowTab() {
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
    // orderId 而不是 id：id 现在是"单据 id#序列号"这个行键，拿它去 cancel 会 404
    mutationFn: (row: FlowRow) => api.post(`/${row.direction === 'IN' ? 'inbound' : 'outbound'}/${row.orderId}/cancel`),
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
    // 用 `resetFields()`（回到 `<Form initialValues>`）而不是 `setFieldsValue(INITIAL)`：
    // 后者只清它**列出来的那几个键**，将来在筛选卡里加一个字段忘了同步 INITIAL，
    // 「重置」就会留下"界面还显示着条件、查的却是全部"这种不报错的错
    // （`/query` 上真发生过：INITIAL 只有 status，型号那格重置后仍显示旧值）。
    form.resetFields();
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
    // 一行是一台机器，但**作废的对象始终是整张单**（单据才是记账单位，逐台撤销会造成
    // "半张单已作废、半张单还在"这种流水与余额对不上的状态）。所以这里必须说清楚范围。
    const batch = row.snCount > 1 ? `（该单共 ${row.snCount} 台，会一起作废）` : '';
    modal.confirm({
      title: `作废这张单据？${batch}`,
      content:
        row.status === 'CONFIRMED'
          ? `系统会按单号 ${row.orderNo} 自动反向冲销库存（红冲），并把机器恢复原状。如果这些机器之后又发生过别的业务，作废会被拒绝。`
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
                <Input autoComplete="off"
                  allowClear
                  prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,0.25)' }} />}
                  placeholder="单号 / SN / 型号"
                  onPressEnter={(e) => {
                    // 扫码枪扫自家标签会送来一串混淆文本：回车那一刻换成序列号，其余原样放过
                    const v = unwrapScan(e.currentTarget.value);
                    if (v !== e.currentTarget.value) form.setFieldValue('keyword', v);
                    form.submit();
                  }}
                />
              </Form.Item>
            </Col>
            <Col xs={24} md={12} lg={7}>
              <Form.Item
                name="range"
                label="业务日期"
                tooltip="按单据上的业务日期筛（批量导入的历史单只有这个日期可筛）。列表里显示的那一列是操作时间，两者可以不是同一天；要看这张单的业务日期与全部明细，点「详情」或去「单据中心」。"
              >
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
            <ExportButton
              loadingKind={exporting ? 'xlsx' : null}
              onPick={(k) => void exportNow(k)}
              tooltip="把当前筛选条件下的全部记录导出（不受分页影响，最多 2 万条）"
            />
            {data && (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                共 <b className="wms-num">{data.total}</b> 条
                <Tooltip title="一台机器一条记录；同一张单的几台各算一条">
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>（按机器计）</Typography.Text>
                </Tooltip>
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
              按「操作时间」倒序，刚做的那一台在最上面；一台机器一行，同一张单拆出来的几行是同一个时刻（精确到秒），
              「同单」列是这台在该单里的序号。这一页只显示操作时间，单据上的业务日期点「详情」看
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
            scroll={{ x: 1592 }}
            pagination={tablePagination({ page, pageSize, total: data?.total ?? 0, unit: '条', setPage, setPageSize })}
            columns={[
              {
                title: '操作时间',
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
                dataIndex: 'direction',
                width: 74,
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
              { title: '类型', dataIndex: 'typeLabel', width: 84 },
              {
                title: '型号',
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
                width: 118,
                // 只填台数、还没落到具体机器的单（草稿 / 老库历史单）：这里不能说"—"，
                // "—"在别处是"这行没数据"，而这张单确实有 50 台在路上
                render: (_, r) => (r.sn ? <SnText value={r.sn} /> : <Typography.Text type="secondary">未分配</Typography.Text>),
              },
              {
                // 拆行的代价是"这一单总共几台"没地方看了，用序次把它带在行内：3/50 = 该单第 3 台、共 50 台
                title: '同单',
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
                dataIndex: 'amountCents',
                width: 92,
                align: 'right',
                // 一台一行 → 这一列是**单台**金额；整单合计在「详情」抽屉里
                render: (v: number, r) =>
                  r.sn === null ? (
                    <Tooltip title="这张单没有可落位的机器，金额是整单合计">
                      <span>
                        <Money cents={v} />
                      </span>
                    </Tooltip>
                  ) : (
                    <Money cents={v} />
                  ),
              },
              { title: '仓库', dataIndex: 'warehouse', width: 72, render: (v: string) => v || <EmptyCell /> },
              { title: '操作人', dataIndex: 'operator', width: 88, ellipsis: { showTitle: false }, render: (v: string) => <Tooltip title={v}>{v}</Tooltip> },
              { title: '入库人', dataIndex: 'handler', width: 88, ellipsis: { showTitle: false }, render: (v: string | null) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />) },
              {
                title: '备注',
                dataIndex: 'remark',
                width: 74,
                ellipsis: { showTitle: false },
                render: (v: string) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />),
              },
              {
                title: '操作',
                width: 144,
                fixed: 'right',
                render: (_, r) => (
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
