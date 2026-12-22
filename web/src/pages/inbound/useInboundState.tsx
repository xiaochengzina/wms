/**
 * 电脑入库页的**状态层**（从 `Inbound.tsx` 切出来）。
 *
 * 分界线与库位页同一条：这里全是取数、变更、危险操作确认、粘贴解析与扫码落点，
 * 一行 JSX 渲染都没有（`askCancelDraft` 里的文案除外，它本身就是那个确认框的内容）。
 * 切之前这些和右侧三张卡混在一起，改一句"作废这张入库单"的文案要滚过四段 useQuery。
 *
 * 返回的是一组**给渲染用的名字**（`onPickLocation` 而不是 `setLocationId`）。
 * 两个 Form 实例（主表单、退货弹窗）也从这里发出：粘贴解析写主表单、
 * 相机扫码要按 `scanTarget` 决定写哪一张，两边都是状态，留在页面反而要传回来。
 *
 * 逻辑与文案相对搬家前**一字未改**（含下面 `labelData` 那段 useMemo 的教训注释）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, Form } from 'antd';
import type { TextAreaRef } from 'antd/es/input/TextArea';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api } from '../../api';
import { parsePastedRow, type PastedRow } from '@shared/pastedRow';
import { parseSn, validateOrNone } from '../../utils';

import { useLabelPrint } from '../../labelPrint';
import { useBatchInbound } from './useBatchInbound';
import { useAllowNoLocation } from './allowNoLocation';
import { LABEL, type LabelData } from '../../label';
import { refreshStockViews } from '../../refresh';
import { stockKey } from '../../queryKeys';
import { useDebounced } from '../../hooks/useDebounced';
import type { Options, Order, Paged, ScreenData, SerialItem } from '../../types';
import type { InboundForm, QuickResult, ResolveItem } from './types';

export function useInboundState() {
  const { message, modal } = AntApp.useApp();
  const queryClient = useQueryClient();

  const [form] = Form.useForm<InboundForm>();
  const pasteRef = useRef<TextAreaRef>(null);
  const [rawText, setRawText] = useState('');
  const [parsed, setParsed] = useState<PastedRow | null>(null);
  const [warehouseId, setWarehouseId] = useState<string | undefined>();
  const [locationId, setLocationId] = useState<string | undefined>();
  const [result, setResult] = useState<QuickResult | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  /** 默认关：不勾就必须选库位（勾了才允许未归位入库） */
  const [allowNoLocation, setAllowNoLocation] = useAllowNoLocation();
  /** 相机扫码的结果写进哪张表单：核对信息（主表单）还是客户退货入库弹窗 */
  const [scanTarget, setScanTarget] = useState<'main' | 'return'>('main');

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

  // 手输 / 扫码的 SN 实时查重（≥4 位才查）。
  // 必须**先去抖再进 queryKey**：以前每个按键都换一次 key，扫码枪那种
  // 逐字符 20ms 一个的输入会连着打十几次 `/stock/resolve`（DESIGN 里也写了这条）
  const snValue = Form.useWatch('sn', form) as string | undefined;
  const snNormalized = String(snValue ?? '').trim().toUpperCase();
  const snChecked = useDebounced(snNormalized, 300);
  const dupCheck = useQuery({
    queryKey: stockKey('sn-check', snChecked),
    queryFn: () => api.post<{ items: ResolveItem[] }>('/stock/resolve', { sns: [snChecked] }),
    enabled: snChecked.length >= 4,
    staleTime: 5_000,
  });
  const dupHit = dupCheck.data?.items?.[0];
  /**
   * 「已经在系统里」要分两种，只有非作废档案才算重复：撤销采购入库按底线 4 把档案转 `VOIDED`
   * 而不是删掉，后端明确允许重新采购建档（`services/stock/inbound.ts` 的
   * `existing.status !== 'VOIDED'`）。界面以前不看状态一律拦下，症状是**作废过的机器再也入不进来**
   * （2026-12-22 他实测报的；红框里那个「档案作废」只是状态标签，不是能点的下一步）。
   */
  const dupBlocked = !!dupHit?.found && dupHit.status !== 'VOIDED';
  /** 作废档案是"复活"，不是错误：说清会发生什么，按钮照常可点 */
  const voidedHit = !!dupHit?.found && dupHit.status === 'VOIDED';

  // 草稿入库单（借出归还等流程留下），可确认 / 作废
  // 草稿以前固定取第 1 页 20 条，而卡片标题写的是服务端 total（"共 52 张草稿"），
  // 又 `pagination={false}` —— 第 21 张起既看不见也没有入口（审查 P1-30）
  const [draftPage, setDraftPage] = useState(1);
  const [draftPageSize, setDraftPageSize] = useState(20);
  const drafts = useQuery({
    queryKey: stockKey('inbound-drafts', draftPage, draftPageSize),
    queryFn: () =>
      api.get<Paged<Order>>('/inbound', { status: 'DRAFT', page: draftPage, pageSize: draftPageSize }),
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
  const { printLabels, printing } = useLabelPrint();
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
            remark: result.remark ?? null,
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

  // ---------------------------------------------------------------- 批量入库
  const batch = useBatchInbound({
    rawText,
    warehouseId: activeWarehouseId ?? null,
    locationId,
    allowNoLocation,
    notify: (m) => message.error(m),
    onDone: (r) => {
      message.success(`批量入库成功：${r.orderNo} 共 ${r.qty} 台`);
      refreshStockViews(queryClient);
      drafts.refetch();
    },
  });
  // 批量入库成功后自动调起打印（原来这里受设置页一只开关控制，他要求取消开关、默认开）。
  // 依赖里只放 batchResult：它是 state 里的对象、身份稳定；放整个 batch 的话
  // 每次渲染都是新对象 → 重新排一次打印 → 和上面单机那条是同一个坑。
  const batchResult = batch.result;
  const batchRef = useRef(batch);
  batchRef.current = batch;
  useEffect(() => {
    if (!batchResult) return;
    const timer = setTimeout(() => printLabels(batchRef.current.labelDataOf(batchResult)), 300);
    return () => clearTimeout(timer);
  }, [batchResult, printLabels]);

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
        locationId: locationId ?? null,
        allowNoLocation,
      }),
    onSuccess: (res, values) => {
      // 今天的单子带上时刻（打标签用）；补录的历史单只有日期
      const isToday = !values.date || dayjs(values.date).isSame(dayjs(), 'day');
      setResult({
        ...res,
        inboundAt: isToday ? new Date().toISOString() : dayjs(values.date).format('YYYY-MM-DD'),
        handler: values.handler,
        costYuan: values.costYuan ?? null,
        remark: values.remark ?? null,
      });
      setRawText('');
      setParsed(null);
      form.resetFields();
      refreshStockViews(queryClient);
      message.success(res.location ? `已入库，请放到 ${res.location.code}` : `已入库（未归位）· ${res.orderNo}`);
      // 连续入库：焦点回到粘贴框，可以直接粘下一行
      setTimeout(() => pasteRef.current?.focus(), 120);
    },
    onError: (err) => message.error((err as Error).message),
  });

  const submit = async () => {
    // 用 validateOrNone 而不是裸 await validateFields()：后者在校验失败时会留下
    // 一条未处理的 Promise 拒绝（随机漫游第 156 步撞出来的，见 utils.ts 的注释）
    const values = await validateOrNone(form);
    if (values === null) return;
    if (!activeWarehouseId) return message.warning('请先选择仓库');
    if (!locationId && !allowNoLocation) {
      return message.warning('请选择机器放在哪个库位；确实要先收货再上架，请打开「允许不指定库位」');
    }
    quick.mutate(values);
  };

  // ---------------------------------------------------------------- 客户退货入库
  // 已售出的机器退回来，采购入库会因"SN 已存在"拒绝、借出归还要求状态是借出、
  // 维修返库要求状态是维修中 —— 没有这个入口时，这台机器在界面上收不回来，只能改数据库。
  const [retForm] = Form.useForm();
  const [returnOpen, setReturnOpen] = useState(false);
  /** 退货入库完成后要把机器放进了哪一格顶到眼前（复用大屏那个定位结果弹窗） */
  const [locateHit, setLocateHit] = useState<SerialItem | null>(null);

  const returnInbound = useMutation({
    mutationFn: (v: Record<string, unknown>) =>
      api.post<{ orderNo: string; sn: string; model: string; location?: { code: string } | null }>('/inbound/return', {
        sn: String(v.sn ?? '').trim(),
        warehouseId: v.warehouseId,
        locationId: v.locationId ?? null,
        priceYuan: v.priceYuan ?? null,
        handler: v.handler ?? null,
        remark: v.remark ?? null,
      }),
    onSuccess: async (res) => {
      message.success(`退货入库完成 · ${res.orderNo}（${res.sn}）${res.location ? ` → ${res.location.code}` : ''}`);
      setReturnOpen(false);
      retForm.resetFields();
      refreshStockViews(queryClient);
      // 库位是服务端定的（没选就沿用这台机器出去时那一格），所以要回读一次真实档案，
      // 而不是拿界面上的选择去拼一个"看起来放好了"的弹窗
      try {
        setLocateHit(await api.get<SerialItem>(`/stock/serial/${encodeURIComponent(res.sn)}`));
      } catch {
        // 入库本身已经成功了，弹窗取不到档案不该说"失败"—— 提示一句去哪看就行
        message.warning('入库已完成，但库位弹窗没取到这台机器的档案，可在「库位查询」按序列号看');
      }
    },
    onError: (err) => message.error((err as Error).message),
  });

  // ---------------------------------------------------------------- 扫码落点
  const openScan = (target: 'main' | 'return') => {
    setScanTarget(target);
    setScanOpen(true);
  };

  return {
    /* 取数 */
    options,
    screen,
    warehouses: (options.data?.warehouses ?? []).map((w) => ({ id: w.id, code: w.code, name: w.name })),
    activeWarehouseId,
    locations,
    selectedLocation,
    locationId,
    allowNoLocation,
    setAllowNoLocation,
    onPickLocation: setLocationId,
    onPickWarehouse: (id: string) => {
      setWarehouseId(id);
      setLocationId(undefined);
    },
    /* 粘贴与主表单 */
    form,
    pasteRef,
    rawText,
    parsed,
    onPaste: handleRaw,
    dupHit,
    dupBlocked,
    voidedHit,
    submitting: quick.isPending,
    onSubmit: submit,
    /* 批量入库（粘到两行以上才启用；一行仍走上面的单机流程） */
    batch,
    printingLabels: printing,
    printBatchLabels: () => batch.result && printLabels(batch.labelDataOf(batch.result)),
    /* 入库结果与标签 */
    result,
    /** 结果卡自己收场（3 秒倒计时 / 输入框一动）：清掉的就是这张卡 */
    clearResult: () => setResult(null),
    labelData,
    onPrintLabel: () => labelData && printLabels([labelData]),
    /* 草稿入库单 */
    drafts: {
      rows: draftRows,
      page: draftPage,
      pageSize: draftPageSize,
      setPage: setDraftPage,
      setPageSize: setDraftPageSize,
      total: drafts.data?.total ?? draftRows.length,
      isLoading: drafts.isLoading,
      isFetching: drafts.isFetching,
      isError: drafts.isError,
      error: drafts.error,
    },
    confirmingId: confirmDraft.variables,
    confirmPending: confirmDraft.isPending,
    onRefreshDrafts: () => drafts.refetch(),
    onConfirmDraft: (id: string) => {
      if (confirmDraft.isPending) return; // 连点会发两次确认，第二次只能拿 409
      confirmDraft.mutate(id);
    },
    onCancelDraft: askCancelDraft,
    /* 客户退货入库 */
    retForm,
    returnOpen,
    openReturn: () => setReturnOpen(true),
    // 关闭时显式清空：`retForm` 是外部 Form 实例，`destroyOnHidden` 卸载了子树也不会清它的 store，
    // 于是"填了 SN → 取消 → 再打开"会把上一次的机器带进来（2026-11-29 界面自检第一次跑到这条就红了）。
    // 放在关闭而不是打开时清：字段此刻还挂着，resetFields 才连得上。
    closeReturn: () => {
      retForm.resetFields();
      setReturnOpen(false);
    },
    returnPending: returnInbound.isPending,
    onReturnSubmit: (v: Record<string, unknown>) => returnInbound.mutate(v),
    /** 入库完成后弹出的"这台机器在哪一格"（null = 不弹） */
    locateHit,
    closeLocate: () => setLocateHit(null),
    /* 相机扫码 */
    scanOpen,
    openScan,
    closeScan: () => setScanOpen(false),
    onScanDetect: (code: string) => {
      const sn = parseSn(code)[0];
      if (!sn) return;
      // 相机是全局一个，结果写进哪张表单由打开它的那个按钮决定
      if (scanTarget === 'return') retForm.setFieldsValue({ sn });
      else form.setFieldsValue({ sn });
    },
  };
}
