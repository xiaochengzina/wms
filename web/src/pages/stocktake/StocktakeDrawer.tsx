/**
 * 盘点详情抽屉（从 `Stocktake.tsx` 原样搬出，差异提示、四张统计卡、扫码框、
 * 明细分段与表格的列宽文案一字未改）。
 *
 * `resultTag`（结果列的三种标签）是渲染，所以跟着这块走，没留在状态层。
 */
import { Alert, Button, Card, Col, Drawer, Empty, Flex, Input, Row, Segmented, Table, Tag, Typography, theme } from 'antd';
import { CameraOutlined, CheckCircleOutlined, ScanOutlined } from '@ant-design/icons';
import { fmtDateTime } from '../../api';
import { specLine } from '@shared/spec';
import { localPagination } from '../../ui/pagination';
import { EmptyCell, SnText, StatCard } from '../../ui/Bits';
import ScanRejectHint from '../../ui/ScanRejectHint';
import { SCAN_LIMIT, takeStatusMeta, type ItemFilter, type StocktakeItem } from './types';
import type { StocktakeState } from './useStocktakeState';

function resultTag(i: StocktakeItem) {
  if (!i.expected) return <Tag color="orange">多出来</Tag>;
  if (i.scannedAt) return <Tag color="green">已盘到</Tag>;
  return <Tag color="red">未盘到</Tag>;
}

