import { useMemo, useState } from 'react';
import { Card, Col, Dropdown, Empty, Row, Segmented, Space, Statistic, Switch, Table, Tag, Typography, App as AntApp } from 'antd';
import {
  BarChartOutlined,
  DownloadOutlined,
  LaptopOutlined,
  MoneyCollectOutlined,
  AppstoreOutlined,
} from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, downloadFile, yuan } from '../api';
import { useIsMobile } from '../hooks/useIsMobile';

interface ModelGroup {
  name: string;
  brand: string;
  cpu: string;
  gpu: string;
  ram: string;
  disk: string;
  qty: number;
  costCents: number;
}

interface StatsResp {
  items: ModelGroup[];
  totalQty: number;
  totalCostCents: number;
  groups: number;
  byRam: boolean;
  byDisk: boolean;
  sort: 'asc' | 'desc';
}

/**
 * 在库机型统计。
 *
 * 纯统计页面，不提供任何操作 —— 只回答一个问题：现在库里有哪些配置，各多少台。
 *
 * 默认按「型号 + CPU + 显卡」细分（同一款机器的同一种配置算一类）；
 * 想更细可以打开「按内存」「按硬盘」，同一型号不同内存/硬盘会分别成行。
 */
export default function ModelStats() {
  const [byRam, setByRam] = useState(false);
  const [byDisk, setByDisk] = useState(false);
  const [sort, setSort] = useState<'desc' | 'asc'>('desc');
  const [exporting, setExporting] = useState(false);
  const isMobile = useIsMobile();
  const { message } = AntApp.useApp();

  const { data, isLoading } = useQuery({
    queryKey: ['model-stats', byRam, byDisk, sort],
    queryFn: () =>
      api.get<StatsResp>('/stock/model-stats', {
        byRam: byRam ? 1 : undefined,
        byDisk: byDisk ? 1 : undefined,
        sort,
      }),
  });

  const items = data?.items ?? [];
  const total = data?.totalQty ?? 0;
  const maxQty = items.reduce((m, i) => Math.max(m, i.qty), 0);

  /** 导出当前筛选条件下的统计（细分维度、排序都带过去） */
  const exportFile = async (kind: 'xlsx' | 'csv') => {
    setExporting(true);
    try {
      const params = new URLSearchParams();
      if (byRam) params.set('byRam', '1');
      if (byDisk) params.set('byDisk', '1');
      params.set('sort', sort);

      const path = kind === 'xlsx' ? '/api/stock/model-stats/export.xlsx' : '/api/stock/model-stats/export';
      const n = await downloadFile(
        `${path}?${params.toString()}`,
        `在库机型统计-${dayjs().format('YYYYMMDD-HHmm')}.${kind}`,
      );
      message.success(n != null ? `已导出 ${n} 行` : '已导出');
    } catch (err: any) {
      message.error(err?.message ?? '导出失败');
    } finally {
      setExporting(false);
    }
  };

  const columns = useMemo(() => {
    const cols: any[] = [
      {
        title: '型号',
        dataIndex: 'name',
        width: 260,
        fixed: isMobile ? undefined : 'left',
        sorter: (a: ModelGroup, b: ModelGroup) => a.name.localeCompare(b.name),
        render: (_: string, r: ModelGroup) => (
          <div>
            <div style={{ fontWeight: 600 }}>{r.name}</div>
            {r.brand && <div style={{ fontSize: 12, color: '#999' }}>{r.brand}</div>}
          </div>
        ),
      },
      {
        title: 'CPU',
        dataIndex: 'cpu',
        width: 150,
        render: (v: string) => v || <span style={{ color: '#ccc' }}>—</span>,
      },
      {
        title: '显卡',
        dataIndex: 'gpu',
        width: 150,
        render: (v: string) => (v ? v : <span style={{ color: '#999' }}>核显</span>),
      },
    ];

    if (byRam) {
      cols.push({
        title: '内存',
        dataIndex: 'ram',
        width: 100,
        render: (v: string) => v || <span style={{ color: '#ccc' }}>—</span>,
      });
    }
    if (byDisk) {
      cols.push({
        title: '硬盘',
        dataIndex: 'disk',
        width: 130,
        render: (v: string) => v || <span style={{ color: '#ccc' }}>—</span>,
      });
    }

    cols.push(
      {
        title: '数量分布',
        dataIndex: 'qty',
        width: 300,
        // 排序由右上角的「多→少 / 少→多」控制（服务端排序），这里不再挂本地 sorter，避免两套顺序打架
        render: (v: number) => {
          // 条长相对"最多的那种配置"，一眼看出差距；括号里是占全库的比例
          const pct = maxQty ? Math.max(3, Math.round((v / maxQty) * 100)) : 0;
          const share = total ? ((v / total) * 100).toFixed(1) : '0.0';
          return (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div
                style={{
                  flex: 1,
                  minWidth: 60,
                  height: 14,
                  background: '#f0f2f5',
                  borderRadius: 7,
                  overflow: 'hidden',
                }}
                title={`${v} 台，占全库 ${share}%`}
              >
                <div
                  style={{
                    width: `${pct}%`,
                    height: '100%',
                    borderRadius: 7,
                    background: 'linear-gradient(90deg, #69b1ff 0%, #1668dc 100%)',
                    transition: 'width 0.4s ease',
                  }}
                />
              </div>
              <span style={{ fontWeight: 700, fontSize: 15, color: '#1668dc', minWidth: 26, textAlign: 'right' }}>
                {v}
              </span>
              <span style={{ fontSize: 12, color: '#999', minWidth: 46, textAlign: 'right' }}>{share}%</span>
            </div>
          );
        },
      },
      {
        title: '在库成本',
        dataIndex: 'costCents',
        width: 130,
        align: 'right',
        sorter: (a: ModelGroup, b: ModelGroup) => a.costCents - b.costCents,
        render: (v: number) => (v ? yuan(v) : '-'),
      },
    );

    return cols;
  }, [byRam, byDisk, total, maxQty, isMobile]);

  return (
    <div>
      <div style={{ marginBottom: 14 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          在库机型统计
        </Typography.Title>
        <Typography.Text type="secondary">
          按「型号 + CPU + 显卡」细分统计现在库里有哪几种配置、各多少台；可再按内存、硬盘拆细。此页只做统计，不提供操作。
        </Typography.Text>
      </div>

      <Row gutter={[12, 12]} style={{ marginBottom: 14 }}>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="在库台数"
              value={data?.totalQty ?? 0}
              suffix="台"
              prefix={<LaptopOutlined style={{ color: '#1668dc' }} />}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="配置种类"
              value={data?.groups ?? 0}
              suffix="种"
              prefix={<AppstoreOutlined style={{ color: '#722ed1' }} />}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="在库成本"
              value={(data?.totalCostCents ?? 0) / 100}
              precision={2}
              prefix={<MoneyCollectOutlined style={{ color: '#52c41a' }} />}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <div style={{ color: '#888', fontSize: 13, marginBottom: 6 }}>细分维度</div>
            <Space size={12} wrap>
              <Space size={4}>
                <Switch size="small" checked={byRam} onChange={setByRam} />
                <span style={{ fontSize: 13 }}>按内存</span>
              </Space>
              <Space size={4}>
                <Switch size="small" checked={byDisk} onChange={setByDisk} />
                <span style={{ fontSize: 13 }}>按硬盘</span>
              </Space>
            </Space>
          </Card>
        </Col>
      </Row>

      <Card
        size="small"
        title={
          <Space>
            <BarChartOutlined />
            <span>配置明细</span>
            <Tag color="blue">{data?.groups ?? 0} 种</Tag>
          </Space>
        }
        extra={
          <Space wrap>
            <Segmented
              size="small"
              value={sort}
              onChange={(v) => setSort(v as 'desc' | 'asc')}
              options={[
                { value: 'desc', label: '多 → 少' },
                { value: 'asc', label: '少 → 多' },
              ]}
            />
            <Dropdown.Button
              size="small"
              icon={<DownloadOutlined />}
              loading={exporting}
              onClick={() => exportFile('xlsx')}
              menu={{
                items: [
                  { key: 'xlsx', label: '导出 Excel（.xlsx）' },
                  { key: 'csv', label: '导出 CSV' },
                ],
                onClick: ({ key }) => exportFile(key as 'xlsx' | 'csv'),
              }}
            >
              导出
            </Dropdown.Button>
          </Space>
        }
      >
        <Table<ModelGroup>
          rowKey={(r) => [r.name, r.cpu, r.gpu, r.ram, r.disk].join('|')}
          size="middle"
          loading={isLoading}
          dataSource={items}
          columns={columns}
          scroll={{ x: 900 }}
          pagination={{
            pageSize: 50,
            showSizeChanger: true,
            showTotal: (t) => `共 ${t} 种配置`,
          }}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="库里还没有在库机器（入库后这里会自动统计）"
              />
            ),
          }}
          onRow={() => ({ style: { cursor: 'default' } })}
        />
        <div style={{ marginTop: 8, fontSize: 12, color: '#999' }}>
          「在库」= 状态为在库的机器；借出、送修、已售不在统计范围内。
          进度条长度按最多的那种配置为满格，右边是该配置的台数和占全库的比例。
          右上角切换「多 → 少 / 少 → 多」，点型号或成本表头也能按那列排序。
        </div>
      </Card>
    </div>
  );
}
