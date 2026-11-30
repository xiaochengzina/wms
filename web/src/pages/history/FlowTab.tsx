// 从 History.tsx 原样搬出（巨页拆分）：Tab「出入库记录」。
import { useMemo, useState } from 'react';
import { tablePagination } from '../../ui/pagination';
import {
  App as AntApp, Button, Card, Col, DatePicker, Empty, Flex, Form, Input, Row, Select, Table, Tag, Tooltip, Typography,
} from 'antd';
import { ReloadOutlined, SearchOutlined, StopOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDate, fmtDateTime } from '../../api';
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
                <Input autoComplete="off"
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
            <ExportButton
              loadingKind={exporting ? 'xlsx' : null}
              onPick={(k) => void exportNow(k)}
              tooltip="把当前筛选条件下的全部记录导出（不受分页影响，最多 2 万条）"
            />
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
              按操作时间倒序，刚做的那一笔在最上面；第一列是单据上的业务日期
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
            scroll={{ x: 1614 }}
            pagination={tablePagination({ page, pageSize, total: data?.total ?? 0, unit: '条', setPage, setPageSize })}
            columns={[
              {
                title: '业务日期',
                dataIndex: 'bizDate',
                width: 120,
                // 表格横向滚动时锁住第一列：这一列是认单的锚，滚到右边配置列就找不到日期了
                fixed: 'left',
                // 主显业务日期；小字是这一笔真正做完的时刻（也就是本表的排序键）
                render: (_, r) => (
                  <Flex vertical gap={0}>
                    <span className="wms-num" style={{ fontWeight: 600 }}>
                      {fmtDate(r.bizDate)}
                    </span>
                    <Typography.Text type="secondary" className="wms-num" style={{ fontSize: 12 }}>
                      操作 {fmtDateTime(r.confirmedAt ?? r.createdAt).slice(5)}
                    </Typography.Text>
                  </Flex>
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
              { title: '类型', dataIndex: 'typeLabel', width: 88 },
              {
                title: '型号',
                width: 140,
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
                width: 140,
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
                width: 150,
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
                width: 66,
                align: 'right',
                render: (v: number) => <span className="wms-num">{v} 台</span>,
              },
              {
                title: '金额',
                dataIndex: 'totalAmountCents',
                width: 104,
                align: 'right',
                render: (v: number) => <Money cents={v} />,
              },
              { title: '仓库', dataIndex: 'warehouse', width: 72, render: (v: string) => v || <EmptyCell /> },
              { title: '操作人', dataIndex: 'operator', width: 88, ellipsis: { showTitle: false }, render: (v: string) => <Tooltip title={v}>{v}</Tooltip> },
              { title: '入库人', dataIndex: 'handler', width: 88, ellipsis: { showTitle: false }, render: (v: string | null) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />) },
              {
                title: '备注',
                dataIndex: 'remark',
                width: 80,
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
                        <Tooltip title={r.status === 'CONFIRMED' ? '作废并反向冲销库存（红冲）' : '作废这张草稿单'}>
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
