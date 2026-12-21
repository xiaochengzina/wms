/**
 * 库存大屏的**状态层**（从 `Screen.tsx` 切出来，逻辑与文案一字未改）。
 *
 * 分界线同前两刀：这里只有取数、派生和"扫码定位"这一支交互，一行 JSX 渲染都没有。
 * 大屏特殊的地方是**三个轮询各自独立**（`/stock/screen` 30 秒、库位明细按点开的那格取、
 * 最近流水 30 秒），原先它们和六块渲染交错在一起，改一张卡的间距要先滚过两段 useQuery。
 */
import { useMemo, useState } from 'react';
import { App as AntApp } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import type { LedgerRow, ScreenData, SerialItem } from '../../types';
import { LIMITS, SERIAL_STATUS } from '@shared/constants';
import { heatRange } from '../../utils';
import { snFromScan } from '@shared/label-payload';
import { stockKey } from '../../queryKeys';
import { niceCeil } from './Trend';

/** 点开的库位那一格（明细弹窗的标题与取数都要它） */
export interface ActiveLoc {
  id: string;
  code: string;
  name: string;
}

/**
 * 库位明细弹窗一次拉多少台 —— 这是**界面取数条数**，不是后端会拒的上界，
 * 所以不进 `LIMITS`（那里只放"超了后端就 400"的数字），但要在这里具名并和
 * `LIMITS.pageSizeMax` 绑在一起：写超了后端整页 400，弹窗就变成"这个库位是空的"。
 * 拉到的条数小于 `total` 时上方有 Alert 明说"只列出前 N 台"。
 */
const LOCATION_ROWS = Math.min(200, LIMITS.pageSizeMax);

