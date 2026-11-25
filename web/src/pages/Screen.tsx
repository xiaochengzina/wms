import { useEffect, useMemo, useState } from 'react';
import {
  App as AntApp,
  Card,
  Col,
  Empty,
  Input,
  Modal,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  DatabaseOutlined,
  FieldTimeOutlined,
  LaptopOutlined,
  ScanOutlined,
  AppstoreOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate, fmtDateTime, yuan } from '../api';
import { qtyColor } from '../utils';
import type { ScreenData, SerialItem } from '../types';
import { SERIAL_STATUS } from '@shared/constants';

export default function Screen() {
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const [keyword, setKeyword] = useState('');
  const [locating, setLocating] = useState(false);
  const [hit, setHit] = useState<SerialItem | null>(null);
  const [miss, setMiss] = useState<string | null>(null);
  const [activeLoc, setActiveLoc] = useState<{ id: string; code: string; name: string } | null>(null);

  const { data, dataUpdatedAt, refetch, isFetching } = useQuery({
    queryKey: ['screen'],
    queryFn: () => api.get<ScreenData>('/stock/screen'),
    refetchInterval: 30_000,
  });

  const locSerials = useQuery({
    queryKey: ['loc-serials', activeLoc?.id],
    queryFn: () => api.get<{ items: SerialItem[]; total: number }>('/stock/serials', { locationId: activeLoc!.id, pageSize: 200 }),
    enabled: !!activeLoc,
  });

  const recent = useQuery({
    queryKey: ['screen-recent'],
    queryFn: () => api.get<{ items: any[] }>('/stock/ledger', { pageSize: 8 }),
    refetchInterval: 30_000,
  });

  const totals = data?.totals;

  const byWarehouse = useMemo(() => {
    const groups = new Map<string, { name: string; items: ScreenData['locations'] }>();
    for (const l of data?.locations ?? []) {
      const g = groups.get(l.warehouseId) ?? { name: l.warehouseName, items: [] };
      g.items.push(l);
      groups.set(l.warehouseId, g);
    }
    return Array.from(groups.entries()).map(([id, g]) => ({ id, ...g }));
  }, [data?.locations]);

  const locate = async (raw?: string) => {
    const sn = (raw ?? keyword).trim().toUpperCase();
    if (!sn) return;
    setLocating(true);
    setMiss(null);
    setHit(null);
    try {
      const res = await api.post<{ items: (SerialItem & { found: boolean })[] }>('/stock/resolve', { sns: [sn] });
      const item = res.items[0];
      if (!item?.found) setMiss(sn);
      else if (item.status !== 'IN_STOCK') setMiss(`${sn} 不在库（状态：${SERIAL_STATUS[item.status]?.label ?? item.status}）`);
      else setHit(item);
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setLocating(false);
      setKeyword('');
    }
  };

  return (
    <div>
      <Row gutter={[16, 16]}>
        <Col xs={12} md={6}>
          <Card>
            <Statistic title="在库机器" value={totals?.qty ?? 0} suffix="台" prefix={<DatabaseOutlined style={{ color: '#1668dc' }} />} />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card>
            <Statistic title="在库机型" value={totals?.productKinds ?? 0} suffix="种" prefix={<LaptopOutlined style={{ color: '#722ed1' }} />} />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card>
            <Statistic title="库位总数" value={totals?.locationCount ?? 0} suffix="个" prefix={<AppstoreOutlined style={{ color: '#52c41a' }} />} />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card>
            <Statistic title="外借未还" value={totals?.loaned ?? 0} suffix="台" prefix={<FieldTimeOutlined style={{ color: '#fa8c16' }} />} />
          </Card>
        </Col>
      </Row>

      <Card style={{ marginTop: 16 }}>
        <Space direction="vertical" style={{ width: '100%' }} size={4}>
          <Input.Search
            size="large"
            allowClear
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onSearch={(v) => locate(v)}
            enterButton={
              <Space size={4}>
                <ScanOutlined />
                定位库位
              </Space>
            }
            loading={locating}
            placeholder="扫码或输入序列号，回车即可查出这台机器在哪个库位"
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            数据每 30 秒自动刷新 · 最近更新 {dataUpdatedAt ? new Date(dataUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'}
            {isFetching ? ' · 刷新中…' : ''}
          </Typography.Text>
        </Space>
      </Card>

      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        <Col xs={24} lg={15}>
          <Card
            title="库位分布"
            extra={
              (totals?.unassigned ?? 0) > 0 ? (
                <Tag color="red">未归位 {totals?.unassigned} 台，请入库时指定库位</Tag>
              ) : (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  颜色越深 = 机器越多 · 点击可查看明细
                </Typography.Text>
              )
            }
            styles={{ body: { minHeight: 260 } }}
          >
            {byWarehouse.length === 0 && <Empty description="暂无库位" />}
            {byWarehouse.map((g) => (
              <div key={g.id} style={{ marginBottom: 16 }}>
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                  {g.name} · {g.items.reduce((s, x) => s + x.qty, 0)} 台
                </Typography.Text>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(108px, 1fr))', gap: 8, marginTop: 8 }}>
                  {g.items.map((l) => {
                    const st = qtyColor(l.qty);
                    return (
                      <div
                        key={l.id}
                        onClick={() => setActiveLoc({ id: l.id, code: l.code, name: l.name })}
                        style={{ ...st, borderRadius: 8, padding: '8px 10px', cursor: 'pointer' }}
                      >
                        <div style={{ fontSize: 12 }}>{l.code}</div>
                        <div style={{ fontSize: 20, fontWeight: 700, lineHeight: 1.2 }}>
                          {l.qty}
                          <span style={{ fontSize: 11, fontWeight: 400, marginLeft: 2 }}>台</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </Card>
        </Col>

        <Col xs={24} lg={9}>
          <Card
            title="在库机型"
            extra={
              <a onClick={() => navigate('/models')} style={{ fontSize: 12 }}>
                查看全部 →
              </a>
            }
          >
            {(data?.models ?? []).length === 0 && <Empty description="暂无在库机器" />}
            <Space direction="vertical" style={{ width: '100%' }} size={10}>
              {(data?.models ?? []).map((p) => {
                const max = Math.max(1, data?.models?.[0]?.qty ?? 1);
                const pct = Math.round((p.qty / max) * 100);
                return (
                  <div
                    key={`${p.name}|${p.cpu}|${p.gpu}`}
                    onClick={() => navigate('/models')}
                    style={{ cursor: 'pointer' }}
                    title="点击查看所有机型的配置明细"
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13 }}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {p.name}
                      </span>
                      <b style={{ color: '#1668dc' }}>{p.qty}</b>
                    </div>
                    <div
                      style={{
                        fontSize: 11,
                        color: '#999',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {[p.cpu, p.gpu || '核显'].filter(Boolean).join(' · ') || '—'}
                    </div>
                    <div style={{ height: 6, background: '#f0f0f0', borderRadius: 3, marginTop: 5 }}>
                      <div style={{ width: `${pct}%`, height: '100%', background: '#1668dc', borderRadius: 3 }} />
                    </div>
                  </div>
                );
              })}
              {(data?.modelsTotal ?? 0) > (data?.models ?? []).length && (
                <div style={{ fontSize: 12, color: '#999', textAlign: 'center' }}>
                  还有 {(data?.modelsTotal ?? 0) - (data?.models ?? []).length} 种配置，点「查看全部」
                </div>
              )}
              <div style={{ borderTop: '1px solid #f0f0f0', paddingTop: 10, display: 'flex', justifyContent: 'space-between' }}>
                <Typography.Text type="secondary">在库成本</Typography.Text>
                <Typography.Text strong>{yuan(totals?.valueCents)}</Typography.Text>
              </div>
            </Space>
          </Card>
        </Col>
      </Row>

      <Card title="最近出入库" style={{ marginTop: 16 }} size="small">
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          scroll={{ x: 720 }}
          dataSource={recent.data?.items ?? []}
          locale={{ emptyText: '暂无记录' }}
          columns={[
            { title: '时间', dataIndex: 'occurredAt', width: 150, render: (v) => fmtDateTime(v) },
            {
              title: '方向',
              dataIndex: 'direction',
              width: 80,
              render: (v) => (v === 'IN' ? <Tag color="green">入库</Tag> : <Tag color="orange">出库</Tag>),
            },
            { title: '商品', render: (_, r: any) => r.product?.name ?? '' },
            { title: '序列号', width: 170, render: (_, r: any) => <span style={{ fontFamily: 'Consolas, monospace' }}>{r.serial?.sn ?? '-'}</span> },
            { title: '单据号', dataIndex: 'bizNo', width: 160 },
          ]}
        />
      </Card>

      {/* 定位结果 */}
      <Modal
        open={!!hit || !!miss}
        onCancel={() => {
          setHit(null);
          setMiss(null);
        }}
        footer={null}
        width={520}
        centered
        destroyOnClose
      >
        {hit ? (
          <div style={{ textAlign: 'center', padding: '10px 0 6px' }}>
            <Typography.Text type="secondary" style={{ letterSpacing: 4 }}>
              这台机器在库位
            </Typography.Text>
            <div style={{ fontSize: 76, fontWeight: 800, color: '#1668dc', lineHeight: 1.1, letterSpacing: 4 }}>{hit.location?.code ?? '未归位'}</div>
            <div style={{ fontSize: 15, color: '#666', marginTop: 4 }}>{hit.location?.name}</div>
            <div style={{ marginTop: 18, fontSize: 14 }}>
              {hit.product?.name}
              <span style={{ margin: '0 10px', color: '#ddd' }}>|</span>
              <span style={{ fontFamily: 'Consolas, monospace' }}>{hit.sn}</span>
            </div>
            <div style={{ marginTop: 6, color: '#999', fontSize: 12 }}>
              {hit.warehouse?.name} · 入库 {fmtDate(hit.inboundAt)}
            </div>
          </div>
        ) : (
          <div style={{ textAlign: 'center', padding: '16px 0' }}>
            <div style={{ fontSize: 46, color: '#ff4d4f', fontWeight: 700 }}>未找到</div>
            <div style={{ marginTop: 8 }}>{miss}</div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              可能已出库，或者序列号输错了
            </Typography.Text>
          </div>
        )}
      </Modal>

      {/* 库位明细 */}
      <Modal
        open={!!activeLoc}
        onCancel={() => setActiveLoc(null)}
        footer={null}
        width={720}
        title={
          activeLoc && (
            <span>
              库位 <b style={{ color: '#1668dc' }}>{activeLoc.code}</b>
              <span style={{ color: '#999', fontWeight: 400, marginLeft: 8, fontSize: 13 }}>{activeLoc.name}</span>
            </span>
          )
        }
      >
        <Table
          size="small"
          rowKey="id"
          loading={locSerials.isLoading}
          pagination={false}
          dataSource={locSerials.data?.items ?? []}
          locale={{ emptyText: '这个库位目前是空的' }}
          columns={[
            { title: '序列号', dataIndex: 'sn', render: (v) => <span style={{ fontFamily: 'Consolas, monospace' }}>{v}</span> },
            { title: '型号', render: (_, r: any) => r.product?.name },
            { title: '入库日期', dataIndex: 'inboundAt', width: 120, render: (v) => fmtDate(v) },
          ]}
        />
      </Modal>
    </div>
  );
}
