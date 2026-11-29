/**
 * 大屏的库位明细弹窗（点库位格子弹出的那张表）。
 *
 * 明细表那个"取数失败"分支必须和"这个库位是空的"分开写，理由在里面的注释里 ——
 * 别把它当重复代码合并掉。
 *
 * 另一个大屏弹窗「扫码定位结果」已搬到 `components/LocateModal.tsx`（2026-11-29）：
 * 退货入库完成后也要用它，两处要的是同一块东西。
 */
import { Alert, Empty, Flex, Modal, Table, Typography } from 'antd';
import { fmtDate } from '../../api';
import { specLine } from '@shared/spec';
import { BRAND } from '../../theme';
import { EmptyCell, LoadError, SnText } from '../../ui/Bits';
import type { SerialItem } from '../../types';
import type { ActiveLoc } from './useScreenState';

/** 库位明细：只列前 N 台时上面那条 Alert 不能省，否则"这个库位有 4 台"会被读成"就这 4 台" */
export function LocationSerialsModal({
  activeLoc,
  rows,
  total,
  loading,
  isError,
  error,
  fetching,
  onRetry,
  onClose,
}: {
  activeLoc: ActiveLoc | null;
  rows: SerialItem[];
  total: number;
  loading: boolean;
  isError: boolean;
  error: unknown;
  fetching: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open={!!activeLoc}
      onCancel={onClose}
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
      {total > rows.length && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          title={`这个库位共 ${total} 台，此处只列出前 ${rows.length} 台`}
          description="到「库位管理」或「库位查询」看完整清单（那边可以分页与导出）。"
        />
      )}
      <Table
        size="middle"
        rowKey="id"
        loading={loading}
        pagination={false}
        dataSource={rows}
        locale={{
          // 这个分支必须分开写：取数失败时 dataSource 也是空数组，
          // 沿用"这个库位目前是空的"就等于对着网络抖动宣告"这里的货不见了"。
          // 大屏是仓管核对库存的第一屏，这句话误导的代价比报错大得多。
          emptyText: isError ? (
            <LoadError
              error={error}
              onRetry={onRetry}
              retrying={fetching}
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
  );
}
