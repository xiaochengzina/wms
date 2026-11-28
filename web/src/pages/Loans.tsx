/**
 * 待还清单 —— 借出（LOANED）+ 送修（REPAIR）两类"外借未还"的机器。
 *
 * 用到的接口：
 *   GET  /api/loans?page&pageSize&q&overdue        外借清单 + summary 汇总（权限 stock:read，路由已守卫）
 *   POST /api/loans/:id/return   { locationId }     归还 / 返库，后端自动生成并确认一张入库单（inbound:write）
 *   POST /api/loans/:id/extend   { dueDate }        续借，改借出单的应还日期（outbound:write）
 *   GET  /api/stock/screen                          归还时选库位用（库位 + 现有台数）
 *   GET  /api/loans/export[.xlsx]?q&overdue         按当前筛选导出全部（Excel / CSV，服务端生成）
 */
import { useEffect, useMemo, useState } from 'react';
import { tablePagination } from '../ui/pagination';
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
  CameraOutlined,
  ClockCircleOutlined,
  ReloadOutlined,
  SearchOutlined,
  UndoOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, downloadFile, fmtDate } from '../api';
import { parseSn } from '../utils';
import type { ApiError } from '../api';
import { specLine } from '@shared/spec';
import type { Paged, ScreenData } from '../types';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import { INBOUND_TYPES, LIMITS, OUTBOUND_TYPES, PAGINATION, RETURN_INBOUND_TYPE } from '@shared/constants';
import { useIsMobile } from '../hooks/useIsMobile';
import PageContainer from '../ui/PageContainer';
import ExportButton from '../ui/ExportButton';
import { EmptyCell, LoadError, Money, SnText, StatCard } from '../ui/Bits';
import { stockKey } from '../queryKeys';
import CameraScanner from '../components/CameraScanner';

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
  const [scanOpen, setScanOpen] = useState(false);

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

  const { data, isLoading, isFetching, refetch, isError, error } = useQuery({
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

  /**
   * 走服务端导出接口（Excel / CSV 两份）。
   *
   * 原来这里在前端逐页拉 500 条再自己拼 CSV：界面上就只有「导出 CSV」一个选项，
   * 想要 Excel 得人另存；而且列定义在页面里写了一份，服务端再写一份就会漂移。
   * 现在取数与列都收在 routes/loans.ts 的 buildLoanRows，和列表同一套口径。
   */
  const exportNow = async (kind: 'xlsx' | 'csv') => {
    setExporting(true);
    try {
      const search = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === '' || k === 'page' || k === 'pageSize') continue;
        search.set(k, String(v));
      }
      const base = kind === 'xlsx' ? '/api/loans/export.xlsx' : '/api/loans/export';
      const name = `待还清单_${dayjs().format('YYYYMMDD-HHmm')}.${kind}`;
      const { rows, truncated } = await downloadFile(`${base}?${search.toString()}`, name);
      if (truncated) {
        message.warning(`清单超过 ${LIMITS.exportRows} 条，本次只导出了前 ${LIMITS.exportRows} 条 —— 请用关键词或「只看逾期」缩小范围`, 6);
      } else {
        message.success(rows != null ? `已导出 ${rows} 条待还记录` : '已导出');
      }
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
          <ExportButton loadingKind={exporting ? 'xlsx' : null} onPick={(k) => void exportNow(k)} />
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
                <Input autoComplete="off"
                  // 带 suffix 时 style 落在 affix wrapper 上，会被按钮撑高，锁回 controlHeight
                  style={{ height: token.controlHeight }}
                  allowClear
                  prefix={<SearchOutlined />}
                  placeholder="序列号 / 型号 / 客户，留空查全部"
                  onPressEnter={() => form.submit()}
                  suffix={
                    <Tooltip title="相机扫码">
                      <Button
                        type="text"
                        size="small"
                        aria-label="待还清单相机扫码"
                        icon={<CameraOutlined />}
                        style={{ width: 28, height: 28, padding: 0 }}
                        onClick={() => setScanOpen(true)}
                      />
                    </Tooltip>
                  }
                />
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
          isError ? (
            // 失败时说"机器都在库里，没有外借未还的"是最坏情况：那正是这个清单要回答的问题
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={<LoadError error={error} onRetry={() => refetch()} retrying={isFetching} what="待还清单" />}
            />
          ) : (
            <Empty description={filteredEmpty ? '没有符合条件的机器，试试清空关键词或改成全部' : '机器都在库里，没有外借未还的'} />
          )
        ) : (
          <Table<LoanRow>
            rowKey="id"
            size="middle"
            loading={isLoading || (isFetching && !!data)}
            dataSource={rows}
            scroll={{ x: isMobile ? 860 : 1586 }}
            pagination={tablePagination({ page, pageSize, total: data?.total ?? 0, unit: '台', setPage, setPageSize })}
            columns={[
              {
                title: '到期情况',
                width: 126,
                fixed: isMobile ? false : 'left',
                render: (_, r) => <DueTag row={r} />,
              },
              {
                title: '类型',
                width: 76,
                render: (_, r) => <Tag variant="filled">{kindLabel(r)}</Tag>,
              },
              { title: '序列号', width: 156, render: (_, r) => <SnText value={r.sn} /> },
              {
                title: '型号',
                width: 160,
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
                      width: 150,
                      ellipsis: { showTitle: false },
                      render: (_: unknown, r: LoanRow) => {
                        const txt = specLine(r.product);
                        return txt ? <Tooltip title={txt}>{txt}</Tooltip> : <EmptyCell />;
                      },
                    },
                  ]),
              {
                title: '借给',
                width: 180,
                render: (_, r) =>
                  r.customer ? (
                    <Flex vertical gap={0}>
                      {/* 客户档案里最长的是 12 个汉字的单位名，180 装不下：截断 + 悬浮全称，
                          否则整名单元格会被撑高、和操作列挤在一起 */}
                      <Typography.Text ellipsis={{ tooltip: r.customer }} style={{ maxWidth: '100%' }}>
                        {r.customer}
                      </Typography.Text>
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
                width: 116,
                render: (_, r) => (r.borrowedAt ? <span className="wms-num">{fmtDate(r.borrowedAt)}</span> : <EmptyCell />),
              },
              {
                title: '应还日期',
                width: 116,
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
                      width: 80,
                      render: (_: unknown, r: LoanRow) => r.sourceWarehouse ?? <EmptyCell />,
                    },
                    {
                      title: '入库价',
                      width: 112,
                      align: 'right' as const,
                      render: (_: unknown, r: LoanRow) => <Money cents={r.costCents} />,
                    },
                  ]),
              {
                title: '操作',
                width: 164,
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
                    // 归还弹窗里的库位下拉：取数失败说成"没有可选库位，请先去新建"是最坏的一种误导 ——
                    // 操作员正站在要收机的机器前面，看到这句就会去新建一个重复库位。
                    screen.isError ? (
                      <LoadError error={screen.error} onRetry={() => screen.refetch()} retrying={screen.isFetching} what="库位" />
                    ) : (
                      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有可选库位，请先到库位管理新建" />
                    )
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

      {/* 扫一下就知道这台有没有还：结果写进关键词并立刻查 */}
      <CameraScanner
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        title="相机扫码（序列号）"
        onDetect={(code) => {
          const hit = parseSn(code)[0];
          if (!hit) return;
          form.setFieldsValue({ q: hit } as Filters);
          form.submit();
        }}
      />
    </PageContainer>
  );
}
