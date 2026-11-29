import { useMemo, useState } from 'react';
import { tablePagination } from '../ui/pagination';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  Empty,
  Flex,
  Form,
  Input,
  Modal,
  Row,
  Select,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { TableProps } from 'antd';
import { KeyOutlined, ReloadOutlined, SearchOutlined, UserAddOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDateTime } from '../api';
import type { ApiError } from '../api';
import { useAuth } from '../auth';
import { PAGINATION, ROLES, ROLE_LABELS } from '@shared/constants';
import type { Role } from '@shared/constants';
import PageContainer from '../ui/PageContainer';
import { EmptyCell } from '../ui/Bits';

/** GET /users 返回的行（服务端按 createdAt 升序，附 roleLabel） */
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

/** 新建 / 编辑弹窗的表单值（对应 POST /users 与 PUT /users/:id 的入参） */
interface UserFormValues {
  username?: string;
  password?: string;
  displayName: string;
  role: Role;
}

interface FilterValues {
  q?: string;
  role?: Role;
  active?: 'active' | 'inactive';
}

const ROLE_OPTIONS = ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] }));

/** 角色一句话说明：弹窗选择时和表格角色列共用 */
const ROLE_DESC: Record<Role, string> = {
  ADMIN: '全部权限',
  MANAGER: '除新建用户外的全部业务权限',
  WAREHOUSE: '出入库、库位移动、标签补打',
  SALES: '查看库存、开出库单',
  VIEWER: '只能查看，不能修改',
};

const ROLE_TAG_COLOR: Record<Role, string> = {
  ADMIN: 'red',
  MANAGER: 'purple',
  WAREHOUSE: 'blue',
  SALES: 'cyan',
  VIEWER: 'default',
};

const roleLabel = (role: string) => ROLE_LABELS[role as Role] ?? role;

