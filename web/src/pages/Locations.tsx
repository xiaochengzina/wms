import { useEffect, useMemo, useState } from 'react';
import {
  App as AntApp, Button, Card, Col, Empty, Form, Input, Modal, Row, Select, Space, Statistic, Table, Tag, Tooltip, Typography,
} from 'antd';
import { AppstoreAddOutlined, DeleteOutlined, PrinterOutlined, SwapOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDate, yuan } from '../api';
import { useAuth } from '../auth';
import { qtyColor } from '../utils';
import { buildSpec, PrintLabel, type LabelData } from '../components/SerialLabel';
import { LABEL } from '../label';import type { ScreenData, SerialItem } from '../types';
import { SERIAL_STATUS } from '@shared/constants';

export default function Locations() {
  const { can } = useAuth();
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();

  const [warehouseId, setWarehouseId] = useState<string>();
  const [activeId, setActiveId] = useState<string>();
  const [selected, setSelected] = useState<string[]>([]);
  const [moveOpen, setMoveOpen] = useState(false);
  const [targetId, setTargetId] = useState<string>();
  const [moving, setMoving] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm] = Form.useForm();
  const [printData, setPrintData] = useState<LabelData | null>(null);

  const screen = useQuery({
    queryKey: ['screen'],
    queryFn: () => api.get<ScreenData>('/stock/screen'),
    refetchInterval: 30_000,
  });

  const allLocations = screen.data?.locations ?? [];
  const activeWarehouseId = warehouseId ?? screen.data?.warehouses?.[0]?.id;
  const locations = useMemo(
    () => allLocations.filter((l) => l.warehouseId === activeWarehouseId),
    [allLocations, activeWarehouseId],
  );
  const active = locations.find((l) => l.id === activeId);

  useEffect(() => {
    if (!activeId && locations.length > 0) setActiveId(locations[0].id);
  }, [locations, activeId]);

  const machines = useQuery({
    queryKey: ['loc-machines', activeId],
    queryFn: () => api.get<{ items: SerialItem[] }>('/stock/serials', { locationId: activeId, pageSize: 300 }),
    enabled: !!activeId,
  });

  useEffect(() => {
    if (!printData) return;
    const t = setTimeout(() => window.print(), 250);
    return () => clearTimeout(t);
  }, [printData]);

  const refresh = () => {
    screen.refetch();
    qc.invalidateQueries({ queryKey: ['loc-machines'] });
  };

  const submitMove = async () => {
    if (!targetId) return message.warning('请选择要移到的库位');
    setMoving(true);
    try {
      const res = await api.post<{ moved: number; location: { code: string } }>('/stock/move-location', {
        serialIds: selected,
        locationId: targetId,
      });
      message.success(`已把 ${res.moved} 台移到 ${res.location.code}`);
      setMoveOpen(false);
      setSelected([]);
      setTargetId(undefined);
      refresh();
    } catch (err: any) {
      message.error(err.message);
    } finally {
      setMoving(false);
    }
  };

  const confirmDelete = () => {
    if (!active) return;
    modal.confirm({
      title: `删除库位 ${active.code}？`,
      content: (
        <div>
          <div>删除后它会从库位分布里消失，编号「{active.code}」可以重新使用。</div>
          <div style={{ marginTop: 6, color: '#999', fontSize: 12 }}>
            库位上还有机器时不允许删除，请先把机器移到别的库位。
          </div>
        </div>
      ),
      okText: '确定删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await api.del(`/warehouses/${active.warehouseId}/locations/${active.id}`);
          message.success(`已删除库位 ${active.code}`);
          setActiveId(undefined);
          setSelected([]);
          screen.refetch();
        } catch (err: any) {
          message.error(err.message);
        }
      },
    });
  };

  const submitCreate = async () => {    const values = await createForm.validateFields();
    try {
      await api.post(`/warehouses/${activeWarehouseId}/locations`, values);
      message.success('库位已创建');
      setCreateOpen(false);
      createForm.resetFields();
      screen.refetch();
    } catch (err: any) {
      message.error(err.message);
    }
  };

  const rows = machines.data?.items ?? [];
  const totalQty = locations.reduce((s, l) => s + l.qty, 0);

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        <Space size={12} wrap>
          <Typography.Title level={4} style={{ margin: 0 }}>
            库位管理
          </Typography.Title>
          <Select
            style={{ width: 180 }}
            value={activeWarehouseId}
            onChange={(v) => {
              setWarehouseId(v);
              setActiveId(undefined);
              setSelected([]);
            }}
            options={(screen.data?.warehouses ?? []).map((w) => ({ value: w.id, label: `${w.name}（${w.qty} 台）` }))}
          />
          <Tag>{locations.length} 个库位 · {totalQty} 台在库</Tag>
        </Space>
        {can('warehouse:write') && (
          <Button icon={<AppstoreAddOutlined />} onClick={() => setCreateOpen(true)}>
            新建库位
          </Button>
        )}
      </div>

      <Row gutter={[16, 16]} style={{ marginBottom: 4 }}>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="库位总数" value={locations.length} suffix="个" />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="在用库位" value={locations.filter((l) => l.qty > 0).length} suffix="个" />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic
              title="空闲库位"
              value={locations.filter((l) => l.qty === 0).length}
              suffix="个"
              valueStyle={{ color: locations.some((l) => l.qty === 0) ? '#52c41a' : undefined }}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small">
            <Statistic title="在库机器" value={totalQty} suffix="台" />
          </Card>
        </Col>
      </Row>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card size="small" title="库位分布" extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>点库位查看机器</Typography.Text>}>
            {locations.length === 0 && <Empty description="还没有库位" />}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(112px, 1fr))', gap: 8 }}>
              {locations.map((l) => {
                const st = qtyColor(l.qty);
                const isActive = l.id === activeId;
                return (
                  <div
                    key={l.id}
                    onClick={() => {
                      setActiveId(l.id);
                      setSelected([]);
                    }}
                    style={{
                      ...st,
                      borderRadius: 8,
                      padding: '8px 10px',
                      cursor: 'pointer',
                      outline: isActive ? '2px solid #1668dc' : 'none',
                      outlineOffset: 1,
                    }}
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
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card
            size="small"
            title={active ? `库位 ${active.code}` : '库位明细'}
            extra={
              <Space>
                {can('stock:adjust') && (
                  <Button
                    size="small"
                    type="primary"
                    icon={<SwapOutlined />}
                    disabled={selected.length === 0}
                    onClick={() => setMoveOpen(true)}
                  >
                    移动{selected.length > 0 ? ` ${selected.length} 台` : ''}
                  </Button>
                )}
                {can('warehouse:write') && active && (
                  <Tooltip
                    title={
                      active.qty > 0
                        ? `库位上还有 ${active.qty} 台机器，先移走才能删除`
                        : `删除库位 ${active.code}`
                    }
                  >
                    <Button
                      size="small"
                      danger
                      type="text"
                      icon={<DeleteOutlined />}
                      disabled={active.qty > 0}
                      onClick={confirmDelete}
                    >
                      删除库位
                    </Button>
                  </Tooltip>
                )}
              </Space>
            }
          >
            {!active && <Empty description="请先选择库位" />}
            {active && (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {active.name} · 当前 {active.qty} 台
                </Typography.Text>
                <Table<SerialItem>
                  rowKey="id"
                  size="small"
                  style={{ marginTop: 8 }}
                  loading={machines.isLoading}
                  dataSource={rows}
                  pagination={false}
                  scroll={{ x: 760, y: 420 }}
                  rowSelection={{
                    selectedRowKeys: selected,
                    onChange: (keys) => setSelected(keys as string[]),
                  }}
                  locale={{ emptyText: '这个库位是空的' }}
                  columns={[
                    {
                      title: '序列号',
                      dataIndex: 'sn',
                      width: 150,
                      render: (v) => <span style={{ fontFamily: 'Consolas, monospace', fontSize: 12 }}>{v}</span>,
                    },
                    {
                      title: '型号',
                      render: (_, r) => (
                        <Tooltip title={buildSpec(r.product)}>
                          <div style={{ fontSize: 12 }}>{r.product?.name}</div>
                        </Tooltip>
                      ),
                    },
                    { title: '入库', dataIndex: 'inboundAt', width: 92, render: (v) => fmtDate(v).slice(5) },
                    {
                      title: '入库价',
                      dataIndex: 'costCents',
                      width: 88,
                      align: 'right',
                      render: (v) => <span style={{ fontSize: 12 }}>{v ? yuan(v) : '-'}</span>,
                    },
                    {
                      title: '备注',
                      dataIndex: 'remark',
                      width: 140,
                      ellipsis: true,
                      render: (v) =>
                        v ? (
                          <Tooltip title={v}>
                            <span style={{ fontSize: 12 }}>{v}</span>
                          </Tooltip>
                        ) : (
                          <span style={{ color: '#ddd' }}>—</span>
                        ),
                    },
                    {
                      title: '',
                      width: 56,
                      render: (_, r) => (
                        <Tooltip title={`打印 ${LABEL.widthMm}×${LABEL.heightMm}mm 标签`}>
                          <Button
                            size="small"
                            type="text"
                            icon={<PrinterOutlined />}
                            onClick={() =>
                              setPrintData({
                                sn: r.sn,
                                model: r.product?.name ?? '',
                                cpu: r.product?.cpu,
                                gpu: r.product?.gpu,
                                ram: r.product?.ram,
                                disk: r.product?.disk,
                                inboundAt: r.inboundAt,
                                priceYuan:
                                  r.product?.costCents != null ? r.product.costCents / 100 : null,
                              })
                            }
                          />
                        </Tooltip>
                      ),
                    },
                  ]}
                />
              </>
            )}
          </Card>
        </Col>
      </Row>

      {/* 移动库位 */}
      <Modal
        title={`移动 ${selected.length} 台机器`}
        open={moveOpen}
        onCancel={() => setMoveOpen(false)}
        onOk={submitMove}
        confirmLoading={moving}
        okText="确定移动"
        destroyOnClose
      >
        <div style={{ marginBottom: 12 }}>
          <Typography.Text type="secondary">从</Typography.Text>{' '}
          <Typography.Text strong>{active?.code}</Typography.Text>{' '}
          <Typography.Text type="secondary">移到</Typography.Text>
        </div>
        <Select
          style={{ width: '100%' }}
          placeholder="选择目标库位"
          value={targetId}
          onChange={setTargetId}
          options={locations
            .filter((l) => l.id !== activeId)
            .map((l) => ({ value: l.id, label: `${l.code}　${l.name}（现有 ${l.qty} 台）` }))}
        />
        <div style={{ marginTop: 12, color: '#999', fontSize: 12 }}>
          只改库位归属，不影响库存数量，也不需要重新入库。
        </div>
      </Modal>

      {/* 新建库位 */}
      <Modal
        title="新建库位"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => createForm.submit()}
        okText="创建"
        destroyOnClose
      >
        <Form form={createForm} layout="vertical" onFinish={submitCreate} style={{ marginTop: 12 }}>
          <Form.Item
            name="code"
            label="库位编码"
            rules={[{ required: true, message: '请输入编码' }]}
            extra="建议用 区-架-层，如 A-03-01"
          >
            <Input placeholder="A-03-01" />
          </Form.Item>
          <Form.Item name="name" label="库位名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="A区 3号架 1层" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 补打标签：渲染到 body 下的打印容器，打印时只打这一张 */}
      <PrintLabel data={printData} />
    </div>
  );
}
