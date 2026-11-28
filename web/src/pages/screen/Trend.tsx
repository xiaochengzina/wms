/**
 * 大屏的「近 7 日出入库趋势」——两个迷你卡 + 折线。
 *
 * 从 `../Screen.tsx` 摘出来是巨页拆分的第一步：这一块本来就只依赖入参（points/top/loading/empty）
 * 和自己的 hover/宽度状态，不碰 Screen 的任何业务状态，所以搬动是纯机械的。
 * 回归由 `test:ui` 的内容级断言兜（台数逐个和接口真值核对、失败必须走 LoadError）。
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Card, Empty, Flex, Skeleton, Typography } from 'antd';
import { BRAND, CHART_COLORS } from '../../theme';

// ---------------------------------------------------------------- 近 7 日出入库折线图

/** 取色跟下方「最近出入库」表格的 Tag 语义一致：入库=绿(success)，出库=金(warning) */
export const TREND_IN = CHART_COLORS[2];
export const TREND_OUT = CHART_COLORS[3];

const WEEK_LABEL = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** y 轴刻度上限取整到 1/2/5 × 10^n，避免出现 13.7 这种刻度 */
export function niceCeil(v: number) {
  if (v <= 1) return 1;
  const base = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (v <= m * base) return m * base;
  return 10 * base;
}

/** day 是服务器本机时区的 YYYY-MM-DD，补上零点按本地解释，避免被当 UTC 少算 8 小时 */
export function dayLabel(day: string) {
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
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      if (e) setBoxW(e.contentRect.width);
    });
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
  // 不带初值的 reduce：上面已经 `if (!n) return null`，数组非空时返回值一定是元素，
  // 比"取下标再判空"少一个永远走不到的分支
  const peak = points.reduce((best, d) => (d.qty > best.qty ? d : best));
  /** hover 存的是下标，渲染时换成元素本身 */
  const hovered = hover === null ? undefined : points[hover];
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
        {hover === null || !hovered
          ? `日均 ${avg} 台 · 峰值 ${peak.qty} 台（${dayLabel(peak.day).label}）${
              zeroDays > 0 ? ` · ${zeroDays} 天为 0` : ''
            }`
          : `${dayLabel(hovered.day).label}（${dayLabel(hovered.day).md}）· ${hovered.qty} 台 / ${hovered.orders} 单`}
      </Typography.Text>
    </div>
  );
}



/** 趋势卡外壳：与「库位分布」「在库机型 TOP」同一种「着色图标 + 标题 + 右侧次要文字」的卡片头 */
export function TrendCard({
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
