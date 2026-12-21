/**
 * 库存盘点页的**状态层**（从 `Stocktake.tsx` 切出来，逻辑与文案一字未改）。
 *
 * 分界线同前几刀：列表取数、建单、扫码登记、结束/作废、"按盘亏开单"那一支都在这里，
 * 页面与三块渲染只读返回值。两个 `modal.confirm` 的文案留在原处 —— 它本身就是确认框的内容。
 *
 * 有一处例外没搬：`resultTag`（明细表"结果"那一列的三种标签）是渲染，搬进了 `StocktakeDrawer.tsx`。
 */
import { useMemo, useRef, useState, type ComponentRef } from 'react';

/** 三块渲染共用这份状态（20 多个名字）：逐个 props 抄三份就是三处会漂移的地方，见各文件头注释 */
export type StocktakeState = ReturnType<typeof useStocktakeState>;
import { App as AntApp, Form, Input, Typography } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { useAuth } from '../../auth';
import { refreshStockViews } from '../../refresh';
import { parseSnStrict } from '../../utils';
import { useIsMobile } from '../../hooks/useIsMobile';
import { cleanFilter, useMatchPreview } from './useMatchPreview';
import { outboundRequiredPermissions, PAGINATION } from '@shared/constants';
import { stockKey } from '../../queryKeys';
import type { Options, Paged } from '../../types';
import {
  errText,
  SCAN_LIMIT,
  type CreateValues,
  type ItemFilter,
  type ScanResult,
  type StocktakeDetail,
  type StocktakeRow,
} from './types';

export function useStocktakeState() {
  const { can } = useAuth();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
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
    let skipped = 0;
    for (const m of missing) {
      // 出库明细必须挂商品，没有 productId 的行开不进单。
      // 以前这里是静默 `continue`，而确认框标题写的是 `missing.length` ——
      // 于是"说开 800 台、实际开了 798 台"，少的两台没人知道（审查 P1-33）。
      if (!m.productId) {
        skipped += 1;
        continue;
      }
      byProduct.set(m.productId, [...(byProduct.get(m.productId) ?? []), m.sn]);
    }
    const counted = [...byProduct.values()].reduce((s, v) => s + v.length, 0);
    if (!counted) return message.error('盘亏明细里缺少商品信息，请刷新后重试');
    modal.confirm({
      // 台数用**真的会开出去的那个数**，不是"未盘到"的总数
      title: `把 ${counted} 台未盘到的机器开成「${type === 'SCRAP' ? '报废' : '其它出库'}」？`,
      content: (
        <>
          这会立刻确认出库并扣减库存。机器实物如果只是放错了库位，请改用「库位管理」移动，不要开单。
          {skipped > 0 && (
            <Typography.Text type="danger" style={{ display: 'block', marginTop: 6 }}>
              另有 {skipped} 台在系统里没有对应商品档案，这次开不进单，需要人工处理。
            </Typography.Text>
          )}
        </>
      ),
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
      api.post<{ id: string; code: string }>('/stocktakes', {
        ...values,
        filter: cleanFilter(values.filter),
      }),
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
      // 专项盘点扫到不符合本次条件的机器：系统里有这台，但它不是这次要盘的东西。
      // 不写这一句的话，界面只会安静地"没加上"，人会反复扫同一台。
      if (res.rejected?.length) {
        message.warning(
          `${res.rejected.length} 台不在本次专项范围内，未计入：` +
            res.rejected.slice(0, 3).map((r) => `${r.sn}（${r.label}）`).join('、') +
            (res.rejected.length > 3 ? '…' : ''),
        );
      }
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
    const { sns, rejected } = parseSnStrict(snText);
    if (sns.length === 0) {
      // 框里有东西却一个号都取不出来，和"还没扫"是两回事，得分开说
      message.warning(rejected.length ? '框里的内容取不出序列号（见下方原文）' : '请先扫码或粘贴序列号');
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
  const pickedLocationId = Form.useWatch('locationId', createForm);
  const match = useMatchPreview(createForm, pickedWarehouseId, pickedLocationId);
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

  return {
    /* 权限与布局 */
    canAdjust,
    /** 按类型判（报废/调拨还要 stock:adjust），依据与服务端同源 */
    canDiffOut: (type: string) => outboundRequiredPermissions(type).every((p) => can(p)),
    isMobile,
    /* 列表 */
    rows,
    total: listQuery.data?.total ?? 0,
    listLoading: listQuery.isLoading,
    listIsError: listQuery.isError,
    listError: listQuery.error,
    listFetching: listQuery.isFetching,
    refetchList: () => listQuery.refetch(),
    page,
    pageSize,
    setPage,
    setPageSize,
    statusFilter,
    onStatusFilter: (v: string) => {
      setStatusFilter(v);
      setPage(1);
    },
    openDetail,
    askCancel,
    /* 新建 */
    createOpen,
    openCreate: () => setCreateOpen(true),
    closeCreate: () => setCreateOpen(false),
    createForm,
    matchPreview: match.preview,
    matchPreviewLoading: match.loading,
    matchPreviewError: match.error,
    createPending: createMut.isPending,
    submitCreate: (values: CreateValues) => createMut.mutate(values),
    okCreate: () => createForm.submit(),
    specOptions: optionsQuery.data?.specs,
    /** 预览数字对应的那份条件；标签必须按它算，不能按正在输入的 `watchedFilter` */
    previewFilter: match.previewFilter,
    warehouseOptions: (optionsQuery.data?.warehouses ?? []).map((w) => ({ value: w.id, label: w.name })),
    pickedWarehouseId,
    locationOptions,
    /* 详情抽屉 */
    detailId,
    st,
    stat,
    items,
    filteredItems,
    itemFilter,
    setItemFilter,
    detailLoading: detailQuery.isLoading,
    detailIsError: detailQuery.isError,
    detailError: detailQuery.error,
    closeDetail,
    askFinish,
    openDiffOut,
    diffOutPending: diffOut.isPending,
    /* 扫码 */
    snText,
    setSnText,
    scanRef,
    submitScan,
    scanPending: scanMut.isPending,
    scanCount: parseSnStrict(snText).sns.length,
    /** 扫进来却取不出序列号的段：抽屉里当场说清楚，别让它静默少登记 */
    scanRejected: parseSnStrict(snText).rejected,
    cameraOpen,
    openCamera: () => setCameraOpen(true),
    closeCamera: () => {
      setCameraOpen(false);
      if (st?.status === 'DRAFT') focusScan();
    },
    onScanDetect: (code: string) => setSnText((prev) => (prev ? `${prev}\n${code}` : code)),
  };
}
