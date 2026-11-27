/**
 * 收货入库（电脑入库）
 *
 * 操作员流程：从 Excel 复制一行 → 粘贴 → 核对/修正 → 选库位 → 确认入库。
 * 一次入一台；成功后自动生成序列号标签（autoPrint 开关见 web/src/label.ts）。
 * 另外展示系统里的草稿入库单（如借出归还生成的），可就地确认或作废。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Alert, App as AntApp, Button, Card, Col, DatePicker, Empty, Flex, Form, Input, InputNumber, Modal, Row, Select, Table, Tag, Tooltip, Typography, theme,
} from 'antd';
import { CameraOutlined, CheckCircleFilled, PrinterOutlined, ReloadOutlined, RollbackOutlined, ScanOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, fmtDate } from '../api';
import { parsePastedRow, type PastedRow } from '@shared/pastedRow';
import { INBOUND_TYPES } from '@shared/constants';
import { specLine } from '@shared/spec';
import { heatColor, heatRange, parseSn } from '../utils';
import SerialLabel, { type LabelData } from '../components/SerialLabel';
import { useLabelPrint } from '../labelPrint';
import CameraScanner from '../components/CameraScanner';
import { LABEL } from '../label';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import PageContainer from '../ui/PageContainer';
import { useIsMobile } from '../hooks/useIsMobile';
import { EmptyCell, LoadError, Money, SerialStatusTag, SnText, OptionsLimitHint } from '../ui/Bits';
import type { Options, Order, Paged, ScreenData } from '../types';
import { stockKey } from '../queryKeys';

/** POST /inbound/quick 的返回（costYuan / inboundAt / handler 为前端补齐，仅用于打标签） */
interface QuickResult {
  orderId?: string;
  orderNo: string;
  sn: string;
  model: string;
  product: { sku: string; name: string; cpu?: string | null; gpu?: string | null; ram?: string | null; disk?: string | null };
  location: { code: string; name: string };
  createdProduct: boolean;
  costYuan?: number | null;
  inboundAt?: string;
  handler?: string | null;
}

/** POST /stock/resolve 的单条结果 */
interface ResolveItem {
  sn: string;
  found: boolean;
  status?: string;
  location?: { code: string } | null;
}

interface InboundForm {
  date?: dayjs.Dayjs | null;
  model: string;
  cpu?: string;
  gpu?: string;
  ram?: string;
  disk?: string;
  costYuan?: number | null;
  sn: string;
  handler?: string;
  remark?: string;
}

/** Excel 行 → 列序说明（与 @shared/pastedRow 的解析规则一一对应） */
const COLUMN_HINT: [string, string][] = [
  ['1', '入库日期'],
  ['2', '型号'],
  ['3', 'CPU'],
  ['4', '显卡（空 = 核显）'],
  ['5', '内存/硬盘（如 16+512）'],
  ['6', '入库价格'],
  ['7', 'SN'],
  ['8', '入库人'],
  ['9~11', '空列'],
  ['12', '备注'],
];

const MONO: CSSProperties = { fontFamily: "'JetBrains Mono', Consolas, 'Courier New', monospace" };