export default function Users() {
  const { message, modal } = AntApp.useApp();
  const qc = useQueryClient();
  const { can, user: me } = useAuth();
  const writable = can('user:write');

  const [filterForm] = Form.useForm<FilterValues>();
  const [filters, setFilters] = useState<FilterValues>({});
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGINATION.defaultPageSize);

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [pwdUser, setPwdUser] = useState<UserRow | null>(null);
  const [form] = Form.useForm<UserFormValues>();
  const [pwdForm] = Form.useForm<{ password: string }>();
  const pickedRole = Form.useWatch('role', form);

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['users'],
    queryFn: () =>
      api.get<UserRow[]>('/users').catch((err) => {
        message.error((err as ApiError).message);
        throw err;
      }),
  });

  /** /users 一次返回全量账号，筛选与分页在前端完成 */
  const rows = useMemo(() => {
    const q = (filters.q ?? '').trim().toLowerCase();
    return (data ?? []).filter((u) => {
      if (q && !`${u.username} ${u.displayName}`.toLowerCase().includes(q)) return false;
      if (filters.role && u.role !== filters.role) return false;
      if (filters.active === 'active' && !u.active) return false;
      if (filters.active === 'inactive' && u.active) return false;
      return true;
    });
  }, [data, filters]);

  const save = useMutation({
    mutationFn: (v: UserFormValues) =>
      editing
        ? api.put(`/users/${editing.id}`, { displayName: v.displayName, role: v.role })
        : api.post('/users', v),
    onSuccess: () => {
      message.success('已保存');
      form.resetFields();
      setOpen(false);
      setEditing(null);
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const toggleActive = useMutation({
    mutationFn: (v: { id: string; active: boolean }) => api.put(`/users/${v.id}`, { active: v.active }),
    onSuccess: (_d, v) => {
      message.success(v.active ? '已启用，该账号可以重新登录' : '已停用，该账号的全部登录会话已失效');
      qc.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  const resetPwd = useMutation({
    mutationFn: (v: { password: string }) =>
      api.post(`/users/${(pwdUser as UserRow).id}/reset-password`, v),
    onSuccess: () => {
      message.success('密码已重置，该用户需要重新登录');
      pwdForm.resetFields();
      setPwdUser(null);
    },
    onError: (err) => message.error((err as ApiError).message),
  });

  // 每次打开都显式同步一次表单：`key={editing.id}` + `initialValues` **挡不住这里**。
  // 那个 Form 用的是页面根上的外部实例（`Form.useForm()`），它的 store 不随弹窗子树重挂载而重置 ——
  // 于是"先编辑甲、取消，再编辑乙"时表单里留着甲的姓名与角色（2026-11-29 界面自检第一次跑到这条就抓出来），
  // 直接点保存就会把甲的值写给乙，而角色是带权限的字段。
  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({ username: '', password: '', displayName: '', role: 'WAREHOUSE' });
    setOpen(true);
  };

  const openEdit = (r: UserRow) => {
    setEditing(r);
    form.setFieldsValue({ displayName: r.displayName, role: r.role as Role });
    setOpen(true);
  };

  const closeEdit = () => {
    form.resetFields();
    setOpen(false);
    setEditing(null);
  };

  /** 重置密码属危险操作：先讲清后果，确认后再打开设新密码的弹窗 */
  const askResetPwd = (r: UserRow) => {
    modal.confirm({
      title: `重置密码 · ${r.displayName}`,
      content: `将为「${r.username}」设置新密码。重置后旧密码立即作废，该用户的所有登录会话失效，必须用新密码重新登录。确认继续？`,
      okText: '继续重置',
      onOk: () => setPwdUser(r),
    });
  };

  const askDisable = (r: UserRow) => {
    modal.confirm({
      title: `停用账号 · ${r.displayName}`,
      content: `停用后「${r.username}」将无法登录系统，其当前全部会话立即下线，直到被重新启用。确认停用？`,
      okText: '停用',
      okButtonProps: { danger: true },
      onOk: () => toggleActive.mutateAsync({ id: r.id, active: false }),
    });
  };

  const resetFilters = () => {
    filterForm.resetFields();
    setPage(1);
    setFilters({});
  };

  const isSelf = (r: UserRow) => r.id === me?.id;

  const columns: NonNullable<TableProps<UserRow>['columns']> = [
    {
      title: '用户名',
      dataIndex: 'username',
      width: 180,
      render: (v: string, r) => (
        <Flex align="center" gap={6}>
          <Typography.Text strong={isSelf(r)}>{v}</Typography.Text>
          {isSelf(r) && (
            <Tag color="blue" variant="filled">
              本人
            </Tag>
          )}
        </Flex>
      ),
    },
    { title: '姓名', dataIndex: 'displayName', width: 130 },
    {
      title: '角色',
      dataIndex: 'role',
      width: 230,
      render: (v: string, r) => (
        <Flex vertical gap={2} align="flex-start">
          <Tag color={ROLE_TAG_COLOR[v as Role] ?? 'default'} variant="filled" style={{ marginInlineEnd: 0 }}>
            {r.roleLabel ?? roleLabel(v)}
          </Tag>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {ROLE_DESC[v as Role] ?? ''}
          </Typography.Text>
        </Flex>
      ),
    },
    {
      title: '状态',
      dataIndex: 'active',
      width: 90,
      align: 'center',
      render: (v: boolean) => (v ? <Tag color="success">启用</Tag> : <Tag>停用</Tag>),
    },
    {
      title: '最后登录',
      dataIndex: 'lastLoginAt',
      width: 150,
      render: (v?: string | null) => (v ? <span className="wms-num">{fmtDateTime(v)}</span> : <EmptyCell />),
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      width: 150,
      render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span>,
    },
    {
      title: '操作',
      width: 210,
      fixed: 'right',
      render: (_, r) =>
        writable ? (
          <Flex gap={4}>
            <Button type="link" size="small" onClick={() => openEdit(r)}>
              编辑
            </Button>
            {r.active ? (
              !isSelf(r) && (
                <Button type="link" size="small" danger onClick={() => askDisable(r)}>
                  停用
                </Button>
              )
            ) : (
              <Button type="link" size="small" onClick={() => toggleActive.mutate({ id: r.id, active: true })}>
                启用
              </Button>
            )}
            <Button type="link" size="small" icon={<KeyOutlined />} onClick={() => askResetPwd(r)}>
              重置密码
            </Button>
          </Flex>
        ) : null,
    },
  ];

  const emptyDesc =
    (data?.length ?? 0) > 0
      ? '没有符合筛选条件的账号，试试清空关键字或放宽角色、状态'
      : '还没有任何账号，点击右上角「新增用户」创建第一个账号';

  return (
    <PageContainer
      title="账号管理"
      desc="给仓管、销售分别建账号，权限按角色自动收窄"
      extra={
        <>
          <Button icon={<ReloadOutlined />} loading={isFetching && !isLoading} onClick={() => refetch()}>
            刷新
          </Button>
          {writable && (
            <Button type="primary" icon={<UserAddOutlined />} onClick={openCreate}>
              新增用户
            </Button>
          )}
        </>
      }
    >
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form
          form={filterForm}
          layout="vertical"
          onFinish={(v) => {
            setPage(1);
            setFilters(v ?? {});
          }}
        >
          <Row gutter={[16, 0]}>
            <Col xs={24} md={10}>
              <Form.Item name="q" label="关键字">
                <Input autoComplete="off"
                  allowClear
                  placeholder="用户名或姓名，如 zhangsan / 张三"
                  onPressEnter={() => filterForm.submit()}
                />
              </Form.Item>
            </Col>
            <Col xs={12} md={6}>
              <Form.Item name="role" label="角色">
                <Select allowClear placeholder="全部角色" options={ROLE_OPTIONS} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6}>
              <Form.Item name="active" label="状态">
                <Select
                  allowClear
                  placeholder="全部状态"
                  options={[
                    { value: 'active', label: '已启用' },
                    { value: 'inactive', label: '已停用' },
                  ]}
                />
              </Form.Item>
            </Col>
          </Row>
          <Flex gap={12} align="center" wrap>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined />}>
              查询
            </Button>
            <Button icon={<ReloadOutlined />} onClick={resetFilters}>
              重置
            </Button>
          </Flex>
        </Form>
      </Card>

      <Card
        className="wms-card"
        title={
          <span>
            账号列表
            <Typography.Text type="secondary" style={{ fontSize: 13, marginLeft: 10, fontWeight: 400 }}>
              共 <b className="wms-num">{rows.length}</b> 个账号
            </Typography.Text>
          </span>
        }
        styles={{ body: rows.length || isLoading ? { padding: 0 } : { padding: 32 } }}
      >
        {!isLoading && rows.length === 0 ? (
          <Empty description={emptyDesc} />
        ) : (
          <Table<UserRow>
            rowKey="id"
            size="middle"
            loading={isLoading}
            dataSource={rows}
            scroll={{ x: 1140 }}
            columns={columns}
            pagination={tablePagination({ page, pageSize, total: rows.length, unit: '个账号', setPage, setPageSize })}
          />
        )}
      </Card>

      <Modal
        title={editing ? `编辑用户 · ${editing.username}` : '新增用户'}
        open={open}
        onCancel={closeEdit}
        onOk={() => form.submit()}
        okText="保存"
        confirmLoading={save.isPending}
        destroyOnHidden
        width={560}
      >
        <Form
          form={form}
          key={editing ? editing.id : 'create'}
          layout="vertical"
          style={{ marginTop: 12 }}
          initialValues={
            editing
              ? { displayName: editing.displayName, role: editing.role as Role }
              : { role: 'WAREHOUSE' }
          }
          onFinish={(v) => save.mutate(v)}
        >
          {!editing && (
            <Row gutter={12}>
              <Col xs={24} sm={12}>
                <Form.Item
                  name="username"
                  label="用户名"
                  rules={[
                    { required: true, message: '请输入用户名' },
                    { min: 3, message: '至少 3 位' },
                    { pattern: /^[a-zA-Z0-9_.-]+$/, message: '仅支持字母、数字、下划线、点和减号' },
                  ]}
                >
                  <Input autoComplete="off" placeholder="用于登录，如 zhangsan" />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12}>
                <Form.Item
                  name="password"
                  label="初始密码"
                  rules={[
                    { required: true, message: '请输入初始密码' },
                    { min: 6, message: '至少 6 位' },
                  ]}
                >
                  <Input.Password autoComplete="new-password" placeholder="至少 6 位" />
                </Form.Item>
              </Col>
            </Row>
          )}
          <Row gutter={12}>
            <Col xs={24} sm={12}>
              <Form.Item name="displayName" label="姓名" rules={[{ required: true, message: '请填写姓名' }]}>
                <Input autoComplete="off" placeholder="真实姓名" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item
                name="role"
                label="角色"
                rules={[{ required: true, message: '请选择角色' }]}
                extra={
                  editing && isSelf(editing)
                    ? '不能修改自己的角色'
                    : pickedRole
                      ? ROLE_DESC[pickedRole]
                      : undefined
                }
              >
                <Select
                  options={ROLE_OPTIONS}
                  disabled={!!editing && isSelf(editing)}
                  placeholder="选择角色"
                />
              </Form.Item>
            </Col>
          </Row>
          {editing && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              启用 / 停用请在列表操作列里确认执行：停用会把该账号的全部登录会话立即下线。
            </Typography.Text>
          )}
        </Form>
      </Modal>

      <Modal
        title={`重置密码 · ${pwdUser?.displayName ?? ''}`}
        open={!!pwdUser}
        onCancel={() => {
          pwdForm.resetFields();
          setPwdUser(null);
        }}
        onOk={() => pwdForm.submit()}
        okText="重置密码"
        okButtonProps={{ danger: true }}
        confirmLoading={resetPwd.isPending}
        destroyOnHidden
      >
        <Form form={pwdForm} layout="vertical" style={{ marginTop: 12 }} onFinish={(v) => resetPwd.mutate(v)}>
          <Form.Item
            name="password"
            label="新密码"
            rules={[
              { required: true, message: '请输入新密码' },
              { min: 6, message: '至少 6 位' },
            ]}
          >
            <Input.Password autoComplete="new-password" placeholder="至少 6 位" />
          </Form.Item>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            重置后「{pwdUser?.username}」的旧密码立即作废，该用户需要重新登录。
          </Typography.Text>
        </Form>
      </Modal>
    </PageContainer>
  );
}
