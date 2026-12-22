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
  TableOutlined,
  TeamOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { useAuth } from '../auth';
import { api } from '../api';
import { useIsMobile } from '../hooks/useIsMobile';
import { useVersion } from '../version';
import { BRAND, SIDER_GRADIENT } from '../theme';
import { validateOrNone } from '../utils';
import type { Permission } from '@shared/constants';

const { Header, Sider, Content } = Layout;

/**
 * 侧栏折叠态存 localStorage，但**读写都可能抛**：浏览器设成"阻止所有站点数据"时
 * 访问 `localStorage` 直接 SecurityError（不是返回 null）。这里要是裸着调，
 * 外壳的第一个渲染就炸 —— 而 `App.tsx` 的 ErrorBoundary 只包页面、不包外壳，
 * 结果是整页白屏且没有任何恢复入口，比"记不住折叠状态"严重一百倍。
 * 所以统一走这两个函数：读失败当没存过，写失败当没必要存。
 */
const SIDER_KEY = 'wms.sider.collapsed';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDER_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDER_KEY, collapsed ? '1' : '0');
  } catch {
    /* 隐私模式 / 配额满：折叠态记不住而已，不影响功能 */
  }
}

/** 导航唯一出处：路由、菜单、面包屑、权限共用一份配置 */
export interface NavItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  /**
   * 收窄成 `Permission` 而不是 `string`：写成 string 时权限名打错一个字
   * （`'inbound:rid'`）typecheck 全绿，界面表现却是"这个菜单/按钮永远不出现"，
   * 只能靠人肉对照 `src/shared/constants.ts` 的 PERMISSIONS 才发现。
   */
  perm: Permission;
  group: string;
}

export const NAV = [
  { key: '/screen', label: '库存大屏', icon: <DesktopOutlined />, perm: 'stock:read', group: '日常操作' },
  { key: '/inbound', label: '收货入库', icon: <ImportOutlined />, perm: 'inbound:read', group: '日常操作' },
  { key: '/outbound', label: '发货出库', icon: <ExportOutlined />, perm: 'outbound:read', group: '日常操作' },
  { key: '/query', label: '库位查询', icon: <SearchOutlined />, perm: 'stock:read', group: '日常操作' },
  { key: '/machine', label: '单据中心', icon: <ProfileOutlined />, perm: 'stock:read', group: '日常操作' },
  { key: '/loans', label: '待还清单', icon: <FieldTimeOutlined />, perm: 'stock:read', group: '日常操作' },
  { key: '/locations', label: '库位管理', icon: <AppstoreOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/stocktake', label: '库存盘点', icon: <AuditOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/history', label: '出入库记录', icon: <HistoryOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/table', label: '数据表', icon: <TableOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/models', label: '在库机型', icon: <BarChartOutlined />, perm: 'stock:read', group: '仓储管理' },
  { key: '/customers', label: '客户管理', icon: <ShopOutlined />, perm: 'partner:read', group: '基础资料' },
  { key: '/users', label: '账号管理', icon: <TeamOutlined />, perm: 'user:read', group: '系统' },
  { key: '/settings', label: '系统设置', icon: <SettingOutlined />, perm: 'setting:write', group: '系统' },
] as const satisfies readonly NavItem[];

/**
 * 导航项的 key 收窄成字面量联合：`App.tsx` 的 `PAGES` 按它取 `Record<NavKey, …>`。
 * 原来 `PAGES` 是 `Record<string, …>`，而 `PAGES[matched.key]` 拿到 undefined 时
 * 界面表现是"菜单点得进去、内容区空白"，typecheck 一声不响 —— 现在少登记一个页面直接编译不过。
 */
export type NavKey = (typeof NAV)[number]['key'];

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
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [pwdForm] = Form.useForm();
  const isMobile = useIsMobile();
  const version = useVersion();
  const items = useNavGroups();

  const current = NAV.find((n) => location.pathname === n.key) ?? NAV.find((n) => location.pathname.startsWith(n.key));

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeCollapsed(next);
  };

  const onMenuClick = ({ key }: { key: string }) => {
    navigate(key);
    setDrawerOpen(false);
  };

  const changePassword = async () => {
    // 同入库页：裸 await validateFields() 在校验失败时会留下未处理的 Promise 拒绝
    const values = await validateOrNone(pwdForm);
    if (values === null) return;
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
              {/* 触发体换成 Button：原来是裸 Flex（渲染成 div），既不能 Tab 聚焦也响应不了回车，
                  键盘用户根本打不开"修改密码 / 退出登录"。Button 自带 focus + Enter/Space，
                  Dropdown 会把点击与 aria 注到它身上。 */}
              <Button
                type="text"
                aria-label="账号菜单"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '4px 8px' }}
                icon={
                  <Avatar
                    size={30}
                    style={{ background: `linear-gradient(135deg, ${BRAND.primary}, ${BRAND.primaryBright})`, verticalAlign: 'middle' }}
                  >
                    {user?.displayName?.slice(0, 1) ?? <UserOutlined />}
                  </Avatar>
                }
              >
                {!isMobile && (
                  <Typography.Text style={{ fontSize: 13 }} strong>
                    {user?.displayName}
                  </Typography.Text>
                )}
              </Button>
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
