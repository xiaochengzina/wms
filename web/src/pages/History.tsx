import { useState } from 'react';
import {
  App as AntApp, Button, Card, DatePicker, Input, Select, Space, Table, Tabs, Tag, Tooltip, Typography,
} from 'antd';
import { StopOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, fmtDateTime, yuan } from '../api';
import { useAuth } from '../auth';
import { ORDER_STATUS } from '@shared/constants';
import type { Paged } from '../types';

interface HistoryRow {
  id: string;
  direction: 'IN' | 'OUT';
  orderNo: string;
  type: string;
  typeLabel: string;
  status: string;
  bizDate: string;
  confirmedAt?: string | null;
  createdAt: string;
  totalQty: number;
  totalAmountCents: number;
  warehouse: string;
  operator: string;
  partner: string;
  productNames: string[];
  sns: string[];
  remark: string;
}

interface MoveRow {
  id: string;
  at: string;
  operator: string;
  from: string;
  to: string;
  count: number;
  sns: string[];
  warehouse: string;
}

function HistoryTab() {
  const { can } = useAuth();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [direction, setDirection] = useState('ALL');
  const [keyword, setKeyword] = useState('');
  const [range, setRange] = useState<[string, string] | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['history', page, pageSize, direction, keyword, range],
    queryFn: () =>
      api.get<Paged<HistoryRow>>('/history', {
        page,
        pageSize,
        direction,
        q: keyword || undefined,
        from: range?.[0],
        to: range?.[1],
      }),
  });

  const cancel = async (row: HistoryRow) => {
    const url = `/${row.direction === 'IN' ? 'inbound' : 'outbound'}/${row.id}/cancel`;
    try {
      await api.post(url);
      message.success('已作废，库存已自动回滚');
      qc.invalidateQueries({ queryKey: ['history'] });
      qc.invalidateQueries({ queryKey: ['screen'] });
    } catch (err: any) {
      message.error(err.message);
    }
  };

  return (
    <Card
      size="small"
      title="出入库记录"
      extra={
        <Space wrap>
          <Select
            style={{ width: 110 }}
            value={direction}
            onChange={(v) => {
              setPage(1);
              setDirection(v);
            }}
            options={[
              { value: 'ALL', label: '全部' },
              { value: 'IN', label: '只看入库' },
              { value: 'OUT', label: '只看出库' },
            ]}
          />
          <Input
            allowClear
            prefix={<span style={{ color: '#bbb' }}>🔍</span>}
            placeholder="单号 / SN / 型号"
            style={{ width: 200 }}
            onPressEnter={(e) => {
              setPage(1);
              setKeyword((e.target as HTMLInputElement).value);
            }}
            onChange={(e) => {
              if (!e.target.value) {
                setKeyword('');
                setPage(1);
              }
            }}
          />
          <DatePicker.RangePicker
            style={{ width: 240 }}
            onChange={(v) => {
              setPage(1);
              setRange(v && v[0] && v[1] ? [v[0].format('YYYY-MM-DD'), v[1].format('YYYY-MM-DD')] : null);
            }}
          />
        </Space>
      }
    >
      <Table<HistoryRow>
        rowKey="id"
        size="middle"
        loading={isLoading}
        dataSource={data?.items ?? []}
        scroll={{ x: 1280 }}
        pagination={{
          current: page,
          pageSize,
          total: data?.total ?? 0,
          showSizeChanger: true,
          showTotal: (t) => `共 ${t} 条`,
          onChange: (p, ps) => {
            setPage(p);
            setPageSize(ps);
          },
        }}
        columns={[
          {
            title: '时间',
            dataIndex: 'createdAt',
            width: 140,
            render: (v, r) => fmtDateTime(r.confirmedAt ?? v),
          },
          {
            title: '方向',
            dataIndex: 'direction',
            width: 70,
            render: (v) => (v === 'IN' ? <Tag color="green">入库</Tag> : <Tag color="orange">出库</Tag>),
          },
          { title: '单号', dataIndex: 'orderNo', width: 150 },
          { title: '类型', dataIndex: 'typeLabel', width: 90 },
          {
            title: '型号',
            width: 180,
            render: (_, r) => (
              <Tooltip title={r.productNames.join('、')}>
                <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {r.productNames[0] ?? '-'}
                  {r.productNames.length > 1 && <span style={{ color: '#999' }}> 等 {r.productNames.length} 种</span>}
                </div>
              </Tooltip>
            ),
          },
          {
            title: '序列号',
            width: 170,
            render: (_, r) => {
              const first = r.sns[0];
              if (!first) return <span style={{ color: '#ccc' }}>—</span>;
              return (
                <Tooltip title={r.sns.join('、')}>
                  <span style={{ fontFamily: 'Consolas, monospace', fontSize: 12 }}>
                    {first}
                    {r.sns.length > 1 && <span style={{ color: '#999' }}> +{r.sns.length - 1}</span>}
                  </span>
                </Tooltip>
              );
            },
          },
          { title: '数量', dataIndex: 'totalQty', width: 60, align: 'right', render: (v) => `${v} 台` },
          {
            title: '金额',
            dataIndex: 'totalAmountCents',
            width: 100,
            align: 'right',
            render: (v) => (v ? yuan(v) : '-'),
          },
          { title: '仓库', dataIndex: 'warehouse', width: 80 },
          { title: '操作人', dataIndex: 'operator', width: 90 },
          {
            title: '状态',
            dataIndex: 'status',
            width: 80,
            render: (v) => <Tag color={ORDER_STATUS[v]?.color}>{ORDER_STATUS[v]?.label ?? v}</Tag>,
          },
          {
            title: '操作',
            width: 70,
            fixed: 'right',
            render: (_, r) =>
              r.status !== 'CANCELLED' && can('inbound:write') ? (
                <Button
                  size="small"
                  type="link"
                  danger
                  icon={<StopOutlined />}
                  onClick={() =>
                    modal.confirm({
                      title: r.status === 'DRAFT' ? '作废这张单据？' : '撤销这条记录？',
                      content:
                        r.status === 'CONFIRMED'
                          ? '系统会自动反向冲销库存，并把机器恢复原状。如果这些机器之后又发生过别的业务，作废会被拒绝。'
                          : '作废后不可恢复。',
                      okText: '确定作废',
                      okButtonProps: { danger: true },
                      cancelText: '取消',
                      onOk: () => cancel(r),
                    })
                  }
                >
                  作废
                </Button>
              ) : null,
          },
        ]}
      />
    </Card>
  );
}

