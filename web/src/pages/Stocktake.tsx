import { useEffect, useMemo, useState } from 'react';
import {
  App as AntApp, Button, Card, Col, Drawer, Empty, Form, Input, Modal, Row, Select, Space, Statistic, Table, Tag, Typography,
} from 'antd';
import { CheckCircleOutlined, PlusOutlined, ScanOutlined, StopOutlined, CameraOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDateTime } from '../api';
import { useAuth } from '../auth';
import { parseSn } from '../utils';
import { useIsMobile } from '../hooks/useIsMobile';
import CameraScanner from '../components/CameraScanner';
import type { Options, Paged } from '../types';

interface Stat {
  expected: number;
  scanned: number;
  scannedExpected: number;
  missing: number;
  extra: number;
}

interface StocktakeRow {
  id: string;
  code: string;
  status: string;
  warehouseName: string;
  locationCode: string | null;
  locationName: string | null;
  remark?: string | null;
  createdAt: string;
  finishedAt?: string | null;
  stat: Stat;
}

interface StocktakeItem {
  id: string;
  sn: string;
  productName?: string | null;
  expected: boolean;
  scannedAt?: string | null;
}

interface StocktakeDetail extends StocktakeRow {
  items: StocktakeItem[];
}

const STATUS: Record<string, { label: string; color: string }> = {
  DRAFT: { label: '进行中', color: 'processing' },
  DONE: { label: '已完成', color: 'success' },
  CANCELLED: { label: '已作废', color: 'default' },
};

