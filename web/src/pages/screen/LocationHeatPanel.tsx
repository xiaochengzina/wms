/**
 * 大屏中部左卡：库位分布热力块。
 *
 * 从 `pages/Screen.tsx` 整块摘出来，**逐字搬**：样式、色值、动效、文案都没改。
 * 摘出来是为了让"库位热力面板"这件事有两个可比对的具名实现 ——
 * 这里（大屏：按仓库分组 + 只到台数）与 `pages/locations/LocationTiles.tsx`（库位管理：可选中 + 下面跟明细卡）。
 * 两者是不是该合成一份，要拿这两个组件对比着判，不该在 805 行的页面里隔空判。
 *
 * 注意卡里的 `rgba(0,0,0,0.65)` 与阴影色是原页面就写死的，本次没动 ——
 * 把色值改造混进"搬运"里，diff 就没法逐行核对是否纯搬运了（见 docs/审查标准.md 的拆分纪律）。
 */
import { AppstoreOutlined } from '@ant-design/icons';
import { Card, Empty, Flex, Skeleton, Tag, Tooltip, Typography } from 'antd';
import { BRAND } from '../../theme';
import { useIsMobile } from '../../hooks/useIsMobile';
import type { ScreenData } from '../../types';
import { HEAT_LEGEND, heatColor } from '../../utils';

type HeatAll = { min: number; max: number };
type LocGroup = { id: string; name: string; items: ScreenData['locations'] };

interface Props {
  /** 按仓库分好组的库位 */
  groups: LocGroup[];
  /** 整屏统一的取色区间，切仓库不会让颜色整体变浅 */
  heatAll: HeatAll;
  /** 大屏 totals；undefined = 还没取到数据，出骨架屏 */
  totals: ScreenData['totals'] | undefined;
  onSelect: (loc: ScreenData['locations'][number]) => void;
  /** 与右卡等高，见 Screen.tsx 的 PANEL_H */
  panelHeight: number;
}

export default function LocationHeatPanel({ groups, heatAll, totals, onSelect, panelHeight }: Props) {
  // 窄屏上卡片头只有 ~180px 给右侧那一串：完整那句「未归位 201 台 · 请入库时指定库位」
  // 会把标签自己撑成两行。手机端留数字，那句指路的话在入库页与库位页都还有
  const isMobile = useIsMobile();
  return (
    <Card
      className="wms-card"
      style={{ height: panelHeight, display: 'flex', flexDirection: 'column' }}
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
              未归位 {totals?.unassigned} 台{isMobile ? '' : ' · 请入库时指定库位'}
            </Tag>
          )}
          {/* 色阶图例 + 实际区间：光说"越深越多"看不出这批库位到底差在哪。
              两组各自 `nowrap`：窄屏上卡片头只剩 ~165px 给这里，不断开的话
              "69~367 台/库位" 会被拆成"69~367 / 台/库位"两截（2026-12-21 手机端就是这个样子）。
              换行只发生在"色阶"与"区间"之间。 */}
          <Flex align="center" gap={5} wrap={false}>
            <Flex align="center" gap={5} wrap={false}>
              <Typography.Text type="secondary" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                少
              </Typography.Text>
              {HEAT_LEGEND.map((c) => (
                <span
                  key={c.bg}
                  style={{ width: 18, height: 12, borderRadius: 3, background: c.bg, border: `1px solid ${c.border}`, flex: '0 0 auto' }}
                />
              ))}
              <Typography.Text type="secondary" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                多
              </Typography.Text>
            </Flex>
            <Typography.Text type="secondary" className="wms-num" style={{ fontSize: 12, marginLeft: 4, whiteSpace: 'nowrap' }}>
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
      ) : groups.length === 0 ? (
        <Empty description="还没有仓库和库位，先去「库位管理」创建" />
      ) : (
        groups.map((g) => (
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
                      onClick={() => onSelect(l)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelect(l);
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
  );
}
