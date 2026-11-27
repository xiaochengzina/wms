import { useState } from 'react';
import {
  App as AntApp,
  Button,
  Card,
  Empty,
  Flex,
  Form,
  Input,
  Modal,
  Select,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api';
import type { Partner } from '../types';
import { useAuth } from '../auth';
import PageContainer from '../ui/PageContainer';
import { EmptyCell } from '../ui/Bits';
import { PAGINATION } from '@shared/constants';
import { stockKey } from '../queryKeys';

interface FilterValues {
  q?: string;
  active?: '1' | '0' | 'all';
}

interface FormValues {
  name: string;
  contact?: string;
  phone?: string;
  address?: string;
  remark?: string;
  active: boolean;
}

/**
 * 客户管理。
 *
 * 出库、借出、送修三种出库原因都必须挂客户，所以这里是客户档案的唯一入口。
 * 后端走既有的 /partners（往来单位），本页只认 CUSTOMER：列表把 BOTH 一起带出来，
 * 免得历史上建成"两者"的单位在出库下拉里能选、在这里却看不见。
 */
export default function Customers() {
  const { message, modal } = AntApp.useApp();
  const { can } = useAuth();
  const qc = useQueryClient();
  const canWrite = can('partner:write');

  const [filterForm] = Form.useForm<FilterValues>();
  const [filters, setFilters] = useState<FilterValues>({ active: '1' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);

  const [form] = Form.useForm<FormValues>();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Partner | null>(null);

  const list = useQuery({
    queryKey: ['partners', 'CUSTOMER', filters, page, pageSize],
    queryFn: () =>
      api.get<{ items: Partner[]; total: number }>('/partners', {
        type: 'CUSTOMER',
        q: filters.q?.trim() || undefined,
        active: filters.active ?? '1',
        page,
        pageSize,
      }),
  });

  const nextCode = useQuery({
    queryKey: ['partners-next-code'],
    queryFn: () => api.get<{ code: string }>('/partners/next-code', { type: 'CUSTOMER' }),
    enabled: open && !editing,
  });

  const save = useMutation({
    mutationFn: (v: FormValues) =>
      editing
        ? api.put(`/partners/${editing.id}`, v)
        : api.post('/partners', { ...v, type: 'CUSTOMER' }),
    onSuccess: () => {
      message.success(editing ? '客户资料已更新' : '客户已新建');
      setOpen(false);
      setEditing(null);
      form.resetFields();
      qc.invalidateQueries({ queryKey: ['partners'] });
      // 出库页的客户下拉吃的是 /options，新建完要让它一起失效，否则得刷新整页
      qc.invalidateQueries({ queryKey: stockKey('options') });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const toggleActive = useMutation({
    mutationFn: (v: { id: string; active: boolean; name: string }) => api.put(`/partners/${v.id}`, { active: v.active }),
    onSuccess: (_d, v) => {
      message.success(v.active ? `已启用「${v.name}」` : `已停用「${v.name}」，历史单据不受影响，但出库时不再能选它`);
      qc.invalidateQueries({ queryKey: ['partners'] });
      qc.invalidateQueries({ queryKey: stockKey('options') });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({ active: true });
    setOpen(true);
  };

  const openEdit = (row: Partner) => {
    setEditing(row);
    form.setFieldsValue({
      name: row.name,
      contact: row.contact ?? '',
      phone: row.phone ?? '',
      address: row.address ?? '',
      remark: row.remark ?? '',
      active: row.active,
    });
    setOpen(true);
  };

  const askToggle = (row: Partner) => {
    const turningOff = row.active;
    modal.confirm({
      title: turningOff ? `停用客户「${row.name}」？` : `重新启用客户「${row.name}」？`,
      content: turningOff
        ? '停用后出库、借出、送修的客户下拉里不再出现它；已经挂过该客户的单据和记录都保留。'
        : '启用后它会重新出现在客户下拉里。',
      okText: turningOff ? '确认停用' : '确认启用',
      okButtonProps: turningOff ? { danger: true } : undefined,
      cancelText: '返回',
      onOk: () => toggleActive.mutateAsync({ id: row.id, active: !row.active, name: row.name }),
    });
  };

  const columns = [
    {
      title: '客户名称',
      dataIndex: 'name',
      width: 240,
      fixed: 'left' as const,
      render: (v: string, r: Partner) => (
        <Flex vertical gap={2}>
          <Typography.Text strong>{v}</Typography.Text>
          <Typography.Text type="secondary" className="wms-num" style={{ fontSize: 12 }}>
            {r.code}
            {r.type === 'BOTH' ? ' · 同时是供应商' : ''}
          </Typography.Text>
        </Flex>
      ),
    },
    { title: '联系人', dataIndex: 'contact', width: 130, render: (v: string | null) => v || <EmptyCell /> },
    {
      title: '电话',
      dataIndex: 'phone',
      width: 160,
      render: (v: string | null) => (v ? <span className="wms-num">{v}</span> : <EmptyCell />),
    },
    {
      title: '地址',
      dataIndex: 'address',
      width: 240,
      ellipsis: { showTitle: false },
      render: (v: string | null) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />),
    },
    {
      title: '备注',
      dataIndex: 'remark',
      width: 200,
      ellipsis: { showTitle: false },
      render: (v: string | null) => (v ? <Tooltip title={v}>{v}</Tooltip> : <EmptyCell />),
    },
    {
      title: '状态',
      dataIndex: 'active',
      width: 90,
      align: 'center' as const,
      render: (v: boolean) => <Tag color={v ? 'success' : 'default'} variant="filled">{v ? '启用中' : '已停用'}</Tag>,
    },
    {
      title: '操作',
      width: 140,
      render: (_: unknown, r: Partner) =>
        canWrite ? (
          <Flex gap={4}>
            {/* Button type="link" 而不是 Typography.Link：后者渲染成没有 href 的 <a>，
                Tab 键聚焦不上去，键盘操作用不了「编辑 / 停用」。同 Loans、Outbound、
                Locations 的操作列（那边已经是 Button）。 */}
            <Button type="link" size="small" onClick={() => openEdit(r)}>
              编辑
            </Button>
            <Button
              type="link"
              size="small"
              danger={!!r.active}
              onClick={() => askToggle(r)}
            >
              {r.active ? '停用' : '启用'}
            </Button>
          </Flex>
        ) : (
          <EmptyCell />
        ),
    },
  ];

  return (
    <PageContainer
      title="客户管理"
      desc="出库、借出、送修都要挂客户，这里就是客户档案的唯一入口"
      extra={
        <Flex gap={8}>
          <Button icon={<ReloadOutlined />} loading={list.isFetching} onClick={() => list.refetch()}>
            刷新
          </Button>
          {canWrite && (
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              新增客户
            </Button>
          )}
        </Flex>
      }
    >
      <Card className="wms-card">
        <Form form={filterForm} layout="vertical" onFinish={(v) => { setFilters(v); setPage(1); }}>
          <Flex gap={12} wrap style={{ marginBottom: 12 }}>
            <Form.Item name="q" label="关键字" style={{ marginBottom: 0 }}>
              <Input
                allowClear
                placeholder="名称 / 编码 / 联系人 / 电话"
                style={{ width: 280 }}
                onPressEnter={() => filterForm.submit()}
              />
            </Form.Item>
            <Form.Item name="active" label="状态" style={{ marginBottom: 0 }}>
              <Select
                style={{ width: 140 }}
                options={[
                  { value: '1', label: '启用中' },
                  { value: '0', label: '已停用' },
                  { value: 'all', label: '全部' },
                ]}
              />
            </Form.Item>
          </Flex>
          <Flex gap={10} wrap align="center">
            <Button type="primary" icon={<SearchOutlined />} htmlType="submit">
              查询
            </Button>
            <Button
              onClick={() => {
                filterForm.resetFields();
                setFilters({ active: '1' });
                setPage(1);
              }}
            >
              重置
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              共 {list.data?.total ?? 0} 个客户
            </Typography.Text>
          </Flex>
        </Form>
      </Card>

      <Card className="wms-card" styles={{ body: { padding: 0 } }}>
        <Table<Partner>
          rowKey="id"
          size="middle"
          loading={list.isLoading}
          dataSource={list.data?.items ?? []}
          scroll={{ x: 1180 }}
          locale={{
            emptyText: list.isError ? (
              // 接口失败绝不能显示成"还没有客户"：那会让人以为档案被清空了，
              // 甚至去重建已经存在的客户，造成重复档案
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <Flex vertical align="center" gap={6}>
                    <Typography.Text type="danger">
                      客户列表没取到：{(list.error as Error)?.message ?? '网络或服务异常'}
                    </Typography.Text>
                    <Button size="small" onClick={() => list.refetch()}>
                      重试
                    </Button>
                  </Flex>
                }
              />
            ) : (
              <Empty
                description={
                  filters.q || filters.active === '0'
                    ? '没有符合条件的客户'
                    : '还没有客户 —— 出库、借出、送修都要选客户，先建一个吧'
                }
              />
            ),
          }}
          columns={columns}
          pagination={{
            current: page,
            pageSize,
            total: list.data?.total ?? 0,
            showSizeChanger: true,
            pageSizeOptions: PAGINATION.pageSizes,
            showTotal: (t) => `共 ${t} 条`,
            onChange: (p, s) => {
              setPage(p);
              setPageSize(s);
            },
          }}
        />
      </Card>

      <Modal
        open={open}
        title={editing ? `编辑客户「${editing.name}」` : '新增客户'}
        okText={editing ? '保存' : '创建客户'}
        cancelText="取消"
        confirmLoading={save.isPending}
        destroyOnHidden
        onCancel={() => {
          setOpen(false);
          setEditing(null);
        }}
        onOk={() => form.submit()}
      >
        <Form form={form} layout="vertical" onFinish={(v) => save.mutate(v)} style={{ marginTop: 12 }}>
          <Form.Item
            name="name"
            label="客户名称"
            rules={[{ required: true, message: '请填写客户名称' }, { max: 120, message: '名称最多 120 字' }]}
          >
            <Input placeholder="如 城东数码 / 张三" onPressEnter={() => form.submit()} />
          </Form.Item>
          {!editing && (
            <Typography.Text type="secondary" className="wms-num" style={{ fontSize: 12, marginBottom: 12, display: 'block' }}>
              编码自动生成：{nextCode.isFetching ? '计算中…' : (nextCode.data?.code ?? '…')}（保存时由服务端确定）
            </Typography.Text>
          )}
          <Flex gap={12} wrap>
            <Form.Item name="contact" label="联系人" style={{ minWidth: 180 }}>
              <Input placeholder="选填" />
            </Form.Item>
            <Form.Item name="phone" label="电话" style={{ minWidth: 180 }}>
              <Input placeholder="选填" />
            </Form.Item>
          </Flex>
          <Form.Item name="address" label="地址">
            <Input placeholder="选填" />
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input.TextArea rows={2} placeholder="选填，如结算方式、常配机型" />
          </Form.Item>
          {editing && (
            <Form.Item name="active" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          )}
        </Form>
      </Modal>
    </PageContainer>
  );
}
