/**
 * 仓库档案展开后的库位表：在这里做编辑 / 停用 / 启用 / 删除。
 * 从 Locations.tsx 原样搬出（巨页拆分），逻辑与文案未改。
 */
import { App as AntApp, Button, Empty, Flex, Table, Tag, Tooltip, Typography } from 'antd';
import { api, ApiError } from '../../api';
import type { Location, Warehouse } from '../../types';
import { EmptyCell, LoadError } from '../../ui/Bits';
import { stockKey } from '../../queryKeys';
import { useQuery } from '@tanstack/react-query';
import type { LocRef } from './types';

/** 仓库档案展开后：该仓库的全部库位（含已停用），在这里做编辑 / 停用 / 启用 / 删除 */
export function WarehouseLocations({
  warehouse,
  qtyMap,
  canWrite,
  onEdit,
  onToggle,
  onDelete,
}: {
  warehouse: Warehouse;
  qtyMap: Map<string, number>;
  canWrite: boolean;
  onEdit: (loc: Location) => void;
  onToggle: (loc: Location) => void;
  onDelete: (loc: LocRef) => void;
}) {
  const { message } = AntApp.useApp();

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: stockKey('warehouse-locations', warehouse.id),
    queryFn: () =>
      api
        .get<Location[]>(`/warehouses/${warehouse.id}/locations`)
        .catch((err) => {
          message.error((err as ApiError).message);
          throw err;
        }),
  });

  const rows = data ?? [];

  return (
    <Table<Location>
      rowKey="id"
      size="small"
      loading={isLoading}
      dataSource={rows}
      pagination={false}
      locale={{
        // 展开一行时取数失败，以前显示的是"该仓库还没有库位"—— 那句话会让人以为没建过，
        // 然后去新建重复格子（审查 P1-31）
        emptyText: isError ? (
          <LoadError what="该仓库的库位" error={error} onRetry={() => refetch()} retrying={isLoading} />
        ) : (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该仓库还没有库位" />
        ),
      }}
      columns={[
        { title: '库位编码', dataIndex: 'code', width: 150, render: (v) => <span className="wms-num" style={{ fontWeight: 500 }}>{v}</span> },
        { title: '库位名称', dataIndex: 'name', render: (v) => v || <EmptyCell /> },
        {
          title: '状态',
          dataIndex: 'active',
          width: 90,
          align: 'center',
          render: (v: boolean) => (
            <Tag color={v ? 'success' : 'default'} variant="filled">
              {v ? '启用' : '停用'}
            </Tag>
          ),
        },
        {
          title: '在库机器',
          width: 100,
          align: 'right',
          render: (_, r) => {
            const qty = qtyMap.get(r.id);
            if (qty === undefined) return <EmptyCell />;
            return <span className="wms-num">{qty} 台</span>;
          },
        },
        {
          title: '容量',
          width: 130,
          align: 'right',
          render: (_, r) => {
            const qty = qtyMap.get(r.id);
            if (r.capacity == null) return <Typography.Text type="secondary" style={{ fontSize: 12 }}>无限制</Typography.Text>;
            if (qty === undefined) return <span className="wms-num">限 {r.capacity} 台</span>;
            // 上限可以调低到低于现有台数（让架子自然疏散），所以超员是允许存在的状态，
            // 但必须看得见 —— 悄悄显示"5 台"而不限容，没人知道这架子已经塞不进东西了
            return qty > r.capacity ? (
              <Tooltip title={`已超出上限 ${qty - r.capacity} 台：这些机器不会被赶走，但再也放不进新机器`}>
                <Typography.Text type="danger" className="wms-num" style={{ fontSize: 12 }}>
                  {qty} / {r.capacity} 台
                </Typography.Text>
              </Tooltip>
            ) : (
              <span className="wms-num">
                {qty} / {r.capacity} 台
              </span>
            );
          },
        },
        ...(canWrite
          ? [
              {
                title: '操作',
                width: 190,
                render: (_: unknown, r: Location) => {
                  const qty = qtyMap.get(r.id) ?? 0;
                  return (
                    <Flex gap={4} wrap>
                      <Button type="link" size="small" onClick={() => onEdit(r)}>
                        编辑
                      </Button>
                      <Button type="link" size="small" onClick={() => onToggle(r)}>
                        {r.active ? '停用' : '启用'}
                      </Button>
                      <Tooltip
                        title={
                          r.active && qty > 0
                            ? `库位上还有 ${qty} 台机器，先移走才能删除`
                            : `删除库位 ${r.code}`
                        }
                      >
                        <span>
                          <Button
                            type="link"
                            size="small"
                            danger
                            disabled={r.active && qty > 0}
                            onClick={() => onDelete(r)}
                          >
                            删除
                          </Button>
                        </span>
                      </Tooltip>
                    </Flex>
                  );
                },
              },
            ]
          : []),
      ]}
    />
  );
}
