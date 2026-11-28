/**
 * 批量移位弹窗（勾选若干台 → 选目标库位）。从 Locations.tsx 原样搬出（巨页拆分）。
 * `targetId` 仍留在父组件：移动成功后要把它清掉（原来就是这么做的），搬进来反而多一条复位链。
 */
import { Flex, Modal, Select, Typography } from 'antd';
import type { ScreenLocation } from '../../types';

export function MoveModal({
  open,
  count,
  fromCode,
  locations,
  excludeId,
  targetId,
  pending,
  onTargetChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  count: number;
  fromCode: string | undefined;
  locations: ScreenLocation[];
  excludeId: string | undefined;
  targetId: string | undefined;
  pending: boolean;
  onTargetChange: (id: string | undefined) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <Modal
      title={`移动 ${count} 台机器`}
      open={open}
      onCancel={onClose}
      onOk={onSubmit}
      confirmLoading={pending}
      okText="确定移动"
      cancelText="取消"
      destroyOnHidden
    >
      <Flex gap={8} align="center" style={{ marginBottom: 12 }}>
        <Typography.Text type="secondary">从</Typography.Text>
        <Typography.Text strong>{fromCode}</Typography.Text>
        <Typography.Text type="secondary">移到</Typography.Text>
      </Flex>
      <Select
        style={{ width: '100%' }}
        placeholder="选择目标库位"
        value={targetId}
        onChange={onTargetChange}
        options={locations
          .filter((l) => l.id !== excludeId)
          .map((l) => ({ value: l.id, label: `${l.code}　${l.name}（现有 ${l.qty} 台）` }))}
      />
      <Typography.Text type="secondary" style={{ display: 'block', marginTop: 12, fontSize: 12 }}>
        只改库位归属，不影响库存数量，也不需要重新入库；跨仓请走出库里的「调拨」。
      </Typography.Text>
    </Modal>
  );
}
