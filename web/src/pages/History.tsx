import { useState } from 'react';
import {
  App as AntApp, Button, Card, DatePicker, Dropdown, Input, Select, Space, Table, Tabs, Tag, Tooltip, Typography,
} from 'antd';
import { DownloadOutlined, StopOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, fmtDateTime, yuan } from '../api';
import { useAuth } from '../auth';
import { INBOUND_TYPES, ORDER_STATUS, OUTBOUND_TYPES } from '@shared/constants';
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

/** 状态筛选：全部 / 排除已作废 / 只看已作废 */
const STATUS_OPTIONS = [
  { value: 'ALL', label: '全部状态' },
  { value: 'VALID', label: '排除已作废' },
  { value: 'CANCELLED', label: '只看已作废' },
];

/** 类型下拉：入库类型 + 出库类型 */
const TYPE_OPTIONS = [
  { value: 'ALL', label: '全部类型' },
  ...Object.entries(INBOUND_TYPES).map(([value, v]) => ({ value, label: `入库·${v.label}` })),
  ...Object.entries(OUTBOUND_TYPES).map(([value, v]) => ({ value, label: `出库·${v.label}` })),
];

/** 触发浏览器下载（用 fetch 是为了带上登录 Cookie，并能显示错误） */
async function downloadCsv(url: string, filename: string): Promise<number | null> {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    let msg = `导出失败（${res.status}）`;
    try {
      const body = await res.json();
      if (body?.message) msg = body.message;
    } catch {
      // 不是 JSON 就用默认提示
    }
    throw new Error(msg);
  }

  const total = Number(res.headers.get('X-Total-Rows')) || null;
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objectUrl);
  return total;
}

