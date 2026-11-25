import { useMemo, useState } from 'react';
import {
  App as AntApp, Button, Card, Col, Empty, Form, Input, Row, Select, Space, Table, Tag, Tooltip, Typography,
} from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate, yuan } from '../api';
import type { Paged, SerialItem } from '../types';
import { SERIAL_STATUS } from '@shared/constants';

interface Filters {
  sn?: string;
  model?: string;
  cpu?: string;
  gpu?: string;
  memDisk?: string;
  status?: string;
}

export default function Query() {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const [filters, setFilters] = useState<Filters>({ status: 'IN_STOCK' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  /** 把「内存/硬盘」一栏拆成两个条件：16+512 → 内存 16、硬盘 512 */
  const params = useMemo(() => {
    const mem = (filters.memDisk ?? '').trim();
    let ram = mem;
    let disk: string | undefined;
    if (mem.includes('+')) {
      const [a, b] = mem.split('+');
      ram = a.trim();
      disk = b.trim();
    }
    return {
      page,
      pageSize,
      sn: filters.sn || undefined,
      model: filters.model || undefined,
      cpu: filters.cpu || undefined,
      gpu: filters.gpu || undefined,
      ram: ram || undefined,
      disk: disk || undefined,
      status: filters.status || 'IN_STOCK',
      sort: 'location',
    };
  }, [filters, page, pageSize]);

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['query-serials', params],
    queryFn: () => api.get<Paged<SerialItem>>('/stock/serials', params),
  });

  const submit = (values: Filters) => {
    setPage(1);
    setFilters(values);
  };

  const reset = () => {
    form.resetFields();
    form.setFieldsValue({ status: 'IN_STOCK' });
    setPage(1);
    setFilters({ status: 'IN_STOCK' });
  };

  const rows = data?.items ?? [];
  const locCount = new Set(rows.map((r) => r.location?.code ?? '未归位')).size;

  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          库位查询
        </Typography.Title>
        <Typography.Text type="secondary">
          按型号、配置或序列号查机器放在哪个库位；不填条件就是查看全部在库机器
        </Typography.Text>
      </div>

      <Card size="small" style={{ marginBottom: 14 }}>
        <Form form={form} layout="vertical" onFinish={submit} initialValues={{ status: 'IN_STOCK' }}>
          <Row gutter={12}>
            <Col xs={24} md={7}>
              <Form.Item name="model" label="型号" style={{ marginBottom: 8 }}>
                <Input allowClear placeholder="如 ThinkPad X1 Carbon" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={4}>
              <Form.Item name="cpu" label="CPU" style={{ marginBottom: 8 }}>
                <Input allowClear placeholder="如 i7-1365U" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={3}>
              <Form.Item name="gpu" label="显卡" style={{ marginBottom: 8 }}>
                <Input allowClear placeholder="如 核显" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={4}>
              <Form.Item name="memDisk" label="内存 / 硬盘" style={{ marginBottom: 8 }} tooltip="可以只填一个，也可以填 16+512 同时匹配">
                <Input allowClear placeholder="16+512" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={12} md={3}>
              <Form.Item name="sn" label="序列号" style={{ marginBottom: 8 }}>
                <Input allowClear placeholder="扫码或输入" onPressEnter={() => form.submit()} />
              </Form.Item>
            </Col>
            <Col xs={24} md={3}>
              <Form.Item name="status" label="状态" style={{ marginBottom: 8 }}>
                <Select
                  options={[
                    { value: 'IN_STOCK', label: '在库' },
                    { value: 'ALL', label: '全部状态' },
                    ...Object.entries(SERIAL_STATUS)
                      .filter(([k]) => k !== 'IN_STOCK')
                      .map(([k, v]) => ({ value: k, label: v.label })),
                  ]}
                />
              </Form.Item>
            </Col>
          </Row>
          <Space>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={isFetching}>
              查询
            </Button>
            <Button icon={<ReloadOutlined />} onClick={reset}>
              重置
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              共 <b>{data?.total ?? 0}</b> 台{rows.length > 0 && `，本页涉及 ${locCount} 个库位`}
            </Typography.Text>
          </Space>
        </Form>
      </Card>

      <Card size="small" styles={{ body: { padding: rows.length ? 0 : 24 } }}>
        {!isLoading && rows.length === 0 ? (
          <Empty description="没有符合条件的机器" />
        ) : (
          <Table<SerialItem>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: 1400 }}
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
              {
                title: '库位',
                dataIndex: 'location',
                width: 120,
                render: (_, r) =>
                  r.location ? (
                    <Tag color="blue" style={{ fontSize: 14, fontWeight: 600, padding: '2px 8px' }}>
                      {r.location.code}
                    </Tag>
                  ) : (
                    <Tag>未归位</Tag>
                  ),
              },
              {
                title: '序列号',
                dataIndex: 'sn',
                width: 170,
                render: (v) => <span style={{ fontFamily: 'Consolas, monospace' }}>{v}</span>,
              },
              {
                title: '型号',
                width: 220,
                render: (_, r) => <div>{r.product?.name}</div>,
              },
              { title: 'CPU', width: 130, render: (_, r) => r.product?.cpu || '-' },
              { title: '显卡', width: 100, render: (_, r) => r.product?.gpu || '-' },
              {
                title: '内存 / 硬盘',
                width: 130,
                render: (_, r) => [r.product?.ram, r.product?.disk].filter(Boolean).join(' / ') || '-',
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 90,
                render: (v) => <Tag color={SERIAL_STATUS[v]?.color}>{SERIAL_STATUS[v]?.label ?? v}</Tag>,
              },
              { title: '入库日期', dataIndex: 'inboundAt', width: 110, render: (v) => fmtDate(v) },
              {
                title: '入库价',
                dataIndex: 'costCents',
                width: 100,
                align: 'right',
                render: (v) => (v ? yuan(v) : '-'),
              },
              {
                title: '备注',
                dataIndex: 'remark',
                width: 200,
                ellipsis: true,
                render: (v) => (v ? <Tooltip title={v}>{v}</Tooltip> : <span style={{ color: '#ccc' }}>—</span>),
              },
              { title: '所在仓库', width: 110, render: (_, r) => r.warehouse?.name ?? '-' },
            ]}
          />
        )}
      </Card>
    </div>
  );
}
