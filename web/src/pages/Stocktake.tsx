import { useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Drawer,
  Empty,
  Flex,
  Form,
  Input,
  Modal,
  Row,
  Segmented,
  Select,
  Table,
  Tag,
  theme,
  Typography,
} from 'antd';
import {
  CameraOutlined,
  CheckCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  ScanOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDateTime, type ApiError } from '../api';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import { parseSn } from '../utils';
import { specLine } from '@shared/spec';
import { useIsMobile } from '../hooks/useIsMobile';
import CameraScanner from '../components/CameraScanner';
import PageContainer from '../ui/PageContainer';
import { EmptyCell, SnText, StatCard } from '../ui/Bits';
import { LIMITS, PAGINATION } from '@shared/constants';
import type { Options, Paged } from '../types';
import { stockKey } from '../queryKeys';

/* ------------------------------------------------------------------ 类型 */

interface Stat {
  expected: number;
  scanned: number;
  scannedExpected: number;
  missing: number;
  extra: number;
}

interface StocktakeRow {
  id: string;
  code: string;
  status: string;
  warehouseName: string;
  /** 详情接口返回整行，带 warehouseId —— 「按盘亏开单」要用它建出库单 */
  warehouseId?: string;
  locationCode: string | null;
  locationName: string | null;
  remark?: string | null;
  createdAt: string;
  finishedAt?: string | null;
  stat: Stat;
}

interface StocktakeItem {
  id: string;
  sn: string;
  productName?: string | null;
  /** 明细行快照的商品 id，「按盘亏开单」按它分组 */
  productId?: string | null;
  /** 接口按 productId 现查挂上来的配置，盘点时用来确认"这台是不是那台" */
  product?: { name?: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null } | null;
  expected: boolean;
  scannedAt?: string | null;
}

interface StocktakeDetail extends StocktakeRow {
  items: StocktakeItem[];
}

interface ScanResult {
  updated: number;
  added: number;
  stat: Stat;
}

interface CreateValues {
  warehouseId: string;
  locationId?: string | null;
  remark?: string;
}

type ItemFilter = 'all' | 'missing' | 'extra' | 'scanned';

/* ------------------------------------------------------------------ 常量 */

type TakeStatusKey = 'DRAFT' | 'DONE' | 'CANCELLED';

const TAKE_STATUS: Record<TakeStatusKey, { label: string; color: string }> = {
  DRAFT: { label: '进行中', color: 'processing' },
  DONE: { label: '已完成', color: 'success' },
  CANCELLED: { label: '已作废', color: 'default' },
};

/**
 * 接口回来的状态是 string，可能不在字典里（后端加了新状态而前端没跟上），
 * 所以这里显式返回"可能没有"，让渲染处保留 `?? st.status` 的兜底文案。
 * 不写成 `Record<string, …>` 是因为那样连 `TAKE_STATUS.DRAFT` 这种具名取值也变成可能没有。
 */
const takeStatusMeta = (s: string): { label: string; color: string } | undefined =>
  Object.hasOwn(TAKE_STATUS, s) ? TAKE_STATUS[s as TakeStatusKey] : undefined;

const STATUS_OPTIONS = [
  { value: 'ALL', label: '全部状态' },
  { value: 'DRAFT', label: TAKE_STATUS.DRAFT.label },
  { value: 'DONE', label: TAKE_STATUS.DONE.label },
  { value: 'CANCELLED', label: TAKE_STATUS.CANCELLED.label },
];

const errText = (err: unknown) => (err as ApiError).message || '操作失败，请稍后重试';

/**
 * 一次可登记的扫码条数：与后端 `routes/stocktakes.ts` 同一个出处（`LIMITS.stocktakeScan`），
 * 超过就是 400。数字写在 shared 里，界面提示和后端校验不会各说各话。
 */
const SCAN_LIMIT = LIMITS.stocktakeScan;

/* ------------------------------------------------------------------ 页面 */