function HistoryTab() {
  const { can } = useAuth();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [direction, setDirection] = useState('ALL');
  const [status, setStatus] = useState('ALL');
  const [type, setType] = useState('ALL');
  const [keyword, setKeyword] = useState('');
  const [range, setRange] = useState<[string, string] | null>(null);
  const [exporting, setExporting] = useState(false);

  const filters = {
    direction,
    status,
    type: type === 'ALL' ? undefined : type,
    q: keyword || undefined,
    from: range?.[0],
    to: range?.[1],
  };

  const { data, isLoading } = useQuery({
    queryKey: ['history', page, pageSize, filters],
    queryFn: () => api.get<Paged<HistoryRow>>('/history', { page, pageSize, ...filters }),
  });

  const exportFile = async (kind: 'xlsx' | 'csv') => {
    setExporting(true);
    try {
      const params = new URLSearchParams();
      params.set('direction', direction);
      params.set('status', status);
      if (type !== 'ALL') params.set('type', type);
      if (keyword) params.set('q', keyword);
      if (range?.[0]) params.set('from', range[0]);
      if (range?.[1]) params.set('to', range[1]);

      const path = kind === 'xlsx' ? '/api/history/export.xlsx' : '/api/history/export';
      const n = await downloadCsv(
        `${path}?${params.toString()}`,
        `出入库记录-${dayjs().format('YYYYMMDD-HHmm')}.${kind}`,
      );
      message.success(n != null ? `已导出 ${n} 条记录` : '已导出');
    } catch (err: any) {
      message.error(err?.message ?? '导出失败');
    } finally {
      setExporting(false);
    }
  };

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

  const resetPage = () => setPage(1);

  return (
    <Card
      size="small"
      title="出入库记录"
      extra={
        <Space wrap>
          <Tooltip title="按业务方向筛选">
            <Select
              style={{ width: 108 }}
              value={direction}
              onChange={(v) => {
                resetPage();
                setDirection(v);
              }}
              options={[
                { value: 'ALL', label: '全部方向' },
                { value: 'IN', label: '只看入库' },
                { value: 'OUT', label: '只看出库' },
              ]}
            />
          </Tooltip>
          <Tooltip title="作废的单据默认也算在内，可以在这里排除掉">
            <Select
              style={{ width: 120 }}
              value={status}
              onChange={(v) => {
                resetPage();
                setStatus(v);
              }}
              options={STATUS_OPTIONS}
            />
          </Tooltip>
          <Select
            style={{ width: 130 }}
            value={type}
            onChange={(v) => {
              resetPage();
              setType(v);
            }}
            options={TYPE_OPTIONS}
          />
          <Input
            allowClear
            prefix={<span style={{ color: '#bbb' }}>🔍</span>}
            placeholder="单号 / SN / 型号"
            style={{ width: 180 }}
            onPressEnter={(e) => {
              resetPage();
              setKeyword((e.target as HTMLInputElement).value);
            }}
            onChange={(e) => {
              if (!e.target.value) {
                setKeyword('');
                resetPage();
              }
            }}
          />
          <DatePicker.RangePicker
            style={{ width: 230 }}
            onChange={(v) => {
              resetPage();
              setRange(v && v[0] && v[1] ? [v[0].format('YYYY-MM-DD'), v[1].format('YYYY-MM-DD')] : null);
            }}
          />
          <Tooltip title="把当前筛选条件下的全部记录导出（不受分页影响）">
            <Dropdown.Button
              icon={<DownloadOutlined />}
              loading={exporting}
              onClick={() => exportFile('xlsx')}
              menu={{
                items: [
                  { key: 'xlsx', label: '导出 Excel（.xlsx，推荐）' },
                  { key: 'csv', label: '导出 CSV（给脚本或别的软件用）' },
                ],
                onClick: ({ key }) => exportFile(key as 'xlsx' | 'csv'),
              }}
            >
              导出 Excel
            </Dropdown.Button>
          </Tooltip>
        </Space>
      }
    >
      <Table<HistoryRow>
        rowKey="id"
        size="middle"
        loading={isLoading}
        dataSource={data?.items ?? []}
        scroll={{ x: 1480 }}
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
            title: '业务日期',
            dataIndex: 'bizDate',
            width: 140,
            // 主显业务日期（补录的历史单靠它才是正确的时间顺序），
            // 下面小字是真正录入系统的时间 —— 批量导入时全都一样，这是正常的
            render: (_v, r) => (
              <div>
                <div style={{ fontWeight: 600 }}>{String(r.bizDate).slice(0, 10)}</div>
                <div style={{ fontSize: 11, color: '#999' }}>
                  录入 {fmtDateTime(r.confirmedAt ?? r.createdAt).slice(5)}
                </div>
              </div>
            ),
          },
          {
            title: '方向',
            dataIndex: 'direction',
            width: 70,
            render: (v) => (v === 'IN' ? <Tag color="green">入库</Tag> : <Tag color="orange">出库</Tag>),
          },
          // 状态放在前面：已作废的单据是重点要看的，不能藏在右边要横向滚动才看见
          {
            title: '状态',
            dataIndex: 'status',
            width: 90,
            render: (v) => <Tag color={ORDER_STATUS[v]?.color}>{ORDER_STATUS[v]?.label ?? v}</Tag>,
          },
          { title: '单号', dataIndex: 'orderNo', width: 160 },
          { title: '类型', dataIndex: 'typeLabel', width: 95 },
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
            title: '备注',
            dataIndex: 'remark',
            width: 200,
            ellipsis: true,
            render: (v) => (v ? <Tooltip title={v}>{v}</Tooltip> : <span style={{ color: '#ccc' }}>—</span>),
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
  const { message } = AntApp.useApp();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [keyword, setKeyword] = useState('');
  const [range, setRange] = useState<[string, string] | null>(null);
  const [exporting, setExporting] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['history-moves', page, pageSize, keyword, range],
    queryFn: () =>
      api.get<Paged<MoveRow>>('/history/moves', {
        page,
        pageSize,
        q: keyword || undefined,
        from: range?.[0],
        to: range?.[1],
      }),
  });

  const exportFile = async (kind: 'xlsx' | 'csv') => {
    setExporting(true);
    try {
      const params = new URLSearchParams();
      if (keyword) params.set('q', keyword);
      if (range?.[0]) params.set('from', range[0]);
      if (range?.[1]) params.set('to', range[1]);
      const path = kind === 'xlsx' ? '/api/history/moves/export.xlsx' : '/api/history/moves/export';
      await downloadCsv(`${path}?${params.toString()}`, `库位移动记录-${dayjs().format('YYYYMMDD-HHmm')}.${kind}`);
      message.success('已导出');
    } catch (err: any) {
      message.error(err?.message ?? '导出失败');
    } finally {
      setExporting(false);
    }
  };

  return (
    <Card
      size="small"
      title="库位移动记录"
      extra={
        <Space wrap>
          <Input
            allowClear
            placeholder="按 SN 或操作人搜索"
            style={{ width: 180 }}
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
            style={{ width: 230 }}
            onChange={(v) => {
              setPage(1);
              setRange(v && v[0] && v[1] ? [v[0].format('YYYY-MM-DD'), v[1].format('YYYY-MM-DD')] : null);
            }}
          />
          <Dropdown.Button
            icon={<DownloadOutlined />}
            loading={exporting}
            onClick={() => exportFile('xlsx')}
            menu={{
              items: [
                { key: 'xlsx', label: '导出 Excel（.xlsx，推荐）' },
                { key: 'csv', label: '导出 CSV（给脚本或别的软件用）' },
              ],
              onClick: ({ key }) => exportFile(key as 'xlsx' | 'csv'),
            }}
          >
            导出 Excel
          </Dropdown.Button>
        </Space>
      }
    >
      <Table<MoveRow>
        rowKey="id"
        size="middle"
        loading={isLoading}
        dataSource={data?.items ?? []}
        scroll={{ x: 900 }}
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
        <Typography.Text type="secondary">
          每一次入出库和库位移动都在这里，可按单号、SN、型号、日期、状态查；筛选完点「导出」可以拿 Excel 打开
        </Typography.Text>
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
