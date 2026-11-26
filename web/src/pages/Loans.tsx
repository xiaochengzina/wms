/**
 * 待还清单 —— 借出（LOANED）+ 送修（REPAIR）两类"外借未还"的机器。
 *
 * 用到的接口：
 *   GET  /api/loans?page&pageSize&q&overdue        外借清单 + summary 汇总（权限 stock:read，路由已守卫）
 *   POST /api/loans/:id/return   { locationId }     归还 / 返库，后端自动生成并确认一张入库单（inbound:write）
 *   POST /api/loans/:id/extend   { dueDate }        续借，改借出单的应还日期（outbound:write）
 *   GET  /api/stock/screen                          归还时选库位用（库位 + 现有台数）
 *
 * 后端没有待还清单的导出端点，导出走前端：按当前筛选条件翻页取全量后生成 CSV。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  DatePicker,
  Empty,
  Flex,
  Form,
  Input,
  Modal,
  Row,
  Select,
  Table,
  Tag,
  theme,
  Tooltip,
  Typography,
} from 'antd';
import {
  CalendarOutlined,
  ClockCircleOutlined,
  DownloadOutlined,
  ReloadOutlined,
  SearchOutlined,
  UndoOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, fmtDate } from '../api';
import type { ApiError } from '../api';
import { specLine } from '@shared/spec';
import type { Paged, ScreenData } from '../types';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import { INBOUND_TYPES, OUTBOUND_TYPES, PAGINATION, RETURN_INBOUND_TYPE, SERIAL_STATUS } from '@shared/constants';
import { useIsMobile } from '../hooks/useIsMobile';
import PageContainer from '../ui/PageContainer';
import { EmptyCell, Money, SnText, StatCard } from '../ui/Bits';
import { stockKey } from '../queryKeys';

type LoanKind = 'LOAN' | 'REPAIR';

interface LoanRow {
  id: string;
  sn: string;
  status: string;
  kind: LoanKind;
  kindLabel: string;
  product?: { id: string; sku: string; name: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null } | null;
  costCents?: number | null;
  orderNo?: string | null;
  borrowedAt?: string | null;
  dueDate?: string | null;
  overdue: boolean;
  overdueDays: number;
  daysLeft: number | null;
  dueSoon: boolean;
  customer?: string | null;
  customerPhone?: string | null;
  sourceWarehouse?: string | null;
  remark?: string | null;
}

interface LoanSummary {
  total: number;
  loaned: number;
  repair: number;
  overdue: number;
  dueSoon: number;
  noDueDate: number;
}

interface LoanResp extends Paged<LoanRow> {
  summary: LoanSummary;
}

interface ReturnResp {
  orderId: string;
  orderNo: string;
  sn: string;
  inboundType: string;
  kind: LoanKind;
  backLabel: string;
  location: { id: string; code: string; name: string };
}

interface Filters {
  q: string;
  /** '' = 全部；'1' = 只看逾期（后端 overdue=1） */
  overdue: string;
}

const INITIAL: Filters = { q: '', overdue: '' };

/** 类型的中文标签取自出库类型字典（借出 / 送修） */
const kindLabel = (r: LoanRow) => OUTBOUND_TYPES[r.kind]?.label ?? r.kindLabel;

/** 归还是叫「归还」还是「返库」，全站只按 kind 判断一次 */
const backVerb = (kind: LoanKind) => (kind === 'REPAIR' ? '返库' : '归还');

/** 到期情况的一句话描述，表格 Tag 与导出共用 */
function dueText(r: LoanRow): string {
  if (r.overdue) return `逾期 ${r.overdueDays} 天`;
  if (r.dueDate && r.daysLeft !== null) return r.daysLeft === 0 ? '今天到期' : `还剩 ${r.daysLeft} 天`;
  return '未设应还日';
}

function DueTag({ row }: { row: LoanRow }) {
  if (row.overdue) {
    return (
      <Tag color="error" className="wms-num">
        逾期 {row.overdueDays} 天
      </Tag>
    );
  }
  if (row.dueDate && row.daysLeft !== null) {
    return (
      <Tag
        color={row.dueSoon ? 'warning' : 'processing'}
        // v6 用 variant 代替已废弃的 bordered；这里顺带把反了的语义掰回来：
        // 快到期才应该更显眼（filled），平时用描边即可
        variant={row.dueSoon ? 'filled' : 'outlined'}
        className="wms-num"
      >
        {row.daysLeft === 0 ? '今天到期' : `还剩 ${row.daysLeft} 天`}
      </Tag>
    );
  }
  return <Tag variant="filled">未设应还日</Tag>;
}

