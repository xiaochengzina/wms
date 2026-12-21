/**
 * Tab「仓库与库位档案」：仓库的新建 / 编辑 / 停用，展开一行管理该仓库全部库位（含已停用）。
 * 从 Locations.tsx 原样搬出（巨页拆分）—— 这一支管的是"仓库"这个资料，
 * 和 Tab「库位总览」的"机器放在哪"是两件事，所以分成两个文件。
 */
import { Button, Card, Empty, Flex, Table, Tag, Typography } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import type { Location, Warehouse } from '../../types';
import { EmptyCell, LoadError } from '../../ui/Bits';
import { WarehouseLocations } from './WarehouseLocations';
import type { LocRef } from './types';

export function LedgerTab({
  warehouses,
  loading,
  isError,
  error,
  onRetry,
  qtyMap,
  expandedId,
  canWrite,
  onExpand,
  onCreate,
  onEdit,
  onToggle,
  onEditLocation,
  onToggleLocation,
  onDeleteLocation,
}: {
  warehouses: Warehouse[];
  loading: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  qtyMap: Map<string, number>;
  expandedId: string | undefined;
  canWrite: boolean;
  onExpand: (id: string | undefined) => void;
  onCreate: () => void;
  onEdit: (w: Warehouse) => void;
  onToggle: (w: Warehouse) => void;
  onEditLocation: (loc: Location) => void;
  onToggleLocation: (loc: Location) => void;
  onDeleteLocation: (loc: LocRef) => void;
}) {
  return (
    <Card
      className="wms-card"
      title={
        <Flex align="baseline" gap={10} wrap>
          <span>仓库档案</span>
          <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
            展开一行即可管理该仓库的全部库位（含已停用）
          </Typography.Text>
        </Flex>
      }
      extra={
        canWrite && (
          <Button type="primary" icon={<PlusOutlined />} onClick={onCreate}>
            新建仓库
          </Button>
        )
      }
      styles={{ body: { padding: 0 } }}
    >
      <Table<Warehouse>
        rowKey="id"
        size="middle"
        loading={loading}
        dataSource={warehouses}
        pagination={false}
        scroll={{ x: 920 }}
        expandable={{
          expandedRowKeys: expandedId ? [expandedId] : [],
          onExpand: (expanded, record) => onExpand(expanded ? record.id : undefined),
          expandedRowRender: (w) => (
            <WarehouseLocations
              warehouse={w}
              qtyMap={qtyMap}
              canWrite={canWrite}
              onEdit={onEditLocation}
              onToggle={onToggleLocation}
              onDelete={onDeleteLocation}
            />
          ),
        }}
        locale={{
        // 取数失败时这句"还没有仓库"会诱导人去新建同名仓库（审查 P1-31）
        emptyText: isError ? (
          <LoadError what="仓库列表" error={error} onRetry={onRetry} retrying={loading} />
        ) : (
          <Empty description="还没有仓库，先点右上角「新建仓库」" />
        ),
      }}
        columns={[
          { title: '仓库编码', dataIndex: 'code', width: 120, render: (v) => <span className="wms-num">{v}</span> },
          { title: '仓库名称', dataIndex: 'name', width: 180 },
          {
            title: '地址',
            dataIndex: 'address',
            ellipsis: true,
            render: (v) => v || <EmptyCell />,
          },
          { title: '负责人', dataIndex: 'manager', width: 110, render: (v) => v || <EmptyCell /> },
          {
            title: '库位数',
            dataIndex: 'locationCount',
            width: 90,
            align: 'right',
            render: (v) => <span className="wms-num">{v ?? 0}</span>,
          },
          {
            title: '机器数',
            dataIndex: 'serialCount',
            width: 90,
            align: 'right',
            render: (v) => <span className="wms-num">{v ?? 0}</span>,
          },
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
          ...(canWrite
            ? [
                {
                  title: '操作',
                  width: 140,
                  render: (_: unknown, w: Warehouse) => (
                    <Flex gap={4}>
                      <Button type="link" size="small" onClick={() => onEdit(w)}>
                        编辑
                      </Button>
                      <Button
                        type="link"
                        size="small"
                        danger={!w.active ? undefined : true}
                        onClick={() => onToggle(w)}
                      >
                        {w.active ? '停用' : '启用'}
                      </Button>
                    </Flex>
                  ),
                },
              ]
            : []),
        ]}
      />
    </Card>
  );
}
