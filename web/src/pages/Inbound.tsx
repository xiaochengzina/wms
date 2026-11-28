/**
 * 收货入库（电脑入库）
 *
 * 操作员流程：从 Excel 复制一行 → 粘贴 → 核对/修正 → 选库位 → 确认入库。
 * 一次入一台；成功后自动生成序列号标签（autoPrint 开关见 web/src/label.ts）。
 * 另外展示系统里的草稿入库单（如借出归还生成的），可就地确认或作废。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Alert, App as AntApp, Button, Card, Col, DatePicker, Flex, Form, Input, InputNumber, Row, Tag, Tooltip, Typography, theme,
} from 'antd';
import { CameraOutlined, RollbackOutlined, ScanOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api } from '../api';
import { parsePastedRow, type PastedRow } from '@shared/pastedRow';
import { parseSn } from '../utils';
import type { LabelData } from '../components/SerialLabel';
import { useLabelPrint } from '../labelPrint';
import CameraScanner from '../components/CameraScanner';
import { LABEL } from '../label';
import { useAuth } from '../auth';
import { refreshStockViews } from '../refresh';
import PageContainer from '../ui/PageContainer';
import {
  ColumnHintCard,
  DraftsCard,
  LocationPickerCard,
  ParseResultCard,
  SuccessCard,
} from './inbound/InboundPanels';
import { ReturnModal } from './inbound/ReturnModal';
import { useIsMobile } from '../hooks/useIsMobile';
import { SerialStatusTag, OptionsLimitHint } from '../ui/Bits';
import type { Options, Order, Paged, ScreenData } from '../types';
import { stockKey } from '../queryKeys';

/** POST /inbound/quick 的返回（costYuan / inboundAt / handler 为前端补齐，仅用于打标签） */
export interface QuickResult {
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
        <SuccessCard
          result={result}
          labelData={labelData}
          onPrint={() => labelData && printLabels([labelData])}
        />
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
            <Input.TextArea autoComplete="off"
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
                    <Input autoComplete="off" placeholder="例如 ThinkPad X1 Carbon Gen 12" onPressEnter={submit} />
                  </Form.Item>
                </Col>
                <Col xs={12} md={6}>
                  <Form.Item name="cpu" label="CPU">
                    <Input autoComplete="off" placeholder="i7-1365U" />
                  </Form.Item>
                </Col>
                <Col xs={12} md={6}>
                  <Form.Item name="gpu" label="显卡" tooltip="留空即核显">
                    <Input autoComplete="off" placeholder="核显" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="ram" label="内存">
                    <Input autoComplete="off" placeholder="16G" />
                  </Form.Item>
                </Col>
                <Col xs={8} md={4}>
                  <Form.Item name="disk" label="硬盘">
                    <Input autoComplete="off" placeholder="512G" />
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
                    <Input autoComplete="off"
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
                    <Input autoComplete="off" placeholder="从表格带入" />
                  </Form.Item>
                </Col>
                <Col xs={12} md={5}>
                  <Form.Item name="remark" label="备注">
                    <Input autoComplete="off" placeholder="可选" />
                  </Form.Item>
                </Col>
              </Row>
            </Form>
          </Card>

          <LocationPickerCard
            locations={locations}
            locationId={locationId}
            selectedLocation={selectedLocation}
            warehouses={(options.data?.warehouses ?? []).map((w) => ({ id: w.id, code: w.code, name: w.name }))}
            warehouseId={activeWarehouseId}
            screenIsError={screen.isError}
            screenError={screen.error}
            screenRetrying={screen.isFetching}
            onSelect={setLocationId}
            onWarehouseChange={(v) => {
              setWarehouseId(v);
              setLocationId(undefined);
            }}
            onRetry={() => screen.refetch()}
          />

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
            <ColumnHintCard hint={COLUMN_HINT} />
            <Typography.Paragraph
              type="secondary"
              style={{ fontSize: 12, marginTop: 14, marginBottom: 0, lineHeight: 1.7 }}
            >
              型号不用提前建档：系统按「型号 + CPU + 显卡 + 内存 + 硬盘」自动匹配，没有就创建一个新型号；同一型号再次入库会复用原型号并更新成本价。
            </Typography.Paragraph>
          </Card>

          {parsed && rawText.trim() && (
            <Card className="wms-card" title="Excel 行解析结果">
              <ParseResultCard parsed={parsed} />
            </Card>
          )}

          {/* 失败时这张卡也必须在：原来整张卡挂在 `draftRows.length > 0` 上，
              于是查询失败 = 卡片根本不渲染，里面那段"草稿列表没取到 + 重试"永远是死代码，
              用户看到的只是"一张待确认的单都没有"。 */}
          {(drafts.isError || draftRows.length > 0) && (
            <DraftsCard
              rows={draftRows}
              total={drafts.data?.total ?? draftRows.length}
              loading={drafts.isLoading}
              fetching={drafts.isFetching}
              isError={drafts.isError}
              error={drafts.error}
              canWrite={canWrite}
              confirmingId={confirmDraft.variables}
              confirmPending={confirmDraft.isPending}
              onRefresh={() => drafts.refetch()}
              onRetry={() => drafts.refetch()}
              onConfirm={(id) => confirmDraft.mutate(id)}
              onCancelDraft={askCancelDraft}
            />
          )}
        </Col>
      </Row>

      <ReturnModal
        form={retForm}
        open={returnOpen}
        pending={returnInbound.isPending}
        warehouses={(options.data?.warehouses ?? []).map((w) => ({ id: w.id, code: w.code, name: w.name }))}
        locations={screen.data?.locations ?? []}
        defaultWarehouseId={activeWarehouseId}
        screenIsError={screen.isError}
        screenError={screen.error}
        screenRetrying={screen.isFetching}
        onClose={() => setReturnOpen(false)}
        onSubmit={(v) => returnInbound.mutate(v)}
        onRetry={() => screen.refetch()}
        onScan={() => {
          setScanTarget('return');
          setScanOpen(true);
        }}
      />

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
