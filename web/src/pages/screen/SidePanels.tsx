/**
 * 大屏的两块列表（从 `Screen.tsx` 原样搬出，JSX 与文案一字未改）：
 * 「在库机型 TOP」与底部通栏「最近出入库」。
 *
 * `PANEL_H` 由外面传进来而不是这里写死：中部两卡必须等高，那个数字的来历见 `Screen.tsx`。
 */
import { useNavigate } from 'react-router-dom';
import { ArrowRightOutlined, DesktopOutlined, LaptopOutlined } from '@ant-design/icons';
import { Card, Empty, Flex, Skeleton, Table, Tag, Typography } from 'antd';
import { fmtDateTime } from '../../api';
import { specLine } from '@shared/spec';
import { BRAND } from '../../theme';
import { EmptyCell, LoadError, Money, SnText } from '../../ui/Bits';
import type { LedgerRow, ScreenData } from '../../types';

/** 在库机型 TOP：每行可点，跳机型统计 */
export function ModelsPanel({
  models,
  modelsTotal,
  maxModel,
  totals,
  loading,
  panelHeight,
}: {
  models: ScreenData['models'];
  modelsTotal: number;
  maxModel: number;
  totals: ScreenData['totals'] | undefined;
  loading: boolean;
  panelHeight: number;
}) {
  const navigate = useNavigate();
  return (
    <Card
      className="wms-card"
      style={{ height: panelHeight, display: 'flex', flexDirection: 'column' }}
      title={
        <Flex align="center" gap={8}>
          <LaptopOutlined style={{ color: BRAND.primary }} />
          在库机型 TOP
        </Flex>
      }
      extra={
        <Typography.Link onClick={() => navigate('/models')}>
          查看全部 <ArrowRightOutlined style={{ fontSize: 11 }} />
        </Typography.Link>
      }
      styles={{
        header: { flex: 'none' },
        body: { flex: 1, minHeight: 0, overflowY: 'auto' },
      }}
    >
      {loading ? (
        <Skeleton active paragraph={{ rows: 6 }} />
      ) : models.length === 0 ? (
        <Empty description="暂无在库机器" />
      ) : (
        <Flex vertical gap={14}>
          {models.map((p) => {
            const pct = Math.round((p.qty / maxModel) * 100);
            return (
              <div
                key={`${p.name}|${p.cpu}|${p.gpu}`}
                role="button"
                // 可访问名必须自己说清楚。不写的话读屏里只有一串黏在一起的文本
                // （`ThinkPad X1 Carbon Gen 12` + 台数 `4` = "…Gen 124"），
                // 走查台账也照这串黏文本命名它 —— 台数一变键名就变，基线跟着数据漂
                aria-label={`机型 ${p.name} · 在库 ${p.qty} 台`}
                onClick={() => navigate('/models')}
                style={{ cursor: 'pointer', textAlign: 'left' }}
              >
                <Flex justify="space-between" gap={8} style={{ fontSize: 13 }}>
                  <Typography.Text ellipsis style={{ maxWidth: '75%' }} strong>
                    {p.name}
                  </Typography.Text>
                  <span className="wms-num" style={{ color: BRAND.primary, fontWeight: 600 }}>
                    {p.qty}
                  </span>
                </Flex>
                <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis>
                  {specLine(p)}
                </Typography.Text>
                <div style={{ height: 6, background: BRAND.trackBg, borderRadius: 999, marginTop: 6 }}>
                  <div
                    style={{
                      width: `${pct}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: `linear-gradient(90deg, ${BRAND.primary}, ${BRAND.primaryLight})`,
                      transition: 'width .4s ease',
                    }}
                  />
                </div>
              </div>
            );
          })}
          {modelsTotal > models.length && (
            <Typography.Text type="secondary" style={{ fontSize: 12, textAlign: 'center' }}>
              还有 {modelsTotal - models.length} 种配置 · 点「查看全部」
            </Typography.Text>
          )}
          <Flex justify="space-between" style={{ borderTop: '1px dashed ' + BRAND.hairline, paddingTop: 12 }}>
            <Typography.Text type="secondary">在库成本合计</Typography.Text>
            <Money cents={totals?.valueCents} />
          </Flex>
        </Flex>
      )}
    </Card>
  );
}

/** 最近出入库（通栏，宽度够放配置列） */
export function LedgerRecentCard({
  rows,
  loading,
  loadError,
  onRetry,
}: {
  rows: LedgerRow[];
  loading: boolean;
  loadError: unknown;
  onRetry: () => void;
}) {
  const navigate = useNavigate();
  return (
    <Card
      className="wms-card"
      style={{ marginTop: 16 }}
      title={
        <Flex align="center" gap={8}>
          <DesktopOutlined style={{ color: BRAND.primary }} />
          最近出入库
        </Flex>
      }
      styles={{ body: { padding: 0 } }}
      extra={
        <Typography.Link onClick={() => navigate('/history')}>
          全部记录 <ArrowRightOutlined style={{ fontSize: 11 }} />
        </Typography.Link>
      }
    >
      <Table
        size="middle"
        rowKey="id"
        pagination={false}
        scroll={{ x: 1180 }}
        loading={loading}
        dataSource={rows}
        locale={{
          // 大屏是"看一眼就走"的界面，失败必须说"没取到"而不是"暂无"，
          // 否则值班的人会以为今天真的没有任何出入库（审查 P1-31）
          emptyText: loadError ? (
            <LoadError what="最近流水" error={loadError} onRetry={onRetry} retrying={loading} />
          ) : (
            <Empty description="暂无流水记录" />
          ),
        }}
        columns={[
          { title: '时间', dataIndex: 'occurredAt', width: 180, render: (v) => <span className="wms-num">{fmtDateTime(v)}</span> },
          {
            title: '方向',
            dataIndex: 'direction',
            width: 76,
            align: 'center',
            render: (v: string) => (v === 'IN' ? <Tag color="success">入库</Tag> : <Tag color="warning">出库</Tag>),
          },
          { title: '商品', width: 220, render: (_, r) => r.product?.name ?? <EmptyCell />, ellipsis: true },
          {
            title: '配置',
            width: 300,
            ellipsis: true,
            render: (_, r) => specLine(r.product) || <EmptyCell />,
          },
          { title: '序列号', width: 170, render: (_, r) => <SnText value={r.serial?.sn} /> },
          { title: '数量', dataIndex: 'qty', width: 64, align: 'right', render: (v: number) => <span className="wms-num">{v}</span> },
          { title: '单号', dataIndex: 'bizNo', width: 170, render: (v) => <span className="wms-sn">{v}</span> },
        ]}
      />
    </Card>
  );
}
