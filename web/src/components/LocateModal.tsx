/**
 * 定位结果弹窗：命中就给一个能隔着两米看见的库位号。
 *
 * 原来只属于库存大屏（`pages/screen/ScreenModals.tsx` 里的一块）。搬到 components/ 是因为
 * 「收货入库」的退货入库现在也要用它：退回来的机器放进了哪一格，操作员要当场看见。
 * 整块搬过来，JSX 与文案一字未改 —— 两处要的是同一块东西，不该各写一份。
 */
import { Flex, Modal, Typography, theme } from 'antd';
import { CloseCircleFilled } from '@ant-design/icons';
import { fmtDate } from '../api';
import { BRAND } from '../theme';
import { SnText } from '../ui/Bits';
import type { SerialItem } from '../types';

export default function LocateModal({
  hit,
  miss,
  onClose,
}: {
  hit: SerialItem | null;
  miss: string | null;
  onClose: () => void;
}) {
  const { token } = theme.useToken();
  return (
    <Modal open={!!hit || !!miss} footer={null} width={520} centered onCancel={onClose}>
      {hit ? (
        <Flex vertical align="center" style={{ padding: '18px 0 10px', textAlign: 'center' }}>
          <Typography.Text type="secondary" style={{ letterSpacing: 4 }}>
            这台机器在库位
          </Typography.Text>
          <div
            className="wms-num"
            style={{
              fontSize: 72,
              fontWeight: 800,
              lineHeight: 1.15,
              letterSpacing: 4,
              background: `linear-gradient(135deg, ${BRAND.primary}, ${BRAND.primaryBright})`,
              WebkitBackgroundClip: 'text',
              WebkitTextFillColor: 'transparent',
            }}
          >
            {hit.location?.code ?? '未归位'}
          </div>
          {hit.location?.name && (
            <Typography.Text type="secondary">{hit.location.name}</Typography.Text>
          )}
          <div style={{ marginTop: 18, fontSize: 14 }}>
            {hit.product?.name}
            <span style={{ margin: '0 10px', color: BRAND.divider }}>|</span>
            <SnText value={hit.sn} />
          </div>
          <Typography.Text type="secondary" style={{ marginTop: 6, fontSize: 12 }}>
            {hit.warehouse?.name} · 入库 {fmtDate(hit.inboundAt)}
          </Typography.Text>
        </Flex>
      ) : (
        <Flex vertical align="center" style={{ padding: '24px 0 16px', textAlign: 'center' }}>
          <CloseCircleFilled style={{ fontSize: 44, color: token.colorError }} />
          <Typography.Title level={4} style={{ margin: '12px 0 4px' }}>
            未找到
          </Typography.Title>
          <Typography.Text>{miss}</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12, marginTop: 8 }}>
            可能已出库，或者序列号输错了
          </Typography.Text>
        </Flex>
      )}
    </Modal>
  );
}
