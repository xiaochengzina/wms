import { useState } from 'react';
import {
  App as AntApp, Button, Card, Col, Form, Input, Modal, Row, Select, Space, Switch, Table, Tag, Typography,
} from 'antd';
import { KeyOutlined, UserAddOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDateTime } from '../api';
import { useAuth } from '../auth';
import { ROLES, ROLE_LABELS } from '@shared/constants';

interface UserRow {
  id: string;
  username: string;
  displayName: string;
  role: string;
  roleLabel?: string;
  active: boolean;
  createdAt: string;
  lastLoginAt?: string | null;
}

const ROLE_OPTIONS = ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] }));

const ROLE_DESC: Record<string, string> = {
  ADMIN: '全部权限',
  MANAGER: '除新建用户外的全部业务权限',
  WAREHOUSE: '出入库、库位移动、标签补打',
  SALES: '查看库存、开出库单',
  VIEWER: '只能查看，不能修改',
};

export default function Users() {
  const { can, user: me } = useAuth();
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [pwdUser, setPwdUser] = useState<UserRow | null>(null);
  const [form] = Form.useForm();
  const [pwdForm] = Form.useForm();

  const { data, isLoading } = useQuery({ queryKey: ['users'], queryFn: () => api.get<UserRow[]>('/users') });

  const save = useMutation({
    mutationFn: (v: any) => (editing ? api.put(`/users/${editing.id}`, v) : api.post('/users', v)),
    onSuccess: () => {
      message.success('已保存');
      setOpen(false);
      setEditing(null);
      form.resetFields();
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (e: any) => message.error(e.message),
  });

  const resetPwd = useMutation({
    mutationFn: (v: any) => api.post(`/users/${pwdUser!.id}/reset-password`, v),
    onSuccess: () => {
      message.success('密码已重置，该用户需要重新登录');
      setPwdUser(null);
      pwdForm.resetFields();
    },
    onError: (e: any) => message.error(e.message),
  });

  const writable = can('user:write');

  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          账号管理
        </Typography.Title>
        <Typography.Text type="secondary">给仓管、销售分别建账号，权限会自动按角色收窄</Typography.Text>
      </div>

      <Card
        size="small"
        extra={
          writable && (
            <Button
              type="primary"
              icon={<UserAddOutlined />}
              onClick={() => {
                setEditing(null);
                form.resetFields();
                form.setFieldsValue({ role: 'WAREHOUSE' });
                setOpen(true);
              }}
            >
              新增用户
            </Button>
          )
        }
      >
        <Table<UserRow>
          rowKey="id"
          size="middle"
          loading={isLoading}
          dataSource={data ?? []}
          pagination={false}
          scroll={{ x: 780 }}
          columns={[
            {
              title: '用户名',
              dataIndex: 'username',
              width: 160,
              render: (v, r) => (
                <Space>
                  <span>{v}</span>
                  {r.id === me?.id && <Tag color="blue">本人</Tag>}
                </Space>
              ),
            },
            { title: '姓名', dataIndex: 'displayName', width: 140 },
            {
              title: '角色',
              dataIndex: 'role',
              render: (v) => (
                <Space direction="vertical" size={0}>
                  <Tag color={v === 'ADMIN' ? 'red' : v === 'MANAGER' ? 'purple' : 'default'}>{ROLE_LABELS[v as keyof typeof ROLE_LABELS] ?? v}</Tag>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    {ROLE_DESC[v] ?? ''}
                  </Typography.Text>
                </Space>
              ),
            },
            { title: '状态', dataIndex: 'active', width: 90, render: (v) => (v ? <Tag color="success">启用</Tag> : <Tag>停用</Tag>) },
            { title: '最后登录', dataIndex: 'lastLoginAt', width: 170, render: (v) => fmtDateTime(v) },
            {
              title: '操作',
              width: 180,
              render: (_, r) =>
                writable ? (
                  <Space size={0}>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => {
                        setEditing(r);
                        form.setFieldsValue(r);
                        setOpen(true);
                      }}
                    >
                      编辑
                    </Button>
                    <Button size="small" type="link" icon={<KeyOutlined />} onClick={() => setPwdUser(r)}>
                      重置密码
                    </Button>
                  </Space>
                ) : null,
            },
          ]}
        />
      </Card>

      <Modal
        title={editing ? `编辑用户 ${editing.username}` : '新增用户'}
        open={open}
        onCancel={() => setOpen(false)}
        onOk={() => form.submit()}
        confirmLoading={save.isPending}
        destroyOnClose
      >
        <Form form={form} layout="vertical" onFinish={(v) => save.mutate(v)} style={{ marginTop: 12 }}>
          {!editing && (
            <Row gutter={12}>
              <Col span={12}>
                <Form.Item
                  name="username"
                  label="用户名"
                  rules={[
                    { required: true, message: '请输入用户名' },
                    { min: 3, message: '至少 3 位' },
                    { pattern: /^[a-zA-Z0-9_.-]+$/, message: '仅字母数字下划线' },
                  ]}
                >
                  <Input autoComplete="off" />
                </Form.Item>
              </Col>
              <Col span={12}>
                <Form.Item name="password" label="初始密码" rules={[{ required: true }, { min: 6, message: '至少 6 位' }]}>
                  <Input.Password autoComplete="new-password" />
                </Form.Item>
              </Col>
            </Row>
          )}
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="displayName" label="姓名" rules={[{ required: true, message: '必填' }]}>
                <Input />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="role" label="角色" rules={[{ required: true }]}>
                <Select options={ROLE_OPTIONS} />
              </Form.Item>
            </Col>
          </Row>
          {editing && (
            <Form.Item name="active" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          )}
        </Form>
      </Modal>

      <Modal
        title={`重置密码 · ${pwdUser?.displayName ?? ''}`}
        open={!!pwdUser}
        onCancel={() => setPwdUser(null)}
        onOk={() => pwdForm.submit()}
        confirmLoading={resetPwd.isPending}
        destroyOnClose
      >
        <Form form={pwdForm} layout="vertical" onFinish={(v) => resetPwd.mutate(v)} style={{ marginTop: 12 }}>
          <Form.Item name="password" label="新密码" rules={[{ required: true }, { min: 6, message: '至少 6 位' }]}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            重置后该用户的所有登录会立即失效。
          </Typography.Text>
        </Form>
      </Modal>
    </div>
  );
}
