/**
 * 发货出库页的**状态层**（从 `Outbound.tsx` 切出来，逻辑与文案一字未改）。
 *
 * 分界线同前三刀：扫描文本、类型/客户/目标仓的选择、SN 预检的派生（能不能出、
 * 是否跨仓、按商品分组、金额）、提交这一支与那个确认框都在这里。
 * `askConfirm` 的 `content` 是一段 JSX —— 它本身就是那个确认框的文案，不是页面渲染。
 */
import { useMemo, useRef, useState } from 'react';
import { App as AntApp, Flex, Typography } from 'antd';
import type { InputRef } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api';
import { useAuth } from '../../auth';
import { refreshStockViews } from '../../refresh';
import { OUTBOUND_TYPES, SERIAL_STATUS, outboundRequiresPartner, outboundRequiresTargetWarehouse } from '@shared/constants';
import { useSnResolve } from '../../hooks/useSnResolve';
import { Money } from '../../ui/Bits';
import { stockKey } from '../../queryKeys';
import type { Options } from '../../types';
import type { DoneResult, SnGroup } from './types';

export function useOutboundState() {
  const { message, modal } = AntApp.useApp();
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [snText, setSnText] = useState('');
  const [type, setType] = useState<string>('SALE');
  /** 调拨的目标仓库（type=TRANSFER 时必填） */
  const [targetWarehouseId, setTargetWarehouseId] = useState<string | undefined>();
  const [partnerId, setPartnerId] = useState<string | undefined>();
  /** 输入了档案里没有的客户名 → 交给出库接口顺手建档案（0.2.1） */
  const [partnerName, setPartnerName] = useState<string | undefined>();
  const [scanOpen, setScanOpen] = useState(false);
  const [result, setResult] = useState<DoneResult | null>(null);
  const snRef = useRef<InputRef>(null);

  const typeMeta = OUTBOUND_TYPES[type];
  const typeLabel = typeMeta?.label ?? type;
  const needPartner = outboundRequiresPartner(type);
  const needTargetWarehouse = outboundRequiresTargetWarehouse(type);
  const canWrite = can('outbound:write');

  /** 往来单位下拉：出库 / 借出要挂客户，只列客户类单位 */
  const options = useQuery({
    queryKey: stockKey('options'),
    queryFn: () => api.get<Options>('/options'),
    enabled: needPartner,
    staleTime: 60_000,
  });
  const partnerOptions = useMemo(
    () =>
      (options.data?.partners ?? [])
        .filter((p) => p.type === 'CUSTOMER' || p.type === 'BOTH')
        .map((p) => ({ value: p.id, label: p.name })),
    [options.data],
  );
  const chosenPartnerName = partnerName ?? partnerOptions.find((p) => p.value === partnerId)?.label;

  /** 扫码 → 去抖 → 预检 → 核对，三步连同超限/失败的判断都在这个 hook 里 */
  const resolveView = useSnResolve(snText, { view: 'outbound' });
  const { sns, tooMany, rejected, query: resolve } = resolveView;

  const items = resolveView.items;
  const hits = resolveView.hits;

  /** 不能出库的：系统里没有，或状态不是「在库」 */
  const problems = useMemo(
    () => items.filter((i) => !i.found || i.status !== 'IN_STOCK'),
    [items],
  );
  const problemLines = useMemo(
    () =>
      problems.map((p) =>
        p.found
          ? `${p.sn}：当前状态为「${SERIAL_STATUS[p.status]?.label ?? p.status}」，不可出库`
          : `${p.sn}：系统中不存在，请先入库存档`,
      ),
    [problems],
  );

  /** 一张出库单只能出同一个仓库的货 */
  const warehouseNames = useMemo(
    () => [...new Set(hits.map((h) => h.warehouse?.name).filter((n): n is string => !!n))],
    [hits],
  );
  const mixedWarehouse = new Set(hits.map((h) => h.warehouse?.id)).size > 1;
  const warehouseId = hits[0]?.warehouse?.id;

  /** 按商品分组，生成出库明细行 */
  const grouped = useMemo(() => {
    const map = new Map<string, SnGroup>();
    for (const i of hits) {
      if (i.status !== 'IN_STOCK') continue;
      // 单价带**这台机器当初的入库成本**（他这条要求的原话："出库时带上入库时的价格"）；
      // 机器身上没有值才退回型号档案的售价，再没有就是 0
      const priceCents = i.costCents || i.product?.priceCents || 0;
      const key = `${i.productId}|${priceCents}`;
      const g = map.get(key) ?? {
        productId: i.productId,
        name: i.product?.name ?? '未知型号',
        priceCents,
        sns: [] as string[],
      };
      g.sns.push(i.sn);
      map.set(key, g);
    }
    return map;
  }, [hits]);

  const totalAmountCents = useMemo(() => {
    let sum = 0;
    for (const g of grouped.values()) sum += g.priceCents * g.sns.length;
    return sum;
  }, [grouped]);

  const ready =
    !tooMany &&
    sns.length > 0 &&
    items.length > 0 &&
    items.length === sns.length &&
    problems.length === 0 &&
    !mixedWarehouse &&
    !!warehouseId &&
    (!needPartner || !!partnerId || !!partnerName) &&
    (!needTargetWarehouse || !!targetWarehouseId);

  /** 核对结果上方的提示条（全绿时不占位，让表格通栏） */
  const showWaiting = !tooMany && sns.length > 0 && items.length === 0 && resolve.isFetching;
  const hasNotices = tooMany || resolve.isError || problemLines.length > 0 || mixedWarehouse || showWaiting;

  /** 单据提交：建单 + 确认一次调用完成（服务端同一个事务），不再留孤儿草稿 */
  const submit = useMutation({
    mutationFn: async (): Promise<DoneResult> => {
      if (!warehouseId) throw new Error('未能确定发出仓库，请重新扫描');
      const lines = Array.from(grouped.values()).map((g) => ({
        productId: g.productId,
        qty: g.sns.length,
        unitPriceCents: type === 'SALE' ? g.priceCents : 0,
        snList: g.sns,
      }));
      const order = await api.post<{ orderNo: string }>('/outbound', {
        type,
        partnerId: needPartner ? partnerId ?? null : null,
        ...(needPartner && !partnerId && partnerName ? { partnerName } : {}),
        targetWarehouseId: needTargetWarehouse ? targetWarehouseId ?? null : null,
        warehouseId,
        lines,
        confirm: true,
      });
      return { orderNo: order.orderNo, label: typeLabel, count: items.length };
    },
    onSuccess: (res) => {
      setResult(res);
      setSnText('');
      resolveView.reset();
      setPartnerId(undefined);
      setPartnerName(undefined);
      // 这两个是一对：Select 的显示值是 `partnerId ?? (partnerName ? 'new:'+partnerName : undefined)`。
      // 只清 partnerId 的话，提交完框里还挂着「＋ 新建客户「xxx」」——
      // 客户档案已经建好了，那个"待新建"的提示留在原地就是在骗人（2026-12-22 他实机报的）
      refreshStockViews(queryClient);
      message.success(`${res.label}完成，共 ${res.count} 台`);
      setTimeout(() => snRef.current?.focus(), 100);
    },
    onError: (err) => {
      message.error((err as Error).message);
    },
  });

  const askConfirm = () => {
    if (!ready || submit.isPending) return;
    modal.confirm({
      title: `确认${typeLabel} ${items.length} 台？`,
      content: (
        <Flex vertical gap={4}>
          <Typography.Text>
            发出仓库：<b>{warehouseNames.join('、') || '—'}</b>
          </Typography.Text>
          {needPartner && (
            <Typography.Text>
              往来单位：<b>{chosenPartnerName ?? '未选（可不填）'}</b>
            </Typography.Text>
          )}
          {type === 'SALE' && (
            <Typography.Text>
              出库金额：<Money cents={totalAmountCents} />
            </Typography.Text>
          )}
        </Flex>
      ),
      okText: '确认出库',
      cancelText: '再想想',
      onOk: () => submit.mutateAsync(),
    });
  };

  const changeType = (next: string) => {
    setType(next);
    if (OUTBOUND_TYPES[next]?.partner !== 'CUSTOMER') setPartnerId(undefined);
    if (next !== 'TRANSFER') setTargetWarehouseId(undefined);
  };

  const clearInput = () => {
    setSnText('');
    resolveView.reset();
    snRef.current?.focus();
  };

  return {
    /* 扫描 */
    snText,
    onSnTextChange: setSnText,
    snRef,
    clearInput,
    scanOpen,
    openScan: () => setScanOpen(true),
    closeScan: () => setScanOpen(false),
    onScanDetect: (code: string) => setSnText((prev) => (prev ? `${prev}\n${code}` : code)),
    /* 类型与三个必填/可选 */
    type,
    typeLabel,
    onTypeChange: changeType,
    needPartner,
    needTargetWarehouse,
    canWrite,
    /* 下拉 */
    options,
    partnerOptions,
    partnerId,
    onPartnerChange: setPartnerId,
    partnerName,
    onNewPartnerName: setPartnerName,
    targetWarehouseId,
    onTargetWarehouseChange: setTargetWarehouseId,
    // 目标仓库下拉排除正在发货的那个仓库（同仓调拨没有意义），口径只在这一处
    targetWarehouseOptions: (options.data?.warehouses ?? [])
      .filter((w) => w.id !== warehouseId)
      .map((w) => ({ value: w.id, label: `${w.name}（${w.code}）` })),
    warehouseId,
    /* 核对派生 */
    sns,
    items,
    tooMany,
    rejected,
    problems,
    problemLines,
    warehouseNames,
    mixedWarehouse,
    showWaiting,
    hasNotices,
    resolvePending: resolve.isPending,
    resolveFetching: resolve.isFetching,
    resolveError: resolve.error,
    resolveIsError: resolve.isError,
    resolveRetry: () => resolve.refetch(),
    /* 分组、金额与提交 */
    grouped,
    totalAmountCents,
    ready,
    submitting: submit.isPending,
    askConfirm,
    result,
    clearResult: () => setResult(null),
    goCustomers: () => navigate('/customers'),
  };
}