export default function Inbound() {
  const { message, modal } = AntApp.useApp();
  const { token } = theme.useToken();
  const { can } = useAuth();
  const queryClient = useQueryClient();

  const [form] = Form.useForm<InboundForm>();
  const pasteRef = useRef<any>(null);
  const [rawText, setRawText] = useState('');
  const [parsed, setParsed] = useState<PastedRow | null>(null);
  const [warehouseId, setWarehouseId] = useState<string | undefined>();
  const [locationId, setLocationId] = useState<string | undefined>();
  const [result, setResult] = useState<QuickResult | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  /** 相机扫码的结果写进哪张表单：核对信息（主表单）还是客户退货入库弹窗 */
  const [scanTarget, setScanTarget] = useState<'main' | 'return'>('main');

  const canWrite = can('inbound:write');

  // ---------------------------------------------------------------- 数据
  const options = useQuery({
    queryKey: stockKey('options'),
    // 下拉数据取不到时必须说一声：否则仓库/库位下拉是空的，操作员只会觉得"系统没反应"
    queryFn: () => api.get<Options>('/options').catch((err) => { message.error((err as Error).message); throw err; }),
    retry: 0,
  });
  const screen = useQuery({
    queryKey: stockKey('screen'),
    queryFn: () => api.get<ScreenData>('/stock/screen'),
    refetchInterval: 30_000,
  });

  const activeWarehouseId = useMemo(() => {
    const list = options.data?.warehouses ?? [];
    return warehouseId ?? list[0]?.id;
  }, [warehouseId, options.data?.warehouses]);

  const locations = useMemo(
    () => (screen.data?.locations ?? []).filter((l) => l.warehouseId === activeWarehouseId),
    [screen.data?.locations, activeWarehouseId],
  );
  const selectedLocation = locations.find((l) => l.id === locationId);
  /** 色阶按当前仓库可见的库位归一，切仓库时以这一屏的疏密为准 */
  const heatAll = useMemo(() => heatRange(locations.map((l) => l.qty)), [locations]);
  const isMobile = useIsMobile();

  // 手输 / 扫码的 SN 实时查重（≥4 位才查，避免每个按键打一次接口）
  const snValue = Form.useWatch('sn', form) as string | undefined;
  const dupCheck = useQuery({
    queryKey: stockKey('sn-check', snValue),
    queryFn: () => api.post<{ items: ResolveItem[] }>('/stock/resolve', { sns: [String(snValue).trim().toUpperCase()] }),
    enabled: !!snValue && String(snValue).trim().length >= 4,
    staleTime: 5_000,
  });
  const dupHit = dupCheck.data?.items?.[0];

  // 草稿入库单（借出归还等流程留下），可确认 / 作废
  const drafts = useQuery({
    queryKey: stockKey('inbound-drafts'),
    queryFn: () => api.get<Paged<Order>>('/inbound', { status: 'DRAFT', page: 1, pageSize: 20 }),
    refetchInterval: 60_000,
  });
  const draftRows = drafts.data?.items ?? [];

  const confirmDraft = useMutation({
    mutationFn: (id: string) => api.post<Order>(`/inbound/${id}/confirm`),
    onSuccess: (order) => {
      message.success(`入库单 ${order.orderNo} 已确认，共 ${order.totalQty} 台`);
      refreshStockViews(queryClient);
    },
    onError: (err) => message.error((err as Error).message),
  });

  const cancelDraft = useMutation({
    mutationFn: (id: string) => api.post<Order>(`/inbound/${id}/cancel`),
    onSuccess: (order) => {
      message.success(`入库单 ${order.orderNo} 已作废`);
      refreshStockViews(queryClient);
    },
    onError: (err) => message.error((err as Error).message),
  });

  const askCancelDraft = (order: Order) => {
    modal.confirm({
      title: '作废这张入库单？',
      content: `单据 ${order.orderNo}（${order.totalQty} 台）作废后不能恢复，需要重新建单。`,
      okText: '确认作废',
      okButtonProps: { danger: true },
      cancelText: '再想想',
      onOk: () => cancelDraft.mutateAsync(order.id),
    });
  };

  // 标签数据：屏幕上预览；打印统一走全局队列（labelPrint.tsx），
  // 不再在本页挂第二个 PrintLabel —— #print-root 是同一个容器，
  // 两处同时有内容就会打出两张标签（入库结果卡没关时用顶栏补打正是这种情况）
  const { printLabels } = useLabelPrint();
  // 必须 useMemo：原来每次渲染都新建一个对象字面量，而下面自动打印的 useEffect
  // 把它放进了依赖 —— 打印后 provider 的 queue 变化 → 本页重渲染 → labelData 换了身份
  // → effect 再跑一次 → 300ms 后又调起打印，**打印弹窗就这样无限弹**。
  // 依赖里只该放"真的变了"的东西，派生对象要 memo 到它自己的来源（result）。
  const labelData = useMemo<LabelData | null>(
    () =>
      result
        ? {
            sn: result.sn,
            model: result.model,
            cpu: result.product.cpu,
            gpu: result.product.gpu,
            ram: result.product.ram,
            disk: result.product.disk,
            inboundAt: result.inboundAt,
            handler: result.handler,
            priceYuan: result.costYuan,
          }
        : null,
    [result],
  );

  // 入库成功后自动调起标签打印（可在 label.ts 里关闭 autoPrint）
  useEffect(() => {
    if (!result || !LABEL.autoPrint || !labelData) return;
    const timer = setTimeout(() => printLabels([labelData]), 300);
    return () => clearTimeout(timer);
  }, [result, labelData, printLabels]);

  // ---------------------------------------------------------------- 交互
  const handleRaw = (text: string) => {
    setRawText(text);
    const p = parsePastedRow(text);
    setParsed(p);
    if (text.trim()) {
      form.setFieldsValue({
        date: p.date ? dayjs(p.date) : null,
        model: p.model,
        cpu: p.cpu,
        gpu: p.gpu,
        ram: p.ram,
        disk: p.disk,
        costYuan: p.costYuan,
        sn: p.sn,
        handler: p.handler,
        remark: p.remark,
      });
    }
  };

  const quick = useMutation({
    mutationFn: (values: InboundForm) =>
      api.post<QuickResult>('/inbound/quick', {
        raw: rawText,
        date: values.date ? dayjs(values.date).format('YYYY-MM-DD') : null,
        model: values.model,
        cpu: values.cpu,
        gpu: values.gpu,
        ram: values.ram,
        disk: values.disk,
        costYuan: values.costYuan ?? null,
        sn: values.sn,
        handler: values.handler,
        remark: values.remark,
        warehouseId: activeWarehouseId,
        locationId,
      }),
    onSuccess: (res, values) => {
      // 今天的单子带上时刻（打标签用）；补录的历史单只有日期
      const isToday = !values.date || dayjs(values.date).isSame(dayjs(), 'day');
      setResult({
        ...res,
        inboundAt: isToday ? new Date().toISOString() : dayjs(values.date).format('YYYY-MM-DD'),
        handler: values.handler,
        costYuan: values.costYuan ?? null,
      });
      setRawText('');
      setParsed(null);
      form.resetFields();
      refreshStockViews(queryClient);
      message.success(`已入库，请放到 ${res.location.code}`);
      // 连续入库：焦点回到粘贴框，可以直接粘下一行
      setTimeout(() => pasteRef.current?.focus(), 120);
    },
    onError: (err) => message.error((err as Error).message),
  });

  const submit = async () => {
    const values = await form.validateFields();
    if (!activeWarehouseId) return message.warning('请先选择仓库');
    if (!locationId) return message.warning('请选择机器放在哪个库位');
    quick.mutate(values);
  };

  // ---------------------------------------------------------------- 客户退货入库
  // 已售出的机器退回来，采购入库会因"SN 已存在"拒绝、借出归还要求状态是借出、
  // 维修返库要求状态是维修中 —— 没有这个入口时，这台机器在界面上收不回来，只能改数据库。
  const [retForm] = Form.useForm();
  const [returnOpen, setReturnOpen] = useState(false);
  const retWarehouseId = Form.useWatch('warehouseId', retForm);
  const retLocations = useMemo(
    () => (screen.data?.locations ?? []).filter((l) => l.warehouseId === retWarehouseId),
    [screen.data?.locations, retWarehouseId],
  );

  const returnInbound = useMutation({
    mutationFn: (v: any) =>
      api.post<{ orderNo: string; sn: string; model: string; location?: { code: string } | null }>('/inbound/return', {
        sn: String(v.sn ?? '').trim(),
        warehouseId: v.warehouseId,
        locationId: v.locationId ?? null,
        priceYuan: v.priceYuan ?? null,
        handler: v.handler ?? null,
        remark: v.remark ?? null,
      }),
    onSuccess: (res) => {
      message.success(`退货入库完成 · ${res.orderNo}（${res.sn}）${res.location ? ` → ${res.location.code}` : ''}`);
      setReturnOpen(false);
      retForm.resetFields();
      refreshStockViews(queryClient);
    },
    onError: (err) => message.error((err as Error).message),
  });

  // ---------------------------------------------------------------- 渲染
  return (
    <PageContainer
      title="电脑入库"
      desc="从 Excel 复制一行 → 核对 → 选库位，一次入一台"
      extra={
        <Button icon={<RollbackOutlined />} onClick={() => setReturnOpen(true)}>
          客户退货入库
        </Button>
      }
    >
      <OptionsLimitHint
        truncated={options.data?.productsTruncated}
        total={options.data?.productsTotal}
        shown={options.data?.products.length}
      />

      {result && (
        <Card
          className="wms-card"
          style={{ border: `1px solid ${token.colorSuccessBorder}`, background: token.colorSuccessBg, marginBottom: 16 }}
          styles={{ body: { padding: 20 } }}
        >
          <Row gutter={[16, 16]} align="middle">
            <Col xs={24} lg={16}>
              <Flex align="flex-start" gap={14}>
                <CheckCircleFilled style={{ color: token.colorSuccess, fontSize: 30, marginTop: 2 }} />
                <Flex vertical gap={6} style={{ flex: 1, minWidth: 0 }}>
                  <Typography.Text strong style={{ fontSize: 15 }}>
                    已入库 · 单据 <span className="wms-num">{result.orderNo}</span>
                    {result.createdProduct && (
                      <Tag color="blue" style={{ marginLeft: 8 }}>
                        新建了型号
                      </Tag>
                    )}
                  </Typography.Text>
                  <div>
                    <Typography.Text>请放到库位</Typography.Text>
                    <span
                      className="wms-num"
                      style={{ fontSize: 26, fontWeight: 800, color: token.colorPrimary, margin: '0 8px', verticalAlign: -2 }}
                    >
                      {result.location.code}
                    </span>
                    <Typography.Text type="secondary">（{result.location.name}）</Typography.Text>
                  </div>
                  <Typography.Text type="secondary">
                    {result.model} · <SnText value={result.sn} />
                  </Typography.Text>
                  <Flex gap={12} align="center" wrap style={{ marginTop: 6 }}>
                    <Button icon={<PrinterOutlined />} onClick={() => labelData && printLabels([labelData])}>
                      重新打印标签
                    </Button>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      标签纸 {LABEL.widthMm}×{LABEL.heightMm}mm 热敏（打印时纸张选 {LABEL.widthMm}×{LABEL.heightMm}
                      mm，方向会自动横向；显示纵向说明纸张还没选对）
                    </Typography.Text>
                  </Flex>
                </Flex>
              </Flex>
            </Col>
            <Col xs={24} lg={8}>
              <Flex justify="center">
                <SerialLabel data={labelData!} />
              </Flex>
            </Col>
          </Row>
        </Card>
      )}

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={16}>
          <Card
            className="wms-card"
            title="① 粘贴 Excel 里的一整行"
            extra={
              rawText ? (
                <Button size="small" type="link" onClick={() => handleRaw('')}>
                  清空
                </Button>
              ) : null
            }
          >
            <Input.TextArea
              ref={pasteRef}
              autoFocus
              value={rawText}
              onChange={(e) => handleRaw(e.target.value)}
              autoSize={{ minRows: 3, maxRows: 6 }}
              placeholder={
                '在这里按 Ctrl+V 粘贴（整行一起复制，包含制表符）\n格式：日期 → 型号 → CPU → 显卡 → 内存/硬盘 → 价格 → SN → 入库人 → 空 → 空 → 空 → 备注'
              }
              style={{ ...MONO, fontSize: 14 }}
            />
            {parsed && parsed.issues.length > 0 && rawText.trim() && (
              <Alert type="warning" showIcon style={{ marginTop: 10 }} title="这行数据有问题" description={parsed.issues.join('；')} />
            )}
            {dupHit?.found && (
              <Alert
                type="error"
                showIcon
                style={{ marginTop: 10 }}
                title={`序列号 ${dupHit.sn} 已经在系统里了`}
                description={
                  <Flex align="center" gap={6} wrap>
                    <span>这台机器之前已经入过库，不能重复入库。</span>
                    <SerialStatusTag status={dupHit.status} />
                    {dupHit.location?.code && <Tag variant="filled">库位 {dupHit.location.code}</Tag>}
                  </Flex>
                }
              />
            )}
          </Card>

          <Card className="wms-card" title="② 核对信息（可直接修改）">
            <Form form={form} layout="vertical">
              <Row gutter={[12, 0]}>
                <Col xs={12} md={8} lg={6}>
                  <Form.Item name="date" label="入库日期">
                    <DatePicker style={{ width: '100%' }} placeholder="选择日期" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={16} lg={18}>
                  <Form.Item name="model" label="型号" rules={[{ required: true, message: '型号不能为空' }]}>
                    <Input placeholder="例如 ThinkPad X1 Carbon Gen 12" onPressEnter={submit} />
                  </Form.Item>
                </Col>
                <Col xs={12} md={6}>
                  <Form.Item name="cpu" label="CPU">
                    <Input placeholder="i7-1365U" />
                  </Form.Item>
                </Col>
                <Col xs={12} md={6}>
                  <Form.Item name="gpu" label="显卡" tooltip="留空即核显">
                    <Input placeholder="核显" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="ram" label="内存">
                    <Input placeholder="16G" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="disk" label="硬盘">
                    <Input placeholder="512G" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="costYuan" label="入库价（元）">
                    <InputNumber min={0} precision={2} style={{ width: '100%' }} className="wms-num" placeholder="3800" />
                  </Form.Item>
                </Col>
                <Col xs={24} md={14} lg={12}>
                  <Form.Item
                    name="sn"
                    label="序列号 SN"
                    rules={[
                      { required: true, message: '序列号不能为空' },
                      { pattern: /^[A-Za-z0-9\-_.]+$/, message: '只允许字母数字和 - _ .' },
                    ]}
                  >
                    <Input
                      // 高度锁在 token.controlHeight：带 suffix 的 Input，style 落在 affix wrapper 上，
                      // 而 wrapper 默认由内容撑高 —— 相机按钮比文字行高，整框就变成 41px，
                      // 比同排其它 36px 的框高 5px，旁边两个框会被衬得"小了"。
                      // 按钮尺寸不动：它是手机上的点击目标，缩到 22px 就不够按了。
                      style={{ ...MONO, height: token.controlHeight }}
                      placeholder="扫码枪扫描或粘贴，也可相机扫码"
                      onPressEnter={submit}
                      suffix={
                        <Tooltip title="相机扫码">
                          <Button
                            type="text"
                            size="small"
                            aria-label="相机扫码"
                            icon={<CameraOutlined />}
                            // 手机上的点击目标，别交给组件自己去决定大小（实测主表单 27px、
                            // 退货弹窗里同样的写法只有 20px）。wrapper 高度已经锁在
                            // token.controlHeight，所以这里给到 28px 不会再撑高输入框。
                            style={{ width: 28, height: 28, padding: 0 }}
                            onClick={() => {
                              setScanTarget('main');
                              setScanOpen(true);
                            }}
                          />
                        </Tooltip>
                      }
                    />
                  </Form.Item>
                </Col>
                <Col xs={12} md={5}>
                  <Form.Item name="handler" label="入库人">
                    <Input placeholder="从表格带入" />
                  </Form.Item>
                </Col>
                <Col xs={12} md={5}>
                  <Form.Item name="remark" label="备注">
                    <Input placeholder="可选" />
                  </Form.Item>
                </Col>
              </Row>
            </Form>
          </Card>

          <Card
            className="wms-card"
            title="③ 选择库位"
            extra={
              <Flex gap={10} align="center" wrap>
                <Select
                  size="small"
                  style={{ minWidth: 140 }}
                  value={activeWarehouseId}
                  onChange={(v) => {
                    setWarehouseId(v);
                    setLocationId(undefined);
                  }}
                  placeholder="选择仓库"
                  options={(options.data?.warehouses ?? []).map((w) => ({ value: w.id, label: `${w.name}（${w.code}）` }))}
                />
                {selectedLocation ? (
                  <Typography.Text>
                    已选{' '}
                    <b className="wms-num" style={{ color: token.colorPrimary, fontSize: 16 }}>
                      {selectedLocation.code}
                    </b>
                  </Typography.Text>
                ) : (
                  <Typography.Text type="warning">尚未选择</Typography.Text>
                )}
              </Flex>
            }
          >
            {screen.isError ? (
              // 取数失败绝不能退化成"该仓库还没有库位"：那是让操作员以为库位被删了，
              // 而真相只是一次网络抖动。二者必须长得不一样。
              <Alert
                type="error"
                showIcon
                title="库位列表没取到"
                description={
                  <Flex vertical gap={6}>
                    <Typography.Text style={{ fontSize: 12 }}>
                      {(screen.error as Error)?.message ?? '网络或服务异常'} —— 下面不是"没有库位"，是没拿到数据，重试即可。
                    </Typography.Text>
                    <Button size="small" loading={screen.isFetching} onClick={() => screen.refetch()}>
                      重试
                    </Button>
                  </Flex>
                }
              />
            ) : locations.length === 0 ? (
              <Empty description="该仓库还没有库位，请先到「系统维护 → 仓库/库位」添加" />
            ) : (
              <Flex wrap gap={8}>
                {locations.map((l) => {
                  const st = heatColor(l.qty, heatAll);
                  const active = l.id === locationId;
                  return (
                    <div
                      key={l.id}
                      role="button"
                      tabIndex={0}
                      aria-label={`库位 ${l.code} ${l.name}，${l.qty} 台`}
                      onClick={() => setLocationId(l.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setLocationId(l.id);
                        }
                      }}
                      style={{
                        background: st.bg,
                        color: st.text,
                        border: `1px solid ${active ? token.colorPrimary : st.border}`,
                        borderRadius: 10,
                        padding: '8px 12px',
                        minWidth: 96,
                        cursor: 'pointer',
                        outline: active ? `2px solid ${token.colorPrimary}` : 'none',
                        outlineOffset: 1,
                      }}
                    >
                      <div className="wms-num" style={{ fontSize: 12 }}>
                        {l.code}
                      </div>
                      <div className="wms-num" style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2 }}>
                        {l.qty}
                        <span style={{ fontSize: 11, fontWeight: 400, marginLeft: 2 }}>台</span>
                      </div>
                    </div>
                  );
                })}
              </Flex>
            )}
          </Card>

          <Flex vertical gap={6} style={{ marginTop: 16 }}>
            <Button
              type="primary"
              size="large"
              block
              icon={<ScanOutlined />}
              loading={quick.isPending}
              disabled={!canWrite || !!dupHit?.found}
              onClick={submit}
              style={{ height: 48, fontSize: 16 }}
            >
              确认入库
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
              入库成功后{LABEL.autoPrint ? '自动' : '需手动'}打印序列号标签，贴到机器上即可上架
            </Typography.Text>
          </Flex>
        </Col>

        <Col xs={24} lg={8}>
          {/* 左列比这张说明卡高得多，跟随滚动才不会让右下一路空到底 */}
          <Card className="wms-card" title="这行数据按这个顺序读取" style={isMobile ? undefined : { position: 'sticky', top: 16 }}>
            <Flex vertical gap={6}>
              {COLUMN_HINT.map(([n, label]) => (
                <Flex key={n} justify="space-between" style={{ fontSize: 13 }}>
                  <Typography.Text type="secondary">第 {n} 列</Typography.Text>
                  <span>{label}</span>
                </Flex>
              ))}
            </Flex>
            <Typography.Paragraph
              type="secondary"
              style={{ fontSize: 12, marginTop: 14, marginBottom: 0, lineHeight: 1.7 }}
            >
              型号不用提前建档：系统按「型号 + CPU + 显卡 + 内存 + 硬盘」自动匹配，没有就创建一个新型号；同一型号再次入库会复用原型号并更新成本价。
            </Typography.Paragraph>
          </Card>

          {parsed && rawText.trim() && (
            <Card className="wms-card" title="Excel 行解析结果">
              <Flex vertical gap={6} style={{ fontSize: 13 }}>
                <Flex justify="space-between" gap={12}>
                  <Typography.Text type="secondary">入库日期</Typography.Text>
                  <span className="wms-num">{parsed.date ? fmtDate(parsed.date) : <EmptyCell />}</span>
                </Flex>
                <Flex justify="space-between" gap={12}>
                  <Typography.Text type="secondary">型号</Typography.Text>
                  <Typography.Text ellipsis style={{ maxWidth: '60%' }}>
                    {parsed.model || <EmptyCell />}
                  </Typography.Text>
                </Flex>
                <Flex justify="space-between" gap={12}>
                  <Typography.Text type="secondary">配置</Typography.Text>
                  {/* 标签写的是「配置」，拼法就必须走 specLine()：手拼
                      [cpu, gpu, ram, disk].filter(Boolean).join(' / ') 会把留空的显卡段整个省掉，
                      而显卡留空在业务上是"核显"这个**明确事实**，不是"没填"。
                      同一行数据在②卡里显示"i7 / 16G/512G"、在这里显示"i7-1365U · 核显 · 16G/512G"，
                      人才敢确认。DESIGN.md 第 11 条 / AGENTS.md 第三节也是这么规定的。 */}
                  <span>{specLine(parsed) || <EmptyCell />}</span>
                </Flex>
                <Flex justify="space-between" gap={12}>
                  <Typography.Text type="secondary">入库价</Typography.Text>
                  <span className="wms-num">{parsed.costYuan != null ? `¥${parsed.costYuan.toLocaleString('zh-CN')}` : <EmptyCell />}</span>
                </Flex>
                <Flex justify="space-between" gap={12}>
                  <Typography.Text type="secondary">序列号</Typography.Text>
                  <SnText value={parsed.sn} />
                </Flex>
                <Flex justify="space-between" gap={12}>
                  <Typography.Text type="secondary">入库人</Typography.Text>
                  <span>{parsed.handler || <EmptyCell />}</span>
                </Flex>
              </Flex>
            </Card>
          )}

          {/* 失败时这张卡也必须在：原来整张卡挂在 `draftRows.length > 0` 上，
              于是查询失败 = 卡片根本不渲染，里面那段"草稿列表没取到 + 重试"永远是死代码，
              用户看到的只是"一张待确认的单都没有"。 */}
          {(drafts.isError || draftRows.length > 0) && (
            <Card
              className="wms-card"
              title={
                <span>
                  待确认入库单
                  <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
                    共 <b className="wms-num">{drafts.data?.total ?? draftRows.length}</b> 张草稿
                  </Typography.Text>
                </span>
              }
              extra={
                <Tooltip title="刷新">
                  <Button size="small" type="text" aria-label="刷新草稿列表" icon={<ReloadOutlined />} loading={drafts.isFetching} onClick={() => drafts.refetch()} />
                </Tooltip>
              }
              styles={{ body: { padding: 0 } }}
            >
              <Table<Order>
                rowKey="id"
                size="small"
                loading={drafts.isLoading}
                dataSource={draftRows}
                locale={{
                  emptyText: drafts.isError ? (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description={
                        <Flex vertical align="center" gap={6}>
                          <Typography.Text type="danger">
                            草稿列表没取到：{(drafts.error as Error)?.message ?? '网络或服务异常'}
                          </Typography.Text>
                          <Button size="small" onClick={() => drafts.refetch()}>重试</Button>
                        </Flex>
                      }
                    />
                  ) : (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有待确认的草稿入库单" />
                  ),
                }}
                pagination={false}
                scroll={{ x: 620 }}
                columns={[
                  { title: '单号', width: 120, render: (_, o) => <span className="wms-num">{o.orderNo}</span> },
                  { title: '类型', width: 100, render: (_, o) => INBOUND_TYPES[o.type]?.label ?? o.type },
                  { title: '业务日期', width: 100, render: (_, o) => <span className="wms-num">{fmtDate(o.bizDate)}</span> },
                  { title: '数量', width: 70, align: 'right', render: (_, o) => <span className="wms-num">{o.totalQty}</span> },
                  { title: '金额', width: 110, align: 'right', render: (_, o) => <Money cents={o.totalAmountCents} /> },
                  { title: '仓库', width: 110, render: (_, o) => o.warehouse?.name ?? <EmptyCell /> },
                  {
                    title: '操作',
                    width: 130,
                    fixed: 'right',
                    render: (_, o) =>
                      canWrite ? (
                        <Flex gap={8}>
                          <Typography.Link
                            onClick={() => confirmDraft.mutate(o.id)}
                            style={{ opacity: confirmDraft.isPending && confirmDraft.variables === o.id ? 0.5 : 1 }}
                          >
                            确认入库
                          </Typography.Link>
                          <Typography.Link type="danger" onClick={() => askCancelDraft(o)}>
                            作废
                          </Typography.Link>
                        </Flex>
                      ) : (
                        <EmptyCell />
                      ),
                  },
                ]}
              />
            </Card>
          )}
        </Col>
      </Row>

      <Modal
        title="客户退货入库"
        open={returnOpen}
        onCancel={() => setReturnOpen(false)}
        onOk={() => retForm.submit()}
        okText="确认退货入库"
        confirmLoading={returnInbound.isPending}
        destroyOnHidden
        width={520}
      >
        <Alert
          type="info"
          showIcon
          style={{ margin: '12px 0 16px' }}
          title="只收「已售出」的机器"
          description={
            <>
              扫码枪扫一下、点输入框右侧的相机，或手填序列号即可。借出的机器请在「待还清单」归还，送修的请在「待还清单」返库。
              <br />
              <b>如果这台机器的配置已经变了（换过内存、硬盘、显卡等），不要走这里</b>
              —— 退货入库沿用机器原来挂的型号，改了配置也不会新建型号，请改走「收货入库」按新配置入。
              <br />
              经手人和备注留空时，自动沿用这台机器当初的值；要改成别的，直接填上即可。
            </>
          }
        />
        <Form
          form={retForm}
          layout="vertical"
          onFinish={(v) => returnInbound.mutate(v)}
          initialValues={{ warehouseId: activeWarehouseId }}
        >
          <Form.Item name="sn" label="序列号" rules={[{ required: true, message: '请扫描或输入序列号' }]}>
            <Input
              // 同主表单那条：带 suffix 后 wrapper 会被按钮撑高，锁回 controlHeight
              style={{ ...MONO, height: token.controlHeight }}
              placeholder="扫码枪扫一下，或手工输入，也可相机扫码"
              autoFocus
              allowClear
              suffix={
                <Tooltip title="相机扫码">
                  <Button
                    type="text"
                    size="small"
                    aria-label="相机扫码（退货入库）"
                    icon={<CameraOutlined />}
                    style={{ width: 28, height: 28, padding: 0 }}
                    onClick={() => {
                      setScanTarget('return');
                      setScanOpen(true);
                    }}
                  />
                </Tooltip>
              }
            />
          </Form.Item>
          <Form.Item name="warehouseId" label="退回哪个仓库" rules={[{ required: true, message: '请选择仓库' }]}>
            <Select
              placeholder="选择仓库"
              onChange={() => retForm.setFieldValue('locationId', undefined)}
              options={(options.data?.warehouses ?? []).map((w) => ({ value: w.id, label: `${w.name}（${w.code}）` }))}
            />
          </Form.Item>
          <Form.Item name="locationId" label="放到哪个库位（可选）">
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder={retWarehouseId ? '选择库位' : '先选仓库'}
              options={retLocations.map((l) => ({ value: l.id, label: `${l.code} ${l.name}` }))}
              // 同③卡：大屏数据没取到时不能说"没有库位"
              notFoundContent={
                screen.isError ? (
                  <LoadError error={screen.error} onRetry={() => screen.refetch()} retrying={screen.isFetching} what="库位" />
                ) : retWarehouseId ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', textAlign: 'center' }}>
                    该仓库还没有库位
                  </Typography.Text>
                ) : undefined
              }
            />
          </Form.Item>
          <Form.Item name="priceYuan" label="退回价格（元，可选）">
            <InputNumber style={{ width: '100%' }} min={0} precision={2} placeholder="留空沿用这台机器当初的入库成本" />
          </Form.Item>
          <Form.Item name="handler" label="经手人">
            <Input maxLength={60} placeholder="谁收的这台机器" />
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input maxLength={500} placeholder="退货原因、原单据号等" />
          </Form.Item>
        </Form>
      </Modal>

      <CameraScanner
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        title="相机扫码（序列号）"
        onDetect={(code) => {
          const sn = parseSn(code)[0];
          if (!sn) return;
          // 相机是全局一个，结果写进哪张表单由打开它的那个按钮决定
          if (scanTarget === 'return') retForm.setFieldsValue({ sn });
          else form.setFieldsValue({ sn });
        }}
      />

      {/* 打印出口只有全局队列那一个，本页不再挂 PrintLabel */}
    </PageContainer>
  );
}
