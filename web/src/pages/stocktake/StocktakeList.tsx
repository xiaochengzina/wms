/**
 * 盘点单的筛选区与列表（从 `Stocktake.tsx` 原样搬出，列宽、文案、排序一字未改）。
 *
 * 这三块共用状态层的 20 多个名字，所以传的是整份 `s` 而不是逐个 props：
 * 抄三份就会有三处会漂移（这一页真出过"界面 20 行、接口按 10 行比"的那类错）。
 */
import { Button, Card, Empty, Flex, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { ReloadOutlined, StopOutlined } from '@ant-design/icons';
import { fmtDateTime } from '../../api';
import { tablePagination } from '../../ui/pagination';
import { EmptyCell, LoadError } from '../../ui/Bits';
import { SPEC_LABELS, STATUS_OPTIONS, takeStatusMeta, type StocktakeRow } from './types';
import type { StocktakeState } from './useStocktakeState';

export default function StocktakeList({ s }: { s: StocktakeState }) {
  return (
    <>
      {/* 筛选区 */}
      <Card className="wms-card" styles={{ body: { padding: '16px 24px' } }}>
        <Flex align="center" justify="space-between" gap={12} wrap>
          <Flex align="center" gap={12} wrap>
            <Typography.Text type="secondary">状态</Typography.Text>
            <Select
              // 左侧「状态」那句是 Typography.Text，不是 label
              aria-label="盘点状态"
              value={s.statusFilter}
              options={STATUS_OPTIONS}
              style={{ width: 140 }}
              onChange={s.onStatusFilter}
            />
          </Flex>
          <Flex align="center" gap={12} wrap>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              盘点只做应盘与实盘的比对，不写库存流水
            </Typography.Text>
            <Button icon={<ReloadOutlined />} loading={s.listFetching && !s.listLoading} onClick={s.refetchList}>
              刷新
            </Button>
          </Flex>
        </Flex>
      </Card>

      {/* 盘点单列表 */}
      <Card
        className="wms-card"
        title={
          <span>
            盘点单
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              共 <b className="wms-num">{s.total}</b> 张
            </Typography.Text>
          </span>
        }
        styles={{ body: s.rows.length || s.listLoading ? { padding: 0 } : { padding: 32 } }}
      >
        {s.listIsError ? (
          // 取数失败不能说"还没有盘点记录"：那会让人以为从没盘过，然后重盘一遍
          <div style={{ padding: 8 }}>
            <LoadError what="盘点单列表" error={s.listError} onRetry={s.refetchList} retrying={s.listLoading} />
          </div>
        ) : !s.listLoading && s.rows.length === 0 ? (
          <Empty description={s.statusFilter === 'ALL' ? '还没有盘点记录，点「新建盘点」开始' : '该状态下没有盘点单'} />
        ) : (
          <Table<StocktakeRow>
            rowKey="id"
            size="middle"
            loading={s.listLoading}
            dataSource={s.rows}
            scroll={{ x: 1220 }}
            pagination={tablePagination({ page: s.page, pageSize: s.pageSize, total: s.total, unit: '张', setPage: s.setPage, setPageSize: s.setPageSize })}
            columns={[
              {
                title: '盘点单号',
                dataIndex: 'code',
                width: 150,
                render: (v: string) => <span className="wms-num">{v}</span>,
              },
              {
                title: '盘点范围',
                width: 220,
                render: (_, r) => {
                  const base = r.locationCode
                    ? `${r.warehouseName} / ${r.locationCode} ${r.locationName ?? ''}`.trim()
                    : `${r.warehouseName}（全仓）`;
                  const f = r.filter
                    ? Object.entries(r.filter).filter(([, v]) => String(v ?? '').trim())
                    : [];
                  if (!f.length) return base;
                  const label = f.map(([k, v]) => `${SPEC_LABELS[k] ?? k} ${v}`).join(' · ');
                  // 专项单在列表里必须一眼认出来：只看"总仓（全仓）3 台"，
                  // 没人知道它其实只盘某个机型
                  return (
                    <span>
                      {base}{' '}
                      <Tooltip title={label}>
                        <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                          专项
                        </Tag>
                      </Tooltip>
                    </span>
                  );
                },
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 100,
                align: 'center',
                render: (v: string) => <Tag color={takeStatusMeta(v)?.color}>{takeStatusMeta(v)?.label ?? v}</Tag>,
              },
              {
                title: '应盘',
                width: 80,
                align: 'right',
                render: (_, r) => <span className="wms-num">{r.stat.expected} 台</span>,
              },
              {
                title: '已盘到',
                width: 84,
                align: 'right',
                render: (_, r) => <span className="wms-num">{r.stat.scannedExpected} 台</span>,
              },
              {
                title: '未盘到',
                width: 84,
                align: 'right',
                render: (_, r) =>
                  r.stat.missing > 0 ? <Tag color="red">{r.stat.missing}</Tag> : <span className="wms-num">0</span>,
              },
              {
                title: '多出来',
                width: 84,
                align: 'right',
                render: (_, r) =>
                  r.stat.extra > 0 ? <Tag color="orange">{r.stat.extra}</Tag> : <span className="wms-num">0</span>,
              },
              {
                title: '创建时间',
                dataIndex: 'createdAt',
                width: 180,
                render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span>,
              },
              {
                title: '结束时间',
                dataIndex: 'finishedAt',
                width: 180,
                render: (v?: string | null) => (v ? <span className="wms-num">{fmtDateTime(v)}</span> : <EmptyCell />),
              },
              {
                title: '操作',
                width: 150,
                fixed: 'right',
                render: (_, r) => (
                  <Flex gap={12}>
                    <Typography.Link onClick={() => s.openDetail(r.id)}>
                      {r.status === 'DRAFT' ? '继续盘点' : '查看'}
                    </Typography.Link>
                    {r.status !== 'CANCELLED' && s.canAdjust && (
                      <Typography.Link type="danger" onClick={() => s.askCancel(r)}>
                        <StopOutlined /> 作废
                      </Typography.Link>
                    )}
                  </Flex>
                ),
              },
            ]}
          />
        )}
      </Card>
    </>
  );
}