function MoveTab() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [keyword, setKeyword] = useState('');

  const { data, isLoading } = useQuery({
    queryKey: ['history-moves', page, pageSize, keyword],
    queryFn: () => api.get<Paged<MoveRow>>('/history/moves', { page, pageSize, q: keyword || undefined }),
  });

  return (
    <Card
      size="small"
      title="库位移动记录"
      extra={
        <Input
          allowClear
          placeholder="按 SN 或操作人搜索"
          style={{ width: 200 }}
          onPressEnter={(e) => {
            setPage(1);
            setKeyword((e.target as HTMLInputElement).value);
          }}
          onChange={(e) => {
            if (!e.target.value) {
              setKeyword('');
              setPage(1);
            }
          }}
        />
      }
    >
      <Table<MoveRow>
        rowKey="id"
        size="middle"
        loading={isLoading}
        dataSource={data?.items ?? []}
        pagination={{
          current: page,
          pageSize,
          total: data?.total ?? 0,
          showSizeChanger: true,
          showTotal: (t) => `共 ${t} 次`,
          onChange: (p, ps) => {
            setPage(p);
            setPageSize(ps);
          },
        }}
        columns={[
          { title: '时间', dataIndex: 'at', width: 160, render: (v) => fmtDateTime(v) },
          { title: '操作人', dataIndex: 'operator', width: 110 },
          { title: '从', dataIndex: 'from', width: 150 },
          {
            title: '',
            width: 40,
            render: () => <span style={{ color: '#bbb' }}>→</span>,
          },
          { title: '到', dataIndex: 'to', width: 150 },
          { title: '台数', dataIndex: 'count', width: 70, align: 'right', render: (v) => `${v} 台` },
          {
            title: '序列号',
            render: (_, r) => (
              <Tooltip title={r.sns.join('、')}>
                <span style={{ fontFamily: 'Consolas, monospace', fontSize: 12 }}>
                  {r.sns.slice(0, 3).join('、')}
                  {r.sns.length > 3 && <span style={{ color: '#999' }}> 等 {r.sns.length} 台</span>}
                </span>
              </Tooltip>
            ),
          },
          { title: '仓库', dataIndex: 'warehouse', width: 100 },
        ]}
      />
    </Card>
  );
}

export default function History() {
  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          历史记录
        </Typography.Title>
        <Typography.Text type="secondary">每一次入出库和库位移动都在这里，可按单号、SN、型号、日期查</Typography.Text>
      </div>
      <Tabs
        items={[
          { key: 'flows', label: '出入库记录', children: <HistoryTab /> },
          { key: 'moves', label: '库位移动记录', children: <MoveTab /> },
        ]}
      />
    </div>
  );
}
