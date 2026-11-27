import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Empty,
  Flex,
  Input,
  Modal,
  Row,
  Skeleton,
  Table,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import {
  AppstoreOutlined,
  ArrowRightOutlined,
  CloseCircleFilled,
  DatabaseOutlined,
  DesktopOutlined,
  ExportOutlined,
  FieldTimeOutlined,
  ImportOutlined,
  LaptopOutlined,
  PayCircleOutlined,
  ReloadOutlined,
  RightOutlined,
  ScanOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate, fmtDateTime } from '../api';
import type { LedgerRow, ScreenData, SerialItem } from '../types';
import { LIMITS, SERIAL_STATUS } from '@shared/constants';
import { BRAND, CHART_COLORS } from '../theme';
import { heatColor, heatRange, HEAT_LEGEND } from '../utils';
import { specLine } from '@shared/spec';
import PageContainer from '../ui/PageContainer';
import { EmptyCell, LoadError, Money, SnText } from '../ui/Bits';
import { stockKey } from '../queryKeys';

interface ActiveLoc {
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

/**
 * 中部两卡固定等高。
 * 之前按内容自然高度排，库位少 / 机型多的时候两卡差出几百像素，页面就出现大块空白；
 * 让卡片跟着数据量伸缩又会让布局每次刷新都在变。固定高度 + 卡内滚动条，布局与数据量解耦。
 *
 * 452 = 卡头 55 + 内容区 397：当前 12 个库位（3 行 × 92）刚好放下不出滚动条，
 * 第 4 行起才滚；机型列表 8 条本来就会滚，两条路径都覆盖到了。
 */
const PANEL_H = 452;

// ---------------------------------------------------------------- 近 7 日出入库折线图

/** 取色跟下方「最近出入库」表格的 Tag 语义一致：入库=绿(success)，出库=金(warning) */
const TREND_IN = CHART_COLORS[2];
const TREND_OUT = CHART_COLORS[3];

const WEEK_LABEL = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** y 轴刻度上限取整到 1/2/5 × 10^n，避免出现 13.7 这种刻度 */
function niceCeil(v: number) {
  if (v <= 1) return 1;
  const base = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (v <= m * base) return m * base;
  return 10 * base;
}

/** day 是服务器本机时区的 YYYY-MM-DD，补上零点按本地解释，避免被当 UTC 少算 8 小时 */
function dayLabel(day: string) {
  const d = new Date(`${day}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - d.getTime()) / 86_400_000);
  return {
    label: diff === 0 ? '今天' : diff === 1 ? '昨天' : (WEEK_LABEL[d.getDay()] ?? day),
    md: `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
  };
}

/**
 * 近 7 日趋势迷你条：入库、出库各一张卡，各画自己的线。
 *
 * 刻意做成"卡片内的小图"而不是"一张大图表"：不画 y 轴刻度数字，只留基线和一条很淡的中线，
 * 高度 152（绘图区 86），配色沿用 KPI 卡的「着色图标 + 13px secondary 标题 + wms-num 数字 + 12px hint」，
 * 这样它跟上面的四张指标卡、下面的库位分布是同一族东西，而不是贴上去的第三方图表。
 * 两张卡共用同一个 y 轴上限（top），否则出库会被自己的峰值拉满，看起来和入库一样多。
 */
function TrendSpark({
  points,
  color,
  top,
}: {
  points: { day: string; qty: number; orders: number }[];
  color: string;
  top: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [boxW, setBoxW] = useState(0);
  const n = points.length;

  // viewBox 宽度必须等于容器实际像素宽：SVG 会把 viewBox 等比拉伸到 100% 宽，
  // 而 fontSize / strokeWidth / r 用的都是用户单位 —— 固定 560 时 1080p 倍率约 1、
  // 2K 约 2，图上的日期和数字就跟着放大一倍。量到真实宽度后 1 用户单位 == 1 CSS px。
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setBoxW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [n]);

  if (!n) return null;

  const W = Math.max(240, Math.round(boxW) || 560);
  const H = 152;
  const PAD = { top: 24, right: 12, bottom: 42, left: 12 };
  const iw = W - PAD.left - PAD.right;
  const ih = H - PAD.top - PAD.bottom;
  const colW = iw / n;
  const x = (i: number) => PAD.left + colW * (i + 0.5);
  const y = (v: number) => PAD.top + ih * (1 - v / top);
  const base = y(0);
  const line = points.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d.qty).toFixed(1)}`).join(' ');
  const gid = `wms-spark-${color.replace('#', '')}`;

  const total = points.reduce((s, d) => s + d.qty, 0);
  const avg = (total / n).toFixed(1);
  const peakIdx = points.reduce((best, d, i) => (d.qty > points[best].qty ? i : best), 0);
  /** 多数天为 0 时线会贴着基线走，容易被当成图没数据，页脚直接说明 */
  const zeroDays = points.filter((d) => d.qty === 0).length;

  return (
    <div ref={boxRef}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`近 7 日合计 ${total} 台`}
        style={{ display: 'block', width: '100%', height: 'auto' }}
      >
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.16" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>

        {hover !== null && (
          <rect x={PAD.left + colW * hover} y={8} width={colW} height={ih + 12} rx={6} fill="rgba(22,119,255,0.06)" />
        )}

        {/* 基线 + 一条很淡的中线：不写 y 轴数字，但让两张卡（共用上限）之间有个可对读的高度参照 */}
        <line x1={PAD.left} x2={W - PAD.right} y1={y(top / 2)} y2={y(top / 2)} stroke={BRAND.hairlineSoft} strokeWidth={1} />
        <line x1={PAD.left} x2={W - PAD.right} y1={base} y2={base} stroke={BRAND.hairline} strokeWidth={1} />

        <path d={`${line} L${x(n - 1).toFixed(1)},${base} L${x(0).toFixed(1)},${base} Z`} fill={`url(#${gid})`} />
        <path d={line} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />

        {points.map((d, i) => (
          <g key={d.day}>
            <circle cx={x(i)} cy={y(d.qty)} r={hover === i ? 4.5 : 3} fill="#fff" stroke={color} strokeWidth={2} />
            {d.qty > 0 && (
              <text
                x={x(i)}
                y={Math.max(y(d.qty) - 10, 13)}
                textAnchor="middle"
                fontSize={12}
                fontWeight={600}
                fill={color}
                className="wms-num"
              >
                {d.qty}
              </text>
            )}
            {/* 日期两行：周几在上、MM-DD 在下，今天加粗 */}
            <text
              x={x(i)}
              y={base + 20}
              textAnchor="middle"
              fontSize={12}
              fontWeight={dayLabel(d.day).label === '今天' ? 600 : 400}
              fill={hover === i ? BRAND.primary : 'rgba(0,0,0,0.62)'}
            >
              {dayLabel(d.day).label}
            </text>
            <text x={x(i)} y={base + 35} textAnchor="middle" fontSize={11} fill="rgba(0,0,0,0.38)" className="wms-num">
              {dayLabel(d.day).md}
            </text>
          </g>
        ))}

        {points.map((d, i) => (
          <rect
            key={`hit-${d.day}`}
            x={PAD.left + colW * i}
            y={0}
            width={colW}
            height={H}
            fill="transparent"
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover((h) => (h === i ? null : h))}
          />
        ))}
      </svg>

      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {hover === null
          ? `日均 ${avg} 台 · 峰值 ${points[peakIdx].qty} 台（${dayLabel(points[peakIdx].day).label}）${
              zeroDays > 0 ? ` · ${zeroDays} 天为 0` : ''
            }`
          : `${dayLabel(points[hover].day).label}（${dayLabel(points[hover].day).md}）· ${points[hover].qty} 台 / ${points[hover].orders} 单`}
      </Typography.Text>
    </div>
  );
}