export default function Stocktake() {
  const { can } = useAuth();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const { token } = theme.useToken();
  const isMobile = useIsMobile();

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);
  const [statusFilter, setStatusFilter] = useState('ALL');

  const [createOpen, setCreateOpen] = useState(false);
  const [createForm] = Form.useForm<CreateValues>();

  const [detailId, setDetailId] = useState<string | null>(null);
  const [snText, setSnText] = useState('');
  const [itemFilter, setItemFilter] = useState<ItemFilter>('all');
  const [cameraOpen, setCameraOpen] = useState(false);
  const scanRef = useRef<ComponentRef<typeof Input.TextArea>>(null);

  const canAdjust = can('stock:adjust');

  /* ------------------------------------------------ 数据查询 */

  const listQuery = useQuery({
    queryKey: stockKey('stocktakes', { page, pageSize, status: statusFilter }),
    queryFn: () =>
      api
        .get<Paged<StocktakeRow>>('/stocktakes', {
          page,
          pageSize,
          status: statusFilter === 'ALL' ? undefined : statusFilter,
        })
        .catch((err) => {
          message.error(errText(err));
          throw err;
        }),
  });

  const optionsQuery = useQuery({
    queryKey: stockKey('options'),
    queryFn: () =>
      api
        .get<Options>('/options')
        .catch((err) => {
          message.error(errText(err));
          throw err;
        }),
  });

  const detailQuery = useQuery({
    queryKey: stockKey('stocktake', detailId),
    queryFn: () =>
      api
        .get<StocktakeDetail>(`/stocktakes/${detailId}`)
        .catch((err) => {
          message.error(errText(err));
          throw err;
        }),
    enabled: !!detailId,
  });

  const refreshAll = (id?: string | null) => {
    qc.invalidateQueries({ queryKey: stockKey('stocktakes') });
    if (id) qc.invalidateQueries({ queryKey: stockKey('stocktake', id) });
  };

  /**
   * 按盘亏一键开单。
   *
   * 以前这条差异只有一段文字告诉人"去发货出库选其它出库"，可差异动辄几十台，
   * 逐台到出库页重扫一遍既不现实也容易漏 —— 明细和商品 id 都在这一页上了，就该在这里落地。
   * 走的是 /outbound 的 confirm=true（建单+确认同一个事务），与其它出库入口同一条后端路径。
   */
  const diffOut = useMutation({
    mutationFn: (v: { type: 'OTHER' | 'SCRAP'; warehouseId: string; lines: { productId: string; qty: number; snList: string[]; unitPriceCents: number }[] }) =>
      api.post<{ orderNo: string }>('/outbound', { ...v, confirm: true }),
    onSuccess: (res) => {
      message.success(`已开出库单 ${res.orderNo} 并确认，库存已扣减`);
      // 只调 refreshStockViews：它按 ['stock'] 前缀整体失效，已经把
      // stocktakes（列表）和 stocktake/<id>（详情）都包进去了。
      // 原来这里紧接着又 refreshAll(detailId) 一次，同一次开单把详情拉两遍。
      refreshStockViews(qc);
    },
    onError: (err) => message.error(errText(err)),
  });

  const openDiffOut = (type: 'OTHER' | 'SCRAP') => {
    const d = detailQuery.data;
    if (!d) return;
    const missing = (d.items ?? []).filter((i) => i.expected && !i.scannedAt);
    if (!missing.length) return message.info('没有未盘到的机器');
    if (!d.warehouseId) return message.error('盘点单缺少仓库信息，无法开单');
    const byProduct = new Map<string, string[]>();
    for (const m of missing) {
      if (!m.productId) continue;
      byProduct.set(m.productId, [...(byProduct.get(m.productId) ?? []), m.sn]);
    }
    if (!byProduct.size) return message.error('盘亏明细里缺少商品信息，请刷新后重试');
    modal.confirm({
      title: `把 ${missing.length} 台未盘到的机器开成「${type === 'SCRAP' ? '报废' : '其它出库'}」？`,
      content:
        '这会立刻确认出库并扣减库存。机器实物如果只是放错了库位，请改用「库位管理」移动，不要开单。',
      okText: '确认开单',
      okButtonProps: { danger: true },
      cancelText: '再想想',
      onOk: () =>
        diffOut.mutateAsync({
          type,
          warehouseId: d.warehouseId!,
          lines: [...byProduct.entries()].map(([productId, sns]) => ({
            productId,
            qty: sns.length,
            snList: sns,
            unitPriceCents: 0,
          })),
        }),
    });
  };

  /* ------------------------------------------------ 写操作 */

  const createMut = useMutation({
    mutationFn: (values: CreateValues) =>
      api.post<{ id: string; code: string }>('/stocktakes', values),
    onSuccess: (st) => {
      message.success(`盘点单 ${st.code} 已创建`);
      setCreateOpen(false);
      createForm.resetFields();
      refreshAll();
      openDetail(st.id);
    },
    onError: (err) => message.error(errText(err)),
  });

  const scanMut = useMutation({
    mutationFn: (sns: string[]) =>
      api.post<ScanResult>(`/stocktakes/${detailId}/scan`, { sns }),
    onSuccess: (res, sns) => {
      if (res.added > 0) {
        message.warning(`扫到 ${sns.length} 个，其中 ${res.added} 个不在应盘清单里（已记为「多出来」）`);
      } else if (res.updated > 0) {
        message.success(`已登记 ${res.updated} 台`);
      } else {
        message.info('没有新增：这些序列号之前都已登记过');
      }
      setSnText('');
      focusScan();
      refreshAll(detailId);
    },
    onError: (err) => message.error(errText(err)),
  });

  const finishMut = useMutation({
    mutationFn: () => api.post<{ status: string }>(`/stocktakes/${detailId}/finish`),
    onSuccess: () => {
      message.success('盘点已结束');
      refreshAll(detailId);
    },
    onError: (err) => message.error(errText(err)),
  });

  const cancelMut = useMutation({
    mutationFn: (id: string) => api.post<{ status: string }>(`/stocktakes/${id}/cancel`),
    onSuccess: () => {
      message.success('盘点单已作废');
      refreshAll(detailId);
    },
    onError: (err) => message.error(errText(err)),
  });

  /* ------------------------------------------------ 交互 */

  function openDetail(id: string) {
    setDetailId(id);
    setItemFilter('all');
    setSnText('');
  }

  function closeDetail() {
    setDetailId(null);
    setSnText('');
    setItemFilter('all');
  }

  /** 扫码枪场景：操作后焦点始终回到扫码输入框 */
  function focusScan() {
    setTimeout(() => scanRef.current?.focus(), 120);
  }

  function submitScan() {
    if (!detailId || scanMut.isPending) return;
    const sns = parseSn(snText);
    if (sns.length === 0) {
      message.warning('请先扫码或粘贴序列号');
      return;
    }
    // 后端一次最多收 LIMITS.stocktakeScan 条（routes/stocktakes.ts），超了整批 400。
    // 先在这里拦下来：和出库/库位页同一个道理 —— 界面放行、后端报错，
    // 操作员看到的是"点了没反应"，而不是"这一批太多了，请分批"。
    if (sns.length > SCAN_LIMIT) {
      message.warning(`一次最多登记 ${SCAN_LIMIT} 条，当前 ${sns.length} 条，请分批扫码`, 6);
      return;
    }
    scanMut.mutate(sns);
  }

  function askFinish() {
    if (!detailId) return;
    const s = detailQuery.data?.stat;
    modal.confirm({
      title: '结束盘点？',
      content: s
        ? `应盘 ${s.expected} 台，已盘到 ${s.scannedExpected} 台，未盘到 ${s.missing} 台，多出来 ${s.extra} 台。` +
          '结束后不能再扫码。差异只作记录，不改动库存，盘盈盘亏请另行开单处理。'
        : '结束后不能再扫码。',
      okText: '确认结束',
      cancelText: '再盘一会儿',
      onOk: () => finishMut.mutateAsync().catch(() => undefined),
    });
  }

  function askCancel(row: StocktakeRow) {
    modal.confirm({
      title: `作废盘点单 ${row.code}？`,
      content: '作废只影响这张盘点单本身，不会改动任何库存数据。',
      okText: '确定作废',
      okButtonProps: { danger: true },
      onOk: () => cancelMut.mutateAsync(row.id).catch(() => undefined),
    });
  }

  /* ------------------------------------------------ 派生数据 */

  const pickedWarehouseId = Form.useWatch('warehouseId', createForm);
  const locationOptions = useMemo(() => {
    const wh = (optionsQuery.data?.warehouses ?? []).find((w) => w.id === pickedWarehouseId);
    return (wh?.locations ?? []).map((l) => ({ value: l.id, label: `${l.code} ${l.name}` }));
  }, [optionsQuery.data, pickedWarehouseId]);

  const st = detailQuery.data;
  const stat = st?.stat;
  const items = st?.items ?? [];
  const filteredItems = useMemo(
    () =>
      items.filter((i) => {
        if (itemFilter === 'missing') return i.expected && !i.scannedAt;
        if (itemFilter === 'extra') return !i.expected;
        if (itemFilter === 'scanned') return !!i.scannedAt;
        return true;
      }),
    [items, itemFilter],
  );

  const rows = listQuery.data?.items ?? [];

  const resultTag = (i: StocktakeItem) => {
    if (!i.expected) return <Tag color="orange">多出来</Tag>;
    if (i.scannedAt) return <Tag color="green">已盘到</Tag>;
    return <Tag color="red">未盘到</Tag>;
  };

  /* ------------------------------------------------ 渲染 */

  return (
    <PageContainer
      title="库存盘点"
      desc="按库位或整仓建单，扫码清点，自动比对盘盈盘亏，不改库存"
      extra={
        canAdjust && (
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
            新建盘点
          </Button>
        )
      }
    >
      {/* 筛选区 */}
      <Card className="wms-card" styles={{ body: { padding: '16px 24px' } }}>
        <Flex align="center" justify="space-between" gap={12} wrap>
          <Flex align="center" gap={12} wrap>
            <Typography.Text type="secondary">状态</Typography.Text>
            <Select
              value={statusFilter}
              options={STATUS_OPTIONS}
              style={{ width: 140 }}
              onChange={(v) => {
                setStatusFilter(v);
                setPage(1);
              }}
            />
          </Flex>
          <Flex align="center" gap={12} wrap>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              盘点只做应盘与实盘的比对，不写库存流水
            </Typography.Text>
            <Button icon={<ReloadOutlined />} loading={listQuery.isFetching && !listQuery.isLoading} onClick={() => listQuery.refetch()}>
              刷新
            </Button>
          </Flex>
        </Flex>
      </Card>

      {/* 盘点单列表 */}
      <Card
        className="wms-card"
        title={
          <span>
            盘点单
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              共 <b className="wms-num">{listQuery.data?.total ?? 0}</b> 张
            </Typography.Text>
          </span>
        }
        styles={{ body: rows.length || listQuery.isLoading ? { padding: 0 } : { padding: 32 } }}
      >
        {!listQuery.isLoading && rows.length === 0 ? (
          <Empty description={statusFilter === 'ALL' ? '还没有盘点记录，点「新建盘点」开始' : '该状态下没有盘点单'} />
        ) : (
          <Table<StocktakeRow>
            rowKey="id"
            size="middle"
            loading={listQuery.isLoading}
            dataSource={rows}
            scroll={{ x: 1220 }}
            pagination={{
              current: page,
              pageSize,
              total: listQuery.data?.total ?? 0,
              showSizeChanger: true,
              pageSizeOptions: PAGINATION.pageSizes,
              showTotal: (t) => `共 ${t} 张`,
              onChange: (p, ps) => {
                setPage(p);
                setPageSize(ps);
              },
            }}
            columns={[
              {
                title: '盘点单号',
                dataIndex: 'code',
                width: 150,
                render: (v: string) => <span className="wms-num">{v}</span>,
              },
              {
                title: '盘点范围',
                width: 220,
                render: (_, r) =>
                  r.locationCode
                    ? `${r.warehouseName} / ${r.locationCode} ${r.locationName ?? ''}`.trim()
                    : `${r.warehouseName}（全仓）`,
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 100,
                align: 'center',
                render: (v: string) => <Tag color={takeStatusMeta(v)?.color}>{takeStatusMeta(v)?.label ?? v}</Tag>,
              },
              {
                title: '应盘',
                width: 80,
                align: 'right',
                render: (_, r) => <span className="wms-num">{r.stat.expected} 台</span>,
              },
              {
                title: '已盘到',
                width: 84,
                align: 'right',
                render: (_, r) => <span className="wms-num">{r.stat.scannedExpected} 台</span>,
              },
              {
                title: '未盘到',
                width: 84,
                align: 'right',
                render: (_, r) =>
                  r.stat.missing > 0 ? <Tag color="red">{r.stat.missing}</Tag> : <span className="wms-num">0</span>,
              },
              {
                title: '多出来',
                width: 84,
                align: 'right',
                render: (_, r) =>
                  r.stat.extra > 0 ? <Tag color="orange">{r.stat.extra}</Tag> : <span className="wms-num">0</span>,
              },
              {
                title: '创建时间',
                dataIndex: 'createdAt',
                width: 150,
                render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span>,
              },
              {
                title: '结束时间',
                dataIndex: 'finishedAt',
                width: 150,
                render: (v?: string | null) => (v ? <span className="wms-num">{fmtDateTime(v)}</span> : <EmptyCell />),
              },
              {
                title: '操作',
                width: 150,
                fixed: 'right',
                render: (_, r) => (
                  <Flex gap={12}>
                    <Typography.Link onClick={() => openDetail(r.id)}>
                      {r.status === 'DRAFT' ? '继续盘点' : '查看'}
                    </Typography.Link>
                    {r.status !== 'CANCELLED' && canAdjust && (
                      <Typography.Link type="danger" onClick={() => askCancel(r)}>
                        <StopOutlined /> 作废
                      </Typography.Link>
                    )}
                  </Flex>
                ),
              },
            ]}
          />
        )}
      </Card>

      {/* 新建盘点 */}
      <Modal
        title="新建盘点"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => createForm.submit()}
        okText="开始盘点"
        okButtonProps={{ loading: createMut.isPending }}
        destroyOnHidden
      >
        <Form<CreateValues>
          form={createForm}
          layout="vertical"
          style={{ marginTop: 12 }}
          onFinish={(values) => createMut.mutate(values)}
        >
          <Form.Item name="warehouseId" label="仓库" rules={[{ required: true, message: '请选择仓库' }]}>
            <Select
              placeholder="选择仓库"
              showSearch
              optionFilterProp="label"
              options={(optionsQuery.data?.warehouses ?? []).map((w) => ({ value: w.id, label: w.name }))}
              onChange={() => createForm.setFieldValue('locationId', undefined)}
            />
          </Form.Item>
          <Form.Item name="locationId" label="库位" extra="不选就是整仓盘点">
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              disabled={!pickedWarehouseId}
              placeholder={pickedWarehouseId ? '选择库位（可留空）' : '请先选择仓库'}
              options={locationOptions}
            />
          </Form.Item>
          <Form.Item
            name="remark"
            label="备注"
            rules={[{ max: 200, message: '备注不能超过 200 字' }]}
          >
            <Input placeholder="可选，如：月度盘点 / 抽盘" onPressEnter={() => createForm.submit()} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 盘点详情 / 扫码清点 */}
      <Drawer
        title={
          <Flex align="center" gap={10} wrap>
            <span>{st ? `盘点 ${st.code}` : '盘点详情'}</span>
            {st && <Tag color={takeStatusMeta(st.status)?.color}>{takeStatusMeta(st.status)?.label ?? st.status}</Tag>}
          </Flex>
        }
        open={!!detailId}
        size={isMobile ? '100%' : 880}
        onClose={closeDetail}
        destroyOnHidden
        extra={
          st?.status === 'DRAFT' &&
          canAdjust && (
            <Button type="primary" icon={<CheckCircleOutlined />} onClick={askFinish}>
              结束盘点
            </Button>
          )
        }
      >
        {st ? (
          <Flex vertical gap={16}>
            {st.status === 'DONE' && (st.stat.missing > 0 || st.stat.extra > 0) && (
              <Alert
                type="warning"
                showIcon
                title={`差异：盘亏（未盘到）${st.stat.missing} 台 · 盘盈（多出来）${st.stat.extra} 台`}
                description="盘点不改动库存，差异要另行开单：未盘到的可以直接在下面开「其它出库」或「报废」；多出来的（系统里还没有的机器）在「收货入库」按采购入库建档。"
                action={
                  st.stat.missing > 0 && can('outbound:write') ? (
                    <Flex gap={8} wrap>
                      <Button size="small" loading={diffOut.isPending} onClick={() => openDiffOut('OTHER')}>
                        按盘亏开其它出库
                      </Button>
                      <Button size="small" danger loading={diffOut.isPending} onClick={() => openDiffOut('SCRAP')}>
                        按盘亏开报废
                      </Button>
                    </Flex>
                  ) : undefined
                }
              />
            )}

            <Row gutter={[12, 12]}>
              <Col xs={12} sm={6}>
                <StatCard title="应盘" value={stat?.expected ?? 0} suffix="台" />
              </Col>
              <Col xs={12} sm={6}>
                <StatCard title="已盘到" value={stat?.scannedExpected ?? 0} suffix="台" accent={token.colorSuccess} />
              </Col>
              <Col xs={12} sm={6}>
                <StatCard
                  title="未盘到"
                  value={stat?.missing ?? 0}
                  suffix="台"
                  accent={(stat?.missing ?? 0) > 0 ? token.colorError : undefined}
                />
              </Col>
              <Col xs={12} sm={6}>
                <StatCard
                  title="多出来"
                  value={stat?.extra ?? 0}
                  suffix="台"
                  accent={(stat?.extra ?? 0) > 0 ? token.colorWarning : undefined}
                />
              </Col>
            </Row>

            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              范围：{st.warehouseName}
              {st.locationCode ? ` / ${st.locationCode} ${st.locationName ?? ''}` : '（全仓）'} · 创建于{' '}
              <span className="wms-num">{fmtDateTime(st.createdAt)}</span>
              {st.finishedAt ? <> · 结束于 <span className="wms-num">{fmtDateTime(st.finishedAt)}</span></> : null}
              {st.remark ? <> · 备注：{st.remark}</> : null}
            </Typography.Text>

            {st.status === 'DRAFT' && canAdjust && (
              <Card className="wms-card" styles={{ body: { padding: 16 } }}>
                <Input.TextArea
                  ref={scanRef}
                  autoFocus
                  value={snText}
                  onChange={(e) => setSnText(e.target.value)}
                  onKeyDown={(e) => {
                    // 扫码枪以回车收尾：直接登记；Shift+Enter 手动换行
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      submitScan();
                    }
                  }}
                  autoSize={{ minRows: 2, maxRows: 6 }}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="光标放这里逐台扫码（回车自动登记）；也可一次粘贴多个序列号，换行 / 逗号 / 空格分隔"
                  style={{ fontFamily: 'Consolas, monospace', fontSize: 14 }}
                />
                <Flex justify="space-between" align="center" gap={8} wrap style={{ marginTop: 10 }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    本次待登记 <b className="wms-num">{parseSn(snText).length}</b> 个
                    {' · 一次最多 '}
                    <b className="wms-num">{SCAN_LIMIT}</b> 个
                    {parseSn(snText).length > SCAN_LIMIT && (
                      // 超限时当场说清楚，别等点了「登记」才知道后端整批拒收
                      <Typography.Text type="danger" style={{ fontSize: 12 }}>
                        {'（已超限，请分批登记）'}
                      </Typography.Text>
                    )}
                  </Typography.Text>
                  <Flex gap={8}>
                    <Button icon={<CameraOutlined />} onClick={() => setCameraOpen(true)}>
                      相机扫码
                    </Button>
                    <Button type="primary" icon={<ScanOutlined />} loading={scanMut.isPending} onClick={submitScan}>
                      登记
                    </Button>
                  </Flex>
                </Flex>
              </Card>
            )}

            <Segmented<ItemFilter>
              value={itemFilter}
              onChange={(v) => setItemFilter(v)}
              options={[
                { value: 'all', label: `全部 ${items.length}` },
                { value: 'missing', label: `未盘到 ${stat?.missing ?? 0}` },
                { value: 'extra', label: `多出来 ${stat?.extra ?? 0}` },
                { value: 'scanned', label: `已盘到 ${stat?.scanned ?? 0}` },
              ]}
            />

            <Table<StocktakeItem>
              rowKey="id"
              size="small"
              dataSource={filteredItems}
              scroll={{ x: 620 }}
              pagination={{ pageSize: 50, showTotal: (t) => `共 ${t} 行` }}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的记录" /> }}
              columns={[
                { title: '序列号', dataIndex: 'sn', width: 200, render: (v: string) => <SnText value={v} /> },
                {
                  title: '型号',
                  dataIndex: 'productName',
                  render: (v?: string | null) =>
                    v ?? <Typography.Text type="secondary">系统中无此机器</Typography.Text>,
                },
                { title: '配置', width: 220, ellipsis: true, render: (_, i) => specLine(i.product) || <EmptyCell /> },
                { title: '结果', width: 100, render: (_, i) => resultTag(i) },
                {
                  title: '扫码时间',
                  dataIndex: 'scannedAt',
                  width: 150,
                  render: (v?: string | null) => (v ? <span className="wms-num">{fmtDateTime(v)}</span> : <EmptyCell />),
                },
              ]}
            />
          </Flex>
        ) : (
          <Flex justify="center" style={{ padding: '48px 0' }}>
            {detailQuery.isLoading ? <Typography.Text type="secondary">正在加载盘点单…</Typography.Text> : <Empty description="盘点单不存在" />}
          </Flex>
        )}
      </Drawer>

      {/* 相机扫码：结果追加进扫码框，关闭后焦点还给扫码框 */}
      <CameraScanner
        open={cameraOpen}
        onClose={() => {
          setCameraOpen(false);
          if (st?.status === 'DRAFT') focusScan();
        }}
        title="扫要盘点的机器"
        onDetect={(code) => setSnText((prev) => (prev ? `${prev}\n${code}` : code))}
      />
    </PageContainer>
  );
}
