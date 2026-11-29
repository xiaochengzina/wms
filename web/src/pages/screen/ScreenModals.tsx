/**
 * 大屏的两个弹窗（从 `Screen.tsx` 原样搬出，JSX 与文案一字未改）：
 * 扫码定位的结果（命中给库位大字、未命中给原因）与点库位格子的明细表。
 *
 * 明细表那个"取数失败"分支必须和"这个库位是空的"分开写，理由在里面的注释里 ——
 * 别把它当重复代码合并掉。
 */
import { Alert, Empty, Flex, Modal, Table, Typography, theme } from 'antd';
import { CloseCircleFilled } from '@ant-design/icons';
import { fmtDate } from '../../api';
import { specLine } from '@shared/spec';
import { BRAND } from '../../theme';
import { EmptyCell, LoadError, SnText } from '../../ui/Bits';
import type { SerialItem } from '../../types';
import type { ActiveLoc } from './useScreenState';

/** 定位结果：命中就给一个能隔着两米看见的库位号 */
export function LocateModal({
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
