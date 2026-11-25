import React, { useMemo, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
  Layout, Menu, Dropdown, Avatar, Space, Tag, Typography, Modal, Form, Input, App as AntApp, Result, Button, Drawer,
} from 'antd';
import {
  ExportOutlined,
  ImportOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  UserOutlined,
  LockOutlined,
  FundProjectionScreenOutlined,
  AppstoreOutlined,
  HistoryOutlined,
  TeamOutlined,
  SearchOutlined,
  FieldTimeOutlined,
  AuditOutlined,
  BarChartOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { useAuth } from './auth';
import { api } from './api';
import { useIsMobile } from './hooks/useIsMobile';
import { useVersion } from './version';
import ErrorBoundary from './components/ErrorBoundary';
import Login from './pages/Login';
import Screen from './pages/Screen';
import Inbound from './pages/Inbound';
import Outbound from './pages/Outbound';
import Locations from './pages/Locations';
import Query from './pages/Query';
import Loans from './pages/Loans';
import Stocktake from './pages/Stocktake';
import Settings from './pages/Settings';
import History from './pages/History';
import ModelStats from './pages/ModelStats';
import Users from './pages/Users';

const { Header, Sider, Content } = Layout;

const DAILY = [
  { key: '/screen', label: '库存大屏', icon: <FundProjectionScreenOutlined />, perm: 'stock:read' },
  { key: '/inbound', label: '入库', icon: <ImportOutlined />, perm: 'inbound:read' },
  { key: '/outbound', label: '出库', icon: <ExportOutlined />, perm: 'outbound:read' },
  { key: '/query', label: '库位查询', icon: <SearchOutlined />, perm: 'stock:read' },
  { key: '/loans', label: '待还清单', icon: <FieldTimeOutlined />, perm: 'stock:read' },
];

const MANAGE_ITEMS = [
  { key: '/locations', label: '库位管理', icon: <AppstoreOutlined />, perm: 'stock:read' },
  { key: '/stocktake', label: '盘点', icon: <AuditOutlined />, perm: 'stock:read' },
  { key: '/history', label: '历史记录', icon: <HistoryOutlined />, perm: 'stock:read' },
  { key: '/models', label: '在库机型', icon: <BarChartOutlined />, perm: 'stock:read' },
  { key: '/users', label: '账号管理', icon: <TeamOutlined />, perm: 'user:read' },
  { key: '/settings', label: '系统设置', icon: <SettingOutlined />, perm: 'setting:write' },
];

const TITLES: Record<string, string> = {
  '/screen': '库存大屏',
  '/inbound': '收货入库',
  '/outbound': '发货出库',
  '/query': '库位查询',
  '/loans': '待还清单',
  '/locations': '库位管理',
  '/stocktake': '盘点',
  '/history': '历史记录',
  '/models': '在库机型统计',
  '/users': '账号管理',
  '/settings': '系统设置',
};

function Shell() {
  const { user, roleLabel, can, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { message } = AntApp.useApp();
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [pwdForm] = Form.useForm();
  const isMobile = useIsMobile();
  const version = useVersion();

  const items = useMemo(() => {
    const daily = DAILY.filter((n) => can(n.perm)).map((n) => ({ key: n.key, icon: n.icon, label: n.label }));
    const manage = MANAGE_ITEMS.filter((n) => can(n.perm)).map((n) => ({ key: n.key, icon: n.icon, label: n.label }));
    const groups: any[] = [{ type: 'group', label: '日常操作', children: daily }];
    if (manage.length) groups.push({ type: 'group', label: '管理', children: manage });
    return groups;
  }, [can]);

  const selectedKey = [...DAILY, ...MANAGE_ITEMS].find((n) => location.pathname.startsWith(n.key))?.key ?? '/screen';

  const logoNode = (mini: boolean) => (
    <div
      style={{
        height: 56,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: '#fff',
        fontWeight: 600,
        fontSize: mini ? 14 : 15,
        letterSpacing: 1,
        borderBottom: '1px solid rgba(255,255,255,0.1)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
      }}
    >
      {mini ? 'WMS' : '笔记本仓库'}
    </div>
  );

  const menuNode = (
    <Menu
      theme="dark"
      mode="inline"
      selectedKeys={[selectedKey]}
      items={items}
      onClick={({ key }) => {
        navigate(key);
        setDrawerOpen(false);
      }}
    />
  );

  const changePassword = async () => {
    const values = await pwdForm.validateFields();
    try {
      await api.post('/auth/change-password', values);
      message.success('密码已修改');
      setPwdOpen(false);
      pwdForm.resetFields();
    } catch (err: any) {
      message.error(err.message);
    }
  };

  return (
    <Layout style={{ minHeight: '100vh' }}>
      {!isMobile && (
        <Sider
          collapsible
          collapsed={collapsed}
          trigger={null}
          width={200}
          theme="dark"
          // 固定在视口高度：菜单长了内部滚动，版本号始终贴在左下角
          style={{ position: 'sticky', top: 0, height: '100vh', overflow: 'hidden' }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
            {logoNode(collapsed)}
            <div style={{ flex: 1, overflowY: 'auto' }}>{menuNode}</div>
            <div
              style={{
                padding: '10px 16px',
                color: 'rgba(255,255,255,0.38)',
                fontSize: 12,
                textAlign: collapsed ? 'center' : 'left',
                borderTop: '1px solid rgba(255,255,255,0.08)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
              }}
            >
              {version ? `v${version}` : ''}
            </div>
          </div>
        </Sider>
      )}

      {/* 手机上侧边栏放不下，改成抽屉菜单 */}
      {isMobile && (
        <Drawer
          placement="left"
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          width={220}
          closable={false}
          styles={{ body: { padding: 0, background: '#001529' } }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
            {logoNode(false)}
            <div style={{ flex: 1, overflowY: 'auto' }}>{menuNode}</div>
            <div
              style={{
                padding: '10px 16px',
                color: 'rgba(255,255,255,0.38)',
                fontSize: 12,
                borderTop: '1px solid rgba(255,255,255,0.08)',
              }}
            >
              {version ? `v${version}` : ''}
            </div>
          </div>
        </Drawer>
      )}

      <Layout>
        <Header
          style={{
            padding: isMobile ? '0 10px' : '0 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid #f0f0f0',
            height: 56,
            lineHeight: '56px',
            background: '#fff',
          }}
        >
          <Space size={4}>
            <Button
              type="text"
              icon={isMobile || collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              onClick={() => (isMobile ? setDrawerOpen(true) : setCollapsed(!collapsed))}
            />
            <Typography.Text type="secondary" style={{ fontSize: isMobile ? 13 : 14 }}>
              {TITLES[location.pathname] ?? ''}
            </Typography.Text>
          </Space>
          <Space size={isMobile ? 6 : 16}>
            {!isMobile && <Tag color="blue">{roleLabel}</Tag>}
            <Dropdown
              menu={{
                items: [
                  { key: 'screen', icon: <FundProjectionScreenOutlined />, label: '打开库存大屏' },
                  { key: 'pwd', icon: <LockOutlined />, label: '修改密码' },
                  { type: 'divider' },
                  { key: 'logout', icon: <LogoutOutlined />, label: '退出登录', danger: true },
                ],
                onClick: async ({ key }) => {
                  if (key === 'screen') navigate('/screen');
                  if (key === 'pwd') setPwdOpen(true);
                  if (key === 'logout') {
                    await logout();
                    message.success('已退出登录');
                  }
                },
              }}
            >
              <Space style={{ cursor: 'pointer' }}>
                <Avatar size="small" icon={<UserOutlined />} style={{ background: '#1668dc' }} />
                {!isMobile && <Typography.Text>{user?.displayName}</Typography.Text>}
              </Space>
            </Dropdown>
          </Space>
        </Header>

        <Content style={{ padding: isMobile ? 10 : 18, overflow: 'auto' }}>
          <ErrorBoundary>
            <Routes>
            <Route path="/" element={<Navigate to="/screen" replace />} />
            <Route path="/screen" element={<Screen />} />
            <Route path="/inbound" element={<Inbound />} />
            <Route path="/outbound" element={<Outbound />} />
            <Route path="/query" element={<Query />} />
            <Route path="/loans" element={<Loans />} />
            <Route path="/locations" element={<Locations />} />
            <Route path="/stocktake" element={<Stocktake />} />
            <Route path="/history" element={<History />} />
            <Route path="/models" element={<ModelStats />} />
            <Route path="/users" element={<Users />} />
            <Route path="/settings" element={<Settings />} />
            <Route
              path="*"
              element={<Result status="404" title="页面不存在" extra={<Button onClick={() => navigate('/screen')}>返回大屏</Button>} />}
            />
          </Routes>
          </ErrorBoundary>
        </Content>
      </Layout>

      <Modal title="修改密码" open={pwdOpen} onCancel={() => setPwdOpen(false)} onOk={changePassword} okText="确认修改" destroyOnClose>
        <Form form={pwdForm} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item name="oldPassword" label="原密码" rules={[{ required: true, message: '请输入原密码' }]}>
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          <Form.Item name="newPassword" label="新密码" rules={[{ required: true, message: '请输入新密码' }, { min: 6, message: '至少 6 位' }]}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </Layout>
  );
}

export default function App() {
  const { user } = useAuth();
  if (!user) return <Login />;
  return <Shell />;
}
