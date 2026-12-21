/**
 * 「库位分布」卡片：热力块 + 图例 + 最满/最空摘要。从 Locations.tsx 原样搬出（巨页拆分）。
 * 色阶、最值都是 `locations` 的纯派生，所以跟着卡片一起搬进来，不在父组件里另算一份。
 */
import { Button, Card, Empty, Flex, Typography, theme } from 'antd';
import { LoadError } from '../../ui/Bits';
import { PlusOutlined } from '@ant-design/icons';
import type { ScreenLocation } from '../../types';
import { BRAND } from '../../theme';
import { heatColor, heatRange, HEAT_LEGEND } from '../../utils';

export function LocationTiles({
  locations,
  activeId,
  totalQty,
  loading,
  canWrite,
  isError,
  error,
  onRetry,
  onSelect,
  onCreate,
}: {
  locations: ScreenLocation[];
  activeId: string | undefined;
  totalQty: number;
  loading: boolean;
  canWrite: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
}) {
  const { token } = theme.useToken();
  const heatAll = heatRange(locations.map((l) => l.qty));
  const maxLoc = locations.length ? locations.reduce((a, b) => (b.qty > a.qty ? b : a)) : undefined;
  const minLoc = locations.length ? locations.reduce((a, b) => (b.qty < a.qty ? b : a)) : undefined;

  return (
    <Card className="wms-card" title="库位分布" style={{ height: '100%' }}>
      {isError ? (
        // 取数失败**不能说"这个仓库还没有库位"**，更不能顺手给一颗「新增库位」：
        // 那句话会让操作员以为库位丢了，然后建出重复格子（审查 P1-31 里后果最重的一处）
        <LoadError what="库位列表" error={error} onRetry={onRetry} retrying={loading} />
      ) : locations.length === 0 ? (
        <Empty description={loading ? '加载中…' : '这个仓库还没有库位'}>
          {canWrite && !loading && (
            <Button type="primary" icon={<PlusOutlined />} onClick={onCreate}>
              新增库位
            </Button>
          )}
        </Empty>
      ) : (
        <Flex gap={8} wrap>
          {locations.map((l) => {
            const st = heatColor(l.qty, heatAll);
            const isActive = l.id === activeId;
            return (
              <div
                key={l.id}
                role="button"
                tabIndex={0}
                aria-label={`库位 ${l.code} ${l.name}，${l.qty} 台`}
                onClick={() => onSelect(l.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(l.id);
                  }
                }}
                style={{
                  background: st.bg,
                  border: `1px solid ${st.border}`,
                  color: st.text,
                  width: 116,
                  borderRadius: token.borderRadius,
                  padding: '8px 12px',
                  cursor: 'pointer',
                  outline: isActive ? `2px solid ${BRAND.primary}` : 'none',
                  outlineOffset: 1,
                }}
              >
                <div style={{ fontSize: 12 }}>{l.code}</div>
                <div className="wms-num" style={{ fontSize: 20, fontWeight: 700, lineHeight: 1.2 }}>
                  {l.qty}
                  <span style={{ fontSize: 11, fontWeight: 400, marginLeft: 2 }}>台</span>
                </div>
              </div>
            );
          })}
          <Flex align="center" gap={8} wrap style={{ width: '100%', marginTop: 4 }}>
            <Flex align="center" gap={4}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                少
              </Typography.Text>
              {HEAT_LEGEND.map((c) => (
                <span
                  key={c.bg}
                  style={{ width: 16, height: 11, borderRadius: 3, background: c.bg, border: `1px solid ${c.border}` }}
                />
              ))}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                多
              </Typography.Text>
            </Flex>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              点库位查看机器
            </Typography.Text>
          </Flex>
          {maxLoc && minLoc && locations.length > 1 && (
            <Flex
              vertical
              gap={2}
              style={{ width: '100%', paddingTop: 14, marginTop: 6, borderTop: `1px solid ${token.colorBorderSecondary}` }}
            >
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                最满 <b className="wms-num">{maxLoc.code}</b> {maxLoc.qty} 台 · 最空{' '}
                <b className="wms-num">{minLoc.code}</b> {minLoc.qty} 台 · 平均每库位{' '}
                <b className="wms-num">{Math.round(totalQty / locations.length)}</b> 台
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                库位之间相差 <b className="wms-num">{maxLoc.qty - minLoc.qty}</b> 台
              </Typography.Text>
            </Flex>
          )}
        </Flex>
      )}
    </Card>
  );
}
