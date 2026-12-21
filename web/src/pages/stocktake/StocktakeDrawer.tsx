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
import { SCAN_LIMIT, SPEC_LABELS, takeStatusMeta, type ItemFilter, type StocktakeItem } from './types';
import type { StocktakeState } from './useStocktakeState';

function resultTag(i: StocktakeItem) {
  if (!i.expected) return <Tag color="orange">多出来</Tag>;
  if (i.scannedAt) return <Tag color="green">已盘到</Tag>;
  return <Tag color="red">未盘到</Tag>;
}

/** 已盘完的格子最多铺开几个（它们只是确认信息；没盘完的一个都不藏） */
const DONE_SHOW = 12;

export default function StocktakeDrawer({ s }: { s: StocktakeState }) {
  const { token } = theme.useToken();
  const st = s.st;
  const hints = st?.locationHints ?? null;
  const hintLocs = hints?.locations ?? [];
  const pendingLocs = hintLocs.filter((l) => l.qty - (l.scanned ?? 0) > 0);
  const doneLocs = hintLocs.filter((l) => l.qty - (l.scanned ?? 0) <= 0);
  const leftLocations = pendingLocs.length;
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
            {st.locationCode ? ` / ${st.locationCode} ${st.locationName ?? ''}` : '（全仓）'}
            {/* 专项条件必须写在单子上：过两周回看，一张 30 台的单和一张 300 台的单
                在列表里长得一模一样，没人记得它当时筛的是什么 */}
            {st.filter ? (
              <>
                {' · 专项：'}
                {Object.entries(st.filter)
                  .filter(([, v]) => String(v ?? '').trim())
                  .map(([k, v]) => `${SPEC_LABELS[k] ?? k} ${v}`)
                  .join(' · ')}
              </>
            ) : null}
            {' · 创建于'}
            <span className="wms-num">{fmtDateTime(st.createdAt)}</span>
            {st.finishedAt ? <> · 结束于 <span className="wms-num">{fmtDateTime(st.finishedAt)}</span></> : null}
            {st.remark ? <> · 备注：{st.remark}</> : null}
          </Typography.Text>

          {/* 库位导航：普通盘点和专项盘点**都要**——一次盘几十格时，没这个就只能自己回忆下一格去哪。
              没盘完的排前面、盘完的标绿；数字是「剩 N / 应盘 M」。
              出现条件不能只看 `locations.length`：一台都没归位时那个数组是空的，
              而这恰恰是最需要提示的时候（原先这种单子整块不渲染，连「未归位 N 台」都看不见）。 */}
          {st.status === 'DRAFT' && hints && (hints.locations.length > 0 || (hints.unassigned ?? 0) > 0 || (hints.unknown ?? 0) > 0) && (
            <Card
              size="small"
              title={
                <span>
                  去这几个库位
                  {leftLocations > 0 && (
                    <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8, fontWeight: 400 }}>
                      还有 <b className="wms-num">{leftLocations}</b> 格没盘完（共 <b className="wms-num">{hints.locations.length}</b> 格）
                    </Typography.Text>
                  )}
                </span>
              }
              styles={{ body: { padding: 12 } }}
            >
              {hints.locations.length === 0 ? (
                <Typography.Text>
                  这批机器有 <b className="wms-num">{hints.unassigned ?? 0}</b> 台，
                  <b>一台都没挂库位</b>，没有格子可去 ——
                  先在「库位管理 → 按序列号移位」把它们摆上架再盘，否则这份清单只能对着机器发呆。
                </Typography.Text>
              ) : (
                <>
                  {/* 一格一个**等宽格子**，不是行内标签：60 格时行内标签是锯齿状的一坨，
                      宽度不一、换行随机，眼睛没法按列扫"哪格还剩几台"。
                      等宽格子把间距占住，扫读就变成按行按列。
                      没盘完的**全部列出来**（它们就是这一单的待办清单，截掉等于让人漏盘），
                      已盘完的只是确认信息，铺开 12 个之后折成一句数量。 */}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(112px, 1fr))',
                      gap: 8,
                    }}
                  >
                    {pendingLocs.map((l) => (
                      <div
                        key={l.id}
                        style={{
                          border: `1px solid ${token.colorPrimaryBorder}`,
                          background: token.colorPrimaryBg,
                          borderRadius: token.borderRadiusSM,
                          padding: '5px 8px',
                          minWidth: 0,
                        }}
                      >
                        <div className="wms-num" style={{ fontWeight: 600, fontSize: 13 }}>
                          {l.code}
                        </div>
                        <div className="wms-num" style={{ fontSize: 12, color: token.colorTextSecondary }}>
                          剩 {l.qty - (l.scanned ?? 0)} / {l.qty}
                        </div>
                      </div>
                    ))}
                    {doneLocs.slice(0, DONE_SHOW).map((l) => (
                      <div
                        key={l.id}
                        style={{
                          border: `1px solid ${token.colorSuccessBorder}`,
                          background: token.colorSuccessBg,
                          borderRadius: token.borderRadiusSM,
                          padding: '5px 8px',
                          minWidth: 0,
                        }}
                      >
                        <div className="wms-num" style={{ fontWeight: 600, fontSize: 13, color: token.colorTextSecondary }}>
                          {l.code}
                        </div>
                        <div className="wms-num" style={{ fontSize: 12, color: token.colorTextTertiary }}>
                          已盘完 / {l.qty}
                        </div>
                      </div>
                    ))}
                  </div>
                  {doneLocs.length > DONE_SHOW && (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      …另有 <b className="wms-num">{doneLocs.length - DONE_SHOW}</b> 格已盘完
                    </Typography.Text>
                  )}
                  <div style={{ marginTop: 6 }}>
                    {(hints.unassigned ?? 0) > 0 && (
                      <Tag color="warning" style={{ marginBottom: 6 }}>
                        未归位 <span className="wms-num">{hints.unassigned ?? 0}</span> 台
                      </Tag>
                    )}
                    {(hints.unknown ?? 0) > 0 && (
                      // 建单之后这台被撤销/删档了：它不在任何格子里，也不该被算进"还剩几台"，
                      // 但必须说出来，否则人会把那几台当成"找不到的机器"去开盘亏单
                      <Tag color="default" style={{ marginBottom: 6 }}>
                        已查不到 <span className="wms-num">{hints.unknown ?? 0}</span> 台（建单之后被撤销或删档）
                      </Tag>
                    )}
                  </div>
                </>
              )}
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                台数按机器「当前」所在库位算（盘点途中挪走会跟着变），不是建单时的快照
              </Typography.Text>
            </Card>
          )}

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
            // 860 = 五列宽度之和。**每一列都必须给宽度**：`scroll.x` 等于"有宽度的那几列之和"时，
            // 没给宽度的那一列在窄屏上会被算成 0 宽（antd 是 tableLayout: fixed），
            // 于是型号名竖着一字一行排下来，一行 215px 高（2026-12-21 他在手机上拍到的就是这个）。
            // 桌面抽屉 832px 时它拿到余量 132px，所以这个坑只在手机端露出来。
            scroll={{ x: 860 }}
            pagination={localPagination({ pageSize: 50, unit: '行' })}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的记录" /> }}
            columns={[
              { title: '序列号', dataIndex: 'sn', width: 200, render: (v: string) => <SnText value={v} /> },
              {
                title: '型号',
                dataIndex: 'productName',
                width: 160,
                ellipsis: true,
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
