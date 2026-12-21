/**
 * 账号管理
 *
 * 这个文件只管渲染：表格列、筛选卡、两个弹窗。取数、变更、危险确认、表单实例都在
 * [users/useUsersState.tsx](file:///D:/Dev/wms/web/src/pages/users/useUsersState.tsx)，
 * 角色那三张表在 `users/types.ts`。
 */
import {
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
import { fmtDateTime } from '../api';
import { useAuth } from '../auth';
import type { Role } from '@shared/constants';
import PageContainer from '../ui/PageContainer';
import { EmptyCell, LoadError } from '../ui/Bits';
import { tablePagination } from '../ui/pagination';
import { ROLE_DESC, ROLE_OPTIONS, ROLE_TAG_COLOR, roleLabel, type UserRow } from './users/types';
import { useUsersState } from './users/useUsersState';

export default function Users() {
  const s = useUsersState();
  const { can } = useAuth();
  const writable = can('user:write');

  const columns: NonNullable<TableProps<UserRow>['columns']> = [
    {
      title: '用户名',
      dataIndex: 'username',
      width: 180,
      render: (v: string, r) => (
        <Flex align="center" gap={6}>
          <Typography.Text strong={s.isSelf(r)}>{v}</Typography.Text>
          {s.isSelf(r) && (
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
      width: 180,
      render: (v?: string | null) => (v ? <span className="wms-num">{fmtDateTime(v)}</span> : <EmptyCell />),
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      width: 180,
      render: (v: string) => <span className="wms-num">{fmtDateTime(v)}</span>,
    },
    {
      title: '操作',
      width: 210,
      fixed: 'right',
      render: (_, r) =>
        writable ? (
          <Flex gap={4}>
            <Button type="link" size="small" onClick={() => s.openEdit(r)}>
              编辑
            </Button>
            {r.active ? (
              !s.isSelf(r) && (
                <Button type="link" size="small" danger onClick={() => s.askDisable(r)}>
                  停用
                </Button>
              )
            ) : (
              <Button type="link" size="small" onClick={() => s.enable(r)}>
                启用
              </Button>
            )}
            <Button type="link" size="small" icon={<KeyOutlined />} onClick={() => s.askResetPwd(r)}>
              重置密码
            </Button>
          </Flex>
        ) : null,
    },
  ];

  const emptyDesc =
    s.totalAccounts > 0
      ? '没有符合筛选条件的账号，试试清空关键字或放宽角色、状态'
      : '还没有任何账号，点击右上角「新增用户」创建第一个账号';

  return (
    <PageContainer
      title="账号管理"
      desc="给仓管、销售分别建账号，权限按角色自动收窄"
      extra={
        <>
          <Button icon={<ReloadOutlined />} loading={s.isFetching && !s.isLoading} onClick={() => s.refetch()}>
            刷新
          </Button>
          {writable && (
            <Button type="primary" icon={<UserAddOutlined />} onClick={s.openCreate}>
              新增用户
            </Button>
          )}
        </>
      }
    >
      <Card className="wms-card" styles={{ body: { paddingBottom: 12 } }}>
        <Form form={s.filterForm} layout="vertical" onFinish={s.onFilter}>
          <Row gutter={[16, 0]}>
            <Col xs={24} md={10}>
              <Form.Item name="q" label="关键字">
                <Input autoComplete="off"
                  allowClear
                  placeholder="用户名或姓名，如 zhangsan / 张三"
                  onPressEnter={() => s.filterForm.submit()}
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
            <Button icon={<ReloadOutlined />} onClick={s.resetFilters}>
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
              共 <b className="wms-num">{s.rows.length}</b> 个账号
            </Typography.Text>
          </span>
        }
        styles={{ body: s.rows.length || s.isLoading ? { padding: 0 } : { padding: 32 } }}
      >
        {/* 取数失败不能走"还没有任何账号，去新建第一个"——那会让人当场再建一个同名管理员 */}
        {s.isError ? (
          <LoadError what="账号列表" error={s.error} onRetry={s.retry} retrying={s.isLoading} />
        ) : !s.isLoading && s.rows.length === 0 ? (
          <Empty description={emptyDesc} />
        ) : (
          <Table<UserRow>
            rowKey="id"
            size="middle"
            loading={s.isLoading}
            dataSource={s.rows}
            scroll={{ x: 1200 }}
            columns={columns}
            pagination={tablePagination({
              page: s.page,
              pageSize: s.pageSize,
              total: s.rows.length,
              unit: '个账号',
              setPage: s.setPage,
              setPageSize: s.setPageSize,
            })}
          />
        )}
      </Card>

      <Modal
        title={s.editing ? `编辑用户 · ${s.editing.username}` : '新增用户'}
        open={s.open}
        onCancel={s.closeEdit}
        onOk={s.okUser}
        okText="保存"
        confirmLoading={s.savePending}
        destroyOnHidden
        width={560}
      >
        <Form
          form={s.form}
          key={s.editing ? s.editing.id : 'create'}
          layout="vertical"
          style={{ marginTop: 12 }}
          initialValues={
            s.editing
              ? { displayName: s.editing.displayName, role: s.editing.role as Role }
              : { role: 'WAREHOUSE' }
          }
          onFinish={s.saveUser}
        >
          {!s.editing && (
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
                  s.editing && s.isSelf(s.editing)
                    ? '不能修改自己的角色'
                    : s.pickedRole
                      ? ROLE_DESC[s.pickedRole]
                      : undefined
                }
              >
                <Select
                  options={ROLE_OPTIONS}
                  disabled={!!s.editing && s.isSelf(s.editing)}
                  placeholder="选择角色"
                />
              </Form.Item>
            </Col>
          </Row>
          {s.editing && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              启用 / 停用请在列表操作列里确认执行：停用会把该账号的全部登录会话立即下线。
            </Typography.Text>
          )}
        </Form>
      </Modal>

      <Modal
        title={`重置密码 · ${s.pwdUser?.displayName ?? ''}`}
        open={!!s.pwdUser}
        onCancel={s.closePwd}
        onOk={s.okPwd}
        okText="重置密码"
        okButtonProps={{ danger: true }}
        confirmLoading={s.resetPwdPending}
        destroyOnHidden
      >
        <Form form={s.pwdForm} layout="vertical" style={{ marginTop: 12 }} onFinish={s.savePwd}>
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
            重置后「{s.pwdUser?.username}」的旧密码立即作废，该用户需要重新登录。
          </Typography.Text>
        </Form>
      </Modal>
    </PageContainer>
  );
}