export default function StocktakeDrawer({ s }: { s: StocktakeState }) {
  const { token } = theme.useToken();
  const st = s.st;
  return (
    <Drawer
      title={
        <Flex align="center" gap={10} wrap>
          <span>{st ? `盘点 ${st.code}` : '盘点详情'}</span>
          {st && <Tag color={takeStatusMeta(st.status)?.color}>{takeStatusMeta(st.status)?.label ?? st.status}</Tag>}
        </Flex>
      }
      open={!!s.detailId}
      size={s.isMobile ? '100%' : 880}
      onClose={s.closeDetail}
      destroyOnHidden
      extra={
        st?.status === 'DRAFT' &&
        s.canAdjust && (
          <Button type="primary" icon={<CheckCircleOutlined />} onClick={s.askFinish}>
            结束盘点
          </Button>
        )
      }
    >
      {st ? (
        <Flex vertical gap={16}>
          {st.status === 'DONE' && (st.stat.missing > 0 || st.stat.extra > 0) && (
            <Alert
              type="warning"
              showIcon
              title={`差异：盘亏（未盘到）${st.stat.missing} 台 · 盘盈（多出来）${st.stat.extra} 台`}
              description="盘点不改动库存，差异要另行开单：未盘到的可以直接在下面开「其它出库」或「报废」；多出来的（系统里还没有的机器）在「收货入库」按采购入库建档。"
              action={
                st.stat.missing > 0 && s.canOutboundWrite ? (
                  <Flex gap={8} wrap>
                    <Button size="small" loading={s.diffOutPending} onClick={() => s.openDiffOut('OTHER')}>
                      按盘亏开其它出库
                    </Button>
                    <Button size="small" danger loading={s.diffOutPending} onClick={() => s.openDiffOut('SCRAP')}>
                      按盘亏开报废
                    </Button>
                  </Flex>
                ) : undefined
              }
            />
          )}

          <Row gutter={[12, 12]}>
            <Col xs={12} sm={6}>
              <StatCard title="应盘" value={s.stat?.expected ?? 0} suffix="台" />
            </Col>
            <Col xs={12} sm={6}>
              <StatCard title="已盘到" value={s.stat?.scannedExpected ?? 0} suffix="台" accent={token.colorSuccess} />
            </Col>
            <Col xs={12} sm={6}>
              <StatCard
                title="未盘到"
                value={s.stat?.missing ?? 0}
                suffix="台"
                accent={(s.stat?.missing ?? 0) > 0 ? token.colorError : undefined}
              />
            </Col>
            <Col xs={12} sm={6}>
              <StatCard
                title="多出来"
                value={s.stat?.extra ?? 0}
                suffix="台"
                accent={(s.stat?.extra ?? 0) > 0 ? token.colorWarning : undefined}
              />
            </Col>
          </Row>

          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            范围：{st.warehouseName}
            {st.locationCode ? ` / ${st.locationCode} ${st.locationName ?? ''}` : '（全仓）'} · 创建于{' '}
            <span className="wms-num">{fmtDateTime(st.createdAt)}</span>
            {st.finishedAt ? <> · 结束于 <span className="wms-num">{fmtDateTime(st.finishedAt)}</span></> : null}
            {st.remark ? <> · 备注：{st.remark}</> : null}
          </Typography.Text>

          {st.status === 'DRAFT' && s.canAdjust && (
            <Card className="wms-card" styles={{ body: { padding: 16 } }}>
              <Input.TextArea
                ref={s.scanRef}
                autoFocus
                value={s.snText}
                onChange={(e) => s.setSnText(e.target.value)}
                onKeyDown={(e) => {
                  // 扫码枪以回车收尾：直接登记；Shift+Enter 手动换行
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    s.submitScan();
                  }
                }}
                autoSize={{ minRows: 2, maxRows: 6 }}
                spellCheck={false}
                autoComplete="off"
                placeholder="光标放这里逐台扫码（回车自动登记）；也可一次粘贴多个序列号，换行 / 逗号 / 空格分隔"
                style={{ fontFamily: 'Consolas, monospace', fontSize: 14 }}
              />
              {s.scanRejected.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <ScanRejectHint rejected={s.scanRejected} />
                </div>
              )}
              <Flex justify="space-between" align="center" gap={8} wrap style={{ marginTop: 10 }}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  本次待登记 <b className="wms-num">{s.scanCount}</b> 个
                  {' · 一次最多 '}
                  <b className="wms-num">{SCAN_LIMIT}</b> 个
                  {s.scanCount > SCAN_LIMIT && (
                    // 超限时当场说清楚，别等点了「登记」才知道后端整批拒收
                    <Typography.Text type="danger" style={{ fontSize: 12 }}>
                      {'（已超限，请分批登记）'}
                    </Typography.Text>
                  )}
                </Typography.Text>
                <Flex gap={8}>
                  <Button icon={<CameraOutlined />} onClick={s.openCamera}>
                    相机扫码
                  </Button>
                  <Button type="primary" icon={<ScanOutlined />} loading={s.scanPending} onClick={s.submitScan}>
                    登记
                  </Button>
                </Flex>
              </Flex>
            </Card>
          )}

          <Segmented<ItemFilter>
            value={s.itemFilter}
            onChange={(v) => s.setItemFilter(v)}
            options={[
              { value: 'all', label: `全部 ${s.items.length}` },
              { value: 'missing', label: `未盘到 ${s.stat?.missing ?? 0}` },
              { value: 'extra', label: `多出来 ${s.stat?.extra ?? 0}` },
              { value: 'scanned', label: `已盘到 ${s.stat?.scanned ?? 0}` },
            ]}
          />

          <Table<StocktakeItem>
            rowKey="id"
            size="small"
            dataSource={s.filteredItems}
            scroll={{ x: 700 }}
            pagination={localPagination({ pageSize: 50, unit: '行' })}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的记录" /> }}
            columns={[
              { title: '序列号', dataIndex: 'sn', width: 200, render: (v: string) => <SnText value={v} /> },
              {
                title: '型号',
                dataIndex: 'productName',
                render: (v?: string | null) =>
                  v ?? <Typography.Text type="secondary">系统中无此机器</Typography.Text>,
              },
              { title: '配置', width: 220, ellipsis: true, render: (_, i) => specLine(i.product) || <EmptyCell /> },
              { title: '结果', width: 100, render: (_, i) => resultTag(i) },
              {
                title: '扫码时间',
                dataIndex: 'scannedAt',
                width: 180,
                render: (v?: string | null) => (v ? <span className="wms-num">{fmtDateTime(v)}</span> : <EmptyCell />),
              },
            ]}
          />
        </Flex>
      ) : (
        <Flex justify="center" style={{ padding: '48px 0' }}>
          {s.detailLoading ? <Typography.Text type="secondary">正在加载盘点单…</Typography.Text> : <Empty description="盘点单不存在" />}
        </Flex>
      )}
    </Drawer>
  );
}