const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const CSV_HEADER = [
  '序列号',
  '类型',
  '库存状态',
  '型号',
  '配置',
  '到期情况',
  '逾期天数',
  '借出日期',
  '应还日期',
  '借给',
  '联系电话',
  '原出库单号',
  '借出仓库',
  '成本(元)',
  '备注',
];

export default function Loans() {
  const { message } = AntApp.useApp();
  const { token } = theme.useToken();
  const { can } = useAuth();
  const qc = useQueryClient();
  const isMobile = useIsMobile();

  const [form] = Form.useForm<Filters>();
  const [filters, setFilters] = useState<Filters>(INITIAL);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(PAGINATION.defaultPageSize);
  const [exporting, setExporting] = useState(false);

  const [returning, setReturning] = useState<LoanRow | null>(null);
  const [extending, setExtending] = useState<LoanRow | null>(null);
  const [returnForm] = Form.useForm<{ locationId: string }>();
  const [extendForm] = Form.useForm<{ dueDate: dayjs.Dayjs }>();

  const params = useMemo(
    () => ({
      page,
      pageSize,
      q: filters.q.trim() || undefined,
      overdue: filters.overdue === '1' ? '1' : undefined,
    }),
    [page, pageSize, filters],
  );

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: stockKey('loans', params),
    queryFn: () =>
      api
        .get<LoanResp>('/loans', params)
        .catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        }),
  });

  const canReturn = can('inbound:write');
  const canExtend = can('outbound:write');

  const screen = useQuery({
    queryKey: stockKey('screen'),
    queryFn: () => api.get<ScreenData>('/stock/screen'),
    staleTime: 30_000,
    enabled: canReturn,
  });

  const locationOptions = useMemo(
    () =>
      (screen.data?.locations ?? []).map((l) => ({
        value: l.id,
        label: `${l.warehouseName} / ${l.code}（现有 ${l.qty} 台）`,
      })),
    [screen.data],
  );

  const rows = data?.items ?? [];
  const summary = data?.summary;

  /* ------------------------------------------------------------ 写操作 */

  const returnMut = useMutation({
    mutationFn: (v: { id: string; sn: string; kind: LoanKind; locationId: string }) =>
      api.post<ReturnResp>(`/loans/${v.id}/return`, { locationId: v.locationId }),
    onSuccess: (res, v) => {
      message.success(`${res.sn} 已${backVerb(v.kind)}到 ${res.location.code}，入库单 ${res.orderNo}`);
      setReturning(null);
      refreshStockViews(qc);
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const extendMut = useMutation({
    mutationFn: (v: { id: string; sn: string; dueDate: string }) =>
      api.post<{ ok: boolean; dueDate: string }>(`/loans/${v.id}/extend`, { dueDate: v.dueDate }),
    onSuccess: (res, v) => {
      message.success(`已把 ${v.sn} 的应还日期改到 ${fmtDate(res.dueDate)}`);
      setExtending(null);
      refreshStockViews(qc);
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  // 弹窗用 destroyOnHidden，Form 每次打开都是新实例：等它挂上后再写默认值，避免脏数据串到下一条
  useEffect(() => {
    if (returning) returnForm.resetFields();
  }, [returning, returnForm]);

  useEffect(() => {
    if (!extending) return;
    const base = extending.dueDate && dayjs(extending.dueDate).isAfter(dayjs()) ? dayjs(extending.dueDate) : dayjs();
    extendForm.setFieldsValue({ dueDate: base.add(30, 'day') });
  }, [extending, extendForm]);

  const openReturn = (row: LoanRow) => {
    setReturning(row);
    // 库位存量要新鲜，打开时顺带刷一次大屏数据
    qc.invalidateQueries({ queryKey: stockKey('screen') });
  };

  const openExtend = (row: LoanRow) => setExtending(row);

  /* ------------------------------------------------------------ 导出 */

  const doExport = async () => {
    setExporting(true);
    try {
      const all: LoanRow[] = [];
      let total = 0;
      // 后端单页最多 500 条，按当前筛选条件逐页取全量
      for (let p = 1; p <= 20; p += 1) {
        const res = await api.get<LoanResp>('/loans', { ...params, page: p, pageSize: 500 });
        total = res.total;
        all.push(...res.items);
        if (res.items.length === 0 || all.length >= total) break;
      }
      if (!all.length) {
        message.warning('当前条件下没有可导出的外借机器');
        return;
      }
      const body = all.map((r) =>
        [
          r.sn,
          kindLabel(r),
          SERIAL_STATUS[r.status]?.label ?? r.status,
          r.product?.name ?? '',
          // 用共用的 specLine：手拼会丢掉「核显」兜底，导出列和界面「配置」列就对不上
          specLine(r.product),
          dueText(r),
          r.overdue ? r.overdueDays : '',
          r.borrowedAt ? fmtDate(r.borrowedAt) : '',
          r.dueDate ? fmtDate(r.dueDate) : '',
          r.customer ?? '',
          r.customerPhone ?? '',
          r.orderNo ?? '',
          r.sourceWarehouse ?? '',
          r.costCents ? (r.costCents / 100).toFixed(2) : '',
          r.remark ?? '',
        ]
          .map(csvCell)
          .join(','),
      );
      const csv = `\ufeff${[CSV_HEADER.join(','), ...body].join('\r\n')}`;
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `待还清单_${dayjs().format('YYYYMMDD')}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      message.success(`已导出 ${all.length} 条待还记录`);
      if (total > all.length) message.warning(`清单共 ${total} 条，本次仅导出前 ${all.length} 条`);
    } catch (err) {
      message.error((err as ApiError).message);
    } finally {
      setExporting(false);
    }
  };

  /* ------------------------------------------------------------ 渲染 */

  const filteredEmpty = filters.q.trim() !== '' || filters.overdue === '1';
  const inboundTypeLabel = returning
    ? INBOUND_TYPES[RETURN_INBOUND_TYPE[returning.status] ?? 'LOAN_BACK']?.label ?? '入库单'
    : '入库单';

  return (
    <PageContainer
      title="待还清单"
      desc="借出和送修的机器都在这儿，归还或返库后自动回到库位"
      extra={
        <>
          <Button icon={<DownloadOutlined />} loading={exporting} onClick={doExport}>
            导出 CSV
          </Button>
          <Button icon={<ReloadOutlined />} loading={isFetching} onClick={() => refetch()}>
            刷新
          </Button>
        </>
      }
    >
      <Row gutter={[16, 16]}>
        <Col xs={12} md={8} xl={4}>
          <StatCard title="外借未还" value={summary?.total ?? 0} suffix="台" hint="借出 + 送修" loading={isLoading && !data} />
        </Col>
        <Col xs={12} md={8} xl={4}>
          <StatCard title="借出中" value={summary?.loaned ?? 0} suffix="台" hint="走「借出归还」入库" loading={isLoading && !data} />
        </Col>
        <Col xs={12} md={8} xl={4}>
          <StatCard title="送修中" value={summary?.repair ?? 0} suffix="台" hint="走「维修返库」入库" loading={isLoading && !data} />
        </Col>
        <Col xs={12} md={8} xl={4}>
          <StatCard
            title="已逾期"
            value={summary?.overdue ?? 0}
            suffix="台"
            hint="优先催还"
            accent={(summary?.overdue ?? 0) > 0 ? token.colorError : undefined}
            loading={isLoading && !data}
          />
        </Col>
        <Col xs={12} md={8} xl={4}>
          <StatCard
            title="3 天内到期"
            value={summary?.dueSoon ?? 0}
            suffix="台"
            hint="含今天到期"
            accent={(summary?.dueSoon ?? 0) > 0 ? token.colorWarning : undefined}
            loading={isLoading && !data}
          />
        </Col>
        <Col xs={12} md={8} xl={4}>
          <StatCard title="未设应还日" value={summary?.noDueDate ?? 0} suffix="台" hint="建议续借补上日期" loading={isLoading && !data} />
        </Col>
      </Row>

      <Card className="wms-card" style={{ marginTop: 16 }} styles={{ body: { paddingBottom: 12 } }}>
        <Form
          form={form}
          layout="vertical"
          initialValues={INITIAL}
          onFinish={(v) => {
            setPage(1);
            setFilters(v);
          }}
        >
          <Row gutter={[16, 0]}>
            <Col xs={24} md={14} lg={10}>
              <Form.Item name="q" label="关键词">
                <Input allowClear prefix={<SearchOutlined />} placeholder="序列号 / 型号 / 客户，留空查全部" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} lg={4}>
              <Form.Item name="overdue" label="到期情况">
                <Select
                  options={[
                    { value: '', label: '全部机器' },
                    { value: '1', label: '只看逾期' },
                  ]}
                />
              </Form.Item>
            </Col>
          </Row>
          <Flex gap={12} align="center" wrap>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={isFetching && !isLoading}>
              查询
            </Button>
            <Button
              icon={<ReloadOutlined />}
              onClick={() => {
                form.setFieldsValue(INITIAL);
                setPage(1);
                setFilters(INITIAL);
              }}
            >
              重置
            </Button>
            {summary && (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                共 <b className="wms-num">{summary.total}</b> 台在外，其中逾期{' '}
                <b className="wms-num" style={{ color: summary.overdue > 0 ? token.colorError : undefined }}>
                  {summary.overdue}
                </b>{' '}
                台
              </Typography.Text>
            )}
          </Flex>
        </Form>
      </Card>

      <Card
        className="wms-card"
        title={
          <span>
            待还机器
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              共 <b className="wms-num">{data?.total ?? 0}</b> 台（逾期排在最前）
            </Typography.Text>
          </span>
        }
        styles={{ body: rows.length || isLoading ? { padding: 0 } : { padding: 32 } }}
      >
        {!isLoading && rows.length === 0 ? (
          <Empty description={filteredEmpty ? '没有符合条件的机器，试试清空关键词或改成全部' : '机器都在库里，没有外借未还的'} />
        ) : (
          <Table<LoanRow>
            rowKey="id"
            size="middle"
            loading={isLoading || (isFetching && !!data)}
            dataSource={rows}
            scroll={{ x: isMobile ? 860 : 1520 }}
            pagination={{
              current: page,
              pageSize,
              total: data?.total ?? 0,
              showSizeChanger: true,
              pageSizeOptions: PAGINATION.pageSizes,
              showTotal: (t) => `共 ${t} 台`,
              onChange: (p, ps) => {
                setPage(p);
                setPageSize(ps);
              },
            }}
            columns={[
              {
                title: '到期情况',
                width: 130,
                fixed: isMobile ? false : 'left',
                render: (_, r) => <DueTag row={r} />,
              },
              {
                title: '类型',
                width: 84,
                render: (_, r) => <Tag variant="filled">{kindLabel(r)}</Tag>,
              },
              { title: '序列号', width: 170, render: (_, r) => <SnText value={r.sn} /> },
              {
                title: '型号',
                width: 220,
                ellipsis: { showTitle: false },
                render: (_, r) =>
                  r.product?.name ? (
                    <Tooltip title={r.product.name}>{r.product.name}</Tooltip>
                  ) : (
                    <EmptyCell />
                  ),
              },
              ...(isMobile
                ? []
                : [
                    {
                      title: '配置',
                      width: 200,
                      ellipsis: { showTitle: false },
                      render: (_: unknown, r: LoanRow) => {
                        const txt = specLine(r.product);
                        return txt ? <Tooltip title={txt}>{txt}</Tooltip> : <EmptyCell />;
                      },
                    },
                  ]),
              {
                title: '借给',
                width: 170,
                render: (_, r) =>
                  r.customer ? (
                    <Flex vertical gap={0}>
                      <span>{r.customer}</span>
                      {r.customerPhone && (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }} className="wms-num">
                          {r.customerPhone}
                        </Typography.Text>
                      )}
                    </Flex>
                  ) : (
                    <EmptyCell />
                  ),
              },
              {
                title: '借出日期',
                width: 110,
                render: (_, r) => (r.borrowedAt ? <span className="wms-num">{fmtDate(r.borrowedAt)}</span> : <EmptyCell />),
              },
              {
                title: '应还日期',
                width: 110,
                render: (_, r) => (r.dueDate ? <span className="wms-num">{fmtDate(r.dueDate)}</span> : <EmptyCell />),
              },
              {
                title: '原出库单号',
                width: 150,
                render: (_, r) => (r.orderNo ? <span className="wms-num">{r.orderNo}</span> : <EmptyCell />),
              },
              ...(isMobile
                ? []
                : [
                    {
                      title: '借出仓库',
                      width: 110,
                      render: (_: unknown, r: LoanRow) => r.sourceWarehouse ?? <EmptyCell />,
                    },
                    {
                      title: '入库价',
                      width: 110,
                      align: 'right' as const,
                      render: (_: unknown, r: LoanRow) => <Money cents={r.costCents} />,
                    },
                  ]),
              {
                title: '操作',
                width: 150,
                fixed: 'right',
                render: (_, r) => {
                  const links = [];
                  if (canReturn) {
                    links.push(
                      <Button key="back" type="link" size="small" icon={<UndoOutlined />} onClick={() => openReturn(r)}>
                        {backVerb(r.kind)}
                      </Button>,
                    );
                  }
                  if (canExtend && r.kind === 'LOAN') {
                    links.push(
                      <Button key="ext" type="link" size="small" icon={<CalendarOutlined />} onClick={() => openExtend(r)}>
                        续借
                      </Button>,
                    );
                  }
                  return links.length ? <Flex gap={0}>{links}</Flex> : <EmptyCell />;
                },
              },
            ]}
          />
        )}
      </Card>

      {/* 归还 / 返库：后端自动生成并确认一张入库单 */}
      <Modal
        title={returning ? `${backVerb(returning.kind)} ${returning.sn}` : '归还机器'}
        open={!!returning}
        onCancel={() => setReturning(null)}
        onOk={() => returnForm.submit()}
        okText={`确认${returning ? backVerb(returning.kind) : '归还'}`}
        confirmLoading={returnMut.isPending}
        width={isMobile ? '92%' : 520}
        destroyOnHidden
      >
        {returning && (
          <Flex vertical gap={12}>
            <Flex vertical gap={2}>
              <Typography.Text strong>
                <SnText value={returning.sn} /> · {kindLabel(returning)}
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                {returning.product?.name ?? '未知型号'}
                {returning.customer ? ` · 借给 ${returning.customer}` : ''}
                {` · 应还 ${returning.dueDate ? fmtDate(returning.dueDate) : '未设置'}`}
              </Typography.Text>
              {returning.overdue && (
                <Typography.Text style={{ color: token.colorError, fontSize: 13 }}>
                  这台机器已逾期 {returning.overdueDays} 天，{backVerb(returning.kind)}后清单会自动少一条
                </Typography.Text>
              )}
            </Flex>

            <Form
              form={returnForm}
              layout="vertical"
              onFinish={(v) =>
                returnMut.mutate({ id: returning.id, sn: returning.sn, kind: returning.kind, locationId: v.locationId })
              }
            >
              <Form.Item
                name="locationId"
                label={`${backVerb(returning.kind)}到的库位`}
                rules={[{ required: true, message: `请选择${backVerb(returning.kind)}到的库位` }]}
              >
                <Select
                  showSearch
                  optionFilterProp="label"
                  loading={screen.isFetching}
                  placeholder={returning.kind === 'REPAIR' ? '选一个返库库位' : '选一个归还库位'}
                  options={locationOptions}
                  notFoundContent={
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有可选库位，请先到库位管理新建" />
                  }
                />
              </Form.Item>
            </Form>

            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              <ClockCircleOutlined style={{ marginRight: 6 }} />
              确认后自动生成并确认一张「{inboundTypeLabel}」入库单，机器恢复在库并占用所选库位。
            </Typography.Text>
          </Flex>
        )}
      </Modal>

      {/* 续借：改借出单的应还日期 */}
      <Modal
        title={extending ? `续借 ${extending.sn}` : '续借'}
        open={!!extending}
        onCancel={() => {
          setExtending(null);
          extendForm.resetFields();
        }}
        onOk={() => extendForm.submit()}
        okText="确认续借"
        confirmLoading={extendMut.isPending}
        width={isMobile ? '92%' : 460}
        destroyOnHidden
      >
        {extending && (
          <Flex vertical gap={12}>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              {extending.product?.name ?? '未知型号'} · 当前应还日期：
              {extending.dueDate ? fmtDate(extending.dueDate) : '未设置'}
            </Typography.Text>
            <Form
              form={extendForm}
              layout="vertical"
              onFinish={(v) =>
                extendMut.mutate({
                  id: extending.id,
                  sn: extending.sn,
                  dueDate: v.dueDate.format('YYYY-MM-DD'),
                })
              }
            >
              <Form.Item
                name="dueDate"
                label="新的应还日期"
                rules={[{ required: true, message: '请选择新的应还日期' }]}
                extra="默认在当前应还日期上加 30 天，可自行调整"
              >
                <DatePicker
                  style={{ width: '100%' }}
                  placeholder="选择新的应还日期"
                  disabledDate={(d) => d.isBefore(dayjs().startOf('day'))}
                />
              </Form.Item>
            </Form>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              送修的机器不能续借，修好后请直接点「返库」。
            </Typography.Text>
          </Flex>
        )}
      </Modal>
    </PageContainer>
  );
}
