// 从 History.tsx 原样搬出（巨页拆分）：单据详情抽屉。
import { Card, Drawer, Empty, Flex, Table, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import { INBOUND_TYPES, OUTBOUND_TYPES } from '@shared/constants';
import type { Order } from '../../types';
import { useIsMobile } from '../../hooks/useIsMobile';
import { stockKey } from '../../queryKeys';
import { docRows } from './lib';
import type { DocRow, FlowRow } from './types';


export function OrderDrawer({ row, onClose }: { row: FlowRow; onClose: () => void }) {
  const isIn = row.direction === 'IN';
  const isMobile = useIsMobile();

  const { data, isLoading } = useQuery({
    // orderId 而不是 row.id（后者是"单据 id#序列号"这个行键，服务端查不到）
    queryKey: stockKey('history-order', row.direction, row.orderId),
    queryFn: () => api.get<Order>(`/${isIn ? 'inbound' : 'outbound'}/${row.orderId}`),
  });

  const typeLabel = (isIn ? INBOUND_TYPES : OUTBOUND_TYPES)[data?.type ?? row.type]?.label ?? data?.type ?? row.typeLabel;

  return (
    <Drawer
      open
      onClose={onClose}
      destroyOnHidden
      size={isMobile ? '100%' : 880}
      title={
        <Flex align="center" gap={10} wrap>
          <span>单据详情</span>
          <Typography.Text type="secondary" className="wms-num" style={{ fontWeight: 400 }}>
            {row.orderNo}
          </Typography.Text>
        </Flex>
      }
    >
      {data ? (
        <div className="wms-doc-panel">
          <Table<DocRow>
            rowKey="key"
            size="small"
            pagination={false}
            showHeader={false}
            dataSource={docRows(data, typeLabel)}
            columns={[
              {
                key: 'k1',
                width: 130,
                className: 'wms-kv-label',
                onCell: (r) => ({ colSpan: r.kind === 'section' ? 4 : 1 }),
                render: (_, r) =>
                  r.kind === 'section' ? (
                    <Typography.Text strong style={{ fontSize: 12 }}>
                      {r.text}
                    </Typography.Text>
                  ) : (
                    <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                      {r.k1}
                    </Typography.Text>
                  ),
              },
              { key: 'v1', render: (_, r) => r.v1 },
              {
                key: 'k2',
                width: 130,
                className: 'wms-kv-label',
                onCell: (r) => ({ colSpan: r.kind === 'section' ? 0 : 1 }),
                render: (_, r) => (
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    {r.k2}
                  </Typography.Text>
                ),
              },
              { key: 'v2', onCell: (r) => ({ colSpan: r.kind === 'section' ? 0 : 1 }), render: (_, r) => r.v2 },
            ]}
          />
        </div>
      ) : (
        <Card loading={isLoading} className="wms-card">
          <Empty description={isLoading ? undefined : '单据加载失败，请稍后重试'} />
        </Card>
      )}
    </Drawer>
  );
}
