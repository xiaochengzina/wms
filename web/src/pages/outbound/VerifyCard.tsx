/**
 * ② 核对机器那张卡（从 `Outbound.tsx` 原样搬出，列宽、文案、提示条的分支条件一字未改）。
 *
 * 提示条与表格共用这张卡：`hasNotices` 为假时不给上内边距，让表格通栏 —— 这个判断
 * 依赖状态层算出来的六个信号，别在这里重新推导一遍。
 */
import { Alert, Card, Empty, Flex, Table, Tag, Typography } from 'antd';
import { specLine } from '@shared/spec';
import type { ResolvedSn } from '../../hooks/useSnResolve';
import { EmptyCell, ResolveErrorAlert, SerialStatusTag, SnText } from '../../ui/Bits';
import ScanRejectHint from '../../ui/ScanRejectHint';
import { MAX_RESOLVE } from './types';

export default function VerifyCard({
  itemCount,
  snsCount,
  tooMany,
  rejected,
  showWaiting,
  hasNotices,
  problemCount,
  problemLines,
  mixedWarehouse,
  warehouseNames,
  resolveIsError,
  resolveError,
  resolveRetrying,
  resolvePending,
  onRetry,
  items,
}: {
  itemCount: number;
  snsCount: number;
  tooMany: boolean;
  /** 扫进来却取不出序列号的段（相机那条通道已经在弹窗里说过，这里是扫码枪那条） */
  rejected: string[];
  showWaiting: boolean;
  hasNotices: boolean;
  problemCount: number;
  problemLines: string[];
  mixedWarehouse: boolean;
  warehouseNames: string[];
  resolveIsError: boolean;
  resolveError: unknown;
  resolveRetrying: boolean;
  resolvePending: boolean;
  onRetry: () => void;
  items: ResolvedSn[];
}) {
  return (
    <Card
      className="wms-card"
      style={{ marginTop: 16 }}
      title="② 核对机器"
      styles={{
        body: itemCount
          ? { padding: 0 }
          : { padding: 32, minHeight: 260, display: 'flex', flexDirection: 'column', justifyContent: 'center' },
      }}
    >
      <Flex vertical gap={12} style={itemCount && hasNotices ? { padding: '12px 16px 8px' } : undefined}>
        {snsCount === 0 && (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="等待扫描…把光标放在上方输入框逐台扫码即可" />
        )}

        <ScanRejectHint rejected={rejected} />

        {tooMany && (
          <Alert
            type="warning"
            showIcon
            title={`一次最多核对 ${MAX_RESOLVE} 台，现在是 ${snsCount} 台`}
            description="请分批出库：把其中一部分提交后，再扫剩下的。"
          />
        )}

        {showWaiting && (
          <Typography.Text type="secondary" style={{ textAlign: 'center' }}>
            识别中…
          </Typography.Text>
        )}

        {!tooMany && resolveIsError && (
          <ResolveErrorAlert error={resolveError} retrying={resolveRetrying} onRetry={onRetry} />
        )}

        {!tooMany && problemLines.length > 0 && (
          <Alert
            type="error"
            showIcon
            title={`有 ${problemCount} 台不能出库`}
            description={
              <Flex vertical gap={2}>
                {problemLines.slice(0, 20).map((line) => (
                  <Typography.Text key={line} style={{ fontSize: 12 }}>
                    {line}
                  </Typography.Text>
                ))}
                {problemLines.length > 20 && (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    另有 {problemLines.length - 20} 台同上，请分批核对。
                  </Typography.Text>
                )}
              </Flex>
            }
          />
        )}

        {mixedWarehouse && (
          <Alert
            type="warning"
            showIcon
            title="所扫机器分布在多个仓库"
            description={`当前涉及：${warehouseNames.join('、') || '多个仓库'}。一张出库单只能出同一个仓库的货，请分开扫描。`}
          />
        )}
      </Flex>

      {itemCount > 0 && (
        <Table<ResolvedSn>
          rowKey="sn"
          size="middle"
          loading={resolvePending || resolveRetrying}
          dataSource={items}
          pagination={false}
          scroll={{ x: 950 }}
          columns={[
            { title: '序列号', width: 180, fixed: 'left', render: (_, r) => <SnText value={r.sn} /> },
            {
              title: '型号',
              width: 220,
              ellipsis: true,
              render: (_, r) =>
                r.found ? (
                  r.product?.name ?? <EmptyCell />
                ) : (
                  <Typography.Text type="danger">系统中不存在</Typography.Text>
                ),
            },
            // 扫错机器最容易在配置上露馅（同型号不同 CPU/显卡），所以紧跟型号
            { title: '配置', width: 220, ellipsis: true, render: (_, r) => (r.found ? specLine(r.product) || <EmptyCell /> : <EmptyCell />) },
            {
              title: '库位',
              width: 110,
              render: (_, r) =>
                r.found ? (
                  r.location ? (
                    <Tag color="blue" variant="filled" className="wms-num">
                      {r.location.code}
                    </Tag>
                  ) : (
                    <Tag variant="filled">未归位</Tag>
                  )
                ) : (
                  <EmptyCell />
                ),
            },
            {
              title: '状态',
              width: 100,
              align: 'center',
              render: (_, r) => (r.found ? <SerialStatusTag status={r.status} /> : <Tag color="error">不存在</Tag>),
            },
            {
              title: '仓库',
              width: 120,
              render: (_, r) => (r.found ? r.warehouse?.name ?? <EmptyCell /> : <EmptyCell />),
            },
          ]}
        />
      )}
    </Card>
  );
}
