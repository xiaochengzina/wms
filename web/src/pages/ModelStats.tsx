import { useMemo, useState } from 'react';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  Dropdown,
  Empty,
  Flex,
  Row,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  theme,
  Tooltip,
  Typography,
} from 'antd';
import type { TableProps } from 'antd';
import { BarChartOutlined, DownloadOutlined, DownOutlined, ReloadOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, downloadFile } from '../api';
import type { Options } from '../types';
import { BRAND } from '../theme';
import { useIsMobile } from '../hooks/useIsMobile';
import PageContainer from '../ui/PageContainer';
import { EmptyCell, Money, StatCard } from '../ui/Bits';
import { stockKey } from '../queryKeys';

/** 一行细分配置（与后端 ModelGroup 对应，types.ts 未收录，页面内声明） */
interface ModelGroup {
  name: string;
  cpu: string;
  gpu: string;
  ram: string;
  disk: string;
  qty: number;
  costCents: number;
}

/** GET /stock/model-stats 的返回 */
interface StatsResp {
  items: ModelGroup[];
  totalQty: number;
  totalCostCents: number;
  groups: number;
  byRam: boolean;
  byDisk: boolean;
  sort: SortDir;
}

type SortDir = 'asc' | 'desc';
type ExportKind = 'xlsx' | 'csv';

/**
 * 在库机型统计。
 *
 * 纯统计页，不做任何数据操作 —— 只回答一个问题：现在库里有哪些配置、各多少台。
 * 默认按「型号 + CPU + 显卡」归组；打开「按内存 / 按硬盘」可把同一型号拆得更细。
 * 数据与库存大屏「在库机型 TOP」卡同源，进度条风格也与之呼应。
 */