/** 趋势卡外壳：与「库位分布」「在库机型 TOP」同一种「着色图标 + 标题 + 右侧次要文字」的卡片头 */
function TrendCard({
  icon,
  title,
  color,
  points,
  top,
  total,
  loading,
  empty,
}: {
  icon: ReactNode;
  title: string;
  color: string;
  points: { day: string; qty: number; orders: number }[];
  top: number;
  total: number;
  loading: boolean;
  empty: boolean;
}) {
  return (
    <Card
      className="wms-card"
      style={{ height: '100%' }}
      title={
        <Flex align="center" gap={8}>
          {icon}
          {title}
        </Flex>
      }
      extra={
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          7 日合计{' '}
          <b className="wms-num" style={{ color }}>
            {total}
          </b>{' '}
          台
        </Typography.Text>
      }
      styles={{ body: { padding: '10px 18px 16px' } }}
    >
      {loading ? (
        <Skeleton active paragraph={{ rows: 2 }} title={false} />
      ) : empty ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="服务未返回趋势数据，重启服务后刷新即可" />
      ) : (
        <TrendSpark points={points} color={color} top={top} />
      )}
    </Card>
  );
}

export default function Screen() {
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const { token } = theme.useToken();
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
    queryFn: () => api.get<{ items: LedgerRow[] }>('/stock/ledger', { pageSize: 8 }),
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
    const sn = (raw ?? keyword).trim().toUpperCase();
    if (!sn) return;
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
  /** 今日那一格：大屏 30 秒轮询，出入库数字要跟着当天走，不能显示成 7 日合计 */
  const todayPoint = useMemo(() => trend.find((d) => dayLabel(d.day).label === '今天') ?? null, [trend]);
  /** 两张卡共用同一 y 轴上限，否则出库会被自己的峰值拉满，看着和入库一样多 */
  const trendTop = useMemo(() => niceCeil(Math.max(1, ...trend.map((d) => Math.max(d.inQty, d.outQty))) / 4) * 4, [trend]);
  const inPoints = useMemo(() => trend.map((d) => ({ day: d.day, qty: d.inQty, orders: d.inOrders })), [trend]);
  const outPoints = useMemo(() => trend.map((d) => ({ day: d.day, qty: d.outQty, orders: d.outOrders })), [trend]);

  return (
    <PageContainer
      title={
        <Flex align="center" gap={10}>
          库存大屏
          {isFetching && (
            <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
              刷新中…
            </Typography.Text>
          )}
        </Flex>
      }
      desc={`数据每 30 秒自动刷新 · 更新于 ${
        dataUpdatedAt ? new Date(dataUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
      }`}
      extra={
        <Button icon={<ReloadOutlined />} loading={isFetching} onClick={() => refetch()}>
          刷新
        </Button>
      }
    >
      {isError && (
        // 大屏取不到数时必须明说：否则四个 KPI 全是 0，值班的人会把"接口挂了"读成"库存空了"
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="库存数据没取到"
          description={`${(error as Error)?.message ?? '网络或服务异常'} · 下面显示的是上一次成功的数据（若有）`}
          action={
            <Button size="small" onClick={() => refetch()}>
              重试
            </Button>
          }
        />
      )}
      {/* 顶部：扫码定位 + 核心指标 */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={15}>
          <div
            style={{
              borderRadius: 12,
              padding: '28px 28px 22px',
              background: `linear-gradient(120deg, ${BRAND.siderTo} 0%, ${BRAND.scanMid} 45%, ${BRAND.primary} 100%)`,
              color: '#fff',
              height: '100%',
              position: 'relative',
              overflow: 'hidden',
              boxShadow: '0 12px 32px rgba(9, 40, 90, 0.28)',
            }}
          >
            {/* 装饰光圈 */}
            <div
              style={{
                position: 'absolute',
                inset: '-40% -10% auto auto',
                width: 320,
                height: 320,
                borderRadius: '50%',
                background: 'radial-gradient(circle, rgba(255,255,255,0.16), transparent 60%)',
                pointerEvents: 'none',
              }}
            />
            <Flex gap={24} wrap align="center" justify="space-between">
              <div style={{ flex: '1 1 340px', minWidth: 0 }}>
                <Typography.Text style={{ color: 'rgba(255,255,255,0.92)', fontSize: 18, fontWeight: 600 }}>
                  <ScanOutlined style={{ marginRight: 8 }} />
                  找机器，扫一下就行
                </Typography.Text>
                <div style={{ marginTop: 6, color: 'rgba(255,255,255,0.6)', fontSize: 13 }}>
                  扫码枪或输入序列号，立刻知道这台笔记本放在哪个库位
                </div>
                <Input.Search
                  size="large"
                  allowClear
                  autoFocus
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  onSearch={locate}
                  placeholder="扫描 / 输入序列号后回车"
                  enterButton="定位库位"
                  loading={locating}
                  style={{ marginTop: 18, maxWidth: 520 }}
                />
              </div>
              {/* 三步引导：新仓管一眼看懂流程，挂在电视上也能当操作提示。
                  只留序号+文字：带上图标时手机端第三步会带着箭头换到第二行。 */}
              <Flex align="center" gap={8} wrap style={{ flex: '0 1 auto', minWidth: 0 }}>
                {['扫码', '识别', '看库位'].map((label, i) => (
                  <Flex key={label} align="center" gap={8}>
                    {i > 0 && <RightOutlined style={{ fontSize: 10, color: 'rgba(255,255,255,0.35)' }} />}
                    <Flex
                      align="center"
                      gap={7}
                      style={{
                        padding: '6px 11px 6px 7px',
                        borderRadius: 999,
                        background: 'rgba(255,255,255,0.10)',
                        border: '1px solid rgba(255,255,255,0.16)',
                        color: 'rgba(255,255,255,0.88)',
                        fontSize: 13,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <span
                        className="wms-num"
                        style={{
                          width: 18,
                          height: 18,
                          borderRadius: '50%',
                          background: 'rgba(255,255,255,0.2)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: 11,
                          color: '#fff',
                        }}
                      >
                        {i + 1}
                      </span>
                      {label}
                    </Flex>
                  </Flex>
                ))}
              </Flex>
            </Flex>
          </div>
        </Col>
        <Col xs={24} lg={9}>
          <Card
            className="wms-card"
            style={{ height: '100%' }}
            styles={{ body: { padding: 18 } }}
          >
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              今日出入库
            </Typography.Text>
            {totals === undefined ? (
              <Skeleton active paragraph={{ rows: 2 }} title={false} style={{ marginTop: 12 }} />
            ) : (
              <Flex gap={16} wrap style={{ marginTop: 12 }}>
                {(
                  [
                    {
                      label: '今日入库',
                      icon: <ImportOutlined style={{ color: TREND_IN }} />,
                      qty: todayPoint?.inQty,
                      orders: todayPoint?.inOrders,
                      sum: trendSum.in,
                    },
                    {
                      label: '今日出库',
                      icon: <ExportOutlined style={{ color: TREND_OUT }} />,
                      qty: todayPoint?.outQty,
                      orders: todayPoint?.outOrders,
                      sum: trendSum.out,
                    },
                  ] as const
                ).map((s) => (
                  <div key={s.label} style={{ flex: '1 1 180px', minWidth: 0 }}>
                    <Flex align="center" gap={8}>
                      <span style={{ fontSize: 18 }}>{s.icon}</span>
                      <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                        {s.label}
                      </Typography.Text>
                    </Flex>
                    <div className="wms-num" style={{ marginTop: 6, fontSize: 26, fontWeight: 600, whiteSpace: 'nowrap' }}>
                      {s.qty ?? 0}
                      <span style={{ fontSize: 13, fontWeight: 400, color: 'rgba(0,0,0,0.45)', marginLeft: 5 }}>
                        台
                      </span>
                    </div>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      近 7 日 {s.sum} 台 · 今日 {s.orders ?? 0} 单
                    </Typography.Text>
                  </div>
                ))}
              </Flex>
            )}
          </Card>
        </Col>
      </Row>

      {/* 核心指标：拆出今日卡后右侧放不下 2×2，改成通栏一行四张 */}
      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        {(
          [
            {
              title: '在库机器',
              value: totals?.qty,
              prefix: undefined,
              suffix: '台',
              icon: <DatabaseOutlined />,
              color: CHART_COLORS[0],
              hint: '当前状态为「在库」的序列号总数',
            },
            {
              title: '在库货值',
              value: totals ? (totals.valueCents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 0 }) : undefined,
              prefix: '¥',
              suffix: '元',
              icon: <PayCircleOutlined />,
              color: CHART_COLORS[2],
              hint: '按各机入库成本合计',
            },
            {
              title: '在库机型',
              value: totals?.productKinds,
              prefix: undefined,
              suffix: '种',
              icon: <LaptopOutlined />,
              color: CHART_COLORS[4],
              hint: (data?.modelsTotal ?? 0) > 0 ? `细分配置 ${data?.modelsTotal} 种` : '含不同 CPU / 显卡配置',
            },
            {
              title: '外借未还',
              value: totals?.loaned,
              prefix: undefined,
              suffix: '台',
              icon: <FieldTimeOutlined />,
              color: (totals?.loaned ?? 0) > 0 ? token.colorWarning : CHART_COLORS[1],
              hint: '借出 + 送修，需走归还流程',
            },
          ] as const
        ).map((k) => (
          <Col xs={12} lg={6} key={k.title}>
            <Card className="wms-card" styles={{ body: { padding: 18 } }} style={{ height: '100%' }}>
              <Flex align="center" gap={8}>
                <span style={{ color: k.color, fontSize: 18 }}>{k.icon}</span>
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                  {k.title}
                </Typography.Text>
              </Flex>
              {totals === undefined ? (
                <Skeleton active paragraph={false} title={{ width: '50%' }} style={{ marginTop: 12 }} />
              ) : (
                <div className="wms-num" style={{ marginTop: 6, fontSize: 26, fontWeight: 600, whiteSpace: 'nowrap' }}>
                  {k.prefix ?? ''}
                  {k.value ?? 0}
                  <span style={{ fontSize: 13, fontWeight: 400, color: 'rgba(0,0,0,0.45)', marginLeft: 5 }}>
                    {k.suffix}
                  </span>
                </div>
              )}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {k.hint}
              </Typography.Text>
            </Card>
          </Col>
        ))}
      </Row>

      {/* 近 7 日出入库：入库、出库各一张卡 */}
      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        <Col xs={24} lg={12}>
          <TrendCard
            icon={<ImportOutlined style={{ color: TREND_IN }} />}
            title="近 7 日入库"
            color={TREND_IN}
            points={inPoints}
            top={trendTop}
            total={trendSum.in}
            loading={totals === undefined}
            empty={trend.length === 0}
          />
        </Col>
        <Col xs={24} lg={12}>
          <TrendCard
            icon={<ExportOutlined style={{ color: TREND_OUT }} />}
            title="近 7 日出库"
            color={TREND_OUT}
            points={outPoints}
            top={trendTop}
            total={trendSum.out}
            loading={totals === undefined}
            empty={trend.length === 0}
          />
        </Col>
      </Row>

      {/* 中部：库位分布 + 机型 TOP */}
      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        <Col xs={24} lg={15}>
          <Card
            className="wms-card"
            style={{ height: PANEL_H, display: 'flex', flexDirection: 'column' }}
            title={
              <Flex align="center" gap={8}>
                <AppstoreOutlined style={{ color: BRAND.primary }} />
                库位分布
                <Typography.Text type="secondary" style={{ fontSize: 13, fontWeight: 400 }}>
                  {totals?.locationCount ?? '-'} 个库位
                </Typography.Text>
              </Flex>
            }
            extra={
              <Flex align="center" gap={12} wrap style={{ rowGap: 6, justifyContent: 'flex-end' }}>
                {(totals?.unassigned ?? 0) > 0 && (
                  <Tag color="error" style={{ marginInlineEnd: 0 }}>
                    未归位 {totals?.unassigned} 台 · 请入库时指定库位
                  </Tag>
                )}
                {/* 色阶图例 + 实际区间：光说"越深越多"看不出这批库位到底差在哪 */}
                <Flex align="center" gap={5}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    少
                  </Typography.Text>
                  {HEAT_LEGEND.map((c) => (
                    <span
                      key={c.bg}
                      style={{ width: 18, height: 12, borderRadius: 3, background: c.bg, border: `1px solid ${c.border}` }}
                    />
                  ))}
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    多
                  </Typography.Text>
                  <Typography.Text type="secondary" className="wms-num" style={{ fontSize: 12, marginLeft: 4 }}>
                    {heatAll.min}~{heatAll.max} 台/库位
                  </Typography.Text>
                </Flex>
              </Flex>
            }
            styles={{
              header: { flex: 'none' },
              body: { flex: 1, minHeight: 0, overflowY: 'auto', paddingBottom: 16 },
            }}
          >
            {totals === undefined ? (
              <Skeleton active paragraph={{ rows: 5 }} />
            ) : byWarehouse.length === 0 ? (
              <Empty description="还没有仓库和库位，先去「库位管理」创建" />
            ) : (
              byWarehouse.map((g) => (
                <div key={g.id} style={{ marginBottom: 18 }}>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    {g.name} ·{' '}
                    <b className="wms-num" style={{ color: 'rgba(0,0,0,0.65)' }}>
                      {g.items.reduce((s, x) => s + x.qty, 0)}
                    </b>{' '}
                    台
                  </Typography.Text>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(132px, 1fr))',
                      gridAutoRows: 92,
                      gap: 10,
                      marginTop: 8,
                    }}
                  >
                    {g.items.map((l) => {
                      const st = heatColor(l.qty, heatAll);
                      return (
                        <Tooltip key={l.id} title={`${l.code} ${l.name} · ${l.qty} 台`}>
                          <div
                            role="button"
                            tabIndex={0}
                            aria-label={`库位 ${l.code} ${l.name}，${l.qty} 台`}
                            onClick={() => setActiveLoc(l)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                setActiveLoc(l);
                              }
                            }}
                            style={{
                              background: st.bg,
                              border: `1px solid ${st.border}`,
                              color: st.text,
                              borderRadius: 10,
                              padding: '10px 14px',
                              cursor: 'pointer',
                              display: 'flex',
                              flexDirection: 'column',
                              justifyContent: 'center',
                              transition: 'transform .15s ease, box-shadow .15s ease',
                            }}
                            onMouseEnter={(e) => {
                              e.currentTarget.style.transform = 'translateY(-2px)';
                              e.currentTarget.style.boxShadow = '0 6px 14px rgba(22,119,255,0.18)';
                            }}
                            onMouseLeave={(e) => {
                              e.currentTarget.style.transform = '';
                              e.currentTarget.style.boxShadow = '';
                            }}
                          >
                            <div style={{ fontSize: 12, fontWeight: 500 }}>{l.code}</div>
                            <div className="wms-num" style={{ fontSize: 26, fontWeight: 700, lineHeight: 1.2 }}>
                              {l.qty}
                              <span style={{ fontSize: 11, fontWeight: 400, marginLeft: 3 }}>台</span>
                            </div>
                            <div
                              style={{
                                fontSize: 11,
                                opacity: 0.72,
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {l.name || '未命名库位'}
                            </div>
                          </div>
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </Card>
        </Col>

        <Col xs={24} lg={9}>
          <Card
            className="wms-card"
            style={{ height: PANEL_H, display: 'flex', flexDirection: 'column' }}
            title={
              <Flex align="center" gap={8}>
                <LaptopOutlined style={{ color: BRAND.primary }} />
                在库机型 TOP
              </Flex>
            }
            extra={
              <Typography.Link onClick={() => navigate('/models')}>
                查看全部 <ArrowRightOutlined style={{ fontSize: 11 }} />
              </Typography.Link>
            }
            styles={{
              header: { flex: 'none' },
              body: { flex: 1, minHeight: 0, overflowY: 'auto' },
            }}
          >
            {!data ? (
              <Skeleton active paragraph={{ rows: 6 }} />
            ) : data.models.length === 0 ? (
              <Empty description="暂无在库机器" />
            ) : (
              <Flex vertical gap={14}>
                {data.models.map((p) => {
                  const pct = Math.round((p.qty / maxModel) * 100);
                  return (
                    <div
                      key={`${p.name}|${p.cpu}|${p.gpu}`}
                      role="button"
                      onClick={() => navigate('/models')}
                      style={{ cursor: 'pointer', textAlign: 'left' }}
                    >
                      <Flex justify="space-between" gap={8} style={{ fontSize: 13 }}>
                        <Typography.Text ellipsis style={{ maxWidth: '75%' }} strong>
                          {p.name}
                        </Typography.Text>
                        <span className="wms-num" style={{ color: BRAND.primary, fontWeight: 600 }}>
                          {p.qty}
                        </span>
                      </Flex>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis>
                        {specLine(p)}
                      </Typography.Text>
                      <div style={{ height: 6, background: BRAND.trackBg, borderRadius: 999, marginTop: 6 }}>
                        <div
                          style={{
                            width: `${pct}%`,
                            height: '100%',
                            borderRadius: 999,
                            background: `linear-gradient(90deg, ${BRAND.primary}, ${BRAND.primaryLight})`,
                            transition: 'width .4s ease',
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                {data.modelsTotal > data.models.length && (
                  <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
                    还有 {data.modelsTotal - data.models.length} 种配置 · 点「查看全部」
                  </Typography.Text>
                )}
                <Flex justify="space-between" style={{ borderTop: '1px dashed ' + BRAND.hairline, paddingTop: 12 }}>
                  <Typography.Text type="secondary">在库成本合计</Typography.Text>
                  <Money cents={totals?.valueCents} />
                </Flex>
              </Flex>
            )}
          </Card>
        </Col>
      </Row>

      {/* 底部：最近出入库（通栏，宽度够放配置列） */}
      <Card
        className="wms-card"
        style={{ marginTop: 16 }}
        title={
          <Flex align="center" gap={8}>
            <DesktopOutlined style={{ color: BRAND.primary }} />
            最近出入库
          </Flex>
        }
        styles={{ body: { padding: 0 } }}
        extra={
          <Typography.Link onClick={() => navigate('/history')}>
            全部记录 <ArrowRightOutlined style={{ fontSize: 11 }} />
          </Typography.Link>
        }
      >
        <Table
          size="middle"
          rowKey="id"
          pagination={false}
          scroll={{ x: 1150 }}
          loading={recent.isLoading}
          dataSource={recent.data?.items ?? []}
          locale={{ emptyText: <Empty description="暂无流水记录" /> }}
          columns={[
            { title: '时间', dataIndex: 'occurredAt', width: 150, render: (v) => <span className="wms-num">{fmtDateTime(v)}</span> },
            {
              title: '方向',
              dataIndex: 'direction',
              width: 76,
              align: 'center',
              render: (v: string) => (v === 'IN' ? <Tag color="success">入库</Tag> : <Tag color="warning">出库</Tag>),
            },
            { title: '商品', width: 220, render: (_, r) => r.product?.name ?? <EmptyCell />, ellipsis: true },
            {
              title: '配置',
              width: 300,
              ellipsis: true,
              render: (_, r) => specLine(r.product) || <EmptyCell />,
            },
            { title: '序列号', width: 170, render: (_, r) => <SnText value={r.serial?.sn} /> },
            { title: '数量', dataIndex: 'qty', width: 64, align: 'right', render: (v: number) => <span className="wms-num">{v}</span> },
            { title: '单号', dataIndex: 'bizNo', width: 170, render: (v) => <span className="wms-sn">{v}</span> },
          ]}
        />
      </Card>

      {/* 定位结果弹窗 */}
      <Modal open={!!hit || !!miss} footer={null} width={520} centered onCancel={() => { setHit(null); setMiss(null); }}>
        {hit ? (
          <Flex vertical align="center" style={{ padding: '18px 0 10px', textAlign: 'center' }}>
            <Typography.Text type="secondary" style={{ letterSpacing: 4 }}>
              这台机器在库位
            </Typography.Text>
            <div
              className="wms-num"
              style={{
                fontSize: 72,
                fontWeight: 800,
                lineHeight: 1.15,
                letterSpacing: 4,
                background: `linear-gradient(135deg, ${BRAND.primary}, ${BRAND.primaryBright})`,
                WebkitBackgroundClip: 'text',
                WebkitTextFillColor: 'transparent',
              }}
            >
              {hit.location?.code ?? '未归位'}
            </div>
            {hit.location?.name && (
              <Typography.Text type="secondary">{hit.location.name}</Typography.Text>
            )}
            <div style={{ marginTop: 18, fontSize: 14 }}>
              {hit.product?.name}
              <span style={{ margin: '0 10px', color: BRAND.divider }}>|</span>
              <SnText value={hit.sn} />
            </div>
            <Typography.Text type="secondary" style={{ marginTop: 6, fontSize: 12 }}>
              {hit.warehouse?.name} · 入库 {fmtDate(hit.inboundAt)}
            </Typography.Text>
          </Flex>
        ) : (
          <Flex vertical align="center" style={{ padding: '24px 0 16px', textAlign: 'center' }}>
            <CloseCircleFilled style={{ fontSize: 44, color: token.colorError }} />
            <Typography.Title level={4} style={{ margin: '12px 0 4px' }}>
              未找到
            </Typography.Title>
            <Typography.Text>{miss}</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12, marginTop: 8 }}>
              可能已出库，或者序列号输错了
            </Typography.Text>
          </Flex>
        )}
      </Modal>

      {/* 库位明细弹窗 */}
      <Modal
        open={!!activeLoc}
        onCancel={() => setActiveLoc(null)}
        footer={null}
        width={720}
        centered
        title={
          activeLoc && (
            <Flex align="baseline" gap={10}>
              <span>
                <Typography.Text type="secondary" style={{ fontSize: 14, fontWeight: 400 }}>
                  库位{' '}
                </Typography.Text>
                <span style={{ color: BRAND.primary, fontWeight: 700 }}>{activeLoc.code}</span>
              </span>
              <Typography.Text type="secondary" style={{ fontSize: 13, fontWeight: 400 }}>
                {activeLoc.name}
              </Typography.Text>
            </Flex>
          )
        }
      >
        {(locSerials.data?.total ?? 0) > (locSerials.data?.items?.length ?? 0) && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            title={`这个库位共 ${locSerials.data?.total} 台，此处只列出前 ${locSerials.data?.items?.length} 台`}
            description="到「库位管理」或「库位查询」看完整清单（那边可以分页与导出）。"
          />
        )}
        <Table
          size="middle"
          rowKey="id"
          loading={locSerials.isLoading}
          pagination={false}
          dataSource={locSerials.data?.items ?? []}
          locale={{
            // 这个分支必须分开写：locSerials 失败时 dataSource 也是空数组，
            // 沿用"这个库位目前是空的"就等于对着网络抖动宣告"这里的货不见了"。
            // 大屏是仓管核对库存的第一屏，这句话误导的代价比报错大得多。
            emptyText: locSerials.isError ? (
              <LoadError
                error={locSerials.error}
                onRetry={() => locSerials.refetch()}
                retrying={locSerials.isFetching}
                what={`库位 ${activeLoc?.code ?? ''} 的机器`}
              />
            ) : (
              <Empty description="这个库位目前是空的" />
            ),
          }}
          columns={[
            { title: '序列号', dataIndex: 'sn', render: (v) => <SnText value={v} /> },
            { title: '型号', ellipsis: true, render: (_, r) => r.product?.name ?? '—' },
            { title: '配置', render: (_, r) => specLine(r.product) || <EmptyCell /> },
            { title: '入库日期', dataIndex: 'inboundAt', width: 120, render: (v) => fmtDate(v) },
          ]}
        />
      </Modal>
    </PageContainer>
  );
}