export function useScreenState() {
  const { message } = AntApp.useApp();
  const [keyword, setKeyword] = useState('');
  const [locating, setLocating] = useState(false);
  const [hit, setHit] = useState<SerialItem | null>(null);
  const [miss, setMiss] = useState<string | null>(null);
  const [activeLoc, setActiveLoc] = useState<ActiveLoc | null>(null);

  const { data, dataUpdatedAt, isFetching, isError, error, refetch } = useQuery({
    queryKey: stockKey('screen'),
    queryFn: () => api.get<ScreenData>('/stock/screen'),
    refetchInterval: 30_000,
  });

  const locSerials = useQuery({
    queryKey: stockKey('screen-location-serials', activeLoc?.id),
    queryFn: () =>
      api.get<{ items: SerialItem[]; total: number }>('/stock/serials', {
        locationId: activeLoc!.id,
        pageSize: LOCATION_ROWS,
      }),
    enabled: !!activeLoc,
  });

  const recent = useQuery({
    queryKey: stockKey('screen-recent'),
    // business=1：撤销腿与换绑腿不算发生过业务，列在这里会被读成一次真出入库
    queryFn: () => api.get<{ items: LedgerRow[] }>('/stock/ledger', { pageSize: 8, business: '1' }),
    refetchInterval: 30_000,
  });

  const totals = data?.totals;

  const byWarehouse = useMemo(() => {
    const groups = new Map<string, { id: string; name: string; items: ScreenData['locations'] }>();
    for (const l of data?.locations ?? []) {
      const g = groups.get(l.warehouseId) ?? { id: l.warehouseId, name: l.warehouseName, items: [] };
      g.items.push(l);
      groups.set(l.warehouseId, g);
    }
    return Array.from(groups.values());
  }, [data?.locations]);

  /** 热力取色的归一区间：整屏所有库位一起算，切仓库不会让颜色整体变浅 */
  const heatAll = useMemo(() => heatRange((data?.locations ?? []).map((l) => l.qty)), [data?.locations]);

  const locate = async (raw?: string) => {
    const text = (raw ?? keyword).trim();
    if (!text) return;
    // 扫码枪扫到自家标签的二维码会拿到一串混淆文本；还原成序列号再查，
    // 与相机那条通道同一个判据（src/shared/label-payload.ts）
    const sn = snFromScan(text);
    if (!sn) {
      message.warning('扫到的内容里没有序列号（不是本系统的标签码，也不像一个序列号）');
      return;
    }
    setLocating(true);
    setMiss(null);
    setHit(null);
    try {
      const res = await api.post<{ items: (SerialItem & { found: boolean })[] }>('/stock/resolve', { sns: [sn] });
      const item = res.items[0];
      if (!item?.found) setMiss(sn);
      else if (item.status !== 'IN_STOCK')
        setMiss(`${sn} 不在库（状态：${SERIAL_STATUS[item.status]?.label ?? item.status}）`);
      else setHit(item);
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setLocating(false);
      setKeyword('');
    }
  };

  const maxModel = Math.max(1, data?.models?.[0]?.qty ?? 1);

  const trend = useMemo(() => data?.trend ?? [], [data?.trend]);
  const trendSum = useMemo(
    () =>
      trend.reduce(
        (s, d) => ({ in: s.in + d.inQty, out: s.out + d.outQty, inOrders: s.inOrders + d.inOrders, outOrders: s.outOrders + d.outOrders }),
        { in: 0, out: 0, inOrders: 0, outOrders: 0 },
      ),
    [trend],
  );
  /**
   * 今日那一格：大屏 30 秒轮询，出入库数字要跟着当天走，不能显示成 7 日合计。
   *
   * 以前是 `dayLabel(d.day).label === '今天'` —— 拿**中文文案**当定位依据，
   * 改一个字或换语言就静默变成"今日 0 台"（审查 P2-27）。
   * 服务端给的 `day` 本来就是本地 `YYYY-MM-DD`，直接和同一格式的本地今天比。
   */
  const todayPoint = useMemo(() => {
    if (!trend.length) return null;
    const n = new Date();
    const today = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
    return trend.find((d) => String(d.day).slice(0, 10) === today) ?? null;
  }, [trend]);
  /** 趋势有数据却没有"今天"那一格：浏览器与服务器不在同一个日历天，得说出来而不是显示 0 */
  const todayMissing = trend.length > 0 && !todayPoint;
  /** 两张卡共用同一 y 轴上限，否则出库会被自己的峰值拉满，看着和入库一样多 */
  const trendTop = useMemo(() => niceCeil(Math.max(1, ...trend.map((d) => Math.max(d.inQty, d.outQty))) / 4) * 4, [trend]);
  const inPoints = useMemo(() => trend.map((d) => ({ day: d.day, qty: d.inQty, orders: d.inOrders })), [trend]);
  const outPoints = useMemo(() => trend.map((d) => ({ day: d.day, qty: d.outQty, orders: d.outOrders })), [trend]);

  return {
    /* 主取数 */
    data,
    totals,
    loading: data === undefined,
    dataUpdatedAt,
    isFetching,
    isError,
    error,
    refetch,
    /* 扫码定位 */
    keyword,
    onKeywordChange: setKeyword,
    locating,
    onLocate: locate,
    hit,
    miss,
    closeLocate: () => {
      setHit(null);
      setMiss(null);
    },
    /* 库位分布与明细弹窗 */
    byWarehouse,
    heatAll,
    activeLoc,
    onSelectLocation: setActiveLoc,
    closeLocation: () => setActiveLoc(null),
    locRows: locSerials.data?.items ?? [],
    locTotal: locSerials.data?.total ?? 0,
    locLoading: locSerials.isLoading,
    locIsError: locSerials.isError,
    locError: locSerials.error,
    locFetching: locSerials.isFetching,
    locRetry: () => locSerials.refetch(),
    /* 趋势 */
    trend,
    trendSum,
    todayPoint,
    todayMissing,
    trendTop,
    inPoints,
    outPoints,
    /* 机型 TOP 与最近流水 */
    maxModel,
    recentRows: recent.data?.items ?? [],
    recentLoading: recent.isLoading,
    recentIsError: recent.isError,
    recentError: recent.error,
    recentRetry: () => recent.refetch(),
  };
}