export default function ModelStats() {
  const { message } = AntApp.useApp();
  const { token } = theme.useToken();
  const isMobile = useIsMobile();

  const [warehouseId, setWarehouseId] = useState<string | undefined>();
  const [byRam, setByRam] = useState(false);
  const [byDisk, setByDisk] = useState(false);
  const [sort, setSort] = useState<SortDir>('desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [exporting, setExporting] = useState<ExportKind | null>(null);

  /** 筛选条件集中一处，查询与导出共用，保证「导出所见即所得」 */
  const params = useMemo(
    () => ({
      warehouseId: warehouseId || undefined,
      byRam: byRam ? 1 : undefined,
      byDisk: byDisk ? 1 : undefined,
      sort,
    }),
    [warehouseId, byRam, byDisk, sort],
  );

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: stockKey('model-stats', params),
    queryFn: () =>
      api
        .get<StatsResp>('/stock/model-stats', params)
        .catch((err) => {
          message.error((err as Error).message);
          throw err;
        }),
  });

  const options = useQuery({
    queryKey: stockKey('options'),
    queryFn: () => api.get<Options>('/options').catch((err) => { message.error((err as Error).message); throw err; }),
    retry: 0,
  });

  const items = data?.items ?? [];
  const totalQty = data?.totalQty ?? 0;
  const totalCostCents = data?.totalCostCents ?? 0;
  /** 进度条满格基准：当前条件下台数最多的那种配置 */
  const maxQty = items.reduce((m, i) => Math.max(m, i.qty), 0);
  const avgCostCents = totalQty ? Math.round(totalCostCents / totalQty) : 0;
  const isEmpty = !isLoading && items.length === 0;

  /** 改动任何细分/筛选条件都回到第一页，避免停在不存在的页码上 */
  const changeDim = (next: { byRam?: boolean; byDisk?: boolean; warehouseId?: string }) => {
    if (next.byRam !== undefined) setByRam(next.byRam);
    if (next.byDisk !== undefined) setByDisk(next.byDisk);
    if (next.warehouseId !== undefined) setWarehouseId(next.warehouseId);
    setPage(1);
  };

  /** 导出当前筛选条件下的统计（细分维度、排序、仓库都带过去） */
  const exportFile = async (kind: ExportKind) => {
    if (exporting) return;
    setExporting(kind);
    try {
      const q = new URLSearchParams();
      if (warehouseId) q.set('warehouseId', warehouseId);
      if (byRam) q.set('byRam', '1');
      if (byDisk) q.set('byDisk', '1');
      q.set('sort', sort);
      const path = kind === 'xlsx' ? '/api/stock/model-stats/export.xlsx' : '/api/stock/model-stats/export';
      const { rows: n, truncated } = await downloadFile(
        `${path}?${q.toString()}`,
        `在库机型统计-${dayjs().format('YYYYMMDD-HHmm')}.${kind}`,
      );
      message.success(`${n != null ? `已导出 ${n} 行` : '已导出'}${truncated ? '（行数超限，已截断）' : ''}`);
    } catch (err) {
      message.error((err as Error).message);
    } finally {
      setExporting(null);
    }
  };

  const columns = useMemo<TableProps<ModelGroup>['columns']>(() => {
    const cols: TableProps<ModelGroup>['columns'] = [
      {
        title: '型号',
        dataIndex: 'name',
        width: 240,
        fixed: isMobile ? undefined : 'left',
        sorter: (a, b) => a.name.localeCompare(b.name),
        render: (_, r) => (
          <Typography.Text strong ellipsis={{ tooltip: r.name }}>
            {r.name}
          </Typography.Text>
        ),
      },
      { title: 'CPU', dataIndex: 'cpu', width: 150, render: (v: string) => v || <EmptyCell /> },
      {
        title: '显卡',
        dataIndex: 'gpu',
        width: 150,
        render: (v: string) => v || <Typography.Text type="secondary">核显</Typography.Text>,
      },
    ];
    if (byRam) {
      cols.push({ title: '内存', dataIndex: 'ram', width: 100, render: (v: string) => v || <EmptyCell /> });
    }
    if (byDisk) {
      cols.push({ title: '硬盘', dataIndex: 'disk', width: 130, render: (v: string) => v || <EmptyCell /> });
    }
    cols.push(
      {
        // 排序方向由「数量排序」控制（服务端排序），此处不挂本地 sorter，避免两套顺序打架
        title: '数量分布',
        dataIndex: 'qty',
        width: 320,
        render: (v: number) => {
          const pct = maxQty ? Math.max(3, Math.round((v / maxQty) * 100)) : 0;
          const share = totalQty ? (v / totalQty) * 100 : 0;
          return (
            <Tooltip title={`${v} 台 · 占在库 ${share.toFixed(1)}%`}>
              <Flex align="center" gap={10}>
                <div
                  style={{
                    flex: 1,
                    minWidth: 60,
                    height: 6,
                    borderRadius: 999,
                    background: token.colorFillTertiary,
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${pct}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: `linear-gradient(90deg, ${BRAND.primary}, ${token.colorPrimaryBorderHover})`,
                      transition: 'width .4s ease',
                    }}
                  />
                </div>
                <span className="wms-num" style={{ minWidth: 34, textAlign: 'right', fontWeight: 600, color: BRAND.primary }}>
                  {v}
                </span>
                <span
                  className="wms-num"
                  style={{ minWidth: 48, textAlign: 'right', fontSize: 12, color: token.colorTextTertiary }}
                >
                  {share.toFixed(1)}%
                </span>
              </Flex>
            </Tooltip>
          );
        },
      },
      {
        title: '在库成本',
        dataIndex: 'costCents',
        width: 140,
        align: 'right',
        sorter: (a, b) => a.costCents - b.costCents,
        render: (v: number) => <Money cents={v} />,
      },
    );
    return cols;
  }, [byRam, byDisk, maxQty, totalQty, isMobile, token]);

  const whOptions = useMemo(
    () => (options.data?.warehouses ?? []).map((w) => ({ value: w.id, label: w.name })),
    [options.data],
  );

  const dimHint =
    byRam || byDisk
      ? `已按${[byRam && '内存', byDisk && '硬盘'].filter(Boolean).join('、')}进一步拆细`
      : '默认按「型号 + CPU + 显卡」归组';

  return (
    <PageContainer
      title="在库机型统计"
      desc="按「型号 + CPU + 显卡」统计在库配置各多少台，可拆细到内存、硬盘，支持导出"
      extra={
        <>
          <Button icon={<ReloadOutlined />} loading={isFetching && !isLoading} onClick={() => refetch()}>
            刷新
          </Button>
          <Space.Compact>
            <Button
              type="primary"
              icon={<DownloadOutlined />}
              loading={exporting === 'xlsx'}
              onClick={() => exportFile('xlsx')}
            >
              导出
            </Button>
            <Dropdown
              menu={{
                items: [
                  { key: 'xlsx', label: '导出 Excel（.xlsx）' },
                  { key: 'csv', label: '导出 CSV' },
                ],
                onClick: ({ key }) => exportFile(key as ExportKind),
              }}
            >
              <Button icon={<DownOutlined />} loading={exporting === 'csv'} style={{ paddingInline: 8 }} />
            </Dropdown>
          </Space.Compact>
        </>
      }
    >
      {/* KPI：一眼看清库存规模与结构 */}
      <Row gutter={[16, 16]}>
        <Col xs={12} md={6}>
          <StatCard
            title="在库台数"
            loading={isLoading}
            value={totalQty}
            suffix="台"
            hint="仅统计状态为「在库」的机器"
          />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="配置种类"
            loading={isLoading}
            value={data?.groups ?? 0}
            suffix="种"
            hint={dimHint}
          />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="在库成本"
            loading={isLoading}
            value={`¥${(totalCostCents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 0 })}`}
            suffix="元"
            hint="按各机入库成本合计"
          />
        </Col>
        <Col xs={12} md={6}>
          <StatCard
            title="台均成本"
            loading={isLoading}
            value={`¥${(avgCostCents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 0 })}`}
            suffix="元/台"
            hint="在库成本 ÷ 在库台数"
          />
        </Col>
      </Row>

      {/* 筛选条：仓库范围 + 细分维度 + 排序方向 */}
      <Card className="wms-card" style={{ marginTop: 16 }} styles={{ body: { padding: 20 } }}>
        <Row gutter={[24, 16]} align="middle">
          <Col xs={24} md={12} lg={8}>
            <Flex align="center" gap={10}>
              <Typography.Text type="secondary" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
                仓库
              </Typography.Text>
              <Select
                allowClear
                showSearch
                optionFilterProp="label"
                placeholder="全部仓库"
                style={{ flex: 1, minWidth: 140 }}
                value={warehouseId}
                loading={options.isLoading}
                options={whOptions}
                onChange={(v: string | undefined) => changeDim({ warehouseId: v })}
              />
            </Flex>
          </Col>
          <Col xs={24} md={12} lg={9}>
            <Flex align="center" gap={16} wrap>
              <Typography.Text type="secondary" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
                细分维度
              </Typography.Text>
              <Flex align="center" gap={6}>
                <Switch size="small" checked={byRam} onChange={(v) => changeDim({ byRam: v })} />
                <Typography.Text style={{ fontSize: 13 }}>按内存</Typography.Text>
              </Flex>
              <Flex align="center" gap={6}>
                <Switch size="small" checked={byDisk} onChange={(v) => changeDim({ byDisk: v })} />
                <Typography.Text style={{ fontSize: 13 }}>按硬盘</Typography.Text>
              </Flex>
            </Flex>
          </Col>
          <Col xs={24} lg={7}>
            <Flex align="center" gap={10}>
              <Typography.Text type="secondary" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
                数量排序
              </Typography.Text>
              <Segmented
                value={sort}
                onChange={(v) => {
                  setSort(v as SortDir);
                  setPage(1);
                }}
                options={[
                  { value: 'desc', label: '多 → 少' },
                  { value: 'asc', label: '少 → 多' },
                ]}
              />
            </Flex>
          </Col>
        </Row>
      </Card>

      {/* 配置明细表 */}
      <Card
        className="wms-card"
        style={{ marginTop: 16 }}
        title={
          <Flex align="center" gap={10}>
            <BarChartOutlined style={{ color: BRAND.primary }} />
            配置明细
            <Tag variant="filled" color="blue" className="wms-num">
              {data?.groups ?? 0} 种
            </Tag>
          </Flex>
        }
        extra={
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            同一型号的不同配置会分行
          </Typography.Text>
        }
        styles={{ body: isEmpty ? { padding: 40 } : { padding: 0 } }}
      >
        {isEmpty ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              warehouseId
                ? '所选仓库暂无在库机器，换个仓库或选「全部仓库」试试'
                : '库里还没有在库机器（入库后这里会自动统计）'
            }
          />
        ) : (
          <>
            <Table<ModelGroup>
              rowKey={(r) => [r.name, r.cpu, r.gpu, r.ram, r.disk].join('|')}
              size="middle"
              loading={isLoading}
              dataSource={items}
              columns={columns}
              scroll={{ x: 1000 + (byRam ? 100 : 0) + (byDisk ? 130 : 0) }}
              pagination={{
                current: page,
                pageSize,
                total: items.length,
                showSizeChanger: true,
                pageSizeOptions: [20, 50, 100, 200],
                showTotal: (t) => `共 ${t} 种配置`,
                onChange: (p, ps) => {
                  setPage(p);
                  setPageSize(ps);
                },
              }}
            />
            <Flex vertical gap={2} style={{ padding: '12px 16px 14px', borderTop: `1px solid ${token.colorSplit}` }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                「在库」= 状态为在库的机器；借出、送修、已售不在统计范围内。
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                进度条以台数最多的配置为满格，右侧是台数与占在库总量的比例；「数量排序」为服务端排序，点「型号」「在库成本」表头可按该列本地排序。
              </Typography.Text>
            </Flex>
          </>
        )}
      </Card>
    </PageContainer>
  );
}
