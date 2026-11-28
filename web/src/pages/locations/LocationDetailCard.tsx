/**
 * 「库位明细」卡片：当前库位上的机器表 + 移动 / 补打 / 编辑 / 删除入口。
 * 从 Locations.tsx 原样搬出（巨页拆分）。
 *
 * 这里刻意把「取数失败」和「库位是空的」分成两条渲染分支，并且把 isError / error /
 * onRetry 三个入参都做成必填：少传一个就会退化成"空态"，而那正是账实差异的来源。
 */
import { Alert, Button, Card, Empty, Flex, Table, Tooltip } from 'antd';
import { DeleteOutlined, EditOutlined, PrinterOutlined, SwapOutlined } from '@ant-design/icons';
import { fmtDate } from '../../api';
import type { ScreenLocation, SerialItem } from '../../types';
import { specLine } from '@shared/spec';
import { EmptyCell, LoadError, Money, SnText } from '../../ui/Bits';
import { LABEL } from '../../label';
import type { LocEditable, LocRef } from './types';

export function LocationDetailCard({
  active,
  rows,
  total,
  loading,
  isError,
  error,
  retrying,
  selected,
  canAdjust,
  canWrite,
  onRetry,
  onSelectedChange,
  onMove,
  onPrint,
  onEdit,
  onDelete,
}: {
  active: ScreenLocation | undefined;
  rows: SerialItem[];
  total: number;
  loading: boolean;
  isError: boolean;
  error: unknown;
  retrying: boolean;
  selected: string[];
  canAdjust: boolean;
  canWrite: boolean;
  onRetry: () => void;
  onSelectedChange: (keys: string[]) => void;
  onMove: () => void;
  onPrint: () => void;
  onEdit: (loc: LocEditable) => void;
  onDelete: (loc: LocRef) => void;
}) {
  return (
    <Card
      className="wms-card"
      title={active ? `库位 ${active.code}` : '库位明细'}
      extra={
        <Flex gap={8} align="center" wrap>
          {canAdjust && (
            <Button
              size="small"
              type="primary"
              icon={<SwapOutlined />}
              disabled={selected.length === 0}
              onClick={onMove}
            >
              移动{selected.length > 0 ? ` ${selected.length} 台` : ''}
            </Button>
          )}
          {/* 补打标签从每行一个图标收成这里的批量入口：勾几台打几张，串行出纸 */}
          <Tooltip title={selected.length ? `按 ${LABEL.widthMm}×${LABEL.heightMm}mm 逐张打印` : '先勾选机器'}>
            <Button
              size="small"
              icon={<PrinterOutlined />}
              disabled={selected.length === 0}
              onClick={onPrint}
            >
              补打标签{selected.length > 0 ? ` ${selected.length} 张` : ''}
            </Button>
          </Tooltip>
          {canWrite && active && (
            <Button size="small" icon={<EditOutlined />} onClick={() => onEdit(active)}>
              编辑
            </Button>
          )}
          {canWrite && active && (
            <Tooltip
              title={
                active.qty > 0
                  ? `库位上还有 ${active.qty} 台机器，先移走才能删除`
                  : `删除库位 ${active.code}`
              }
            >
              <span>
                <Button
                  size="small"
                  danger
                  type="text"
                  icon={<DeleteOutlined />}
                  disabled={active.qty > 0}
                  onClick={() => onDelete(active)}
                >
                  删除
                </Button>
              </span>
            </Tooltip>
          )}
        </Flex>
      }
    >
      {!active ? (
        <Empty description="请先在左侧选择库位" />
      ) : isError ? (
        // 明细没取到 ≠ 库位是空的。这里要是有货却显示"这个库位是空的"，
        // 操作员就会去别处找机器、甚至重扫入库，账实差异是这么造出来的。
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            <LoadError
              error={error}
              onRetry={onRetry}
              retrying={retrying}
              what={`库位 ${active.code} 的机器`}
            />
          }
        />
      ) : rows.length === 0 && !loading ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这个库位是空的" />
      ) : (
        <Table<SerialItem>
          rowKey="id"
          size="middle"
          loading={loading}
          dataSource={rows}
          pagination={false}
          scroll={{ x: 1210, y: 400 }}
          footer={() =>
            total > rows.length ? (
              <Alert
                type="warning"
                showIcon
                title={`这个库位共 ${total} 台，此处只列出前 ${rows.length} 台 —— 完整清单请用「库位查询」（可分页与导出）`}
              />
            ) : null
          }
          rowSelection={{
            selectedRowKeys: selected,
            onChange: (keys) => onSelectedChange(keys as string[]),
          }}
          columns={[
            { title: '序列号', dataIndex: 'sn', width: 150, render: (v) => <SnText value={v} /> },
            { title: '型号', width: 180, ellipsis: true, render: (_, r) => r.product?.name ?? <EmptyCell /> },
            { title: '配置', width: 230, ellipsis: true, render: (_, r) => specLine(r.product) || <EmptyCell /> },
            {
              title: '入库日期',
              dataIndex: 'inboundAt',
              width: 110,
              render: (v) => <span className="wms-num">{fmtDate(v)}</span>,
            },
            { title: '入库价', dataIndex: 'costCents', width: 100, align: 'right', render: (v) => <Money cents={v} /> },
            { title: '入库人', dataIndex: 'handler', width: 100, render: (v: string | null) => v || <EmptyCell /> },
            {
              title: '备注',
              dataIndex: 'remark',
              width: 140,
              ellipsis: { showTitle: false },
              render: (v) =>
                v ? (
                  <Tooltip title={v}>
                    <span>{v}</span>
                  </Tooltip>
                ) : (
                  <EmptyCell />
                ),
            },
          ]}
        />
      )}
    </Card>
  );
}
