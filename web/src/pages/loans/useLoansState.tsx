/**
 * 待还清单的**状态层**（从 `Loans.tsx` 切出来，逻辑与文案一字未改）。
 *
 * 分界线同前三刀：取数、两个写操作、导出、扫码落点都在这里，一行渲染 JSX 都没有。
 * 三个 Form 实例也从这里发：筛选表单要能被扫码结果写入并立刻提交，
 * 归还/续借两个弹窗的 `onOk` 只是 `form.submit()`。
 */
import { useEffect, useMemo, useState } from 'react';
import { App as AntApp, Form } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, downloadFile, fmtDate } from '../../api';
import type { ApiError } from '../../api';
import { parseSn } from '../../utils';
import { useAuth } from '../../auth';
import { refreshStockViews } from '../../refresh';
import { INBOUND_TYPES, LIMITS, PAGINATION, RETURN_INBOUND_TYPE } from '@shared/constants';
import { stockKey } from '../../queryKeys';
import type { ScreenData } from '../../types';
import { backVerb, INITIAL, type Filters, type LoanKind, type LoanResp, type LoanRow, type ReturnResp } from './types';

export function useLoansState() {
  const { message } = AntApp.useApp();
  const { can } = useAuth();
  const qc = useQueryClient();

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
    if (exporting) return; // 连点会同时发多份整表查询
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

  return {
    /* 取数 */
    rows,
    summary,
    hasData: data !== undefined,
    total: data?.total ?? 0,
    isLoading,
    isFetching,
    isError,
    error,
    refetch,
    /* 权限 */
    canReturn,
    canExtend,
    /* 筛选与分页 */
    form,
    filters,
    page,
    pageSize,
    setPage,
    setPageSize,
    applyFilters: (v: Filters) => {
      setPage(1);
      setFilters(v);
    },
    resetFilters: () => {
      // 同 `Query.tsx` 那条：`setFieldsValue(INITIAL)` 只清它列出的键，将来在筛选卡里加一个字段
      // 却忘了加进 `INITIAL`，「重置」就会留下一个"看着还筛着、其实没筛"的状态。
      // `resetFields()` 回到 `<Form initialValues>`，加字段时不会漏。
      form.resetFields();
      setPage(1);
      setFilters(INITIAL);
    },
    /* 归还 / 续借 */
    returning,
    openReturn,
    closeReturn: () => setReturning(null),
    returnForm,
    okReturn: () => returnForm.submit(),
    submitReturn: (v: { locationId: string }) =>
      returning && returnMut.mutate({ id: returning.id, sn: returning.sn, kind: returning.kind, locationId: v.locationId }),
    returnPending: returnMut.isPending,
    inboundTypeLabel: returning
      ? INBOUND_TYPES[RETURN_INBOUND_TYPE[returning.status] ?? 'LOAN_BACK']?.label ?? '入库单'
      : '入库单',
    extending,
    openExtend,
    closeExtend: () => {
      setExtending(null);
      extendForm.resetFields();
    },
    extendForm,
    okExtend: () => extendForm.submit(),
    submitExtend: (v: { dueDate: dayjs.Dayjs }) =>
      extending &&
      extendMut.mutate({ id: extending.id, sn: extending.sn, dueDate: v.dueDate.format('YYYY-MM-DD') }),
    extendPending: extendMut.isPending,
    /* 库位下拉 */
    locationOptions,
    screenFetching: screen.isFetching,
    screenIsError: screen.isError,
    screenError: screen.error,
    screenRefetch: () => screen.refetch(),
    /* 导出与扫码 */
    exporting,
    exportNow,
    scanOpen,
    openScan: () => setScanOpen(true),
    closeScan: () => setScanOpen(false),
    onScanDetect: (code: string) => {
      // 扫一下就知道这台有没有还：结果写进关键词并立刻查
      const hit = parseSn(code)[0];
      if (!hit) return;
      form.setFieldsValue({ q: hit } as Filters);
      form.submit();
    },
  };
}