export default function Stocktake() {
  const { can } = useAuth();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm] = Form.useForm();
  const [detailId, setDetailId] = useState<string | null>(null);
  const [snText, setSnText] = useState('');
  const [scanning, setScanning] = useState(false);
  const [filter, setFilter] = useState<'all' | 'missing' | 'extra' | 'scanned'>('all');
  const [scanOpen, setScanOpen] = useState(false);
  const isMobile = useIsMobile();

  const list = useQuery({
    queryKey: ['stocktakes', page, pageSize],
    queryFn: () => api.get<Paged<StocktakeRow>>('/stocktakes', { page, pageSize }),
  });

  const options = useQuery({ queryKey: ['options'], queryFn: () => api.get<Options>('/options') });

  const detail = useQuery({
    queryKey: ['stocktake', detailId],
    queryFn: () => api.get<StocktakeDetail>(`/stocktakes/${detailId}`),
    enabled: !!detailId,
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['stocktakes'] });
    if (detailId) qc.invalidateQueries({ queryKey: ['stocktake', detailId] });
  };

  const create = async (values: any) => {
    try {
      const st = await api.post<{ id: string; code: string }>('/stocktakes', values);
      message.success(`盘点单 ${st.code} 已创建`);
      setCreateOpen(false);
      createForm.resetFields();
      refresh();
      setDetailId(st.id);
    } catch (err: any) {
      message.error(err.message);
    }
  };

  const submitScan = async () => {
    if (!detailId) return;
    const sns = parseSn(snText);
    if (sns.length === 0) return message.warning('请先扫码或粘贴序列号');
    setScanning(true);
    try {
      const res = await api.post<{ updated: number; added: number; stat: Stat }>(`/stocktakes/${detailId}/scan`, { sns });
      const added = res.added;
      if (added > 0) {
        message.warning(`扫到 ${sns.length} 个，其中 ${added} 个不在应盘清单里（已记为"多出来"）`);
      } else {
        message.success(`已登记 ${res.updated} 台`);
      }
      setSnText('');
      qc.invalidateQueries({ queryKey: ['stocktake', detailId] });
      qc.invalidateQueries({ queryKey: ['stocktakes'] });
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setScanning(false);
    }
  };

  const finish = () => {
    if (!detailId) return;
    const s = detail.data?.stat;
    modal.confirm({
      title: '结束盘点？',
      content: s
        ? `应盘 ${s.expected} 台，已盘 ${s.scannedExpected} 台，未盘到 ${s.missing} 台，多出 ${s.extra} 台。结束后不能再扫码。`
        : '结束后不能再扫码。',
      okText: '结束盘点',
      cancelText: '再盘一会儿',
      onOk: async () => {
        try {
          await api.post(`/stocktakes/${detailId}/finish`);
          message.success('盘点已结束');
          refresh();
        } catch (err: any) {
          message.error(err.message);
        }
      },
    });
  };

  const cancelStocktake = (row: StocktakeRow) => {
    modal.confirm({
      title: `作废盘点单 ${row.code}？`,
      content: '作废只影响这张盘点单本身，不会改动任何库存数据。',
      okText: '确定作废',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await api.post(`/stocktakes/${row.id}/cancel`);
          message.success('已作废');
          refresh();
        } catch (err: any) {
          message.error(err.message);
        }
      },
    });
  };

  const locationOptions = useMemo(() => {
    const list: { value: string; label: string }[] = [];
    for (const w of options.data?.warehouses ?? []) {
      for (const l of w.locations ?? []) {
        list.push({ value: l.id, label: `${w.name} / ${l.code} ${l.name}` });
      }
    }
    return list;
  }, [options.data]);

  const st = detail.data;
  const items = st?.items ?? [];
  const filtered = items.filter((i) => {
    if (filter === 'missing') return i.expected && !i.scannedAt;
    if (filter === 'extra') return !i.expected;
    if (filter === 'scanned') return !!i.scannedAt;
    return true;
  });

  const resultTag = (i: StocktakeItem) => {
    if (!i.expected) return <Tag color="orange">多出来</Tag>;
    if (i.scannedAt) return <Tag color="green">已盘到</Tag>;
    return <Tag color="red">未盘到</Tag>;
  };

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <div>
          <Typography.Title level={4} style={{ margin: 0 }}>
            盘点
          </Typography.Title>
          <Typography.Text type="secondary">
            按库位或整仓建一张盘点单，把实物扫进去，系统对比出应盘和实盘 —— 只做对比，不改库存
          </Typography.Text>
        </div>
        {can('stock:adjust') && (
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
            新建盘点
          </Button>
        )}
      </div>

      <Card size="small">
        <Table<StocktakeRow>
          rowKey="id"
          size="middle"
          loading={list.isLoading}
          dataSource={list.data?.items ?? []}
          scroll={{ x: 900 }}
          locale={{ emptyText: <Empty description="还没有盘点记录" /> }}
          pagination={{
            current: page,
            pageSize,
            total: list.data?.total ?? 0,
            showSizeChanger: true,
            showTotal: (t) => `共 ${t} 张`,
            onChange: (p, ps) => {
              setPage(p);
              setPageSize(ps);
            },
          }}
          columns={[
            { title: '盘点单号', dataIndex: 'code', width: 160 },
            {
              title: '盘点范围',
              width: 200,
              render: (_, r) => (
                <span>
                  {r.warehouseName}
                  {r.locationCode ? ` / ${r.locationCode}` : '（全仓）'}
                </span>
              ),
            },
            {
              title: '状态',
              dataIndex: 'status',
              width: 100,
              render: (v) => <Tag color={STATUS[v]?.color}>{STATUS[v]?.label ?? v}</Tag>,
            },
            { title: '应盘', width: 70, align: 'right', render: (_, r) => `${r.stat.expected} 台` },
            { title: '已盘到', width: 80, align: 'right', render: (_, r) => `${r.stat.scannedExpected} 台` },
            {
              title: '未盘到',
              width: 80,
              align: 'right',
              render: (_, r) => (r.stat.missing > 0 ? <Tag color="red">{r.stat.missing}</Tag> : '0'),
            },
            {
              title: '多出来',
              width: 80,
              align: 'right',
              render: (_, r) => (r.stat.extra > 0 ? <Tag color="orange">{r.stat.extra}</Tag> : '0'),
            },
            { title: '创建时间', dataIndex: 'createdAt', width: 160, render: (v) => fmtDateTime(v) },
            {
              title: '操作',
              width: 160,
              render: (_, r) => (
                <Space size={0}>
                  <Button size="small" type="link" onClick={() => setDetailId(r.id)}>
                    {r.status === 'DRAFT' ? '继续盘点' : '查看'}
                  </Button>
                  {r.status !== 'CANCELLED' && can('stock:adjust') && (
                    <Button size="small" type="link" danger icon={<StopOutlined />} onClick={() => cancelStocktake(r)}>
                      作废
                    </Button>
                  )}
                </Space>
              ),
            },
          ]}
        />
      </Card>

      {/* 新建盘点 */}
      <Modal
        title="新建盘点"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => createForm.submit()}
        okText="开始盘点"
        destroyOnClose
      >
        <Form form={createForm} layout="vertical" onFinish={create} style={{ marginTop: 12 }}>
          <Form.Item name="warehouseId" label="仓库" rules={[{ required: true, message: '请选择仓库' }]}>
            <Select
              placeholder="选择仓库"
              options={(options.data?.warehouses ?? []).map((w) => ({ value: w.id, label: w.name }))}
              onChange={() => createForm.setFieldValue('locationId', undefined)}
            />
          </Form.Item>
          <Form.Item name="locationId" label="库位" extra="不选就是整仓盘点">
            <Select allowClear showSearch optionFilterProp="label" placeholder="选择库位（可留空）" options={locationOptions} />
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input placeholder="可选，如：月度盘点 / 抽盘" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 盘点详情 */}
      <Drawer
        title={st ? `盘点 ${st.code}` : '盘点详情'}
        open={!!detailId}
        width={isMobile ? '100%' : 860}
        onClose={() => {
          setDetailId(null);
          setSnText('');
          setFilter('all');
        }}
        destroyOnClose
        extra={
          st?.status === 'DRAFT' &&
          can('stock:adjust') && (
            <Button type="primary" icon={<CheckCircleOutlined />} onClick={finish}>
              结束盘点
            </Button>
          )
        }
      >
        {st && (
          <>
            <Row gutter={12} style={{ marginBottom: 14 }}>
              <Col xs={12} sm={6}>
                <Card size="small">
                  <Statistic title="应盘" value={st.stat.expected} suffix="台" />
                </Card>
              </Col>
              <Col xs={12} sm={6}>
                <Card size="small">
                  <Statistic title="已盘到" value={st.stat.scannedExpected} suffix="台" valueStyle={{ color: '#52c41a' }} />
                </Card>
              </Col>
              <Col xs={12} sm={6}>
                <Card size="small">
                  <Statistic
                    title="未盘到"
                    value={st.stat.missing}
                    suffix="台"
                    valueStyle={{ color: st.stat.missing > 0 ? '#ff4d4f' : undefined }}
                  />
                </Card>
              </Col>
              <Col xs={12} sm={6}>
                <Card size="small">
                  <Statistic
                    title="多出来"
                    value={st.stat.extra}
                    suffix="台"
                    valueStyle={{ color: st.stat.extra > 0 ? '#fa8c16' : undefined }}
                  />
                </Card>
              </Col>
            </Row>

            <div style={{ marginBottom: 10, color: '#999', fontSize: 12 }}>
              范围：{st.warehouseName}
              {st.locationCode ? ` / ${st.locationCode} ${st.locationName ?? ''}` : '（全仓）'} · 创建于 {fmtDateTime(st.createdAt)}
              {st.status !== 'DRAFT' && ` · ${STATUS[st.status]?.label ?? st.status}`}
            </div>

            {st.status === 'DRAFT' && can('stock:adjust') && (
              <Card size="small" style={{ marginBottom: 12 }} styles={{ body: { padding: 12 } }}>
                <Input.TextArea
                  autoFocus
                  value={snText}
                  onChange={(e) => setSnText(e.target.value)}
                  autoSize={{ minRows: 2, maxRows: 6 }}
                  placeholder="把光标放这里，逐台扫码；也可以一次粘贴多个序列号（换行/逗号分隔）"
                  style={{ fontFamily: 'Consolas, monospace', fontSize: 14 }}
                />
                <div style={{ marginTop: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    本次已填 {parseSn(snText).length} 个
                  </Typography.Text>
                  <Space size={8}>
                    <Button size="small" icon={<CameraOutlined />} onClick={() => setScanOpen(true)}>
                      相机扫码
                    </Button>
                    <Button type="primary" icon={<ScanOutlined />} loading={scanning} onClick={submitScan}>
                      登记
                    </Button>
                  </Space>
                </div>
              </Card>
            )}

            <Space style={{ marginBottom: 10 }} wrap>
              {[
                { key: 'all', label: `全部 ${items.length}` },
                { key: 'missing', label: `未盘到 ${st.stat.missing}` },
                { key: 'extra', label: `多出来 ${st.stat.extra}` },
                { key: 'scanned', label: `已盘到 ${st.stat.scanned}` },
              ].map((f) => (
                <Button
                  key={f.key}
                  size="small"
                  type={filter === f.key ? 'primary' : 'default'}
                  onClick={() => setFilter(f.key as any)}
                >
                  {f.label}
                </Button>
              ))}
            </Space>

            <Table<StocktakeItem>
              rowKey="id"
              size="small"
              dataSource={filtered}
              scroll={{ x: 560 }}
              pagination={{ pageSize: 50, showTotal: (t) => `共 ${t} 行` }}
              locale={{ emptyText: '没有符合条件的记录' }}
              columns={[
                {
                  title: '序列号',
                  dataIndex: 'sn',
                  width: 180,
                  render: (v) => <span style={{ fontFamily: 'Consolas, monospace' }}>{v}</span>,
                },
                { title: '型号', dataIndex: 'productName', render: (v) => v ?? <span style={{ color: '#bbb' }}>系统中无此机器</span> },
                { title: '结果', width: 100, render: (_, i) => resultTag(i) },
                { title: '扫码时间', dataIndex: 'scannedAt', width: 160, render: (v) => (v ? fmtDateTime(v) : '-') },
              ]}
            />
          </>
        )}
      </Drawer>

      <CameraScanner
        open={scanOpen}
        onClose={() => setScanOpen(false)}
        title="扫要盘点的机器"
        onDetect={(code) => setSnText((prev) => (prev ? `${prev}\n${code}` : code))}
      />
    </div>
  );
}
