import { useMemo, useState } from 'react';
import {
  App as AntApp, Button, Card, Col, DatePicker, Empty, Input, Modal, Row, Select, Space, Statistic, Table, Tag, Typography,
} from 'antd';
import { FieldTimeOutlined, ReloadOutlined, SearchOutlined, UndoOutlined, CalendarOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { api, fmtDate } from '../api';
import { useAuth } from '../auth';
import { useQueryClient } from '@tanstack/react-query';
import type { Paged, ScreenData } from '../types';

interface LoanRow {
  id: string;
  sn: string;
  status: string;
  kind: 'LOAN' | 'REPAIR';
  kindLabel: string;
  product?: { id: string; sku: string; name: string; cpu?: string; gpu?: string; ram?: string; disk?: string };
  orderNo?: string | null;
  borrowedAt?: string | null;
  dueDate?: string | null;
  overdue: boolean;
  overdueDays: number;
  daysLeft: number | null;
  dueSoon: boolean;
  customer?: string | null;
  customerPhone?: string | null;
  remark?: string;
}

interface LoanResp extends Paged<LoanRow> {
  summary: { total: number; loaned: number; repair: number; overdue: number; dueSoon: number; noDueDate: number };
}

export default function Loans() {
  const { can } = useAuth();
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [keyword, setKeyword] = useState('');
  const [overdueOnly, setOverdueOnly] = useState(false);

  const [returning, setReturning] = useState<LoanRow | null>(null);
  const [locationId, setLocationId] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [extending, setExtending] = useState<LoanRow | null>(null);
  const [newDue, setNewDue] = useState<dayjs.Dayjs | null>(null);

  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ['loans', page, pageSize, keyword, overdueOnly],
    queryFn: () =>
      api.get<LoanResp>('/loans', {
        page,
        pageSize,
        q: keyword || undefined,
        overdue: overdueOnly ? '1' : undefined,
      }),
  });

  const options = useQuery({
    queryKey: ['screen'],
    queryFn: () => api.get<ScreenData>('/stock/screen'),
    staleTime: 10_000,
  });

  const locationOptions = useMemo(
    () =>
      (options.data?.locations ?? []).map((l) => ({
        value: l.id,
        label: `${l.warehouseName} / ${l.code}（现有 ${l.qty} 台）`,
      })),
    [options.data],
  );

  const summary = data?.summary;

  const doReturn = async () => {
    if (!returning) return;
    const verb = returning.kind === 'REPAIR' ? '返库' : '归还';
    if (!locationId) return message.warning(`请选择${verb}到哪个库位`);
    setSaving(true);
    try {
      const res = await api.post<{ orderNo: string; sn: string; location: { code: string } }>(
        `/loans/${returning.id}/return`,
        { locationId },
      );
      message.success(`${res.sn} 已${verb}到 ${res.location.code}`);
      setReturning(null);
      setLocationId(undefined);
      refetch();
      options.refetch();
      qc.invalidateQueries({ queryKey: ['screen'] });
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const doExtend = async () => {
    if (!extending || !newDue) return;
    setSaving(true);
    try {
      await api.post(`/loans/${extending.id}/extend`, { dueDate: newDue.format('YYYY-MM-DD') });
      message.success(`已把 ${extending.sn} 的应还日期改到 ${newDue.format('YYYY-MM-DD')}`);
      setExtending(null);
      setNewDue(null);
      refetch();
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const statusCell = (r: LoanRow) => {
    if (r.overdue) return <Tag color="red">逾期 {r.overdueDays} 天</Tag>;
    if (r.dueDate && r.daysLeft !== null) {
      return <Tag color={r.daysLeft <= 3 ? 'orange' : 'blue'}>{r.daysLeft === 0 ? '今天到期' : `还剩 ${r.daysLeft} 天`}</Tag>;
    }
    return <Tag>未设应还日</Tag>;
  };

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        <div>
          <Typography.Title level={4} style={{ margin: 0 }}>
            待还清单
          </Typography.Title>
          <Typography.Text type="secondary">借出和送修的机器都在这儿 —— 两类都算外借未还，归还或返库后自动回到库位</Typography.Text>
        </div>
        <Button icon={<ReloadOutlined />} loading={isFetching} onClick={() => refetch()}>
          刷新
        </Button>
      </div>

      <Row gutter={[16, 16]} style={{ marginBottom: 14 }}>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="外借未还" value={summary?.total ?? 0} suffix="台" prefix={<FieldTimeOutlined style={{ color: '#1668dc' }} />} />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="借出中" value={summary?.loaned ?? 0} suffix="台" />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="送修中" value={summary?.repair ?? 0} suffix="台" />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="已逾期"
              value={summary?.overdue ?? 0}
              suffix="台"
              valueStyle={{ color: (summary?.overdue ?? 0) > 0 ? '#ff4d4f' : undefined }}
            />
          </Card>
        </Col>
      </Row>

      <Card
        size="small"
        extra={
          <Space wrap>
            <Input
              allowClear
              prefix={<SearchOutlined />}
              placeholder="序列号 / 型号 / 客户"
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
            <Button
              type={overdueOnly ? 'primary' : 'default'}
              danger={overdueOnly}
              onClick={() => {
                setPage(1);
                setOverdueOnly(!overdueOnly);
              }}
            >
              只看逾期
            </Button>
          </Space>
        }
      >
        <Table<LoanRow>
          rowKey="id"
          size="middle"
          loading={isLoading}
          dataSource={data?.items ?? []}
          scroll={{ x: 980 }}
          locale={{ emptyText: <Empty description="没有借出去的机器" /> }}
          pagination={{
            current: page,
            pageSize,
            total: data?.total ?? 0,
            showSizeChanger: true,
            showTotal: (t) => `共 ${t} 台`,
            onChange: (p, ps) => {
              setPage(p);
              setPageSize(ps);
            },
          }}
          columns={[
            { title: '状态', width: 120, render: (_, r) => statusCell(r) },
            {
              title: '类型',
              dataIndex: 'kindLabel',
              width: 80,
              render: (v, r) => <Tag color={r.kind === 'REPAIR' ? 'gold' : 'blue'}>{v}</Tag>,
            },
            {
              title: '序列号',
              dataIndex: 'sn',
              width: 170,
              render: (v) => <span style={{ fontFamily: 'Consolas, monospace' }}>{v}</span>,
            },
            {
              title: '型号',
              width: 200,
              render: (_, r) => (
                <div>
                  <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.product?.name}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {r.product?.sku}
                  </Typography.Text>
                </div>
              ),
            },
            {
              title: '借给',
              width: 160,
              render: (_, r) => (
                <div>
                  <div>{r.customer ?? '-'}</div>
                  {r.customerPhone && (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {r.customerPhone}
                    </Typography.Text>
                  )}
                </div>
              ),
            },
            { title: '借出日期', dataIndex: 'borrowedAt', width: 110, render: (v) => fmtDate(v) },
            { title: '应还日期', dataIndex: 'dueDate', width: 110, render: (v) => fmtDate(v) },
            { title: '原单号', dataIndex: 'orderNo', width: 150, render: (v) => v ?? '-' },
            {
              title: '操作',
              width: 150,
              fixed: 'right',
              render: (_, r) => (
                <Space size={0}>
                  {can('inbound:write') && (
                    <Button
                      size="small"
                      type="link"
                      icon={<UndoOutlined />}
                      onClick={() => {
                        setReturning(r);
                        setLocationId(undefined);
                        options.refetch();
                      }}
                    >
                      {r.kind === 'REPAIR' ? '返库' : '归还'}
                    </Button>
                  )}
                  {can('outbound:write') && r.kind === 'LOAN' && (
                    <Button
                      size="small"
                      type="link"
                      icon={<CalendarOutlined />}
                      onClick={() => {
                        setExtending(r);
                        setNewDue(r.dueDate ? dayjs(r.dueDate).add(30, 'day') : dayjs().add(30, 'day'));
                      }}
                    >
                      续借
                    </Button>
                  )}
                </Space>
              ),
            },
          ]}
        />
      </Card>

      {/* 归还 */}
      <Modal
        title={returning ? `${returning.kind === 'REPAIR' ? '维修返库' : '归还'} ${returning.sn}` : '归还'}
        open={!!returning}
        onCancel={() => setReturning(null)}
        onOk={doReturn}
        confirmLoading={saving}
        okText={returning?.kind === 'REPAIR' ? '确认返库' : '确认归还'}
        destroyOnClose
      >
        <div style={{ marginBottom: 12, color: '#666' }}>
          {returning?.product?.name}
          {returning?.customer && <span> · 借给 {returning.customer}</span>}
        </div>
        <Select
          style={{ width: '100%' }}
          showSearch
          optionFilterProp="label"
          placeholder={returning?.kind === 'REPAIR' ? '返库到哪个库位' : '归还到哪个库位'}
          value={locationId}
          onChange={setLocationId}
          options={locationOptions}
        />
        <div style={{ marginTop: 12, color: '#999', fontSize: 12 }}>
          确认后会自动生成一张「{returning?.kind === 'REPAIR' ? '维修返库' : '借出归还'}」入库单，机器回到在库状态并占用该库位。
        </div>
      </Modal>

      {/* 续借 */}
      <Modal
        title={extending ? `续借 ${extending.sn}` : '续借'}
        open={!!extending}
        onCancel={() => setExtending(null)}
        onOk={doExtend}
        confirmLoading={saving}
        okText="确认续借"
        destroyOnClose
      >
        <div style={{ marginBottom: 12, color: '#666' }}>
          当前应还日期：{extending?.dueDate ? fmtDate(extending.dueDate) : '未设置'}
        </div>
        <DatePicker
          style={{ width: '100%' }}
          value={newDue}
          onChange={(v) => setNewDue(v)}
          placeholder="选择新的应还日期"
        />
      </Modal>
    </div>
  );
}
