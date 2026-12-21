/**
 * 大屏第一行的两张卡（从 `Screen.tsx` 原样搬出，JSX 与文案一字未改）：
 * 左边扫码定位的渐变大块 + 右边「今日出入库」。
 *
 * 放在一个文件里是因为它们本来就是同一 `Row` 的左右两格（lg=15 / lg=9），
 * 高度靠 `height: 100%` 对齐 —— 分成两个文件后改一次间距要在两处试。
 */
import {
  Card,
  Flex,
  Input,
  Skeleton,
  Tooltip,
  Typography,
} from 'antd';
import {
  ExportOutlined,
  ImportOutlined,
  RightOutlined,
  ScanOutlined,
} from '@ant-design/icons';
import { BRAND } from '../../theme';
import type { ScreenData } from '../../types';
import { TREND_IN, TREND_OUT } from './Trend';

/** 扫码定位那一块：新仓管的第一屏，三步引导挂在电视上也能当操作提示 */
export function ScanHero({
  keyword,
  locating,
  onKeywordChange,
  onLocate,
}: {
  keyword: string;
  locating: boolean;
  onKeywordChange: (v: string) => void;
  onLocate: (raw?: string) => void;
}) {
  return (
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
          <Input.Search autoComplete="off"
            size="large"
            allowClear
            autoFocus
            value={keyword}
            onChange={(e) => onKeywordChange(e.target.value)}
            onSearch={onLocate}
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
  );
}

/** 今日出入库：数字要跟当天走（取 todayPoint），近 7 日合计才是 trendSum */
export function TodayInOutCard({
  totals,
  todayPoint,
  todayMissing,
  trendSum,
}: {
  totals: ScreenData['totals'] | undefined;
  todayPoint: ScreenData['trend'][number] | null;
  todayMissing: boolean;
  trendSum: { in: number; out: number };
}) {
  return (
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
                {/* 找不到今天那一格时不能显示 0 —— 那是一个看起来完全正常的假数字 */}
                {todayMissing ? (
                  <Tooltip title="趋势里没有今天这一格（多半是浏览器与服务器不在同一个日历天），近 7 日合计仍按服务端算">
                    <span>—</span>
                  </Tooltip>
                ) : (
                  s.qty ?? 0
                )}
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
  );
}
