import React, { useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  App as AntApp,
  Avatar,
  Button,
  Drawer,
  Dropdown,
  Flex,
  Form,
  Input,
  Layout,
  Menu,
  Modal,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import type { MenuProps } from 'antd';
import {
  AuditOutlined,
  BarChartOutlined,
  DesktopOutlined,
  ExportOutlined,
  FieldTimeOutlined,
  ImportOutlined,
  LaptopOutlined,
  LockOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ProfileOutlined,
  SearchOutlined,
  SettingOutlined,
  ShopOutlined,
  AppstoreOutlined,
  HistoryOutlined,
  TeamOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { useAuth } from '../auth';
import { api } from '../api';
import { useIsMobile } from '../hooks/useIsMobile';
import { useVersion } from '../version';
import { BRAND, SIDER_GRADIENT } from '../theme';

const { Header, Sider, Content } = Layout;

/** 导航唯一出处：路由、菜单、面包屑、权限共用一份配置 */
export interface NavItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  perm: string;
  group: string;
}

export const NAV: NavItem[] = [
  { key: '/screen', label: '库存大屏', icon: <DesktopOutlined />, perm: 'stock:read', group: '日常操作' },
  { key: '/inbound', label: '收货入库', icon: <ImportOutlined />, perm: 'inbound:read', group: '日常操作' },
  { key: '/outbound', label: '发货出库', icon: <ExportOutlined />, perm: 'outbound:read', group: '日常操作' },
  { key: '/query', label: '库位查询', icon: <SearchOutlined />, perm: 'stock:read', group: '日常操作' },
  { key: '/machine', label: '单据中心', icon: <ProfileOutlined />, perm: 'stock:read', group: '日常操作' },
  { key: '/loans', label: '待还清单', icon: <FieldTimeOutlined />, perm: 'stock:read', group: '日常操作' },
  { key: '/locations', label: '库位管理', icon: <AppstoreOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/stocktake', label: '库存盘点', icon: <AuditOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/history', label: '出入库记录', icon: <HistoryOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/models', label: '在库机型', icon: <BarChartOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/customers', label: '客户管理', icon: <ShopOutlined />, perm: 'partner:read', group: '基础资料' },
  { key: '/users', label: '账号管理', icon: <TeamOutlined />, perm: 'user:read', group: '系统' },
  { key: '/settings', label: '系统设置', icon: <SettingOutlined />, perm: 'setting:write', group: '系统' },
];

/** 侧栏分组顺序取自 NAV 首次出现的分组名，避免硬编码列表漏掉新分组 */
const GROUP_ORDER = Array.from(new Set(NAV.map((n) => n.group)));

function useNavGroups(): MenuProps['items'] {
  const { can } = useAuth();
  return useMemo(() => {
    const groups: MenuProps['items'] = [];
    for (const name of GROUP_ORDER) {
      const children = NAV.filter((n) => n.group === name && can(n.perm)).map((n) => ({
        key: n.key,
        icon: n.icon,
        label: n.label,
      }));
      if (children.length) groups.push({ key: `g-${name}`, type: 'group', label: name, children });
    }
    return groups;
  }, [can]);
}

export default function AppShell({ children }: { children: React.ReactNode }) {
  const { user, roleLabel, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { message, modal } = AntApp.useApp();
  const { token } = theme.useToken();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('wms.sider.collapsed') === '1');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [pwdForm] = Form.useForm();
  const isMobile = useIsMobile();
  const version = useVersion();
  const items = useNavGroups();

  const current = NAV.find((n) => location.pathname === n.key) ?? NAV.find((n) => location.pathname.startsWith(n.key));

  const toggleCollapsed = () => {
    setCollapsed((c) => {
      localStorage.setItem('wms.sider.collapsed', c ? '0' : '1');
      return !c;
    });
  };

  const onMenuClick = ({ key }: { key: string }) => {
    navigate(key);
    setDrawerOpen(false);
  };

  const changePassword = async () => {
    const values = await pwdForm.validateFields();
    try {
      await api.post('/auth/change-password', values);
      message.success('密码已修改');
      setPwdOpen(false);
      pwdForm.resetFields();
    } catch (err) {
      message.error((err as Error).message);
    }
  };

  const confirmLogout = () => {
    modal.confirm({
      title: '退出登录',
      content: '确定要退出当前账号吗？',
      okText: '退出',
      okButtonProps: { danger: true },
      cancelText: '取消',
      centered: true,
      onOk: async () => {
        await logout();
        message.success('已退出登录');
      },
    });
  };

  const logo = (
    <div className="wms-logo" style={{ justifyContent: collapsed && !isMobile ? 'center' : 'flex-start' }}>
      <span className="wms-logo-badge">
        <LaptopOutlined />
      </span>
      {!(collapsed && !isMobile) && (
        <div>
          <div className="wms-logo-title">笔记本仓库</div>
          <div className="wms-logo-sub">WMS · WAREHOUSE</div>
        </div>
      )}
    </div>
  );

  const menu = (
    <Menu
      theme="dark"
      mode="inline"
      selectedKeys={[current?.key ?? '']}
      items={items}
      onClick={onMenuClick}
    />
  );

  const footerVersion = (mini: boolean) =>
    version && (
      <div
        style={{
          padding: '10px 16px',
          color: 'rgba(255,255,255,0.35)',
          fontSize: 12,
          textAlign: mini ? 'center' : 'left',
          borderTop: '1px solid rgba(255,255,255,0.07)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
        }}
      >
        {mini ? `v${version}` : `WMS v${version}`}
      </div>
    );

  const userMenu: MenuProps = {
    items: [
      { key: 'screen', icon: <DesktopOutlined />, label: '库存大屏' },
      { key: 'pwd', icon: <LockOutlined />, label: '修改密码' },
      { type: 'divider' },
      { key: 'logout', icon: <LogoutOutlined />, label: '退出登录', danger: true },
    ],
    onClick: ({ key }) => {
      if (key === 'screen') navigate('/screen');
      if (key === 'pwd') setPwdOpen(true);
      if (key === 'logout') confirmLogout();
    },
  };

  return (
    <Layout style={{ minHeight: '100vh', background: BRAND.layoutBg }}>
      {!isMobile && (
        <Sider
          className={`wms-sider${collapsed ? ' wms-sider-collapsed' : ''}`}
          collapsible
          collapsed={collapsed}
          trigger={null}
          collapsedWidth={64}
          width={216}
          style={{
            position: 'sticky',
            top: 0,
            height: '100vh',
            overflow: 'hidden',
            background: SIDER_GRADIENT,
          }}
        >
          {logo}
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', paddingBlock: 4 }}>{menu}</div>
          {footerVersion(collapsed)}
        </Sider>
      )}

      {isMobile && (
        <Drawer
          placement="left"
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          size={232}
          closable={false}
          styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', background: SIDER_GRADIENT } }}
        >
          {logo}
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>{menu}</div>
          {footerVersion(false)}
        </Drawer>
      )}

      <Layout style={{ background: 'transparent', minWidth: 0 }}>
        <Header className="wms-header">
          <Flex align="center" gap={4} style={{ minWidth: 0 }}>
            <Button
              type="text"
              aria-label="切换菜单"
              icon={isMobile || collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              onClick={() => (isMobile ? setDrawerOpen(true) : toggleCollapsed())}
            />
            {current && (
              <Typography.Text strong style={{ fontSize: 15 }} ellipsis>
                {current.group}
                <Typography.Text type="secondary" style={{ margin: '0 8px', fontWeight: 400 }}>
                  /
                </Typography.Text>
                {current.label}
              </Typography.Text>
            )}
          </Flex>
          <Flex align="center" gap={isMobile ? 8 : 14}>
            {!isMobile && roleLabel && <Tag color="blue" variant="filled">{roleLabel}</Tag>}
            <Tooltip title="库存大屏">
              <Button type="text" aria-label="库存大屏" icon={<DesktopOutlined />} onClick={() => navigate('/screen')} />
            </Tooltip>
            {/* 补打标签的入口搬到了「单据中心」：来找机器和补标签本来就是同一件事 */}
            <Dropdown menu={userMenu} placement="bottomRight">
              <Flex align="center" gap={8} style={{ cursor: 'pointer', padding: '4px 8px', borderRadius: 8 }}>
                <Avatar
                  size={30}
                  style={{ background: `linear-gradient(135deg, ${BRAND.primary}, ${BRAND.primaryBright})`, verticalAlign: 'middle' }}
                >
                  {user?.displayName?.slice(0, 1) ?? <UserOutlined />}
                </Avatar>
                {!isMobile && (
                  <Typography.Text style={{ fontSize: 13 }} strong>
                    {user?.displayName}
                  </Typography.Text>
                )}
              </Flex>
            </Dropdown>
          </Flex>
        </Header>

        <Content style={{ padding: isMobile ? 12 : 24, minWidth: 0 }}>{children}</Content>
      </Layout>

      <Modal
        title="修改密码"
        open={pwdOpen}
        onCancel={() => setPwdOpen(false)}
        onOk={changePassword}
        okText="确认修改"
        cancelText="取消"
        centered
        destroyOnHidden
        styles={{ body: { paddingTop: 8 } }}
      >
        <Form form={pwdForm} layout="vertical" autoComplete="off">
          <Form.Item name="oldPassword" label="原密码" rules={[{ required: true, message: '请输入原密码' }]}>
            <Input.Password autoComplete="current-password" prefix={<UserOutlined style={{ color: token.colorTextQuaternary }} />} />
          </Form.Item>
          <Form.Item
            name="newPassword"
            label="新密码"
            rules={[
              { required: true, message: '请输入新密码' },
              { min: 6, message: '密码至少 6 位' },
            ]}
          >
            <Input.Password autoComplete="new-password" prefix={<LockOutlined style={{ color: token.colorTextQuaternary }} />} />
          </Form.Item>
        </Form>
      </Modal>
    </Layout>
  );
}
